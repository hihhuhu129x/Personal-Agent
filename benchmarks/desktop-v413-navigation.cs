namespace PersonalAgent
{
    using System.Linq;
    using System.Reflection;

    public static class NavigationProbe
    {
        private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
        private static readonly string[] Menu = { "Tổng quan", "Trợ lý AI", "Tối ưu máy tính", "Dọn dẹp", "Dung lượng", "Công cụ khác" };
        private static readonly string[] Sections = { "overview", "ask", "optimizer", "cleaner", "capacity", "tools" };
        private static readonly string[] OptimizerLinks = { "diagnose", "processes", "checkup" };
        private static readonly string[] CapacityLinks = { "large-files", "folder-usage" };
        private static readonly string[] OtherLinks = { "memory-list", "knowledge", "task-list", "apps", "startup", "repository-review",
            "repository-plan", "trusted-clone", "automation", "file-backup", "status" };

        private static T Field<T>(object target, string name)
        { return (T)target.GetType().GetField(name, Private).GetValue(target); }

        private static void Require(bool condition, string assertion)
        { if (!condition) throw new InvalidOperationException(assertion); }

        private static string Operation(AgentWindow window)
        {
            var page = typeof(AgentWindow).GetProperty("Current", Private).GetValue(window, null);
            return (string)page.GetType().GetField("Operation").GetValue(page);
        }

        private static void Ready(AgentWindow window)
        {
            var clock = Stopwatch.StartNew();
            while (Field<bool>(window, "foregroundIntent") || Field<CancellationTokenSource>(window, "active") != null)
            {
                Application.DoEvents();
                if (clock.ElapsedMilliseconds > 20000) throw new TimeoutException(Operation(window));
                Thread.Sleep(10);
            }
            Application.DoEvents();
        }

        private static void Sidebar(AgentWindow window, string id)
        {
            var nav = Field<ListBox>(window, "nav");
            nav.SelectedIndex = Array.IndexOf(Sections, id);
            Ready(window);
            Require(Operation(window) == id, "sidebar route " + id);
        }

        private static Button Link(AgentWindow window, string id)
        { return Field<List<Button>>(window, "navigationLinks").Single(button => button.Visible && Equals(button.Tag, id)); }

        private static void Follow(AgentWindow window, string id)
        {
            var previous = Operation(window);
            var link = Link(window, id);
            Require(link.CanSelect, String.Format("link selectable from {0} to {1}: enabled={2}, parentEnabled={3}, navEnabled={4}, busy={5}, modal={6}, closing={7}",
                previous, id, link.Enabled, link.Parent.Enabled, Field<ListBox>(window, "nav").Enabled,
                Field<bool>(window, "foregroundIntent"), Field<int>(window, "modalDepth"), Field<bool>(window, "routineClosing")));
            link.PerformClick();
            Ready(window);
            Require(Operation(window) == id, "link route " + previous + " → " + id + " ended on " + Operation(window));
        }

        private static void CheckGroup(AgentWindow window, string section, string[] ids)
        {
            Sidebar(window, section);
            foreach (var id in ids)
            {
                Follow(window, id);
                Require(Field<ListBox>(window, "nav").SelectedIndex == Array.IndexOf(Sections, section), "section selected for " + id);
                Follow(window, section);
            }
        }

        private static void CheckGuards(AgentWindow window)
        {
            var nav = Field<ListBox>(window, "nav");
            var cleaner = Link(window, "cleaner");
            var refresh = Field<Button>(window, "refreshResources");
            Func<Task> foreground = async () => {
                await Task.Yield();
                Require(!nav.Enabled && !cleaner.Enabled && !refresh.Enabled, "foreground disables all navigation and refresh");
                nav.SelectedIndex = 1;
                cleaner.PerformClick();
                refresh.PerformClick();
                Require(Operation(window) == "overview" && nav.SelectedIndex == 0, "foreground ignores programmatic sidebar and clicks");
            };
            var task = (Task)typeof(AgentWindow).GetMethod("RunForeground", Private).Invoke(window, new object[] { foreground });
            Ready(window);
            task.GetAwaiter().GetResult();
            window.DuringModal(() => {
                Require(!nav.Enabled && !cleaner.Enabled && !refresh.Enabled, "modal disables all navigation and refresh");
                nav.SelectedIndex = 1;
                cleaner.PerformClick();
                refresh.PerformClick();
                Require(Operation(window) == "overview" && nav.SelectedIndex == 0, "modal ignores programmatic sidebar and clicks");
                return 0;
            });
            Require(nav.Enabled && cleaner.Enabled && refresh.Enabled, "controls unlock after modal and foreground");
        }

        private static void CheckStorage(AgentWindow window, string root)
        {
            var scope = Path.Combine(root, "projects", "v413-storage-" + Guid.NewGuid().ToString("N"));
            var nested = Path.Combine(scope, "nested");
            var small = Path.Combine(scope, "sample-a.dat");
            var large = Path.Combine(nested, "sample-b.dat");
            Directory.CreateDirectory(nested);
            try
            {
                File.WriteAllBytes(small, new byte[300]);
                File.WriteAllBytes(large, new byte[1200]);
                var input = Field<TextBox>(window, "input");
                var report = Field<RichTextBox>(window, "report");
                var run = Field<Button>(window, "run");
                Sidebar(window, "capacity");
                foreach (var id in CapacityLinks)
                {
                    Follow(window, id);
                    Require(report.TextLength == 0, "opening storage detail does not scan " + id);
                    input.Text = scope;
                    run.PerformClick(); Ready(window);
                    Require(report.Text.Contains("sample-b.dat") && report.Text.Contains("sample-a.dat")
                        && new FileInfo(small).Length == 300 && new FileInfo(large).Length == 1200, "storage reads scoped fixture " + id);
                    Follow(window, "capacity");
                }
            }
            finally
            {
                File.Delete(large);
                File.Delete(small);
                Directory.Delete(nested);
                Directory.Delete(scope);
            }
        }

        private static IEnumerable<Control> Descendants(Control root)
        {
            foreach (Control child in root.Controls)
            {
                yield return child;
                foreach (var nested in Descendants(child)) yield return nested;
            }
        }

        private static void Layout(AgentWindow window, float factor)
        {
            var oldSize = window.MinimumSize;
            var nav = Field<ListBox>(window, "nav");
            var rowHeight = nav.ItemHeight;
            var fonts = Descendants(window).ToDictionary(control => control, control => control.Font);
            var scaled = new List<Font>();
            if (factor != 1)
            {
                window.Scale(new SizeF(factor, factor));
                nav.ItemHeight = (int)Math.Round(rowHeight * factor);
                foreach (var entry in fonts)
                {
                    var font = new Font(entry.Value.FontFamily, entry.Value.Size * factor, entry.Value.Style);
                    scaled.Add(font);
                    entry.Key.Font = font;
                }
            }
            var pixels = new Size((int)Math.Round(oldSize.Width * factor), (int)Math.Round(oldSize.Height * factor));
            window.MinimumSize = window.Size = pixels;
            Application.DoEvents();
            Require(nav.ClientSize.Height >= nav.ItemHeight * Menu.Length, "all sidebar items fit at " + factor);
            foreach (var id in new[] { "cleaner", "optimizer", "capacity", "memory-list", "task-list" })
            {
                var link = Link(window, id);
                Require(link.Parent.ClientRectangle.Contains(link.Bounds) && link.CanSelect, "dashboard keyboard target fits at " + factor + " " + id);
            }
            Follow(window, "capacity");
            foreach (var id in CapacityLinks) Require(Link(window, id).CanSelect, "storage option at " + factor + " " + id);
            Follow(window, "folder-usage");
            var browse = Field<Button>(window, "browse");
            Require(browse.CanSelect && browse.Parent.ClientRectangle.Contains(browse.Bounds), "folder picker at " + factor);
            Sidebar(window, "tools");
            foreach (var id in OtherLinks) Require(Link(window, id).CanSelect, "group option at " + factor + " " + id);
            window.Close();
            foreach (var font in scaled) font.Dispose();
        }

        public static void Run(string root, string node, string evidence)
        {
            Application.EnableVisualStyles();
            using (var window = new AgentWindow(root, node))
            {
                window.Show(); Application.DoEvents();
                var nav = Field<ListBox>(window, "nav");
                Require(window.Text == "Personal Agent 4.1.3" && Operation(window) == "overview", "dashboard launch and version");
                Require(nav.Items.Cast<object>().Select(item => item.ToString()).SequenceEqual(Menu), "six Vietnamese sidebar items");
                Require(Field<Label>(window, "cpuValue").Text == "—" && Field<Label>(window, "ramNote").Text == "Chưa đo", "startup has no invented data or automatic sample");
                Require(Field<OptimizerPage>(window, "optimizer") == null && Field<CleanerPage>(window, "cleaner") == null, "maintenance pages are idle at startup");
                CheckGuards(window);
                var refresh = Field<Button>(window, "refreshResources");
                refresh.PerformClick(); Ready(window);
                var resource = Field<Label>(window, "resourceState").Text;
                Require(resource.StartsWith("Đã đo lúc ") || resource.StartsWith("Đo được một phần lúc "), "structured Windows sample displayed: " + resource);
                Require(Field<Label>(window, "cpuValue").Text.EndsWith("%") || Field<Label>(window, "ramValue").Text.EndsWith("%"), "real CPU or RAM value displayed");

                Follow(window, "cleaner");
                var cleaner = Field<CleanerPage>(window, "cleaner");
                Require(Field<CleanerWindows.Preview>(cleaner, "preview") == null, "Cleaner shortcut opens without dispatch");
                Sidebar(window, "overview");
                Require(Field<CleanerWindows.Preview>(cleaner, "preview") == null, "Cleaner snapshot invalidated on leave");
                Follow(window, "optimizer");
                Require(Field<DataGridView>(Field<OptimizerPage>(window, "optimizer"), "grid").Rows.Count == 0, "Optimizer shortcut leaves inventory idle");
                Sidebar(window, "overview");
                Follow(window, "capacity");
                Require(!Field<RichTextBox>(window, "report").Visible, "capacity hub does not submit a scan");
                Sidebar(window, "overview");
                Follow(window, "memory-list");
                Sidebar(window, "overview");
                Follow(window, "task-list");
                CheckGroup(window, "optimizer", OptimizerLinks);
                CheckGroup(window, "capacity", CapacityLinks);
                CheckGroup(window, "tools", OtherLinks);

                Sidebar(window, "ask");
                var input = Field<TextBox>(window, "input");
                var model = Field<CheckBox>(window, "localModel");
                input.Text = "Câu hỏi đang soạn"; model.Checked = true;
                Sidebar(window, "tools"); Follow(window, "knowledge");
                Require(input.Text == "" && !model.Checked, "Knowledge has a separate draft and model choice");
                input.Text = "Từ khóa kiến thức";
                Sidebar(window, "capacity"); Follow(window, "large-files");
                input.Text = root;
                Follow(window, "capacity"); Follow(window, "folder-usage");
                Require(input.Text == "" && Field<RichTextBox>(window, "report").Text == "", "folder scope and report initially empty");
                input.Text = Path.GetDirectoryName(root.TrimEnd(Path.DirectorySeparatorChar));
                Follow(window, "capacity"); Follow(window, "large-files");
                Require(input.Text == root, "file scope survives switching");
                Sidebar(window, "ask");
                Require(input.Text == "Câu hỏi đang soạn" && model.Checked, "Ask text and model survive switching");
                Sidebar(window, "tools"); Follow(window, "knowledge");
                Require(input.Text == "Từ khóa kiến thức" && !model.Checked, "Knowledge choice remains isolated");
                CheckStorage(window, root);
                Sidebar(window, "overview");
                float dpi;
                using (var graphics = window.CreateGraphics()) dpi = graphics.DpiX;
                Console.WriteLine("PASS: six menu entries, 19 operations, dashboard shortcuts, measurements, state isolation, busy and modal guards; graphics DPI " + dpi);
                using (var bitmap = new Bitmap(window.Width, window.Height))
                {
                    window.DrawToBitmap(bitmap, new Rectangle(Point.Empty, window.Size));
                    bitmap.Save(Path.Combine(evidence, "dashboard-winforms.png"));
                }
                Layout(window, 1);
            }
            foreach (float factor in new[] { 1.25f, 1.5f })
                using (var window = new AgentWindow(root, node))
                {
                    window.Show(); Application.DoEvents();
                    Sidebar(window, "capacity"); Sidebar(window, "tools"); Sidebar(window, "overview");
                    Layout(window, factor);
                    Console.WriteLine("PASS: simulated layout and font scale " + factor + " at minimum window size");
                }
        }
    }
}
