"""Read metadata through a scanner-equivalent attribute-only handle, beside the unchanged extent oracle."""
import ctypes as c
from ctypes import wintypes as w
import json
import msvcrt
import os
import subprocess
from pathlib import Path
import runpy

f = runpy.run_path(str(Path(__file__).with_name("storage-v430-fixtures.py")))
f["medium_sid"]()
batch = f["Batch"](Path(__file__).resolve().parents[1])
for name in ("race-root", "race-branch"):
    (batch.path / name).mkdir()
scope = batch.path / "edge"
scope.mkdir()
f["measurement_set"](scope)
f["put"](scope/"resident.bin", b"A")
f["put"](scope/"empty.bin", b"")
f["put"](scope/"ads.bin", b"B")
f["put"](scope/"ads.bin:ignored", b"Z"*32768)
f["put"](scope/"linked-a.bin", b"H")
os.link(scope/"linked-a.bin",scope/"linked-b.bin")
native = f["native"]
alloc = native("SetFileInformationByHandle",w.BOOL,w.HANDLE,c.c_int,c.c_void_p,w.DWORD)
# Retain the fixture writer while collecting preallocation metadata. Opening/closing
# the last writer may release the NTFS reservation.
with (scope/"preallocated.bin").open("xb") as writer:
    writer.write(b"A")
    writer.flush()
    h = msvcrt.get_osfhandle(writer.fileno())
    f["checked"](alloc(h,5,c.byref(c.c_int64(65536)),8),"fixture-preallocate")
    open_meta = native("CreateFileW",w.HANDLE,w.LPCWSTR,w.DWORD,w.DWORD,c.c_void_p,w.DWORD,w.DWORD,w.HANDLE)
    info = native("GetFileInformationByHandleEx",w.BOOL,w.HANDLE,c.c_int,c.c_void_p,w.DWORD)
    close = native("CloseHandle",w.BOOL,w.HANDLE)
    rows = {}
    for p in sorted(scope.iterdir()):
        handle = open_meta(str(p),0x100080,3,None,3,0x00200000,None)
        assert handle != w.HANDLE(-1).value
        try:
            values = {}
            for label,kind,size in [("standard",1,24),("compression",8,16)]:
                buf = c.create_string_buffer(size)
                values[label] = None
                if info(handle,kind,buf,size):
                    values[label] = int.from_bytes(buf.raw[:8],"little",signed=True)
            buf = c.create_string_buffer(48)
            returned = w.DWORD()
            ok = f["device_control"](handle,0x90073,c.byref(c.c_int64(0)),8,buf,len(buf),c.byref(returned),None)
            values.update(extentQuery="mapped" if ok else c.get_last_error(), logical=p.stat().st_size,
                          oracle=f["allocated_by_extents"](p,f["cluster_bytes"](scope.anchor)), links=p.stat().st_nlink)
            rows[p.name] = values
        finally:
            close(handle)
    batch.verify()
    print(json.dumps(rows,sort_keys=True))
    f["put"](batch.path/"audit.json",json.dumps(rows,indent=2).encode())
    print(batch.path)


    assert rows["resident.bin"]["logical"] == rows["preallocated.bin"]["logical"] == 1
    assert rows["resident.bin"]["oracle"] == 0 < rows["preallocated.bin"]["oracle"]
    subprocess.run(["powershell.exe","-NoProfile","-ExecutionPolicy","Bypass","-File",
                    str(Path(__file__).with_name("storage-v430-winforms.ps1")),
                    "-Fixture",str(scope),"-AllocationAudit"],check=True)
