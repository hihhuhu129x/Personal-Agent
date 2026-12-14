namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.Globalization;
    using System.IO;
    using System.Linq;
    using System.Runtime.InteropServices;
    using System.Threading;
    using System.Windows.Forms;

    // Joined to the existing GUI probe only in the benchmark host assembly.
    public static partial class StorageGuiProbe
    {
        internal static StorageScanBridge.Lifecycle Flight;
        internal static Dictionary<string,object> Report;
        internal static long Preparing, Prepared, Dispatch, Spawn, Ready, Marker, Bind, Bound, Birth;
        private static long nextSample, peakWs, peakPrivate, peakHandles;
        private static int samples, observedChildren;
        [DllImport("kernel32.dll", SetLastError=true)]
        private static extern bool QueryInformationJobObject(CoreJob job,int kind,IntPtr buffer,int length,IntPtr returned);

        internal static bool HoldForTimeout, FailAttach, HoldProgress;
        internal static long StopFrameFlushed, EmptyObserved, ExitObserved;
        private static long releaseObserved;
        private static bool observedRelease, closedAtRelease, settledAtRelease;
        internal static void ObserveRelease()
        {
            if (Flight == null || owned == null) return;
            releaseObserved = Stopwatch.GetTimestamp();
            observedRelease = true;
            closedAtRelease = owned.All(handle => handle.IsClosed);
            settledAtRelease = Flight.HostCompletion.IsCompleted;
        }
        private static void CheckRelease(string dir,string mode)
        {
            File.WriteAllText(Path.Combine(dir,mode+"-ownership.json"),Json.Serialize(new {
                observedRelease,closedAtRelease,settledAtRelease,ownership=Ownership() }));
            Need(observedRelease && closedAtRelease && settledAtRelease,mode+"-lease-ownership");
            observedRelease = false;
        }
        public static void FocusedPipes(string source,string node,string batch,string evidence)
        {
            Benchmark(source,node,batch,evidence,"pipe");
            foreach (string mode in new string[] { "timeout", "close" })
            {
                Benchmark(source,node,batch,evidence,mode);
                CheckRelease(evidence,mode);
                Need(Flight.JobEmpty && Flight.ChildExited,mode+"-drain");
            }
            HoldProgress = true;
            File.WriteAllText(Path.Combine(evidence,"pending-close.json"),PendingClose(source,node,batch));
            CheckRelease(evidence,"pending-close");
            Need(Flight.JobEmpty && Flight.ChildExited,"pending-close-drain");
        }
        private static SafeHandle[] owned;
        internal static void CaptureOwners(CoreJob job, Process process)
        {
            owned = new SafeHandle[] { job, process.SafeHandle,
                ((FileStream)process.StandardInput.BaseStream).SafeFileHandle,
                ((FileStream)process.StandardOutput.BaseStream).SafeFileHandle,
                ((FileStream)process.StandardError.BaseStream).SafeFileHandle };
        }

        private static object Ownership()
        {
            return new { jobClosed=owned[0].IsClosed, processClosed=owned[1].IsClosed,
                stdinClosed=owned[2].IsClosed, stdoutClosed=owned[3].IsClosed, stderrClosed=owned[4].IsClosed };
        }

        internal static void Sample(CoreJob job, Process worker)
        {
            long now = Stopwatch.GetTimestamp();
            if (now < nextSample) return;
            nextSample = now + Stopwatch.Frequency / 10;
            if (Birth == 0) Birth = worker.StartTime.ToUniversalTime().ToFileTimeUtc();
            IntPtr buffer = Marshal.AllocHGlobal(256);
            try
            {
                if (!QueryInformationJobObject(job,3,buffer,256,IntPtr.Zero)) throw new IOException("sample-job");
                int count = Marshal.ReadInt32(buffer,4);
                Need(count >= 0 && count <= (256-8)/IntPtr.Size,"sample-count");
                long ws = 0, priv = 0, handles = 0;
                for (int i = 0; i < count; i++)
                {
                    int pid = Marshal.ReadIntPtr(buffer,8+i*IntPtr.Size).ToInt32();
                    try
                    {
                        using (var p = Process.GetProcessById(pid))
                        { ws += p.WorkingSet64; priv += p.PrivateMemorySize64; handles += p.HandleCount; }
                    }
                    catch (ArgumentException) { }
                    catch (InvalidOperationException) { }
                }
                observedChildren = Math.Max(observedChildren,count);
                using (var ui = Process.GetCurrentProcess())
                { ws += ui.WorkingSet64; priv += ui.PrivateMemorySize64; handles += ui.HandleCount; }
                peakWs = Math.Max(ws,peakWs); peakPrivate = Math.Max(priv,peakPrivate);
                peakHandles = Math.Max(handles,peakHandles); samples++;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        private static double? Ms(long start,long end)
        { return start > 0 && end >= start ? (end-start)*1000.0/Stopwatch.Frequency : (double?)null; }

        private static Dictionary<string,object> Map(Dictionary<string,object> data,string key)
        { return (Dictionary<string,object>)data[key]; }

        private static object Trial(View view,string batch,string cohort,int index,bool cancel,Dictionary<string,object> oracle)
        {
            Flight = null; Report = null;
            Dispatch = Spawn = Ready = Marker = Bind = Bound = Birth = nextSample = peakPrivate = peakWs = peakHandles = 0;
            samples = observedChildren = 0;
            var root = Path.Combine(batch,cohort);
            view.Choose(root,cohort == "mixed-size" ? "1" : "");
            long idlePrivate, idleWs;
            using (var idle = Process.GetCurrentProcess())
            { idlePrivate = idle.PrivateMemorySize64; idleWs = idle.WorkingSet64; }
            long cancelClick = 0, feedback = 0;
            StopFrameFlushed = EmptyObserved = ExitObserved = releaseObserved = 0;
            long clicked = Stopwatch.GetTimestamp(), seq = view.Start();
            if (cancel)
            {
                WaitFor(() => Interlocked.Read(ref Ready) != 0 || !view.Busy,"cancel-window");
                cancelClick = Stopwatch.GetTimestamp();
                view.Cancel.PerformClick();
                if (view.State.Text.IndexOf("\u0110ang h\u1ee7y",StringComparison.OrdinalIgnoreCase)>=0)
                    feedback = Stopwatch.GetTimestamp();
            }
            view.Finished(seq,"grid-ready");
            long ended = Stopwatch.GetTimestamp();
            var life = Flight;
            Need(life != null,"missing-lifecycle");
            var result = Report;
            var coverage = result == null ? null : Map(result,"coverage");
            var measurements = result == null ? null : Map(result,"measurements");
            bool oracleOk = false;
            if (coverage != null && measurements != null)
            {
                var top = (object[])oracle["top"];
                oracleOk = Equals(result["status"],"completed") && Equals(Map(result,"scope")["localRoot"],root)
                    && Equals(coverage["visitedEntries"],oracle["entries"]) && Equals(coverage["eligibleFiles"],oracle["files"])
                    && Equals(coverage["matchedFiles"],oracle["matched"]) && measurements["allocatedBytes"] != null
                    && Convert.ToInt64(measurements["allocatedBytes"]) == Convert.ToInt64(oracle["allocated"])
                    && Convert.ToInt64(measurements["logicalBytes"]) == Convert.ToInt64(oracle["logical"])
                    && top.Length == view.Files.Rows.Count && top.Cast<object[]>().Select((r,i) =>
                        Equals(r[0],view.Files.Rows[i].Cells[0].Value) &&
                        Convert.ToInt64(r[1]) == Convert.ToInt64(view.Files.Rows[i].Cells[1].Value)).All(ok=>ok);
            }
            using (var ui = Process.GetCurrentProcess())
                return new { cohort,index,seq,cancel,status=result == null ? view.State.Text : result["status"],oracleOk,coverage,measurements,
                    idlePrivate,idleWs,cancelClickToUiMs=Ms(cancelClick,feedback),
                    cancelClickToStopFrameFlushMs=Ms(cancelClick,StopFrameFlushed),
                    cancelClickToEmptyObservedMs=Ms(cancelClick,EmptyObserved),
                    cancelClickToChildExitObservedMs=Ms(cancelClick,ExitObserved),
                    cancelClickToClosedOwnershipAtReleaseMs=Ms(cancelClick,releaseObserved),
                    cancelClickToRetryReadyMs=Ms(cancelClick,ended),
                    ownership=Ownership(),mixedFields=cohort=="mixed-size" && result!=null ?
                        new { files=result["files"],directories=result["directories"],categories=result["categories"] } : null,
                    limitations=result==null ? null : result["limitations"],clickToGridReadyMs=Ms(clicked,ended),
                    clickToDispatchMs=Ms(clicked,Dispatch),spawnToVerifiedLoaderMs=Ms(Spawn,Ready),
                    requestToResultMarkerMs=Ms(Ready,Marker),resultFrameReadMs=Ms(Marker,life.ReceivedAt),
                    validationAndEofMs=Ms(life.ReceivedAt,life.ValidatedAt),gridBindMs=Ms(Bind,Bound),
                    workerElapsedMs=result==null ? null : result["elapsedMs"],drainMs=TimeSpan.FromTicks(life.DrainTicks).TotalMilliseconds,
                    life.Pid,birthFileTime=Birth,life.JobEmpty,life.AssignedProcesses,life.ChildExited,
                    callbackSettled=life.HostCompletion.IsCompleted,leaseReleased=Field<Mutex>(view.Window,"routineLease")==null,
                    cancelledToReadyMs=Ms(life.CancelledAt,ended),samples,observedChildren,peakWs,peakPrivate,peakHandles,
                    settledHandles=ui.HandleCount,settledPrivateBytes=ui.PrivateMemorySize64,settledWorkingSet=ui.WorkingSet64 };
        }

        public static void Benchmark(string source,string node,string batch,string evidence,string cohort)
        {
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            var manifest = (Dictionary<string,object>)Json.DeserializeObject(File.ReadAllText(Path.Combine(batch,"fixture-manifest.json")));
            nextSample = peakWs = peakPrivate = peakHandles = 0;
            samples = observedChildren = 0;
            var startup = Stopwatch.StartNew();
            using (var window = new AgentWindow(source,node))
            {
                window.Show();
                var view = new View(window);
                view.Nav.SelectedIndex = 3;
                WaitFor(()=>view.Scan.Enabled,"prepare");
                File.WriteAllText(Path.Combine(evidence,cohort+"-startup.json"),Json.Serialize(new {
                    preparationMs=Ms(Preparing,Prepared),launchThroughPreparationMs=startup.Elapsed.TotalMilliseconds,dpi=GetDpiForWindow(window.Handle),
                    startupPeakWorkingSet=peakWs,startupPeakPrivate=peakPrivate,startupPeakHandles=peakHandles,samples,observedChildren,frequency=Stopwatch.Frequency }));
                if (cohort == "pipe")
                {
                    File.WriteAllText(Path.Combine(evidence,"preparation.json"),Json.Serialize(Ownership()));
                    Need(owned.All(handle => handle.IsClosed),"preparation-ownership");
                    foreach (string mode in new string[] { "success", "cancel", "attach-failure" })
                    {
                        string tree = mode == "cancel" ? "tree-50k" : "tree-10k";
                        FailAttach = mode == "attach-failure";
                        var trial = Trial(view,batch,tree,1,mode=="cancel",Map(manifest,tree));
                        File.WriteAllText(Path.Combine(evidence,mode+".json"),Json.Serialize(trial));
                        CheckRelease(evidence,mode);
                        if (FailAttach) Need(Ready == 0 && Flight.Pid == 0 && Report == null,"attach-dispatch");
                        else Need(Flight.JobEmpty && Flight.ChildExited && (mode=="success" ?
                            Report!=null && Equals(Report["status"],"completed") : Flight.CancelledAt>0),mode+"-outcome");
                        FailAttach = false;
                    }
                    return;
                }
                if (cohort == "timeout" || cohort == "close")
                {
                    view.Choose(Path.Combine(batch,"tree-50k"),"");
                    HoldForTimeout = cohort == "timeout";
                    Ready = 0;
                    var elapsed = Stopwatch.StartNew();
                    long sequence = view.Start();
                    WaitFor(()=>Interlocked.Read(ref Ready)>0,"owned-worker");
                    if (HoldForTimeout) view.Finished(sequence,"timeout");
                    else { window.Close(); WaitFor(()=>window.IsDisposed,"close-drain"); }
                    var code = view.State.Text;
                    File.WriteAllText(Path.Combine(evidence,cohort+".json"),Json.Serialize(new {
                        elapsedMs=elapsed.Elapsed.TotalMilliseconds,code,Flight.JobEmpty,Flight.ChildExited,
                        Flight.Pid,callbackSettled=Flight.HostCompletion.IsCompleted,ownership=Ownership(),
                        leaseReleased=Field<Mutex>(window,"routineLease")==null,window.IsDisposed,
                        drainMs=TimeSpan.FromTicks(Flight.DrainTicks).TotalMilliseconds }));
                    HoldForTimeout = false;
                    return;
                }
                bool cycles = cohort == "cycles";
                for (int i=0; i <= (cycles ? 20 : 5); i++)
                {
                    bool cancel = cycles && i%2==1;
                    string tree = cycles ? (cancel ? "tree-50k":"tree-10k") : cohort;
                    var receipt = Trial(view,batch,tree,i,cancel,Map(manifest,tree));
                    File.WriteAllText(Path.Combine(evidence,cohort+"-"+i+".json"),Json.Serialize(receipt));
                    Need(Flight.JobEmpty && Flight.ChildExited && Flight.HostCompletion.IsCompleted
                        && Field<Mutex>(window,"routineLease")==null,"cleanup");
                }
                window.Close();
            }
        }
    }
}
