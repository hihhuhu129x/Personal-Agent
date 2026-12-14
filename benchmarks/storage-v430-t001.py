"""Windows T001 feasibility probe. Creates a fresh synthetic tree, never cleans it."""
from __future__ import annotations

import argparse
import base64
import ctypes as c
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import threading
import time
import uuid

KERNEL = c.WinDLL("kernel32", use_last_error=True)
SIZE = c.c_size_t
INFO = w.LARGE_INTEGER
NO_WINDOW = subprocess.CREATE_NO_WINDOW
STOP_MS = 500
WORKER_LIMIT_MS = 10000
SOURCE_MAX = 65536
OUTPUT_MAX = 1 << 20

class BasicLimits(c.Structure):
    _fields_ = [("proc_time", INFO), ("job_time", INFO), ("flags", w.DWORD),
                ("minimum", SIZE), ("maximum", SIZE), ("active_limit", w.DWORD),
                ("affinity", SIZE), ("priority", w.DWORD), ("scheduling", w.DWORD)]

class Io(c.Structure):
    _fields_ = [(name, c.c_uint64) for name in
                ("read_ops", "write_ops", "other_ops", "read", "written", "other")]

class Limits(c.Structure):
    _fields_ = [("basic", BasicLimits), ("io", Io), ("process_memory", SIZE),
                ("job_memory", SIZE), ("peak_process", SIZE), ("peak_job", SIZE)]

class Accounting(c.Structure):
    _fields_ = [(name, INFO) for name in ("user", "kernel", "period_user", "period_kernel")] + [
        ("faults", w.DWORD), ("total", w.DWORD), ("active", w.DWORD), ("terminated", w.DWORD)]

def binding(name, ret, *args):
    fn = getattr(KERNEL, name)
    fn.restype, fn.argtypes = ret, args
    return fn

create_job = binding("CreateJobObjectW", w.HANDLE, c.c_void_p, w.LPCWSTR)
set_job = binding("SetInformationJobObject", w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD)
query_job = binding("QueryInformationJobObject", w.BOOL, w.HANDLE, c.c_int, c.c_void_p,
                    w.DWORD, c.c_void_p)
attach = binding("AssignProcessToJobObject", w.BOOL, w.HANDLE, w.HANDLE)
in_job = binding("IsProcessInJob", w.BOOL, w.HANDLE, w.HANDLE, c.POINTER(w.BOOL))
terminate = binding("TerminateJobObject", w.BOOL, w.HANDLE, w.UINT)
close_handle = binding("CloseHandle", w.BOOL, w.HANDLE)
open_process = binding("OpenProcess", w.HANDLE, w.DWORD, w.BOOL, w.DWORD)
process_image = binding('QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD,
                        w.LPWSTR, c.POINTER(w.DWORD))

