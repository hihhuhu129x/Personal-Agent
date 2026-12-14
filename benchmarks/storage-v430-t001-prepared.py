"""Standalone Windows feasibility probe for session-prepared Storage assembly bytes."""
from __future__ import annotations

import argparse
import base64
import ctypes as c
from ctypes import wintypes as w
from dataclasses import dataclass
import hashlib
import importlib.util
import json
import msvcrt
import os
from pathlib import Path
from queue import Empty, Queue
import re
import stat
import subprocess
import sys
import threading
import time
import uuid
from contextlib import ExitStack

# Reuse the first probe's Job bindings; importing the harness must not create a cache.
sys.dont_write_bytecode = True
module_spec = importlib.util.spec_from_file_location(
    "storage_first_probe", Path(__file__).with_name("storage-v430-t001.py"))
first = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(first)

DIRECTORY_OPEN_FLAGS = 0x02000000 | 0x00200000
EXPECTED_COMPILER = "aae1db57f898ca8bda18590c56f86ced6d0ead80c22033b76fdfe9119706f116"
ASSEMBLY_LIMIT = 1 << 20
REQUEST_LIMIT = 16 * 1024
WRITE_NOTIFY_MASK = 0x15F  # names, attributes, size, last write, creation and security

PREPARE = r"""
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
 if ([Console]::ReadLine() -cne 'prepare') { throw 'bad-preparation-command' }
 $clock=[Diagnostics.Stopwatch]::StartNew()
 $runtime=[Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
 $compiler=Join-Path $runtime 'csc.exe'
 $system=Join-Path $runtime 'System.dll'
 foreach ($kind in @('scanner','loader')) {
   $inputName='worker-source.cs'; $outputName='worker-output.dll'; $target='library'
   if ($kind -eq 'loader') { $inputName='loader-source.cs'; $outputName='loader-output.exe'; $target='exe' }
   $info=[Diagnostics.ProcessStartInfo]::new()
   $info.FileName=$compiler
   $info.Arguments=('/nologo /noconfig /target:{0} /reference:"{1}" /out:{2} {3}' -f $target,$system,$outputName,$inputName)
   $info.WorkingDirectory=[IO.Directory]::GetCurrentDirectory()
   $info.UseShellExecute=$false
   $info.CreateNoWindow=$true
   $info.RedirectStandardOutput=$true
   $info.RedirectStandardError=$true
   $child=[Diagnostics.Process]::Start($info)
   [Console]::WriteLine(('compiler|{0}|{1}' -f $kind,$child.Id))
   if ([Console]::ReadLine() -cne 'compiler-confirmed') { throw 'compiler-unconfirmed' }
   $output=$child.StandardOutput.ReadToEndAsync()
   $err=$child.StandardError.ReadToEndAsync()
   if (-not $child.WaitForExit(5000)) { throw 'compiler-timeout' }
   if ($child.ExitCode -ne 0 -or $err.Result.Length -ne 0) { throw 'compile-failed' }
   $stream=[IO.File]::Open($outputName,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
   $hash=[Security.Cryptography.SHA256]::Create()
   try {
     if ($stream.Length -gt 1048576) { throw 'artifact-over-limit' }
     $digest=[BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-','').ToLowerInvariant()
     [Console]::WriteLine(('artifact|{0}|{1}|{2}' -f $kind,$digest,$clock.ElapsedMilliseconds))
     if ([Console]::ReadLine() -cne 'artifact-captured') { throw 'artifact-unconfirmed' }
   } finally { $stream.Dispose(); $hash.Dispose() }
 }
} catch {
 $code=$_.Exception.Message
 if ($code -notmatch '^[a-z0-9-]{1,64}$') { $code='preparation-failure' }
 [Console]::WriteLine('failure|' + $code)
 exit 40
}
"""


def digest(data):
    return hashlib.sha256(data).hexdigest()


create_file = first.binding("CreateFileW", w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD,
                            c.c_void_p, w.DWORD, w.DWORD, w.HANDLE)
