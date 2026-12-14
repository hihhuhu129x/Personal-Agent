# Windows PowerShell 5.1 in an interactive STA session from a trusted Git checkout.
param([switch]$TransportOnly, [switch]$LookupOnly, [switch]$SemanticOnly, [switch]$EvidenceOnly, [switch]$ProjectOnly, [switch]$TaskOnly, [switch]$MemoryContextOnly, [switch]$PersonalTasksOnly, [switch]$StaleTaskDraftControl,
    [switch]$Deadline, [switch]$AutomationOnly, [switch]$CompositeCancellationOnly, [switch]$ReviewHandoffOnly,
    [string]$ReviewSourceZip,
    [ValidateSet('gui-rejects','ignore-suffix','auto-submit','stale-checkout','carry-grant')][string]$ReviewControl,
    [ValidateSet('auto-enable','ignore-busy-modal','allow-overlap','accept-stale-generation')][string]$AutomationControl)
$ErrorActionPreference = 'Stop'
$repository = (Get-Location).Path
$node = (Get-Command node.exe -CommandType Application).Source
$projectFixture = $ProjectOnly -or $ReviewHandoffOnly
$fixtureParent = if ($projectFixture) { (Resolve-Path -LiteralPath (Join-Path $repository 'projects')).Path }
    elseif ($env:PA_TEST_FIXTURE_ROOT) { (Resolve-Path -LiteralPath $env:PA_TEST_FIXTURE_ROOT).Path }
    else { [IO.Path]::GetTempPath() }
$root = Join-Path $fixtureParent ('pa-v312-gui-' + [guid]::NewGuid().ToString('N'))
$transport = Join-Path $root 'transport'
$windowRoot = Join-Path $root 'window'
$utf8 = [Text.UTF8Encoding]::new($false)
[IO.Directory]::CreateDirectory((Join-Path $transport 'core')) | Out-Null
$sourceRoot = $repository

$adapter = @'
namespace PersonalAgent
{
    public static class ReliabilityFixture
    {
        public static string Transport(string node, string root, string operation, int cancelAfter)
        {
            using (var cancel = new CancellationTokenSource())
            {
                if (cancelAfter > 0) cancel.CancelAfter(cancelAfter);
                var reply = CoreProcess.Run(node, root, operation, null, null, cancel.Token);
                return new JavaScriptSerializer().Serialize(new {
                    status = reply.Status, code = reply.Code, exit = reply.ExitCode, display = reply.Display,
                    stderr = reply.StderrBytes, warning = reply.WarningCode, protocol = reply.ProtocolFault, elapsedMs = reply.Milliseconds
                });
            }
        }

        public static void Approval(string node, string root, string mode)
        {
            var receipt = Path.Combine(root, "decision-received");
            if (File.Exists(receipt)) File.Delete(receipt);
            using (var cancel = new CancellationTokenSource())
            using (var entered = new ManualResetEventSlim())
            using (var finish = new ManualResetEventSlim())
            using (var returned = new ManualResetEventSlim())
            {
                bool stoppedOnReturn = false;
                var task = Task.Run(() => CoreProcess.Run(node, root, "trusted-run", null, null, cancel.Token,
                    extra: new Dictionary<string, object> { { "action", "test" }, { "fixtureMode", mode } },
                    approve: (plan, stopped) => {
                        entered.Set();
                        if (!finish.Wait(8000)) throw new TimeoutException("fixture approval");
                        stoppedOnReturn = stopped();
                        returned.Set();
                        return true;
                    }, maximumWaitMs: 1800));
                try
                {
                    Require(entered.Wait(3500), "approval frame received");
                    if (mode == "on-time") finish.Set();
                    if (mode == "cancel") cancel.Cancel();
                    if (mode == "expired")
                    {
                        Require(SpinWait.SpinUntil(() => File.Exists(Path.Combine(root, "approval-expired")), 1000), "Core closed approval input");
                        finish.Set();
                    }
                    Require(task.Wait(4500), "Core supervisor completed with approval pending");
                    finish.Set();
                    Require(returned.Wait(3500), "approval returned");
                    if (mode == "on-time")
                        Require(task.Result.Status == "completed" && File.Exists(receipt) && !stoppedOnReturn, "valid approval delivered");
                    else if (mode == "expired")
                        Require(task.Result.Status == "rejected" && task.Result.Code == "approval-expired"
                            && !File.Exists(receipt), "Core expiration survives closed pipe");
                    else
                        Require(stoppedOnReturn && !File.Exists(receipt)
                            && (mode == "cancel" ? task.Result.Status == "cancelled" : task.Result.Code == "core-timeout"), "late approval rejected");
                }
                finally { finish.Set(); }
            }
        }

        public static void PartialContract()
        {
            var check = typeof(AgentWindow).GetMethod("ConfirmedMemoryCommit",
                System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Static);
            var fields = new Dictionary<string, object> {
                { "committed", true }, { "id", "10000000-0000-4000-8000-000000000001" },
                { "revision", "2026-01-01T00:00:00.001Z" }
            };
            var previous = new Dictionary<string, object> { { "id", fields["id"] }, { "updatedAt", "2026-01-01T00:00:00.000Z" } };
            var reply = new CoreReply { Status = "partial", Code = "lock-release-failed", Result = fields };
            Require((bool)check.Invoke(null, new object[] { reply, previous }), "committed partial recognized");
            fields["revision"] = previous["updatedAt"];
            Require(!(bool)check.Invoke(null, new object[] { reply, previous }), "stale receipt rejected");
            fields["revision"] = "2026-01-01T00:00:00.001Z";
            fields.Remove("committed");
            Require(!(bool)check.Invoke(null, new object[] { reply, previous }), "partial without receipt rejected");
        }

        private static T Field<T>(AgentWindow window, string name)
        {
            return (T)typeof(AgentWindow).GetField(name, System.Reflection.BindingFlags.Instance
                | System.Reflection.BindingFlags.NonPublic).GetValue(window);
        }

        private static readonly System.Reflection.BindingFlags PageFlags =
            System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
        private static readonly string[] LegacyOperations = { "ask", "checkup", "diagnose", "processes", "apps",
            "large-files", "repository-review", "repository-plan", "file-backup", "status", "trusted-clone", "folder-usage",
            "startup", "memory-list", "knowledge", "task-list", "automation", "optimizer", "cleaner" };

        private static string Operation(AgentWindow window)
        {
            var current = typeof(AgentWindow).GetProperty("Current", PageFlags).GetValue(window, null);
            return (string)current.GetType().GetField("Operation").GetValue(current);
        }

        private static void Navigate(AgentWindow window, string operation)
        {
            var route = typeof(AgentWindow).GetMethod("NavigateTo", PageFlags);
            if (route == null) Field<ListBox>(window, "nav").SelectedIndex = Array.IndexOf(LegacyOperations, operation);
            else Require((bool)route.Invoke(window, new object[] { operation, false }), "navigate to " + operation);
            Require(Operation(window) == operation, "active operation " + operation);
        }

        private static T ControlIn<T>(Control parent, Func<T, bool> match) where T : Control
        {
            foreach (Control control in parent.Controls)
            {
                var typed = control as T;
                if (typed != null && match(typed)) return typed;
                var nested = ControlIn(control, match);
                if (nested != null) return nested;
            }
            return null;
        }

        private static async Task Wait(Func<bool> condition, string step, int timeout = 8000)
        {
            var watch = Stopwatch.StartNew();
            while (!condition())
            {
                if (watch.ElapsedMilliseconds >= timeout) throw new TimeoutException("WinForms fixture timed out: " + step);
                await Task.Delay(30);
            }
        }

        private static void Require(bool passed, string step)
        {
            if (!passed) throw new InvalidOperationException("WinForms checkpoint failed: " + step);
        }

        private static async Task Find(AgentWindow window, string keyword, int expected)
        {
            var run = Field<Button>(window, "run");
            var items = Field<ComboBox>(window, "memoryItems");
            Field<TextBox>(window, "input").Text = keyword;
            run.PerformClick();
            await Wait(() => run.Enabled && items.Items.Count == expected, "find " + keyword);
            Require(Field<Label>(window, "state").Text == "Hoàn thành", "find status");
            var report = Field<RichTextBox>(window, "report").Text;
            Require(report.Contains("DEP0001") && !report.Contains("FIXTURE-STDERR-DETAIL"), "safe stderr notice");
        }

        private static async Task Ask(AgentWindow window, string question, string expected, string status = null)
        {
            var run = Field<Button>(window, "run");
            Field<TextBox>(window, "input").Text = question;
            run.PerformClick();
            await Wait(() => run.Enabled, "ask " + question);
            Require(Field<RichTextBox>(window, "report").Text.Contains(expected), "ask evidence " + question);
            if (status != null) Require(Field<Label>(window, "state").Text == status, "status " + question);
        }

        public static void RoutineClock()
        {
            long time = 0;
            bool skipped;
            var schedule = new RoutineSchedule(() => time);
            Require(!schedule.Enabled && !schedule.Begin(true,false,out skipped).HasValue,"U01 off at startup");
            var ticket = schedule.Begin(false,false,out skipped).Value;
            Require(!schedule.Begin(false,false,out skipped).HasValue && !schedule.Begin(true,false,out skipped).HasValue,"U05 no overlap");
            Require(schedule.Finish(ticket) && !schedule.Enabled,"U03 manual preserves off state");
            Require(!schedule.Enable(10),"U04 rejects unlisted interval");
            foreach (int interval in new[] { 5,15,30,60 })
            {
                Require(schedule.Enable(interval),"U04 accepted interval");
                time += interval * 60000 - 1;
                Require(!schedule.Begin(true,false,out skipped).HasValue,"U04 before deadline");
                time++;
                ticket = schedule.Begin(true,false,out skipped).Value;
                Require(schedule.Finish(ticket),"U04 run at deadline");
                schedule.Stop();
            }
            schedule.Enable(5);
            time += 300000;
            Require(!schedule.Begin(true,true,out skipped).HasValue && skipped && schedule.Remaining == 300000,"U06 busy or modal skips without dispatch");
            schedule.Pause();
            time += 600000;
            Require(!schedule.Begin(true,false,out skipped).HasValue,"U07 paused stays idle");
            schedule.Resume();
            Require(schedule.Remaining == 300000,"U07 resume starts fresh");
            time += 12 * 3600000;
            ticket = schedule.Begin(true,false,out skipped).Value;
            Require(schedule.Finish(ticket) && !schedule.Begin(true,false,out skipped).HasValue,"U10 sleep dispatches once");
            DateTimeOffset wall = DateTimeOffset.Now.AddDays(-3);
            Require(wall < DateTimeOffset.Now && schedule.Remaining == 300000,"U10 wall-clock projection leaves monotonic deadline untouched");
            ticket = schedule.Begin(false,false,out skipped).Value;
            schedule.Stop();
            Require(!schedule.Begin(false,false,out skipped).HasValue && !schedule.Finish(ticket),"U09 stop holds slot and discards late result");
            var next = schedule.Begin(false,false,out skipped).Value;
            Require(!schedule.Finish(ticket) && schedule.Running && schedule.Finish(next),"U09 stale ticket cannot release a later slot");
        }

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr window, out int processId);

        private static void AnswerRoutineConsent(AgentWindow window, bool allow)
        {
            bool responded = false;
            using (var timer = new System.Windows.Forms.Timer { Interval = 25 })
            {
                timer.Tick += delegate {
                    int owner;
                    var dialog = FindWindow("#32770","Bật lịch tự động hóa");
                    if (dialog == IntPtr.Zero || GetWindowThreadProcessId(dialog,out owner) == 0 || owner != Process.GetCurrentProcess().Id) return;
                    responded = PostMessage(dialog,0x111,new IntPtr(allow ? 6 : 7),IntPtr.Zero);
                    timer.Stop();
                };
                timer.Start();
                Field<Button>(window,"routineEnable").PerformClick();
            }
            Require(responded,"U02 confirmed native GUI dialog");
        }

        private static object Call(AgentWindow window, string name, params object[] arguments)
        {
            return typeof(AgentWindow).GetMethod(name,System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)
                .Invoke(window,arguments);
        }

        private static bool Exited(int pid)
        {
            try { using (var process = Process.GetProcessById(pid)) return process.HasExited; }
            catch (ArgumentException) { return true; }
        }

        private static int ProbeRoutineLease()
        {
            var info = new ProcessStartInfo("powershell.exe", "-NoProfile -NonInteractive -Command \"$m = [Threading.Mutex]::new($false,'Local\\PersonalAgent.ControlledAutomation'); if ($m.WaitOne(0)) { $m.ReleaseMutex(); exit 0 }; exit 17\"")
            { UseShellExecute = false, CreateNoWindow = true };
            using (var process = Process.Start(info))
            {
                if (!process.WaitForExit(4000)) { process.Kill(); throw new TimeoutException("Mutex probe timed out."); }
                return process.ExitCode;
            }
        }