BOOTSTRAP = r"""
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
try {
 $message=[Console]::In.ReadLine()
 if ($null -eq $message -or $message.Length -gt 92000) { throw 'input-limit' }
 $parts=$message.Split('|')
 if ($parts.Length -ne 4) { throw 'frame-length' }
 if ($parts[0] -notmatch '^[0-9a-f]{64}$') { throw 'bad-hash' }
 $source=[Convert]::FromBase64String($parts[1])
 if ($source.Length -gt 65536) { throw 'source-limit' }
 $sha=[Security.Cryptography.SHA256]::Create()
 try { $digest=[BitConverter]::ToString($sha.ComputeHash($source)).Replace('-','').ToLowerInvariant() }
 finally { $sha.Dispose() }
 if ($digest -cne $parts[0]) { [Console]::WriteLine('bad-source'); exit 42 }
 $encoding=[Text.UTF8Encoding]::new($false,$true)
 $text=$encoding.GetString($source)
 if ([Convert]::ToBase64String($encoding.GetBytes($text)) -cne $parts[1]) { throw 'source-roundtrip' }
 $target=$encoding.GetString([Convert]::FromBase64String($parts[2]))
 if ([IO.Path]::GetTempPath().TrimEnd('\') -cne $env:TEMP -or $env:TEMP -cne $env:TMP) { throw 'temp-mismatch' }
 if ([IO.Directory]::GetCurrentDirectory() -cne (Split-Path $env:TEMP -Parent)) { throw 'cwd-mismatch' }
 $clock=[Diagnostics.Stopwatch]::StartNew()
 $compiler=Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
 $compileRoot=[IO.Directory]::GetCurrentDirectory()
 $inputPath=Join-Path $compileRoot 'worker-source.cs'
 $outputPath=Join-Path $compileRoot 'worker-output.dll'
 $new=[IO.File]::Open($inputPath,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
 try { $new.Write($source,0,$source.Length) } finally { $new.Dispose() }
 $locked=[IO.File]::Open($inputPath,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
 try {
   $check=[Security.Cryptography.SHA256]::Create()
   try { $compilerInput=[BitConverter]::ToString($check.ComputeHash($locked)).Replace('-','').ToLowerInvariant() }
   finally { $check.Dispose() }
   if ($compilerInput -cne $digest) { throw 'compiler-input-mismatch' }
   $compile=New-Object Diagnostics.ProcessStartInfo
   $compile.FileName=$compiler
   $compile.WorkingDirectory=$compileRoot
   $compile.UseShellExecute=$false
   $compile.CreateNoWindow=$true
   $compile.RedirectStandardOutput=$true
   $compile.RedirectStandardError=$true
   $systemDll=Join-Path (Split-Path $compiler -Parent) 'System.dll'
   $compile.Arguments=('/nologo /noconfig /target:library /reference:"{0}" /out:worker-output.dll worker-source.cs' -f $systemDll)
   $child=[Diagnostics.Process]::Start($compile)
   [Console]::WriteLine(('compiler|{0}' -f $child.Id))
   if ([Console]::ReadLine() -cne 'compiler-confirmed') { throw 'compiler-confirmation' }
   $compilerResult=$child.StandardOutput.ReadToEndAsync()
   $compilerError=$child.StandardError.ReadToEndAsync()
   if (-not $child.WaitForExit(5000)) { throw 'compiler-timeout' }
   if ($child.ExitCode -ne 0 -or $compilerError.Result.Length -ne 0) {
     $codes=[regex]::Matches($compilerResult.Result+$compilerError.Result,'CS[0-9]{4}') | ForEach-Object { $_.Value }
     throw ('compiler-failed:' + ($codes -join ':'))
   }
 } finally { $locked.Dispose() }
 $dll=[IO.File]::ReadAllBytes($outputPath)
 if ($dll.Length -gt 1048576) { throw 'compiled-size' }
 $assembly=[Reflection.Assembly]::Load($dll)
 $scanner=$assembly.GetType('StorageT001Probe',$true)
 [Console]::WriteLine(('compiled|{0}|{1}' -f $digest,$clock.ElapsedMilliseconds))
 if ($parts[3] -ceq 'drain') {
   $helper=Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoLogo -NoProfile -NonInteractive -Command "Start-Sleep -Seconds 60"' -WindowStyle Hidden -PassThru
   [Console]::WriteLine(('helper|{0}' -f $helper.Id))
   $helper.WaitForExit()
 } else {
   [Console]::WriteLine($scanner.GetMethod('Run').Invoke($null,@($target,$parts[3])))
 }
} catch {
 $obj=$_.Exception
 while ($null -ne $obj.InnerException) { $obj=$obj.InnerException }
 $code=$obj.Message
 if ($code -notmatch '^[a-z0-9:-]{1,80}$') { $code=$obj.GetType().Name }
 [Console]::WriteLine('probe-failure|' + $code)
 exit 40
}
"""

def checked(ok: bool, what: str) -> None:
    if not ok:
        raise OSError(c.get_last_error(), what)

def query(job, kind, value):
    checked(query_job(job, kind, c.byref(value), c.sizeof(value), None), "query-job")
    return value

def elapsed_ms(start):
    return round(1000 * (time.perf_counter() - start), 3)

def remaining(start):
    seconds = (WORKER_LIMIT_MS - elapsed_ms(start)) / 1000
    if seconds <= 0:
        raise TimeoutError('worker-deadline')
    return seconds