create_event = first.binding("CreateEventW", w.HANDLE, c.c_void_p, w.BOOL, w.BOOL, w.LPCWSTR)
wait = first.binding("WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)


class Overlapped(c.Structure):
    _fields_ = [("internal", c.c_size_t), ("internal_high", c.c_size_t),
                ("offset", w.DWORD), ("offset_high", w.DWORD), ("event", w.HANDLE)]


read_changes = first.binding("ReadDirectoryChangesW", w.BOOL, w.HANDLE, c.c_void_p, w.DWORD,
                             w.BOOL, w.DWORD, c.c_void_p, c.POINTER(Overlapped), c.c_void_p)
cancel_io = first.binding("CancelIoEx", w.BOOL, w.HANDLE, c.POINTER(Overlapped))
io_result = first.binding("GetOverlappedResult", w.BOOL, w.HANDLE, c.POINTER(Overlapped),
                         c.POINTER(w.DWORD), w.BOOL)
INVALID_HANDLE = c.c_void_p(-1).value


def locked_file(path):
    attrs = path.stat(follow_symlinks=False).st_file_attributes
    assert attrs & (stat.FILE_ATTRIBUTE_REPARSE_POINT | stat.FILE_ATTRIBUTE_DIRECTORY) == 0
    handle = create_file(str(path), 0x80000000, 1, None, 3, 0x00200000, None)
    first.checked(handle != INVALID_HANDLE, "lock-input-file")
    try:
        descriptor = msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY)
    except BaseException:
        first.close_handle(handle)
        raise
    return os.fdopen(descriptor, "rb")


class Changes:
    """A single pending notification is enough to falsify an unchanged interval."""
    def __init__(self, root):
        self.dir = create_file(str(root), 1, 7, None, 3, DIRECTORY_OPEN_FLAGS | 0x40000000, None)
        first.checked(self.dir != INVALID_HANDLE, "watch-root")
        self.event = None
        try:
            self.event = create_event(None, True, False, None)
            first.checked(self.event, "watch-event")
            self.buffer = c.create_string_buffer(32768)
            self.request = Overlapped(event=self.event)
            ok = read_changes(self.dir, self.buffer, len(self.buffer), True, WRITE_NOTIFY_MASK,
                              None, c.byref(self.request), None)
            first.checked(ok, "watch-read")
        except BaseException:
            if self.event:
                first.close_handle(self.event)
            first.close_handle(self.dir)
            raise

    def __enter__(self):
        return self

    def changed(self, milliseconds):
        result = wait(self.event, milliseconds)
        first.checked(result in (0, 258), "watch-wait")
        return result == 0

    def details(self):
        finished = w.DWORD()
        first.checked(io_result(self.dir, c.byref(self.request), c.byref(finished), False), 'watch-details')
        assert 12 <= finished.value <= len(self.buffer), 'watch-overflow'
        data = self.buffer.raw[:finished.value]
        offset = 0
        events = []
        while offset + 12 <= len(data):
            step = int.from_bytes(data[offset:offset + 4], 'little')
            action = int.from_bytes(data[offset + 4:offset + 8], 'little')
            length = int.from_bytes(data[offset + 8:offset + 12], 'little')
            assert 0 < length <= len(data) - offset - 12 and length % 2 == 0
            name = data[offset + 12:offset + 12 + length].decode('utf-16-le')
            events.append((action, name))
            if not step:
                return events
            assert step >= length + 12 and step % 4 == 0
            offset += step
        raise RuntimeError('watch-truncated')

    def __exit__(self, *error):
        try:
            if not self.changed(0):
                ok = cancel_io(self.dir, c.byref(self.request))
                first.checked(ok or c.get_last_error() == 1168, "watch-cancel")
            count = w.DWORD()
            ok = io_result(self.dir, c.byref(self.request), c.byref(count), True)
            first.checked(ok or c.get_last_error() == 995, "watch-join")
        finally:
            first.close_handle(self.event)
            first.close_handle(self.dir)


