"""Evaluate the frozen S07 run without re-running any sample."""
import json
from pathlib import Path
import statistics
import sys

evidence = Path(sys.argv[1])
summary = {}
def measure(count, logical):
    return dict(fileCount=count, logicalBytes=str(logical), allocatedBytes="0", allocatedKnownBytes="0",
                allocationUnknownFiles=0, estimatedReclaimableBytes=None)

def mixed(r):
    details = r["mixedFields"]
    if not details or not r["oracleOk"]:
        return False
    total = measure(154, 29000003157)
    if r["measurements"] != total or details["categories"] != [dict(category="unknown", measurements=total)]:
        return False
    dirs = details["directories"]
    names = {row["path"] for row in dirs["rows"]}
    if not (len(names) == len(dirs["rows"]) == 100 and names <= {"bucket-%03d"%i for i in range(101)}
            and all(row["measurements"] == measure(1,1) and row["status"] == "completed" for row in dirs["rows"])
            and dirs["omitted"] == measure(1,1) and dirs["directFiles"] == measure(53,29000003056)):
        return False
    return (all(row["allocatedBytes"] == "0" and row["category"] == "unknown"
                and row["evidence"] == "insufficient-metadata" for row in details["files"])
            and r["coverage"]["displayedFiles"] == 20 and r["coverage"]["displayedDirectories"] == 100
            and all(v == 0 for k,v in r["coverage"].items() if k.startswith("skipped") or k in ("unreadable","invalidatedEntries"))
            and r["limitations"] == [])

for cohort in ("tree-10k", "mixed-size", "tree-50k", "cycles"):
    count = 20 if cohort == "cycles" else 5
    samples = [json.loads((evidence / f"{cohort}-{i}.json").read_bytes()) for i in range(1,count+1)]
    timings = [r["clickToGridReadyMs"] for r in samples]
    complete = sum(r["status"] == "completed" and r["oracleOk"] for r in samples)
    drained = sum(all(r[k] for k in ("JobEmpty","ChildExited","leaseReleased","callbackSettled"))
                  and r["Pid"] > 0 and r["birthFileTime"] > 0 for r in samples)
    cancellations = sum(r["cancel"] and r["status"].startswith("Đã hủy") and r["cancelledToReadyMs"] is not None for r in samples)
    summary[cohort] = dict(samples=count, completedWithOracle=complete, cancelled=cancellations, drained=drained,
        minMs=min(timings), medianMs=statistics.median(timings), maxMs=max(timings), warmMs=timings,
        handlesAfter=[r["settledHandles"] for r in samples], privateBytesAfter=[r["settledPrivateBytes"] for r in samples],
        peakCombinedWorkingSet=max(r["peakWs"] for r in samples), peakCombinedPrivate=max(r["peakPrivate"] for r in samples),
        mixedDetailMatches=sum(mixed(r) for r in samples) if cohort=="mixed-size" else None,
        pipeOpenAtReturn={key:sum(not r["ownership"][key] for r in samples)
                          for key in ("stdinClosed","stdoutClosed","stderrClosed")},
        ownedClosed=sum(all(r["ownership"].values()) for r in samples),
        passed=(all(all(r["ownership"].values()) for r in samples) and (cohort!="mixed-size" or all(mixed(r) for r in samples)) and complete == (10 if cohort=="cycles" else count) and cancellations == (10 if cohort=="cycles" else 0)
                and drained == count and (cohort!="tree-50k" or statistics.median(timings)<=3000)))
summary["baseline"] = "UNSUPPORTED FOR DIRECT COMPARISON"
summary["passed"] = all(summary[key]["passed"] for key in ("tree-10k","mixed-size","tree-50k","cycles"))
for name in ("timeout","close"):
    row=json.loads((evidence/(name+".json")).read_bytes())
    ok=all(row[k] for k in ("JobEmpty","ChildExited","callbackSettled","leaseReleased")) and all(row["ownership"].values())
    ok=ok and (row["IsDisposed"] if name=="close" else row["elapsedMs"]>=10000 and "Worker" in row["code"])
    summary[name]={"passed":ok}
    summary["passed"] &= ok
with (evidence/"summary.json").open("x") as output:
    print(json.dumps(summary, ensure_ascii=True, indent=2), file=output)
print("S07 cohorts:", {k:v["passed"] for k,v in summary.items() if isinstance(v,dict)})
sys.exit(0 if summary["passed"] else 1)