def drain(job):
    time_before = time.perf_counter()
    if query(job, 1, Accounting()).active == 0:
        return elapsed_ms(time_before)
    checked(terminate(job, 1), "terminate-job")
    while elapsed_ms(time_before) < STOP_MS:
        if query(job, 1, Accounting()).active == 0:
            return elapsed_ms(time_before)
        time.sleep(0.01)
    raise RuntimeError("drain-unverified")

def require_ordinary(path):
    for component in (path, *path.parents):
        st = component.stat(follow_symlinks=False)
        if st.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT or not component.is_dir():
            raise RuntimeError("scratch-component-unverified")
    if path.resolve(strict=True) != path:
        raise RuntimeError("scratch-canonical-mismatch")

def fixture_state(root):
    result = []
    for current, dirs, files in os.walk(root, followlinks=False):
        current = Path(current)
        result.append((str(current.relative_to(root)), "directory", 0))
        for name in sorted(dirs):
            path = current / name
            if path.stat(follow_symlinks=False).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                result.append((str(path.relative_to(root)), "junction", os.readlink(path)))
                dirs.remove(name)
        for name in sorted(files):
            path = current / name
            result.append((str(path.relative_to(root)), "file", path.stat().st_size))
    return sorted(result)

def confirm_compiler(job, pid, compile_root, digest):
    h = open_process(0x1000, False, pid)
    checked(h, 'open-compiler')
    try:
        is_member = w.BOOL()
        checked(in_job(h, job, c.byref(is_member)) and is_member.value, 'confirm-compiler-job')
        path = c.create_unicode_buffer(1024)
        size = w.DWORD(len(path))
        checked(process_image(h, 0, path, c.byref(size)), 'compiler-image')
        assert Path(path.value).name.casefold() == 'csc.exe'
        assert hashlib.sha256((compile_root / 'worker-source.cs').read_bytes()).hexdigest() == digest
        try:
            with (compile_root / 'worker-source.cs').open('r+b'):
                raise RuntimeError('verified-source-not-pinned')
        except PermissionError:
            pass
    finally:
        close_handle(h)


