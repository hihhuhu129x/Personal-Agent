"""Build an owned, synthetic NTFS fixture and independent allocation oracles."""
import argparse
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import msvcrt
import os
from pathlib import Path
import re
import stat
import struct
import subprocess
import sys
import tempfile
import uuid

KERNEL = c.WinDLL("kernel32", use_last_error=True)
SYSTEM32 = Path(os.environ["SystemRoot"]) / "System32"
CREATE_NO_WINDOW = subprocess.CREATE_NO_WINDOW

def native(name, restype, *argtypes):
    function = getattr(KERNEL, name)
    function.restype, function.argtypes = restype, argtypes
    return function

device_control = native("DeviceIoControl", w.BOOL, w.HANDLE, w.DWORD, c.c_void_p, w.DWORD,
                        c.c_void_p, w.DWORD, c.POINTER(w.DWORD), c.c_void_p)
disk_space = native("GetDiskFreeSpaceW", w.BOOL, w.LPCWSTR, c.POINTER(w.DWORD),
                    c.POINTER(w.DWORD), c.POINTER(w.DWORD), c.POINTER(w.DWORD))
set_attributes = native("SetFileAttributesW", w.BOOL, w.LPCWSTR, w.DWORD)
set_position = native("SetFilePointerEx", w.BOOL, w.HANDLE, c.c_int64, c.c_void_p, w.DWORD)
set_eof = native("SetEndOfFile", w.BOOL, w.HANDLE)
END_OF_FILE = 38  # ERROR_HANDLE_EOF for resident or unallocated default stream

def checked(ok, action):
    if not ok:
        raise OSError(c.get_last_error(), action)

def ordinary_directory(path):
    for part in (path, *path.parents):
        info = part.stat(follow_symlinks=False)
        if not stat.S_ISDIR(info.st_mode) or info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("fixture-directory-unverified")
    if path.resolve(strict=True) != path:
        raise ValueError("fixture-directory-alias")
    return path.stat().st_ino

def ps_tool(name, *args, allow_failure=False):
    return subprocess.run([str(SYSTEM32 / name), *map(str, args)], check=not allow_failure,
                          capture_output=True, creationflags=CREATE_NO_WINDOW)

def medium_sid():
    groups = ps_tool("whoami.exe", "/groups", "/fo", "csv").stdout
    levels = re.findall(rb"S-1-16-(\d+)", groups)
    if not levels or {int(level) for level in levels} - {8192, 8448}:
        raise ValueError("fixture-requires-standard-user")
    account = ps_tool("whoami.exe", "/user", "/fo", "csv", "/nh").stdout
    match = re.search(rb"S-1-5-(?:\d+-)*\d+", account)
    if not match:
        raise ValueError("fixture-token-unknown")
    return "*" + match[0].decode("ascii")

def cluster_bytes(drive):
    sectors, bytes_per_sector, available, total = (w.DWORD() for _ in range(4))
    checked(disk_space(drive, c.byref(sectors), c.byref(bytes_per_sector),
                       c.byref(available), c.byref(total)), "fixture-cluster-query")
    return sectors.value * bytes_per_sector.value

def set_stream_flag(file, control, value=b""):
    back = w.DWORD()
    checked(device_control(msvcrt.get_osfhandle(file.fileno()), control, value or None, len(value),
                           None, 0, c.byref(back), None), "fixture-set-stream-flag")

def sparse_size(file, size):
    file.flush()
    handle = msvcrt.get_osfhandle(file.fileno())
    checked(set_position(handle, size, None, 0), 'fixture-sparse-seek')
    checked(set_eof(handle), 'fixture-sparse-eof')
    os.fsync(file.fileno())