class JobProcess:
    """One owned process tree, bounded pipes and the existing drain deadline."""
    def __init__(self, executable, arguments, working, temp):
        self.started = time.perf_counter()
        self.command = [executable, *arguments]
        self.working, self.temp = working, temp
        self.out = Queue()
        self.errors = b""
        self.process = None
        self.attached = False
        self.readers = []
        self.job = None

    def __enter__(self):
        self.job = first.create_job(None, None)
        first.checked(self.job, "create-job")
        try:
            limits = first.Limits()
            limits.basic.flags = 0x2000
            first.checked(first.set_job(self.job, 9, c.byref(limits), c.sizeof(limits)), "configure-job")
            env = dict(os.environ, TEMP=str(self.temp), TMP=str(self.temp),
                       PSModuleAnalysisCachePath=str(self.temp / "local-module-cache"),
                       PSModulePath=str(self.temp / "modules"))
            self.process = subprocess.Popen(self.command, cwd=self.working, env=env, stdin=subprocess.PIPE,
                                            stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                            creationflags=first.NO_WINDOW)
            self.readers = [threading.Thread(target=self._stdout, daemon=True),
                            threading.Thread(target=self._stderr, daemon=True)]
            for thread in self.readers:
                thread.start()
            return self
        except BaseException:
            self.__exit__(None, None, None)
            raise

    def _stdout(self):
        remaining = first.OUTPUT_MAX
        while True:
            line = self.process.stdout.readline(remaining + 1)
            if not line:
                self.out.put(None)
                return
            remaining -= len(line)
            if remaining < 0 or not line.endswith(b"\n"):
                self.out.put("failure|stdout-limit")
                return
            self.out.put(line.rstrip(b"\r\n").decode("ascii", "replace"))

    def _stderr(self):
        self.errors = self.process.stderr.read(4097)

    def attach(self):
        handle = int(self.process._handle)
        first.checked(first.attach(self.job, handle), "job-before-input")
        self.attached = True
        member = w.BOOL()
        first.checked(first.in_job(handle, self.job, c.byref(member)) and member.value, "job-confirm")
        return first.elapsed_ms(self.started)

    def send(self, data):
        assert self.attached and isinstance(data, bytes)
        self.process.stdin.write(data)
        self.process.stdin.flush()

    def receive(self, prefix):
        try:
            line = self.out.get(timeout=first.remaining(self.started))
        except Empty as error:
            raise TimeoutError("pipe-deadline") from error
        assert line is not None and line.startswith(prefix), (prefix, line)
        return line

    def finish(self, expected=0, force=False):
        if force:
            drained = first.drain(self.job)
        else:
            assert self.process.wait(timeout=first.remaining(self.started)) == expected
            drained = first.drain(self.job)
        self.process.wait(timeout=first.remaining(self.started))
        for thread in self.readers:
            thread.join(1)
            assert not thread.is_alive()
        assert not self.errors and self.out.get_nowait() is None and self.out.empty()
        stats = first.query(self.job, 1, first.Accounting())
        assert stats.active == 0
        return drained, stats.total, first.elapsed_ms(self.started)

    def __exit__(self, *error):
        try:
            if self.process is not None:
                if self.attached:
                    first.drain(self.job)
                elif self.process.poll() is None:
                    self.process.kill()
        finally:
            first.close_handle(self.job)
            if self.process is not None:
                self.process.wait(timeout=2)
                for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
                    stream.close()


@dataclass(frozen=True)
class Prepared:
    source_sha256: str
    artifact_sha256: str
    assembly: bytes
    executable: Path
    executable_sha256: str