        public static void Automation(string node, string root)
        {
            Application.EnableVisualStyles();
            string dispatch = Path.Combine(root,"automation-frames"), child = Path.Combine(root,"automation-child"),
                slow = Path.Combine(root,"slow-automation");
            Func<int> routines = () => !File.Exists(dispatch) ? 0 : Array.FindAll(File.ReadAllLines(dispatch),line => line.StartsWith("routine-run ")).Length;
            long time = 0;
            int closePid = 0;
            InWindow(node,root,async window => {
                var flags = System.Reflection.BindingFlags.Instance | System.Reflection.BindingFlags.NonPublic;
                var schedule = new RoutineSchedule(() => time);
                typeof(AgentWindow).GetField("routineSchedule",flags).SetValue(window,schedule);
                var history = Field<List<string>>(window,"routineHistory");
                var timer = Field<System.Windows.Forms.Timer>(window,"routineTimer");
                var report = Field<RichTextBox>(window,"routineReport");
                Action tick = () => Call(window,"TryRunRoutine",true);
                Navigate(window, "automation");
                tick();
                Require(!timer.Enabled && routines() == 0 && !schedule.Enabled,"U01 no timer or worker after startup");
                using (var process = Process.GetCurrentProcess())
                {
                    process.Refresh();
                    var startCpu = process.TotalProcessorTime;
                    long rss = process.WorkingSet64;
                    await Task.Delay(4200);
                    process.Refresh();
                    Console.WriteLine("Automation off 4.2s: CPU {0:F1} ms; working set {1} -> {2} bytes.",
                        (process.TotalProcessorTime - startCpu).TotalMilliseconds,rss,process.WorkingSet64);
                }
                var watch = Stopwatch.StartNew();
                Field<Button>(window,"routineNow").PerformClick();
                await Wait(() => history.Count == 1 && !schedule.Running,"U03 one manual completion");
                Require(routines() == 1 && !timer.Enabled && !schedule.Enabled && report.Text.Contains("RAM vật lý"),"U03 real PC worker and no schedule");
                Console.WriteLine("Automation PC run: {0} ms, one Core process.",watch.ElapsedMilliseconds);
                AnswerRoutineConsent(window,false);
                Require(!schedule.Enabled && routines() == 1,"U02 declining leaves routine disabled");
                AnswerRoutineConsent(window,true);
                Require(schedule.Enabled && timer.Enabled && schedule.Remaining == 300000 && File.ReadAllLines(dispatch)[0] == "routine-run pc-resources",
                    "U02 only accepted preset and interval armed");
                using (var process = Process.GetCurrentProcess())
                {
                    process.Refresh();
                    var startCpu = process.TotalProcessorTime;
                    long rss = process.WorkingSet64;
                    var count = routines();
                    int pulses = 0;
                    EventHandler pulse = (sender,args) => pulses++;
                    timer.Tick += pulse;
                    await Task.Delay(4200);
                    timer.Tick -= pulse;
                    process.Refresh();
                    Require(pulses >= 1 && count == routines(),"U17 waiting UI timer fires without reader or child");
                    Console.WriteLine("Automation waiting 4.2s: CPU {0:F1} ms; working set {1} -> {2} bytes; {3} responsive ticks.",
                        (process.TotalProcessorTime - startCpu).TotalMilliseconds,rss,process.WorkingSet64,pulses);
                }
                using (var other = new AgentWindow(root,node))
                    Require(!(bool)Call(other,"ClaimRoutineWindow"),"U18 second window refused while holder exists");
                Require(ProbeRoutineLease() == 17,"U18 second process could not claim Windows session mutex");
                var pause = Field<Button>(window,"routinePause");
                pause.PerformClick();
                time += 300000;
                tick();
                Require(schedule.Paused && !timer.Enabled && routines() == 1,"U07 pause prevented dispatch");
                pause.PerformClick();
                Require(!schedule.Paused && timer.Enabled && schedule.Remaining == 300000,"U07 resumed fresh interval");

                Navigate(window, "task-list");
                var run = Field<Button>(window,"run");
                await Wait(() => run.Enabled,"task tab ready");
                bool editorChecked = false;
                using (var modalTimer = new System.Windows.Forms.Timer { Interval = 25 })
                {
                    modalTimer.Tick += delegate {
                        foreach (Form editor in Application.OpenForms)
                        {
                            if (editor.Owner != window) continue;
                            modalTimer.Stop();
                            var frames = routines();
                            time += 300000;
                            tick();
                            editorChecked = Field<int>(window,"modalDepth") == 1 && !schedule.Running && routines() == frames
                                && schedule.Remaining == 300000;
                            editor.Close();
                            break;
                        }
                    };
                    modalTimer.Start();
                    Field<Button>(window,"browse").PerformClick();
                }
                Require(editorChecked,"U06 real task editor prevents due routine");
                using (var busy = new CancellationTokenSource())
                {
                    var active = typeof(AgentWindow).GetField("active",flags);
                    active.SetValue(window,busy);
                    try
                    {
                        time += 300000;
                        tick();
                        Require(!schedule.Running && !busy.IsCancellationRequested && routines() == 1,
                            "U06 active foreground mutation neither overlaps nor is cancelled");
                    }
                    finally { active.SetValue(window,null); }
                }

                Navigate(window, "ask");
                await Ask(window,"Máy chạy chậm. Chỉ đo RAM.","RAM vật lý");
                await Ask(window,"Tạo công việc Kiểm tra lịch.","Bản nháp công việc");
                var session = Field<object>(window,"sessionContext");
                var taskDraft = Field<object>(window,"taskDraft");
                var generation = Field<int>(window,"draftGeneration");
                var workflow = new Dictionary<string,object>();
                typeof(AgentWindow).GetField("checkout",flags).SetValue(window,workflow);
                typeof(AgentWindow).GetField("trustedContinuation",flags).SetValue(window,workflow);
                time += 300000;
                tick();
                tick();
                await Wait(() => !schedule.Running && history.Count == 2,"U04 scheduled run");
                Require(routines() == 2 && session != null && taskDraft != null && Object.ReferenceEquals(session,Field<object>(window,"sessionContext"))
                    && Object.ReferenceEquals(taskDraft,Field<object>(window,"taskDraft")) && generation == Field<int>(window,"draftGeneration")
                    && Object.ReferenceEquals(workflow,Field<object>(window,"checkout")) && Object.ReferenceEquals(workflow,Field<object>(window,"trustedContinuation")),
                    "U05 U16 actual scheduled run leaves session, task draft and trusted data untouched");
                typeof(AgentWindow).GetField("checkout",flags).SetValue(window,null);
                typeof(AgentWindow).GetField("trustedContinuation",flags).SetValue(window,null);
                await Ask(window,"Ghi nhớ: Tôi thích dùng CMD hơn PowerShell.","Bản nháp · Chưa lưu");
                var memory = Field<object>(window,"memoryDraft");
                var home = Field<RichTextBox>(window,"report").Text;
                time += 300000;
                tick();
                await Wait(() => !schedule.Running && history.Count == 3,"U16 second scheduled run");
                Require(memory != null && Object.ReferenceEquals(memory,Field<object>(window,"memoryDraft"))
                    && home == Field<RichTextBox>(window,"report").Text,"U16 actual routine preserves memory draft and conversation");

                File.WriteAllText(slow,"");
                time += 300000;
                tick();
                await Wait(() => File.Exists(child),"U08 child process started");
                int pid = Int32.Parse(File.ReadAllText(child));
                File.Delete(slow);
                await Ask(window,"Máy chạy chậm. Chỉ đo RAM.","RAM vật lý");
                Require(Exited(pid) && !File.Exists(Path.Combine(root,"automation-overlap")) && !schedule.Running,"U08 user Ask waited for real job exit");
                File.Delete(child);
                Navigate(window, "automation");
                File.WriteAllText(slow,"");
                Field<Button>(window,"routineNow").PerformClick();
                await Wait(() => File.Exists(child),"U08 manual cancellation child started");
                int cancelledPid = Int32.Parse(File.ReadAllText(child));
                Field<Button>(window,"routineCancel").PerformClick();
                await Wait(() => !schedule.Running,"U08 cancel routine button reaped the job");
                Require(Exited(cancelledPid) && schedule.Enabled && history[history.Count - 1].Contains("Đã hủy"),
                    "U08 explicit cancel reaps the worker and leaves the schedule armed");
                File.Delete(slow);
                File.Delete(child);
                for (int i = 0; i < 25; i++) Call(window,"RoutineNote",i.ToString(),true);
                Require(history.Count == 20 && history[0] == "5" && history[19] == "24","U17 bounded history");
                File.WriteAllText(slow,"");
                time += 300000;
                tick();
                await Wait(() => File.Exists(child),"U09 close fixture child started");
                closePid = Int32.Parse(File.ReadAllText(child));
                window.Close();
            });
            Require(closePid != 0 && Exited(closePid) && routines() == 6,"U09 close drained its child with no late dispatch");
            Require(ProbeRoutineLease() == 0,"U18 released Windows session mutex after close");
            File.Delete(slow);
            File.Delete(child);
            InWindow(node,root,window => {
                Require(!Field<RoutineSchedule>(window,"routineSchedule").Enabled && (bool)Call(window,"ClaimRoutineWindow"),
                    "U01 U18 reopened Agent is off and released the first window lease");
                return Task.FromResult(0);
            });
            Console.WriteLine("WinForms automation suite passed: consent, timer, modal, foreground handoff, closure, private state and multiple windows.");
        }

        public static void CompositeCancellation(string node, string root)
        {
            Application.EnableVisualStyles();
            string memory = Path.Combine(root,@"memory\knowledge\records.json"),
                tasks = Path.Combine(root,@"memory\tasks\tasks.json"),
                slow = Path.Combine(root,"v401-slow-composite"),
                tree = Path.Combine(root,"v401-tree"), late = Path.Combine(root,"v401-late-response");
            byte[] memoryBefore = File.ReadAllBytes(memory), tasksBefore = File.ReadAllBytes(tasks);
            const string combined = "Xem công việc hôm nay, đo RAM và nhắc lại terminal mặc định của tôi.";
            InWindow(node,root,async window => {
                var run = Field<Button>(window,"run");
                var cancel = Field<Button>(window,"cancel");
                var input = Field<TextBox>(window,"input");
                var report = Field<RichTextBox>(window,"report");
                Func<IDictionary<string,object>> session = () => Field<IDictionary<string,object>>(window,"sessionContext");
                Func<IDictionary<string,object>> data = () => (IDictionary<string,object>)((IDictionary<string,object>)session()["task"])["data"];
                await Ask(window,"Chẩn đoán dự án R2Fixture bị lỗi.","dòng lỗi đầu tiên","Cần làm rõ yêu cầu");
                string project = (string)data()["id"];
                if (window.Text.StartsWith("Personal Agent 4.1.", StringComparison.Ordinal))
                {
                    await Ask(window,combined,"Công việc R2","Hoàn thành");
                    Require((string)data()["id"] != project && (string)data()["mode"] == "pc",
                        "a complete composite request starts its own task in 4.1");
                }
                else
                {
                    await Ask(window,combined,"Hãy xác định mục tiêu mới","Cần làm rõ yêu cầu");
                    Require((string)data()["id"] == project && (string)data()["mode"] == "project","R2 project session was changed");
                }
                await Ask(window,"Bắt đầu nhiệm vụ mới","Đã bắt đầu nhiệm vụ mới","Cần làm rõ yêu cầu");
                Require(session() == null,"R2 host kept the reset project session");
                File.WriteAllText(slow,"");
                try
                {
                    input.Text = combined;
                    run.PerformClick();
                    await Wait(() => File.Exists(tree) && File.ReadAllLines(tree).Length == 3,"R2 live composite tree");
                    int[] ids = Array.ConvertAll(File.ReadAllLines(tree),value => Int32.Parse(value));
                    Require(!run.Enabled && cancel.Enabled && !Array.Exists(ids,Exited),"R2 cancel needs a live worker tree");
                    cancel.PerformClick();
                    await Wait(() => run.Enabled && Array.TrueForAll(ids,Exited),"R2 worker, child and grandchild reclaimed");
                    Require(Field<Label>(window,"state").Text == "Đã hủy","R2 stopped Ask did not report cancellation");
                    Console.WriteLine("R2 cancelled live Core/child/grandchild and verified exit of all three.");
                }
                finally { File.Delete(slow); }
                await Ask(window,combined,"Công việc R2","Hoàn thành");
                Require((string)data()["mode"] == "pc" && (string)data()["id"] != project && Convert.ToInt32(data()["reads"]) == 3,
                    "R2 next Ask inherited the prior project's scope or budget");
                Require(report.Text.Contains("Tôi thích dùng CMD.") && report.Text.Contains("còn khả dụng"),"R2 next Ask missed real evidence");
                await Task.Delay(4600);
                Require(!File.Exists(late) && !report.Text.Contains("R2 late response marker"),"R2 delayed response escaped cancellation");
                Require(System.Linq.Enumerable.SequenceEqual(memoryBefore,File.ReadAllBytes(memory))
                    && System.Linq.Enumerable.SequenceEqual(tasksBefore,File.ReadAllBytes(tasks)),"R2 changed snapshot bytes");
            });
            Console.WriteLine("WinForms R2 cancellation fixture passed: session reset, next Ask, late response and byte-identical stores.");
        }

        public static void Tasks(string node, string root, bool deadline)
        {
            Application.EnableVisualStyles();
            InWindow(node, root, async window => {
                Func<IDictionary<string, object>> sessionState = () => Field<IDictionary<string, object>>(window, "sessionContext");
                Func<string> taskId = () => {
                    var session = sessionState();
                    var envelope = (IDictionary<string, object>)session["task"];
                    return (string)((IDictionary<string, object>)envelope["data"])["id"];
                };
                await Ask(window, "Tại sao dự án SwiftFixture không chạy được?", "dòng lỗi đầu tiên", "Cần làm rõ yêu cầu");
                string id = taskId();
                var log = "npm error connect ECONNREFUSED\n" + String.Concat(System.Linq.Enumerable.Repeat("ở \"stack\\fixture\"\n", 60));
                Require(Encoding.UTF8.GetByteCount(log) > 512, "long log fixture");
                await Ask(window, log, "Chưa xác nhận nguyên nhân", "Kết quả một phần");
                Require(taskId() == id, "long serialized request kept task ID");
                var prior = sessionState();
                await Ask(window, new String('ệ', 180), "Câu hỏi vượt 512 byte UTF-8", "Yêu cầu bị từ chối");
                Require(Object.ReferenceEquals(prior, sessionState()), "question limit keeps original signed session and TTL");
                await Ask(window, "npm error code EPERM\n" + new String('ệ', 1010), "Log vượt 3000 byte UTF-8", "Yêu cầu bị từ chối");
                Require(Object.ReferenceEquals(prior, sessionState()), "log limit keeps original signed session and TTL");
                var oversized = "npm error connect ECONNREFUSED\n" + new String('\\', 2300);
                Require(Encoding.UTF8.GetByteCount(oversized) < 3000, "UTF-8 question itself fits");
                await Ask(window, oversized, "Khung JSON vượt 4096 byte UTF-8", "Yêu cầu bị từ chối");
                Require(Object.ReferenceEquals(prior, sessionState()), "frame limit keeps original signed session and TTL");
                await Ask(window, "host localhost, port 4317", "lắng nghe tại localhost:4317", "Kết quả một phần");
                Require(taskId() == id, "host and port resume the same task");
                Require(!Object.ReferenceEquals(prior, sessionState()), "accepted response replaces the consumed session");
                await Ask(window, "npm error code ENOENT; path config/local.json", "Lỗi mới · ENOENT", "Kết quả một phần");
                Require(taskId() == id, "new error keeps task");
                await Ask(window, "EACCES nghĩa là gì?", "Hệ thống từ chối quyền", "Hoàn thành");
                Require(taskId() == id, "knowledge question keeps task");
                await Ask(window, "Nhớ lại ghi chú", "Bạn muốn tìm ghi chú nào", "Cần làm rõ yêu cầu");
                await Ask(window, "Đồng ý", "xác nhận thao tác nào", "Cần làm rõ yêu cầu");
                await Ask(window, "npm error code EPERM", "Lỗi mới · EPERM", "Kết quả một phần");
                Require(taskId() == id, "project log resumes after ambiguous follow-up");
                var forgedEnvelope = (IDictionary<string, object>)sessionState()["task"];
                forgedEnvelope["proof"] = new String('0', 64);
                await Ask(window, new String('ệ', 180), "ngữ cảnh không hợp lệ", "Yêu cầu bị từ chối");
                Require(sessionState() == null, "invalid HMAC does not restore previous session");
                string diagnosticRepo = Path.Combine(root, "diag-fixture");
                Directory.CreateDirectory(diagnosticRepo);
                File.WriteAllText(Path.Combine(diagnosticRepo, "package.json"), "{\"name\":\"diag-fixture\",\"engines\":{\"node\":\">=22\"}}");
                await Ask(window, "Chẩn đoán dự án \"" + diagnosticRepo + "\" bị lỗi.", "dòng lỗi đầu tiên", "Cần làm rõ yêu cầu");
                await Ask(window, "npm warn EBADENGINE, required Node >=18, current Node v18.8.0", "Manifest root khai báo Node >=22", "Kết quả một phần");
                await Ask(window, "Máy chạy chậm.", "Nguyên nhân máy chậm chưa được xác minh", "Kết quả một phần");
                await Ask(window, "Máy chạy chậm. Chỉ đo RAM.", "(Windows)", "Hoàn thành");
                await Ask(window, "Số đo này có nghĩa gì?", "Mẫu Windows ở lượt", "Kết quả một phần");
                if (deadline)
                {
                    File.WriteAllText(Path.Combine(root, "task-deadline"), "");
                    var watch = Stopwatch.StartNew();
                    var run = Field<Button>(window, "run");
                    Field<TextBox>(window, "input").Text = "Đo RAM và dung lượng ổ C và ổ D";
                    run.PerformClick();
                    await Wait(() => run.Enabled, "Core deadline", 61500);
                    string result = Field<RichTextBox>(window, "report").Text;
                    Require(watch.ElapsedMilliseconds >= 54000 && watch.ElapsedMilliseconds < 60000
                        && Field<Label>(window, "state").Text == "Kết quả một phần"
                        && result.Contains("Hết thời gian chung") && result.Contains("RAM vật lý") && result.Contains("(Windows)"),
                        "Core returns measured RAM before GUI deadline");
                    Console.WriteLine("WinForms shared deadline returned partial at {0} ms.", watch.ElapsedMilliseconds);
                }
            });
            Console.WriteLine("WinForms task continuity, input limits, interleaved lookup and Windows RAM passed.");
        }

