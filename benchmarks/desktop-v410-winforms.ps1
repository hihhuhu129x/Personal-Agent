# Run in Windows PowerShell 5.1 STA. No checkout is downloaded by this probe.
param([string]$Source = (Get-Location).Path, [string]$Fixture = 'benchmarks\desktop-v410-development.json',
    [switch]$Candidate, [switch]$WrongUrlControl, [switch]$CheckoutLifecycle)
$ErrorActionPreference = 'Stop'
$sourceText = [IO.File]::ReadAllText((Join-Path $Source 'desktop\AgentWindow.cs'))
if ($WrongUrlControl) {
    $check = 'url == RequestedReviewUrl(question)'
    if (!$sourceText.Contains($check)) { throw 'Missing proposal URL check.' }
    $sourceText = $sourceText.Replace($check, 'CanonicalGithubUrl(url) == url')
}
$probe = @'
namespace PersonalAgent
{
    public static class ContextProbe
    {
        private const System.Reflection.BindingFlags Flags = System.Reflection.BindingFlags.Instance
            | System.Reflection.BindingFlags.Static | System.Reflection.BindingFlags.NonPublic;
        private static T Field<T>(object window, string name) {
            return (T)window.GetType().GetField(name, Flags).GetValue(window);
        }
        private static void OpenAsk(AgentWindow window) {
            var route = typeof(AgentWindow).GetMethod("NavigateTo", Flags);
            if (route == null) Field<ListBox>(window, "nav").SelectedIndex = 0;
            else Require((bool)route.Invoke(window, new object[] { "ask", false }), "navigate to Ask");
        }
        private static void Require(bool result, string name) {
            if (!result) throw new InvalidOperationException(name);
        }
        private static void Pump(Func<bool> done) {
            var watch = Stopwatch.StartNew();
            while (!done()) {
                Application.DoEvents();
                if (watch.ElapsedMilliseconds > 15000) throw new TimeoutException("WinForms probe");
                Thread.Sleep(10);
            }
            Application.DoEvents();
        }
        private static CoreReply Ask(AgentWindow window, string question) {
            Field<TextBox>(window,"input").Text = question;
            return Submit(window);
        }
        private static CoreReply Submit(AgentWindow window, string checkoutId = null) {
            var start = typeof(AgentWindow).GetMethod("StartTask", Flags);
            var foreground = typeof(AgentWindow).GetMethod("RunForeground", Flags);
            CoreReply reply = null;
            Func<Task> submit = async () => { reply = await (Task<CoreReply>)start.Invoke(window, new object[] { false, checkoutId, null, null }); };
            var task = foreground == null ? submit() : (Task)foreground.Invoke(window, new object[] { submit });
            Pump(() => task.IsCompleted);
            task.GetAwaiter().GetResult();
            Require(reply != null, "foreground submission returned a reply");
            return reply;
        }
        private static IDictionary<string, object> ReadTask(AgentWindow window, CoreReply reply, string step,
            string mode, int reads, string lifecycle, int readerCount, string prior = null) {
            Require(reply.Status == "completed" || reply.Status == "partial", step + " completed a real read");
            var session = Field<IDictionary<string,object>>(window,"sessionContext");
            Require(session != null && session.ContainsKey("task"), step + " received a task envelope");
            var task = (IDictionary<string,object>)((IDictionary<string,object>)session["task"])["data"];
            var result = (IDictionary<string,object>)reply.Result;
            var budget = (IDictionary<string,object>)result["budget"];
            var trace = reply.DecisionTrace;
            Require(Equals(task["mode"],mode) && Equals(task["reads"],reads) && Equals(budget["taskReads"],reads)
                && Equals(budget["reads"],readerCount) && Equals(trace["readerCount"],readerCount) && Equals(trace["modelCalls"],0)
                && Equals(trace["lifecycle"],lifecycle) && ReferenceEquals(session,reply.Session), step + " task and trace agree");
            Require(prior == null || Equals(task["id"],prior) == (lifecycle != "start"), step + " task identity transition");
            Console.WriteLine(new JavaScriptSerializer().Serialize(new { step, id=task["id"], mode, reads, trace, status=reply.Status }));
            return task;
        }
        public static void RunCheckoutLifecycle(string node, string root, bool candidate) {
            var json = new JavaScriptSerializer();
            var manifest = json.Deserialize<Dictionary<string,object>>(File.ReadAllText(Path.Combine(root,"project-fixtures.json")));
            var fixture = (IDictionary<string,object>)((IDictionary<string,object>)manifest["cases"])["success"];
            string commit = (string)fixture["commit"];
            using (var window = new AgentWindow(root,node)) {
                window.Show();
                OpenAsk(window);
                Application.DoEvents();
                var input = Field<TextBox>(window,"input");
                var open = Field<Button>(window,"openReview");
                var back = Field<Button>(window,"returnReview");
                var forward = Ask(window,"Phân tích dự án GitHub " + (string)fixture["url"] + " và hướng dẫn cài đặt.");
                Require(forward.Status == "clarify" && open.Visible && Equals(forward.DecisionTrace["readerCount"],0), "R03 review-only proposal");
                open.PerformClick();
                var opened = Submit(window,(string)fixture["id"]);
                Require(opened.Status == "completed" && back.Visible && !Field<Button>(window,"executeTrusted").Enabled,
                    "R03 explicitly open managed fixture without execution approval");
                var turns = Field<List<KeyValuePair<string,string>>>(window,"homeTurns");
                int before = turns.Count;
                back.PerformClick();
                Require(input.Text == "Phân tích dự án \"" + (string)fixture["directory"] + "\"" && turns.Count == before,
                    "R03 reverse handoff requires explicit submit");
                var selected = Submit(window);
                string review = (string)ReadTask(window,selected,"R03","review",1,"start",1)["id"];
                Require(Equals(((IDictionary<string,object>)((IDictionary<string,object>)selected.Result)["project"])["commit"],commit), "R03 reviewed chosen commit");
                var continued = Ask(window,"Tiếp tục phân tích dự án đi");
                ReadTask(window,continued,"R04","review",2,"continue",1,review);
                Require(Equals(((IDictionary<string,object>)((IDictionary<string,object>)continued.Result)["project"])["commit"],commit), "R04 reviewed same commit");
                var disk = Ask(window,"Ổ D còn bao nhiêu dung lượng?");
                string pc = (string)ReadTask(window,disk,"R05","pc",1,"start",1,review)["id"];
                ReadTask(window,Ask(window,"Đo lại"),"R06-repeat","pc",2,"continue",1,pc);
                ReadTask(window,Ask(window,"Thế ổ C thì sao?"),"R06-rescope","pc",3,"rescope",1,pc);
                var both = Ask(window,"Đo CPU và RAM");
                ReadTask(window,both,"read-unit","pc",1,"start",1,pc);
                var obligations = (IList)((IDictionary<string,object>)both.Result)["obligations"];
                Require(obligations.Count == 2, "CPU and RAM use two obligations but one budgeted read");
                foreach (IDictionary<string,object> measurement in obligations)
                    Require(Equals(measurement["status"],"completed"), "CPU and RAM each have measured evidence");
                if (candidate) Require(Field<RichTextBox>(window,"report").Text.Contains("lượt đọc tính ngân sách"), "readerCount has a displayed unit");
                window.Close();
            }
        }
        public static void Run(string node, string root, string fixture, bool candidate) {
            var serializer = new JavaScriptSerializer();
            var scenarios = serializer.DeserializeObject(File.ReadAllText(fixture)) as object[];
            var requested = typeof(AgentWindow).GetMethod("RequestedReviewUrl", Flags);
            var proposal = typeof(AgentWindow).GetMethod("ReviewProposal", Flags);
            if (candidate) foreach (IDictionary<string, object> scenario in scenarios) {
                string id = (string)scenario["id"];
                if (!id.StartsWith("G") && !id.StartsWith("S")) continue;
                var turn = (object[])((object[])scenario["turns"])[0];
                string mode = (string)turn[1];
                string expected = mode == "install" || mode == "compatibility" || mode == "review"
                    ? "https://github.com/" + turn[2] + ".git" : null;
                Require(Equals(requested.Invoke(null, new[] { turn[0] }), expected), "shared fixture " + id);
            }
            using (var window = new AgentWindow(root, node)) {
                window.Show();
                OpenAsk(window);
                Application.DoEvents();
                var input = Field<TextBox>(window,"input");
                var open = Field<Button>(window,"openReview");
                var size = window.Size;
                foreach (var raw in new[] { scenarios[0], scenarios[1] }) {
                    var scenario = (IDictionary<string,object>)raw;
                    var turn = (object[])((object[])scenario["turns"])[0];
                    string question = (string)turn[0];
                    var reply = Ask(window,question);
                    var accepted = (string)proposal.Invoke(null,new object[] { reply,question });
                    var bounds = open.Parent.RectangleToScreen(open.Bounds);
                    var reportActions = open.Parent.RectangleToScreen(open.Parent.ClientRectangle);
                    var clipped = !reportActions.Contains(bounds) || !window.RectangleToScreen(window.ClientRectangle).Contains(bounds);
                    float dpi;
                    using (var graphics = window.CreateGraphics()) dpi = graphics.DpiX;
                    Console.WriteLine(serializer.Serialize(new { id=scenario["id"], status=reply.Status, code=reply.Code,
                        handoff=reply.ReviewHandoff, accepted, input=input.Text, hasSession=reply.Session != null,
                        phase=reply.Session == null ? null : reply.Session["phase"],
                        generation=Field<int>(window,"reviewGeneration"), visible=open.Visible, enabled=open.Enabled,
                        clipped, dpi, scale=window.AutoScaleDimensions.ToString(), window=window.Size.ToString(), minimum=window.MinimumSize.ToString(),
                        actionBounds=bounds.ToString(), footerBounds=reportActions.ToString() }));
                    if (candidate || (string)scenario["id"] == "G02") {
                        Require(accepted != null && input.Text == "" && open.Visible && open.Enabled && !clipped, "visible handoff at default size");
                        window.Size = window.MinimumSize;
                        Application.DoEvents();
                        Require(open.Parent.RectangleToScreen(open.Parent.ClientRectangle).Contains(open.Parent.RectangleToScreen(open.Bounds)),
                            "visible handoff at minimum size");
                        var wrong = new CoreReply { Status="clarify", FollowUp=reply.FollowUp,
                            ReviewHandoff=new Dictionary<string, object> { { "kind", "github-review" }, { "url", "https://github.com/example/other.git" } } };
                        Require(proposal.Invoke(null,new object[] { wrong,question }) == null, "wrong URL proposal rejected");
                        open.PerformClick();
                        Require(input.Text == accepted && !Field<Button>(window,"executeTrusted").Visible, "prefill without execution approval");
                        OpenAsk(window);
                        window.Size = size;
                    }
                }
                if (candidate) {
                    Ask(window,"Nhắc lại ghi chú");
                    var measured = Ask(window,"Đo RAM hiện tại còn bao nhiêu?");
                    Require(measured.Status == "completed" && Field<RichTextBox>(window,"report").Text.Contains("readerCount"), "new PC task and visible trace");
                    var repeated = Ask(window,"Đo lại");
                    Require(repeated.Status == "completed", "continue PC task");
                    for (int i = 2; i <= 12; i++) repeated = Ask(window,"Đo lại");
                    var reset = Field<Button>(window,"newTask");
                    Require(repeated.Code == "read-budget" && reset.Visible && reset.Enabled, "budget limit exposes reset in WinForms");
                    reset.PerformClick();
                    Require(!reset.Visible && Field<IDictionary<string,object>>(window,"sessionContext") == null, "reset retires prior scope");
                    Require(Ask(window,"Xem RAM").Status == "completed", "explicit new task gets a fresh budget");
                    Console.WriteLine("WinForms lifecycle passed: independent task, repeat, limit, explicit reset, and new read.");
                }
                window.Close();
            }
        }
    }
}
'@
$optimizerSource = @('SmartDiagnosticsPage.cs','OptimizerWindows.cs','OptimizerPage.cs','CleanerWindows.cs','CleanerPage.cs' | ForEach-Object {
    $file = Join-Path $Source ('desktop\' + $_)
    if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) }
}) -join [Environment]::NewLine
Add-Type -TypeDefinition ($sourceText + [Environment]::NewLine + $optimizerSource + [Environment]::NewLine + $probe) -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions -WarningAction SilentlyContinue
if ($CheckoutLifecycle) { [PersonalAgent.ContextProbe]::RunCheckoutLifecycle((Get-Command node.exe).Source,$Source,$Candidate.IsPresent) }
else { [PersonalAgent.ContextProbe]::Run((Get-Command node.exe).Source,$Source,([IO.Path]::Combine((Get-Location).Path,$Fixture)),$Candidate.IsPresent) }