def allocated_by_extents(path, unit):
    """Independent oracle using physically mapped clusters, not FileStandardInfo."""
    data = c.create_string_buffer(32768)
    count = w.DWORD()
    start = c.c_int64(0)
    with path.open("rb") as file:
        ok = device_control(msvcrt.get_osfhandle(file.fileno()), 0x90073, c.byref(start),
                            c.sizeof(start), data, len(data), c.byref(count), None)
        error = c.get_last_error()
    if not ok and error == END_OF_FILE:
        return 0
    if not ok:
        raise OSError(error, "fixture-extent-oracle")
    extents, vcn = struct.unpack_from("<I4xq", data)
    if count.value != 16 + extents * 16 or vcn != 0:
        raise ValueError("fixture-extent-record")
    clusters = 0
    for i in range(extents):
        next_vcn, physical_lcn = struct.unpack_from("<qq", data, 16 + 16 * i)
        if next_vcn <= vcn or physical_lcn < -1:
            raise ValueError("fixture-extent-invariant")
        if physical_lcn != -1:
            clusters += next_vcn - vcn
        vcn = next_vcn
    return clusters * unit

class Batch:
    def __init__(self, workspace):
        scratch = workspace / "dist"
        scratch.mkdir(exist_ok=True)
        ordinary_directory(scratch)
        self.name = "storage-v430-fixture-" + uuid.uuid4().hex
        self.path = scratch / self.name
        self.path.mkdir()
        self.identity = ordinary_directory(self.path)
        self.receipt = {"fixtureId": self.name, "identity": self.identity, "version": 1}
        put(self.path / "owner.json", json.dumps(self.receipt).encode("ascii"))

    def verify(self):
        if ordinary_directory(self.path) != self.identity:
            raise ValueError("fixture-identity-changed")
        marker = self.path / "owner.json"
        if marker.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
            raise ValueError("fixture-owner-link")
        if json.loads(marker.read_bytes()) != self.receipt:
            raise ValueError("fixture-owner-changed")

    def create_junction(self, path, destination):
        self.verify()
        ordinary_directory(path.parent)
        ordinary_directory(destination)
        if not path.parent.is_relative_to(self.path) or path.exists() or path.is_junction():
            raise ValueError("fixture-unowned-junction")
        # The components are generated and restricted before reaching cmd.exe.
        if any(re.search(r'[&|<>%^!"]', str(item)) for item in (path, destination)):
            raise ValueError("fixture-command-characters")
        ps_tool("cmd.exe", "/d", "/c", "mklink", "/j", path, destination)
        if not path.is_junction() or path.resolve(strict=True) != destination:
            raise ValueError("fixture-junction-postcondition")

    def unlink_test_junction(self, path, destination):
        self.verify()
        ordinary_directory(path.parent)
        if (path != self.path / "edge" / "unlink-verification"
                or destination != self.path / "outside"
                or not path.is_junction() or path.resolve(strict=True) != destination):
            raise ValueError("fixture-unlink-guard")
        sentinel = destination / "outside-sentinel.bin"
        before = sentinel.read_bytes()
        path.rmdir()  # Native unlink of the verified junction; no recursion.
        if path.exists() or path.is_junction() or sentinel.read_bytes() != before:
            raise ValueError("fixture-unlink-postcondition")

def put(path, raw):
    with path.open("xb") as stream:
        stream.write(raw)

def fixed_tree(root, entries, directory_count):
    root.mkdir()
    dirs = []
    for i in range(directory_count):
        sub = root / f"group-{i:03}"
        sub.mkdir()
        dirs.append(sub)
    for i in range(entries - directory_count):
        put(dirs[i % directory_count] / f"mẫu-{i:06}.bin", b"")
    return {"visitedEntries": entries, "files": entries - directory_count}