        public static void PersonalTasks(string node, string root)
        {
            Application.EnableVisualStyles();
            InWindow(node, root, async window => {
                var preview = Field<Button>(window, "saveExperience");
                var run = Field<Button>(window, "run");
                string snapshot = Path.Combine(root, "memory", "tasks", "tasks.json");
                var json = new JavaScriptSerializer();
                await Ask(window, "Tạo công việc Kiểm định giao diện.", "Bản nháp công việc");
                var generation = Field<int>(window, "draftGeneration");
                var record = new Dictionary<string, object> { { "title", "Kiểm định giao diện" }, { "description", "" },
                    { "status", "pending" }, { "priority", "normal" }, { "dueDate", null }, { "checklist", new object[0] } };
                var draftReply = new CoreReply { Status = "completed", Result = new Dictionary<string, object> {
                    { "taskDraft", new Dictionary<string, object> { { "record", record } } } } };
                var receive = typeof(AgentWindow).GetMethod("ReceiveDraftForTurn", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance);
                Navigate(window, "processes");
                Navigate(window, "ask");
                receive.Invoke(window, new object[] { draftReply, generation, false });
                Require(!preview.Visible && Field<object>(window, "taskDraft") == null, "T17 delayed task draft rejected after tab change");
                await Ask(window, "Bắt đầu nhiệm vụ mới", "Đã bắt đầu nhiệm vụ mới");
                receive.Invoke(window, new object[] { draftReply, generation, false });
                Require(!preview.Visible, "T17 prior task draft rejected after task change");
                var current = Field<int>(window, "draftGeneration");
                receive.Invoke(window, new object[] { draftReply, current, true });
                Require(!preview.Visible, "T17 cancelled draft rejected");
                var mixed = (IDictionary<string, object>)draftReply.Result;
                mixed.Add("experience", new Dictionary<string, object> { { "title", "Fixture" }, { "text", "Fixture text" } });
                receive.Invoke(window, new object[] { draftReply, current, false });
                Require(!preview.Visible && Field<object>(window, "taskDraft") == null && Field<object>(window, "memoryDraft") == null,
                    "T18 mixed draft rejected");

                await Ask(window, "Tạo công việc Kiểm định giao diện.", "Bản nháp công việc");
                Exception failure = null;
                bool handled = false;
                string body = new String('ế', 220) + new String('"', 74);
                string step = new String('\\', 76);
                string due = DateTime.Today.ToString("yyyy-MM-dd");
                using (var timer = new System.Windows.Forms.Timer { Interval = 25 })
                {
                    timer.Tick += delegate {
                        Form dialog = null;
                        foreach (Form opened in Application.OpenForms)
                            if (opened.Owner == window) { dialog = opened; break; }
                        if (dialog == null) return;
                        timer.Stop();
                        try
                        {
                            Require(!File.Exists(snapshot), "T01 real editor started with empty task store");
                            var grid = ControlIn<DataGridView>(dialog, field => field.AccessibleName == "Checklist");
                            var description = ControlIn<TextBox>(dialog, field => field.AccessibleName == "Mô tả");
                            var save = ControlIn<Button>(dialog, field => field.Text == "Lưu công việc");
                            description.Text = new String('<', 768);
                            save.PerformClick();
                            Require(dialog.Visible && !File.Exists(snapshot)
                                && ControlIn<Label>(dialog, field => field.AccessibleName == "Kiểm tra nội dung công việc").Text == TaskContract.FrameMessage,
                                "T16 serialized WinForms gate refused before dispatch");
                            description.Text = body;
                            ControlIn<TextBox>(dialog, field => field.AccessibleName == "Hạn (YYYY-MM-DD)").Text = due;
                            ControlIn<ComboBox>(dialog, field => field.AccessibleName == "Ưu tiên").SelectedIndex = 2;
                            for (int index = 0; index < 12; index++) grid.Rows.Add(index == 0, step);
                            handled = true;
                            save.PerformClick();
                            Require(dialog.DialogResult == DialogResult.OK, "T16 near-limit editor confirmed save: "
                                + ControlIn<Label>(dialog, field => field.AccessibleName == "Kiểm tra nội dung công việc").Text);
                        }
                        catch (Exception error) { failure = error; dialog.Close(); }
                    };
                    timer.Start();
                    preview.PerformClick();
                }
                if (failure != null) throw failure;
                Require(handled, "task editor controls filled");
                var output = Field<RichTextBox>(window, "report");
                await Wait(() => run.Enabled && output.Text.Contains("Đã đọc lại đúng ID và phiên bản"), "confirmed task refresh");
                var stored = (IDictionary<string, object>)json.DeserializeObject(File.ReadAllText(snapshot));
                var saved = (IDictionary<string, object>)((IList)stored["tasks"])[0];
                Require((string)saved["description"] == body && (string)saved["priority"] == "high" && (string)saved["dueDate"] == due,
                    "T07 saved exact description, priority and deadline");
                var steps = (IList)saved["checklist"];
                Require(steps.Count == 12 && Equals(((IDictionary<string, object>)steps[0])["done"], true)
                    && (string)saved["status"] == "pending", "T07 saved explicit checkbox without changing task status");
                var payload = new Dictionary<string, object>();
                foreach (string key in TaskContract.EditKeys) payload.Add(key, saved[key]);
                var packet = new Dictionary<string, object> { { "version", 1 }, { "operation", "task-save" }, { "record", payload } };
                int createBytes = Encoding.UTF8.GetByteCount(json.Serialize(packet));
                string framePath = Path.Combine(root, "task-frame-bytes");
                Require(Int32.Parse(File.ReadAllText(framePath)) == createBytes, "T16 captured WinForms create bytes match serializer");
                packet.Add("id", saved["id"]);
                packet.Add("revision", saved["updatedAt"]);
                int updateBytes = Encoding.UTF8.GetByteCount(json.Serialize(packet));
                Require(updateBytes >= 3100 && updateBytes <= TaskContract.SaveBytes, "T16 WinForms update stays within serialized limit");
                File.Delete(framePath);
                bool reopened = false;
                using (var timer = new System.Windows.Forms.Timer { Interval = 25 })
                {
                    timer.Tick += delegate {
                        foreach (Form dialog in Application.OpenForms)
                        {
                            if (dialog.Owner != window) continue;
                            timer.Stop();
                            reopened = true;
                            ControlIn<Button>(dialog, field => field.Text == "Lưu công việc").PerformClick();
                            if (dialog.DialogResult != DialogResult.OK) dialog.Close();
                            break;
                        }
                    };
                    timer.Start();
                    Field<Button>(window, "editTask").PerformClick();
                    await Wait(() => reopened && run.Enabled, "near-limit update retained original fields");
                }
                Require(output.Text.Contains("Đã đọc lại đúng ID và phiên bản") && Int32.Parse(File.ReadAllText(framePath)) == updateBytes,
                    "T16 captured WinForms update bytes match serializer");
                Console.WriteLine("WinForms JavaScriptSerializer task-save UTF-8: create {0}, update {1} bytes.", createBytes, updateBytes);
            });
            Console.WriteLine("WinForms personal tasks fixture passed: stale generation, mixed drafts, frame, checklist and commit.");
        }

        private static async Task Draft(AgentWindow window, string title, string body, bool save, bool editing = false, string expected = null)
        {
            Exception failure = null;
            bool handled = false;
            using (var timer = new System.Windows.Forms.Timer { Interval = 25 })
            {
                timer.Tick += delegate {
                    Form editor = null;
                    foreach (Form candidate in Application.OpenForms)
                        if (candidate.Text == "Ghi nhớ cục bộ") { editor = candidate; break; }
                    if (editor == null) return;
                    timer.Stop();
                    try
                    {
                        ControlIn<TextBox>(editor, field => field.AccessibleName == "Tiêu đề").Text = title;
                        var bodyField = ControlIn<TextBox>(editor, field => field.AccessibleName == "Nội dung ghi nhớ");
                        if (expected != null) Require(bodyField.Text == expected, "editor shows current note content");
                        bodyField.Text = body;
                        ControlIn<Button>(editor, button => button.Text == (save ? "Lưu ghi nhớ" : "Hủy")).PerformClick();
                        handled = true;
                    }
                    catch (Exception error) { failure = error; editor.DialogResult = DialogResult.Cancel; }
                };
                timer.Start();
                Field<Button>(window, editing ? "editMemory" : "browse").PerformClick();
                await Wait(() => handled || failure != null, "editor action");
            }
            if (failure != null) throw failure;
            Require(handled, "memory editor");
        }

        private static void InWindow(string node, string root, Func<AgentWindow, Task> scenario)
        {
            Exception failure = null;
            bool completed = false;
            using (var window = new AgentWindow(root, node))
            {
                window.Shown += async delegate {
                    try { Navigate(window, "ask"); await scenario(window); completed = true; }
                    catch (Exception error) { failure = error; }
                    finally
                    {
                        if (failure != null)
                        {
                            Form editor = null;
                            foreach (Form candidate in Application.OpenForms)
                                if (candidate.Owner == window) { editor = candidate; break; }
                            if (editor != null) editor.Close();
                        }
                        window.Close();
                    }
                };
                window.ShowDialog();
            }
            if (failure != null) throw failure;
            Require(completed, "form closed");
        }

        private static async Task ChatDraft(AgentWindow window, string proposed, string current, string replacement, bool save,
            Action beforeSave = null, bool experience = false)
        {
            Exception failure = null;
            bool handled = false, selected = false;
            using (var timer = new System.Windows.Forms.Timer { Interval = 25 })
            {
                timer.Tick += delegate {
                    Form dialog = null;
                    foreach (Form opened in Application.OpenForms)
                        if (opened.Owner == window) { dialog = opened; break; }
                    if (dialog == null) return;
                    try
                    {
                        if (dialog.Text == "Chọn cách lưu ghi nhớ" && !selected)
                        {
                            Require(current != null, "candidate prompt only when a known note is available");
                            selected = true;
                            ControlIn<Button>(dialog, button => button.Text == "Sửa mục đã chọn").PerformClick();
                            return;
                        }
                        if (dialog.Text != "Ghi nhớ cục bộ") return;
                        timer.Stop();
                        var body = ControlIn<TextBox>(dialog, field => field.AccessibleName == "Nội dung ghi nhớ");
                        Require(proposed == null || body.Text == proposed, "editor keeps the proposed wording");
                        Require(ControlIn<TextBox>(dialog, field => field.AccessibleName == "Nguồn").Text == (experience ? "user" : "user-chat"),
                            "draft keeps its source");
                        if (experience)
                            Require((string)ControlIn<ComboBox>(dialog, field => field.AccessibleName == "Loại bằng chứng").SelectedItem
                                == "Kinh nghiệm chưa kiểm chứng", "legacy experience keeps its kind");
                        if (current != null)
                        {
                            var previous = ControlIn<TextBox>(dialog, field => field.AccessibleName == "Nội dung hiện tại");
                            Require(previous.ReadOnly && previous.Text.Contains(current), "candidate editor shows the current contents");
                        }
                        if (replacement != null) body.Text = replacement;
                        if (beforeSave != null) beforeSave();
                        ControlIn<Button>(dialog, button => button.Text == (save ? "Lưu ghi nhớ" : "Hủy")).PerformClick();
                        handled = true;
                    }
                    catch (Exception error) { failure = error; timer.Stop(); dialog.DialogResult = DialogResult.Cancel; }
                };
                timer.Start();
                var review = Field<Button>(window, "saveExperience");
                Require(review.Visible && review.Text == (experience ? "Lưu kinh nghiệm…" : "Xem bản nháp…"), "draft can be reviewed");
                review.PerformClick();
                await Wait(() => handled || failure != null, "chat editor");
            }
            if (failure != null) throw failure;
        }