def run_once(scratch, target, mode, source, digest, ps, pause_before_attach=False):
    nonce = uuid.uuid4().hex
    compile_root = scratch / ("compile-" + nonce)
    temp = compile_root / "temp"
    compile_root.mkdir()
    temp.mkdir()
    require_ordinary(temp)
    require_ordinary(target)
    assert not compile_root.is_relative_to(target)
    env = dict(os.environ, TEMP=str(temp), TMP=str(temp))
    job = create_job(None, None)
    checked(job, "create-job")
    process = None
    job_attached = False
    started = time.perf_counter()
    output = bytearray()
    errors = bytearray()
    try:
        limits = Limits()
        limits.basic.flags = 0x2000
        checked(set_job(job, 9, c.byref(limits), c.sizeof(limits)), "configure-job")
        command = [ps, "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand",
                   base64.b64encode(BOOTSTRAP.encode("utf-16le")).decode("ascii")]
        process = subprocess.Popen(command, cwd=compile_root, env=env, stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=subprocess.PIPE, creationflags=NO_WINDOW)
        compiler_ready = threading.Event()
        helper_ready = threading.Event()
        race_ready = threading.Event()
        limit_hit = threading.Event()

        def capture(stream, destination, cap, check_helper=False):
            while True:
                chunk = stream.read1(16384)
                if not chunk:
                    return
                if len(destination) + len(chunk) > cap:
                    limit_hit.set()
                    return
                destination.extend(chunk)
                if check_helper and re.search(rb'^compiler\|\d+\r?\n', destination):
                    compiler_ready.set()
                if check_helper and b"\nhelper|" in destination:
                    helper_ready.set()
                if check_helper and b"\nbarrier|before-child-open" in destination:
                    race_ready.set()

        readers = [threading.Thread(target=capture, args=(process.stdout, output, OUTPUT_MAX, True), daemon=True),
                   threading.Thread(target=capture, args=(process.stderr, errors, 4096), daemon=True)]
        for thread in readers:
            thread.start()
        if pause_before_attach:
            time.sleep(0.25)
            assert not output and not errors and not list(temp.iterdir()), "pre-attach-side-effect"
        checked(attach(job, int(process._handle)), "attach-before-input")
        job_attached = True
        part = w.BOOL()
        checked(in_job(int(process._handle), job, c.byref(part)) and part.value, "confirm-attach")
        attached_ms = elapsed_ms(started)
        request = b'|'.join((base64.b64encode(os.fsencode(target)), mode.encode('ascii')))
        assert len(request) <= 16 * 1024
        frame = b'|'.join((digest.encode('ascii'), base64.b64encode(source), request)) + b'\n'
        assert len(frame) <= 92000
        process.stdin.write(frame)
        process.stdin.flush()
        if mode != 'tamper':
            if not compiler_ready.wait(remaining(started)):
                raise RuntimeError('compiler-not-ready:' + output.decode('ascii', 'replace'))
            compiler_match = re.match(rb'compiler\|(\d+)\r?\n', output)
            assert compiler_match is not None
            confirm_compiler(job, int(compiler_match[1]), compile_root, digest)
            process.stdin.write(b'compiler-confirmed\n')
            process.stdin.flush()
        if mode == "race":
            if not race_ready.wait(remaining(started)):
                raise RuntimeError('race-not-ready:' + output.decode('ascii', 'replace'))
            candidate = target / 'replace-here'
            require_ordinary(candidate)
            require_ordinary(target.parent / 'outside')
            candidate.rename(target.parent / 'race-original')
            junction(candidate, target.parent / 'outside')
            process.stdin.write(b'continue\n')
        process.stdin.close()
        if mode == "drain":
            if not helper_ready.wait(remaining(started)):
                raise RuntimeError("helper-not-ready:" + output.decode("ascii", "replace"))
            live = query(job, 1, Accounting())
            helper_match = re.search(rb'\nhelper\|(\d+)\r?\n', output)
            assert helper_match is not None and live.active >= 2 and live.total >= 3
            helper_handle = open_process(0x1000, False, int(helper_match[1]))
            checked(helper_handle, 'open-helper')
            try:
                helper_in_job = w.BOOL()
                checked(in_job(helper_handle, job, c.byref(helper_in_job)) and helper_in_job.value,
                        'confirm-helper-job')
                drain_ms = drain(job)
            finally:
                close_handle(helper_handle)
        else:
            process.wait(timeout=remaining(started))
            drain_ms = drain(job)
        for thread in readers:
            thread.join(1)
            assert not thread.is_alive()
        assert not limit_hit.is_set() and not errors, (mode, len(errors), output.decode('ascii', 'replace'))
        assert query(job, 1, Accounting()).active == 0
        stats = query(job, 1, Accounting())
        peaks = query(job, 9, Limits())
        results = output.decode("ascii").splitlines()
        if mode != 'tamper':
            assert results.pop(0).startswith('compiler|')
            assert {p.name for p in compile_root.iterdir()} == {'temp', 'worker-source.cs', 'worker-output.dll'}, results
            assert hashlib.sha256((compile_root / 'worker-source.cs').read_bytes()).hexdigest() == digest
        if mode == "tamper":
            assert process.returncode == 42 and results == ["bad-source"], results
        else:
            assert results and results[0].split("|")[:2] == ["compiled", digest], results
            assert mode == "drain" or process.returncode == 0, results
            if mode == "drain":
                assert len(results) == 2 and results[1].startswith("helper|"), results
                results[1] = "helper-confirmed"
        return dict(mode=mode, attached_ms=attached_ms, wall_ms=elapsed_ms(started),
                    drain_ms=drain_ms, job_total=stats.total, peak_job_commit_bytes=peaks.peak_job,
                    bootstrap_envelope_bytes=len(frame), request_bytes=len(request), response_bytes=len(output),
                    compiler_temp_entries=len(list(temp.iterdir())), output=results)
    finally:
        if job_attached:
            if query(job, 1, Accounting()).active:
                terminate(job, 1)
        elif process is not None and process.poll() is None:
            process.kill()
        close_handle(job)
        if process is not None:
            process.wait(timeout=2)
            for stream in (process.stdin, process.stdout, process.stderr):
                stream.close()

