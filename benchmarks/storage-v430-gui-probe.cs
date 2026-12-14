namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.ComponentModel;
    using System.Diagnostics;
    using System.Drawing;
    using System.Drawing.Imaging;
    using System.Globalization;
    using System.IO;
    using System.Linq;
    using System.Reflection;
    using System.Runtime.InteropServices;
    using System.Text;
    using System.Threading;
    using System.Web.Script.Serialization;
    using System.Windows.Forms;

    public static class StorageGuiProbe
    {
        private const BindingFlags Instance = BindingFlags.Instance | BindingFlags.NonPublic;
        private const uint Raw = 1, Remove = 2, Exact = 4, NoBroadcast = 8;
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool DefineDosDeviceW(uint flags, string name, string path);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint QueryDosDeviceW(string name, StringBuilder target, int size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetShortPathNameW(string name, StringBuilder target, int size);
        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hwnd);

        private static T Field<T>(object item, string name)
        { return (T)item.GetType().GetField(name, Instance).GetValue(item); }

        private static void Need(bool ok, string message)
        { if (!ok) throw new InvalidOperationException(message); }

        private static void WaitFor(Func<bool> condition, string stage)
        {
            var elapsed = Stopwatch.StartNew();
            do
            {
                Application.DoEvents();
                if (condition()) return;
                Thread.Sleep(10);
            } while (elapsed.ElapsedMilliseconds < 16000);
            throw new TimeoutException(stage);
        }

        private sealed class View
        {
            internal readonly AgentWindow Window;
            internal readonly ListBox Nav;
            internal readonly ComboBox Drive;
            internal readonly TextBox Folder, Threshold, Filter;
            internal readonly Button Scan, Drill, Cancel;
            internal readonly DataGridView Files, Directories;
            internal readonly Label State, Scope, Coverage, Limits, VisibleRows;
            internal readonly TabControl Tabs;
            internal long Sequence { get { return Field<long>(Window, "diagnosticSequence"); } }
            internal bool Busy { get { return Field<CancellationTokenSource>(Window, "active") != null; } }

            internal View(AgentWindow window)
            {
                Window = window;
                Nav = Field<ListBox>(window, "nav");
                Drive = Field<ComboBox>(window, "capacityDrive");
                Folder = Field<TextBox>(window, "capacityPath");
                Threshold = Field<TextBox>(window, "capacityThreshold");
                Scan = Field<Button>(window, "capacityScanFiles");
                Cancel = Field<Button>(window, "capacityCancel");
                State = Field<Label>(window, "capacityState");
                var page = Field<StoragePage>(window, "storagePage");
                Scope = Field<Label>(page, "scope");
                Coverage = Field<Label>(page, "coverage");
                Limits = Field<Label>(page, "limits");
                VisibleRows = Field<Label>(page, "shown");
                Filter = Field<TextBox>(page, "filter");
                Tabs = Field<TabControl>(page, "tabs");
                Files = Field<DataGridView>(page, "files");
                Directories = Field<DataGridView>(page, "directories");
                Drill = Field<Button>(page, "drill");
            }

            internal void Choose(string path, string threshold)
            {
                string drive = path.Substring(0, 2).ToUpperInvariant();
                Drive.SelectedItem = drive;
                Need(object.Equals(Drive.SelectedItem, drive), "fixture-drive-missing:" + drive);
                Folder.Text = path;
                Threshold.Text = threshold;
            }

            internal long Start()
            {
                long prior = Sequence;
                Need(Scan.Enabled, "scan-disabled:" + State.Text);
                Scan.PerformClick();
                Need(Sequence == prior + 1 && Busy, "expected-one-foreground-dispatch:" + State.Text);
                return prior + 1;
            }

            internal void Finished(long expected, string stage)
            {
                WaitFor(() => !Busy && Scan.Enabled, stage + ":" + State.Text);
                Need(Sequence == expected, "unexpected-dispatch-" + stage);
            }

            internal void Reject(string value, string prefix)
            {
                long before = Sequence;
                Folder.Text = value;
                Scan.PerformClick();
                Need(Sequence == before && !Busy && State.Text.StartsWith(prefix, StringComparison.Ordinal),
                    "invalid-input-dispatched:" + State.Text);
            }

            internal void Screenshot(string path)
            {
                Window.Refresh();
                Application.DoEvents();
                using (var bitmap = new Bitmap(Window.ClientSize.Width, Window.ClientSize.Height))
                {
                    Window.DrawToBitmap(bitmap, new Rectangle(Point.Empty, bitmap.Size));
                    bitmap.Save(path, ImageFormat.Png);
                }
            }
        }

        private static void MainFlow(View view, string batch, string evidence)
        {
            var manifest = (IDictionary<string, object>)Json.DeserializeObject(File.ReadAllText(Path.Combine(batch, "fixture-manifest.json")));
            var expected = (IDictionary<string, object>)manifest["mixed"];
            string mixed = Path.Combine(batch, "mixed-size");
            view.Nav.SelectedIndex = 3;
            WaitFor(() => view.Scan.Enabled, "storage-preparation:" + view.State.Text);
            Need(view.Sequence == 0 && view.Files.Rows.Count == 0, "startup-scan");
            view.Choose(mixed, "1");
            Need(view.Sequence == 0, "draft-scan");
            long dispatch = view.Start();
            Need(!view.Nav.Enabled && !view.Scan.Enabled, "foreground-controls");
            view.Drive.SelectedItem = "C:";
            view.Threshold.Text = "2";
            Need(object.Equals(view.Drive.SelectedItem, "C:") && view.Sequence == dispatch, "draft-change-during-scan");
            view.Finished(dispatch, "first-grid");
            Need(view.Scope.Text.Contains(mixed) && view.Scope.Text.Contains("1.000.000.000") &&
                !view.Scope.Text.Contains("2.000.000.000"), "stale-scope-or-threshold:" + view.Scope.Text);
            Need(view.Coverage.Text.Contains("255") && view.Coverage.Text.Contains("154")
                && view.Coverage.Text.Contains("27"), "coverage-label");
            Need(view.Files.Rows.Count == 20 && view.Directories.Rows.Count == 100
                && view.Limits.Text.Contains("Còn 1 tệp"), "cap-bucket");
            var rows = (object[])expected["topRows"];
            for (int i = 0; i < rows.Length; i++)
            {
                var expectedRow = (object[])rows[i];
                Need(object.Equals(view.Files.Rows[i].Cells[0].Value, expectedRow[0]) &&
                    Convert.ToInt64(view.Files.Rows[i].Cells[1].Value) == Convert.ToInt64(expectedRow[1]), "raw-size-or-ranking");
            }
            view.Screenshot(Path.Combine(evidence, "storage-grid.png"));
            view.Files.Sort(view.Files.Columns[1], ListSortDirection.Ascending);
            Need(Convert.ToInt64(view.Files.Rows[0].Cells[1].Value) < Convert.ToInt64(view.Files.Rows[19].Cells[1].Value), "numeric-sort");
            view.Filter.Text = "ảnh";
            Need(view.Files.Rows.Count == 1 && view.VisibleRows.Text.Contains("1/20")
                && view.Sequence == dispatch, "filter-count-or-dispatch");
            view.Filter.Clear();
            view.Tabs.SelectedIndex = 1;
            view.Directories.CurrentCell = view.Directories.Rows[0].Cells[0];
            string chosen = Path.Combine(mixed, (string)view.Directories.Rows[0].Cells[0].Value);
            view.Drill.PerformClick();
            Need(view.Folder.Text == chosen && view.Scope.Text.Contains(mixed + " ·")
                && view.Sequence == dispatch, "drill-into-draft");
            view.Tabs.SelectedIndex = 0;
            view.Threshold.Clear();
            view.Finished(view.Start(), "child-grid");
            Need(view.Scope.Text.Contains(chosen + " ·") && view.Files.Rows.Count == 1, "child-scope");
            long idle = view.Sequence;
            view.Nav.SelectedIndex = 0;
            view.Nav.SelectedIndex = 3;
            Need(view.Sequence == idle && view.Scope.Text.Contains(chosen + " ·"), "navigation-dispatched");
        }

        private static void CheckBudget(View view, string large)
        {
            string previous = view.Scope.Text;
            view.Choose(Path.Combine(large, "tree-50k"), "");
            long cancelled = view.Start();
            var oldRun = Field<DiagnosticRun>(view.Window, "diagnosticRun");
            var oldToken = Field<CancellationTokenSource>(view.Window, "active").Token;
            view.Cancel.PerformClick();
            view.Finished(cancelled, "cancelled-grid");
            Need(view.State.Text.StartsWith("Đã hủy", StringComparison.Ordinal) && view.Scope.Text == previous, "cancelled-stale-grid");
            long retry = view.Start();
            var current = Field<DiagnosticRun>(view.Window, "diagnosticRun");
            var token = Field<CancellationTokenSource>(view.Window, "active").Token;
            var present = typeof(AgentWindow).GetMethod("PresentStorageProgress", Instance);
            bool observed = false;
            view.Window.BeginInvoke((Action)(() => {
                string before = view.State.Text;
                present.Invoke(view.Window, new object[] { oldRun, oldToken, 43210 });
                Need(view.State.Text == before, "late-owner-changed-label");
                int visited = current.LastStorageProgress + 1;
                present.Invoke(view.Window, new object[] { current, token, visited });
                string sample = view.State.Text;
                present.Invoke(view.Window, new object[] { current, token, visited });
                Need(current.LastStorageProgress == visited && view.State.Text == sample && sample.Contains("Đang quét"),
                    "duplicate-progress");
                observed = true;
            }));
            view.Finished(retry, "exact-entry-limit");
            Need(observed, "gui-queue-not-delivered");
            Need(view.State.Text.StartsWith("Hoàn tất", StringComparison.Ordinal) && view.Coverage.Text.Contains("50.000")
                && view.Coverage.Text.Contains("49.890"), "50k-eof:" + view.State.Text + ":" + view.Coverage.Text);
            view.Choose(Path.Combine(large, "tree-50001"), "");
            view.Finished(view.Start(), "over-entry-limit");
            Need(view.State.Text.StartsWith("Kết quả một phần", StringComparison.Ordinal)
                && view.Coverage.Text.Contains("50.000") && view.Limits.Text.Contains("Chạm trần số mục"), "50k-overflow");
        }

        private static string ShortAlias(string batch)
        {
            string outside = Path.Combine(Path.GetTempPath(), Path.GetFileName(batch) + "-outside");
            Need(File.ReadAllText(Path.Combine(outside, "cross-volume-sentinel.bin")) == "T002-CROSS-VOLUME", "alias-fixture");
            string sensitive = Path.Combine(outside, "private-wallet-folder");
            var buffer = new StringBuilder(2048);
            uint size = GetShortPathNameW(sensitive, buffer, buffer.Capacity);
            Need(size > 0 && size < buffer.Capacity, "alias-query");
            string name = Path.GetFileName(buffer.ToString());
            Need(!StoragePolicy.Sensitive(name), "expected-real-alias");
            return Path.Combine(outside, name);
        }

        private static void CheckScope(View view, string batch, string dosDrive, string evidence)
        {
            string edge = Path.Combine(batch, "edge");
            view.Choose(edge, "");
            foreach (string input in new [] { @"\\server.invalid\share", @"\\?\D:\fixture", @"D:fixture", edge + ":ads",
                edge + @"\..\outside", edge + "-prefix" + @"\..\edge", "C:\\" })
                view.Reject(input, "Chọn thư mục tuyệt đối");
            view.Reject(Path.Combine(edge, "secrets", "scope-sentinel.bin"), "Phạm vi nhạy cảm");
            string before = view.Scope.Text;
            foreach (string path in new [] { Path.Combine(edge, "outside-junction"), Path.Combine(edge, "cross-volume-junction"),
                ShortAlias(batch), dosDrive + "\\" })
            {
                view.Choose(path, "");
                view.Finished(view.Start(), "scope-rejection");
                Need(view.Scope.Text == before && (view.State.Text.StartsWith("Phạm vi", StringComparison.Ordinal)
                    || view.State.Text.StartsWith("Ổ đĩa không được hỗ trợ", StringComparison.Ordinal)), "unsafe-scope-result:" + view.State.Text);
            }
            view.Choose(edge, "");
            var progress = new List<string>();
            EventHandler note = delegate { progress.Add(view.State.Text); };
            view.State.TextChanged += note;
            try { view.Finished(view.Start(), "edge-grid"); }
            finally { view.State.TextChanged -= note; }
            Need(progress.Count >= 2, "progress-stages");
            var paths = view.Files.Rows.Cast<DataGridViewRow>().Select(row => (string)row.Cells[0].Value).ToArray();
            Need(paths.Any(path => path == "ảnh-CJK-測.bin")
                && paths.Any(path => path.EndsWith("dài.bin", StringComparison.Ordinal) && path.Length > 260), "valid-long-unicode-grids");
            string visible = String.Join("|", paths) + view.Coverage.Text + view.Scope.Text + view.Limits.Text
                + view.State.Text + String.Join("|", progress);
            foreach (string hidden in new [] { "cross-volume-sentinel", "outside-sentinel", "access-sentinel", "scope-sentinel",
                "cookies.sqlite", "cookie.json", "wallet-backup", "keypair.json", "ghp_", "T002-SENTINEL-ADS" })
                Need(visible.IndexOf(hidden, StringComparison.OrdinalIgnoreCase) < 0, "privacy-grid");
            view.Screenshot(Path.Combine(evidence, "storage-partial.png"));
        }

        private static void CheckGroups(View view, string batch, string evidence)
        {
            string parent = Path.Combine(batch, "aggregation");
            view.Choose(parent, "");
            view.Finished(view.Start(), "groups");
            long dispatch = view.Sequence;
            var page = Field<StoragePage>(view.Window, "storagePage");
            var groups = Field<DataGridView>(page, "categories");
            var choice = Field<ComboBox>(page, "groupFilter");
            view.Tabs.SelectedIndex = 2;
            Need(groups.Rows.Count == 10 && view.Files.Rows.Count == 10 && view.Directories.Rows.Count == 1, "group-count");
            groups.Sort(groups.Columns[2], ListSortDirection.Ascending);
            var manifest = (Dictionary<string, object>)Json.DeserializeObject(File.ReadAllText(Path.Combine(batch, "fixture-manifest.json")));
            var entries = ((Dictionary<string, object>)manifest["aggregation"]).Values.Cast<object[]>()
                .OrderBy(entry => Convert.ToInt64(entry[1])).ToArray();
            for (int i = 0; i < entries.Length; i++)
            {
                var cells = groups.Rows[i].Cells;
                Need(object.Equals(cells[1].Value, 1L) && object.Equals(cells[2].Value, 4097L + i)
                    && object.Equals(cells[3].Value, Convert.ToInt64(entries[i][2])) && object.Equals(cells[4].Value, Convert.ToInt64(entries[i][2]))
                    && object.Equals(cells[5].Value, 0L), "group-measurements");
            }
            view.Screenshot(Path.Combine(evidence, "storage-groups.png"));
            view.Tabs.SelectedIndex = 0;
            choice.SelectedItem = "Chưa xác định";
            Need(view.Files.Rows.Count == 1 && object.Equals(view.Files.Rows[0].Cells[0].Value, "raw.opaque"), "unknown-filter");
            choice.SelectedIndex = 0;
            view.Tabs.SelectedIndex = 1;
            long nested = (long)view.Directories.Rows[0].Cells[2].Value;
            Need(object.Equals(view.Directories.Rows[0].Cells[1].Value, 8L) && view.Sequence == dispatch, "directory-measure");
            view.Drill.PerformClick();
            Need(view.Folder.Text == Path.Combine(parent, "nested") && view.Sequence == dispatch, "nested-draft");
            view.Finished(view.Start(), "nested-explicit");
            Need(view.Files.Rows.Count == 8 && view.Files.Rows.Cast<DataGridViewRow>().Sum(row => (long)row.Cells[1].Value) == nested
                && view.Scope.Text.Contains(view.Folder.Text), "nested-rescan");
        }

        private static readonly ManualResetEventSlim Entered = new ManualResetEventSlim();
        private static readonly ManualResetEventSlim Release = new ManualResetEventSlim();
        internal static void WaitForRelease()
        {
            Entered.Set();
            if (!Release.Wait(8000)) throw new TimeoutException("held-host-progress");
        }

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        private static bool Reachable(Control control)
        {
            if (!control.Visible || !control.Focus()) return false;
            Rectangle bounds = control.RectangleToScreen(control.ClientRectangle);
            for (Control parent = control.Parent; parent != null; parent = parent.Parent)
                if (!parent.RectangleToScreen(parent.ClientRectangle).Contains(bounds)) return false;
            return Screen.FromControl(control).WorkingArea.Contains(bounds);
        }

        public static string NativeLayout(string source, string node, string batch, string evidence, int expectedDpi)
        {
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            var records = new List<object>();
            using (var window = new AgentWindow(source, node))
            {
                window.Show();
                window.Activate();
                var view = new View(window);
                var dpi = GetDpiForWindow(window.Handle);
                Need(dpi == expectedDpi, "native-dpi:" + dpi);
                var work = Screen.FromHandle(window.Handle).WorkingArea;
                view.Nav.SelectedIndex = 3;
                WaitFor(() => view.Scan.Enabled, "ready");
                view.Choose(Path.Combine(batch, "tree-50k"), "");
                for (int trial = 1; trial <= 5; trial++)
                {
                    window.Size = new Size(Math.Min(work.Width, 1250), Math.Min(work.Height, 850));
                    window.Location = work.Location;
                    Application.DoEvents();
                    bool navigation = Reachable(view.Nav), input = Reachable(view.Threshold);
                    double max = 0, last = 0, response = -1;
                    var clock = Stopwatch.StartNew();
                    long seq;
                    bool screenCancel;
                    using (var timer = new System.Windows.Forms.Timer { Interval = 100 })
                    {
                        timer.Tick += delegate {
                            double now = clock.Elapsed.TotalMilliseconds;
                            max = Math.Max(max, now - last);
                            last = now;
                        };
                        timer.Start();
                        seq = view.Start();
                        window.Size = window.MinimumSize;
                        WaitFor(() => clock.ElapsedMilliseconds >= 3000, "heartbeat");
                        max = Math.Max(max, clock.Elapsed.TotalMilliseconds - last);
                        screenCancel = Reachable(view.Cancel);
                        if (trial == 1) view.Screenshot(Path.Combine(evidence, "cancel-minimum.png"));
                        var feedback = Stopwatch.StartNew();
                        view.Cancel.PerformClick();
                        if (view.State.Text.StartsWith("Đang hủy", StringComparison.Ordinal))
                            response = feedback.Elapsed.TotalMilliseconds;
                        timer.Stop();
                    }
                    view.Finished(seq, "cancel-drain");
                    records.Add(new { trial, dpi, workWidth=work.Width, workHeight=work.Height,
                        width=window.Width, height=window.Height, navigation, input, screenCancel,
                        heartbeatMaxMs=max, cancelFeedbackMs=response });
                    File.WriteAllText(Path.Combine(evidence,"layout-raw.json"),Json.Serialize(records));
                }
                window.Close();
            }
            return Json.Serialize(records);
        }

        public static string PendingClose(string source, string node, string batch)
        {
            Application.EnableVisualStyles();
            using (var window = new AgentWindow(source, node))
            {
                try
                {
                    window.Show();
                    var view = new View(window);
                    view.Nav.SelectedIndex = 3;
                    WaitFor(() => view.Scan.Enabled, "ready");
                    view.Choose(Path.Combine(batch, "tree-50k"), "");
                    long sequence = view.Start();
                    WaitFor(() => Entered.IsSet, "native-progress");
                    var resized = false;
                    window.Resize += delegate { resized = true; };
                    window.Width = window.Width > window.MinimumSize.Width + 16 ? window.Width - 16 : window.Width + 16;
                    Application.DoEvents();
                    Need(resized && view.Busy && sequence == view.Sequence, "resize-dispatched-or-ended");
                    view.Cancel.PerformClick();
                    WaitFor(() => Field<bool>(window, "routineDrainFault"), "cleanup-latched");
                    view.Scan.PerformClick();
                    Need(view.Busy && sequence == view.Sequence && !view.Scan.Enabled, "retry-during-cleanup");
                    window.Close();
                    Need(!window.IsDisposed && Field<Mutex>(window, "routineLease") != null, "pending-close-lease");
                    bool guiReleased = false;
                    window.BeginInvoke((Action)(() => { guiReleased = true; Release.Set(); }));
                    WaitFor(() => window.IsDisposed, "close-after-host-completes");
                    Need(guiReleased && !view.Busy && Field<Mutex>(window, "routineLease") == null, "final-close");
                    return Json.Serialize(new { nativeWorker = true, progressObserved = true, retryDispatched = false,
                        closeDeferred = true, leaseHeldDuringCallback = true, releasedByGui = guiReleased, closed = true });
                }
                finally { Release.Set(); }
            }
        }

        public static string Run(string source, string node, string batch, string large, string evidence)
        {
            CultureInfo.CurrentCulture = CultureInfo.GetCultureInfo("vi-VN");
            Application.EnableVisualStyles();
            string dosDrive = null;
            for (char choice = 'Z'; choice >= 'P'; choice--)
            {
                string drive = choice + ":";
                if (QueryDosDeviceW(drive, new StringBuilder(2048), 2048) != 0) continue;
                if (Marshal.GetLastWin32Error() != 2) continue;
                dosDrive = drive;
                break;
            }
            Need(dosDrive != null, "no-temporary-drive-name");
            string target = @"\??\" + Path.Combine(batch, "edge");
            Need(DefineDosDeviceW(Raw | NoBroadcast, dosDrive, target), "create-scoped-dos-alias");
            uint dpi;
            try
            {
                using (var window = new AgentWindow(source, node))
                {
                    window.Show();
                    var view = new View(window);
                    MainFlow(view, batch, evidence);
                    CheckBudget(view, large);
                    CheckScope(view, batch, dosDrive, evidence);
                    CheckGroups(view, batch, evidence);
                    var page = Field<StoragePage>(view.Window, "storagePage");
                    page.Present(StorageContractProbe.MixedAllocation());
                    view.Tabs.SelectedIndex = 2;
                    var cells = Field<DataGridView>(page, "categories").Rows[0].Cells;
                    Need(cells[3].Value == null && object.Equals(cells[3].FormattedValue, "Chưa xác minh")
                        && object.Equals(cells[4].Value, 8192L) && object.Equals(cells[5].Value, 1L), "unknown-subtotal-render");
                    dpi = GetDpiForWindow(window.Handle);
                    view.Choose(Path.Combine(large, "tree-50k"), "");
                    view.Start();
                    bool closed = false;
                    window.FormClosed += delegate { closed = true; };
                    window.Close();
                    Need(!closed && view.Busy && Field<Mutex>(window, "routineLease") != null, "close-released-before-drain");
                    WaitFor(() => closed, "cancel-close");
                    Need(!view.Busy && Field<Mutex>(window, "routineLease") == null, "close-lease");
                }
            }
            finally
            {
                Need(DefineDosDeviceW(Raw | Remove | Exact | NoBroadcast, dosDrive, target), "remove-only-fixture-dos-alias");
            }
            return Json.Serialize(new { ui = "WinForms", dpi = dpi,
                S01 = "navigation, immutable scope, numeric sort, local filter, drill-down and cancel/retry",
                S02 = "255/154/27/20, overflow bucket, 50k EOF and 50001 limit",
                callbackLifecycle = "cancel/rescan, queued late and repeated progress, close deferred with lease then released",
                S04 = "NTFS parent/child, ten groups, typed allocation, unknown subtotal via synthetic contract",
                S03 = "invalid syntax, prefix and sensitive root, 8.3, junctions, scoped DOS alias and privacy grid" });
        }
    }
}