        public static string PersonalMemory(string node, string root)
        {
            Application.EnableVisualStyles();
            string id = null, revision = null;
            string snapshot = Path.Combine(root, @"memory\knowledge\records.json");
            const string cmd = "Tôi ưu tiên dùng CMD hơn PowerShell.";
            const string ps = "Tôi ưu tiên dùng PowerShell hơn CMD.";
            InWindow(node, root, async window => {
                var review = Field<Button>(window, "saveExperience");
                var run = Field<Button>(window, "run");
                var items = Field<ComboBox>(window, "memoryItems");
                await Ask(window, "Ghi nhớ: " + cmd, "Bản nháp · Chưa lưu");
                Require(review.Visible && !File.Exists(snapshot), "creating a draft does not write a snapshot");
                Navigate(window, "memory-list");
                Navigate(window, "ask");
                Require(!review.Visible && !Field<RichTextBox>(window, "report").Text.Contains("Bản nháp · Chưa lưu"),
                    "changing pages invalidates the draft and clears its preview");
                await Ask(window, "Ghi nhớ: " + cmd, "Bản nháp · Chưa lưu");
                await Ask(window, "Bắt đầu nhiệm vụ mới", "Đã bắt đầu nhiệm vụ mới");
                Require(!review.Visible && !File.Exists(snapshot), "new task invalidates draft");
                await Ask(window, "Ghi nhớ: " + cmd, "Bản nháp · Chưa lưu");
                await ChatDraft(window, cmd, null, null, false);
                Require(!File.Exists(snapshot), "cancelling the editor does not write a snapshot");
                Navigate(window, "ask");
                await Ask(window, "Ghi nhớ: " + cmd, "Bản nháp · Chưa lưu");
                await Ask(window, "Đồng ý", "Đồng ý");
                Require(!review.Visible && !File.Exists(snapshot), "chat confirmation cannot save a draft");
                await Ask(window, "Ghi nhớ: " + cmd, "Bản nháp · Chưa lưu");
                await ChatDraft(window, cmd, null, null, true);
                await Wait(() => run.Enabled && items.Items.Count == 1 && File.Exists(snapshot), "completed chat save");
                await Find(window, "terminal", 1);
                var existing = items.SelectedItem;
                id = (string)existing.GetType().GetField("Id").GetValue(existing);
                revision = (string)existing.GetType().GetField("Revision").GetValue(existing);
                Navigate(window, "ask");
                await Ask(window, "Tôi thích dùng terminal nào?", "user-chat");
                await Ask(window, "Hãy nhớ rằng " + ps, "Khác giá trị cùng thuộc tính");
                await ChatDraft(window, ps, cmd, null, true);
                await Wait(() => run.Enabled && items.Items.Count == 1 && items.SelectedItem != null
                    && Field<RichTextBox>(window, "report").Text.Contains("Đã lưu"), "committed candidate update");
                var updated = items.SelectedItem;
                var savedRevision = (string)updated.GetType().GetField("Revision").GetValue(updated);
                Require((string)updated.GetType().GetField("Id").GetValue(updated) == id && savedRevision != revision,
                    "the update refreshed the revision of the same selected ID");
                revision = savedRevision;
                Navigate(window, "ask");
                await Ask(window, "Lưu ghi chú: " + ps, "Nội dung trùng");
                await ChatDraft(window, ps, ps, "STALE_EDIT_MARKER", true, () => {
                    var fields = new Dictionary<string, object> {
                        { "id", id }, { "revision", revision },
                        { "record", new Dictionary<string, object> { { "title", "Sở thích terminal" }, { "text", cmd },
                            { "kind", "user-note" }, { "category", "preference" }, { "source", "user-chat" } } }
                    };
                    var newer = CoreProcess.Run(node, root, "memory-save", null, "", System.Threading.CancellationToken.None, fields);
                    Require(newer.Status == "completed", "another confirmed fixture write wins during the open editor");
                });
                await Wait(() => run.Enabled && Field<RichTextBox>(window, "report").Text.Contains("Ghi chú đã thay đổi"), "stale revision rejected");
                Require(Application.OpenForms.Count == 1 && !File.ReadAllText(snapshot).Contains("STALE_EDIT_MARKER"),
                    "stale editor does not roll forward or overwrite");
                Navigate(window, "ask");
                await Ask(window, "Ghi nhớ: " + cmd, "Bản nháp · Chưa lưu");
                var slow = Path.Combine(root, "slow-fixture");
                File.WriteAllText(slow, "");
                try
                {
                    Field<TextBox>(window, "input").Text = "Hãy nhớ rằng " + ps;
                    run.PerformClick();
                    Field<Button>(window, "cancel").PerformClick();
                    await Wait(() => run.Enabled, "cancelled draft request");
                    Require(Field<Label>(window, "state").Text == "Đã hủy" && !review.Visible, "cancelled ask cannot restore a draft");
                }
                finally { File.Delete(slow); }
            });
            InWindow(node, root, async window => {
                await Ask(window, "Which terminal do I prefer?", cmd);
                Navigate(window, "memory-list");
                await Find(window, "", 1);
                var current = Field<ComboBox>(window, "memoryItems").SelectedItem;
                Require((string)current.GetType().GetField("Id").GetValue(current) == id, "reopened store contains the same ID");
                Navigate(window, "ask");
                await Ask(window, "Kiểm tra môi trường Node và npm", "Node.js");
                await ChatDraft(window, null, null, "Nội dung kinh nghiệm fixture được đã xem lại.", true, experience: true);
                await Wait(() => Field<Button>(window, "run").Enabled && Field<ComboBox>(window, "memoryItems").Items.Count == 2,
                    "legacy experience saves through the same editor");
                Navigate(window, "ask");
                const string uncertain = "Ghi chú fixture để kiểm biên nhận.";
                await Ask(window, "Ghi nhớ: " + uncertain, "Bản nháp · Chưa lưu");
                var receiptFault = Path.Combine(root, "invalid-memory-receipt");
                var bytes = File.ReadAllText(snapshot);
                File.WriteAllText(receiptFault, "");
                try
                {
                    await ChatDraft(window, uncertain, null, null, true);
                    await Wait(() => Field<RichTextBox>(window, "report").Text.Contains("Chưa xác nhận được biên nhận lưu"),
                        "invalid memory receipt is never shown as saved");
                    Require(Application.OpenForms.Count == 1 && File.ReadAllText(snapshot) == bytes,
                        "an uncertain acknowledgement does not reopen the editor or write the fixture");
                }
                finally { File.Delete(receiptFault); }
                Navigate(window, "ask");
                const string readback = "MarbleReadBack991 note for the read-back fixture.";
                await Ask(window, "Ghi nhớ: " + readback, "Bản nháp · Chưa lưu");
                var readbackFault = Path.Combine(root, "memory-readback-fault");
                File.WriteAllText(readbackFault, "");
                try
                {
                    await ChatDraft(window, readback, null, null, true);
                    await Wait(() => Field<RichTextBox>(window, "report").Text.Contains("Chưa đối chiếu được bản ghi"),
                        "successful receipt with failed refresh");
                    Require(Field<Label>(window, "state").Text == "Kết quả một phần"
                        && Application.OpenForms.Count == 1 && File.ReadAllText(snapshot).Contains(readback),
                        "a read-back failure keeps the committed write and closes the editor");
                }
                finally { File.Delete(readbackFault); }
                await Find(window, "MarbleReadBack991", 1);
            });
            return "WinForms personal memory: draft, cancel, save, restart, contextual recall, update and stale revision passed.";
        }

        public static async Task LauncherTurn(AgentWindow window, string root)
        {
            var marker = Path.Combine(root, "absolute-launcher-result");
            try
            {
                Navigate(window, "memory-list");
                if (!File.Exists(marker))
                {
                    await Find(window, "QuartzNewOnly", 1);
                    await Draft(window, "La bàn Garnet", "LauncherR01", true, true, "QuartzNewOnly");
                    await Wait(() => Field<Button>(window, "run").Enabled, "launcher edit");
                    await Find(window, "LauncherR01", 1);
                    File.WriteAllText(marker, "edited");
                }
                else
                {
                    await Find(window, "QuartzNewOnly", 0);
                    await Find(window, "LauncherR01", 1);
                    await Draft(window, "La bàn Garnet", "LauncherR01", false, true, "LauncherR01");
                    File.WriteAllText(marker, "reopened");
                }
            }
            catch (Exception error) { File.WriteAllText(marker, error.GetType().Name); }
            finally { window.Close(); }
        }

        public static string Lookups(string node, string root)
        {
            Application.EnableVisualStyles();
            var documents = Path.Combine(root, @"memory\documents");
            Directory.CreateDirectory(documents);
            File.WriteAllText(Path.Combine(documents, "fixture.md"), "# QuartzProtocol\n\nQuartzProtocol uses a local fixture.");
            InWindow(node, root, async window => {
                var items = Field<ComboBox>(window, "memoryItems");
                var run = Field<Button>(window, "run");
                Navigate(window, "memory-list");
                await Draft(window, "Amber Compass", "Fixture memory text", true);
                await Wait(() => run.Enabled && items.Items.Count == 1, "saved fixture note");
                await Find(window, "Amber", 1);
                Navigate(window, "ask");
                Require(!Field<CheckBox>(window, "localModel").Checked, "offline lookup selected");
                await Ask(window, "Recall my note about Amber Compass", "Fixture memory text", "Hoàn thành");
                await Ask(window, "Recall my note about Silver Orchid", "Chưa thấy ghi chú", "Hoàn thành");
                await Ask(window, "Why does QuartzProtocol fail?", "chưa xác minh", "Kết quả một phần");
                Navigate(window, "knowledge");
                await Ask(window, "Tra cứu tài liệu QuartzProtocol", "fixture.md#L", "Hoàn thành");
                await Ask(window, "Why does QuartzProtocol fail?", "chưa xác minh", "Kết quả một phần");
                await Ask(window, "What does ENOENT mean and why did HelioSnow fail?", "Chưa đủ bằng chứng", "Kết quả một phần");
                await Ask(window, "Explain HelioSnow", "Chưa đủ bằng chứng", "Dữ liệu chưa có");
            });
            return "WinForms focused: Memory save/search, Home recall hit/miss, Knowledge excerpt, partial and unavailable passed offline.";
        }

        public static void Semantics(string node, string root)
        {
            Application.EnableVisualStyles();
            var folder = Path.Combine(root, @"projects\Mau");
            Directory.CreateDirectory(folder);
            foreach (int size in new[] { 8, 9, 10 })
                File.WriteAllBytes(Path.Combine(folder, "sample-" + size + ".bin"), new byte[size]);
            InWindow(node, root, async window => {
                var turns = Field<List<KeyValuePair<string, string>>>(window, "homeTurns");
                Func<string> lastReply = () => turns[turns.Count - 1].Value;
                Require(!Field<CheckBox>(window, "localModel").Checked, "offline semantics selected");
                await Ask(window, "Không cần đo RAM, chỉ đo ổ D.", "Ổ D:", "Hoàn thành");
                Require(lastReply().Contains("Ổ D:") && !lastReply().Contains("RAM vật lý"), "T13 skipped RAM");
                await Ask(window, "Đo dung lượng ổ C và ổ D, trừ ổ C.", "Ổ D:", "Hoàn thành");
                Require(lastReply().Contains("Ổ D:") && !lastReply().Contains("Ổ C:"), "T14 skipped drive C");
                await Ask(window, "Kiểm tra thư mục " + folder + " xem có tệp nào lớn hơn 9 byte không.",
                    "sample-10.bin · 10 B", "Hoàn thành");
                Require(lastReply().Contains("sample-10.bin") && !lastReply().Contains("sample-9.bin")
                    && !lastReply().Contains("sample-8.bin"), "T15 strict cutoff");
                await Ask(window, "Đo dung lượng thư mục \"" + folder + "\", trừ thư mục con Archive.",
                    "loại trừ thư mục con", "Cần làm rõ yêu cầu");
                foreach (string number in new[] { "1.500", "1,500" })
                    await Ask(window, "Tìm tệp lớn hơn " + number + " MB trong thư mục " + folder,
                        "Hãy nhập lại ngưỡng", "Cần làm rõ yêu cầu");
                await Ask(window, "Kiểm tra RAM, tiến trình và nhiệt độ GPU.",
                    "Chưa hỗ trợ đo nhiệt độ GPU", "Cần làm rõ yêu cầu");
                await Ask(window, "Đồng ý", "RAM vật lý");
                Require(lastReply().Contains("RAM vật lý") && lastReply().Contains("Tiến trình")
                    && !lastReply().Contains("GPU"), "T09 confirmed only the supported probes");
                for (int turn = 0; turn < 3; turn++)
                {
                    var watch = Stopwatch.StartNew();
                    await Ask(window, "Kiểm tra tình trạng máy tính", "Tiến trình", "Hoàn thành");
                    Require(lastReply().Contains("Tiến trình") && lastReply().Contains("RAM"), "checkup showed the measured scope");
                    Console.WriteLine("WinForms checkup {0}: {1} ms ({2})", turn + 1, watch.ElapsedMilliseconds,
                        Field<Label>(window, "state").Text);
                }
            });
            Console.WriteLine("WinForms semantic cases passed offline.");
        }

