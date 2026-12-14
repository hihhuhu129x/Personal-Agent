"""Run Cleaner DPI cohorts on the interactive Windows desktop and restore its display."""
import argparse
import ctypes as c
import json
from pathlib import Path
import struct
import sys
import subprocess as sp
import time

user32 = c.windll.user32
root = Path(__file__).resolve().parent.parent


def native_state():
    # DPI awareness and work area must be read in a fresh process after scale changes.
    probe = """import ctypes as c,json,struct
u=c.windll.user32;u.SetProcessDPIAware()
r=(c.c_long*4)()
assert u.SystemParametersInfoW(48,0,c.byref(r),0)
m=c.create_string_buffer(220);struct.pack_into('<H',m,68,220)
assert u.EnumDisplaySettingsW(None,-1,m)
print(json.dumps({'dpi':u.GetDpiForSystem(),'resolution':struct.unpack_from('<II',m,172),'work':list(r)}))
"""
    return json.loads(sp.check_output([sys.executable, "-c", probe]))


def display_mode():
    raw = c.create_string_buffer(220)
    struct.pack_into("<H", raw, 68, 220)
    if not user32.EnumDisplaySettingsW(None, -1, raw):
        raise RuntimeError("Cannot capture current display mode")
    return raw


def apply_mode(raw):
    if user32.ChangeDisplaySettingsW(raw, 2) or user32.ChangeDisplaySettingsW(raw, 0):
        raise RuntimeError("Windows did not accept the display mode")


def relative_scale(new_value=None):
    paths_count, modes_count = c.c_uint(), c.c_uint()
    if user32.GetDisplayConfigBufferSizes(2,c.byref(paths_count),c.byref(modes_count)):
        raise RuntimeError("Cannot read display topology")
    paths = c.create_string_buffer(paths_count.value * 72)
    modes = c.create_string_buffer(modes_count.value * 64)
    if user32.QueryDisplayConfig(2,c.byref(paths_count),paths,c.byref(modes_count),modes,None) or paths_count.value != 1:
        raise RuntimeError("DPI runner requires one active display")
    source = paths.raw[:12]
    query = c.create_string_buffer(struct.pack("<iI",-3,32)+source+b"\0"*12,32)
    if user32.DisplayConfigGetDeviceInfo(query):
        raise RuntimeError("Cannot read native scale")
    low, current, high = struct.unpack_from("<iii",query,20)
    if new_value is not None and current != new_value:
        if not low <= new_value <= high:
            raise RuntimeError("Requested scale outside native bounds")
        change = c.create_string_buffer(struct.pack("<iI",-4,24)+source+struct.pack("<i",new_value),24)
        if user32.DisplayConfigSetDeviceInfo(change):
            raise RuntimeError("Windows rejected the native scale")
    return current


def wait_for(predicate):
    deadline = time.monotonic()+12
    while True:
        state = native_state()
        if predicate(state):
            return state
        if time.monotonic()>=deadline:
            raise RuntimeError(f"Display did not settle: {state}")
        time.sleep(.3)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--evidence", type=Path, required=True)
    parser.add_argument("--dpi", type=int, choices=[96,120,144], nargs="+", default=[96,120,144])
    args = parser.parse_args()
    evidence = args.evidence.resolve()
    if evidence.parent != root / "dist":
        raise ValueError("Evidence must be a new directory directly under dist")
    evidence.mkdir()
    before = native_state()
    original_mode = display_mode()
    original_scale = relative_scale()
    scales = [96,120,144]
    original_index = scales.index(before["dpi"])
    record = {"before": before,"cohorts":{}}
    def save():
        (evidence/"display.json").write_text(json.dumps(record,indent=2)+"\n",encoding="utf8")
    save()
    try:
        for dpi in args.dpi:
            requested_scale = original_scale + scales.index(dpi)-original_index
            if dpi == 96:
                relative_scale(requested_scale)
            mode = display_mode()
            struct.pack_into("<I",mode,72,0x180000)
            resolution = [1280,720] if dpi==96 else before["resolution"]
            struct.pack_into("<II",mode,172,*resolution)
            apply_mode(mode)
            if dpi != 96:
                relative_scale(requested_scale)
            state = wait_for(lambda v:v["dpi"]==dpi and v["resolution"]==resolution and
                (dpi!=96 or v["work"]==[0,0,1280,680]))
            run_dir = evidence/f"dpi-{dpi}"
            run_dir.mkdir()
            with (run_dir/"run.txt").open("xb") as log:
                result=sp.run(["powershell","-NoProfile","-STA","-ExecutionPolicy","Bypass","-File",
                    str(root/"benchmarks/cleaner-winforms.ps1"),"-Mode","Native","-ExpectedDpi",str(dpi),
                    "-Source",str(root),"-Evidence",str(run_dir)],cwd=root,stdout=log,stderr=sp.STDOUT,timeout=100)
            record["cohorts"][str(dpi)]={"display":state,"exit":result.returncode}
            save()
            if result.returncode:
                raise RuntimeError(f"Native Cleaner gate failed at {dpi} DPI. See raw output.")
    finally:
        try:
            relative_scale(original_scale)
        finally:
            apply_mode(original_mode)
            record["restored"]=wait_for(lambda v:v==before)
            save()


if __name__=="__main__":
    main()
