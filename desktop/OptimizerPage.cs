namespace PersonalAgent
{
    using System.Globalization;
    using System.Linq;

    internal sealed class OptimizerPage : UserControl
    {
        private const int MaxRows = 240, MaxSelected = 5;
        private static readonly Color Ink = Color.FromArgb(23, 35, 53), Muted = Color.FromArgb(79, 97, 119),
            Blue = Color.FromArgb(18, 86, 173), Paper = Color.FromArgb(240, 244, 249);
        private readonly AgentWindow owner;
        private readonly Func<Func<CancellationToken, Task>, Task> foreground;
        private readonly Func<string, CancellationToken, CoreReply> read;
        private readonly Action cancel;
        private readonly Button scan = new Button(), close = new Button(), stop = new Button(), results = new Button();
        private readonly DataGridView grid = new DataGridView();
        private readonly ComboBox filter = new ComboBox();
        private readonly TextBox search = new TextBox();
        private readonly ComboBox order = new ComboBox();
        private readonly Label coverage = new Label(), state = new Label(), searchLabel = new Label();
        private readonly Label cpu, ram, cpuDetail, ramDetail;
        private readonly ProgressBar cpuBar, ramBar;
        private readonly List<Row> rows = new List<Row>();
        private readonly HashSet<Row> selected = new HashSet<Row>();
        private Approval pending;
        private bool busy, rebuilding;
        private string coverageText = "", resultText = "";

        private sealed class Row
        {
            internal uint Pid;
            internal string Name, Status;
            internal double? Cpu, Memory, SampleMs;
            internal OptimizerWindows.Identity Target;
        }

        private sealed class Inventory
        {
            internal readonly List<Row> Rows = new List<Row>();
            internal IDictionary<string, object> Resources;
            internal string Coverage;
        }

        // All construction and consumption happen on the GUI thread, in the same foreground turn.
        private sealed class Approval
        {
            internal readonly OptimizerWindows.Identity[] Targets;
            internal readonly Stopwatch Age = Stopwatch.StartNew();
            internal Approval(OptimizerWindows.Identity[] targets) { Targets = targets; }
        }

        internal OptimizerPage(AgentWindow owner, Func<Func<CancellationToken, Task>, Task> foreground,
            Func<string, CancellationToken, CoreReply> read, Action cancel)
        {
            this.owner = owner; this.foreground = foreground; this.read = read; this.cancel = cancel;
            Dock = DockStyle.Fill;
            BackColor = Paper;
            ForeColor = Ink;
            var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(20, 13, 20, 12),
                ColumnCount = 1, RowCount = 7 };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            for (int i = 0; i < layout.RowCount; i++) layout.RowStyles.Add(i == 5
                ? new RowStyle(SizeType.Percent, 100) : new RowStyle(SizeType.AutoSize));
            var title = Label("Tối ưu máy tính", 20, true);
            title.Margin = new Padding(0, 0, 0, 9);
            layout.Controls.Add(title, 0, 0);

            var cards = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 2, RowCount = 1, Margin = Padding.Empty };
            cards.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            cards.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 50));
            cards.Controls.Add(Card("CPU toàn máy", out cpu, out cpuDetail, out cpuBar), 0, 0);
            cards.Controls.Add(Card("RAM vật lý", out ram, out ramDetail, out ramBar), 1, 0);
            layout.Controls.Add(cards, 0, 1);

            var actions = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, WrapContents = true, Margin = new Padding(0, 7, 0, 3) };
            Button(scan, "&Quét ứng dụng", true);
            Button(close, "Đó&ng ứng dụng đã chọn", false);
            Button(stop, "&Hủy", false);
            Button(results, "Xem &kết quả", false);
            actions.Controls.AddRange(new Control[] { scan, close, stop, results });
            layout.Controls.Add(actions, 0, 2);

            var filters = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 4, RowCount = 1, Margin = Padding.Empty };
            filters.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            filters.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            filters.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 58));
            searchLabel.Text = "&Tìm tên / PID";
            searchLabel.AutoSize = true;
            searchLabel.Anchor = AnchorStyles.Left;
            searchLabel.ForeColor = Muted;
            searchLabel.Margin = new Padding(0, 0, 8, 0);
            search.MaxLength = 80;
            searchLabel.TabIndex = 0;
            search.TabIndex = 1;
            order.TabIndex = 2;
            search.Dock = order.Dock = DockStyle.Fill;
            search.AccessibleName = "Tìm tên ứng dụng hoặc PID";
            order.AccessibleName = "Sắp xếp ứng dụng";
            order.DropDownStyle = ComboBoxStyle.DropDownList;
            order.Items.AddRange(new object[] { "RAM cao nhất", "CPU cao nhất", "Tên ứng dụng" });
            order.SelectedIndex = 0;
            filters.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 62));
            filter.AccessibleName = "Lọc theo khả năng đóng";
            filter.Dock = DockStyle.Fill;
            filter.DropDownStyle = ComboBoxStyle.DropDownList;
            filter.Items.AddRange(new object[] { "Có thể đóng", "Tất cả", "Chỉ đọc" });
            filter.SelectedIndex = 0;
            filters.Controls.Add(filter, 3, 0);
            filters.Controls.Add(searchLabel, 0, 0);
            filters.Controls.Add(search, 1, 0);
            filters.Controls.Add(order, 2, 0);
            layout.Controls.Add(filters, 0, 3);

            coverage.AutoSize = true;
            coverage.Dock = DockStyle.Top;
            coverage.ForeColor = Muted;
            coverage.Margin = new Padding(0, 4, 0, 5);
            layout.Controls.Add(coverage, 0, 4);
            ConfigureGrid();
            layout.Controls.Add(grid, 0, 5);
            state.AutoSize = true;
            state.Dock = DockStyle.Top;
            state.Margin = new Padding(0, 7, 0, 0);
            state.AccessibleName = "Tiến độ tối ưu";
            layout.Controls.Add(state, 0, 6);
            Controls.Add(layout);

            search.TextChanged += delegate { ResetSelection(); };
            filter.SelectedIndexChanged += delegate { ResetSelection(); };
            order.SelectedIndexChanged += delegate { RenderRows(); };
            scan.Click += async delegate { await foreground(Scan); };
            close.Click += async delegate { await foreground(ConfirmAndClose); };
            stop.Click += delegate { InvalidateApproval(); cancel(); };
            results.Click += delegate { ShowResults(); };
            ResetSelection();
            ShowResources(null);
            state.Text = "Quét để xem ứng dụng và tài nguyên đang sử dụng.";
        }

        private static Label Label(string text, float size, bool bold = false)
        {
            var label = new Label { Text = text, AutoSize = true, Dock = DockStyle.Top, Margin = Padding.Empty };
            var font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular);
            label.Font = font;
            label.Disposed += delegate { font.Dispose(); };
            return label;
        }

        private static Control Card(string title, out Label value, out Label detail, out ProgressBar bar)
        {
            var card = new TableLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, BackColor = Color.White,
                Padding = new Padding(12, 8, 12, 9), Margin = new Padding(0, 0, 6, 0), ColumnCount = 1, RowCount = 4 };
            card.Controls.Add(Label(title, 10, true), 0, 0);
            value = Label("—", 19, true);
            card.Controls.Add(value, 0, 1);
            bar = new ProgressBar { Dock = DockStyle.Top, Height = 6, Margin = new Padding(0, 4, 0, 4), AccessibleName = title };
            card.Controls.Add(bar, 0, 2);
            detail = Label("", 9);
            detail.ForeColor = Muted;
            card.Controls.Add(detail, 0, 3);
            return card;
        }

        private static void Button(Button button, string text, bool primary)
        {
            button.Text = text;
            button.AutoSize = true;
            button.MinimumSize = new Size(64, 30);
            button.Padding = new Padding(8, 1, 8, 1);
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderColor = Color.FromArgb(196, 211, 228);
            button.BackColor = primary ? Blue : Color.White;
            button.ForeColor = primary ? Color.White : Ink;
            button.Margin = new Padding(0, 0, 6, 4);
        }

        private void ConfigureGrid()
        {
            grid.Dock = DockStyle.Fill;
            grid.Margin = Padding.Empty;
            grid.BackgroundColor = Color.White;
            grid.BorderStyle = BorderStyle.None;
            grid.RowHeadersVisible = false;
            grid.AllowUserToAddRows = grid.AllowUserToDeleteRows = grid.AllowUserToResizeRows = false;
            grid.MultiSelect = false;
            grid.StandardTab = true;
            grid.EditMode = DataGridViewEditMode.EditOnEnter;
            grid.SelectionMode = DataGridViewSelectionMode.CellSelect;
            grid.AccessibleName = "Ứng dụng và tiến trình đang chạy";
            grid.AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill;
            grid.ColumnHeadersHeightSizeMode = DataGridViewColumnHeadersHeightSizeMode.AutoSize;
            grid.AlternatingRowsDefaultCellStyle.BackColor = Color.FromArgb(247, 250, 254);
            grid.DefaultCellStyle.SelectionBackColor = Blue;
            grid.DefaultCellStyle.SelectionForeColor = Color.White;
            grid.Columns.Add(new DataGridViewCheckBoxColumn { HeaderText = "Chọn", FillWeight = 36, MinimumWidth = 40 });
            Column("Ứng dụng", 136, 90);
            Column("PID", 44, 42);
            Column("CPU", 50, 47);
            Column("RAM", 59, 60);
            Column("Trạng thái", 145, 112);
            grid.CurrentCellDirtyStateChanged += delegate {
                if (grid.IsCurrentCellDirty && grid.CurrentCell is DataGridViewCheckBoxCell)
                    grid.CommitEdit(DataGridViewDataErrorContexts.Commit);
            };
            grid.KeyDown += delegate(object sender, KeyEventArgs e) {
                var cell = grid.CurrentCell as DataGridViewCheckBoxCell;
                if (e.KeyData != Keys.Space || cell == null || cell.ReadOnly || busy) return;
                grid.EndEdit();
                cell.Value = !Equals(cell.Value, true);
                e.SuppressKeyPress = true;
            };
            grid.CellBeginEdit += delegate(object sender, DataGridViewCellCancelEventArgs e) {
                var row = (Row)grid.Rows[e.RowIndex].Tag;
                e.Cancel = rebuilding || busy || row.Target == null;
            };
            grid.CellValueChanged += delegate(object sender, DataGridViewCellEventArgs e) {
                if (rebuilding || e.RowIndex < 0 || e.ColumnIndex != 0) return;
                var cell = grid.Rows[e.RowIndex].Cells[0];
                var row = (Row)grid.Rows[e.RowIndex].Tag;
                bool check = Equals(cell.Value, true);
                if (check && (busy || row.Target == null || (selected.Count == MaxSelected && !selected.Contains(row))))
                {
                    cell.Value = false;
                    state.Text = "Bạn có thể chọn tối đa 5 ứng dụng có thể đóng.";
                    return;
                }
                InvalidateApproval();
                if (check) selected.Add(row); else selected.Remove(row);
                UpdateButtons();
            };
        }

        private void Column(string title, float weight, int minimum)
        {
            grid.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = title, FillWeight = weight, MinimumWidth = minimum,
                SortMode = DataGridViewColumnSortMode.NotSortable, ReadOnly = true });
        }

        internal void InvalidateApproval() { pending = null; }

        internal void LeavePage()
        {
            InvalidateApproval();
            if (!busy) ResetSelection();
        }

        internal void SetBlocked(string message) { state.Text = message; }

        private void ResetSelection()
        {
            InvalidateApproval();
            selected.Clear();
            RenderRows();
        }

        private void UpdateButtons()
        {
            scan.Enabled = !busy;
            close.Enabled = !busy && selected.Count > 0;
            stop.Enabled = busy;
            results.Enabled = !busy && resultText.Length > 0;
            grid.Enabled = search.Enabled = order.Enabled = filter.Enabled = !busy;
            coverage.Text = (coverageText.Length == 0 ? "RAM ứng dụng · Working Set" : coverageText)
                + "  |  " + filter.Text + " · phù hợp " + grid.Rows.Count + "/" + rows.Count + " dòng  |  Đã chọn " + selected.Count + "/" + MaxSelected;
        }

        private void RenderRows()
        {
            rebuilding = true;
            try
            {
                grid.Rows.Clear();
                string term = search.Text.Trim();
                var shown = rows.Where(row => row.Name.IndexOf(term, StringComparison.CurrentCultureIgnoreCase) >= 0
                    || row.Pid.ToString(CultureInfo.InvariantCulture).Contains(term));
                shown = shown.Where(row => filter.SelectedIndex == 1 || (row.Target != null) == (filter.SelectedIndex == 0));
                var sorted = order.SelectedIndex == 2 ? shown.OrderBy(row => row.Name, StringComparer.CurrentCultureIgnoreCase)
                    : shown.OrderByDescending(row => order.SelectedIndex == 1 ? row.Cpu : row.Memory);
                foreach (var row in sorted.ThenBy(row => row.Pid))
                {
                    int i = grid.Rows.Add(selected.Contains(row), row.Name, row.Pid, Percent(row.Cpu),
                        row.Memory.HasValue ? String.Format("{0:N0} MiB", row.Memory / 1048576) : "—", Status(row.Status));
                    var view = grid.Rows[i];
                    view.Tag = row;
                    view.Cells[0].ReadOnly = row.Target == null;
                    if (row.SampleMs.HasValue) view.Cells[3].ToolTipText = String.Format("Mẫu CPU tiến trình · {0:N0} ms", row.SampleMs);
                    view.Cells[4].ToolTipText = "Working Set · RAM vật lý của tiến trình, có thể gồm trang dùng chung";
                    view.Cells[5].ToolTipText = row.Status == "unsupported" ? "Nhiều cửa sổ hoặc thiếu cửa sổ đóng thông thường."
                        : row.Status == "protected" ? "Tài khoản, quyền hoặc chính sách bảo vệ ngăn gửi yêu cầu đóng."
                        : row.Status == "unverified" ? "Chưa xác minh đủ danh tính, quyền hoặc cửa sổ." : Status(row.Status);
                    view.Cells[5].Style.ForeColor = row.Target != null ? Color.DarkGreen : Color.DarkSlateGray;
                }
            }
            finally { rebuilding = false; }
            if (!busy && rows.Count > 0 && filter.SelectedIndex == 0 && !rows.Any(row => row.Target != null))
                state.Text = "Chuyển bộ lọc sang Tất cả hoặc mở một ứng dụng có cửa sổ rồi quét lại.";
            UpdateButtons();
        }

        private async Task Scan(CancellationToken token)
        {
            busy = true;
            rows.Clear();
            resultText = coverageText = "";
            ResetSelection();
            ShowResources(null);
            state.Text = "Đang lấy mẫu CPU, RAM và xác minh cửa sổ…";
            try
            {
                var inventory = await Task.Run(() => ReadInventory(token));
                token.ThrowIfCancellationRequested();
                rows.AddRange(inventory.Rows);
                coverageText = inventory.Coverage;
                ShowResources(inventory.Resources);
                state.Text = rows.Count == 0 ? "Chưa đọc được danh sách tiến trình." : "Chọn ứng dụng bạn muốn đóng.";
            }
            catch (OperationCanceledException) { state.Text = "Đã hủy quét."; }
            finally { busy = false; RenderRows(); }
        }

        private Inventory ReadInventory(CancellationToken token)
        {
            var first = new OptimizerWindows.Survey(null, token);
            var observedWindows = new Dictionary<uint, OptimizerWindows.Identity>();
            foreach (uint pid in first.WindowPids.Take(MaxRows))
            {
                token.ThrowIfCancellationRequested();
                using (var process = OptimizerWindows.Open(pid))
                {
                    var identity = OptimizerWindows.ReadIdentity(process, pid, first.Main(pid));
                    if (identity != null && identity.Main != null) observedWindows.Add(pid, identity);
                }
            }
            var resources = read("inventory", token).Result as IDictionary<string, object>;
            string[] security = Locations(resources);
            var last = new OptimizerWindows.Survey(security, token);
            var inventory = new Inventory { Resources = resources };
            var samples = Map(resources, "inventory");
            var counters = new Dictionary<uint, IDictionary<string, object>>();
            var list = ReadList(samples, "rows");
            if (list != null && list.Count <= MaxRows)
                foreach (var value in list)
                {
                    var fields = value as IDictionary<string, object>;
                    double? pid = Number(fields, "pid");
                    if (pid >= 1 && pid <= UInt32.MaxValue && Math.Floor(pid.Value) == pid)
                        counters[(uint)pid.Value] = fields;
                }
            int withCounters = 0;
            foreach (uint pid in last.WindowPids.Concat(counters.Keys).Concat(last.ProcessPids).Distinct().Take(MaxRows))
            {
                token.ThrowIfCancellationRequested();
                using (var process = OptimizerWindows.Open(pid))
                {
                    var identity = OptimizerWindows.ReadIdentity(process, pid, last.Main(pid));
                    string status = last.Eligibility(pid, process, identity);
                    OptimizerWindows.Identity earlier;
                    bool matchesWindow = observedWindows.TryGetValue(pid, out earlier) && earlier.Matches(identity)
                        && earlier.Main.Matches(identity.Main) && first.Complete;
                    if (status == "eligible" && !matchesWindow) status = "unverified";
                    IDictionary<string, object> sample;
                    counters.TryGetValue(pid, out sample);
                    double? memory = Number(sample, "workingSetBytes");
                    if (memory.HasValue) withCounters++;
                    string name = identity == null ? last.Name(pid) : identity.Name;
                    if (name.Length == 0) name = OptimizerWindows.DisplayName(Field(sample, "name") as string);
                    inventory.Rows.Add(new Row { Name = name, Pid = pid, Status = status, Target = status == "eligible" ? identity : null,
                        Cpu = Number(sample, "cpuPercent"), Memory = memory, SampleMs = Number(sample, "sampleMs") });
                }
            }
            int seen = Math.Max(last.Observed, (int)(Number(samples, "observed") ?? 0));
            inventory.Coverage = String.Format("{0}/{1}{2} mục · {3} có Working Set · tối đa {4}", inventory.Rows.Count,
                seen, last.Complete && !Equals(Field(Map(samples, "coverage"), "sampleLimited"), true) ? "" : "+",
                withCounters, MaxRows);
            if (list == null) inventory.Coverage += " · Thiếu bộ đếm tiến trình";
            if (security == null) inventory.Coverage += " · Chưa xác minh được bảo vệ Windows";
            return inventory;
        }

        private async Task ConfirmAndClose(CancellationToken token)
        {
            if (selected.Count == 0 || selected.Count > MaxSelected || busy) return;
            var targets = rows.Where(selected.Contains).Select(row => row.Target).ToArray();
            if (targets.Length != selected.Count || targets.Any(target => target == null)) return;
            busy = true;
            UpdateButtons();
            try
            {
                var request = new Approval(targets);
                pending = request;
                string names = String.Join("\n", targets.Select(target => target.Name + " · PID " + target.Pid).ToArray());
                var answer = MessageBox.Show(owner,
                    "Gửi yêu cầu đóng thông thường cho các ứng dụng sau?\n\n" + names
                    + "\n\nHãy kiểm tra tài liệu chưa lưu. Nếu ứng dụng hỏi lưu, bạn sẽ tự chọn trong ứng dụng đó.",
                    "Xác nhận đóng ứng dụng", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
                var approved = Consume(request, answer, token);
                if (approved == null)
                {
                    state.Text = "Đã hủy hoặc hết hạn xác nhận.";
                    return;
                }
                selected.Clear();
                resultText = "";
                ResetSelection();
                state.Text = "Đang đo tài nguyên trước khi đóng…";
                string summary = await Task.Run(() => CloseBatch(approved, token));
                state.Text = summary;
            }
            finally { InvalidateApproval(); busy = false; UpdateButtons(); }
        }

        private OptimizerWindows.Identity[] Consume(Approval request, DialogResult answer, CancellationToken token)
        {
            var expected = pending;
            InvalidateApproval();
            return ReferenceEquals(expected, request) && answer == DialogResult.Yes && request.Age.ElapsedMilliseconds <= 45000
                && Visible && !token.IsCancellationRequested ? request.Targets : null;
        }

        private string CloseBatch(OptimizerWindows.Identity[] targets, CancellationToken token)
        {
            var before = read("resources", token).Result as IDictionary<string, object>;
            var security = token.IsCancellationRequested ? null : Locations(read("security", token).Result as IDictionary<string, object>);
            var outcomes = new List<string>();
            int closed = 0;
            foreach (var target in targets)
            {
                string outcome = "cancelled";
                if (!token.IsCancellationRequested)
                {
                    try
                    {
                        Invoke((Action)(() => state.Text = "Đang xử lý " + (outcomes.Count + 1) + "/" + targets.Length + "…"));
                        var survey = new OptimizerWindows.Survey(security, token);
                        long dispatched = DateTime.UtcNow.ToFileTimeUtc();
                        using (var process = OptimizerWindows.Open(target.Pid))
                        {
                            outcome = OptimizerWindows.RequestClose(target, process, survey, token, post =>
                                (string)Invoke(post));
                            if (outcome == "sent") outcome = OptimizerWindows.Observe(target, process, token);
                        }
                        if (outcome == "closed" && !token.IsCancellationRequested
                            && OptimizerWindows.NewInstance(target, dispatched, security, token)) outcome = "restarted";
                    }
                    catch (OperationCanceledException) { if (outcome == "sent") outcome = "sent-cancelled"; }
                }
                if (outcome == "closed" || outcome == "restarted") closed++;
                outcomes.Add(target.Name + " · PID " + target.Pid + " · " + Status(outcome));
                Invoke((Action)(() => {
                    var row = rows.Find(item => ReferenceEquals(item.Target, target));
                    if (row != null) { row.Target = null; row.Status = outcome; }
                }));
            }
            var after = token.IsCancellationRequested ? null : read("resources", token).Result as IDictionary<string, object>;
            string count = String.Format("Đã xác minh {0}/{1} tiến trình đã thoát · {2} mục chưa đóng hoặc bỏ qua.",
                closed, targets.Length, targets.Length - closed);
            string ramChange = Available(before).HasValue && Available(after).HasValue
                ? String.Format("{0:+0.00;-0.00;0.00} GiB", (Available(after) - Available(before)) / 1073741824)
                : "chưa có đủ mẫu";
            Invoke((Action)(() => {
                resultText = count + "\r\n\r\nTrước · " + ResourceLine(before)
                    + "\r\nSau · " + ResourceLine(after)
                    + "\r\nChênh lệch RAM khả dụng quan sát được · " + ramChange
                    + "\r\n\r\n" + String.Join("\r\n", outcomes.ToArray());
                if (token.IsCancellationRequested) resultText += "\r\n\r\nĐã hủy phần còn lại. Windows vẫn có thể xử lý yêu cầu đã gửi.";
                ShowResources(after);
                RenderRows();
            }));
            return count;
        }

        private void ShowResults()
        {
            using (var dialog = new Form { Text = "Kết quả tối ưu", StartPosition = FormStartPosition.CenterParent,
                ClientSize = new Size(590, 340), MinimizeBox = false, MaximizeBox = false, ShowInTaskbar = false,
                Font = Font, AutoScaleMode = AutoScaleMode.Dpi })
            {
                var text = new TextBox { Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical,
                    Dock = DockStyle.Fill, Text = resultText, AccessibleName = "Số liệu trước và sau khi đóng ứng dụng" };
                var dismiss = new Button { Text = "Đóng", DialogResult = DialogResult.OK, Dock = DockStyle.Bottom, Height = 34 };
                dialog.Controls.Add(text);
                dialog.Controls.Add(dismiss);
                dialog.CancelButton = dismiss;
                owner.DuringModal(() => dialog.ShowDialog(owner));
            }
        }

        private void ShowResources(IDictionary<string, object> resource)
        {
            var cpuData = Map(resource, "cpu");
            double? load = Number(cpuData, "utilizationPercent"), available = Available(resource);
            double? total = Number(Map(resource, "memory"), "totalBytes");
            cpu.Text = Percent(load);
            cpuDetail.Text = load.HasValue ? String.Format("Mẫu {0:N0} ms", Number(cpuData, "sampleMs")) : "Chưa có dữ liệu";
            double? used = total - available;
            double? ratio = total > 0 ? used / total * 100 : null;
            ram.Text = Percent(ratio);
            ramDetail.Text = used.HasValue ? GiB(used) + " dùng · " + GiB(available) + " còn" : "Chưa có dữ liệu";
            cpuBar.Value = (int)Math.Round(Math.Max(0, Math.Min(100, load ?? 0)));
            ramBar.Value = (int)Math.Round(Math.Max(0, Math.Min(100, ratio ?? 0)));
        }

        private static string ResourceLine(IDictionary<string, object> resources)
        {
            var data = Map(resources, "cpu");
            double? load = Number(data, "utilizationPercent");
            return (load.HasValue ? String.Format("CPU {0} trong {1:N0} ms", Percent(load), Number(data, "sampleMs")) : "CPU chưa có mẫu")
                + "  |  RAM khả dụng " + GiB(Available(resources));
        }

        private static string Percent(double? value) { return value.HasValue ? String.Format("{0:N1}%", value) : "—"; }
        private static string GiB(double? value) { return value.HasValue ? String.Format("{0:N2} GiB", value / 1073741824) : "chưa có mẫu"; }
        private static double? Available(IDictionary<string, object> resource) { return Number(Map(resource, "memory"), "availableBytes"); }
        private static object Field(IDictionary<string, object> data, string key)
        {
            object value;
            return data != null && data.TryGetValue(key, out value) ? value : null;
        }
        internal static IDictionary<string, object> Map(IDictionary<string, object> data, string key)
        { return Field(data, key) as IDictionary<string, object>; }
        private static IList ReadList(IDictionary<string, object> data, string key) { return Field(data, key) as IList; }
        internal static double? Number(IDictionary<string, object> data, string key)
        {
            object value = Field(data, key);
            if (!(value is int) && !(value is long) && !(value is double) && !(value is decimal)) return null;
            double number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            return Double.IsNaN(number) || Double.IsInfinity(number) || number < 0 ? (double?)null : number;
        }
        private static string[] Locations(IDictionary<string, object> data)
        {
            var values = ReadList(data, "locations");
            if (values == null || values.Count > 128) return null;
            var paths = values.Cast<object>().Select(value => value as string).ToArray();
            return paths.All(path => path != null && Regex.IsMatch(path, @"^[a-zA-Z]:\\[^\x00-\x1f""]+\.exe$")) ? paths : null;
        }

        private static string Status(string status)
        {
            switch (status)
            {
                case "eligible": return "Có thể đóng";
                case "background": return "Chạy nền · chỉ đọc";
                case "system": return "Tiến trình hệ thống";
                case "protected": return "Được bảo vệ";
                case "unsupported": return "Không hỗ trợ đóng";
                case "closed": return "Đã đóng và xác minh";
                case "restarted": return "Tiến trình gốc đã thoát · thấy phiên bản mới";
                case "exited-before": return "Đã thoát trước thao tác";
                case "sent-running": return "Hết thời gian chờ · cửa sổ và tiến trình vẫn chạy";
                case "sent-background": return "Cửa sổ đã ẩn hoặc đóng · tiến trình vẫn chạy nền";
                case "sent-cancelled": return "Đã gửi yêu cầu · đã hủy chờ, chưa xác minh thoát";
                case "changed": return "Danh tính tiến trình hoặc cửa sổ đã đổi";
                case "timeout": return "Hết thời gian · tiến trình chưa thoát";
                case "cancelled": return "Đã hủy";
                default: return "Chưa xác minh được";
            }
        }
    }
}
