namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.IO;
    using System.Runtime.InteropServices;
    using System.Text;
    using System.Threading;
    using System.Web.Script.Serialization;

    public static class StorageStageProbe
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetShortPathNameW(string path, StringBuilder buffer, int size);

        private static void Need(bool condition, string label)
        { if (!condition) throw new IOException(label); }

        private static byte[] Input(string scope, string threshold = null)
        {
            return StorageScanContract.Serialize(new Dictionary<string, object> {
                { "version", 1 }, { "kind", "storage-scan" }, { "engine", "win32-strict" }, { "operation", "scan" },
                { "owner", new Dictionary<string, object> { { "runId", "stage-probe" }, { "generation", 7 } } },
                { "selection", new Dictionary<string, object> { { "localRoot", scope }, { "thresholdBytes", threshold } } },
                { "limits", StorageScanContract.Limits() }
            });
        }

        private static Dictionary<string, object> Object(object value)
        { return (Dictionary<string, object>)value; }

        private static Dictionary<string, object> Observe(string scope, Action barrier, Func<int?> fail, Action<string> entry = null)
        {
            byte[] input = Input(scope);
            return StorageScanContract.Result(StorageWindows.Observe(input, () => false, null, barrier, fail, entry),
                StorageScanContract.Request(input));
        }

        private static bool MoveBlocked(string path)
        {
            try { Directory.Move(path, path + "-forbidden"); }
            catch (IOException error)
            {
                int code = error.HResult & 0xffff;
                return code == 32 || code == 5;
            }
            catch (UnauthorizedAccessException) { return true; }
            Directory.Move(path + "-forbidden", path);
            throw new IOException("test-move-was-not-blocked");
        }

        private static void CheckNoSentinels(object report)
        {
            string json = Json.Serialize(report);
            foreach (string sentinel in new [] { "outside-sentinel", "cross-volume-sentinel", "access-sentinel", "scope-sentinel", "cookies.sqlite",
                "cookie.json", "keypair.json", "wallet-backup", "ghp_", "T002-SENTINEL-ADS", "offline.bin", "hardlink-" })
                Need(json.IndexOf(sentinel, StringComparison.OrdinalIgnoreCase) < 0, "sentinel-present");
        }

        public static string AllocationAudit(string source, string scope)
        {
            var oracle = Object(Json.DeserializeObject(File.ReadAllText(Path.Combine(Path.GetDirectoryName(scope), "audit.json"))));
            using (var worker = StorageScanBridge.PrepareAsync(new TrustedIntegrity(source), CancellationToken.None).GetAwaiter().GetResult())
            {
                var reply = worker.Run(Input(scope), CancellationToken.None, null);
                Need(reply.Code == null && (string)reply.Report["status"] == "completed", "allocation-audit-report");
                var rows = (List<object>)reply.Report["files"];
                Need(rows.Count == oracle.Count - 2 && (int)Object(reply.Report["coverage"])["skippedHardLinks"] == 2, "allocation-audit-links");
                foreach (var value in rows)
                {
                    var row = Object(value);
                    var expected = Object(oracle[(string)row["path"]]);
                    Need(object.Equals(expected["links"], 1) && object.Equals(row["logicalBytes"], expected["logical"].ToString())
                        && object.Equals(row["allocatedBytes"], expected["oracle"].ToString()), "allocation-audit:" + row["path"]);
                }
                return Json.Serialize(rows);
            }
        }

        private static void CheckAllocation(Dictionary<string, object> report, string batch)
        {
            var manifest = Object(Json.DeserializeObject(File.ReadAllText(Path.Combine(batch, "fixture-manifest.json"))));
            var expected = Object(manifest["edgeAllocation"]);
            var rows = (List<object>)report["files"];
            int verified = 0;
            bool unicode = false, longPath = false;
            foreach (object row in rows)
            {
                var item = Object(row);
                string path = (string)item["path"];
                unicode |= path == "ảnh-CJK-測.bin";
                longPath |= path.EndsWith("dài.bin", StringComparison.Ordinal) && path.Length > 260;
                object value;
                if (!expected.TryGetValue(path, out value)) continue;
                var pair = Object(value);
                Need(Convert.ToString(pair["allocatedBytes"]) == (string)item["allocatedBytes"],
                    "fixture-allocation-disagrees:" + item["path"] + ":" + item["allocatedBytes"]);
                Need(Convert.ToString(pair["logicalBytes"]) == (string)item["logicalBytes"], "fixture-logical-disagrees");
                verified++;
            }
            Need(verified == 3 && unicode && longPath, "missing-allocation-or-path-rows");
        }

        private static void CheckAggregation(Dictionary<string, object> report, Dictionary<string, object> oracle)
        {
            Need((string)report["status"] == "completed", "aggregation-status");
            var rows = (List<object>)report["files"];
            Need(rows.Count == oracle.Count && (int)Object(report["coverage"])["skippedHardLinks"] == 2, "aggregation-coverage");
            long direct = 0, nested = 0, allocation = 0;
            foreach (object value in rows)
            {
                var row = Object(value);
                string path = (string)row["path"];
                var expected = (object[])oracle[path];
                long logical = Convert.ToInt64(expected[1]);
                Need(object.Equals(row["category"], expected[0]) && (string)row["logicalBytes"] == logical.ToString()
                    && object.Equals(row["allocatedBytes"], expected[2].ToString()), "aggregation-row:" + path);
                if (path.Contains("\\")) nested += logical; else direct += logical;
                allocation += Convert.ToInt64(expected[2]);
            }
            var dirs = Object(report["directories"]);
            var children = (List<object>)dirs["rows"];
            Need(children.Count == 1 && object.Equals(Object(dirs["directFiles"])["logicalBytes"], direct.ToString())
                && object.Equals(Object(Object(children[0])["measurements"])["logicalBytes"], nested.ToString()), "nested-bucket");
            Need(object.Equals(Object(report["measurements"])["allocatedBytes"], allocation.ToString()), "stream-allocation");
            Need(((List<object>)report["categories"]).Count == oracle.Count, "category-count");
        }

        private static void CheckPolicy()
        {
            Need(StorageWindows.TagReject(0x400, unchecked((int)0x9000101A)) == "skippedCloud",
                "cloud-reparse-tag");
            Need(StorageWindows.TagReject(0x400000, 0) == "skippedCloud", "cloud-recall-attribute");
            Need(StorageWindows.TagReject(0x400, unchecked((int)0xA000000C)) == "skippedLinks",
                "non-cloud-reparse-tag");
            foreach (string name in new [] { "cookie.sqlite", "cookies.sqlite", "backupCookies.json", "apiKey.txt",
                "wallet-backup", "keypair.json", "id_ed25519.pub", "cert.p12", "test-" + "ghp_" + "abcdefghijklmnopqrst",
                "test-" + "sk-test-" + "abcdefghijklmnopqrstuvwxyz" })
                Need(StoragePolicy.Sensitive(name), "managed-privacy-parity");
            foreach (string name in new [] { "cookiecutter.yml", "cookiesheet.png", "ảnh-CJK-測.bin", "my.keynote" })
                Need(!StoragePolicy.Sensitive(name) && StoragePolicy.SafeComponent(name), "managed-allow-parity");
            foreach (string badRoot in new [] { @"\\server\share", @"D:leaf", @"\\?\D:\fixture", @"D:\fixture\..\sample",
                @"D:\fixture\AUX.txt", @"D:\fixture\ads:stream", @"D:\fixture\cookies" })
                Need(StoragePolicy.RootError(badRoot) != null, "invalid-root-accepted");
        }

        private static void BranchRace(string batch)
        {
            string root = Path.Combine(batch, "race-branch");
            string leaf = Path.Combine(root, "active");
            string retired = Path.Combine(batch, "race-branch-retired");
            bool moved = false, replacement = false;
            try
            {
                var report = Observe(root, () =>
                {
                    Need(MoveBlocked(root), "root-not-pinned");
                    Directory.Move(leaf, retired);
                    moved = true;
                    Directory.CreateDirectory(leaf);
                    replacement = true;
                }, null);
                var coverage = Object(report["coverage"]);
                var categories = (List<object>)report["categories"];
                var dirs = Object(report["directories"]);
                Need((string)report["status"] == "partial" && (int)coverage["eligibleFiles"] == 0
                    && (int)coverage["invalidatedEntries"] == 1 && (string)Object(report["measurements"])["logicalBytes"] == "0"
                    && categories.Count == 0 && ((List<object>)dirs["rows"]).Count == 0
                    && ((List<object>)report["files"]).Count == 0, "branch-contribution-retained");
            }
            finally
            {
                if (replacement) Directory.Delete(leaf, false);
                if (moved) Directory.Move(retired, leaf);
            }
        }

        private static void FileRace(string batch)
        {
            string root = Path.Combine(batch, "race-root");
            string original = Path.Combine(root, "replace-file.bin");
            string retired = Path.Combine(batch, "file-race-original");
            bool moved = false, replacement = false;
            using (var file = new FileStream(original, FileMode.CreateNew)) file.WriteByte(25);
            try
            {
                var report = Observe(root, null, null, name =>
                {
                    if (name != "replace-file.bin" || moved) return;
                    File.Move(original, retired);
                    moved = true;
                    using (var file = new FileStream(original, FileMode.CreateNew)) file.WriteByte(50);
                    replacement = true;
                });
                Need(moved && (string)report["status"] == "partial"
                    && (int)Object(report["coverage"])["invalidatedEntries"] == 1
                    && !Json.Serialize(report["files"]).Contains("replace-file.bin"), "stale-leaf-retained");
            }
            finally
            {
                if (replacement) File.Delete(original);
                if (moved) File.Move(retired, original);
                File.Delete(original); // exact synthetic file created by the harness
            }
        }

        private static bool CheckAlias(StorageScanBridge session, string batch)
        {
            string parent = Path.Combine(Path.GetTempPath(), Path.GetFileName(batch) + "-outside");
            string guard = Path.Combine(parent, "cross-volume-sentinel.bin");
            Need(File.Exists(guard) && File.ReadAllText(guard) == "T002-CROSS-VOLUME", "alias-fixture-owner");
            var buffer = new StringBuilder(2048);
            string longName = Path.Combine(parent, "private-wallet-folder");
            uint length = GetShortPathNameW(longName, buffer, buffer.Capacity);
            Need(length > 0 && length < buffer.Capacity, "alias-query-failed");
            string component = Path.GetFileName(buffer.ToString());
            if (String.Equals(component, "private-wallet-folder", StringComparison.OrdinalIgnoreCase)) return false;
            Need(!StoragePolicy.Sensitive(component), "alias-preflight-not-isolated");
            var reply = session.Run(Input(Path.Combine(parent, component)), CancellationToken.None, null);
            Need(reply.Report != null && (string)reply.Report["status"] == "unavailable" &&
                ((List<object>)reply.Report["limitations"]).Contains("sensitive-scope") && reply.Report["files"] == null,
                "sensitive-alias-retained");
            return true;
        }

        private static void RootInvalidation(string batch)
        {
            string root = Path.Combine(batch, "race-root");
            var original = File.GetAttributes(root);
            try
            {
                var report = Observe(root, () => File.SetAttributes(root, original | FileAttributes.Offline), null);
                Need((string)report["status"] == "unavailable" && ((List<object>)report["limitations"]).Contains("root-changed")
                    && report["scope"] == null && report["measurements"] == null && report["coverage"] == null
                    && report["files"] == null && report["directories"] == null && report["categories"] == null,
                    "root-invalid-data-retained");
            }
            finally { File.SetAttributes(root, original); }
        }

        private static void JunctionRace(string batch, string edge)
        {
            string root = Path.Combine(batch, "race-root");
            string leaf = Path.Combine(root, "active");
            string retired = Path.Combine(batch, "race-root-retired");
            string junction = Path.Combine(edge, "outside-junction");
            bool moved = false, swapped = false;
            try
            {
                var report = Observe(root, null, null, name =>
                {
                    if (name != "active" || moved) return;
                    Need((File.GetAttributes(junction) & FileAttributes.ReparsePoint) != 0, "missing-junction");
                    Directory.Move(leaf, retired);
                    moved = true;
                    Directory.Move(junction, leaf);
                    swapped = true;
                });
                var coverage = Object(report["coverage"]);
                Need(swapped && (int)coverage["skippedLinks"] == 1 && (int)coverage["eligibleFiles"] == 0,
                    "junction-race-not-contained");
                CheckNoSentinels(report);
            }
            finally
            {
                if (swapped) Directory.Move(leaf, junction);
                if (moved) Directory.Move(retired, leaf);
            }
        }

        internal static bool DuplicateSample { get; private set; }
        private static string phase;
        private static Action cutoff, branchBarrier;
        internal static void FramePoint(string at) { if (phase == at) cutoff(); }
        internal static void BeforeRequest(Stream stdout)
        {
            if (phase != "waiting-for-input" && phase != "worker-timeout") return;
            if (phase == "waiting-for-input") cutoff();
            // Both processes wait for input. Job drain must close the child's end of the pipe.
            stdout.ReadByte();
        }
        internal static void BeforeBuild() { if (branchBarrier != null) branchBarrier(); }

        public static string CommitBarriers(string root, string batch)
        {
            var integrity = new TrustedIntegrity(root);
            Need(integrity.Verify(), "integrity");
            using (var worker = StorageScanBridge.PrepareAsync(integrity, CancellationToken.None).GetAwaiter().GetResult())
            {
                var request = Input(Path.Combine(batch, "race-root"));
                var valid = worker.Run(request, CancellationToken.None, null);
                Need(valid.Report != null, "duplicate-test-source");
                using (var frames = new MemoryStream())
                {
                    for (int i = 0; i < 2; i++)
                    {
                        frames.WriteByte(2);
                        StorageScanContract.WriteFrame(frames, StorageScanContract.Serialize(valid.Report), StorageScanContract.ResultLimit);
                    }
                    frames.Position = 0;
                    var parser = typeof(StorageScanBridge).GetMethod("ReadResult",
                        System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
                    bool rejected = false;
                    var receipt = new StorageScanBridge.Lifecycle();
                    try { parser.Invoke(null, new object[] { frames, StorageScanContract.Request(request), null,
                        CancellationToken.None, receipt }); }
                    catch (System.Reflection.TargetInvocationException ex)
                    { rejected = ex.InnerException is IOException && ex.InnerException.Message == "storage-result-order"; }
                    Need(rejected && receipt.ValidatedAt == 0, "duplicate-terminal-accepted");
                    Console.WriteLine("duplicate terminal: rejected before commit");
                }
                var timeoutLife = new StorageScanBridge.Lifecycle();
                phase = "worker-timeout";
                var elapsed = System.Diagnostics.Stopwatch.StartNew();
                StorageBridgeReply timeout;
                try { timeout = worker.Run(Input(Path.Combine(batch, "race-root")), CancellationToken.None, null, timeoutLife); }
                finally { phase = null; }
                Console.WriteLine(Json.Serialize(new { point = "worker-timeout", timeout.Code, elapsedMs = elapsed.ElapsedMilliseconds,
                    timeoutLife.JobEmpty, timeoutLife.ChildExited }));
                Need(timeout.Code == "worker-timeout" && timeout.Report == null && timeoutLife.JobEmpty
                    && timeoutLife.ChildExited && elapsed.ElapsedMilliseconds >= 10000, "timeout-lifecycle");

                foreach (var point in new [] { "waiting-for-input", "before-validate", "after-validate" })
                using (var source = new CancellationTokenSource())
                {
                    bool reached = false;
                    phase = point;
                    cutoff = () => { reached = true; source.Cancel(); };
                    var life = new StorageScanBridge.Lifecycle();
                    StorageBridgeReply reply;
                    try { reply = worker.Run(Input(Path.Combine(batch, "race-root")), source.Token, null, life); }
                    finally { phase = null; cutoff = null; }
                    Console.WriteLine(Json.Serialize(new { point, reached, reply.Code, payload = reply.Report != null,
                        life.ReceivedAt, life.ValidatedAt, life.CancelledAt, life.JobEmpty, life.ChildExited, jobDrainMs = TimeSpan.FromTicks(life.DrainTicks).TotalMilliseconds }));
                    Need(life.CancelledAt > 0 && (point != "waiting-for-input" || life.ReceivedAt == 0)
                        && (point != "after-validate" || life.ReceivedAt > 0 && life.ValidatedAt >= life.ReceivedAt
                            && life.ValidatedAt <= life.CancelledAt)
                        && (point != "before-validate" || life.ReceivedAt > 0 && life.ReceivedAt <= life.CancelledAt
                            && (life.ValidatedAt == 0 || life.ValidatedAt >= life.CancelledAt)), "cutoff-clock");
                    bool cancelled = reply.Report == null && reply.Code == "cancelled";
                    bool verifiedPartial = point == "after-validate" && reply.Code == null && reply.Report != null
                        && object.Equals(reply.Report["status"], "partial")
                        && ((List<object>)reply.Report["limitations"]).Contains("cancelled");
                    Need(reached && life.JobEmpty && life.ChildExited && (cancelled || verifiedPartial),
                        "cancel-cutoff:" + point);
                }
            }

            // Change only the eligibility of the synthetic child. No path is redirected.
            string parent = Path.Combine(batch, "race-branch");
            string child = Path.Combine(parent, "active");
            bool ancestorPinned = false;
            var pinned = Observe(child, () => { ancestorPinned = MoveBlocked(parent); }, null);
            Need(ancestorPinned && (string)pinned["status"] == "completed", "ancestor-pin");
            Console.WriteLine(Json.Serialize(new { point = "ancestor-pin", ancestorPinned, status = pinned["status"] }));
            var rootAttributes = File.GetAttributes(parent);
            var original = File.GetAttributes(child);
            Need((original & (FileAttributes.ReparsePoint | FileAttributes.Offline)) == 0, "unexpected-child");
            bool changed = false;
            try
            {
                branchBarrier = () => { File.SetAttributes(child, original | FileAttributes.Offline); changed = true; };
                var report = Observe(parent, null, null);
                var dirs = (List<object>)Object(report["directories"])["rows"];
                int files = ((List<object>)report["files"]).Count;
                int groups = ((List<object>)report["categories"]).Count;
                string logical = (string)Object(report["measurements"])["logicalBytes"];
                Console.WriteLine(Json.Serialize(new { point = "after-recheck-before-build", changed, files, groups, logical,
                    eligible = Object(report["coverage"])["eligibleFiles"], directoryCount = dirs.Count,
                    directoryState = dirs.Count == 0 ? null : Object(dirs[0])["status"], status = report["status"] }));
                Need((string)Object(report["measurements"])["allocatedBytes"] == "0"
                    && (int)Object(report["coverage"])["invalidatedEntries"] == 1
                    && ((List<object>)report["limitations"]).Contains("branch-changed"), "late-branch-coverage");
                Need(changed && files == 0 && groups == 0 && logical == "0" && dirs.Count == 0
                    && (int)Object(report["coverage"])["eligibleFiles"] == 0
                    && (string)report["status"] == "partial", "post-recheck-branch-still-reported");
            }
            finally
            {
                branchBarrier = null;
                if (changed) File.SetAttributes(child, original);
            }
            try
            {
                branchBarrier = () => File.SetAttributes(parent, File.GetAttributes(parent) | FileAttributes.Offline);
                var report = Observe(parent, null, null);
                Need((string)report["status"] == "unavailable" && report["coverage"] == null && report["files"] == null
                    && report["categories"] == null && report["directories"] == null && report["measurements"] == null,
                    "late-root-data");
            }
            finally { branchBarrier = null; File.SetAttributes(parent, rootAttributes); }

            try
            {
                DuplicateSample = true;
                var report = Observe(Path.Combine(batch, "mixed-size"), null, null);
                var coverage = Object(report["coverage"]);
                var dirs = (List<object>)Object(report["directories"])["rows"];
                int partial = 0;
                foreach (var item in dirs)
                {
                    var bucket = Object(item);
                    var sum = Object(bucket["measurements"]);
                    if ((string)bucket["status"] == "partial")
                    {
                        partial++;
                        Need((int)sum["fileCount"] == 0 && (string)sum["logicalBytes"] == "0"
                            && (string)sum["allocatedBytes"] == "0", "duplicate-bucket-measure");
                    }
                }
                Console.WriteLine(Json.Serialize(new { point = "synthetic-duplicate-id", partial,
                    eligible = coverage["eligibleFiles"], invalidated = coverage["invalidatedEntries"] }));
                Need(partial == 2 && (int)coverage["invalidatedEntries"] == 2 && (int)coverage["eligibleFiles"] == 152
                    && (string)report["status"] == "partial", "duplicate-directory-state");
            }
            finally { DuplicateSample = false; }
            return "commit barriers: pass";
        }

        public static string CancelBarrier(string root, string tree)
        {
            var integrity = new TrustedIntegrity(root);
            Need(integrity.Verify(), "integrity");
            using (var worker = StorageScanBridge.PrepareAsync(integrity, CancellationToken.None).GetAwaiter().GetResult())
            using (var cancel = new CancellationTokenSource())
            using (var entered = new ManualResetEventSlim())
            using (var release = new ManualResetEventSlim())
            using (var finished = new ManualResetEventSlim())
            {
                var lifecycle = new StorageScanBridge.Lifecycle();
                var elapsed = System.Diagnostics.Stopwatch.StartNew();
                long endTicks = 0;
                var run = System.Threading.Tasks.Task.Run(() => worker.Run(Input(tree), cancel.Token, visited => {
                    entered.Set();
                    try { release.Wait(8000); }
                    finally { Interlocked.Exchange(ref endTicks, elapsed.Elapsed.Ticks); finished.Set(); }
                }, lifecycle));
                try
                {
                    Need(entered.Wait(8000), "progress-not-observed");
                    cancel.Cancel();
                    bool returned = run.Wait(1500);
                    bool pending = !finished.IsSet;
                    string response = returned ? run.Result.Code : "waiting";
                    Console.WriteLine(Json.Serialize(new { caseId = "cancel-pending-progress", nativeWorker = true,
                        progressObserved = true, returnedBeforeRelease = returned, callbackPending = pending,
                        response = response, payload = returned && run.Result.Report != null }));
                    Need(!returned || !pending || response == "cleanup-unverified", "exchange-lifecycle-unverified");
                }
                finally
                {
                    release.Set();
                    cancel.Cancel();
                    Need(run.Wait(12000) && (!entered.IsSet || finished.Wait(2000)), "barrier-drain");
                }
                Need(lifecycle.JobEmpty && lifecycle.ChildExited, "native-drain");
                try { lifecycle.HostCompletion.Wait(2000); } catch (AggregateException) { }
                Need(lifecycle.HostCompletion.IsCompleted && finished.IsSet, "host-completion");
                Console.WriteLine(Json.Serialize(new { pid = lifecycle.Pid, childExited = lifecycle.ChildExited,
                    jobActiveZero = lifecycle.JobEmpty, jobDrainMs = TimeSpan.FromTicks(lifecycle.DrainTicks).TotalMilliseconds,
                    callbackEndedMsFromStart = TimeSpan.FromTicks(endTicks).TotalMilliseconds, code = run.Result.Code }));
                if (run.Result.Code == "cleanup-unverified")
                    Need(worker.Run(Input(tree), CancellationToken.None, null).Code == "cleanup-unverified", "retry-not-latched");
            }
            return "cancel-pending-progress: pass";
        }

        public static string Run(string root, string folder)
        {
            var integrity = new TrustedIntegrity(root);
            Need(integrity.Verify(), "manifest");
            CheckPolicy();
            string batch = Path.GetDirectoryName(folder);
            string boundary = "not-run";
            bool alias = false;
            using (var session = StorageScanBridge.PrepareAsync(integrity, CancellationToken.None).GetAwaiter().GetResult())
            {
                byte[] payload = Input(folder);
                var first = session.Run(payload, CancellationToken.None, null);
                Need(first.Report != null && first.Code == null && (string)first.Report["status"] == "partial",
                    "storage-run:" + first.Code);
                var coverage = Object(first.Report["coverage"]);
                var oracle = Object(Json.DeserializeObject(File.ReadAllText(Path.Combine(batch, "fixture-manifest.json"))));
                CheckAggregation(session.Run(Input(Path.Combine(batch, "aggregation")), CancellationToken.None, null).Report,
                    Object(oracle["aggregation"]));
                object cross;
                int expectedLinks = oracle.TryGetValue("crossVolumeJunction", out cross) && object.Equals(cross, true) ? 2 : 1;
                Need((int)coverage["skippedLinks"] == expectedLinks && (int)coverage["skippedHardLinks"] == 2
                    && (int)coverage["skippedCloud"] == 1 && (int)coverage["skippedSensitive"] >= 7
                    && (int)coverage["unreadable"] >= 1, "edge-coverage");
                if (expectedLinks == 2) alias = CheckAlias(session, batch);
                CheckAllocation(first.Report, batch);
                CheckNoSentinels(first.Report);
                Need(session.Run(new byte[] { 1 }, CancellationToken.None, null).Code == "invalid-result", "invalid-input-result");
                Need(session.Run(payload, new CancellationToken(true), null).Code == "cancelled", "pre-cancelled");
                string stress = Path.Combine(batch, "tree-50k");
                if (Directory.Exists(stress))
                {
                    int signalled = 0;
                    using (var source = new CancellationTokenSource())
                    {
                        var interrupted = session.Run(Input(stress), source.Token, amount =>
                        {
                            Interlocked.Exchange(ref signalled, 1);
                            source.Cancel();
                        });
                        Need(signalled == 1 && interrupted.Code == "cancelled" && interrupted.Report == null,
                            "active-cancel-result");
                    }
                    var atLimit = session.Run(Input(Path.Combine(batch, "tree-50001")), CancellationToken.None, null);
                    Need(atLimit.Report != null && (string)atLimit.Report["status"] == "partial", "entry-budget-terminal");
                    var atCoverage = Object(atLimit.Report["coverage"]);
                    var limits = (List<object>)atLimit.Report["limitations"];
                    Need((int)atCoverage["visitedEntries"] <= 50000 &&
                        (limits.Contains("entry-limit") || limits.Contains("time-limit") || limits.Contains("output-limit")),
                        "entry-budget-exceeded");
                    boundary = atCoverage["visitedEntries"] + "/" + String.Join(",", limits);
                }
                var retry = session.Run(Input(Path.Combine(batch, "mixed-size"), "1000000000"), CancellationToken.None, null);
                Need(retry.Report != null && retry.Code == null && (string)retry.Report["status"] == "completed",
                    "retry-failed:" + retry.Code);
                var mixed = Object(retry.Report["coverage"]);
                var expected = Object(oracle["mixed"]);
                Need(object.Equals(mixed["visitedEntries"], expected["visitedEntries"])
                    && object.Equals(mixed["eligibleFiles"], expected["eligibleFiles"])
                    && object.Equals(mixed["matchedFiles"], expected["strict1Gb"])
                    && object.Equals(mixed["displayedFiles"], expected["displayedTop"]), "threshold-coverage");
                if (expected.ContainsKey("topRows"))
                {
                    var rows = (List<object>)retry.Report["files"];
                    var rank = (object[])expected["topRows"];
                    for (int i = 0; i < rank.Length; i++)
                    {
                        var sample = (object[])rank[i];
                        var actual = Object(rows[i]);
                        Need(object.Equals(actual["path"], sample[0]) &&
                            object.Equals(actual["logicalBytes"], Convert.ToString(sample[1])), "threshold-ranking");
                    }
                    var directories = Object(retry.Report["directories"]);
                    Need(object.Equals(mixed["displayedDirectories"], expected["directories"]) &&
                        object.Equals(Object(directories["omitted"])["fileCount"], expected["omittedFiles"]), "directory-cap");
                }
                var blocked = session.Run(Input(Path.Combine(folder, "outside-junction")), CancellationToken.None, null);
                Need(blocked.Report != null && (string)blocked.Report["status"] == "unavailable"
                    && blocked.Report["scope"] == null && blocked.Report["files"] == null, "junction-root");
            }
            // Use a fresh prepared image so no earlier Windows image mapping can deny the test write.
            using (var tampered = StorageScanBridge.PrepareAsync(integrity, CancellationToken.None).GetAwaiter().GetResult())
            {
                var pathField = typeof(StorageScanBridge).GetField("scratch",
                    System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic);
                string loader = Path.Combine((string)pathField.GetValue(tampered), "loader.exe");
                byte[] image = File.ReadAllBytes(loader);
                image[image.Length - 1] ^= 1;
                File.WriteAllBytes(loader, image);
                Need(tampered.Run(Input(folder), CancellationToken.None, null).Code == "worker-unavailable", "loader-tamper-not-blocked");
            }
            var fault = Observe(Path.Combine(batch, "race-root"), null, () => 5);
            Need((string)fault["status"] == "partial" && ((List<object>)fault["limitations"]).Contains("io-error")
                && (int)Object(fault["coverage"])["eligibleFiles"] == 0, "enumeration-io-incorrect");
            var eof = Observe(Path.Combine(batch, "race-root"), null, () => 18);
            Need((string)eof["status"] == "completed", "enumeration-eof-incorrect");
            BranchRace(batch);
            RootInvalidation(batch);
            FileRace(batch);
            JunctionRace(batch, folder);
            return "storage-stage: preparation, contract, allocation 3/3, privacy, links/cloud, mixed threshold/ranking, EOF/error, root pin/invalidation, branch/file/reparse race; 50k guard " + boundary + "; sensitive alias " + alias + "; tampered loader blocked";
        }
    }
}
