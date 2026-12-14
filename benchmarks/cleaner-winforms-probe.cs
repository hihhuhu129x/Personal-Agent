namespace PersonalAgent
{
    using System.Linq;
    using System.Reflection;

    public static class CleanerProbe
    {
        internal static string Root;
        private const BindingFlags Private = BindingFlags.Instance | BindingFlags.NonPublic;
        private static T Field<T>(object o, string name) { return (T)o.GetType().GetField(name, Private).GetValue(o); }
        private static void Require(bool value, string label) { if (!value) throw new InvalidOperationException(label); }
        private static string Old(string dir, string name, string content)
        {
            string path = Path.Combine(dir,name);
            File.WriteAllText(path, content);
            var old = DateTime.UtcNow.AddDays(-9);
            File.SetCreationTimeUtc(path,old); File.SetLastWriteTimeUtc(path,old);
            return path;
        }
        private static void Pump(Func<bool> done)
        {
            var watch = Stopwatch.StartNew();
            while (!done()) { Application.DoEvents(); if (watch.ElapsedMilliseconds > 20000) throw new TimeoutException(); Thread.Sleep(5); }
            Application.DoEvents();
        }
        private static int Count(CleanerWindows.Result result,string key)
        { int n; return result.Skips.TryGetValue(key,out n) ? n : 0; }

        public static void Run(string parent, string nonce, string mode)
        {
            CheckOwner(parent,nonce);
            Root = Directory.CreateDirectory(Path.Combine(parent,"Temp")).FullName;
            string outside = Directory.CreateDirectory(Path.Combine(parent,"outside")).FullName;
            string sentinel = Old(outside,"sentinel.tmp","outside bytes");
            bool symlink = CreateSymbolicLink(Path.Combine(Root,"alias.tmp"),sentinel,2) || CreateSymbolicLink(Path.Combine(Root,"alias.tmp"),sentinel,0);
            Console.WriteLine(symlink ? "File symlink fixture available" : "UNTESTED: OS did not permit file symlink creation");
            if (mode == "Full" && symlink) ExpectRejectedScope(Path.Combine(Root,"alias.tmp"));
            var windows = new CleanerWindows(Root,true);
            var none = CancellationToken.None;
            if (mode == "Scope" || mode == "Full")
            {
                var redirected = new CleanerWindows(Path.Combine(Root,"junction.tmp"),true);
                try { using (var batch = redirected.Scan(none)) redirected.Clean(batch,none,i => {}); }
                catch (IOException) { }
                Require(File.Exists(sentinel) && File.ReadAllText(sentinel) == "outside bytes","outside sentinel lost");
                if (mode == "Scope") return;
            }
            string directoryLeaf=Path.Combine(Root,"dir.tmp");
            string insideDirectory=Old(Directory.CreateDirectory(directoryLeaf).FullName,"keep.tmp","directory bytes");
            string throughJunction=Path.Combine(Root,"junction.tmp","sentinel.tmp");
            Require(File.ReadAllText(throughJunction)=="outside bytes" && File.ReadAllText(insideDirectory)=="directory bytes",
                "initial leaf fixtures readable");
            RunInterruptedBatch(parent);
            if (mode == "Full") RunSafetyBarriers(parent);
            string good = Old(Root,"clean.tmp","123456789");
            string second = Old(Root,"two.temp","1234");
            string replaced = Old(Root,"replace.tmp","old");
            string locked = Old(Root,"locked.tmp","locked");
            string vanished = Old(Root,"gone.tmp","gone");
            string fresh = Path.Combine(Root,"fresh.tmp"); File.WriteAllText(fresh,"new");
            string wrong = Old(Root,"keep.txt","wrong");
            string nested = Old(Directory.CreateDirectory(Path.Combine(Root,"child")).FullName,"child.tmp","nested");
            string ro = Old(Root,"readonly.tmp","readonly"); File.SetAttributes(ro,FileAttributes.ReadOnly);
            string ads = Path.Combine(Root,"stream.tmp");
            Require(CreateHardLink(Path.Combine(Root,"linked.tmp"),sentinel,IntPtr.Zero),"hardlink fixture");
            var scanWatch = Stopwatch.StartNew();
            using (var batch = windows.Scan(none))
            {
                Console.WriteLine("fixture scan ms={0} entries={1} candidates={2} bytes={3} skipped={4}",scanWatch.ElapsedMilliseconds,
                    batch.Seen,batch.Items.Count,batch.Bytes,String.Join(",",batch.Skips.Select(p=>p.Key+"="+p.Value).ToArray()));
                Require(!batch.Items.Any(item=>item.Name=="junction.tmp" || item.Name=="dir.tmp" || item.Name=="alias.tmp"),"directory leaves excluded");
                Require(batch.Items.Count == 6 && batch.Bytes == 29 && File.ReadAllText(good)=="123456789","read-only snapshot");
                bool pinned = false;
                try { Directory.Move(parent,parent + "-moved"); }
                catch (IOException) { pinned = true; }
                catch (UnauthorizedAccessException) { pinned = true; }
                Require(pinned && File.ReadAllText(sentinel)=="outside bytes","ancestor rename prevented");
                File.Move(replaced,Path.Combine(Root,"prior.bak"));
                Old(Root,"replace.tmp","NEW");
                var previous=Path.Combine(Root,"prior.bak");
                File.SetCreationTimeUtc(replaced,File.GetCreationTimeUtc(previous));
                File.SetLastWriteTimeUtc(replaced,File.GetLastWriteTimeUtc(previous));
                File.Move(vanished,Path.Combine(Root,"gone.bak"));
                using (var held = new FileStream(locked,FileMode.Open,FileAccess.Read,FileShare.None))
                {
                    string denied=Path.Combine(Root,"access.tmp");
                    var acl=File.GetAccessControl(denied);
                    var rule=new System.Security.AccessControl.FileSystemAccessRule(
                        System.Security.Principal.WindowsIdentity.GetCurrent().User,
                        System.Security.AccessControl.FileSystemRights.ReadData,System.Security.AccessControl.AccessControlType.Deny);
                    acl.AddAccessRule(rule); File.SetAccessControl(denied,acl);
                    var watch = Stopwatch.StartNew();
                    var result = windows.Clean(batch,none,i=>{});
                    Console.WriteLine("clean ms={0} verified={1} bytes={2} availableBefore={3} availableAfter={4} skips={5}",
                        watch.ElapsedMilliseconds,result.Deleted,result.Bytes,result.Before,result.After,
                        String.Join(",",result.Skips.Select(p=>p.Key+"="+p.Value).ToArray()));
                    Require(File.Exists(replaced) && File.ReadAllText(replaced)=="NEW","replacement sentinel lost");
                    acl.RemoveAccessRuleSpecific(rule); File.SetAccessControl(denied,acl);
                    var originals = new[] { good,second,denied,locked };
                    Require(originals.Count(path=>!File.Exists(path))==result.Deleted,"count differs from actual deletion");
                    Require(Count(result,"Lỗi quyền hạn")==1 && File.ReadAllText(Path.Combine(Root,"access.tmp"))=="acl","ACL skip");
                    Require(result.Deleted==2 && result.Bytes==13 && !File.Exists(good) && !File.Exists(second)
                        && File.Exists(locked) && Count(result,"Đang sử dụng")==1 && Count(result,"Đã biến mất")==1,
                        "count differs from actual deletion");
                    Require(windows.Clean(batch,none,i=>{}).Deleted==0,"replay");
                }
            }
            Require(File.ReadAllText(sentinel)=="outside bytes" && File.ReadAllText(fresh)=="new" &&
                File.ReadAllText(wrong)=="wrong" && File.ReadAllText(nested)=="nested" && File.ReadAllText(ro)=="readonly"
                && File.ReadAllText(ads)=="stream","preserved sentinel bytes");
            Require(File.ReadAllText(throughJunction)=="outside bytes" && File.ReadAllText(insideDirectory)=="directory bytes",
                "directory leaf sentinels preserved");
            Console.WriteLine("PASS: junction.tmp and dir.tmp excluded; both sentinels unchanged");
            File.Move(Path.Combine(Root,"access.tmp"),Path.Combine(Root,"access.keep"));
            using (var batch = windows.Scan(none))
            using (var cts = new CancellationTokenSource())
            {
                int total = batch.Items.Count;
                var result = windows.Clean(batch,cts.Token,i=>cts.Cancel());
                Require(result.Deleted==1 && result.StopReason=="Đã hủy" && result.NotProcessed==total-1,"cancel between files");
            }
            Old(Root,"during1.tmp","alpha"); Old(Root,"during2.tmp","omega");
            using (var batch=windows.Scan(none))
            {
                string next=Path.Combine(Root,batch.Items[1].Name);
                var actual=windows.Clean(batch,none,index=>{
                    if (index==1) { File.Move(next,next+".keep"); Old(Root,batch.Items[1].Name,"changed"); }
                });
                Require(actual.Deleted==batch.Items.Count-1 && File.ReadAllText(next)=="changed","replacement after GUI authorization");
            }
            string pending=Old(Root,"pending.tmp","pending");
            using (var batch=windows.Scan(none))
            using (var extra=CreateFile(pending,0x80,7,IntPtr.Zero,3,0,IntPtr.Zero))
            {
                Require(!extra.IsInvalid,"metadata handle for pending deletion");
                var uncertain=batch.Items.Single(item=>item.Name=="pending.tmp");
                batch.Items.Remove(uncertain); batch.Items.Insert(0,uncertain);
                var result=windows.Clean(batch,none,i=>{});
                Require(result.Deleted==0 && result.NotProcessed==batch.Items.Count-1
                    && Count(result,"Chưa xác minh được")==1 && result.StopReason!=null,"disposition alone is insufficient");
            }
            Require(!File.Exists(pending),"deletion completes after external metadata handle closes");
            Old(Root,"expiry.tmp","expired");
            using (var batch = windows.Scan(none))
            {
                batch.Age.Stop();
                typeof(Stopwatch).GetField("elapsed",Private).SetValue(batch.Age,Stopwatch.Frequency*121L);
                Require(windows.Clean(batch,none,i=>{}).Deleted==0 && File.ReadAllText(Path.Combine(Root,"expiry.tmp"))=="expired","expiry");
            }
            Require(File.ReadAllText(sentinel)=="outside bytes","final sentinel bytes");
            Console.WriteLine("Cleaner fixture verification passed");
        }
        private static void RunInterruptedBatch(string parent)
        {
            string folder=Directory.CreateDirectory(Path.Combine(parent,"MixedRoot")).FullName;
            Old(folder,"One.tmp","first"); Old(folder,"Two.tmp","second"); Old(folder,"Three.tmp","third");
            var windows=new CleanerWindows(Path.Combine(parent,"mIXEDrOOT"),true);
            using (var batch=windows.Scan(CancellationToken.None))
            {
                Require(batch.Items.Count==3 && batch.Items.Any(item=>item.Name=="One.tmp"),"canonical root preserves exact leaf spelling");
                var removed=batch.Items[0];
                var untouched=batch.Items.Skip(1).ToDictionary(item=>item.Name,item=>File.ReadAllText(Path.Combine(folder,item.Name)));
                var result=windows.Clean(batch,CancellationToken.None,index=>{
                    if (index==1) throw new InvalidOperationException("synthetic progress failure");
                });
                Require(result.Deleted==1 && result.Bytes==removed.Data.Length && result.NotProcessed==2
                    && result.Skips.Count==0 && result.StopReason!=null && !File.Exists(Path.Combine(folder,removed.Name))
                    && untouched.All(item=>File.Exists(Path.Combine(folder,item.Key)) &&
                        File.ReadAllText(Path.Combine(folder,item.Key))==item.Value),"progress failure preserves verified result and stops dispatch");
                Console.WriteLine("PASS: mixed-case root and progress failure; verified={0}, bytes={1}, unprocessed={2}",
                    result.Deleted,result.Bytes,result.NotProcessed);
            }
            using (var batch=windows.Scan(CancellationToken.None))
            {
                Require(batch.Items.Count==2,"root revalidation fixture scan");
                var kept=batch.Items[1];
                var result=windows.Clean(batch,CancellationToken.None,index=>{
                    if (index==1) Directory.CreateDirectory(Path.Combine(folder,".git"));
                });
                Require(result.Deleted==1 && result.NotProcessed==1 && result.Skips.Count==0
                    && result.StopReason!=null && File.Exists(Path.Combine(folder,kept.Name)),
                    "scope revalidation failure preserves result and leaves next item untouched");
                Console.WriteLine("PASS: mid-batch scope revalidation stops before dispatch");
            }
        }

        private static void RunSafetyBarriers(string parent)
        {
            var folder = Directory.CreateDirectory(Path.Combine(parent,"SafetyRoot")).FullName;
            var file = Old(folder,"eligible.tmp","before");
            var windows = new CleanerWindows(folder,true);
            using (var batch = windows.Scan(CancellationToken.None))
            {
                Require(batch.Items.Count == 1,"foundation fixture eligibility");
                bool heldRoot = false;
                try { Directory.Move(folder,folder + "-moved"); }
                catch (IOException) { heldRoot = true; }
                catch (UnauthorizedAccessException) { heldRoot = true; }
                Require(heldRoot,"pinned root rename rejected");
                File.WriteAllText(file,"metadata changed after preview");
                var result = windows.Clean(batch,CancellationToken.None,i=>{});
                Require(result.Deleted == 0 && File.ReadAllText(file) == "metadata changed after preview"
                    && Count(result,"Danh tính hoặc metadata đã đổi")==1,"metadata changes fail closed");
            }
            Old(folder,"eligible.tmp","before");
            using (var batch = windows.Scan(CancellationToken.None))
            using (var stop = new CancellationTokenSource())
            {
                var before = Fingerprint(file);
                dispositionBarrier = stop.Cancel;
                try
                {
                    var result = windows.Clean(batch,stop.Token,i=>{});
                    Require(result.Deleted == 0 && result.NotProcessed == 1
                        && result.StopReason == "Đã hủy","pre-disposition cancellation");
                }
                finally { dispositionBarrier = null; }
                Require(Fingerprint(file) == before,"pre-disposition receipt preserves file");
            }
            Console.WriteLine("PASS foundation pinned root, metadata replacement and pre-disposition cancellation");
        }


        private static void AnswerCleanerDialog(AgentWindow host, bool approve, Action<Form> observe, bool wait = true, bool keyboard = false)
        {
            Exception failure = null;
            bool answered = false;
            var dialogWait=Stopwatch.StartNew();
            using (var timer = new System.Windows.Forms.Timer { Interval = 25 })
            {
                timer.Tick += delegate {
                    var dialog = Application.OpenForms.Cast<Form>().SingleOrDefault(form => form.Name == "CleanerConfirmation");
                    if (dialog == null) return;
                    // The modal HWND can exist before Windows gives it foreground.
                    if (keyboard && GetForegroundWindow()!=dialog.Handle)
                    {
                        uint foregroundPid;
                        GetWindowThreadProcessId(GetForegroundWindow(),out foregroundPid);
                        using (var current=Process.GetCurrentProcess())
                            Console.WriteLine("C11 modal activation requested; foreground belonged to fixture process={0}",
                                foregroundPid==current.Id);
                        dialog.Activate();
                    }
                    if (keyboard && dialogWait.ElapsedMilliseconds<1500 &&
                        (GetForegroundWindow()!=dialog.Handle || !Fits((Button)dialog.CancelButton) ||
                        !Fits(dialog.Controls.Find("confirmCleanup",true).OfType<Button>().Single()))) return;
                    timer.Stop();
                    if (keyboard) Console.WriteLine("C11 dialog foreground={0} back={1} confirm={2} client={3}",
                        GetForegroundWindow()==dialog.Handle,Fits((Button)dialog.CancelButton),
                        Fits(dialog.Controls.Find("confirmCleanup",true).OfType<Button>().Single()),dialog.ClientSize);
                    try
                    {
                        Require(dialog.CancelButton == dialog.AcceptButton &&
                            ((Button)dialog.CancelButton).DialogResult == DialogResult.Cancel,"C04 safe default");
                        if (observe != null) observe(dialog);
                        answered = true;
                        var button = approve ? dialog.Controls.Find("confirmCleanup",true).OfType<Button>().Single() : (Button)dialog.CancelButton;
                        if (keyboard)
                        {
                            Require(GetForegroundWindow()==dialog.Handle,"C11 dialog native foreground");
                            Require(button.Focus() && button.Focused,"C11 dialog button keyboard focus");
                            SendKeys.SendWait(approve ? " " : "{ESC}");
                        }
                        else button.PerformClick();
                    }
                    catch (Exception error) { failure = error; dialog.Close(); }
                };
                timer.Start();
                var page = Field<CleanerPage>(host,"cleaner");
                Field<Button>(page,"clean").PerformClick();
                if (wait) Pump(()=>!Field<bool>(page,"busy") && !Field<bool>(host,"optimizerBusy"));
            }
            if (failure != null) throw failure;
            Require(answered,"confirmation dialog reached");
        }

        public static void Confirm(string source,string node,string parent,string evidence,string nonce)
        {
            CheckOwner(parent,nonce);
            Root = Directory.CreateDirectory(Path.Combine(parent,"Temp")).FullName;
            var sibling = Directory.CreateDirectory(Path.Combine(parent,"Temp-other")).FullName;
            string outside = Old(sibling,"sentinel.tmp","outside sentinel");
            var outsideId = Fingerprint(outside);
            var alpha = Old(Root,"alpha.tmp","123");
            var beta = Old(Root,"beta.temp","12345");
            var stable = Fingerprint(beta);
            using (var window = new AgentWindow(source,node))
            {
                window.Show();
                Field<ListBox>(window,"nav").SelectedIndex=2;
                var page = Field<CleanerPage>(window,"cleaner");
                var grid = Field<DataGridView>(page,"files");
                var scan = Field<Button>(page,"scan");
                Action rescan = () => { scan.PerformClick(); Pump(()=>!Field<bool>(page,"busy")); };
                rescan();
                AnswerCleanerDialog(window,false,null);
                Require(dispositions==0 && File.Exists(alpha) && Fingerprint(beta)==stable,"C04 decline preserved files");
                AnswerCleanerDialog(window,true,dialog => {
                    grid.Rows[0].Cells[0].Value=false;
                    grid.Rows[0].Cells[0].Value=true;
                });
                Require(dispositions==0 && File.Exists(alpha) && Fingerprint(beta)==stable,"C04 edited revision rejects confirmation");
                rescan();
                AnswerCleanerDialog(window,true,dialog => {
                    var preview = Field<CleanerWindows.Preview>(page,"preview");
                    preview.Age.Stop();
                    typeof(Stopwatch).GetField("elapsed",Private).SetValue(preview.Age,Stopwatch.Frequency*121L);
                });
                Require(dispositions==0 && File.Exists(alpha),"C04 dialog expiry rejects confirmation");
                rescan();
                grid.Rows.Cast<DataGridViewRow>().Single(r=>Equals(r.Cells[2].Value,"beta.temp")).Cells[0].Value=false;
                int scansBefore = scans;
                AnswerCleanerDialog(window,true,dialog => Old(Root,"new.tmp","appeared after preview"));
                Require(dispositions==1 && scans==scansBefore && !File.Exists(alpha) && Fingerprint(beta)==stable &&
                    File.ReadAllText(Path.Combine(Root,"new.tmp"))=="appeared after preview" &&
                    Fingerprint(outside)==outsideId,"C04 exact subset and no rescan");
                Field<Button>(page,"clean").PerformClick();
                Require(dispositions==1,"C04 replay blocked");

                var replace = Old(Root,"replace.tmp","original");
                rescan();
                foreach (DataGridViewRow row in grid.Rows) row.Cells[0].Value = Equals(row.Cells[2].Value,"replace.tmp");
                string replacementId = null;
                AnswerCleanerDialog(window,true,dialog => {
                    File.Move(replace,replace+".hold");
                    Old(Root,"replace.tmp","replacement");
                    replacementId = Fingerprint(replace);
                });
                Require(dispositions==1 && Fingerprint(replace)==replacementId &&
                    File.ReadAllText(replace+".hold")=="original","C06 replacement survives dialog race");
                rescan();
                AnswerCleanerDialog(window,true,dialog=>Directory.CreateDirectory(Path.Combine(Root,".git")));
                Require(dispositions==1 && Fingerprint(beta)==stable && Fingerprint(outside)==outsideId,"C05 root eligibility lost");
                window.Close();
            }
            CheckGrantPostcondition(parent);
            Console.WriteLine("PASS confirmation default, decline, edit, expiry, subset, replay, replacement, root rejection");
        }

        private static void CheckGrantPostcondition(string parent)
        {
            var root = Directory.CreateDirectory(Path.Combine(parent,"GrantRoot")).FullName;
            var file = Old(root,"pending.tmp","pending result");
            var excluded = Old(root,"keep.temp","unselected");
            var kept = Fingerprint(excluded);
            var windows = new CleanerWindows(root,true);
            using (var preview = windows.ReadPreview(CancellationToken.None))
            using (var held = CreateFile(file,0x80,7,IntPtr.Zero,3,0,IntPtr.Zero))
            {
                Require(!held.IsInvalid,"C07 pending fixture handle");
                var grant = new CleanerWindows.Grant(preview,new[]{preview.Items.Single(item=>item.Name=="pending.tmp").Id},5,6);
                int count = dispositions;
                var outcome = windows.Execute(grant,5,6,CancellationToken.None);
                Require(dispositions==count+1 && outcome.Deleted==0 && outcome.Bytes==0 &&
                    outcome.NotProcessed==0 && Count(outcome,CleanerWindows.Result.Unverified)==1,"C07 granted pending deletion unverified");
                var replay = windows.Execute(grant,5,6,CancellationToken.None);
                Require(dispositions==count+1 && replay.NotProcessed==1 && Fingerprint(excluded)==kept,"C04 engine rejects replay");
            }
            Require(!File.Exists(file) && Fingerprint(excluded)==kept,"C07 independent postcondition");
            Console.WriteLine("PASS C07 unverified disposition not counted and C04 engine replay");
        }

        public static void Lifecycle(string source,string node,string parent,string evidence,string nonce)
        {
            CheckOwner(parent,nonce);
            Root = Directory.CreateDirectory(Path.Combine(parent,"Temp")).FullName;
            var outside = Old(Directory.CreateDirectory(Path.Combine(parent,"Sibling")).FullName,"sentinel.tmp","outside");
            var outsideId = Fingerprint(outside);
            var keep = Old(Root,"keep.temp","will remain");
            var keepId = Fingerprint(keep);
            var target = Old(Root,"take.tmp","remove");
            using (var window = new AgentWindow(source,node))
            {
                window.Show();
                Field<ListBox>(window,"nav").SelectedIndex=2;
                var page = Field<CleanerPage>(window,"cleaner");
                var scan = Field<Button>(page,"scan");
                scan.PerformClick(); Pump(()=>!Field<bool>(page,"busy"));
                var batch = Field<CleanerWindows.Preview>(page,"preview").Batch;
                using (var entered = new ManualResetEventSlim())
                using (var release = new ManualResetEventSlim())
                {
                    dispositionBarrier = () => {
                        entered.Set();
                        if (!release.Wait(10000)) throw new TimeoutException("fixture admission barrier");
                    };
                    try
                    {
                        AnswerCleanerDialog(window,true,null,false);
                        Pump(()=>entered.IsSet);
                        var watch = Stopwatch.StartNew();
                        Field<Button>(page,"stop").PerformClick();
                        long response = watch.ElapsedMilliseconds;
                        Require(Field<Label>(page,"status").Text.Contains("Đang hủy") && response <= 500,"C08 immediate cancel feedback");
                        int before = scans;
                        scan.PerformClick();
                        Require(!scan.Enabled && scans==before && Field<Mutex>(window,"routineLease")!=null &&
                            !batch.Root.IsClosed,"C09 blocks retry until actual handle drain");
                        release.Set();
                        Pump(()=>!Field<bool>(page,"busy") && Field<Mutex>(window,"routineLease")==null);
                        Require(dispositions==0 && File.Exists(target) && Fingerprint(keep)==keepId &&
                            batch.Dirs.All(dir=>dir.IsClosed) && batch.Items.All(item=>item.Pin.IsClosed),"C08 cutoff and handles closed");
                        Console.WriteLine("C08 before admission response={0}ms drain={1}ms dispositions={2}",response,watch.ElapsedMilliseconds,dispositions);
                    }
                    finally { dispositionBarrier=null; release.Set(); }
                }

                scan.PerformClick(); Pump(()=>!Field<bool>(page,"busy"));
                using (var entered = new ManualResetEventSlim())
                using (var release = new ManualResetEventSlim())
                {
                    dispositionCompleted = () => {
                        entered.Set();
                        if (!release.Wait(10000)) throw new TimeoutException("fixture after admission");
                    };
                    try
                    {
                        AnswerCleanerDialog(window,true,null,false);
                        Pump(()=>entered.IsSet);
                        var watch = Stopwatch.StartNew();
                        Field<Button>(page,"stop").PerformClick();
                        Require(dispositions==1 && !scan.Enabled,"C08 in-flight cancel blocks retry");
                        release.Set();
                        Pump(()=>!Field<bool>(page,"busy") && Field<Mutex>(window,"routineLease")==null);
                        var amount = Field<Label>(page,"amount").Text;
                        Require(dispositions==1 && amount.Contains("1 tệp") &&
                            Field<Label>(page,"status").Text.Contains("Chưa xử lý 1") &&
                            new[]{keep,target}.Count(File.Exists)==1,"C08 preserves verified in-flight outcome");
                        Console.WriteLine("C08 after admission drain={0}ms dispositions={1} verified=1 unprocessed=1",
                            watch.ElapsedMilliseconds,dispositions);
                    }
                    finally { dispositionCompleted=null; release.Set(); }
                }
                string closeFile=Old(Root,"close.tmp","close");
                scan.PerformClick(); Pump(()=>!Field<bool>(page,"busy"));
                var second = Field<CleanerWindows.Preview>(page,"preview").Batch;
                Require(Field<DataGridView>(page,"files").Rows.Count==2 &&
                    Field<Label>(page,"amount").Text.StartsWith("Đã chọn",StringComparison.Ordinal),
                    "C09 retry replaces the cancelled receipt with its preview");
                using (var entered=new ManualResetEventSlim())
                using (var release=new ManualResetEventSlim())
                {
                    dispositionCompleted = () => {
                        entered.Set();
                        if (!release.Wait(10000)) throw new TimeoutException("fixture entered OS disposition");
                    };
                    try
                    {
                        AnswerCleanerDialog(window,true,null,false);
                        Pump(()=>entered.IsSet);
                        window.Close();
                        Require(window.Visible && Field<Mutex>(window,"routineLease")!=null && !second.Root.IsClosed,
                            "C09 closing waits for in-flight action");
                        var watch = Stopwatch.StartNew();
                        release.Set();
                        Pump(()=>!window.Visible);
                        Require(second.Dirs.All(dir=>dir.IsClosed) && second.Items.All(item=>item.Pin.IsClosed) &&
                            Field<Mutex>(window,"routineLease")==null && dispositions==2 &&
                            new[]{keep,target,closeFile}.Count(File.Exists)==1 && Fingerprint(outside)==outsideId,"C09 close drains only admitted action");
                        Console.WriteLine("C09 close waits until settlement, release-to-close={0}ms dispositions={1}",watch.ElapsedMilliseconds,dispositions);
                    }
                    finally { dispositionCompleted=null; release.Set(); }
                }
            }
            CheckReceipt(parent);
        }


        private static void CheckReceipt(string parent)
        {
            var folder = Directory.CreateDirectory(Path.Combine(parent,"Receipt")).FullName;
            foreach (string name in new[]{"a.tmp","b.tmp","c.tmp","d.tmp"}) Old(folder,name,"12345");
            var windows = new CleanerWindows(folder,true);
            using (var preview = windows.ReadPreview(CancellationToken.None))
            {
                var expected = new[]{CleanerWindows.OutcomeKind.VerifiedDeleted,CleanerWindows.OutcomeKind.Skipped,
                    CleanerWindows.OutcomeKind.Unverified,CleanerWindows.OutcomeKind.NotProcessed};
                Require(preview.Items.Count==expected.Length,"C10 fixture selected count");
                var paths = preview.Items.Select(item=>Path.Combine(folder,item.Name)).ToArray();
                var keptLast = Fingerprint(paths[3]);
                var keptLocked = Fingerprint(paths[1]);
                var grant = new CleanerWindows.Grant(preview,preview.Items.Select(item=>item.Id),9,1);
                using (var held = CreateFile(paths[2],0x80,7,IntPtr.Zero,3,0,IntPtr.Zero))
                using (var locked = File.Open(paths[1],FileMode.Open,FileAccess.Read,FileShare.None))
                {
                    Require(!held.IsInvalid,"C10 pending handle");
                    var result = windows.Execute(grant,9,1,CancellationToken.None);
                    Require(result.Outcomes.Select(item=>item.Id).SequenceEqual(preview.Items.Select(item=>item.Id)) &&
                        result.Outcomes.Select(item=>item.Kind).SequenceEqual(expected) &&
                        result.Bytes==5 && result.Deleted==1 && result.Skipped==1 && result.Unknown==1 &&
                        result.NotProcessed==1 && !File.Exists(paths[0]),"C10 exactly four outcome partitions and verified bytes");
                    Require(result.BeforeSample!=null && result.AfterSample!=null &&
                        result.BeforeSample.Volume==result.AfterSample.Volume && result.BeforeSample.Utc<=result.AfterSample.Utc &&
                        result.Delta==result.After-result.Before,"C10 same-volume samples and observed delta");
                    Console.WriteLine("C10 receipt verified={0} skipped={1} unknown={2} pending={3} logical={4} freeBefore={5} freeAfter={6} delta={7}",
                        result.Deleted,result.Skipped,result.Unknown,result.NotProcessed,result.Bytes,result.Before,result.After,result.Delta);
                }
                Require(Fingerprint(paths[1])==keptLocked && Fingerprint(paths[3])==keptLast &&
                    !File.Exists(paths[2]),"C10 independent receipt filesystem oracle");
            }
            var before = new CleanerWindows.SpaceSample("fixture-a",200);
            var after = new CleanerWindows.SpaceSample("fixture-a",100);
            var other = new CleanerWindows.SpaceSample("fixture-b",300);
            Require(CleanerWindows.SpaceSample.ObservedDelta(before,after)==-100 &&
                CleanerWindows.SpaceSample.ObservedDelta(before,null)==null &&
                CleanerWindows.SpaceSample.ObservedDelta(before,other)==null,"C10 signed and unknown delta projection");
            Console.WriteLine("PASS C10 injected negative, missing and mismatched volume samples");
        }

        internal static Action dispositionCompleted;


        [DllImport("user32.dll")] private static extern uint GetDpiForWindow(IntPtr window);
        [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] private static extern IntPtr GetFocus();
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window,out uint pid);
        [DllImport("user32.dll")] private static extern void keybd_event(byte key,byte scan,uint flags,UIntPtr extra);

        private static bool Fits(Control control)
        {
            if (!control.Visible || !control.Enabled) return false;
            var bounds = control.RectangleToScreen(control.ClientRectangle);
            if (!Screen.FromControl(control).WorkingArea.Contains(bounds)) return false;
            for (var parent = control.Parent; parent != null; parent = parent.Parent)
                if (!parent.RectangleToScreen(parent.ClientRectangle).Contains(bounds)) return false;
            return true;
        }

        public static void NativeLayout(string source,string node,string parent,string evidence,string nonce,int expected)
        {
            SetProcessDPIAware();
            CheckOwner(parent,nonce);
            Root = Directory.CreateDirectory(Path.Combine(parent,"Temp")).FullName;
            var file = Old(Root,"keyboard.tmp","fixture");
            var original = Fingerprint(file);
            using (var window=new AgentWindow(source,node))
            {
                window.Show();
                window.Activate();
                var work=Screen.FromHandle(window.Handle).WorkingArea;
                uint dpi=GetDpiForWindow(window.Handle);
                Require(dpi==expected && (expected!=96 || work.Width==1280 && work.Height==680),"C11 native DPI/work area");
                Field<ListBox>(window,"nav").SelectedIndex=2;
                var page=Field<CleanerPage>(window,"cleaner");
                var scan=Field<Button>(page,"scan");
                var stop=Field<Button>(page,"stop");
                var clean=Field<Button>(page,"clean");
                var grid=Field<DataGridView>(page,"files");
                for (int run=1;run<=5;run++)
                {
                    window.Size=new Size(Math.Min(work.Width,1250),Math.Min(work.Height,850));
                    window.Location=work.Location;
                    window.Activate();
                    scan.PerformClick();
                    Pump(()=>!Field<bool>(page,"busy"));
                    window.Size=window.MinimumSize;
                    var activation=Stopwatch.StartNew();
                    Pump(()=>GetForegroundWindow()==window.Handle || activation.ElapsedMilliseconds>=1500);
                    Console.WriteLine("C11 layout dpi={0} run={1} foreground={2} scan={3} clean={4} stop={5} grid={6} client={7} gridBounds={8}",
                        dpi,run,GetForegroundWindow()==window.Handle,Fits(scan),Fits(clean),Fits(stop),Fits(grid),
                        window.ClientSize,grid.RectangleToScreen(grid.ClientRectangle));
                    Require(GetForegroundWindow()==window.Handle && Fits(scan) && Fits(clean) && Fits(stop) && Fits(grid),
                        "C11 foreground/minimum layout");
                    Require(scan.Focus(),"C11 focus scan");
                    SendKeys.SendWait("{TAB}");
                    Require(stop.Focused,"C11 Tab reaches cancel");
                    grid.CurrentCell=grid.Rows[0].Cells[0];
                    Require(grid.Focus(),"C11 focus grid");
                    SendKeys.SendWait(" ");
                    Require(!clean.Enabled,"C11 Space removes row selection");
                    SendKeys.SendWait(" ");
                    Require(clean.Enabled,"C11 Space restores selection");
                    AnswerCleanerDialog(window,false,dialog => {
                        Require(GetForegroundWindow()==dialog.Handle && Fits((Button)dialog.CancelButton) &&
                            Fits(dialog.Controls.Find("confirmCleanup",true).OfType<Button>().Single()), "C11 dialog geometry/foreground");
                    },keyboard:true);
                    using (var entered=new ManualResetEventSlim())
                    using (var release=new ManualResetEventSlim())
                    using (var timer=new System.Windows.Forms.Timer { Interval=100 })
                    {
                        dispositionBarrier=()=>{ entered.Set(); if(!release.Wait(12000)) throw new TimeoutException("fixture GUI barrier"); };
                        try
                        {
                            AnswerCleanerDialog(window,true,null,false,true);
                            Pump(()=>entered.IsSet);
                            var clock=Stopwatch.StartNew();
                            long last=0,max=0;
                            timer.Tick += delegate {
                                long now=clock.ElapsedMilliseconds;
                                max=Math.Max(max,now-last);
                                last=now;
                            };
                            timer.Start();
                            window.Size=new Size(Math.Min(work.Width,window.Width+50),Math.Min(work.Height,window.Height+40));
                            Pump(()=>clock.ElapsedMilliseconds>=3000);
                            max=Math.Max(max,clock.ElapsedMilliseconds-last);
                            window.Activate();
                            Require(Fits(stop) && stop.Focus() && GetFocus()==stop.Handle && GetForegroundWindow()==window.Handle,
                                "C11 cancel visible, native focus and foreground while busy");
                            var feedback=Stopwatch.StartNew();
                            keybd_event(0x20,0,0,UIntPtr.Zero);
                            keybd_event(0x20,0,2,UIntPtr.Zero);
                            var label=Field<Label>(page,"status");
                            Pump(()=>label.Text.Contains("Đang hủy") || feedback.ElapsedMilliseconds>500);
                            long cancelMs=feedback.ElapsedMilliseconds;
                            Require(label.Text.Contains("Đang hủy"),"C11 keyboard cancels live operation within 500ms: "+label.Text);
                            timer.Stop();
                            release.Set();
                            Pump(()=>!Field<bool>(page,"busy") && Field<Mutex>(window,"routineLease")==null);
                            Console.WriteLine("C11 dpi={0} work={1}x{2} run={3} heldMs={4} heartbeatMaxMs={5} cancelMs={6} drainAfterCancelMs={7}",
                                dpi,work.Width,work.Height,run,clock.ElapsedMilliseconds,max,cancelMs,feedback.ElapsedMilliseconds);
                            Require(max<=500 && cancelMs<=500 && dispositions==0 && Fingerprint(file)==original,"C11 timing and no mutation");
                        }
                        finally { dispositionBarrier=null; release.Set(); }
                    }
                }
                window.Close();
                Pump(()=>!window.Visible);
            }
        }

        internal static int storageDispatches;

        public static void ValidateIntegrity(string source,string node,string parent,string evidence,string nonce)
        {
            CheckOwner(parent,nonce);
            Root = Directory.CreateDirectory(Path.Combine(parent,"Temp")).FullName;
            var file = Old(Root,"ordinary.tmp","fixture");
            var before = Fingerprint(file);
            string manifest = "desktop/trusted-release.sha256";
            string[] files = File.ReadAllLines(Path.Combine(source,manifest))
                .Select(line=>line.Split(new[]{"  "},StringSplitOptions.None)[1]).ToArray();
            Require(files.Length==33 && new TrustedIntegrity(source).Verify(),"C12 source TrustedIntegrity");
            var copy = Directory.CreateDirectory(Path.Combine(parent,"integrity-copy")).FullName;
            foreach (string name in files.Concat(new[]{manifest}))
            {
                Require(!Path.IsPathRooted(name) && !name.Split('/').Contains(".."),"fixture inventory path");
                var destination = Path.Combine(copy,name);
                Directory.CreateDirectory(Path.GetDirectoryName(destination));
                File.Copy(Path.Combine(source,name),destination);
            }
            var integrity = new TrustedIntegrity(copy);
            Require(integrity.Verify(),"C12 clean copy accepted");
            File.AppendAllText(Path.Combine(copy,"desktop","CleanerWindows.cs"),Environment.NewLine+"// fixture tamper");
            Require(!integrity.Verify() && !new TrustedIntegrity(copy).Verify(),"C12 live and fresh tamper denied");
            using (var window = new AgentWindow(source,node))
            {
                window.Show();
                var nav = Field<ListBox>(window,"nav");
                nav.SelectedIndex=3; Application.DoEvents();
                var threshold = Field<TextBox>(window,"capacityThreshold");
                threshold.Text="1.2";
                Field<TextBox>(window,"capacityPath").Text=Root;
                Application.DoEvents();
                nav.SelectedIndex=2; Application.DoEvents();
                Require(storageDispatches==0 && scans==0 && dispositions==0 && Fingerprint(file)==before,"C12 navigation has no dispatch");
                window.Close();
                Pump(()=>!window.Visible);
            }
            Console.WriteLine("PASS C12 TrustedIntegrity 33 hashes, tamper denied, Storage/Cleaner navigation no dispatch");
        }

        public static void CrossVolume(string primary,string nonce,string junction,string second,string secondNonce)
        {
            CheckOwner(primary,nonce);
            Require(Path.GetPathRoot(primary)!=Path.GetPathRoot(second) &&
                Path.GetDirectoryName(junction)==primary &&
                new DirectoryInfo(second).Name=="PA440-Second-"+secondNonce &&
                Regex.IsMatch(secondNonce,@"\A[a-f0-9]{32}\z") &&
                File.ReadAllText(Path.Combine(second,"owner.txt"))==secondNonce,"second-volume fixture guard");
            var file = Path.Combine(second,"sentinel.tmp");
            var before = Fingerprint(file);
            Require(Identity(primary).Volume!=Identity(second).Volume &&
                (File.GetAttributes(junction)&FileAttributes.ReparsePoint)!=0,"different NTFS volume and junction");
            ExpectRejectedScope(junction);
            Require(Fingerprint(file)==before && dispositions==0,"cross-volume target untouched");
            Console.WriteLine("PASS C05 real cross-volume junction rejected, sentinel identity and SHA-256 unchanged");
        }
        private static string ownedParent;
        private static CleanerWindows.Info ownedIdentity;
        private static int scans, dispositions;
        private static Action dispositionBarrier;

        private static CleanerWindows.Info Identity(string path)
        {
            using (var handle = CreateFile(path,0x80,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero))
            {
                CleanerWindows.Info info;
                Require(!handle.IsInvalid, "fixture handle unavailable");
                Require(GetFileInformationByHandle(handle,out info), "fixture identity unavailable");
                Require((info.Attributes & 0x400) == 0, "reparse fixture identity");
                return info;
            }
        }

        public static void CheckOwner(string parent, string nonce)
        {
            var dir = new DirectoryInfo(parent);
            Require(Regex.IsMatch(nonce, @"\A[a-f0-9]{32}\z") &&
                dir.Name == "PA440-Fixture-" + nonce && dir.Parent.FullName ==
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "fixture scope rejected");
            for (var ancestor = dir; ancestor != null; ancestor = ancestor.Parent)
                Require((ancestor.Attributes & FileAttributes.ReparsePoint) == 0, "fixture ancestor rejected");
            var marker = Path.Combine(parent,"owner.txt");
            Require(Identity(marker).Links == 1 && File.ReadAllText(marker) == nonce, "fixture owner rejected");
            var id = Identity(parent);
            if (ownedParent != null) Require(ownedParent == parent && ownedIdentity.SameId(id), "fixture identity changed");
            ownedParent = parent;
            ownedIdentity = id;
        }

        internal static void BeforeDisposition(string finalPath)
        {
            Require(ownedParent != null && ownedIdentity.SameId(Identity(ownedParent)) &&
                finalPath.StartsWith(ownedParent + "\\",StringComparison.OrdinalIgnoreCase), "mutation outside owned fixture");
            if (dispositionBarrier != null) dispositionBarrier();
        }

        private static Action<Stopwatch> enumerationBarrier;
        internal static void BeforeEnumerate(Stopwatch clock)
        {
            if (enumerationBarrier != null) enumerationBarrier(clock);
        }

        private static Action scanBarrier;
        internal static void RecordDisposition() { Interlocked.Increment(ref dispositions); }
        internal static void RecordScan()
        {
            Interlocked.Increment(ref scans);
            var barrier = scanBarrier;
            if (barrier != null) barrier();
        }

        private static string Fingerprint(string file)
        {
            var id = Identity(file);
            using (var sha = System.Security.Cryptography.SHA256.Create())
                return id.Volume + ":" + id.IndexHigh + ":" + id.IndexLow + ":" +
                    Convert.ToBase64String(sha.ComputeHash(File.ReadAllBytes(file)));
        }

        private static void ExpectRejectedScope(string path)
        {
            try { using (var ignored = new CleanerWindows(path,true).Scan(CancellationToken.None)) { } }
            catch (IOException) { return; }
            throw new InvalidOperationException("unsafe root returned preview");
        }

        public static void StageOne(string source,string node,string parent,string evidence,string nonce)
        {
            CheckOwner(parent,nonce);
            try { CheckOwner(parent + "-sibling",nonce); throw new Exception("fixture guard accepted sibling"); }
            catch (InvalidOperationException e) { Require(e.Message == "fixture scope rejected","wrong fixture guard failure"); }
            Root = Directory.CreateDirectory(Path.Combine(parent,"Temp")).FullName;
            string outside = Directory.CreateDirectory(Path.Combine(parent,"Temp-sibling")).FullName;
            string sentinel = Old(outside,"sentinel.tmp","outside");
            string alpha = Old(Root,"alpha.tmp","123");
            string beta = Old(Root,"beta.tmp","12345");
            string gamma = Old(Root,"gamma.temp","1234567");
            string nested = Old(Directory.CreateDirectory(Path.Combine(Root,"child.tmp")).FullName,"inside.tmp","nested");
            string protectedFile = Old(Root,"cookie.tmp","protected");
            string fresh = Path.Combine(Root,"fresh.tmp"); File.WriteAllText(fresh,"fresh");
            string locked = Old(Root,"locked.tmp","locked");
            string linked = Path.Combine(Root,"linked.tmp");
            Require(CreateHardLink(linked,sentinel,IntPtr.Zero),"stage1 hard link fixture");
            bool symlink = CreateSymbolicLink(Path.Combine(Root,"alias.tmp"),sentinel,2) ||
                CreateSymbolicLink(Path.Combine(Root,"alias.tmp"),sentinel,0);
            Console.WriteLine(symlink ? "File symlink fixture available" : "UNTESTED Stage1 file symlink: unavailable");
            string stream = Path.Combine(Root,"stream.tmp");
            var fixture = new[] { sentinel,alpha,beta,gamma,nested,protectedFile,fresh,locked,linked,stream };
            var before = fixture.ToDictionary(file=>file,Fingerprint);
            File.WriteAllLines(Path.Combine(evidence,"fixture-oracle.txt"), fixture.Select(file=>
                (file == protectedFile ? "protected" : Path.GetFileName(file)) + " " + before[file]).ToArray());
            ExpectRejectedScope(Directory.CreateDirectory(Path.Combine(parent,"Downloads")).FullName);
            ExpectRejectedScope(Path.Combine(Root,"junction.tmp"));
            ExpectRejectedScope(Path.GetFileName(Root));
            ExpectRejectedScope(Path.GetPathRoot(Root).Substring(0,2) + "Temp");
            ExpectRejectedScope(@"\\pa440-fixture.invalid\missing\Temp");
            ExpectRejectedScope(@"\\?\" + Root);
            Console.WriteLine("PASS fixture scope guard and pre-scan file ID/hash oracle");

            int beforeGui = scans;
            using (var window = new AgentWindow(source,node))
            {
                window.Show();
                var nav = Field<ListBox>(window,"nav");
                nav.SelectedIndex = 3; Application.DoEvents();
                nav.SelectedIndex = 2; Application.DoEvents();
                var page = Field<CleanerPage>(window,"cleaner");
                Pump(()=>!Field<bool>(page,"busy"));
                Require(scans == beforeGui && dispositions == 0,"C01 navigation must not scan or mutate");
                var scan = Field<Button>(page,"scan");
                using (var lockFile = File.Open(locked,FileMode.Open,FileAccess.Read,FileShare.None))
                {
                    scan.PerformClick();
                    Pump(()=>!Field<bool>(page,"busy"));
                }
                Require(scans == beforeGui + 1 && dispositions == 0,"C01 direct scan dispatch exactly once");
                var grid = Field<DataGridView>(page,"files");
                Require(grid.Rows.Count==3 &&
                    grid.Rows.Cast<DataGridViewRow>().Select(r=>Convert.ToString(r.Cells[2].Value)).OrderBy(n=>n)
                    .SequenceEqual(new[]{"alpha.tmp","beta.tmp","gamma.temp"}),"C02 named eligible rows");
                var coverage = Field<Label>(page,"status").Text;
                int seen = symlink ? 11 : 10;
                Require(coverage.Contains(seen + " mục đã duyệt") && coverage.Contains("3 đủ điều kiện")
                    && coverage.Contains((seen - 3) + " bỏ qua") && !coverage.Contains("cookie.tmp"),"C02 coverage: "+coverage);
                var amount = Field<Label>(page,"amount");
                Require(amount.Text.Contains("15 byte"),"C02 exact selected logical bytes");
                var groups = Field<FlowLayoutPanel>(page,"groups");
                var tmp = groups.Controls.OfType<CheckBox>().Single(check=>Equals(check.Tag,".tmp"));
                tmp.Checked = false;
                Require(amount.Text.Contains("7 byte"),"C03 group deselect");
                tmp.Checked = true;
                var row = grid.Rows.Cast<DataGridViewRow>().Single(r=>Equals(r.Cells[2].Value,"beta.tmp"));
                row.Cells[0].Value = false;
                Require(amount.Text.Contains("10 byte") && tmp.CheckState == CheckState.Indeterminate,"C03 leaf deselect");
                grid.Sort(grid.Columns[3],System.ComponentModel.ListSortDirection.Descending);
                Require(Equals(grid.Rows.Cast<DataGridViewRow>().Single(r=>Equals(r.Cells[2].Value,"beta.tmp")).Cells[0].Value,false)
                    && amount.Text.Contains("10 byte"),"C03 selection follows identity through sort");
                foreach (DataGridViewRow item in grid.Rows) item.Cells[0].Value = false;
                Require(amount.Text.Contains("0 byte") && dispositions == 0,"C03 zero selection is read-only");
                Require(scans == beforeGui + 1,"C03 no additional dispatch");
                using (var bitmap = new Bitmap(window.Width,window.Height))
                {
                    window.DrawToBitmap(bitmap,new Rectangle(Point.Empty,window.Size));
                    bitmap.Save(Path.Combine(evidence,"cleaner-stage1.png"));
                }
                nav.SelectedIndex = 0;
                Require(grid.Rows.Count==0,"C01 invalidated preview on leave");
                nav.SelectedIndex = 2;
                using (var entered = new ManualResetEventSlim())
                using (var release = new ManualResetEventSlim())
                {
                    scanBarrier = () => { entered.Set(); if (!release.Wait(10000)) throw new TimeoutException("fixture barrier"); };
                    try
                    {
                        scan.PerformClick(); Pump(()=>entered.IsSet);
                        Field<Button>(page,"stop").PerformClick();
                        scan.PerformClick();
                        Require(!scan.Enabled && scans==beforeGui+2 && grid.Rows.Count==0,"retry blocked until scan settles");
                    }
                    finally { scanBarrier = null; release.Set(); }
                    Pump(()=>!Field<bool>(page,"busy") && !Field<bool>(window,"optimizerBusy"));
                    Console.WriteLine("cancel diagnostic: rows={0} enabled={1} dispositions={2} status={3}",grid.Rows.Count,scan.Enabled,dispositions,Field<Label>(page,"status").Text);
                    Require(grid.Rows.Count==0 && scan.Enabled && dispositions==0,"cancelled scan cannot publish");
                }
                window.Close();
            }
            Require(fixture.All(file=>Fingerprint(file)==before[file]),"C01-C03 fixture identity or bytes changed");
            var capped = Directory.CreateDirectory(Path.Combine(parent,"Budget")).FullName;
            for (int i=0;i<CleanerWindows.FileLimit+1;i++) Old(capped,"test"+i+".tmp","x");
            using (var limited = new CleanerWindows(capped,true).Scan(CancellationToken.None))
                Require(limited.Partial && limited.Items.Count==CleanerWindows.FileLimit
                    && limited.Seen==CleanerWindows.FileLimit && limited.Bytes==CleanerWindows.FileLimit,"C02 file limit partial");
            var mixed = Directory.CreateDirectory(Path.Combine(parent,"EntryBudget")).FullName;
            for (int i=0;i<CleanerWindows.EntryLimit+1;i++) File.WriteAllBytes(Path.Combine(mixed,"protected"+i+".keep"),new byte[0]);
            using (var limited = new CleanerWindows(mixed,true).Scan(CancellationToken.None))
                Require(limited.Partial && limited.Seen==CleanerWindows.EntryLimit && limited.Items.Count==0,
                    "C02 entry limit partial");
            try
            {
                enumerationBarrier = clock => { throw new IOException("synthetic enumeration failure"); };
                using (var interrupted = new CleanerWindows(capped,true).Scan(CancellationToken.None))
                    Require(interrupted.Partial && interrupted.Seen==0 && interrupted.Items.Count==0,"C02 enumeration fault partial");
                enumerationBarrier = clock => {
                    clock.Stop();
                    typeof(Stopwatch).GetField("elapsed",Private).SetValue(clock,Stopwatch.Frequency*16L);
                };
                using (var expired = new CleanerWindows(capped,true).Scan(CancellationToken.None))
                    Require(expired.Partial && expired.Seen==1 && expired.Items.Count==1,"C02 deterministic scan deadline partial");
            }
            finally { enumerationBarrier = null; }
            var empty = Directory.CreateDirectory(Path.Combine(parent,"Empty")).FullName;
            using (var preview = new CleanerWindows(empty,true).Scan(CancellationToken.None))
                Require(!preview.Partial && preview.Seen==0 && preview.Items.Count==0,"C02 empty preview");
            Console.WriteLine("PASS C02 empty, file/entry caps, injected I/O and monotonic deadline");
            Console.WriteLine("PASS C01/C02/C03; GUI dispatches=1 explicit + 1 cancel barrier; total fixture scans="+scans+"; dispositions="+dispositions);
        }
        [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetFileInformationByHandle(SafeFileHandle handle,out CleanerWindows.Info info);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] private static extern SafeFileHandle CreateFile(string path,uint access,uint sharing,IntPtr security,uint disposition,uint flags,IntPtr template);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] [return:MarshalAs(UnmanagedType.I1)] private static extern bool CreateSymbolicLink(string link,string target,uint flags);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] private static extern bool CreateHardLink(string link,string target,IntPtr reserved);
    }
}