def prepare(scope, ps, compiler, source, expected_source, loader, expected_loader):
    started = time.perf_counter()
    if any(len(raw) > first.SOURCE_MAX or digest(raw) != expected
           for raw, expected in ((source, expected_source), (loader, expected_loader))):
        return None, {"preparation": "bad-source"}
    destination = scope / "preparation"
    destination.mkdir()
    temp = destination / "temp"
    temp.mkdir()
    first.require_ordinary(temp)
    stages = (
        ("scanner", "worker-source.cs", "worker-output.dll", source, expected_source),
        ("loader", "loader-source.cs", "loader-output.exe", loader, expected_loader),
    )
    receipts = {}
    arguments = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
                 base64.b64encode(PREPARE.encode("utf-16-le")).decode("ascii")]
    with ExitStack() as pinned:
        assert digest(pinned.enter_context(locked_file(compiler)).read()) == EXPECTED_COMPILER
        for kind, input_name, output_name, raw, source_digest in stages:
            input_path = destination / input_name
            with input_path.open("xb") as f:
                f.write(raw)
            assert digest(pinned.enter_context(locked_file(input_path)).read()) == source_digest
        with JobProcess(ps, arguments, destination, temp) as job:
            attach_ms = job.attach()
            job.send(b"prepare\n")
            for kind, input_name, output_name, raw, source_digest in stages:
                pid = int(job.receive(f"compiler|{kind}|").rsplit("|", 1)[1])
                confirm_compiler(job.job, pid, compiler, destination / input_name, source_digest)
                job.send(b"compiler-confirmed\n")
                _, _, claim, compile_ms = job.receive(f"artifact|{kind}|").split("|")
                out = destination / output_name
                with locked_file(out) as binary_pin:
                    data = binary_pin.read(ASSEMBLY_LIMIT + 1)
                    assert 0 < len(data) <= ASSEMBLY_LIMIT and digest(data) == claim
                    receipts[kind] = (out, claim, data, int(compile_ms))
                    job.send(b"artifact-captured\n")
            drained, total, _ = job.finish()
    _, assembly_hash, assembly, scanner_ms = receipts["scanner"]
    executable, exe_hash, _, total_compile_ms = receipts["loader"]
    return Prepared(expected_source, assembly_hash, assembly, executable, exe_hash), {
        "preparation_ms": first.elapsed_ms(started), "compile_capture_ms": total_compile_ms,
        "scanner_compile_capture_ms": scanner_ms, "prep_attach_ms": attach_ms,
        "prep_drain_ms": drained, "prep_job_processes": total, "source_sha256": expected_source,
        "loader_source_sha256": expected_loader, "compiler_sha256": EXPECTED_COMPILER,
        "assembly_sha256": assembly_hash, "assembly_bytes": len(assembly), "loader_sha256": exe_hash}


def confirm_compiler(job, pid, expected_exe, source, source_digest):
    h = first.open_process(0x1000, False, pid)
    first.checked(h, "compiler-pid")
    try:
        member = w.BOOL()
        first.checked(first.in_job(h, job, c.byref(member)) and member.value, "compiler-job")
        image = c.create_unicode_buffer(1024)
        length = w.DWORD(len(image))
        first.checked(first.process_image(h, 0, image, c.byref(length)), "compiler-image")
        assert Path(image.value) == expected_exe and digest(source.read_bytes()) == source_digest
        try:
            # A separate writer must be refused while the compiler reads the source.
            with source.open("r+b"):
                raise RuntimeError("source-is-not-pinned")
        except PermissionError:
            pass
    finally:
        first.close_handle(h)


def snapshot(root):
    state = {}
    for current, dirs, files in os.walk(root, followlinks=False):
        directory = Path(current)
        d = directory.stat(follow_symlinks=False)
        assert not d.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
        state[str(directory.relative_to(root))] = (d.st_ino, d.st_mtime_ns, d.st_file_attributes)
        for name in files:
            file = directory / name
            info = file.stat(follow_symlinks=False)
            assert not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT
            state[str(file.relative_to(root))] = (info.st_ino, info.st_mtime_ns, info.st_file_attributes,
                                                  info.st_size, digest(file.read_bytes()))
    return state


def verify_rename_blocked(path):
    destination = path.with_name(path.name + "-blocked")
    assert path.is_dir() and not destination.exists()
    try:
        path.rename(destination)
    except OSError as error:
        assert error.winerror in (5, 32), error.winerror
        assert path.is_dir() and not destination.exists()
        return error.winerror
    raise RuntimeError("live-rename-was-allowed")


