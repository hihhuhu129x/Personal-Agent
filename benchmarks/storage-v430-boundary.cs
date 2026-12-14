namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.IO;
    using System.Linq;
    using System.Reflection;
    using System.Runtime.InteropServices;
    using System.Security.Principal;
    using System.Threading;
    using System.Threading.Tasks;
    using System.Web.Script.Serialization;

    public static class StorageBoundaryProbe
    {
        [DllImport("iphlpapi.dll")]
        private static extern uint GetExtendedTcpTable(IntPtr table, ref int bytes, bool sort, int family, int kind, int reserved);
        [DllImport("iphlpapi.dll")]
        private static extern uint GetExtendedUdpTable(IntPtr table, ref int bytes, bool sort, int family, int kind, int reserved);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(CoreJob job, int kind, IntPtr buffer, uint bytes, IntPtr returned);
        private static readonly Dictionary<int,string> Images = new Dictionary<int,string>();

        private static int helperEndpoints, helperSamples;

        internal static void ObserveJob(CoreJob job, int workerPid)
        {
            IntPtr buffer = Marshal.AllocHGlobal(512);
            try
            {
                Need(QueryInformationJobObject(job, 3, buffer, 512, IntPtr.Zero), "job-list");
                int count = Marshal.ReadInt32(buffer, 4);
                Need(count >= 0 && count <= (512 - 8) / IntPtr.Size, "job-count");
                for (int i = 0; i < count; i++)
                {
                    int pid = Marshal.ReadIntPtr(buffer, 8 + i * IntPtr.Size).ToInt32();
                    if (pid != workerPid)
                    {
                        foreach (bool ipv6 in new [] { false, true })
                            helperEndpoints += Endpoints(pid, true, ipv6) + Endpoints(pid, false, ipv6);
                        helperSamples++;
                    }
                    if (Images.ContainsKey(pid)) continue;
                    try
                    {
                        using (var process = Process.GetProcessById(pid))
                            Images.Add(pid, pid == workerPid ? "worker" : process.MainModule.FileName);
                    }
                    catch (ArgumentException) { }
                    catch (InvalidOperationException) { }
                }
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        // MIB_{TCP,UDP}{,6}ROW_OWNER_PID. Only the owner field is inspected.
        private static int Endpoints(int pid, bool tcp, bool ipv6)
        {
            int family = ipv6 ? 23 : 2, bytes = 0;
            int rowSize = tcp ? (ipv6 ? 56 : 24) : (ipv6 ? 28 : 12);
            for (int i = 0; i < 4; i++)
            {
                int capacity = bytes;
                IntPtr table = capacity == 0 ? IntPtr.Zero : Marshal.AllocHGlobal(capacity);
                try
                {
                    uint rc = tcp ? GetExtendedTcpTable(table, ref bytes, false, family, 5, 0)
                        : GetExtendedUdpTable(table, ref bytes, false, family, 1, 0);
                    if (rc == 122) continue;
                    if (rc != 0 || table == IntPtr.Zero) throw new IOException("endpoint-table");
                    int count = Marshal.ReadInt32(table);
                    if (count < 0 || count > (capacity - 4) / rowSize) throw new IOException("endpoint-count");
                    int matches = 0;
                    for (int n = 0; n < count; n++)
                        if (Marshal.ReadInt32(table, 4 + n * rowSize + rowSize - 4) == pid) matches++;
                    return matches;
                }
                finally { if (table != IntPtr.Zero) Marshal.FreeHGlobal(table); }
            }
            throw new IOException("endpoint-table-unstable");
        }

        private static void Need(bool condition, string code)
        { if (!condition) throw new IOException(code); }

        private sealed class Changes : IDisposable
        {
            private readonly FileSystemWatcher watcher;
            internal int Count, Errors, Created, Deleted, Changed, Renamed;
            internal Changes(string root, string filter, bool descend)
            {
                watcher = new FileSystemWatcher(root, filter) { IncludeSubdirectories = descend,
                    NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite
                        | NotifyFilters.Size | NotifyFilters.Attributes | NotifyFilters.Security };
                watcher.Created += delegate { Interlocked.Increment(ref Created); Interlocked.Increment(ref Count); };
                watcher.Deleted += delegate { Interlocked.Increment(ref Deleted); Interlocked.Increment(ref Count); };
                watcher.Changed += delegate { Interlocked.Increment(ref Changed); Interlocked.Increment(ref Count); };
                watcher.Renamed += delegate { Interlocked.Increment(ref Renamed); Interlocked.Increment(ref Count); };
                watcher.Error += delegate { Interlocked.Increment(ref Errors); Interlocked.Increment(ref Count); };
                watcher.EnableRaisingEvents = true;
            }
            internal object Receipt() { return new { Count, Errors, Created, Deleted, Changed, Renamed }; }
            public void Dispose() { watcher.Dispose(); }
        }

        public static string Run(string source, string scope, string large)
        {
            using (var identity = WindowsIdentity.GetCurrent())
                Need(!new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator), "standard-user");
            var integrity = new TrustedIntegrity(source);
            Need(integrity.Verify(), "integrity");
            string memory = Path.Combine(source, "memory");
            if (Directory.Exists(memory)) Need((File.GetAttributes(memory) & FileAttributes.ReparsePoint) == 0, "store-link");
            using (var worker = StorageScanBridge.PrepareAsync(integrity, CancellationToken.None).GetAwaiter().GetResult())
            using (var scopeWatch = new Changes(scope, "*", true))
            using (var largeWatch = new Changes(large, "*", true))
            using (var memoryRoot = new Changes(source, "memory", false))
            using (var store = Directory.Exists(memory) ? new Changes(memory, "*", true) : null)
            {
                // These same four watchers remain armed throughout both phases.
                // No reset or baseline subtraction: any notification fails the run.
                var phaseClock = Stopwatch.StartNew();
                Thread.Sleep(5000);
                var json = new JavaScriptSerializer();
                Console.WriteLine(json.Serialize(new { point = "idle-control", ms = phaseClock.ElapsedMilliseconds,
                    scope = scopeWatch.Receipt(), large = largeWatch.Receipt(), memoryRoot = memoryRoot.Receipt(),
                    store = store == null ? null : store.Receipt() }));
                Need(scopeWatch.Count + largeWatch.Count + memoryRoot.Count + (store == null ? 0 : store.Count) == 0,
                    "idle-boundary");
                phaseClock.Restart();
                const string literal = "report & echo STAGE4.txt";
                var request = StorageScanContract.EncodeRequest(scope, null, "boundary", 1);
                var first = worker.Run(request, CancellationToken.None, null);
                Need(first.Code == null && (string)first.Report["status"] == "completed", "boundary-scope");
                string result = json.Serialize(first.Report);
                var rows = (List<object>)first.Report["files"];
                Need(rows.Count == 1 && object.Equals(((Dictionary<string,object>)rows[0])["path"], literal)
                    && !result.Contains("STAGE4-PRIVATE")
                    && (int)((Dictionary<string,object>)first.Report["coverage"])["skippedSensitive"] == 1, "literal-or-privacy");

                Images.Clear();
                helperSamples = helperEndpoints = 0;
                var life = new StorageScanBridge.Lifecycle();
                var run = Task.Run(() => worker.Run(StorageScanContract.EncodeRequest(large, null, "boundary", 2),
                    CancellationToken.None, null, life));
                int samples = 0, endpoints = 0;
                while (!run.IsCompleted)
                {
                    int pid = Volatile.Read(ref life.Pid);
                    if (pid > 0)
                    {
                        foreach (bool ipv6 in new [] { false, true })
                            endpoints += Endpoints(pid, true, ipv6) + Endpoints(pid, false, ipv6);
                        samples++;
                    }
                    Thread.Sleep(5);
                }
                Console.WriteLine(json.Serialize(new { phase = "process-network", run.Result.Code, payload = run.Result.Report != null,
                    life.Pid, life.JobEmpty, life.ChildExited, life.AssignedProcesses, samples, endpoints, images = Images.Values.ToArray() }));
                Need(run.Result.Code == null && run.Result.Report != null && life.JobEmpty && life.ChildExited
                    && Images.Count == life.AssignedProcesses && Images.ContainsKey(life.Pid)
                    && Images.Values.Count(name => name == "worker") == 1
                    && Images.Values.Where(name => name != "worker").All(name => String.Equals(name,
                        Path.Combine(Environment.SystemDirectory, "conhost.exe"), StringComparison.OrdinalIgnoreCase))
                    && Images.Count <= 2 && (Images.Count == 1 || helperSamples > 0)
                    && samples > 0 && endpoints == 0 && helperEndpoints == 0, "process-network-boundary");
                // Supplement endpoint sampling with a reference check on the actual prepared scanner bytes.
                var field = typeof(StorageScanBridge).GetField("assembly", BindingFlags.Instance | BindingFlags.NonPublic);
                var image = Assembly.Load((byte[])field.GetValue(worker));
                int external = 0;
                for (int n = 1;; n++)
                {
                    MemberInfo member;
                    try { member = image.ManifestModule.ResolveMember(0x0a000000 + n); }
                    catch (ArgumentOutOfRangeException) { break; }
                    catch (ArgumentException) { continue; } // Generic member needs a type context.
                    external++;
                    string ns = member.DeclaringType.Namespace ?? "";
                    Need(!ns.StartsWith("System.Net", StringComparison.Ordinal)
                        && member.DeclaringType.FullName != "System.Diagnostics.Process", "unexpected-worker-api");
                }
                Thread.Sleep(100);
                int mutations = scopeWatch.Count + largeWatch.Count + memoryRoot.Count + (store == null ? 0 : store.Count);
                Console.WriteLine(json.Serialize(new { point = "write-boundary", activeMs = phaseClock.ElapsedMilliseconds, mutations, external, scope = scopeWatch.Receipt(), large = largeWatch.Receipt(), memoryRoot = memoryRoot.Receipt(), store = store == null ? null : store.Receipt() }));
                Need(mutations == 0 && external > 0, "write-boundary");
                return json.Serialize(new { standardUser = true, literalRows = 1, sensitiveSkipped = 1,
                    filesystemStoreEvents = mutations, life.AssignedProcesses, life.JobEmpty, life.ChildExited,
                    endpointSamples = samples, observedEndpoints = endpoints, helperSamples, helperEndpoints, inspectedMemberRefs = external });
            }
        }
    }
}
