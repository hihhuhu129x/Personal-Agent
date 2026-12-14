namespace PersonalAgent
{
    using System.Linq;

    internal sealed class CleanerPage : UserControl
    {
        private readonly CleanerWindows windows;
        private readonly Func<Func<CancellationToken,Task>,Task> foreground;
        private readonly Action cancel;
        private readonly Button scan = new Button(), stop = new Button(), clean = new Button();
        private readonly Label amount = new Label(), status = new Label(), scope = new Label(), free = new Label();
        private readonly FlowLayoutPanel groups = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, WrapContents = true };
        private readonly DataGridView files = new DataGridView {
            Dock = DockStyle.Fill, BackgroundColor = Color.White, BorderStyle = BorderStyle.None,
            AllowUserToAddRows = false, AllowUserToDeleteRows = false, RowHeadersVisible = false,
            MultiSelect = false, SelectionMode = DataGridViewSelectionMode.FullRowSelect, MinimumSize = new Size(0,120)
        };
        private readonly System.Windows.Forms.Timer expiry = new System.Windows.Forms.Timer { Interval = CleanerWindows.PreviewLifetimeMs };
        private readonly HashSet<string> selected = new HashSet<string>(StringComparer.Ordinal);
        private CleanerWindows.Preview preview;
        private bool busy, presenting, confirming, cleaning;
        private int generation, revision;

        internal CleanerPage(CleanerWindows windows, Func<Func<CancellationToken,Task>,Task> foreground, Action cancel)
        {
            this.windows = windows;
            this.foreground = foreground;
            this.cancel = cancel;
            Dock = DockStyle.Fill;
            BackColor = Color.FromArgb(240,244,249);
            ForeColor = Color.FromArgb(23,35,53);
            var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(20), RowCount = 9,
                ColumnCount = 1, AutoScroll = true };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent,100));
            for (int i = 0; i < 9; i++) layout.RowStyles.Add(new RowStyle(i == 7 ? SizeType.Percent : SizeType.AutoSize, i == 7 ? 100 : 0));
            var title = new Label { Text = "Dọn dẹp máy tính", AutoSize = true, Font = new Font("Segoe UI",20,FontStyle.Bold) };
            title.Disposed += delegate { title.Font.Dispose(); };
            layout.Controls.Add(title,0,0);
            layout.Controls.Add(scope,0,1);
            var actions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, WrapContents = true };
            scan.Text = "&Quét an toàn";
            stop.Text = "&Hủy";
            clean.Text = "&Dọn mục đã chọn";
            foreach (var button in new[] { scan, stop, clean })
            {
                button.AutoSize = true;
                button.Padding = new Padding(6,3,6,3);
                actions.Controls.Add(button);
            }
            scan.BackColor = Color.FromArgb(18,86,173);
            scan.ForeColor = Color.White;
            layout.Controls.Add(actions,0,2);
            layout.Controls.Add(amount,0,3);
            layout.Controls.Add(free,0,4);
            layout.Controls.Add(status,0,5);
            layout.Controls.Add(groups,0,6);
            layout.Controls.Add(files,0,7);
            layout.Controls.Add(new Label { AutoSize = true, Text = "Tệp đã dọn bị xóa vĩnh viễn." },0,8);
            foreach (var label in new[] { amount, free, status, scope })
            {
                label.AutoSize = true;
                label.Dock = DockStyle.Top;
                label.Padding = new Padding(0,3,0,3);
            }

            files.AccessibleName = "Tệp tạm đủ điều kiện";
            files.AlternatingRowsDefaultCellStyle.BackColor = Color.FromArgb(248,250,253);
            files.Columns.Add(new DataGridViewCheckBoxColumn { HeaderText = "Chọn", Width = 55 });
            files.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = "Nhóm", Width = 75, ReadOnly = true });
            files.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = "Tệp", AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill, ReadOnly = true });
            files.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = "Kích thước logic (byte)", Width = 160,
                ValueType = typeof(long), ReadOnly = true, DefaultCellStyle = new DataGridViewCellStyle { Format = "N0" } });
            files.CurrentCellDirtyStateChanged += delegate {
                if (files.IsCurrentCellDirty && files.CurrentCell is DataGridViewCheckBoxCell)
                    files.CommitEdit(DataGridViewDataErrorContexts.Commit);
            };
            files.CellValueChanged += SelectionChanged;
            foreach (string group in new[] { ".tmp", ".temp" })
            {
                var toggle = new CheckBox { Tag = group, Text = group, AutoSize = true };
                toggle.CheckStateChanged += GroupChanged;
                groups.Controls.Add(toggle);
            }
            Controls.Add(layout);
            scan.Click += async delegate { await OnUiThread(ScanOnUiThread); };
            clean.Click += async delegate { await OnUiThread(CleanOnUiThread); };
            stop.Click += delegate {
                bool waiting = busy;
                if (!cleaning) InvalidatePreview();
                cancel();
                status.Text = waiting ? (cleaning ? "Đang hủy lượt dọn…" : "Đang hủy lượt quét…") : "Đã bỏ bản xem trước.";
            };
            expiry.Tick += delegate {
                InvalidatePreview();
                status.Text = "Bản xem trước hết hạn. Hãy quét lại.";
            };
            InvalidatePreview();
        }

        internal void InvalidatePreview()
        {
            generation++;
            ClearPreview();
        }

        private void ClearPreview()
        {
            expiry.Stop();
            if (preview != null) preview.Dispose();
            preview = null;
            selected.Clear();
            files.Rows.Clear();
            scope.Text = "Preset an toàn · LocalAppData\\Temp · .tmp và .temp · ngày tạo và sửa cách đây ít nhất 7 ngày";
            free.Text = "";
            UpdateSelection();
            RefreshButtons();
        }

        internal void LeavePage()
        {
            InvalidatePreview();
            status.Text = "Bấm Quét an toàn để xem trước.";
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                expiry.Dispose();
                if (preview != null) preview.Dispose();
            }
            base.Dispose(disposing);
        }

        internal void SetBlocked(string message) { status.Text = message; }

        private void RefreshButtons()
        {
            scan.Enabled = !busy && !confirming;
            stop.Enabled = !confirming && (busy || preview != null);
            clean.Enabled = !busy && !confirming && preview != null && selected.Count > 0 &&
                preview.Age.ElapsedMilliseconds < CleanerWindows.PreviewLifetimeMs;
        }

        private void SelectionChanged(object sender, DataGridViewCellEventArgs e)
        {
            if (presenting || preview == null || e.ColumnIndex != 0 || e.RowIndex < 0) return;
            var row = files.Rows[e.RowIndex];
            var item = (CleanerWindows.PreviewItem)row.Tag;
            if (Equals(row.Cells[0].Value,true)) selected.Add(item.Id);
            else selected.Remove(item.Id);
            revision++;
            UpdateSelection();
        }

        private void GroupChanged(object sender, EventArgs e)
        {
            if (presenting || preview == null) return;
            var toggle = (CheckBox)sender;
            bool include = toggle.CheckState == CheckState.Checked;
            presenting = true;
            try
            {
                foreach (DataGridViewRow row in files.Rows)
                {
                    var item = (CleanerWindows.PreviewItem)row.Tag;
                    if (!Equals(item.Group,toggle.Tag)) continue;
                    if (include) selected.Add(item.Id);
                    else selected.Remove(item.Id);
                    row.Cells[0].Value = include;
                }
            }
            finally { presenting = false; }
            revision++;
            UpdateSelection();
        }

        private void UpdateSelection()
        {
            var items = preview == null ? Enumerable.Empty<CleanerWindows.PreviewItem>() : preview.Items;
            amount.Text = preview == null ? "Chưa có bản xem trước" : String.Format(
                "Đã chọn {0:N0}/{1:N0} tệp · {2:N0} byte logic · Ước tính có thể giải phóng chưa xác minh",
                selected.Count, preview.Items.Count, items.Where(item=>selected.Contains(item.Id)).Sum(item=>item.LogicalBytes));
            presenting = true;
            try
            {
                foreach (CheckBox toggle in groups.Controls)
                {
                    var members = items.Where(item=>Equals(item.Group,toggle.Tag)).ToList();
                    int count = members.Count(item=>selected.Contains(item.Id));
                    toggle.Enabled = members.Count > 0;
                    toggle.CheckState = count == 0 ? CheckState.Unchecked :
                        count == members.Count ? CheckState.Checked : CheckState.Indeterminate;
                    toggle.Text = String.Format("{0} · {1:N0}/{2:N0} tệp · {3:N0} byte logic đã chọn",
                        toggle.Tag, count, members.Count, members.Where(item=>selected.Contains(item.Id)).Sum(item=>item.LogicalBytes));
                }
            }
            finally { presenting = false; }
            RefreshButtons();
        }

        private void Present(CleanerWindows.Preview found)
        {
            preview = found;
            presenting = true;
            try
            {
                foreach (var item in preview.Items)
                {
                    selected.Add(item.Id);
                    files.Rows[files.Rows.Add(true,item.Group,item.Name,item.LogicalBytes)].Tag = item;
                }
            }
            finally { presenting = false; }
            UpdateSelection();
            scope.Text = "Phạm vi · " + found.Scope + " · " + found.MeasuredUtc.ToLocalTime().ToString("G");
            free.Text = "Khả dụng tại lúc quét · " + (found.Available.HasValue ? found.Available.Value.ToString("N0") + " byte" : "chưa đo được");
            status.Text = String.Format("{0} · {1:N0} mục đã duyệt · {2:N0} đủ điều kiện · {3:N0} bỏ qua",
                found.Limit == null ? "Hoàn tất trong phạm vi đã chọn" : "Một phần · " + found.Limit,
                found.Seen, found.Items.Count, found.Skips.Values.Sum());
            status.Text += " · Giới hạn 5.000 mục, 1.000 tệp, 15 giây";
            if (found.Skips.Count > 0)
                status.Text += Environment.NewLine + String.Join(" · ",found.Skips.Select(pair=>pair.Key + " " + pair.Value));
            expiry.Start();
        }

        private Task OnUiThread(Func<Task> action)
        {
            var previous = SynchronizationContext.Current;
            if (previous is WindowsFormsSynchronizationContext) return action();
            SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
            try { return action(); }
            finally { SynchronizationContext.SetSynchronizationContext(previous); }
        }

        private async Task ScanOnUiThread()
        {
            if (busy || confirming) return;
            InvalidatePreview();
            int version = generation;
            busy = true;
            RefreshButtons();
            status.Text = "Đang chờ lượt quét…";
            bool dispatched = false;
            try
            {
                await foreground(async token => {
                    if (version != generation || token.IsCancellationRequested) return;
                    dispatched = true;
                    status.Text = "Đang quét thư mục tạm…";
                    try
                    {
                        var found = await Task.Run(() => windows.ReadPreview(token));
                        if (version == generation && !token.IsCancellationRequested && !IsDisposed &&
                            found.Age.ElapsedMilliseconds < CleanerWindows.PreviewLifetimeMs) Present(found);
                        else
                        {
                            found.Dispose();
                            if (version == generation && !IsDisposed) status.Text = "Bản xem trước đã hết hiệu lực.";
                        }
                    }
                    catch (OperationCanceledException) { }
                });
                if (!IsDisposed && !dispatched && version == generation && status.Text == "Đang chờ lượt quét…")
                    status.Text = "Chưa thể bắt đầu lượt quét.";
            }
            finally
            {
                busy = false;
                if (!IsDisposed)
                {
                    if (status.Text == "Đang hủy lượt quét…" || status.Text == "Đang quét thư mục tạm…" && preview == null)
                        status.Text = "Đã hủy lượt quét.";
                    RefreshButtons();
                }
            }
        }

        private async Task CleanOnUiThread()
        {
            if (!clean.Enabled || busy || confirming || preview == null) return;
            var owner = FindForm() as AgentWindow;
            if (owner == null) return;
            var candidate = preview;
            int version = generation, selection = revision;
            var ids = selected.ToArray();
            long bytes = candidate.Items.Where(item=>selected.Contains(item.Id)).Sum(item=>item.LogicalBytes);
            confirming = true;
            RefreshButtons();
            DialogResult answer;
            try { answer = owner.DuringModal(() => Confirm(owner,candidate,ids.Length,bytes)); }
            finally
            {
                confirming = false;
                if (!IsDisposed) RefreshButtons();
            }
            if (IsDisposed || answer != DialogResult.OK || preview != candidate ||
                version != generation || selection != revision ||
                candidate.Age.ElapsedMilliseconds >= CleanerWindows.PreviewLifetimeMs) return;

            var grant = new CleanerWindows.Grant(candidate,ids,version,selection);
            preview = null; // Ownership transfers to this operation before the view is reset.
            busy = cleaning = true;
            ClearPreview();
            status.Text = "Đang chờ lượt dọn…";
            try
            {
                await foreground(async token => {
                    using (candidate)
                    {
                        if (version != generation || selection != revision || token.IsCancellationRequested) return;
                        status.Text = "Đang dọn các mục đã xác nhận…";
                        var result = await Task.Run(() => windows.Execute(grant,version,selection,token));
                        if (version == generation && !IsDisposed)
                        {
                            PresentResult(candidate,result);
                        }
                    }
                });
            }
            finally
            {
                candidate.Dispose();
                busy = cleaning = false;
                if (!IsDisposed)
                {
                    if (status.Text == "Đang chờ lượt dọn…") status.Text = "Chưa thể bắt đầu lượt dọn.";
                    RefreshButtons();
                }
            }
        }

        private void PresentResult(CleanerWindows.Preview snapshot, CleanerWindows.Result result)
        {
            scope.Text = "Phạm vi lượt dọn · " + snapshot.Scope;
            amount.Text = String.Format("Đã xóa có xác minh {0:N0} tệp · {1:N0} byte logic",result.Deleted,result.Bytes);
            status.Text = String.Format("Bỏ qua {0:N0} · Chưa xử lý {1:N0} · Kết quả chưa xác minh {2:N0}",
                result.Skipped,result.NotProcessed,result.Unknown);
            if (result.StopReason != null) status.Text += " · " + result.StopReason;
            if (result.Skips.Count > 0)
                status.Text += Environment.NewLine + String.Join(" · ",result.Skips.Select(pair=>pair.Key + " " + pair.Value));
            free.Text = "Khả dụng trước: " + ShowSample(result.BeforeSample) + " · Sau: " + ShowSample(result.AfterSample)
                + Environment.NewLine + "Chênh lệch khả dụng quan sát: "
                + (result.Delta.HasValue ? result.Delta.Value.ToString("+0;-0;0") + " byte" : "chưa xác minh")
                + " · Có thể chịu ảnh hưởng từ tác vụ khác.";
        }

        private static string ShowSample(CleanerWindows.SpaceSample sample)
        {
            return sample == null ? "chưa đo được" : sample.Available.ToString("N0") + " byte lúc " + sample.Utc.ToLocalTime().ToString("G");
        }

        private static DialogResult Confirm(AgentWindow owner, CleanerWindows.Preview candidate, int count, long bytes)
        {
            using (var dialog = new Form { Name = "CleanerConfirmation", Text = "Xác nhận dọn tệp tạm",
                StartPosition = FormStartPosition.CenterParent, FormBorderStyle = FormBorderStyle.FixedDialog,
                AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink, MinimizeBox = false, MaximizeBox = false,
                ShowInTaskbar = false })
            {
                var message = new Label { AutoSize = true, MaximumSize = new Size(500,0), Padding = new Padding(12),
                    Text = String.Format("Phạm vi: {0}\\n{1:N0} tệp đã chọn · {2:N0} byte logic\\nTệp được xóa vĩnh viễn.",
                        candidate.Scope,count,bytes) };
                if (candidate.Limit != null) message.Text += "\\nBản xem trước một phần. Chỉ dọn các mục đã chọn trong danh sách.";
                var confirm = new Button { Name = "confirmCleanup", Text = "&Xóa vĩnh viễn", AutoSize = true, DialogResult = DialogResult.OK };
                var back = new Button { Text = "&Quay lại", AutoSize = true, DialogResult = DialogResult.Cancel };
                var actions = new FlowLayoutPanel { AutoSize = true };
                actions.Controls.Add(back);
                actions.Controls.Add(confirm);
                var panel = new FlowLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                    FlowDirection = FlowDirection.TopDown, WrapContents = false, Dock = DockStyle.Fill };
                panel.Controls.Add(message);
                panel.Controls.Add(actions);
                dialog.Controls.Add(panel);
                dialog.AcceptButton = dialog.CancelButton = back;
                dialog.Shown += delegate { back.Focus(); };
                return dialog.ShowDialog(owner);
            }
        }
    }
}