def measurement_set(edge):
    ordinary = edge / "ordinary.bin"
    put(ordinary, bytes(range(256)) * 33)
    sparse = edge / "sparse.bin"
    with sparse.open("xb") as file:
        set_stream_flag(file, 0x900C4)
        file.write(b"Q" * 4096)
        sparse_size(file, 256 * 1024)
    compressed = edge / "compressed.bin"
    with compressed.open("x+b") as file:
        set_stream_flag(file, 0x9C040, b"\x01\x00")
        file.write(b"C" * (256 * 1024))
        file.flush()
        os.fsync(file.fileno())
    unit = cluster_bytes(edge.anchor)
    result = {}
    for name, flag in (("ordinary", 0), ("sparse", 0x200), ("compressed", 0x800)):
        path = edge / (name + ".bin")
        info = path.stat()
        value = allocated_by_extents(path, unit)
        if (info.st_file_attributes & 0xA00) != flag or value <= 0:
            raise ValueError("fixture-allocation-class")
        if (name == "ordinary" and value < info.st_size
                or name != "ordinary" and value >= info.st_size):
            raise ValueError(f"fixture-allocation-distribution:{name}:{info.st_size}:{value}")
        result[name + ".bin"] = {"logicalBytes": info.st_size, "allocatedBytes": value}
    return result

def cross_volume_junction(batch, edge):
    parent = Path(tempfile.gettempdir())
    if parent.drive.casefold() == edge.drive.casefold():
        return False
    ordinary_directory(parent)
    outside = parent / (batch.name + '-outside')
    outside.mkdir()
    ordinary_directory(outside)
    put(outside / 'cross-volume-sentinel.bin', b'T002-CROSS-VOLUME')
    (outside / 'private-wallet-folder').mkdir()
    batch.create_junction(edge / 'cross-volume-junction', outside)
    return True


def edge_tree(batch, account):
    edge = batch.path / "edge"
    edge.mkdir()
    outside = batch.path / "outside"
    outside.mkdir()
    put(outside / "outside-sentinel.bin", b"T002-OUTSIDE")
    batch.create_junction(edge / "outside-junction", outside)
    batch.create_junction(edge / "unlink-verification", outside)
    batch.unlink_test_junction(edge / "unlink-verification", outside)
    try:
        batch.unlink_test_junction(edge / "outside-junction", outside)
    except ValueError as error:
        if str(error) != "fixture-unlink-guard":
            raise
    else:
        raise ValueError("fixture-unlink-guard-bypassed")
    cross_volume = cross_volume_junction(batch, edge)
    allocations = measurement_set(edge)
    put(edge / "hardlink-a.bin", b"HARD-LINK")
    (edge / "nested").mkdir()
    os.link(edge / "hardlink-a.bin", edge / "nested" / "hardlink-b.bin")
    if (edge / "hardlink-a.bin").stat().st_nlink != 2:
        raise ValueError("fixture-hardlink-postcondition")
    put(edge / "streams.bin", b"unnamed")
    put(edge / "streams.bin:T002-SENTINEL-ADS", b"excluded-stream")
    if (edge / "streams.bin").stat().st_size != 7:
        raise ValueError("fixture-ads-postcondition")
    put(edge / "offline.bin", b"DONT-HYDRATE")
    checked(set_attributes(str(edge / "offline.bin"), 0x1000), "fixture-offline")
    if not (edge / "offline.bin").stat().st_file_attributes & 0x1000:
        raise ValueError("fixture-offline-postcondition")
    put(edge / "ảnh-CJK-測.bin", b"unicode")
    ordinary_directory(edge)
    deep = Path("\\\\?\\" + str(edge)) / "long"
    deep.mkdir()
    for n in range(10):
        deep /= f"segment-{n:02}-" + "x" * 24
        deep.mkdir()
    put(deep / "dài.bin", b"long-path")
    if len(str(deep / "dài.bin")) <= 260:
        raise ValueError("fixture-long-path")
    for name in (".env", "cookies.sqlite", "cookie.json", "wallet-backup.json", "keypair.json",
                 "test_ghp_abcdefghijklmnopqrst.bin"):
        put(edge / name, b"synthetic-privacy-sentinel")
    (edge / "secrets").mkdir()
    put(edge / "secrets" / "scope-sentinel.bin", b"excluded-root")
    blocked = edge / "denied"
    blocked.mkdir()
    put(blocked / "access-sentinel.bin", b"denied")
    ps_tool("icacls.exe", blocked, "/deny", account + ":(RD,REA,RA)")
    try:
        list(blocked.iterdir())
    except PermissionError:
        pass
    else:
        raise ValueError("fixture-access-denied-postcondition")
    return allocations, cross_volume