def junction(path, destination):
    cmd = Path(os.environ['SystemRoot']) / 'System32' / 'cmd.exe'
    assert not path.exists() and path.parent.resolve(strict=True) == path.parent
    require_ordinary(destination)
    subprocess.run([str(cmd), '/d', '/c', 'mklink', '/j', str(path), str(destination)],
                   check=True, capture_output=True, creationflags=NO_WINDOW)
    assert path.is_junction()


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--entries", type=int, default=50000, choices=(1002, 50000))
    args.add_argument("--source-sha256", required=True)
    options = args.parse_args()
    root = Path(__file__).resolve().parent.parent
    source = (root / "benchmarks" / "storage-v430-t001-probe.cs").read_bytes()
    assert len(source) <= SOURCE_MAX and hashlib.sha256(source).hexdigest() == options.source_sha256
    win = Path(os.environ["SystemRoot"]) / "System32"
    token = subprocess.run([win / "whoami.exe", "/groups", "/fo", "csv"], check=True,
                           capture_output=True, creationflags=NO_WINDOW).stdout
    levels = re.findall(rb"S-1-16-(\d+)", token)
    assert levels and {int(level) for level in levels} <= {8192, 8448}, "standard-user-required"
    ps = str(win / "WindowsPowerShell" / "v1.0" / "powershell.exe")
    container = root / "dist"
    container.mkdir(exist_ok=True)
    require_ordinary(container)
    scratch = container / ("storage-v430-t001-" + uuid.uuid4().hex)
    scratch.mkdir()
    require_ordinary(scratch)
    (scratch / "owner.json").write_text(json.dumps({"version": 1, "kind": "t001-probe"}), encoding="utf-8")
    target = scratch / "fixture"
    outside = scratch / "outside"
    outside.mkdir()
    (outside / "sentinel.bin").write_bytes(b"PROBE-OUTSIDE-NOT-IN-SCOPE")
    target.mkdir()
    (target / "discard").mkdir()
    (target / "discard" / "drop.bin").write_bytes(b"discardable")
    (target / "keep.bin").write_bytes(b"keep")
    junction(target / 'junction', outside)
    for item in range(options.entries - 4):
        with (target / ("sample-%05d.bin" % item)).open("xb"):
            pass
    before = fixture_state(target)
    digest = options.source_sha256
    outcomes = []
    for mode in ("scan", "branch", "root", "tamper", "drain"):
        result = run_once(scratch, target, mode, b"//tampered\n" + source if mode == "tamper" else source,
                          digest, ps, pause_before_attach=mode == "scan")
        outcomes.append(result)
        print(json.dumps(result), flush=True)
    assert fixture_state(target) == before
    assert (outside / "sentinel.bin").read_bytes() == b"PROBE-OUTSIDE-NOT-IN-SCOPE"
    completed = outcomes[0]['output'][1].split('|')
    assert int(completed[7]) <= 66 and int(completed[8]) <= 4500 and int(completed[9]) <= 12 * 1024 * 1024
    assert completed[:7] == ["verified", str(options.entries), str(options.entries - 2),
                              "15", "1", "0", "0"], completed
    invalidated = outcomes[1]["output"][1].split("|")
    assert invalidated[:7] == ["verified", str(options.entries), str(options.entries - 3),
                               "4", "1", "1", "1"], invalidated
    root_result = outcomes[2]["output"][1].split("|")
    assert root_result[:2] == ["root-invalid", str(options.entries)], root_result
    race_target = scratch / 'race-fixture'
    race_target.mkdir()
    (race_target / 'replace-here').mkdir()
    (race_target / 'replace-here' / 'in-scope.bin').write_bytes(b'in-scope')
    race = run_once(scratch, race_target, 'race', source, digest, ps)
    print(json.dumps(race), flush=True)
    assert race['output'][-1].startswith('race-blocked|1|0|'), race
    assert (outside / 'sentinel.bin').read_bytes() == b'PROBE-OUTSIDE-NOT-IN-SCOPE'
    print(json.dumps(dict(entries=options.entries, intact_target=True, integrity='medium',
                          staged_invalidation='inject-only', live_reparse_replacement=True,
                          source_sha256=digest, fixture_root_id=scratch.name)))

if __name__ == "__main__":
    main()
