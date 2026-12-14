"""Create only synthetic benchmark trees in a fresh sibling of the worktree."""
from pathlib import Path
import hashlib
import json
import os
import runpy
import sys
import uuid
from types import SimpleNamespace

if not __debug__:
    raise RuntimeError("fixture verification requires assertions")

def marker_bytes(path):
    st = path.stat(follow_symlinks=False)
    if not path.is_file() or st.st_file_attributes & 0x400 or st.st_nlink != 1:
        raise ValueError("unverified fixture marker")
    return path.read_bytes()

f = runpy.run_path(str(Path(__file__).with_name("storage-v430-fixtures.py")))
workspace = Path(__file__).resolve().parent.parent
parent = workspace.parent
f["ordinary_directory"](parent)
f["medium_sid"]()
if len(sys.argv) == 1:
    batch = parent / ("PA-S07-" + uuid.uuid4().hex)
    batch.mkdir()
    identity = f["ordinary_directory"](batch)
    marker = dict(name=batch.name, identity=identity, device=batch.stat().st_dev)
    f["put"](batch / "owner.json", json.dumps(marker).encode())
    for name, count in [("tree-10k", 10000), ("tree-50k", 50000)]:
        f["fixed_tree"](batch / name, count, 110)
    f["mixed_tree"](SimpleNamespace(path=batch))
else:
    batch = Path(sys.argv[1])
    import re
    assert batch.parent == parent and re.fullmatch("PA-S07-[a-f0-9]{32}", batch.name)
    identity = f["ordinary_directory"](batch)
    marker = json.loads(marker_bytes(batch / "owner.json"))
    assert marker == dict(name=batch.name, identity=identity, device=batch.stat().st_dev)

def oracle(root):
    f["ordinary_directory"](root)
    files = []
    directories = 0
    digest = hashlib.sha256()
    unit = f["cluster_bytes"](root.anchor)
    allocated = 0
    for folder, children, names in os.walk(root, onerror=lambda error: fail(error)):
        children.sort()
        directories += len(children)
        for child in children:
            f["ordinary_directory"](Path(folder) / child)
        for name in sorted(names):
            p = Path(folder) / name
            st = p.stat(follow_symlinks=False)
            assert st.st_nlink == 1 and not (st.st_file_attributes & 0x400)
            rel = str(p.relative_to(root))
            size = st.st_size
            allocation = f["allocated_by_extents"](p, unit)
            allocated += allocation
            files.append((rel, size))
            digest.update(json.dumps([rel, st.st_ino, size, allocation]).encode())
    matched = sorted((row for row in files if root.name != "mixed-size" or row[1] > 10**9),
                     key=lambda row: (-row[1], row[0]))
    return dict(entries=len(files)+directories, files=len(files), logical=sum(s for _,s in files),
                allocated=allocated, matched=len(matched), top=matched[:20], fingerprint=digest.hexdigest())

def fail(error):
    raise error

manifest = {name: oracle(batch / name) for name in ("tree-10k", "tree-50k", "mixed-size")}
for name, expected in zip(manifest, [(10000,9890),(50000,49890),(255,154)]):
    assert (manifest[name]["entries"], manifest[name]["files"]) == expected
raw = json.dumps(manifest, sort_keys=True).encode("ascii")
path = batch / "fixture-manifest.json"
if len(sys.argv) == 1:
    f["put"](path, raw)
else:
    assert raw == marker_bytes(path)
assert f["ordinary_directory"](batch) == identity
print(batch)