def run_scan(assembly, scope, session_root, mode, preattach=False, tamper=False, cancel=False):
    if assembly is None:
        return {"mode": mode, "dispatched": False}
    first.require_ordinary(scope)
    assert scope.is_relative_to(session_root) and scope != Path(scope.anchor)
    vacant = session_root / "vacant-worker-temp"
    assert not vacant.exists()
    with locked_file(assembly.executable) as loader_pin, JobProcess(
            verified_executable(loader_pin, assembly), [], session_root, vacant) as job:
        if preattach:
            time.sleep(0.15)
            assert job.out.empty() and not vacant.exists(), "pre-attach-output"
        attached = job.attach()
        payload = assembly.assembly
        if tamper:
            payload = payload[:-1] + bytes([payload[-1] ^ 1])
        envelope = assembly.artifact_sha256.encode("ascii") + b"\n" + base64.b64encode(payload) + b"\n"
        maximum_envelope = 65 + 4 * ((ASSEMBLY_LIMIT + 2) // 3) + 1
        assert len(envelope) <= maximum_envelope
        job.send(envelope)
        if tamper:
            job.receive("bad-assembly")
            drained, total, wall = job.finish(expected=42)
            return dict(mode="tamper-assembly", requested_scan=False, drain_ms=drained, job_processes=total)
        ready = job.receive("ready|").split("|")
        ready_ms = first.elapsed_ms(job.started)
        assert ready[1] == assembly.artifact_sha256
        request = mode.encode("ascii") + b"|" + base64.b64encode(str(scope).encode("utf-8")) + b"\n"
        assert len(request) <= REQUEST_LIMIT
        dispatched = time.perf_counter()
        job.send(request)
        blocked = None
        if mode == "live-root":
            job.receive("barrier|root-pinned")
            blocked = verify_rename_blocked(scope)
            if cancel:
                drained, total, wall = job.finish(force=True)
                return dict(mode="cancel-pinned-root", rename_error=blocked, drain_ms=drained,
                            worker_wall_ms=wall, job_processes=total)
            job.send(b"continue\n")
        elif mode == "live-branch":
            leaf = scope / "live-branch"
            job.receive("barrier|branch-pinned")
            blocked = verify_rename_blocked(leaf)
            job.send(b"continue\n")
            job.receive("barrier|branch-released")
            backup = session_root / "observed-old-branch"
            assert not backup.exists()
            before = leaf.stat().st_ino
            leaf.rename(backup)
            leaf.mkdir()
            assert leaf.stat().st_ino != before and backup.stat().st_ino == before
            job.send(b"continue\n")
        line = job.receive("verified|")
        requested_ms = first.elapsed_ms(dispatched)
        drained, total, wall = job.finish()
        stats = [int(s) for s in line.split("|")[1:]]
        seen, eligible, logical, junctions, discarded, lost, handles, scan_ms, staging = stats
        assert seen <= 50000 and handles <= 66 and scan_ms <= 4500 and staging <= 12 * 1024 * 1024
        assert not vacant.exists()
        return dict(mode=mode, attach_ms=attached, process_to_ready_ms=ready_ms,
                    assembly_load_ms=float(ready[2]), request_to_report_ms=requested_ms, worker_wall_ms=wall,
                    scan_ms=scan_ms, drain_ms=drained, job_processes=total, staged_bytes=staging,
                    handles=handles, visited=seen, eligible=eligible, logical=logical, discarded=discarded,
                    lost=lost, junctions=junctions, rename_error=blocked, envelope_bytes=len(envelope),
                    request_bytes=len(request), response_bytes=len(line.encode("ascii")) + 2)


def verified_executable(pin, assembly):
    assert digest(pin.read(ASSEMBLY_LIMIT + 1)) == assembly.executable_sha256
    return str(assembly.executable)


def print_result(record):
    print(json.dumps(record, sort_keys=True), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--source-sha256", required=True)
    parser.add_argument("--loader-sha256", required=True)
    args = parser.parse_args()
    workspace = Path(__file__).resolve().parent.parent
    source = (workspace / "benchmarks" / "storage-v430-t001-probe.cs").read_bytes()
    loader = (workspace / "benchmarks" / "storage-v430-t001-loader.cs").read_bytes()
    win = Path(os.environ["SystemRoot"])
    ps = str(win / "System32/WindowsPowerShell/v1.0/powershell.exe")
    compiler = win / "Microsoft.NET/Framework64/v4.0.30319/csc.exe"
    first.require_ordinary(compiler.parent)
    groups = subprocess.run([win / "System32/whoami.exe", "/groups", "/fo", "csv"], check=True,
                            capture_output=True, creationflags=first.NO_WINDOW).stdout
    levels = re.findall(rb"S-1-16-(\d+)", groups)
    assert levels and {int(level) for level in levels} <= {8192, 8448}, "standard-user-required"
    container = workspace / "dist"
    container.mkdir(exist_ok=True)
    first.require_ordinary(container)
    root = container / ("storage-v430-t001-prepared-" + uuid.uuid4().hex)
    root.mkdir()
    first.require_ordinary(root)
    (root / "owner.json").write_text('{"schema":1,"purpose":"t001-session-fixture"}', encoding="utf-8")
    for i in range(1024):
        with (root / ("sample-%04d.bin" % i)).open("xb") as f:
            if i == 0:
                f.write(b"ordinary")
    with Changes(root) as control:
        (root / "watch-positive.bin").write_bytes(b"monitor-positive-control")
        assert control.changed(1000), "watch-positive-missed"
    deny, record = prepare(root, ps, compiler, source + b"\n", args.source_sha256, loader, args.loader_sha256)
    assert deny is None and not (root / "preparation").exists()
    blocked = run_scan(deny, root, root, "scan")
    assert not blocked["dispatched"]
    print_result(dict(record, requested_scan=False))
    prepared, metrics = prepare(root, ps, compiler, source, args.source_sha256, loader, args.loader_sha256)
    assert prepared is not None
    print_result(metrics)
    try:
        baseline = []
        with Changes(root) as watcher:
            for _ in range(3):
                with locked_file(prepared.executable) as pin, JobProcess(verified_executable(pin, prepared),
                        ["--ping"], root, root / "vacant-worker-temp") as host:
                    host.attach()
                    host.send(b"ping\n")
                    host.receive("host-ready")
                    baseline.append(first.elapsed_ms(host.started))
                    host.finish()
            assert not watcher.changed(100), "control-host-mutation"
        print_result({"control_host_startup_ms": baseline})
        prep_path = root / "preparation" / "worker-output.dll"
        assert digest(prep_path.read_bytes()) == prepared.artifact_sha256
        # The former compiler output becomes a negative canary before Storage can be used.
        # This proves the worker only uses the immutable receipt held in the parent.
        prep_path.write_bytes(b"on-disk-canary-unused-by-worker")
        assert digest(prep_path.read_bytes()) != prepared.artifact_sha256
        before = snapshot(root)
        warm = []
        with Changes(root) as watcher:
            print_result(run_scan(prepared, root, root, "scan", tamper=True))
            for i in range(3):
                record = run_scan(prepared, root, root, "scan", preattach=i == 0)
                assert record["eligible"] == sum(len(v) == 5 for v in before.values())
                assert record["logical"] == sum(v[3] for v in before.values() if len(v) == 5)
                warm.append(record)
            assert not watcher.changed(100), "scan-induced-filesystem-notification"
        assert snapshot(root) == before, "scan-changed-scope"
        for record in warm:
            print_result(record)
        live = root / "live-fixture"
        live.mkdir()
        (live / "keep.bin").write_bytes(b"keep")
        branch = live / "live-branch"
        branch.mkdir()
        (branch / "staged.bin").write_bytes(b"discarded-eleven")
        pin_snapshot = snapshot(root)
        with Changes(root) as watcher:
            pinned = run_scan(prepared, live, root, "live-root")
            assert not watcher.changed(100), ("pin-notification", watcher.details())
        with Changes(root) as watcher:
            cancelled = run_scan(prepared, live, root, "live-root", cancel=True)
            assert not watcher.changed(100), ("cancel-pin-notification", watcher.details())
        assert snapshot(root) == pin_snapshot
        assert pinned["eligible"] == 2 and pinned["logical"] == 20
        print_result(pinned)
        print_result(cancelled)
        moved = run_scan(prepared, live, root, "live-branch")
        assert moved["eligible"] == 1 and moved["logical"] == 4 and moved["discarded"] == moved["lost"] == 1
        print_result(moved)
    finally:
        # Retire the exact one-session loader outside the measured scan window.
        first.require_ordinary(prepared.executable.parent)
        assert prepared.executable == root / "preparation" / "loader-output.exe"
        with locked_file(prepared.executable) as pin:
            assert digest(pin.read()) == prepared.executable_sha256
        prepared.executable.unlink()
    print_result({"status": "probe-complete", "loader_retired": True, "volume": root.drive, "preparation_in_scope": True,
                  "watcher_positive_control": True, "scan_change_events": 0,
                  "scope_snapshot_equal": True, "disk_binary_replaced_before_scan": True})


if __name__ == "__main__":
    main()
