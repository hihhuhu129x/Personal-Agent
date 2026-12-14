namespace PersonalAgent
{
    using System.Linq;
    using System.Reflection;

    public static class OptimizerProbe
    {
        private const BindingFlags Fields = BindingFlags.Instance | BindingFlags.NonPublic | BindingFlags.Public;
        private static T Get<T>(object item, string key) { return (T)item.GetType().GetField(key, Fields).GetValue(item); }
        private static void Require(bool check, string name) { if (!check) throw new InvalidOperationException(name); }
        private static void Wait(Func<bool> done, string name, int timeout = 18000)
        {
            var watch = Stopwatch.StartNew();
            while (!done())
            {
                Application.DoEvents();
                if (watch.ElapsedMilliseconds > timeout) throw new TimeoutException(name);
                Thread.Sleep(10);
            }
            Application.DoEvents();
        }

        private static void Idle(string stage)
        {
            using (var self = Process.GetCurrentProcess())
            {
                double before = self.TotalProcessorTime.TotalMilliseconds;
                var watch = Stopwatch.StartNew();
                Wait(() => watch.ElapsedMilliseconds >= 4000, stage, 6000);
                self.Refresh();
                Console.WriteLine("{0}: wallMs={1} cpuMs={2:F1} rssBytes={3} privateBytes={4}", stage,
                    watch.ElapsedMilliseconds, self.TotalProcessorTime.TotalMilliseconds - before,
                    self.WorkingSet64, self.PrivateMemorySize64);
            }
        }

#if !BASELINE
        private sealed class App : IDisposable
        {
            internal readonly string Marker;
            internal readonly Process Process;
            internal App(string exe, string directory, string mode)
            {
                Marker = Path.Combine(directory, Guid.NewGuid().ToString("N"));
                File.WriteAllText(Marker + ".start", mode);
                Wait(() => File.Exists(Marker + ".ready"), "Fixture window");
                Process = Process.GetProcessById(Int32.Parse(File.ReadAllText(Marker + ".ready")));
            }
            internal int Requests
            {
                get
                {
                    try { return File.Exists(Marker + ".requests") ? File.ReadAllLines(Marker + ".requests").Length : 0; }
                    catch (IOException) { return 0; }
                }
            }
            public void Dispose()
            {
                File.WriteAllText(Marker + ".stop", "");
                File.WriteAllText(Marker + "-new.stop", "");
                Process.WaitForExit(3000);
                Process.Dispose();
            }
        }

        private sealed class Page
        {
            internal readonly AgentWindow Window;
            internal readonly OptimizerPage Panel;
            internal readonly DataGridView Grid;
            internal readonly Button Scan, Close, Stop;
            internal readonly TextBox Search;
            internal object Pending { get { return Get<object>(Panel, "pending"); } }
            internal string Result { get { return Get<string>(Panel, "resultText"); } }
            internal bool Busy { get { return Get<bool>(Window, "optimizerBusy"); } }
            internal Page(AgentWindow window)
            {
                Window = window;
                var nav = Get<ListBox>(window, "nav");
                var watch = Stopwatch.StartNew();
                nav.SelectedIndex = nav.Items.Cast<object>().ToList().FindIndex(item => item.ToString() == "Tối ưu máy tính");
                Application.DoEvents();
                Panel = Get<OptimizerPage>(window, "optimizer");
                Require(Panel.Visible && nav.SelectedItem.ToString() == "Tối ưu máy tính", "Optimizer navigation and Vietnamese rendering");
                Console.WriteLine("optimizer-page: openMs={0}", watch.ElapsedMilliseconds);
                Grid = Get<DataGridView>(Panel, "grid");
                Search = Get<TextBox>(Panel, "search");
                Scan = Get<Button>(Panel, "scan");
                Close = Get<Button>(Panel, "close");
                Stop = Get<Button>(Panel, "stop");
            }
            internal DataGridViewRow Row(int pid)
            {
                return Grid.Rows.Cast<DataGridViewRow>().First(row => Convert.ToUInt32(row.Cells[2].Value) == (uint)pid);
            }
            internal void Select(App app) { Row(app.Process.Id).Cells[0].Value = true; }
            internal void CheckLayoutAndKeyboard(App app)
            {
                var initial = Window.ClientSize;
                Console.WriteLine("actual-window-dpi={0}", GetDpiForWindow(Window.Handle));
                foreach (double scale in new[] { 1.0, 1.25, 1.5 })
                {
                    Window.ClientSize = new Size(Math.Max(765, (int)(initial.Width / scale)),
                        Math.Max(565, (int)(initial.Height / scale)));
                    Application.DoEvents();
                    Require(Panel.ClientRectangle.Contains(Panel.RectangleToClient(Grid.RectangleToScreen(Grid.ClientRectangle)))
                        && Grid.Height >= 100 && Scan.Text.Contains("Quét") && Grid.Columns[1].HeaderText == "Ứng dụng",
                        "Resize, Vietnamese and usable table");
                    Console.WriteLine("layout-reflow: nominalScale={0:P0} client={1} grid={2}", scale, Window.ClientSize, Grid.Size);
                }
                Window.ClientSize = initial;
                Window.Activate();
                Grid.Focus();
                var cell = Row(app.Process.Id).Cells[0];
                Grid.CurrentCell = cell;
                SendMessage(Grid.Handle, 0x0100, new IntPtr(32), IntPtr.Zero);
                SendMessage(Grid.Handle, 0x0101, new IntPtr(32), IntPtr.Zero);
                Require(Equals(cell.Value, true) && Close.Enabled, "Space checks a focused application");
                cell.Value = false;
            }
            internal void Read()
            {
                var watch = Stopwatch.StartNew();
                var uiWatch = Stopwatch.StartNew();
                long gap = 0;
                int ticks = 0;
                using (var timer = new System.Windows.Forms.Timer { Interval = 30 })
                {
                    timer.Tick += delegate { gap = Math.Max(gap, uiWatch.ElapsedMilliseconds); uiWatch.Restart(); ticks++; };
                    timer.Start();
                    Scan.PerformClick();
                    Wait(() => !Busy, "Optimizer scan");
                }
                string coverage = Get<Label>(Panel, "coverage").Text;
                Console.WriteLine("scan: wallMs={0} uiTicks={1} worstUiTimerGapMs={2} {3} | {4}", watch.ElapsedMilliseconds,
                    ticks, gap, coverage, Get<Label>(Panel, "state").Text);
                Require(ticks > 2 && Grid.Rows.Count > 0 && !Close.Enabled, "Responsive scan and no preselection");
            }
            internal object Confirm(bool accept, bool stale = false, bool doubleClick = false, bool checkBounds = false)
            {
                object approval = null;
                bool answered = false;
                int prompts = 0;
                var duration = Stopwatch.StartNew();
                using (var click = new System.Windows.Forms.Timer { Interval = 25 })
                {
                    click.Tick += delegate {
                        IntPtr dialog = OwnedDialog(Window.Handle);
                        if (dialog == IntPtr.Zero || answered) return;
                        if (checkBounds)
                        {
                            foreach (int id in new [] { 6, 7 })
                            {
                                Bounds rect;
                                Require(GetWindowRect(GetDlgItem(dialog,id),out rect)
                                    && rect.Right > rect.Left && rect.Bottom > rect.Top
                                    && Screen.FromHandle(dialog).WorkingArea.Contains(Rectangle.FromLTRB(rect.Left,rect.Top,rect.Right,rect.Bottom)),
                                    "Confirmation button outside work area");
                            }
                        }
                        prompts++;
                        approval = Pending;
                        if (stale) Panel.InvalidateApproval();
                        if (doubleClick) Close.PerformClick();
                        answered = true;
                        PostMessage(GetDlgItem(dialog, accept ? 6 : 7), 0x00F5, IntPtr.Zero, IntPtr.Zero);
                    };
                    click.Start();
                    Close.PerformClick();
                }
                Require(answered && prompts == 1 && approval != null && duration.ElapsedMilliseconds < 5000,
                    "Real one-time confirmation dialog");
                return approval;
            }
            internal void Complete()
            {
                Wait(() => !Busy, "Optimizer batch", 46000);
                Console.WriteLine(Result.Replace("\r\n", " | "));
            }
        }

        private static void Snapshot(Form window, string path)
        {
            using (var bitmap = new Bitmap(window.Width, window.Height))
            {
                window.DrawToBitmap(bitmap, new Rectangle(Point.Empty, window.Size));
                bitmap.Save(path);
            }
        }

        private static void ChangedTargets(Page page, App app, bool windowChanged)
        {
            var row = page.Row(app.Process.Id).Tag;
            var original = Get<OptimizerWindows.Identity>(row, "Target");
            var altered = new OptimizerWindows.Identity(original.Pid, original.Session, original.Birth + (windowChanged ? 0 : 1),
                original.Sid, original.Image, windowChanged ? new OptimizerWindows.Window(original.Main.Handle,
                original.Main.Thread + 1, original.Main.Class) : original.Main, original.Integrity, original.Elevated,
                original.UiAccess, original.AppContainer, original.Restricted);
            row.GetType().GetField("Target", Fields).SetValue(row, altered);
            page.Select(app);
            page.Confirm(true);
            page.Complete();
            Require(app.Requests == 0 && !app.Process.HasExited && page.Result.Contains("Danh tính"), windowChanged
                ? "HWND/thread reuse rejected without sending" : "PID/birth reuse rejected without sending");
            Console.WriteLine(windowChanged ? "hwnd-reuse: guarded, close count=0" : "pid-reuse: guarded, close count=0");
        }

        private static void RunCandidate(AgentWindow window, string exe, string directory, string evidence, string mode)
        {
            var page = new Page(window);
            if (mode == "NativeLayout")
            {
                using (var fixtureApp = new App(exe, directory, "exit"))
                {
                    window.Size = window.MinimumSize;
                    page.Read();
                    page.Select(fixtureApp);
                    var bounds = page.Close.RectangleToScreen(page.Close.ClientRectangle);
                    var work = Screen.FromControl(page.Close).WorkingArea;
                    window.BringToFront();
                    window.Activate();
                    SetForegroundWindow(window.Handle);
                    Application.DoEvents();
                    var gridFocus = page.Grid.Focus();
                    for (int tab = 0; tab < 16 && !page.Close.Focused; tab++)
                    {
                        System.Windows.Forms.SendKeys.SendWait("{TAB}");
                        Application.DoEvents();
                    }
                    var focusResult = page.Close.Focused;
                    Console.WriteLine("confirm-state: selectedRows={0} targetEligible={1} enabled={2} canFocus={3} focused={4} gridFocus={5} focusFromTab={6} focusHwnd={7} buttonHwnd={8} foreground={9} owner={10} button={11} work={12}",
                        page.Grid.Rows.Cast<DataGridViewRow>().Count(row => Equals(row.Cells[0].Value, true)),
                        page.Grid.Rows.Cast<DataGridViewRow>().Any(row => Convert.ToUInt32(row.Cells[2].Value) == (uint)fixtureApp.Process.Id && row.Tag != null && Get<OptimizerWindows.Identity>(row.Tag, "Target") != null),
                        page.Close.Enabled, page.Close.CanFocus, page.Close.Focused, gridFocus, focusResult,
                        GetFocus(), page.Close.Handle, GetForegroundWindow(), window.Handle, bounds, work);
                    for (Control parent = page.Close.Parent; parent != null; parent = parent.Parent)
                    {
                        var parentBounds = parent.RectangleToScreen(parent.ClientRectangle);
                        var visible = Rectangle.Intersect(bounds, parentBounds);
                        Console.WriteLine("confirm-ancestor: type={0} visible={1} enabled={2} canFocus={3} canSelect={4} containsFocus={5} parent={6} autoScroll={7} scroll={8}",
                            parent.GetType().Name, parent.Visible, parent.Enabled, parent.CanFocus, parent.CanSelect,
                            parent.ContainsFocus, parentBounds,
                            parent is ScrollableControl && ((ScrollableControl)parent).AutoScroll,
                            parent is ScrollableControl ? ((ScrollableControl)parent).AutoScrollPosition.ToString() : "none");
                    }
                    Require(page.Close.Enabled && page.Close.Focused && focusResult && GetFocus() == page.Close.Handle
                        && GetForegroundWindow() == window.Handle && work.Contains(bounds), "Confirm action reachability");
                    page.Confirm(false, checkBounds: true);
                    page.Complete();
                    Require(fixtureApp.Requests == 0 && !fixtureApp.Process.HasExited, "Decline sent a close");
                    using (var acceptedFixture = new App(exe, directory, "exit"))
                    {
                        page.Read();
                        page.Select(acceptedFixture);
                        Require(page.Close.Enabled, "Yes fixture selection is eligible");
                        page.Confirm(true, checkBounds: true);
                        page.Complete();
                        Require(acceptedFixture.Requests == 1 && acceptedFixture.Process.HasExited,
                            "Yes action reached only the owned fixture");
                    }
                    Console.WriteLine("confirm-layout: dpi={0} work={1} yes/no reachable, declined, zero close requests",
                        GetDpiForWindow(window.Handle), Screen.FromHandle(window.Handle).WorkingArea);
                }
                return;
            }
            using (var first = new App(exe, directory, "exit"))
            using (var other = new App(exe, directory, "exit"))
            using (var leave = new App(exe, directory, "exit"))
            using (var modal = new App(exe, directory, "modal"))
            using (var tray = new App(exe, directory, "tray"))
            {
                page.Read();
                Require(first.Requests + other.Requests + leave.Requests + modal.Requests + tray.Requests == 0,
                    "Scan has no close side effects");
                foreach (var app in new[] { first, other, leave, modal, tray })
                    Require(!page.Row(app.Process.Id).Cells[0].ReadOnly, "Fixture eligible: " + page.Row(app.Process.Id).Cells[5].Value);
                var filter = Get<ComboBox>(page.Panel, "filter");
                Require(filter.SelectedIndex == 0 && page.Grid.Rows.Cast<DataGridViewRow>().All(row => !row.Cells[0].ReadOnly), "Default eligible filter");
                if (mode == "Full")
                {
                    var search = Get<TextBox>(page.Panel, "search");
                    search.Text = "PAOptimizerFixture";
                    Require(page.Grid.Rows.Count == 5,"Filtered synthetic rows");
                    window.Activate(); window.Refresh(); Application.DoEvents();
                    Snapshot(window,Path.Combine(evidence,"optimizer-filter.png"));
                    search.Clear();
                }
                page.Select(first);
                filter.SelectedIndex = 2;
                Require(!page.Close.Enabled && page.Grid.Rows.Cast<DataGridViewRow>().All(row => row.Cells[0].ReadOnly), "Hidden selections revoked");
                filter.SelectedIndex = 1;
                Require(page.Grid.Rows.Cast<DataGridViewRow>().Any(row => row.Cells[0].ReadOnly
                    && Convert.ToString(row.Cells[5].Value) == "Được bảo vệ"), "Protected rows cannot be selected");
                if (mode == "Identity") { ChangedTargets(page, first, false); return; }
                if (mode == "Full") page.CheckLayoutAndKeyboard(first);
                page.Select(first);
                page.Confirm(false);
                page.Complete();
                Require(first.Requests == 0 && !first.Process.HasExited, "Cancel dialog sends nothing");
                if (mode == "Approval") return;
                if (mode == "EarlySuccess")
                {
                    page.Row(first.Process.Id).Cells[0].Value = false;
                    page.Select(modal);
                    page.Confirm(true);
                    page.Complete();
                    Require(!modal.Process.HasExited && !page.Result.Contains("Đã đóng và xác minh"), "Alive cannot be success");
                    return;
                }
                page.Confirm(true, stale: true);
                page.Complete();
                Require(first.Requests == 0, "Invalidated approval sends nothing");
                page.Select(other);
                var approval = page.Confirm(true, doubleClick: true);
                page.Complete();
                Require(first.Requests == 1 && other.Requests == 1 && leave.Requests == 0 && first.Process.HasExited
                    && other.Process.HasExited && !leave.Process.HasExited && page.Result.Contains("2/2")
                    && page.Result.Contains("Trước · CPU") && page.Result.Contains("Sau · CPU")
                    && !page.Result.Contains("chưa có mẫu"), "Two selected processes exit; original handles and system samples verify outcome");
                var consume = page.Panel.GetType().GetMethod("Consume", Fields);
                Require(consume.Invoke(page.Panel, new object[] { approval, DialogResult.Yes, CancellationToken.None }) == null,
                    "Consumed approval cannot be replayed");
                page.Search.Text = "PAOptimizerFixture";
                Snapshot(window, Path.Combine(evidence, "optimizer-winforms.png"));
                page.Search.Clear();
                page.Read();
                ChangedTargets(page, leave, false);
                page.Read();
                ChangedTargets(page, leave, true);
                page.Read();
                page.Select(modal);
                page.Select(tray);
                page.Confirm(true);
                page.Complete();
                Require(modal.Requests == 1 && tray.Requests == 1 && File.Exists(modal.Marker + ".modal")
                    && !modal.Process.HasExited && !tray.Process.HasExited && page.Result.Contains("0/2")
                    && page.Result.Contains("chạy nền"), "Save modal and tray remain alive without false success");
                using (var gone = new App(exe, directory, "ignore"))
                using (var restart = new App(exe, directory, "restart"))
                {
                    page.Read();
                    page.Select(gone);
                    File.WriteAllText(gone.Marker + ".stop", "");
                    Wait(() => gone.Process.HasExited, "Fixture exits before dispatch");
                    page.Select(restart);
                    page.Confirm(true);
                    page.Complete();
                    Require(restart.Requests == 1 && restart.Process.HasExited && gone.Requests == 0
                        && page.Result.Contains("Đã thoát trước thao tác"), "Pre-dispatch exit is reported separately");
                    Wait(() => File.Exists(restart.Marker + "-new.ready"), "Fixture restarts");
                    Require(page.Result.Contains("thấy phiên bản mới")
                        && !File.Exists(restart.Marker + "-new.requests"), "Observed restart was not closed again");
                }
                using (var waiting = new App(exe, directory, "ignore"))
                using (var following = new App(exe, directory, "exit"))
                {
                    page.Read();
                    page.Select(waiting);
                    page.Select(following);
                    var rows = Get<IList>(page.Panel, "rows");
                    var waitRow = page.Row(waiting.Process.Id).Tag;
                    rows.Remove(waitRow);
                    rows.Insert(0, waitRow);
                    page.Confirm(true);
                    Wait(() => waiting.Requests == 1, "Wait fixture first request");
                    page.Stop.PerformClick();
                    page.Complete();
                    Require(following.Requests == 0 && !following.Process.HasExited && page.Result.Contains("Đã hủy"),
                        "Cancel between targets prevents next dispatch");
                    page.Read();
                    page.Select(waiting);
                    page.Confirm(true);
                    Wait(() => waiting.Requests == 2, "Fixture request while Agent closes");
                    window.Close();
                    Wait(() => !window.Visible, "Agent disposes active optimizer");
                    Require(!page.Busy && page.Pending == null && following.Requests == 0, "Close drains work and revokes approval");
                }
            }
        }

        private static IntPtr OwnedDialog(IntPtr owner)
        {
            IntPtr found = IntPtr.Zero;
            EnumThreadWindows(GetCurrentThreadId(), (hwnd, data) => {
                if (GetWindow(hwnd, 4) != owner || GetDlgItem(hwnd, 6) == IntPtr.Zero) return true;
                found = hwnd;
                return false;
            }, IntPtr.Zero);
            return found;
        }
        private delegate bool Callback(IntPtr hwnd, IntPtr data);
        [DllImport("user32.dll")] private static extern bool EnumThreadWindows(uint thread, Callback callback, IntPtr data);
        [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr window, int id);
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern IntPtr SendMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
        [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
#endif

        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        [StructLayout(LayoutKind.Sequential)] private struct Bounds { internal int Left,Top,Right,Bottom; }
        [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Bounds bounds);
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr GetFocus();
        [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
        public static void Run(string root, string node, string fixture, string directory, string evidence, string mode)
        {
            if (mode == "NativeLayout") SetProcessDPIAware();
            var launch = Stopwatch.StartNew();
            using (var window = new AgentWindow(root, node))
            {
                window.Show();
                Application.DoEvents();
                Console.WriteLine("{0}: firstWindowMs={1}", mode, launch.ElapsedMilliseconds);
                if (mode == "Full" || mode == "Baseline") Idle("home-idle");
#if !BASELINE
                RunCandidate(window, fixture, directory, evidence, mode);
                if (mode == "Full")
                {
                    using (var reopened = new AgentWindow(root, node))
                    {
                        reopened.Show();
                        var page = new Page(reopened);
                        Require(!page.Busy && page.Pending == null && page.Grid.Rows.Count == 0, "Reopened Agent starts empty");
                        Idle("optimizer-idle-unscanned");
                    }
                }
#endif
            }
        }
    }
}