        public static void Evidence(string node, string root)
        {
            Application.EnableVisualStyles();
            var documents = Path.Combine(root, @"memory\documents");
            Directory.CreateDirectory(documents);
            File.WriteAllText(Path.Combine(documents, "app.md"), "# AurigaRunner\n\nstartup timeout: 15 seconds.");
            File.WriteAllText(Path.Combine(documents, "policy.md"), "# AurigaRunner\n\nstartup timeout: 30 seconds.");
            File.WriteAllText(Path.Combine(documents, "unrelated.md"), "# DracoDaemon\n\nstartup timeout: 600 seconds.");
            InWindow(node, root, async window => {
                var report = Field<RichTextBox>(window, "report");
                Require(!Field<CheckBox>(window, "localModel").Checked, "offline evidence selected");
                Navigate(window, "knowledge");
                await Ask(window, "EBADENGINE có nghĩa là gì?", "docs.npmjs.com", "Hoàn thành");
                Require(report.Text.Contains("required") && report.Text.Contains("engine-strict"), "npm evidence");
                await Ask(window, "Tra cứu tài liệu AurigaRunner startup timeout", "app.md#L3-L3", "Hoàn thành");
                Require(!report.Text.Contains("DracoDaemon"), "retrieval excluded a different entity");
                await Ask(window, "What is the startup timeout for AurigaRunner?", "mâu thuẫn", "Kết quả một phần");
                Require(report.Text.Contains("15 seconds") && report.Text.Contains("30 seconds")
                    && report.Text.Contains("app.md#L3-L3") && report.Text.Contains("policy.md#L3-L3"), "both values have sources");
                await Ask(window, "Why does LumenSpindle hit a startup timeout?", "Chưa đủ bằng chứng", "Dữ liệu chưa có");
                Navigate(window, "ask");
                await Ask(window, "Vì sao kết nối bị từ chối?\r\nnpm error connect ECONNREFUSED",
                    "chưa xác định dịch vụ", "Kết quả một phần");
                await Ask(window, "Tôi muốn biết lỗi thiếu gì.\r\nError: Cannot find module 'auriga-widget'\r\ncode: MODULE_NOT_FOUND",
                    "lockfile", "Kết quả một phần");
                var turns = Field<List<KeyValuePair<string, string>>>(window, "homeTurns");
                Require(turns[turns.Count - 1].Value.Contains("đường dẫn tương đối"), "module and path checks separated");
            });
            Console.WriteLine("WinForms evidence cases passed offline.");
        }

        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr FindWindow(string className, string title);
        [DllImport("user32.dll")]
        private static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll")]
        private static extern IntPtr GetDlgItem(IntPtr window, int id);
        [DllImport("user32.dll")]
        private static extern bool PostMessage(IntPtr window, uint message, IntPtr wparam, IntPtr lparam);
        private delegate bool ThreadWindow(IntPtr window, IntPtr data);
        [DllImport("user32.dll")]
        private static extern bool EnumThreadWindows(uint thread, ThreadWindow callback, IntPtr data);
        [DllImport("kernel32.dll")]
        private static extern uint GetCurrentThreadId();
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr wparam, string value);

        private static async Task BrowseProject(AgentWindow window, string directory)
        {
            bool handled = false;
            using (var timer = new System.Windows.Forms.Timer { Interval = 35 })
            {
                timer.Tick += delegate {
                    if (handled) return;
                    EnumThreadWindows(GetCurrentThreadId(), (dialog, unused) => {
                        if (GetWindow(dialog, 4) != window.Handle || GetDlgItem(dialog, 2) == IntPtr.Zero) return true;
                        if (directory != null) SendMessage(dialog, 0x467, new IntPtr(1), directory);
                        handled = PostMessage(dialog, 0x111, new IntPtr(directory == null ? 2 : 1), IntPtr.Zero);
                        return false;
                    }, IntPtr.Zero);
                };
                timer.Start();
                Field<Button>(window, "browse").PerformClick();
                await Wait(() => handled && !Field<bool>(window, "foregroundIntent"), "native checkout dialog", 35000);
            }
        }

        private static async Task OpenProject(AgentWindow window, IDictionary<string, object> project)
        {
            var start = typeof(AgentWindow).GetMethod("StartTask", System.Reflection.BindingFlags.Instance
                | System.Reflection.BindingFlags.NonPublic);
            var reply = await (Task<CoreReply>)start.Invoke(window, new object[] { false, project["id"], null, null });
            Require(reply.Status == "completed", "managed fixture checkout was loaded: " + reply.Code);
            Require(Field<RichTextBox>(window, "report").Text.Contains((string)project["commit"]), "actual fixture commit");
            var accept = Field<Button>(window, "acceptCheckout");
            if (accept.Visible)
            {
                Require(!Field<Button>(window, "executeTrusted").Enabled, "checkout acceptance is a separate control");
                accept.PerformClick();
                await Wait(() => Field<Button>(window, "run").Enabled, "accept reviewed tree", 35000);
                Require(Field<Label>(window, "state").Text == "Hoàn thành", "reviewed tree accepted through UI");
            }
        }

        private static async Task ProjectStep(AgentWindow window, string action, bool? allow, string status, string evidence,
            Action whileApproving = null, string cancelMarker = null)
        {
            var execute = Field<Button>(window, "executeTrusted");
            var cancel = Field<Button>(window, "cancel");
            var run = Field<Button>(window, "run");
            var report = Field<RichTextBox>(window, "report");
            Require(execute.Enabled && execute.Text.Contains(" " + action + "…"), "expected next approved step " + action);
            int prompts = 0;
            bool cancelled = false;
            Exception failure = null;
            IntPtr handled = IntPtr.Zero;
            var watch = Stopwatch.StartNew();
            using (var timer = new System.Windows.Forms.Timer { Interval = 30 })
            {
                timer.Tick += delegate {
                    var dialog = FindWindow("#32770", "Xác nhận chạy dự án tin cậy");
                    if (dialog != IntPtr.Zero && dialog != handled && GetWindow(dialog, 4) == window.Handle)
                    {
                        handled = dialog;
                        prompts++;
                        bool accept = allow == true;
                        try { if (whileApproving != null) whileApproving(); }
                        catch (Exception error) { failure = error; accept = false; }
                        PostMessage(GetDlgItem(dialog, accept ? 6 : 7), 0x00F5, IntPtr.Zero, IntPtr.Zero);
                    }
                    if (!cancelled && cancelMarker != null && File.Exists(cancelMarker) && cancel.Enabled)
                    {
                        cancelled = true;
                        cancel.PerformClick();
                    }
                };
                timer.Start();
                execute.PerformClick();
                await Wait(() => run.Enabled, "project step " + action, 35000);
            }
            if (failure != null) throw failure;
            Require(prompts == (allow.HasValue ? 1 : 0), "separate native approval for " + action);
            Require(Field<Label>(window, "state").Text == status && report.Text.Contains(evidence),
                "project step " + action + " expected " + status + " / " + evidence + ", got "
                + Field<Label>(window, "state").Text + "\n" + report.Text);
            if (cancelMarker != null) Require(cancelled && File.Exists(cancelMarker), "cancel does not roll back prior writes");
            Console.WriteLine("WinForms project {0}: {1} ms ({2})", action, watch.ElapsedMilliseconds, status);
        }

        public static void Projects(string node, string root)
        {
            Application.EnableVisualStyles();
            var manifest = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                File.ReadAllText(Path.Combine(root, "project-fixtures.json")));
            var cases = (IDictionary<string, object>)manifest["cases"];
            Func<string, IDictionary<string, object>> fixture = label => (IDictionary<string, object>)cases[label];
            InWindow(node, root, async window => {
                await Ask(window, "Dự án của tôi báo ECONNREFUSED. Nguyên nhân là gì?", "chưa xác định dịch vụ", "Kết quả một phần");
                await Ask(window, "npm báo EBADENGINE, required Node >=22, current Node v20.11.0. Tôi cần làm gì?",
                    "Node 20.11.0 không đáp ứng >=22", "Kết quả một phần");
                await Ask(window, "Tại sao dự án QuartzHelio330 của tôi không chạy được?", "thao tác đã thực hiện", "Cần làm rõ yêu cầu");
                Navigate(window, "trusted-clone");
                Require(Field<Label>(window, "urlCaption").Visible && Field<TextBox>(window, "input").AccessibleName == "URL GitHub công khai",
                    "URL and conversation fields visually distinguished");
                var report = Field<RichTextBox>(window, "report");
                await OpenProject(window, fixture("success"));
                Require(report.Text.Contains("Package · pa-fixture-success") && report.Text.Contains((string)fixture("success")["id"])
                    && report.Text.Contains((string)fixture("success")["directory"]), "package, UUID and checkout path");
                Require(report.Text.Contains("instruction-like-text") && report.Text.Contains("install → build → test"), "ordered plan with untrusted README risk");
                await ProjectStep(window, "install", false, "Yêu cầu bị từ chối", "approval-required");
                Require(!Directory.Exists(Path.Combine((string)fixture("success")["directory"], ".pa-runtime")), "refusal did not start");
                await ProjectStep(window, "install", true, "Hoàn thành", "Lệnh install kết thúc với mã thoát 0");
                Require(!File.Exists(Path.Combine((string)fixture("success")["directory"], "built.txt")), "no automatic next action");
                Navigate(window, "ask");
                Navigate(window, "trusted-clone");
                Require(report.Text.Contains("Lệnh install kết thúc với mã thoát 0"), "workflow remains in the same desktop session");
                await ProjectStep(window, "build", true, "Hoàn thành", "BUILD-FIXTURE-OK");
                await ProjectStep(window, "test", true, "Hoàn thành", "TEST-FIXTURE-OK");
                Require(!Field<Button>(window, "executeTrusted").Enabled, "sequence completed");

                await OpenProject(window, fixture("failure"));
                await ProjectStep(window, "install", true, "Hoàn thành", "Lệnh install kết thúc với mã thoát 0");
                await ProjectStep(window, "build", true, "Lỗi", "đối chiếu trạng thái lắng nghe");
                Require(report.Text.Contains("ECONNREFUSED") && report.Text.Contains("37")
                    && report.Text.Contains("[ẩn]") && !report.Text.Contains("FIXTURE_LOG_MARKER")
                    && !report.Text.Contains("FIXTURE_DB_MARKER") && !report.Text.Contains("FIXTURE_COOKIE_MARKER")
                    && !report.Text.Contains("FIXTURE_URL_MARKER") && report.Text.Contains("Bằng chứng của phiên cần kiểm tra lại"),
                    "actual exit, diagnosis and displayed log redaction");
                Require(!report.Text.Contains("FIXTURE_SIGNING_VALUE") && report.Text.Contains("EACCES")
                    && report.Text.Contains("SECRET_KEY=change-me"), "new key filtered without losing diagnostics or placeholders");
                Field<Button>(window, "executeTrusted").PerformClick();
                Require(!Field<Button>(window, "executeTrusted").Enabled
                    && File.Exists(Path.Combine((string)fixture("failure")["directory"], "failed-output.txt")),
                    "failed build blocks continuation and leaves writes on disk");

                await OpenProject(window, fixture("incompatible"));
                await ProjectStep(window, "install", null, "Bị chặn", "runtime-mismatch");
                await OpenProject(window, fixture("missing"));
                Require(!Field<ComboBox>(window, "trustedStep").Items.Contains("test"), "no invented test script");
                Require(report.Text.Contains("Thiếu package-lock.json"), "missing lockfile warning");

                await OpenProject(window, fixture("checkout"));
                await ProjectStep(window, "install", true, "Yêu cầu bị từ chối", "project-changed", () =>
                    File.WriteAllText(Path.Combine((string)fixture("checkout")["directory"], ".git", "HEAD"), new String('9', 40) + "\n"));
                await OpenProject(window, fixture("runtime"));
                Field<ComboBox>(window, "trustedRuntime").SelectedIndex = 1;
                await ProjectStep(window, "install", true, "Yêu cầu bị từ chối", "runtime-changed", () =>
                    File.AppendAllText(Path.Combine((string)manifest["portable"], "node.exe"), " changed"));

                await OpenProject(window, fixture("cancel"));
                await ProjectStep(window, "install", true, "Hoàn thành", "Lệnh install kết thúc với mã thoát 0");
                var marker = Path.Combine((string)fixture("cancel")["directory"], "cancelled-fixture");
                await ProjectStep(window, "build", true, "Đã hủy", "có thể còn trên đĩa", cancelMarker: marker);
                Field<Button>(window, "executeTrusted").PerformClick();
                Require(!Field<Button>(window, "executeTrusted").Enabled, "cancelled build blocks continuation");
                await OpenProject(window, fixture("cancel"));
                await ProjectStep(window, "install", null, "Hoàn thành", "Bước này không chạy lại npm");
                await ProjectStep(window, "build", true, "Hoàn thành", "RESUMED-FIXTURE-OK");
                await ProjectStep(window, "test", true, "Hoàn thành", "Lệnh test kết thúc với mã thoát 0");
                Require(!report.Text.Contains("Đã kiểm chứng bước"), "exit-only result uses a narrow claim");

                await OpenProject(window, fixture("success"));
                await ProjectStep(window, "install", null, "Hoàn thành", "Bước này không chạy lại npm");
                File.AppendAllText(Path.Combine(root, "core", "trusted-diagnostics.mjs"), "\n// fixture integrity change");
                await ProjectStep(window, "build", null, "Bị chặn", "agent-integrity-mismatch");
                Require(!Field<Button>(window, "executeTrusted").Enabled, "integrity failure stops this window");
            });
            Console.WriteLine("WinForms project workflows passed with real approved npm actions on developer fixtures.");
        }

        public static void ReviewHandoff(string node, string root)
        {
            Application.EnableVisualStyles();
            var manifest = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                File.ReadAllText(Path.Combine(root, "project-fixtures.json")));
            var cases = (IDictionary<string, object>)manifest["cases"];
            var fixture = (IDictionary<string, object>)cases["success"];
            var url = (string)fixture["url"];
            var id = (string)fixture["id"];
            var commit = (string)fixture["commit"];
            var calls = Path.Combine(root, "review-project-calls");
            var starts = Path.Combine(root, "review-core-starts");
            var requests = Path.Combine(root, "review-ask.jsonl");
            var replies = Path.Combine(root, "review-reply.jsonl");
            var reads = Path.Combine(root, "review-reader.jsonl");
            var fake = Path.Combine(root, "review-proposal-fixture");
            var fault = Path.Combine(root, "review-trusted-fixture");
            var receiptPath = Path.Combine(root, "projects", id + ".json");
            var forms = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(
                File.ReadAllText(Path.Combine(root, "review-grammar.json")));
            var start = typeof(AgentWindow).GetMethod("StartTask", System.Reflection.BindingFlags.Instance
                | System.Reflection.BindingFlags.NonPublic);
            var select = typeof(AgentWindow).GetMethod("OpenSelectedCheckout", System.Reflection.BindingFlags.Instance
                | System.Reflection.BindingFlags.NonPublic);
            InWindow(node, root, async window => {
                var input = Field<TextBox>(window, "input");
                var report = Field<RichTextBox>(window, "report");
                var open = Field<Button>(window, "openReview");
                var back = Field<Button>(window, "returnReview");
                var run = Field<Button>(window, "run");
                var approve = Field<Button>(window, "executeTrusted");
                var accept = Field<Button>(window, "acceptCheckout");
                const string needed = "Cần làm rõ yêu cầu";
                string question = "Đánh giá khả năng chạy dự án \"" + url.Substring(0, url.Length - 4) + "/\"";
                var turns = Field<List<KeyValuePair<string, string>>>(window, "homeTurns");
                Func<string, int> lines = file => File.Exists(file) ? File.ReadAllLines(file).Length : 0;
                var json = new JavaScriptSerializer();
                foreach (var category in new[] { "required", "otherPositive" })
                {
                    foreach (string sample in (IList)forms[category])
                    {
                        await Ask(window, sample, "Mới có URL", needed);
                        Require(input.Text == "" && open.Enabled && open.Visible, "G21/G22 WinForms accepted " + sample);
                        open.PerformClick();
                        Require(Operation(window) == "trusted-clone" && input.Text == (string)forms["url"] && !File.Exists(starts)
                            && !File.Exists(reads) && !approve.Visible && !accept.Visible, "G21/G22 no dispatch and canonical URL");
                        Navigate(window, "ask");
                    }
                }
                Console.WriteLine("G21/G22 passed");
                foreach (string sample in (IList)forms["negative"])
                {
                    await Ask(window, sample, "");
                    var result = json.Deserialize<Dictionary<string, object>>(File.ReadAllText(replies));
                    Require(!result.ContainsKey("reviewHandoff") && !open.Visible && !open.Enabled, "G23 Core+GUI rejected " + sample);
                    File.WriteAllText(fake, "force-new-grammar");
                    await Ask(window, sample, "FIXTURE_FAKE_DISPLAY", needed);
                    Require(!open.Visible && !open.Enabled && Operation(window) == "ask", "G23 GUI refused forged proposal for " + sample);
                    File.Delete(fake);
                }
                Require(!File.Exists(starts) && !File.Exists(reads), "G23 has no trusted or repository reader I/O");
                Console.WriteLine("G23 passed");

                await Ask(window, question, "Mới có URL", needed);
                Require(input.Text == "" && open.Visible && open.Enabled, "G17 proposal survives FollowUp clear");
                open.PerformClick();
                Require(Operation(window) == "trusted-clone" && input.Text == url && !File.Exists(calls) && run.Enabled,
                    "G17 only URL filled and no clone or npm during handoff");
                Navigate(window, "ask");
                open.PerformClick();
                Require(Operation(window) == "ask" && !open.Visible, "G17 proposal used once");
                await Ask(window, question, "Mới có URL", needed);
                input.Text = "a new unsent question";
                Require(!open.Enabled && !open.Visible, "G17 edit invalidates a proposal");
                Console.WriteLine("G17 passed");

                Navigate(window, "trusted-clone");
                await OpenProject(window, fixture);
                await ProjectStep(window, "install", true, "Hoàn thành", "Lệnh install kết thúc với mã thoát 0");
                Require(approve.Enabled && input.Text == url && Field<List<string>>(window, "trustedCompleted").Contains("install")
                    && Field<IDictionary<string, object>>(window, "trustedContinuation") != null, "G18 setup has a grant, step and continuation");
                var receipt = File.ReadAllBytes(receiptPath);
                File.WriteAllText(calls, "");
                Navigate(window, "ask");
                await Ask(window, question, "Mới có URL", needed);
                open.PerformClick();
                Require(Operation(window) == "trusted-clone" && input.Text == url && !approve.Enabled && !accept.Visible && !back.Visible
                    && Field<IDictionary<string, object>>(window, "checkout") == null
                    && Field<List<string>>(window, "trustedCompleted").Count == 0
                    && Field<IDictionary<string, object>>(window, "trustedContinuation") == null
                    && report.TextLength == 0 && File.ReadAllText(calls) == "", "G18 same URL clears checkout, execution state and report");
                Console.WriteLine("G18 passed");

                var opened = await (Task<CoreReply>)start.Invoke(window, new object[] { false, id, null, null });
                Require(opened.Status == "completed" && report.Text.Contains(commit) && report.Text.Contains("instruction-like-text")
                    && report.Text.Contains("Runtime cục bộ") && accept.Visible && !approve.Enabled && back.Enabled,
                    "G19 accepted historical receipt still opens read-only with a full report");
                Require(File.ReadAllText(calls) == "" && Convert.ToBase64String(File.ReadAllBytes(receiptPath)) == Convert.ToBase64String(receipt),
                    "G19 open spawned no npm and preserved the receipt");
                var history = turns.ToArray();
                int asksBeforeReturn = lines(requests), readsBeforeReturn = lines(reads);
                int trustedBeforeReturn = lines(starts);
                // A prior blocked Ask context cannot authorize or intercept the explicitly submitted local review.
                typeof(AgentWindow).GetField("sessionContext", System.Reflection.BindingFlags.Instance
                    | System.Reflection.BindingFlags.NonPublic).SetValue(window, new Dictionary<string, object> {
                        { "phase", "task-limit" }, { "source", "host" },
                        { "expiresAt", DateTimeOffset.UtcNow.AddMinutes(1).ToUnixTimeMilliseconds() }
                    });
                back.PerformClick();
                var localQuestion = "Phân tích dự án \"" + (string)fixture["directory"] + "\"";
                Require(Operation(window) == "ask" && input.Text == localQuestion && !back.Visible
                    && Field<CancellationTokenSource>(window, "active") == null && lines(requests) == asksBeforeReturn
                    && lines(reads) == readsBeforeReturn && lines(starts) == trustedBeforeReturn
                    && turns.Count == history.Length && turns.TrueForAll(turn => Array.IndexOf(history, turn) >= 0)
                    && !report.Text.Contains(commit), "G24 exact prefill, unchanged transcript, no dispatch");
                back.PerformClick();
                Require(lines(requests) == asksBeforeReturn && Operation(window) == "ask", "G24 return used once");
                Console.WriteLine("G24 passed");
                string readme = Path.Combine((string)fixture["directory"], "README.md");
                byte[] originalReadme = File.ReadAllBytes(readme);
                try
                {
                    File.WriteAllText(readme, "# Fixture updated after review\n\n> Fresh Repo Evidence after static review.\n");
                    run.PerformClick();
                    await Wait(() => run.Enabled, "explicitly submit prefilled checkout");
                    var frames = File.ReadAllLines(requests);
                    var submitted = json.Deserialize<Dictionary<string, object>>(frames[frames.Length - 1]);
                    Require(frames.Length == asksBeforeReturn + 1 && submitted.Count == 3
                        && Equals(submitted["operation"], "ask") && Equals(submitted["question"], localQuestion),
                        "G25 only the explicit question reached Ask with no session, grant or continuation");
                    Require(lines(reads) == readsBeforeReturn + 1, "G25 exactly one repository reader call");
                    var readerFrames = File.ReadAllLines(reads);
                    var readArgs = json.Deserialize<string[]>(readerFrames[readerFrames.Length - 1]);
                    Require(readerFrames.Length == readsBeforeReturn + 1 && readArgs[0] == "github" && readArgs[1] == "review"
                        && readArgs[2] == (string)fixture["directory"] && report.Text.Contains("Fresh Repo Evidence")
                        && report.Text.Contains(commit) && File.ReadAllText(calls) == ""
                        && Convert.ToBase64String(File.ReadAllBytes(receiptPath)) == Convert.ToBase64String(receipt),
                        "G25 one fresh review of the exact checkout, no npm and same receipt");
                }
                finally { File.WriteAllBytes(readme, originalReadme); }
                Console.WriteLine("G25 passed");
                await Ask(window, "Đồng ý", "các phép kiểm tra chỉ đọc", "Yêu cầu bị từ chối");
                Require(!open.Visible && File.ReadAllText(calls) == "", "G19 confirmation in chat does not carry a grant");
                await Ask(window, question, "Mới có URL", needed);
                open.PerformClick();
                run.PerformClick();
                await Wait(() => run.Enabled, "explicit fixture clone", 35000);
                Require(report.Text.Contains(commit) && report.Text.Contains("instruction-like-text")
                    && back.Enabled && accept.Visible && !approve.Enabled && File.ReadAllText(calls) == "clone\n",
                    "G19 clone only ran fixture Git and reported before acceptance");
                back.PerformClick();
                await Ask(window, question, "Mới có URL", needed);
                await Ask(window, "\"" + (string)fixture["directory"] + "\"", "Nguồn · checkout cục bộ · commit " + commit, "Hoàn thành");
                Require(!open.Visible && File.ReadAllText(calls) == "clone\n", "G19 local path still uses the read-only follow-up");
                Console.WriteLine("G19 passed");

                foreach (var kind in new[] { "display", "wrong-kind", "extra-key", "url-mismatch", "noncanonical", "indirect" })
                {
                    File.WriteAllText(fake, kind);
                    await Ask(window, kind == "indirect" ? "Không đọc repo " + url : url, "FIXTURE_FAKE_DISPLAY", needed);
                    open.PerformClick();
                    Require(Operation(window) == "ask" && !open.Visible && !open.Enabled, "G20 rejected " + kind);
                }
                File.Delete(fake);
                Console.WriteLine("G20 passed");

                Navigate(window, "trusted-clone");
                var fixtureB = (IDictionary<string, object>)cases["failure"];
                await OpenProject(window, fixtureB);
                var receiptB = Path.Combine((string)fixtureB["directory"] + ".json");
                var savedB = File.ReadAllText(receiptB);
                Navigate(window, "ask");
                await Ask(window, question, "Mới có URL", needed);
                open.PerformClick();
                int startsBeforePicker = lines(starts);
                await BrowseProject(window, null);
                Require(input.Text == url && lines(starts) == startsBeforePicker && !back.Visible
                    && Field<IDictionary<string, object>>(window, "checkout") == null, "G26 canceled dialog preserves handoff and does not dispatch");
                await BrowseProject(window, (string)fixtureB["directory"]);
                var chosen = Field<IDictionary<string, object>>(window, "checkout");
                Require(chosen != null && Equals(chosen["id"], fixtureB["id"]) && Equals(chosen["commit"], fixtureB["commit"])
                    && Equals(chosen["directory"], fixtureB["directory"]) && Equals(chosen["checkoutAccepted"], false)
                    && input.Text == (string)fixtureB["url"] && back.Enabled && accept.Visible && !approve.Enabled
                    && lines(starts) == startsBeforePicker + 1 && File.ReadAllText(receiptB) == savedB && File.ReadAllText(calls) == "clone\n",
                    "G26 explicitly selected B with real dialog and verified identity, history and review-only gate");
                Console.WriteLine("G26 passed");

                // Retain the original receipt for the proposal while replacing the active checkout in this control.
                var checkoutField = typeof(AgentWindow).GetField("checkout", System.Reflection.BindingFlags.Instance
                    | System.Reflection.BindingFlags.NonPublic);
                checkoutField.SetValue(window, opened.Result);
                back.PerformClick();
                Require(Operation(window) == "trusted-clone" && !back.Visible, "G27 stale checkout prevents return");
                await (Task<CoreReply>)select.Invoke(window, new[] { fixtureB["directory"] });
                Require(back.Visible, "G27 setup reopened B");
                input.Text = url;
                Require(!back.Visible && !approve.Enabled, "G27 edit invalidated return");
                await (Task<CoreReply>)select.Invoke(window, new[] { fixtureB["directory"] });
                Navigate(window, "ask");
                Navigate(window, "trusted-clone");
                Require(!back.Visible, "G27 tab change invalidated return");
                var wrong = await (Task<CoreReply>)select.Invoke(window, new object[] {
                    Path.Combine(root, "projects", "00000000-0000-0000-0000-000000000000") });
                Require(wrong.Status != "completed" && !back.Visible, "G27 failed checkout cannot return");
                File.WriteAllText(fault, "wrong-id");
                wrong = await (Task<CoreReply>)select.Invoke(window, new[] { fixtureB["directory"] });
                Require(wrong.Code == "checkout-mismatch" && !back.Visible && !approve.Enabled, "G27 wrong identity cannot return");
                File.WriteAllText(fault, "late");
                var late = (Task<CoreReply>)select.Invoke(window, new[] { fixtureB["directory"] });
                var route = typeof(AgentWindow).GetMethod("NavigateTo", PageFlags);
                if (route == null)
                {
                    Navigate(window, "ask");
                    Navigate(window, "trusted-clone");
                }
                else
                {
                    var menu = Field<ListBox>(window, "nav");
                    Require(!menu.Enabled && !(bool)route.Invoke(window, new object[] { "ask", false }), "G27 active review blocks handoff navigation");
                    foreach (var page in menu.Items)
                        if (Equals(page.GetType().GetField("Operation").GetValue(page), "ask")) { menu.SelectedItem = page; break; }
                    Require(Operation(window) == "trusted-clone", "G27 active review blocks the sidebar");
                    Field<Button>(window, "cancel").PerformClick();
                }
                Require((await late).Status == "cancelled" && !back.Visible && !approve.Enabled, "G27 delayed reply cannot restore a stale checkout");
                if (route != null)
                {
                    Navigate(window, "ask");
                    Navigate(window, "trusted-clone");
                    Require(!back.Visible && !approve.Enabled, "G27 cancellation followed by navigation leaves review inactive");
                }
                var cancelled = (Task<CoreReply>)select.Invoke(window, new[] { fixtureB["directory"] });
                Field<Button>(window, "cancel").PerformClick();
                Require((await cancelled).Status == "cancelled" && !back.Visible && !approve.Enabled, "G27 cancelled review cannot return");
                File.Delete(fault);
                var reviewQuestionMethod = typeof(AgentWindow).GetMethod("ReviewQuestion", System.Reflection.BindingFlags.Static
                    | System.Reflection.BindingFlags.NonPublic);
                var oversize = new Dictionary<string, object>(chosen);
                oversize["directory"] = "D:\\" + new string('é', 247);
                Require(reviewQuestionMethod.Invoke(null, new object[] { oversize }) == null, "G27 prefill enforces the UTF-8 bound");
                Console.WriteLine("G27 passed");
                Navigate(window, "ask");
                await Ask(window, question, "Mới có URL", needed);
                open.PerformClick();
                var trustedStarts = File.ReadAllText(starts);
                File.AppendAllText(Path.Combine(root, @"core\github-url.mjs"), "\n// fixture tamper");
                var blocked = await (Task<CoreReply>)start.Invoke(window, new object[] { false, id, null, null });
                Require(blocked.Code == "agent-integrity-mismatch" && !back.Visible && File.ReadAllText(starts) == trustedStarts,
                    "GitHub URL helper mutation blocked before trusted operation");
                Console.WriteLine("TrustedIntegrity helper mutation passed");
            });
        }

        public static string Window(string node, string root)
        {
            Application.EnableVisualStyles();
            InWindow(node, root, async window => {
                Navigate(window, "memory-list");
                var items = Field<ComboBox>(window, "memoryItems");
                var run = Field<Button>(window, "run");
                await Draft(window, "Bản nháp bỏ", "Nội dung thử hủy", false);
                await Find(window, "", 0);
                await Draft(window, "Vườn sao Beryl", "Đo theo lịch thứ hai", true);
                await Wait(() => run.Enabled && items.Items.Count == 1, "first save");
                await Draft(window, "La bàn Garnet", "QuartzOldOnly", true);
                await Wait(() => run.Enabled && items.Items.Count == 2, "second save");
                await Find(window, "Beryl", 1);
                await Find(window, "QuartzOldOnly", 1);
                var previous = items.SelectedItem;
                await Draft(window, "La bàn Garnet", "QuartzNewOnly", true, true, "QuartzOldOnly");
                await Wait(() => run.Enabled && items.Items.Count == 2, "edit refresh clears the old query");
                Require(Field<TextBox>(window, "input").Text.Length == 0
                    && items.SelectedItem.ToString() == "La bàn Garnet", "edited note remains selected");
                var id = previous.GetType().GetField("Id");
                var revision = previous.GetType().GetField("Revision");
                Require(Equals(id.GetValue(previous), id.GetValue(items.SelectedItem))
                    && !Equals(revision.GetValue(previous), revision.GetValue(items.SelectedItem)), "same note with a fresh revision");
                await Find(window, "QuartzNewOnly", 1);
                await Draft(window, "La bàn Garnet", "QuartzNewOnly", false, true, "QuartzNewOnly");
                await Find(window, "QuartzOldOnly", 0);
                await Find(window, "", 2);
                var slow = Path.Combine(root, "slow-fixture");
                File.WriteAllText(slow, "");
                try
                {
                    run.PerformClick();
                    Field<Button>(window, "cancel").PerformClick();
                    await Wait(() => run.Enabled, "cancelled search");
                    Require(Field<Label>(window, "state").Text == "Đã hủy", "cancelled search");
                }
                finally { File.Delete(slow); }
                await Find(window, "", 2);
                var fault = Path.Combine(root, "release-fault");
                File.WriteAllText(fault, "");
                try
                {
                    await Draft(window, "Mẫu Sapphire", "Bút xanh", true);
                    await Wait(() => run.Enabled && items.Items.Count == 3
                        && Field<RichTextBox>(window, "report").Text.Contains("chưa được nhả"), "committed partial refresh");
                    Require(Application.OpenForms.Count == 1, "no stale editor after partial");
                }
                finally { File.Delete(fault); }
                await Find(window, "Sapphire", 1);
                await Draft(window, "Mẫu Sapphire", "Bút đỏ", true, true);
                await Wait(() => run.Enabled && items.Items.Count == 3, "edit with refreshed revision");
                await Find(window, "Sapphire", 1);
                var snapshot = File.ReadAllText(Path.Combine(root, @"memory\knowledge\records.json"));
                Require(snapshot.Contains("Bút đỏ") && !snapshot.Contains("Bút xanh"), "one updated committed record");
                Navigate(window, "ask");
                Require(!Field<CheckBox>(window, "localModel").Checked, "Ollama disabled");
                var folder = Path.Combine(root, "measure fixture");
                Directory.CreateDirectory(folder);
                File.WriteAllBytes(Path.Combine(folder, "sample.bin"), new byte[101]);
                await Ask(window, "Tìm tệp lớn hơn 90 byte trong thư mục \"" + folder + "\"", "sample.bin");
                await Ask(window, "Đổi ngưỡng thành 200 byte", "chưa thấy tệp nào vượt ngưỡng");
                await Ask(window, "Vẫn thư mục đó", "lớn hơn 200 byte");
                Require(Field<IDictionary<string, object>>(window, "sessionContext") != null, "typed session round trip");
                await Ask(window, "ENOENT là gì?", "Chưa xác nhận nguyên nhân trên máy");
                await Ask(window, "Đo lại đi", "Chưa có phép đo tương thích");
                Require(File.ReadAllText(Path.Combine(root, @"memory\knowledge\records.json")) == snapshot, "session does not save notes");
                await Ask(window, "Đo RAM", "còn khả dụng");
                File.WriteAllText(slow, "");
                try
                {
                    Field<TextBox>(window, "input").Text = "Kiểm tra CPU và RAM";
                    run.PerformClick();
                    Field<Button>(window, "cancel").PerformClick();
                    await Wait(() => run.Enabled, "cancelled main question");
                    Require(Field<Label>(window, "state").Text == "Đã hủy", "main question cancelled");
                }
                finally { File.Delete(slow); }
                await Ask(window, "Đo lại", "Chưa có phép đo tương thích");
                Field<TextBox>(window, "input").Text = "Close progress fixture";
                File.WriteAllText(Path.Combine(root, "close-progress"), "");
                run.PerformClick();
                await Wait(() => File.Exists(Path.Combine(root, "fixture-child")), "progress worker started");
                window.Close();
            });
            File.Delete(Path.Combine(root, "close-progress"));
            var pid = Int32.Parse(File.ReadAllText(Path.Combine(root, "fixture-child")));
            bool exited = false;
            try { using (var child = Process.GetProcessById(pid)) exited = child.HasExited || child.WaitForExit(3000); }
            catch (ArgumentException) { exited = true; }
            Require(exited, "Job Object closed the child");
            InWindow(node, root, async window => {
                Navigate(window, "memory-list");
                await Find(window, "Garnet", 1);
                var items = Field<ComboBox>(window, "memoryItems");
                Require(items.Items[0].ToString() == "La bàn Garnet", "reopened note");
                await Find(window, "", 3);
            });
            return "WinForms actual: memory edit and reopen, offline session scope and threshold, technical explanation, cancellation and child cleanup passed.";
        }
    }
}
'@

