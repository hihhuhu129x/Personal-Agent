namespace PersonalAgent
{
    using System.Globalization;
    using System.IO;
    using System.Linq;
    using System.Security.Principal;

    // No path, SID, window class or window handle leaves the desktop process.
    internal static class OptimizerWindows
    {
        private const int MaxProcesses = 4096;
        private const uint Alive = 258, Exited = 0;
        private const uint QueryAndWait = 0x00101000;
        private static readonly HashSet<string> ProtectedNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {
            "explorer", "powershell", "pwsh", "powershell_ise", "cmd", "WindowsTerminal", "OpenConsole",
            "conhost", "bash", "wsl", "wslhost", "mintty", "wt", "wezterm-gui", "alacritty", "kitty", "Tabby",
            "MsMpEng", "MpDefenderCoreService", "NisSrv", "MSASCuiL", "SecurityHealthSystray", "SecHealthUI",
            "SecurityHealthService", "Sense", "smartscreen", "ApplicationFrameHost", "Taskmgr", "mmc",
            "PersonalAgent", "node", "csrss", "lsass", "winlogon", "services", "svchost", "dwm"
        };

        internal sealed class ProcessHandle : SafeHandleZeroOrMinusOneIsInvalid
        {
            private ProcessHandle() : base(true) {}
            protected override bool ReleaseHandle() { return CloseHandle(handle); }
        }

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct ProcessEntry
        {
            internal uint Size, Usage, Pid;
            internal IntPtr Heap;
            internal uint Module, Threads, Parent;
            internal int Priority;
            internal uint Flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string Exe;
        }

        internal sealed class Window
        {
            internal readonly IntPtr Handle;
            internal readonly uint Thread;
            internal readonly string Class;
            internal Window(IntPtr handle, uint thread, string name) { Handle = handle; Thread = thread; Class = name; }
            internal bool Matches(Window other)
            { return other != null && Handle == other.Handle && Thread == other.Thread && Class == other.Class; }
        }

        internal sealed class Identity
        {
            internal readonly uint Pid, Session;
            internal readonly long Birth;
            internal readonly string Sid, Image, Name;
            internal readonly Window Main;
            internal readonly uint Integrity, Elevated, UiAccess, AppContainer;
            internal readonly bool Restricted;

            internal Identity(uint pid, uint session, long birth, string sid, string image, Window main,
                uint integrity, uint elevated, uint uiAccess, uint appContainer, bool restricted)
            {
                Pid = pid; Session = session; Birth = birth; Sid = sid; Image = image;
                Name = DisplayName(Path.GetFileNameWithoutExtension(image)); Main = main;
                Integrity = integrity; Elevated = elevated; UiAccess = uiAccess; AppContainer = appContainer; Restricted = restricted;
            }

            internal bool Matches(Identity other)
            {
                return other != null && Pid == other.Pid && Birth == other.Birth && Session == other.Session
                    && Sid == other.Sid && SamePath(Image, other.Image) && Integrity == other.Integrity
                    && Elevated == other.Elevated && UiAccess == other.UiAccess && AppContainer == other.AppContainer
                    && Restricted == other.Restricted;
            }
        }

        internal sealed class Survey
        {
            private readonly Dictionary<uint, ProcessEntry> entries = new Dictionary<uint, ProcessEntry>();
            private readonly Dictionary<uint, List<Window>> windows = new Dictionary<uint, List<Window>>();
            private readonly HashSet<uint> agentTree = new HashSet<uint>();
            private readonly uint self;
            private readonly Identity user;
            private readonly string windowsDirectory = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
            private readonly string[] securityLocations;
            internal bool Complete { get; private set; }
            internal int Observed { get { return entries.Count; } }
            internal IEnumerable<uint> WindowPids { get { return windows.Keys; } }
            internal IEnumerable<uint> ProcessPids { get { return entries.Keys; } }
            internal bool HasWindow(uint pid) { return windows.ContainsKey(pid); }

            internal Survey(string[] security, CancellationToken token)
            {
                self = GetCurrentProcessId();
                securityLocations = security;
                using (var process = OpenProcess(QueryAndWait, false, self)) user = ReadIdentity(process, self, null);
                using (var snapshot = CreateToolhelp32Snapshot(2, 0))
                {
                    var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
                    if (!snapshot.IsInvalid && Process32First(snapshot, ref entry))
                    {
                        do { entries[entry.Pid] = entry; }
                        while (entries.Count < MaxProcesses && Process32Next(snapshot, ref entry));
                        Complete = entries.Count < MaxProcesses && Marshal.GetLastWin32Error() == 18;
                    }
                }
                token.ThrowIfCancellationRequested();
                var ancestors = new HashSet<uint>();
                for (uint pid = self; ancestors.Add(pid);)
                {
                    ProcessEntry parent;
                    if (!entries.TryGetValue(pid, out parent) || parent.Parent == 0) break;
                    pid = parent.Parent;
                }
                foreach (uint start in entries.Keys)
                {
                    uint pid = start;
                    var seen = new HashSet<uint>();
                    ProcessEntry item;
                    while (seen.Add(pid) && entries.TryGetValue(pid, out item))
                    {
                        if (pid == self || ancestors.Contains(start)) { agentTree.Add(start); break; }
                        pid = item.Parent;
                    }
                }
                int counted = 0;
                bool finished = EnumWindows((hwnd, unused) => {
                    if (++counted > MaxProcesses || token.IsCancellationRequested) return false;
                    uint pid;
                    uint thread = GetWindowThreadProcessId(hwnd, out pid);
                    Window window = ReadWindow(hwnd, pid, thread, false);
                    if (window != null)
                    {
                        List<Window> list;
                        if (!windows.TryGetValue(pid, out list)) windows.Add(pid, list = new List<Window>());
                        if (list.Count < 2) list.Add(window);
                    }
                    return true;
                }, IntPtr.Zero);
                Complete &= finished;
                token.ThrowIfCancellationRequested();
            }

            internal string Name(uint pid)
            {
                ProcessEntry entry;
                return entries.TryGetValue(pid, out entry) ? DisplayName(Path.GetFileNameWithoutExtension(entry.Exe)) : "";
            }

            internal Window Main(uint pid)
            {
                List<Window> list;
                return windows.TryGetValue(pid, out list) && list.Count == 1 ? list[0] : null;
            }

            internal string Eligibility(uint pid, ProcessHandle process, Identity target)
            {
                if (pid <= 4 || target != null && target.Session == 0) return "system";
                if (agentTree.Contains(pid) || ProtectedNames.Contains(Name(pid))) return "protected";
                if (target == null || user == null || !Complete) return "unverified";
                if (target.Session != user.Session || target.Sid != user.Sid) return "protected";
                if (String.IsNullOrEmpty(windowsDirectory) || !Path.IsPathRooted(target.Image) || target.Image.StartsWith(@"\\"))
                    return "unverified";
                if (Inside(target.Image, windowsDirectory)) return "system";
                if (ProtectedNames.Contains(target.Name)) return "protected";
                if (target.Elevated != 0 || target.UiAccess != 0 || target.Integrity != 8192
                    || target.Integrity != user.Integrity || target.AppContainer != 0 || target.Restricted) return "protected";
                if (securityLocations == null) return "unverified";
                if (securityLocations.Any(location => SamePath(location, target.Image)
                    || Inside(target.Image, Path.GetDirectoryName(location)))) return "protected";
                bool critical;
                uint protection;
                if (!IsProcessCritical(process, out critical)
                    || !GetProcessInformation(process, 7, out protection, sizeof(uint))) return "unverified";
                if (critical || protection != 0xfffffffe) return "protected";
                if (target.Main == null || !target.Main.Matches(ReadWindow(target.Main.Handle, pid, target.Main.Thread, true)))
                    return windows.ContainsKey(pid) ? "unsupported" : "background";
                return "eligible";
            }
        }

        internal static string DisplayName(string value)
        {
            if (String.IsNullOrWhiteSpace(value)) return "Tiến trình";
            var label = new StringBuilder();
            foreach (char c in value)
            {
                var category = Char.GetUnicodeCategory(c);
                if (category != UnicodeCategory.Control && category != UnicodeCategory.Format) label.Append(c);
                if (label.Length == 60) break;
            }
            return label.Length == 0 ? "Tiến trình" : label.ToString();
        }

        private static bool SamePath(string left, string right) { return String.Equals(left, right, StringComparison.OrdinalIgnoreCase); }
        private static bool Inside(string path, string directory)
        {
            return !String.IsNullOrEmpty(directory) && path.StartsWith(directory.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
        }

        internal static ProcessHandle Open(uint pid) { return OpenProcess(QueryAndWait, false, pid); }

        internal static Identity ReadIdentity(ProcessHandle process, uint pid, Window window)
        {
            if (process.IsInvalid || WaitForSingleObject(process, 0) != Alive) return null;
            long birth, exit, kernel, user;
            if (!GetProcessTimes(process, out birth, out exit, out kernel, out user) || birth <= 0) return null;
            var image = new StringBuilder(1024);
            uint length = (uint)image.Capacity;
            if (!QueryFullProcessImageName(process, 0, image, ref length) || length == 0) return null;
            ProcessHandle token;
            if (!OpenProcessToken(process, 8, out token)) return null;
            using (token)
            {
                uint session, elevated, uiAccess, appContainer, integrity;
                if (!TokenNumber(token, 12, out session) || !TokenNumber(token, 20, out elevated)
                    || !TokenNumber(token, 26, out uiAccess) || !TokenNumber(token, 29, out appContainer)
                    || !TokenIntegrity(token, out integrity)) return null;
                try
                {
                    using (var identity = new WindowsIdentity(token.DangerousGetHandle()))
                    {
                        if (identity.User == null || WaitForSingleObject(process, 0) != Alive) return null;
                        return new Identity(pid, session, birth, identity.User.Value, image.ToString(), window,
                            integrity, elevated, uiAccess, appContainer, IsTokenRestricted(token));
                    }
                }
                catch (System.Security.SecurityException) { return null; }
                catch (ArgumentException) { return null; }
            }
        }

        private static bool TokenNumber(ProcessHandle token, int kind, out uint value)
        {
            uint size;
            return GetTokenNumber(token, kind, out value, sizeof(uint), out size) && size == sizeof(uint);
        }

        private static bool TokenIntegrity(ProcessHandle token, out uint value)
        {
            value = 0;
            uint size;
            GetTokenInformation(token, 25, IntPtr.Zero, 0, out size);
            if (size < IntPtr.Size || size > 256) return false;
            IntPtr buffer = Marshal.AllocHGlobal((int)size);
            try
            {
                if (!GetTokenInformation(token, 25, buffer, size, out size)) return false;
                var sid = Marshal.ReadIntPtr(buffer);
                if (sid == IntPtr.Zero || !IsValidSid(sid)) return false;
                byte count = Marshal.ReadByte(GetSidSubAuthorityCount(sid));
                if (count == 0) return false;
                value = (uint)Marshal.ReadInt32(GetSidSubAuthority(sid, (uint)(count - 1)));
                return true;
            }
            finally { Marshal.FreeHGlobal(buffer); }
        }

        private static Window ReadWindow(IntPtr hwnd, uint pid, uint thread, bool requireEnabled)
        {
            uint owner;
            if (thread == 0 || GetWindowThreadProcessId(hwnd, out owner) != thread || owner != pid
                || !IsWindowVisible(hwnd) || (requireEnabled && !IsWindowEnabled(hwnd))
                || GetWindow(hwnd, 4) != IntPtr.Zero) return null;
            int style = GetWindowLong(hwnd, -16), extended = GetWindowLong(hwnd, -20);
            if ((style & 0x40080000) != 0x00080000 || (extended & 0x08000080) != 0) return null;
            int cloaked;
            if (DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int)) != 0 || cloaked != 0) return null;
            var name = new StringBuilder(256);
            return RealGetWindowClass(hwnd, name, (uint)name.Capacity) == 0 ? null : new Window(hwnd, thread, name.ToString());
        }

        private static string DesktopName(IntPtr desktop)
        {
            var name = new StringBuilder(256);
            uint needed;
            return desktop != IntPtr.Zero && GetUserObjectInformation(desktop, 2, name, 512, out needed) ? name.ToString() : null;
        }

        private static bool OnInputDesktop()
        {
            IntPtr input = OpenInputDesktop(0, false, 1);
            if (input == IntPtr.Zero) return false;
            try
            {
                string active = DesktopName(input);
                return active != null && active == DesktopName(GetThreadDesktop(GetCurrentThreadId()));
            }
            finally { CloseDesktop(input); }
        }

        internal static string RequestClose(Identity expected, ProcessHandle process, Survey survey, CancellationToken token,
            Func<Func<string>, string> dispatch)
        {
            if (expected.Main == null) return "unsupported";
            if (process.IsInvalid)
                return Marshal.GetLastWin32Error() == 87 ? "exited-before" : "unverified";
            if (WaitForSingleObject(process, 0) == Exited) return "exited-before";
            var target = ReadIdentity(process, expected.Pid, survey.Main(expected.Pid));
            if (target == null) return "unverified";
            if (!expected.Matches(target) || !expected.Main.Matches(target.Main)) return "changed";
            string policy = survey.Eligibility(expected.Pid, process, target);
            if (policy != "eligible") return policy;
            if (!OnInputDesktop()) return "unsupported";
            return dispatch(() => {
                if (token.IsCancellationRequested) return "cancelled";
                uint state = WaitForSingleObject(process, 0);
                if (state != Alive) return state == Exited ? "exited-before" : "unverified";
                uint pid;
                if (GetWindowThreadProcessId(target.Main.Handle, out pid) != target.Main.Thread || pid != target.Pid
                    || !IsWindowVisible(target.Main.Handle) || !IsWindowEnabled(target.Main.Handle)) return "changed";
                return PostMessage(target.Main.Handle, 0x0010, IntPtr.Zero, IntPtr.Zero) ? "sent"
                    : Marshal.GetLastWin32Error() == 5 ? "protected" : "unverified";
            });
        }

        internal static string Observe(Identity identity, ProcessHandle process, CancellationToken token)
        {
            var elapsed = Stopwatch.StartNew();
            while (elapsed.ElapsedMilliseconds < 3200)
            {
                uint state = WaitForSingleObject(process, (uint)Math.Max(0, Math.Min(80, 3200 - elapsed.ElapsedMilliseconds)));
                if (state == Exited) return "closed";
                if (state != Alive) return "unverified";
                if (token.IsCancellationRequested) return "sent-cancelled";
            }
            var survey = new Survey(null, token);
            if (WaitForSingleObject(process, 0) == Exited) return "closed";
            if (!survey.Complete) return "timeout";
            return survey.HasWindow(identity.Pid) ? "sent-running" : "sent-background";
        }

        internal static bool NewInstance(Identity expected, long dispatchTime, string[] security, CancellationToken token)
        {
            var survey = new Survey(security, token);
            foreach (uint pid in survey.ProcessPids)
            {
                token.ThrowIfCancellationRequested();
                if (!String.Equals(survey.Name(pid), expected.Name, StringComparison.OrdinalIgnoreCase)) continue;
                using (var handle = Open(pid))
                {
                    var other = ReadIdentity(handle, pid, survey.Main(pid));
                    if (other != null && other.Birth > dispatchTime && other.Session == expected.Session
                        && other.Sid == expected.Sid && SamePath(other.Image, expected.Image)) return true;
                }
            }
            return false;
        }

        private delegate bool EnumWindowCallback(IntPtr window, IntPtr context);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern ProcessHandle OpenProcess(uint access, bool inherit, uint pid);
        [DllImport("kernel32.dll")] private static extern uint GetCurrentProcessId();
        [DllImport("kernel32.dll")] private static extern uint GetCurrentThreadId();
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool CloseHandle(IntPtr handle);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern uint WaitForSingleObject(ProcessHandle handle, uint milliseconds);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GetProcessTimes(ProcessHandle handle, out long creation,
            out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool QueryFullProcessImageName(
            ProcessHandle handle, uint flags, StringBuilder path, ref uint length);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool IsProcessCritical(ProcessHandle handle, out bool critical);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern bool GetProcessInformation(ProcessHandle handle,
            int kind, out uint data, uint length);
        [DllImport("kernel32.dll", SetLastError=true)] private static extern ProcessHandle CreateToolhelp32Snapshot(uint flags, uint pid);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool Process32First(ProcessHandle handle, ref ProcessEntry row);
        [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool Process32Next(ProcessHandle handle, ref ProcessEntry row);
        [DllImport("advapi32.dll", SetLastError=true)] private static extern bool OpenProcessToken(ProcessHandle process, uint access, out ProcessHandle token);
        [DllImport("advapi32.dll", SetLastError=true, EntryPoint="GetTokenInformation")] private static extern bool GetTokenNumber(
            ProcessHandle token, int kind, out uint value, uint size, out uint actual);
        [DllImport("advapi32.dll", SetLastError=true)] private static extern bool GetTokenInformation(ProcessHandle token, int kind,
            IntPtr buffer, uint size, out uint actual);
        [DllImport("advapi32.dll")] private static extern bool IsTokenRestricted(ProcessHandle token);
        [DllImport("advapi32.dll")] private static extern bool IsValidSid(IntPtr sid);
        [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthorityCount(IntPtr sid);
        [DllImport("advapi32.dll")] private static extern IntPtr GetSidSubAuthority(IntPtr sid, uint index);
        [DllImport("user32.dll")] private static extern bool EnumWindows(EnumWindowCallback callback, IntPtr data);
        [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
        [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
        [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
        [DllImport("user32.dll")] private static extern IntPtr GetWindow(IntPtr window, uint command);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowLong(IntPtr window, int index);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern uint RealGetWindowClass(IntPtr window, StringBuilder name, uint size);
        [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] private static extern bool PostMessage(
            IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
        [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr window, uint attribute, out int value, int size);
        [DllImport("user32.dll", SetLastError=true)] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
        [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
        [DllImport("user32.dll")] private static extern IntPtr GetThreadDesktop(uint thread);
        [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool GetUserObjectInformation(
            IntPtr handle, int index, StringBuilder data, uint length, out uint needed);
    }
}