def write_empty_sparse(path, size, unit):
    with path.open('xb') as file:
        set_stream_flag(file, 0x900C4)
        sparse_size(file, size)
    if path.stat().st_size != size or allocated_by_extents(path, unit) != 0:
        raise ValueError('fixture-empty-sparse-allocated')


def aggregation_tree(batch):
    root = batch.path / "aggregation"
    root.mkdir()
    # Expected classes come from the fixture specification, independently of the worker.
    entries = [("readme.PDF", "document"), ("raw.opaque", "unknown"),
               ("nested/code.cs", "source"), ("nested/cache/photo.jpg", "cache"),
               ("nested/cache/model.GGUF", "model"), ("nested/cache/setup.msi", "installer"),
               ("nested/picture.PNG", "image"), ("nested/song.wav", "audio"),
               ("nested/movie.mp4", "video"), ("nested/packed.zip", "archive")]
    unit = cluster_bytes(root.anchor)
    oracle = {}
    for index, (relative, category) in enumerate(entries, 1):
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        put(path, b"A" * (4096 + index))
        oracle[str(Path(relative))] = [category, path.stat().st_size, allocated_by_extents(path, unit)]
    put(root / "raw.opaque:excluded", b"X" * 32768)
    put(root / "alias-one.bin", b"excluded")
    os.link(root / "alias-one.bin", root / "nested" / "alias-two.bin")
    return oracle


def mixed_tree(batch):
    root = batch.path / "mixed-size"
    root.mkdir()
    for i in range(24):
        put(root / f"small-{i:02}.bin", bytes(i + 1))
    unit = cluster_bytes(root.anchor)
    for size in (999999999, 1000000000, 1000000001):
        write_empty_sparse(root / f"edge-{size}.bin", size, unit)
    # Freeze both the cap and the tie order using sparse logical sizes.
    ranked = [("edge-1000000001.bin", 1000000001)]
    for i in range(26):
        name = f"above-{i:02}.bin" if i != 25 else "ảnh-top.bin"
        logical = 1000000100 + i // 2
        write_empty_sparse(root / name, logical, unit)
        ranked.append((name, logical))
    for i in range(101):
        folder = root / f"bucket-{i:03}"
        folder.mkdir()
        put(folder / "small.bin", b"1")
    ranked.sort(key=lambda pair: (-pair[1], pair[0]))
    return {"visitedEntries": 255, "eligibleFiles": 154, "strict1Gb": 27, "displayedTop": 20,
            "directories": 100, "omittedFiles": 1, "topRows": ranked[:20]}

def main():
    args = argparse.ArgumentParser()
    args.add_argument("--profile", choices=("edge", "full"), default="edge")
    profile = args.parse_args().profile
    workspace = Path(__file__).resolve(strict=True).parent.parent
    account = medium_sid()
    batch = Batch(workspace)
    allocations, cross_volume = edge_tree(batch, account)
    overview = {"edgeAllocation": allocations, "crossVolumeJunction": cross_volume, "mixed": mixed_tree(batch), "aggregation": aggregation_tree(batch)}
    if profile == "full":
        for name, count in (("tree-10k", 10000), ("tree-50k", 50000), ("tree-50001", 50001)):
            overview[name] = fixed_tree(batch.path / name, count, 110)
    for name in ("race-root", "race-branch"):
        folder = batch.path / name
        folder.mkdir()
        (folder / "active").mkdir()
        put(folder / "active" / "race-sentinel.bin", b"rename-barrier")
    batch.verify()
    raw = json.dumps(overview, ensure_ascii=True, sort_keys=True).encode("ascii")
    put(batch.path / "fixture-manifest.json", raw)
    print(json.dumps({"fixture": batch.name, "profile": profile, "oracleSha256": hashlib.sha256(raw).hexdigest(),
                      "cases": overview, "junctionUnlinkVerified": True}, sort_keys=True))
    return 0

if __name__ == "__main__":
    sys.exit(main())