try {
    if ($ReviewSourceZip) {
        if (!$ReviewHandoffOnly) { throw '-ReviewSourceZip requires -ReviewHandoffOnly.' }
        $sourceRoot = Join-Path $root 'zip-source'
        Expand-Archive -LiteralPath $ReviewSourceZip -DestinationPath $sourceRoot
    }
    $source = [IO.File]::ReadAllText((Join-Path $sourceRoot 'desktop\AgentWindow.cs'))
    $optimizerFiles = @('desktop\SmartDiagnosticsPage.cs','desktop\OptimizerWindows.cs','desktop\OptimizerPage.cs','desktop\CleanerWindows.cs','desktop\CleanerPage.cs' | Where-Object {
        Test-Path -LiteralPath (Join-Path $sourceRoot $_)
    })
    $optimizerSource = @($optimizerFiles | ForEach-Object {
        [IO.File]::ReadAllText((Join-Path $sourceRoot $_))
    }) -join [Environment]::NewLine
    if ($ReviewControl -and !$ReviewHandoffOnly) { throw '-ReviewControl requires -ReviewHandoffOnly.' }
    $reviewMutants = @{
        'gui-rejects' = @('if (hasTail)', 'if (hasTail) return null; if (hasTail)')
        'auto-submit' = @('prefilledReviewQuestion = question;', 'prefilledReviewQuestion = question; run.PerformClick();')
        'stale-checkout' = @('!ReferenceEquals(checkout, reviewed) || ', '')
        'carry-grant' = @('if (operation == "ask" && value == prefilledReviewQuestion) sessionContext = null;',
            'if (operation == "ask" && value == prefilledReviewQuestion) sessionContext = new Dictionary<string, object> { { "grant", true }, { "continuation", "fixture" } };')
    }
    if ($ReviewControl -and $reviewMutants.ContainsKey($ReviewControl)) {
        $pair = $reviewMutants[$ReviewControl]
        if (!$source.Contains($pair[0])) { throw 'Review control target was not found.' }
        $source = $source.Replace($pair[0], $pair[1])
    }
    if ($AutomationControl) {
        $replacements = @{
            'auto-enable' = @('this.clock = clock;', 'this.clock = clock; Enable(5);', 'U01 off at startup')
            'ignore-busy-modal' = @('if (busy)', 'if (busy && clock() < 0)', 'U06 busy or modal skips without dispatch')
            'allow-overlap' = @('if (Running || scheduled', 'if (scheduled', 'U05 no overlap')
            'accept-stale-generation' = @('return ticket == generation;', 'return true;', 'U09 stop holds slot and discards late result')
        }
        $change = $replacements[$AutomationControl]
        if (!$source.Contains($change[0])) { throw 'Missing automation mutation anchor.' }
        Add-Type -TypeDefinition ($source.Replace($change[0],$change[1]) + [Environment]::NewLine + $optimizerSource + [Environment]::NewLine + $adapter) -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions -WarningAction SilentlyContinue
        try { [PersonalAgent.ReliabilityFixture]::RoutineClock() }
        catch {
            if (!$_.Exception.ToString().Contains($change[2])) { throw }
            Write-Output "$AutomationControl detected at $($change[2])"
            return
        }
        throw 'Automation mutation passed unexpectedly.'
    }
    if ($StaleTaskDraftControl) {
        $PersonalTasksOnly = $true
        $anchor = 'generation == draftGeneration && Current.Operation == "ask"'
        if (!$source.Contains($anchor)) { throw 'Missing stale draft control anchor.' }
        $source = $source.Replace($anchor, 'Current.Operation == "ask"')
    }
    Add-Type -TypeDefinition ($source + [Environment]::NewLine + $optimizerSource + [Environment]::NewLine + $adapter) -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions -WarningAction SilentlyContinue
    if (!$LookupOnly -and !$SemanticOnly -and !$EvidenceOnly -and !$projectFixture -and !$TaskOnly -and !$MemoryContextOnly -and !$PersonalTasksOnly -and !$AutomationOnly -and !$CompositeCancellationOnly) {
    $bridge = Join-Path $transport 'core\desktop-bridge.mjs'
    $readRequest = "for await (const _ of process.stdin) { }"
    $valid = "console.log(JSON.stringify({version:1,status:'completed',display:'Display fixture'}));"
    function Assert-Transport($scenario, $body, $operation, $cancelAfter, $status, $code, $extra) {
        [IO.File]::WriteAllText($bridge, $readRequest + [char]10 + $body, $utf8)
        $result = [PersonalAgent.ReliabilityFixture]::Transport($node, $transport, $operation, $cancelAfter) | ConvertFrom-Json
        if ($result.status -ne $status -or $result.code -ne $code -or ($extra -and !(& $extra $result))) {
            throw ($scenario + ' failed: ' + ($result | ConvertTo-Json -Compress))
        }
        Write-Output ($scenario + ' passed (' + $result.elapsedMs + ' ms)')
    }
    Assert-Transport warning "console.error('(node:1) [DEP0001] DeprecationWarning: synthetic detail'); $valid" status 0 completed $null {
        param($r) $r.display -eq 'Display fixture' -and $r.warning -eq 'DEP0001' -and $r.stderr -gt 0
    }
    Assert-Transport rejected-envelope "console.error('warning'); console.log(JSON.stringify({version:1,status:'rejected'}));" status 0 rejected $null
    Assert-Transport process-error "$valid process.exitCode=7;" status 0 failed core-exit { param($r) $r.exit -eq 7 -and !$r.display }
    Assert-Transport invalid-envelope "console.log(JSON.stringify({version:1,status:'completed',display:17}));" status 0 failed invalid-core-response
    Assert-Transport invalid-utf8 "process.stdout.write(Buffer.from([0xc0,0xff]));" status 0 failed invalid-core-response
    Assert-Transport truncated "process.stdout.write('{');" status 0 failed invalid-core-response
    Assert-Transport streamed-truncated "process.stdout.write(JSON.stringify({version:1,status:'completed'}));" ask 0 failed invalid-core-response
    Assert-Transport streamed-trailing "$valid console.log('extra frame');" ask 0 failed invalid-core-response
    Assert-Transport streamed-fault-before-exit "console.log('{'); setTimeout(()=>{console.error('synthetic diagnostic');process.exitCode=7;},100);" ask 0 failed core-exit {
        param($r) $r.exit -eq 7 -and $r.stderr -gt 0 -and $r.protocol -and !$r.display
    }
    Assert-Transport streamed-warning "console.error('warning'); console.log(JSON.stringify({version:1,status:'progress',result:{phase:'test'}})); $valid" ask 0 completed $null
    Assert-Transport stdout-limit "process.stdout.write('a'.repeat(62000));" status 0 failed output-limit
    Assert-Transport stderr-limit "process.stderr.write('a'.repeat(4097)); $valid" status 0 failed output-limit
    Assert-Transport cancel "setInterval(()=>{},1000);" status 250 cancelled $null
    Assert-Transport timeout "setInterval(()=>{},1000);" status 0 failed core-timeout
    [PersonalAgent.ReliabilityFixture]::PartialContract()
    Write-Output 'Committed partial receipt validation passed.'

    $approvalFixture = @'
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
let input = 0;
for await (const line of createInterface({ input: process.stdin })) {
  if (++input === 1) {
    console.log(JSON.stringify({version:1,status:'approval',result:{nonce:'fixture',action:'test'}}));
    if (JSON.parse(line).fixtureMode === 'expired') {
      process.stdin.destroy();
      console.log(JSON.stringify({version:1,status:'rejected',code:'approval-expired',result:{execution:'not-spawned'}}));
      writeFileSync(new URL('../approval-expired', import.meta.url), '');
      break;
    }
    continue;
  }
  const decision = JSON.parse(line);
  if (decision.allow === true && decision.nonce === 'fixture') writeFileSync(new URL('../decision-received', import.meta.url), '');
  console.log(JSON.stringify({version:1,status:'completed',result:{execution:'spawned',approvalNonce:'fixture',action:'test',exit:0}}));
  process.stdin.destroy();
  break;
}
'@
    [IO.File]::WriteAllText((Join-Path $transport 'core\trusted-local.mjs'), $approvalFixture, $utf8)
    foreach ($mode in 'on-time','cancel','timeout','expired') {
        [PersonalAgent.ReliabilityFixture]::Approval($node, $transport, $mode)
        Write-Output ("approval-" + $mode + ' passed')
    }
    }

    if (!$TransportOnly) {
        if ([Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') { throw 'Run the window fixture in an STA session.' }
        [IO.Directory]::CreateDirectory($windowRoot) | Out-Null
        $files = if ($ReviewSourceZip) {
            @('package.json') + @(Get-ChildItem -LiteralPath ('core','tools','models' | ForEach-Object { Join-Path $sourceRoot $_ }) -File -Recurse -Filter '*.mjs' |
                ForEach-Object { $_.FullName.Substring($sourceRoot.Length + 1).Replace('\','/') })
        }
        else { @(git ls-files --cached --others --exclude-standard -- core tools models package.json |
            Where-Object { $_ -match '^(?:(?:core|tools|models)/(?:[a-z0-9-]+/)*[a-z0-9-]+\.mjs|package\.json)$' }) }
        if ((!$ReviewSourceZip -and $LASTEXITCODE -ne 0) -or $files.Count -eq 0) { throw 'Could not select trusted application files.' }
        foreach ($item in $files) {
            $destination = Join-Path $windowRoot $item
            [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($destination)) | Out-Null
            Copy-Item -LiteralPath (Join-Path $sourceRoot $item) -Destination $destination
        }
        if ($ReviewControl -eq 'ignore-suffix') {
            $resolver = Join-Path $windowRoot 'core\desktop-conversation.mjs'
            $originalResolver = [IO.File]::ReadAllText($resolver)
            $newAnchor = 'if (!explicit && !legacy) return;'
            if ($originalResolver.Contains($newAnchor)) {
                $originalResolver = $originalResolver.Replace($newAnchor,
                    "if (!explicit && !legacy && !(repoSubject.test(prefix) && suffix === 'va chay npm test')) return;")
            } elseif ($originalResolver.Contains('if (tail) {')) {
                $originalResolver = $originalResolver.Replace('if (tail) {',"if (tail && suffix !== 'va chay npm test') {")
            } else { throw 'Review suffix control target was not found.' }
            [IO.File]::WriteAllText($resolver, $originalResolver, $utf8)
        }
        $applicationBridge = Join-Path $windowRoot 'core\desktop-bridge.mjs'
        $original = [IO.File]::ReadAllText($applicationBridge)
        [IO.File]::WriteAllText((Join-Path $windowRoot 'core\desktop-bridge-original.mjs'), $original, $utf8)
        $offline = if ($LookupOnly -or $SemanticOnly -or $EvidenceOnly -or $projectFixture -or $TaskOnly -or $MemoryContextOnly -or $PersonalTasksOnly -or $AutomationOnly -or $CompositeCancellationOnly) { "import http from 'node:http'; http.get = http.request = () => process.exit(93); syncBuiltinESMExports();" }
        $reviewProbe = if ($ReviewHandoffOnly) { @'
const fakeReply = new URL('../review-proposal-fixture', import.meta.url);
if (existsSync(fakeReply)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks));
  const mode = readFileSync(fakeReply, 'utf8');
  const url = mode === 'force-new-grammar' ? 'https://github.com/acme/tool.git' : 'https://github.com/fixture/pa-fixture-success.git';
  const result = { version:1, status:'clarify', followUp:{wait:'repository'},
    display:'FIXTURE_FAKE_DISPLAY · Mở Dự án tin cậy ' + url };
  if (request.operation !== 'ask') process.exit(94);
  if (mode !== 'display') result.reviewHandoff = { kind:'github-review', url };
  if (mode === 'wrong-kind') result.reviewHandoff.kind = 'trusted-run';
  if (mode === 'extra-key') result.reviewHandoff.approval = true;
  if (mode === 'url-mismatch') result.reviewHandoff.url = 'https://github.com/fixture/other.git';
  if (mode === 'noncanonical') result.reviewHandoff.url = url.slice(0, -4);
  console.log(JSON.stringify(result));
  process.exit(0);
}
const frame = [];
process.stdin.on('data', chunk => frame.push(chunk));
process.stdin.once('end', () => appendFileSync(new URL('../review-ask.jsonl', import.meta.url),
  Buffer.concat(frame).toString('utf8').trim() + '\n'));
const log = console.log;
console.log = json => {
  writeFileSync(new URL('../review-reply.jsonl', import.meta.url), json);
  log(json);
};
'@ }
        $reviewReader = if ($ReviewHandoffOnly) { @'
import reviewChild from 'node:child_process';
import { promisify } from 'node:util';
const reviewExec = reviewChild.execFile;
const reviewInvoke = promisify(reviewExec);
function observedExec(...args) { return reviewExec(...args); }
observedExec[promisify.custom] = (binary, args, options) => {
  if (args[1] === 'github' && args[2] === 'review')
    appendFileSync(new URL('../review-reader.jsonl', import.meta.url), JSON.stringify(args.slice(1)) + '\n');
  return reviewInvoke(binary, args, options);
};
reviewChild.execFile = observedExec;
syncBuiltinESMExports();
'@ }
        $compositeProbe = if ($CompositeCancellationOnly) {
            $probeFile = Join-Path $windowRoot 'core\desktop-v401-cancellation-fixture.mjs'
            Copy-Item -LiteralPath (Join-Path $repository 'benchmarks\desktop-v401-cancellation-fixture.mjs') -Destination $probeFile
            & $node $probeFile --seed
            if ($LASTEXITCODE -ne 0) { throw 'Could not seed R2 cancellation stores.' }
            'if (await (await import("./desktop-v401-cancellation-fixture.mjs")).intercept(bridge)) process.exit(0);'
        }
        $automationProbe = if ($AutomationOnly) { @'
const fixture = name => new URL('../' + name, import.meta.url);
if (existsSync(fixture('slow-automation'))) {
  const input = [];
  for await (const chunk of process.stdin) input.push(chunk);
  const request = JSON.parse(Buffer.concat(input));
  if (request.operation !== 'routine-run') process.exit(97);
  appendFileSync(fixture('automation-frames'),request.operation + ' ' + request.preset + '\n');
  const worker = spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore',windowsHide:true});
  writeFileSync(fixture('automation-child'),String(worker.pid));
  setInterval(() => {},1000);
  await new Promise(() => {});
}
const frames = [];
process.stdin.on('data', chunk => frames.push(chunk));
process.stdin.once('end', () => {
  const request = JSON.parse(Buffer.concat(frames));
  appendFileSync(fixture('automation-frames'),request.operation + ' ' + (request.preset ?? '') + '\n');
  if (request.operation === 'ask' && existsSync(fixture('automation-child'))) {
    try {
      process.kill(Number(readFileSync(fixture('automation-child'),'utf8')),0);
      writeFileSync(fixture('automation-overlap'),'overlap');
    } catch {}
  }
});
'@ }
        $taskFrameProbe = if ($PersonalTasksOnly) { @'
const frame = [];
process.stdin.on('data', chunk => frame.push(chunk));
process.stdin.once('end', () => {
  const input = Buffer.concat(frame);
  if (JSON.parse(input).operation === 'task-save') writeFileSync(new URL('../task-frame-bytes', import.meta.url), String(input.length));
});
'@ }
        $wrapper = @"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
$offline
if (existsSync(new URL('../slow-fixture', import.meta.url))) await new Promise(resolve => setTimeout(resolve, 60000));
if (existsSync(new URL('../close-progress', import.meta.url))) {
  for await (const chunk of process.stdin) {}
  const worker = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'ignore',windowsHide:true});
  writeFileSync(new URL('../fixture-child', import.meta.url), String(worker.pid));
  setInterval(() => console.log(JSON.stringify({version:1,status:'progress',result:{phase:'step:Close fixture'}})), 25);
  await new Promise(() => {});
}
if (existsSync(new URL('../release-fault', import.meta.url))) {
  const rename = fs.rename;
  fs.rename = async (from, to) => {
    if (path.basename(from) === '.write-lock' && path.basename(to).startsWith('.write-owner-')) {
      throw Object.assign(new Error('release fixture'), {code:'EPERM'});
    }
    return rename(from, to);
  };
  syncBuiltinESMExports();
}
console.error('(node:1) [DEP0001] DeprecationWarning: FIXTURE-STDERR-DETAIL');
$reviewReader
const bridge = await import('./desktop-bridge-original.mjs');
$reviewProbe
$compositeProbe
$taskFrameProbe
$automationProbe
if (existsSync(new URL('../memory-readback-fault', import.meta.url))) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (request.operation === 'memory-list') {
    console.log(JSON.stringify({version:1,status:'rejected',display:'Fixture read-back unavailable'}));
  } else if (request.operation === 'memory-save') {
    const { desktopMemory } = await import('./knowledge/desktop-memory.mjs');
    console.log(JSON.stringify(await desktopMemory(request)));
  } else process.exitCode = 94;
} else if (existsSync(new URL('../invalid-memory-receipt', import.meta.url))) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (request.operation !== 'memory-save') process.exit(94);
  console.log(JSON.stringify({version:1,status:'completed',result:{id:'invalid-fixture-receipt'}}));
} else if (existsSync(new URL('../task-deadline', import.meta.url))) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (request.operation !== 'ask') process.exit(94);
  const result = await bridge.conversation(request, { readers: { volume: async () => {
    await new Promise(resolve => setTimeout(resolve, 60000).unref());
    return {status:'ok',totalBytes:3000,freeBytes:2500};
  } } });
  console.log(JSON.stringify(result));
} else await bridge.main();
"@
        [IO.File]::WriteAllText($applicationBridge, $wrapper, $utf8)
        if ($CompositeCancellationOnly) {
            [PersonalAgent.ReliabilityFixture]::CompositeCancellation($node,$windowRoot)
            return
        }
        if ($AutomationOnly) {
            [PersonalAgent.ReliabilityFixture]::RoutineClock()
            [PersonalAgent.ReliabilityFixture]::Automation($node,$windowRoot)
            return
        }
        if ($PersonalTasksOnly) {
            if ($StaleTaskDraftControl) {
                try { [PersonalAgent.ReliabilityFixture]::PersonalTasks($node, $windowRoot) }
                catch {
                    if ($_.Exception.ToString() -notlike '*T17 delayed task draft rejected after tab change*') { throw }
                    Write-Output 'T17 restore-stale-draft detected'
                    return
                }
                throw 'The stale draft control passed unexpectedly.'
            }
            else { [PersonalAgent.ReliabilityFixture]::PersonalTasks($node, $windowRoot) }
            return
        }
        if ($TaskOnly) {
            [PersonalAgent.ReliabilityFixture]::Tasks($node, $windowRoot, $Deadline.IsPresent)
            return
        }
        if ($MemoryContextOnly) {
            [PersonalAgent.ReliabilityFixture]::PersonalMemory($node, $windowRoot)
            return
        }
        if ($projectFixture) {
            [IO.Directory]::CreateDirectory((Join-Path $windowRoot 'desktop')) | Out-Null
            foreach ($file in (@('desktop\AgentWindow.cs','desktop\trusted-release.sha256','Open-Personal-Agent.cmd') + $optimizerFiles)) {
                Copy-Item -LiteralPath (Join-Path $sourceRoot $file) -Destination (Join-Path $windowRoot $file)
            }
            & $node (Join-Path $sourceRoot 'benchmarks\practical-action-fixture.mjs') $windowRoot
            if ($LASTEXITCODE -ne 0) { throw 'Could not prepare trusted developer fixture.' }
            if ($ReviewHandoffOnly) {
                Copy-Item -LiteralPath (Join-Path $sourceRoot 'tests\fixtures\desktop-v402-r2.json') -Destination (Join-Path $windowRoot 'review-grammar.json')
                $trustedBridge = Join-Path $windowRoot 'core\trusted-local.mjs'
                $reviewTrace = @'
import fixtureChild from 'node:child_process';
import { appendFileSync as fixtureAppend, existsSync as fixtureExists, readFileSync as fixtureRead } from 'node:fs';
import { syncBuiltinESMExports as fixtureSync } from 'node:module';
import { pathToFileURL as fixtureUrl } from 'node:url';
const fixtureCalls = new URL('../review-project-calls', import.meta.url);
fixtureAppend(new URL('../review-core-starts', import.meta.url), 'start\n');
const fixtureFault = new URL('../review-trusted-fixture', import.meta.url);
const fixtureMode = fixtureExists(fixtureFault) ? fixtureRead(fixtureFault, 'utf8') : '';
if (fixtureMode === 'late') await new Promise(resolve => setTimeout(resolve, 350));
if (fixtureMode === 'wrong-id') {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk, ...args) => {
    const packet = JSON.parse(chunk);
    if (packet.status === 'completed') packet.result.id = '00000000-0000-0000-0000-000000000000';
    return write(JSON.stringify(packet) + '\n', ...args);
  };
}
const fixtureSpawn = fixtureChild.spawn;
fixtureChild.spawn = (exe, args, options) => {
  if (args.some(arg => /[\\/]npm-cli\.js$/u.test(arg))) fixtureAppend(fixtureCalls, 'npm\n');
  if (args.includes('clone')) {
    const source = JSON.parse(fixtureRead(new URL('../project-fixtures.json', import.meta.url))).cases.success;
    if (args.at(-2) !== source.url) throw Error('Unexpected fixture clone target');
    fixtureAppend(fixtureCalls, 'clone\n');
    args = [...args.slice(0, -2), fixtureUrl(source.directory).href, args.at(-1)];
    options = { ...options, env: { ...options.env, GIT_ALLOW_PROTOCOL:'file' } };
  }
  return fixtureSpawn(exe, args, options);
};
fixtureSync();
'@
                $instrumented = ($reviewTrace + "`n" + [IO.File]::ReadAllText($trustedBridge)).Replace("`r`n", "`n")
                [IO.File]::WriteAllText($trustedBridge, $instrumented, $utf8)
                $digest = (Get-FileHash -LiteralPath $trustedBridge -Algorithm SHA256).Hash.ToLowerInvariant()
                $hashes = Join-Path $windowRoot 'desktop\trusted-release.sha256'
                $entries = [IO.File]::ReadAllText($hashes)
                $entries = $entries -replace '(?m)^[a-f0-9]{64}(?=  core/trusted-local\.mjs\r?$)', $digest
                if ($ReviewControl -and $reviewMutants.ContainsKey($ReviewControl)) {
                    $mutatedPath = Join-Path $windowRoot 'desktop\AgentWindow.cs'
                    [IO.File]::WriteAllText($mutatedPath, $source.Replace("`r`n", "`n"), $utf8)
                    $digest = (Get-FileHash -LiteralPath $mutatedPath -Algorithm SHA256).Hash.ToLowerInvariant()
                    $entries = $entries -replace '(?m)^[a-f0-9]{64}(?=  desktop/AgentWindow\.cs\r?$)', $digest
                }
                [IO.File]::WriteAllText($hashes, $entries, $utf8)
                [PersonalAgent.ReliabilityFixture]::ReviewHandoff($node, $windowRoot)
                if ($ReviewControl) { throw "Review control passed unexpectedly: $ReviewControl" }
            }
            else { [PersonalAgent.ReliabilityFixture]::Projects($node, $windowRoot) }
            return
        }
        if ($EvidenceOnly) {
            [PersonalAgent.ReliabilityFixture]::Evidence($node, $windowRoot)
            return
        }
        if ($SemanticOnly) {
            [PersonalAgent.ReliabilityFixture]::Semantics($node, $windowRoot)
            return
        }
        if ($LookupOnly) {
            [PersonalAgent.ReliabilityFixture]::Lookups($node, $windowRoot)
            return
        }
        [PersonalAgent.ReliabilityFixture]::Window($node, $windowRoot)
        $launchFile = Join-Path $windowRoot 'Open-Personal-Agent.cmd'
        Copy-Item -LiteralPath (Join-Path $repository 'Open-Personal-Agent.cmd') -Destination $launchFile
        [IO.Directory]::CreateDirectory((Join-Path $windowRoot 'desktop')) | Out-Null
        $hook = 'this.root = root; Shown += async delegate { await ReliabilityFixture.LauncherTurn(this, root); };'
        foreach ($file in $optimizerFiles) {
            Copy-Item -LiteralPath (Join-Path $sourceRoot $file) -Destination (Join-Path $windowRoot $file)
        }
        [IO.File]::WriteAllText((Join-Path $windowRoot 'desktop\AgentWindow.cs'), $source.Replace('this.root = root;', $hook) + $adapter, $utf8)
        foreach ($expected in 'edited','reopened') {
            $launcher = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c call "' + $launchFile + '"') -WorkingDirectory $root -WindowStyle Hidden -PassThru
            if (!$launcher.WaitForExit(40000)) { throw 'Absolute launcher fixture timed out.' }
            if ($launcher.ExitCode -ne 0 -or [IO.File]::ReadAllText((Join-Path $windowRoot 'absolute-launcher-result')) -ne $expected) {
                throw 'Absolute launcher R01 failed.'
            }
        }
        Write-Output 'Absolute launcher from a different working directory: R01 edit, search and reopen passed.'
    }
} catch {
    Write-Output $_.Exception.ToString()
    throw
} finally {
    $resolved = (Resolve-Path -LiteralPath $root).Path
    if ($resolved -ne $root -or [IO.Path]::GetDirectoryName($resolved) -ne $fixtureParent.TrimEnd('\') -or
        [IO.Path]::GetFileName($resolved) -notmatch '^pa-v312-gui-[a-f0-9]{32}$') {
        throw 'Unexpected fixture cleanup path.'
    }
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
        try { Remove-Item -LiteralPath $resolved -Recurse -Force; break }
        catch {
            if ($attempt -eq 9 -or !(Test-Path -LiteralPath $resolved)) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
}
