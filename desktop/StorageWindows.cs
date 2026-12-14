namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.Globalization;
    using System.IO;
    using System.Runtime.InteropServices;
    using System.Security.Principal;
    using System.Text;
    using Microsoft.Win32.SafeHandles;

    public static class StorageWindows
    {
        private const int Reparse = 0x400, Directory = 0x10, Offline = 0x1000, Recall = 0x440000;
        private const int BufferSize = 65536, StagingLimit = 12 * 1024 * 1024;
        private const int ShareReadWrite = 3, ReadAttributes = 0x80, Synchronize = 0x100000;
        private static readonly Encoding StrictUnicode = new UnicodeEncoding(false, false, true);

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeName { internal ushort Length, Capacity; internal IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Attributes
        {
            internal int Length;
            internal IntPtr Root, Name;
            internal int Flags;
            internal IntPtr Security, Quality;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct IoStatus { internal IntPtr Status, Information; }

        [DllImport("ntdll.dll")]
        private static extern int NtOpenFile(out SafeFileHandle handle, int access, ref Attributes attributes,
            out IoStatus status, int sharing, int options);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(string name, int access, int share, IntPtr security,
            int disposition, int flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder name, int length, int flags);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        private static extern uint GetDriveTypeW(string root);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint QueryDosDeviceW(string drive, StringBuilder target, int capacity);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool GetVolumeInformationByHandleW(SafeFileHandle handle, IntPtr volumeName,
            int length, IntPtr serial, IntPtr maximum, IntPtr flags, StringBuilder filesystem, int filesystemLength);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle handle, int kind, [Out] byte[] bytes, int capacity);

        private struct Identity : IEquatable<Identity>
        {
            internal ulong Volume, Low, High;
            public bool Equals(Identity x) { return Volume == x.Volume && Low == x.Low && High == x.High; }
            public override bool Equals(object x) { return x is Identity && Equals((Identity)x); }
            public override int GetHashCode() { return Volume.GetHashCode() ^ Low.GetHashCode() ^ High.GetHashCode(); }
        }

        private sealed class Issue : IOException
        {
            internal readonly string Code;
            internal Issue(string code) : base(code) { Code = code; }
        }

        private sealed class FileSample
        {
            internal string Name;
            internal Identity Id;
            internal long Logic;
            internal long? Allocated;
        }

        private sealed class Branch
        {
            internal string Name;
            internal Identity Id;
            internal bool Invalid, Partial;
            internal readonly List<FileSample> Files = new List<FileSample>();
            internal readonly List<Branch> Children = new List<Branch>();
        }

        private sealed class Scan
        {
            internal readonly StorageScanRequest Request;
            internal readonly Stopwatch Clock = Stopwatch.StartNew();
            internal readonly DateTime Started = DateTime.UtcNow;
            internal readonly Func<bool> Stopped;
            internal readonly Action<byte[]> Progress;
            internal readonly Action Barrier;
            internal readonly Action<string> BeforeEntry;
            internal readonly Func<int?> EnumerationFault;
            internal int Visited, Invalidated, Staging, OpenHandles;
            internal long LastProgress;
            internal readonly Dictionary<string, int> Counts = new Dictionary<string, int>(StringComparer.Ordinal) {
                { "skippedSensitive", 0 }, { "skippedLinks", 0 }, { "skippedNames", 0 }, { "skippedOtherVolume", 0 },
                { "skippedHardLinks", 0 }, { "skippedCloud", 0 }, { "unreadable", 0 }
            };
            internal readonly SortedSet<string> Limits = new SortedSet<string>(StringComparer.Ordinal);
            internal Scan(StorageScanRequest request, Func<bool> stopped, Action<byte[]> progress,
                Action barrier, Func<int?> enumerationFault, Action<string> beforeEntry)
            { Request = request; Stopped = stopped; Progress = progress; Barrier = barrier; EnumerationFault = enumerationFault; BeforeEntry = beforeEntry; }

            internal bool StopWalking()
            {
                if (Stopped()) throw new Issue("cancelled");
                if (Clock.ElapsedMilliseconds < StorageScanContract.ScanMs) return false;
                Limits.Add("time-limit");
                return true;
            }

            internal bool Stage(int bytes, int depth)
            {
                if (Staging + bytes + (depth + 1) * BufferSize > StagingLimit)
                { Limits.Add("output-limit"); return false; }
                Staging += bytes;
                return true;
            }

            internal void Pulse()
            {
                if (Progress == null || Clock.ElapsedMilliseconds - LastProgress < 100) return;
                LastProgress = Clock.ElapsedMilliseconds;
                Progress(StorageScanContract.Serialize(new Dictionary<string, object> { { "version", 1 },
                    { "kind", "progress" }, { "owner", Request.Owner() }, { "phase", "enumerating" },
                    { "visitedEntries", Visited } }));
            }
        }

        private sealed class Pin : IDisposable
        {
            internal readonly SafeFileHandle Handle;
            private readonly Scan scan;
            internal Pin(SafeFileHandle handle, Scan scan)
            {
                if (handle == null || handle.IsInvalid || scan.OpenHandles == 66)
                {
                    if (handle != null) handle.Dispose();
                    throw new Issue("unreadable");
                }
                Handle = handle;
                this.scan = scan;
                scan.OpenHandles++;
            }
            public void Dispose() { Handle.Dispose(); scan.OpenHandles--; }
        }

        private static byte[] Info(Pin pin, int kind, int length)
        {
            var buffer = new byte[length];
            return GetFileInformationByHandleEx(pin.Handle, kind, buffer, length) ? buffer : null;
        }

        private static Identity FileId(Pin pin)
        {
            byte[] id = Info(pin, 18, 24);
            if (id == null) throw new Issue("unreadable");
            var identity = new Identity { Volume = BitConverter.ToUInt64(id, 0), Low = BitConverter.ToUInt64(id, 8),
                High = BitConverter.ToUInt64(id, 16) };
            if (identity.Low == 0 && identity.High == 0) throw new Issue("unreadable");
            return identity;
        }

        private static string FinalPath(Pin pin, int flags)
        {
            var path = new StringBuilder(512);
            uint length = GetFinalPathNameByHandleW(pin.Handle, path, path.Capacity, flags);
            if (length >= path.Capacity && length < 32768)
            {
                path = new StringBuilder(checked((int)length + 1));
                length = GetFinalPathNameByHandleW(pin.Handle, path, path.Capacity, flags);
            }
            if (length == 0 || length >= path.Capacity) throw new Issue("unreadable");
            return path.ToString();
        }

        private static string Mapping(string drive)
        {
            var mapping = new StringBuilder(1024);
            if (QueryDosDeviceW(drive, mapping, mapping.Capacity) == 0) throw new Issue("unsupported-volume");
            string value = mapping.ToString().Split('\0')[0];
            if (!System.Text.RegularExpressions.Regex.IsMatch(value, @"\A\\Device\\HarddiskVolume[0-9]+\z",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase | System.Text.RegularExpressions.RegexOptions.CultureInvariant))
                throw new Issue("unsupported-volume");
            return value;
        }

        private static Pin OpenRelative(Pin parent, string child, Scan scan, bool listing)
        {
            if (!StoragePolicy.SafeComponent(child) || StoragePolicy.Sensitive(child)) throw new Issue("invalid-scope");
            IntPtr text = Marshal.StringToHGlobalUni(child);
            IntPtr name = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NativeName)));
            try
            {
                var unicode = new NativeName { Buffer = text, Length = (ushort)(child.Length * 2),
                    Capacity = (ushort)(child.Length * 2 + 2) };
                Marshal.StructureToPtr(unicode, name, false);
                var attrs = new Attributes { Length = Marshal.SizeOf(typeof(Attributes)), Name = name,
                    Root = parent.Handle.DangerousGetHandle(), Flags = 0x40 | 0x1000 };
                SafeFileHandle h;
                IoStatus status;
                int nt = NtOpenFile(out h, ReadAttributes | Synchronize | (listing ? 1 : 0), ref attrs,
                    out status, ShareReadWrite, 0x00200000 | 0x20);
                GC.KeepAlive(parent);
                if (nt < 0)
                {
                    if (h != null) h.Dispose();
                    throw new Issue(nt == unchecked((int)0xC000050B) ? "skippedLinks" : "unreadable");
                }
                return new Pin(h, scan);
            }
            finally { Marshal.FreeHGlobal(name); Marshal.FreeHGlobal(text); }
        }

        internal static string TagReject(int attributes, int tag)
        {
            if ((attributes & (Offline | Recall)) != 0 || (unchecked((uint)tag) & 0xFFFF0FFFu) == 0x9000001Au)
                return "skippedCloud";
            return (attributes & Reparse) != 0 ? "skippedLinks" : null;
        }

        private static int VerifyTag(Pin file, bool directory)
        {
            byte[] meta = Info(file, 9, 8);
            if (meta == null) throw new Issue("unreadable");
            int attrs = BitConverter.ToInt32(meta, 0);
            string rejected = TagReject(attrs, BitConverter.ToInt32(meta, 4));
            if (rejected != null) throw new Issue(rejected);
            if (((attrs & Directory) != 0) != directory) throw new Issue("branch-changed");
            return attrs;
        }

        private static void VerifyIdentity(Pin file, Identity expected)
        {
            Identity actual = FileId(file);
            if (actual.Volume != expected.Volume) throw new Issue("skippedOtherVolume");
            if (!actual.Equals(expected)) throw new Issue("branch-changed");
        }

        private static Pin OpenDirectory(Pin parent, string name, Identity expected, Scan state)
        {
            using (Pin meta = OpenRelative(parent, name, state, false))
            {
                VerifyTag(meta, true);
                VerifyIdentity(meta, expected);
                Pin list = OpenRelative(parent, name, state, true);
                try { VerifyTag(list, true); VerifyIdentity(list, expected); return list; }
                catch { list.Dispose(); throw; }
            }
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct FirstExtent
        {
            internal uint Count;
            internal long StartingVcn, NextVcn, Lcn;
        }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool DeviceIoControl(SafeFileHandle file, uint code, ref long start,
            int inputBytes, out FirstExtent extent, int capacity, out int returned, IntPtr overlapped);

        private static long? DefaultStreamAllocation(Pin file, int attrs, long standardAllocation)
        {
            long reported = standardAllocation;
            if ((attrs & 0xA00) != 0)
            {
                byte[] compressed = Info(file, 8, 16);
                if (compressed == null) return null;
                reported = BitConverter.ToInt64(compressed, 0);
            }
            if (reported < 0) return null;
            if (reported == 0) return 0;

            // NTFS may include resident storage in AllocationSize. Query from VCN zero
            // to establish nonresidency before using the stream's allocation metadata.
            long start = 0;
            FirstExtent first;
            int returned;
            bool ok = DeviceIoControl(file.Handle, 0x90073, ref start, 8, out first, 32, out returned, IntPtr.Zero);
            if (!ok)
            {
                int error = Marshal.GetLastWin32Error();
                if (error == 38) return 0; // ERROR_HANDLE_EOF at the first VCN: no extents.
                if (error != 234) return null; // ERROR_MORE_DATA may still supply the first extent.
            }
            return returned == 32 && first.Count == 1 && first.StartingVcn == 0
                && first.NextVcn > 0 && first.Lcn >= -1 ? (long?)reported : null;
        }

        private static void CaptureFile(Pin parent, Branch branch, string name, Identity expected, Scan state, int depth)
        {
            using (Pin file = OpenRelative(parent, name, state, false))
            {
                int attrs = VerifyTag(file, false);
                VerifyIdentity(file, expected);
                byte[] standard = Info(file, 1, 24);
                if (standard == null || standard[20] != 0 || standard[21] != 0) throw new Issue("unreadable");
                if (BitConverter.ToInt32(standard, 16) != 1) throw new Issue("skippedHardLinks");
                long logical = BitConverter.ToInt64(standard, 8);
                if (logical < 0) throw new Issue("unreadable");
                long? allocation = DefaultStreamAllocation(file, attrs, BitConverter.ToInt64(standard, 0));
                if (VerifyTag(file, false) != attrs) throw new Issue("branch-changed");
                byte[] current = Info(file, 1, 24);
                if (current == null || current[20] != 0 || current[21] != 0) throw new Issue("unreadable");
                if (BitConverter.ToInt32(current, 16) != 1) throw new Issue("skippedHardLinks");
                if (BitConverter.ToInt64(current, 8) != logical || BitConverter.ToInt64(current, 0) != BitConverter.ToInt64(standard, 0))
                    throw new Issue("branch-changed");
                if (!state.Stage(144 + name.Length * 2, depth)) { branch.Partial = true; return; }
                branch.Files.Add(new FileSample { Name = name, Id = expected, Logic = logical, Allocated = allocation });
            }
        }

        private static void CountIssue(Branch branch, Scan state, string code)
        {
            if (state.Counts.ContainsKey(code)) state.Counts[code]++;
            else if (code == "branch-changed") state.Invalidated++;
            if (code == "unreadable" || code == "branch-changed")
            { branch.Partial = true; state.Limits.Add(code); }
        }

        private static void Entry(Pin parent, Branch branch, string name, int attrs, int tag, Identity identity,
            Scan state, int depth)
        {
            if (!StoragePolicy.SafeComponent(name)) { state.Counts["skippedNames"]++; return; }
            if (StoragePolicy.Sensitive(name)) { state.Counts["skippedSensitive"]++; return; }
            string rejected = TagReject(attrs, tag);
            if (rejected != null) { state.Counts[rejected]++; return; }
            try
            {
                if ((attrs & Directory) == 0) { CaptureFile(parent, branch, name, identity, state, depth); return; }
                if (depth >= StorageScanContract.DepthLimit)
                { branch.Partial = true; state.Limits.Add("depth-limit"); return; }
                if (!state.Stage(160 + name.Length * 2, depth + 1)) { branch.Partial = true; return; }
                using (Pin child = OpenDirectory(parent, name, identity, state))
                {
                    var subtree = new Branch { Name = name, Id = identity };
                    Walk(child, subtree, state, depth + 1);
                    try { VerifyTag(child, true); }
                    catch (Issue)
                    {
                        state.Invalidated += PendingFiles(subtree);
                        branch.Partial = true;
                        state.Limits.Add("branch-changed");
                        return;
                    }
                    branch.Children.Add(subtree);
                }
            }
            catch (Issue error)
            {
                if (error.Code == "cancelled") throw;
                CountIssue(branch, state, error.Code);
            }
        }

        private static void Walk(Pin parent, Branch branch, Scan scan, int depth)
        {
            var data = new byte[BufferSize];
            bool first = true;
            while (!scan.StopWalking())
            {
                Array.Clear(data, 0, data.Length);
                int? injected = scan.EnumerationFault == null ? (int?)null : scan.EnumerationFault();
                if (injected.HasValue || !GetFileInformationByHandleEx(parent.Handle, first ? 20 : 19, data, data.Length))
                {
                    int error = injected ?? Marshal.GetLastWin32Error();
                    if (error != 18) { branch.Partial = true; scan.Limits.Add("io-error"); }
                    return;
                }
                first = false;
                int offset = 0;
                for (;;)
                {
                    if (scan.StopWalking()) { branch.Partial = true; return; }
                    if (offset > data.Length - 88)
                    { branch.Partial = true; scan.Limits.Add("io-error"); return; }
                    int next = BitConverter.ToInt32(data, offset), length = BitConverter.ToInt32(data, offset + 60);
                    if (length < 2 || (length & 1) != 0 || length > data.Length - offset - 88
                        || next != 0 && (next < 88 + length || next > data.Length - offset - 88 || (next & 7) != 0))
                    { branch.Partial = true; scan.Limits.Add("io-error"); return; }
                    string name;
                    try { name = StrictUnicode.GetString(data, offset + 88, length); }
                    catch (DecoderFallbackException) { name = null; }
                    if (name != "." && name != "..")
                    {
                        if (scan.Visited == StorageScanContract.EntryLimit)
                        { branch.Partial = true; scan.Limits.Add("entry-limit"); return; }
                        scan.Visited++;
                        scan.Pulse();
                        if (scan.BeforeEntry != null && depth == 0 && name != null) scan.BeforeEntry(name);
                        var expected = new Identity { Volume = branch.Id.Volume, Low = BitConverter.ToUInt64(data, offset + 72),
                            High = BitConverter.ToUInt64(data, offset + 80) };
                        Entry(parent, branch, name, BitConverter.ToInt32(data, offset + 56),
                            BitConverter.ToInt32(data, offset + 68), expected, scan, depth);
                    }
                    if (next == 0) break;
                    offset += next;
                }
            }
            branch.Partial = true;
        }

        private static int PendingFiles(Branch branch)
        {
            if (branch.Invalid) return 0;
            int files = branch.Files.Count;
            foreach (Branch child in branch.Children) files += PendingFiles(child);
            return files;
        }

        private static void CommitChildren(Pin parent, Branch branch, Scan state)
        {
            foreach (Branch child in branch.Children)
            {
                try
                {
                    if (state.StopWalking()) throw new Issue("time-limit");
                    using (Pin current = OpenDirectory(parent, child.Name, child.Id, state))
                    {
                        CommitChildren(current, child, state);
                        VerifyIdentity(current, child.Id);
                        VerifyTag(current, true);
                    }
                    if (child.Partial) branch.Partial = true;
                }
                catch (Issue error)
                {
                    if (error.Code == "cancelled") throw;
                    state.Invalidated += PendingFiles(child);
                    child.Invalid = true;
                    branch.Partial = true;
                    state.Limits.Add(error.Code == "time-limit" ? "time-limit" : "branch-changed");
                }
            }
        }

        private static Pin Volume(Scan state, string drive, string mapping)
        {
            if (GetDriveTypeW(drive + "\\") != 3) throw new Issue("unsupported-volume");
            // Use the captured local device, not the mutable DOS drive alias, for the first open.
            var pin = new Pin(CreateFileW(@"\\?\GLOBALROOT" + mapping + "\\", ReadAttributes | Synchronize | 1, ShareReadWrite,
                IntPtr.Zero, 3, 0x02200000, IntPtr.Zero), state);
            try
            {
                VerifyTag(pin, true);
                var fs = new StringBuilder(32);
                if (!GetVolumeInformationByHandleW(pin.Handle, IntPtr.Zero, 0, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, fs, fs.Capacity)
                    || fs.ToString() != "NTFS" || !FinalPath(pin, 1).EndsWith("}\\", StringComparison.Ordinal)
                    || !String.Equals(FinalPath(pin, 2).TrimEnd('\\'), mapping, StringComparison.OrdinalIgnoreCase))
                    throw new Issue("unsupported-volume");
                return pin;
            }
            catch { pin.Dispose(); throw; }
        }

        private static Pin RootComponent(Pin parent, string name, ulong volume, Scan state)
        {
            using (Pin meta = OpenRelative(parent, name, state, false))
            {
                VerifyTag(meta, true);
                Identity id = FileId(meta);
                string canonical = FinalPath(meta, 1);
                string prefix = FinalPath(parent, 1).TrimEnd('\\') + "\\";
                string leaf = canonical.Substring(canonical.LastIndexOf('\\') + 1);
                if (StoragePolicy.Sensitive(leaf)) throw new Issue("sensitive-scope");
                if (!StoragePolicy.SafeComponent(leaf) || id.Volume != volume
                    || !String.Equals(canonical, prefix + name, StringComparison.OrdinalIgnoreCase))
                    throw new Issue("invalid-scope");
                var list = OpenRelative(parent, name, state, true);
                try
                {
                    VerifyTag(list, true);
                    if (!FileId(list).Equals(id) || !String.Equals(FinalPath(list, 1), canonical, StringComparison.Ordinal))
                        throw new Issue("root-changed");
                    return list;
                }
                catch { list.Dispose(); throw; }
            }
        }

        private static Dictionary<string, object> ScanRoot(Scan state)
        {
            string root = state.Request.Root, drive = root.Substring(0, 2).ToUpperInvariant();
            string expected = Mapping(drive);
            var pins = new List<Pin>();
            var names = new List<string>();
            var ids = new List<Identity>();
            try
            {
                Pin current = Volume(state, drive, expected);
                pins.Add(current);
                Identity id = FileId(current);
                names.Add(FinalPath(current, 1));
                ids.Add(id);
                if (root.Length > 3)
                {
                    foreach (string name in root.Substring(3).Split('\\'))
                    {
                        if (state.StopWalking()) throw new Issue("root-changed");
                        current = RootComponent(current, name, id.Volume, state);
                        pins.Add(current);
                        names.Add(FinalPath(current, 1));
                        ids.Add(FileId(current));
                    }
                }
                var branch = new Branch { Id = FileId(current) };
                Walk(current, branch, state, 0);
                if (state.Barrier != null) state.Barrier();
                return Build(state, branch, drive, current, () => VerifyRoot(state, expected, drive, pins, names, ids));
            }
            finally
            {
                for (int i = pins.Count - 1; i >= 0; i--) pins[i].Dispose();
            }
        }

        private static void VerifyRoot(Scan state, string expected, string drive, List<Pin> pins,
            List<string> names, List<Identity> ids)
        {
            if (state.Stopped()) throw new Issue("cancelled");
            try
            {
                if (!String.Equals(expected, Mapping(drive), StringComparison.OrdinalIgnoreCase))
                    throw new Issue("root-changed");
                for (int i = 0; i < pins.Count; i++)
                {
                    VerifyTag(pins[i], true);
                    if (!FileId(pins[i]).Equals(ids[i]) || !String.Equals(FinalPath(pins[i], 1), names[i], StringComparison.Ordinal))
                        throw new Issue("root-changed");
                }
            }
            catch (Issue) { throw new Issue("root-changed"); }
        }

        private sealed class Sum
        {
            internal int Files, Unknown;
            internal long Logical, Known;
            internal void Add(FileSample sample)
            {
                checked { Files++; Logical += sample.Logic; Known += sample.Allocated ?? 0; }
                if (!sample.Allocated.HasValue) Unknown++;
            }
            internal Dictionary<string, object> Fields()
            {
                return new Dictionary<string, object> { { "fileCount", Files }, { "logicalBytes", Number(Logical) },
                    { "allocatedBytes", Unknown == 0 ? Number(Known) : null }, { "allocatedKnownBytes", Number(Known) },
                    { "allocationUnknownFiles", Unknown }, { "estimatedReclaimableBytes", null } };
            }
        }

        private sealed class Match
        {
            internal FileSample Sample;
            internal string Path, Category;
        }

        private static void Duplicates(Branch branch, HashSet<Identity> found, HashSet<Identity> reused)
        {
            if (branch.Invalid) return;
            foreach (FileSample file in branch.Files) if (!found.Add(file.Id)) reused.Add(file.Id);
            foreach (Branch child in branch.Children) Duplicates(child, found, reused);
        }

        private static string Number(long value) { return value.ToString(CultureInfo.InvariantCulture); }

        private static readonly Comparer<Match> Ranking = Comparer<Match>.Create((first, second) =>
        {
            int size = second.Sample.Logic.CompareTo(first.Sample.Logic);
            return size != 0 ? size : String.CompareOrdinal(first.Path, second.Path);
        });

        private static void AddRows(Branch branch, string prefix, Sum sum, Sum aggregate, List<Match> top,
            SortedDictionary<string, Sum> groups, bool inCache, ref int matched, HashSet<Identity> reused, Scan state, bool descend)
        {
            if (branch.Invalid) return;
            foreach (FileSample row in branch.Files)
            {
                if (reused.Contains(row.Id)) { state.Invalidated++; branch.Partial = true; continue; }
                sum.Add(row);
                aggregate.Add(row);
                string category = StorageScanContract.Category(row.Name, inCache);
                Sum group;
                if (!groups.TryGetValue(category, out group)) groups.Add(category, group = new Sum());
                group.Add(row);
                if (state.Request.Minimum.HasValue && row.Logic <= state.Request.Minimum.Value) continue;
                matched++;
                if (top.Count == StorageScanContract.FileLimit && row.Logic < top[top.Count - 1].Sample.Logic) continue;
                var candidate = new Match { Sample = row, Category = category, Path = prefix + row.Name };
                int index = top.BinarySearch(candidate, Ranking);
                if (index < 0) index = ~index;
                if (index >= StorageScanContract.FileLimit) continue;
                top.Insert(index, candidate);
                if (top.Count > StorageScanContract.FileLimit) top.RemoveAt(StorageScanContract.FileLimit);
            }
            if (descend)
                foreach (Branch child in branch.Children)
                {
                    AddRows(child, prefix + child.Name + "\\", sum, aggregate, top, groups, inCache || StorageScanContract.InCache(child.Name), ref matched, reused, state, true);
                    if (child.Partial || child.Invalid) branch.Partial = true;
                }
        }

        private static Dictionary<string, object> Header(Scan scan, string status, DateTime? observed, IEnumerable<string> reasons)
        {
            DateTime end = DateTime.UtcNow;
            var codes = new SortedSet<string>(reasons, StringComparer.Ordinal);
            if (end < scan.Started || observed.HasValue && (observed.Value > end || observed.Value < scan.Started))
                codes.Add("clock-skew");
            return new Dictionary<string, object> { { "version", 1 }, { "kind", "storage-scan" }, { "engine", "win32-strict" },
                { "owner", scan.Request.Owner() }, { "status", status }, { "scope", null },
                { "limits", StorageScanContract.Limits() }, { "startedAtUtc", scan.Started.ToString("O", CultureInfo.InvariantCulture) },
                { "observedThroughUtc", observed.HasValue ? observed.Value.ToString("O", CultureInfo.InvariantCulture) : null },
                { "finishedAtUtc", end.ToString("O", CultureInfo.InvariantCulture) }, { "elapsedMs", (int)scan.Clock.ElapsedMilliseconds },
                { "limitations", new List<string>(codes) }, { "measurements", null }, { "coverage", null }, { "files", null },
                { "directories", null }, { "categories", null } };
        }

        private static Dictionary<string, object> Build(Scan scan, Branch root, string drive, Pin rootPin, Action verifyRoot)
        {
            // Commit descendants under verified parent handles; later aggregation is a projection of this snapshot.
            verifyRoot();
            CommitChildren(rootPin, root, scan);
            verifyRoot();
            DateTime observed = DateTime.UtcNow;
            var reused = new HashSet<Identity>();
            Duplicates(root, new HashSet<Identity>(), reused);
            if (reused.Count > 0) scan.Limits.Add("branch-changed");
            var total = new Sum();
            var direct = new Sum();
            var omitted = new Sum();
            var top = new List<Match>();
            var groups = new SortedDictionary<string, Sum>(StringComparer.Ordinal);
            bool rootCache = StorageScanContract.InCache(scan.Request.Root);
            int matched = 0;
            AddRows(root, "", direct, total, top, groups, rootCache, ref matched, reused, scan, false);
            var dirs = new List<object>();
            foreach (Branch branch in root.Children)
            {
                if (branch.Invalid) continue;
                bool show = dirs.Count < StorageScanContract.DirectoryLimit;
                var sum = show ? new Sum() : omitted;
                AddRows(branch, branch.Name + "\\", sum, total, top, groups, rootCache || StorageScanContract.InCache(branch.Name), ref matched, reused, scan, true);
                if (show) dirs.Add(new Dictionary<string, object> { { "path", branch.Name },
                    { "measurements", sum.Fields() }, { "status", branch.Partial ? "partial" : "completed" } });
            }
            bool limited = scan.Limits.Count > 0;
            if (total.Unknown > 0) scan.Limits.Add("allocation-unknown");
            var report = Header(scan, limited ? "partial" : "completed", observed, scan.Limits);
            var files = new List<object>();
            foreach (Match row in top) files.Add(new Dictionary<string, object> { { "path", row.Path },
                { "logicalBytes", Number(row.Sample.Logic) },
                { "allocatedBytes", row.Sample.Allocated.HasValue ? Number(row.Sample.Allocated.Value) : null },
                { "category", row.Category }, { "evidence", StorageScanContract.CategoryEvidence(row.Category) } });
            var coverage = new Dictionary<string, object>();
            foreach (var pair in scan.Counts) coverage.Add(pair.Key, pair.Value);
            coverage.Add("visitedEntries", scan.Visited);
            coverage.Add("eligibleFiles", total.Files);
            coverage.Add("matchedFiles", matched);
            coverage.Add("displayedFiles", files.Count);
            coverage.Add("displayedDirectories", dirs.Count);
            coverage.Add("invalidatedEntries", scan.Invalidated);
            report["coverage"] = coverage;
            report["scope"] = new Dictionary<string, object> { { "localRoot", scan.Request.Root }, { "drive", drive },
                { "thresholdBytes", scan.Request.Threshold } };
            report["measurements"] = total.Fields();
            report["directories"] = new Dictionary<string, object> { { "rows", dirs }, { "directFiles", direct.Fields() },
                { "omitted", omitted.Fields() } };
            report["files"] = files;
            var categories = new List<object>();
            foreach (var group in groups)
                categories.Add(new Dictionary<string, object> { { "category", group.Key }, { "measurements", group.Value.Fields() } });
            report["categories"] = categories;
            return report;
        }

        internal static byte[] Observe(byte[] input, Func<bool> stopped, Action<byte[]> progress,
            Action barrier, Func<int?> enumerationFault, Action<string> beforeEntry = null)
        {
            var request = StorageScanContract.Request(input);
            var state = new Scan(request, stopped, progress, barrier, enumerationFault, beforeEntry);
            Dictionary<string, object> result;
            try
            {
                using (var identity = WindowsIdentity.GetCurrent())
                    if (new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator)) throw new Issue("worker-unavailable");
                result = ScanRoot(state);
            }
            catch (Issue error)
            {
                string code = error.Code;
                if (Array.IndexOf(new [] { "sensitive-scope", "unsupported-volume", "root-changed",
                    "cancelled", "worker-unavailable" }, code) < 0) code = "invalid-scope";
                result = Header(state, code == "cancelled" ? "cancelled" : "unavailable", null, new [] { code });
            }
            catch (OverflowException) { result = Header(state, "unavailable", null, new [] { "measurement-overflow" }); }
            return StorageScanContract.Serialize(result);
        }

        public static byte[] Work(byte[] input, Func<bool> stopped, Action<byte[]> progress)
        { return Observe(input, stopped, progress, null, null); }
    }
}
