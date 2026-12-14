namespace PersonalAgent
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.Drawing;
    using System.Globalization;
    using System.Windows.Forms;

    internal sealed class StoragePage : UserControl
    {
        private readonly Label scope = new Label(), coverage = new Label(), shown = new Label(), limits = new Label();
        private readonly TextBox filter = new TextBox();
        private readonly DataGridView files, directories, categories;
        private readonly ComboBox groupFilter = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
        private readonly Label totals = new Label { AutoSize = true, Dock = DockStyle.Top };
        private static readonly Dictionary<string, string> GroupNames = new Dictionary<string, string> {
            { "model", "Mô hình" }, { "installer", "Bộ cài" }, { "cache", "Bộ nhớ đệm" }, { "source", "Mã nguồn" },
            { "document", "Tài liệu" }, { "image", "Ảnh" }, { "video", "Video" }, { "audio", "Âm thanh" },
            { "archive", "Tệp nén" }, { "unknown", "Chưa xác định" }
        };
        private readonly Button drill = new Button();
        private readonly TabControl tabs = new TabControl();
        private IList fileRows;
        private string resultRoot;

        internal event Action<string> ScopeChosen;

        internal StoragePage()
        {
            AutoSize = true;
            AutoSizeMode = AutoSizeMode.GrowAndShrink;
            Dock = DockStyle.Top;
            AccessibleName = "Báo cáo Dung lượng";
            var layout = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 1, Padding = new Padding(0, 10, 0, 0) };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            foreach (var label in new [] { scope, coverage, limits, shown })
            {
                label.AutoSize = true;
                label.Dock = DockStyle.Top;
                label.Margin = new Padding(0, 0, 0, 6);
            }
            scope.Text = "Chưa có lượt quét.";
            scope.Font = new Font(SystemFonts.MessageBoxFont, FontStyle.Bold);
            scope.Disposed += delegate { scope.Font.Dispose(); };
            limits.Text = "Giới hạn: 50.000 mục · 32 cấp · 4.500 ms. Tối đa 20 hàng tệp.";
            layout.Controls.Add(scope);
            layout.Controls.Add(coverage);
            layout.Controls.Add(limits);
            layout.Controls.Add(totals);

            var selection = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true, WrapContents = true };
            selection.Controls.Add(new Label { AutoSize = true, Text = "Lọc các hàng tệp trả về", Padding = new Padding(0, 5, 3, 0) });
            filter.AccessibleName = "Lọc các hàng tệp trả về";
            filter.Width = 220;
            filter.TextChanged += delegate { BindFiles(); };
            selection.Controls.Add(filter);
            selection.Controls.Add(new Label { Text = "Nhóm tệp", AutoSize = true, Padding = new Padding(0, 5, 3, 0) });
            groupFilter.AccessibleName = "Lọc hàng tệp theo nhóm";
            groupFilter.Items.Add("Tất cả");
            foreach (var label in GroupNames.Values) groupFilter.Items.Add(label);
            groupFilter.SelectedIndex = 0;
            groupFilter.SelectedIndexChanged += delegate { BindFiles(); };
            selection.Controls.Add(groupFilter);
            layout.Controls.Add(selection);
            layout.Controls.Add(shown);

            files = Grid("Bảng tệp lớn đã xác minh", "Tệp trong phạm vi đã chọn");
            AddNumericColumn(files, "Kích thước logic (byte)");
            AddNumericColumn(files, "Cấp phát (byte)");
            files.Columns.Add("category", "Nhóm theo metadata");
            directories = Grid("Bảng thư mục con đã xác minh", "Thư mục con");
            AddNumericColumn(directories, "Tệp đã xác minh");
            AddNumericColumn(directories, "Kích thước logic (byte)");
            AddAllocationColumns(directories);
            directories.Columns.Add("status", "Phạm vi đã duyệt");
            categories = Grid("Phân loại tệp theo metadata", "Nhóm tệp");
            AddNumericColumn(categories, "Tệp đã xác minh");
            AddNumericColumn(categories, "Kích thước logic (byte)");
            AddAllocationColumns(categories);
            directories.SelectionChanged += delegate { UpdateDrill(); };
            var fileTab = new TabPage("Tệp lớn");
            var directoryTab = new TabPage("Thư mục con");
            fileTab.Controls.Add(files);
            directoryTab.Controls.Add(directories);
            tabs.Dock = DockStyle.Top;
            tabs.Height = 280;
            tabs.TabPages.Add(fileTab);
            tabs.TabPages.Add(directoryTab);
            var groupTab = new TabPage("Phân loại");
            groupTab.Controls.Add(categories);
            tabs.TabPages.Add(groupTab);
            tabs.SelectedIndexChanged += delegate { UpdateDrill(); };
            layout.Controls.Add(tabs);
            drill.Text = "Chọn làm phạm vi";
            drill.AutoSize = true;
            drill.Enabled = false;
            drill.Click += delegate {
                var picked = directories.CurrentRow;
                var chosen = ScopeChosen;
                if (picked == null || chosen == null || resultRoot == null) return;
                var leaf = picked.Cells[0].Value as string;
                if (StoragePolicy.SafeComponent(leaf) && !StoragePolicy.Sensitive(leaf))
                    chosen(resultRoot.TrimEnd('\\') + "\\" + leaf);
            };
            layout.Controls.Add(drill);
            Controls.Add(layout);
        }

        private static DataGridView Grid(string accessible, string path)
        {
            var grid = new DataGridView { AccessibleName = accessible, Dock = DockStyle.Fill, ReadOnly = true,
                AllowUserToAddRows = false, AllowUserToDeleteRows = false, AllowUserToResizeRows = false,
                AutoGenerateColumns = false, BackgroundColor = Color.White, BorderStyle = BorderStyle.FixedSingle,
                RowHeadersVisible = false, MultiSelect = false, SelectionMode = DataGridViewSelectionMode.FullRowSelect };
            grid.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = path, MinimumWidth = 160,
                AutoSizeMode = DataGridViewAutoSizeColumnMode.Fill, SortMode = DataGridViewColumnSortMode.Automatic });
            grid.AlternatingRowsDefaultCellStyle.BackColor = Color.FromArgb(245, 248, 251);
            return grid;
        }

        private static void AddNumericColumn(DataGridView grid, string title)
        {
            grid.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = title, Width = 145, MinimumWidth = 96,
                ValueType = typeof(long), SortMode = DataGridViewColumnSortMode.Automatic,
                DefaultCellStyle = new DataGridViewCellStyle { Format = "N0", NullValue = "Chưa xác minh",
                    Alignment = DataGridViewContentAlignment.MiddleRight } });
        }

        private static void AddAllocationColumns(DataGridView grid)
        {
            AddNumericColumn(grid, "Cấp phát (byte)");
            AddNumericColumn(grid, "Cấp phát đã xác minh (byte)");
            AddNumericColumn(grid, "Tệp chưa rõ cấp phát");
        }

        private void UpdateDrill()
        { drill.Enabled = tabs.SelectedIndex == 1 && directories.CurrentRow != null && resultRoot != null; }

        private static string Count(IDictionary<string, object> row, string key)
        { return ((int)row[key]).ToString("N0", CultureInfo.CurrentCulture); }

        private static long? Bytes(object value)
        { return value == null ? (long?)null : Int64.Parse((string)value, CultureInfo.InvariantCulture); }

        private static string SampleTime(object at)
        {
            var value = DateTimeOffset.Parse((string)at, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal);
            return value.ToLocalTime().ToString("HH:mm:ss", CultureInfo.CurrentCulture);
        }

        private void BindFiles()
        {
            files.Rows.Clear();
            if (fileRows == null) return;
            foreach (IDictionary<string, object> row in fileRows)
            {
                var path = (string)row["path"];
                if (filter.Text.Length != 0 && path.IndexOf(filter.Text, StringComparison.OrdinalIgnoreCase) < 0) continue;
                string group = GroupNames[(string)row["category"]];
                if (groupFilter.SelectedIndex > 0 && !Object.Equals(groupFilter.SelectedItem, group)) continue;
                files.Rows.Add(path, Bytes(row["logicalBytes"]), Bytes(row["allocatedBytes"]), group);
            }
            shown.Text = String.Format(CultureInfo.CurrentCulture, "Đang hiển thị {0:N0}/{1:N0} hàng tệp đã trả về.", files.Rows.Count, fileRows.Count);
        }

        internal void Present(Dictionary<string, object> report)
        {
            var selected = (IDictionary<string, object>)report["scope"];
            var count = (IDictionary<string, object>)report["coverage"];
            var bounds = (IDictionary<string, object>)report["limits"];
            var buckets = (IDictionary<string, object>)report["directories"];
            var omitted = (IDictionary<string, object>)buckets["omitted"];
            string threshold = selected["thresholdBytes"] == null ? "top mặc định"
                : "> " + Bytes(selected["thresholdBytes"]).Value.ToString("N0") + " byte logic";
            resultRoot = (string)selected["localRoot"];
            scope.Text = "Kết quả: " + resultRoot + " · " + threshold
                + " · Mẫu " + SampleTime(report["observedThroughUtc"]) + " · Xong " + SampleTime(report["finishedAtUtc"]);
            int skipped = (int)count["skippedSensitive"] + (int)count["skippedLinks"] + (int)count["skippedNames"]
                + (int)count["skippedOtherVolume"] + (int)count["skippedHardLinks"] + (int)count["skippedCloud"];
            coverage.Text = "Đã duyệt " + Count(count, "visitedEntries") + " mục · Đủ điều kiện "
                + Count(count, "eligibleFiles") + " tệp · Khớp ngưỡng " + Count(count, "matchedFiles")
                + " · Bỏ qua " + skipped.ToString("N0") + " · Không đọc được "
                + Count(count, "unreadable") + " · Mất xác minh " + Count(count, "invalidatedEntries");
            limits.Text = "Giới hạn: " + Count(bounds, "entries") + " mục · " + Count(bounds, "depth")
                + " cấp · " + Count(bounds, "scanMs") + " ms.";
            if ((int)count["matchedFiles"] > (int)count["displayedFiles"])
                limits.Text += " Bảng chỉ giữ " + Count(count, "displayedFiles") + " hàng đầu.";
            if ((int)omitted["fileCount"] > 0)
                limits.Text += " Còn " + Count(omitted, "fileCount") + " tệp thuộc thư mục ngoài bảng.";
            foreach (string code in (IList)report["limitations"])
                limits.Text += " " + Reason(code) + ".";
            var measures = (IDictionary<string, object>)report["measurements"];
            var direct = (IDictionary<string, object>)buckets["directFiles"];
            totals.Text = "Logic: " + Bytes(measures["logicalBytes"]).Value.ToString("N0") + " byte · Cấp phát: "
                + (Bytes(measures["allocatedBytes"]).HasValue ? Bytes(measures["allocatedBytes"]).Value.ToString("N0") + " byte" : "Chưa xác minh")
                + " · Đã xác minh: " + Bytes(measures["allocatedKnownBytes"]).Value.ToString("N0") + " byte · Chưa rõ: "
                + Count(measures, "allocationUnknownFiles") + " tệp · Tại gốc: " + Count(direct, "fileCount") + " tệp";
            categories.Rows.Clear();
            foreach (IDictionary<string, object> row in (IList)report["categories"])
            {
                var group = (IDictionary<string, object>)row["measurements"];
                categories.Rows.Add(GroupNames[(string)row["category"]], (long)(int)group["fileCount"], Bytes(group["logicalBytes"]),
                    Bytes(group["allocatedBytes"]), Bytes(group["allocatedKnownBytes"]), (long)(int)group["allocationUnknownFiles"]);
            }
            fileRows = (IList)report["files"];
            BindFiles();
            directories.Rows.Clear();
            foreach (IDictionary<string, object> row in (IList)buckets["rows"])
            {
                var total = (IDictionary<string, object>)row["measurements"];
                directories.Rows.Add(row["path"], (long)(int)total["fileCount"], Bytes(total["logicalBytes"]),
                    Bytes(total["allocatedBytes"]), Bytes(total["allocatedKnownBytes"]), (long)(int)total["allocationUnknownFiles"],
                    Object.Equals(row["status"], "partial") ? "Một phần" : "Hoàn tất");
            }
            UpdateDrill();
        }

        internal static string Reason(string code)
        {
            switch (code)
            {
                case "entry-limit": return "Chạm trần số mục";
                case "time-limit": return "Hết thời gian quét";
                case "depth-limit": return "Chạm trần độ sâu";
                case "output-limit": return "Chạm giới hạn dữ liệu";
                case "allocation-unknown": return "Một số tệp chưa rõ cấp phát";
                case "unreadable": return "Có mục không đọc được";
                case "branch-changed": return "Có nhánh thay đổi";
                case "root-changed": return "Phạm vi đã thay đổi";
                case "sensitive-scope": return "Phạm vi nhạy cảm";
                case "unsupported-volume": return "Ổ đĩa không được hỗ trợ";
                case "invalid-scope": return "Phạm vi không hợp lệ";
                case "cancelled": return "Đã hủy lượt quét";
                case "cleanup-unverified": return "Chưa xác minh thu hồi tác vụ";
                case "io-error": return "Có lỗi đọc khi duyệt thư mục";
                case "invalid-result": return "Báo cáo chưa được xác minh";
                case "worker-timeout": return "Worker hết thời gian";
                case "clock-skew": return "Đồng hồ thay đổi trong lượt";
                default: return "Chưa xác minh đủ dữ liệu";
            }
        }
    }
}
