namespace PersonalAgent
{
    using System.ComponentModel;
    using System.Linq;
    using System.Security.Principal;

    // All names, IDs and handles stay in this process. The only production entry resolves a Known Folder.
    internal sealed class CleanerWindows
    {
        internal const int EntryLimit = 5000, FileLimit = 1000, ScanLimitMs = 15000, PreviewLifetimeMs = 120000;
        private const uint Traverse = 0x20, Synchronize = 0x100000, SynchronousNonAlert = 0x20;
        private const uint DirectoryFlag = 0x10, Reparse = 0x400, ReadAttributes = 0x80,
            ReadControl = 0x20000, DeleteAccess = 0x10000, ReadData = 1, OpenReparse = 0x00200000;
        private readonly string root;
        private readonly string appRoot;
        private readonly HashSet<string> protectedLocations = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        private static readonly StringComparison Paths = StringComparison.OrdinalIgnoreCase;

#if !CLEANER_FIXTURE
        internal CleanerWindows(string installation)
        {
            try
            {
                root = Path.Combine(KnownFolder("F1B32785-6FBA-4FCF-9D55-7B8E7F157091"), "Temp");
                foreach (var folder in new[] { "B4BFCC3A-DB2C-424C-B029-7FE99A87C641", "FDD39AD0-238F-46AF-ADB4-6C85480369C7",
                    "374DE290-123F-4565-9164-39C4925E467B", "F38BF404-1D43-42F2-9305-67DE0B28FC23" })
                    protectedLocations.Add(KnownFolder(folder).TrimEnd('\\'));
            }
            catch (IOException) { root = null; }
            appRoot = Path.GetFullPath(installation).TrimEnd('\\');
        }

        private static string KnownFolder(string folder)
        {
            var id = new Guid(folder);
            IntPtr path;
            if (SHGetKnownFolderPath(ref id, 0x4000, IntPtr.Zero, out path) != 0 || path == IntPtr.Zero)
                throw new IOException("Windows chưa xác định được thư mục.");
            try { return Marshal.PtrToStringUni(path); }
            finally { Marshal.FreeCoTaskMem(path); }
        }

#else
        internal CleanerWindows(string fixture, bool testing)
        {
            root = fixture;
            appRoot = Path.Combine(fixture, "unused");
        }
#endif

        [StructLayout(LayoutKind.Sequential)]
        internal struct Info
        {
            internal uint Attributes;
            internal System.Runtime.InteropServices.ComTypes.FILETIME Creation, Access, Write;
            internal uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow;
            internal long Length { get { return ((long)SizeHigh << 32) | SizeLow; } }
            internal bool SameId(Info b) { return Volume == b.Volume && IndexHigh == b.IndexHigh && IndexLow == b.IndexLow; }
            internal bool Matches(Info b) { return SameId(b) && Attributes == b.Attributes && Length == b.Length && Links == b.Links
                && Time(Creation) == Time(b.Creation) && Time(Write) == Time(b.Write); }
        }

        internal sealed class Item
        {
            internal string Name;
            internal Info Data;
            internal long Change;
            internal SafeFileHandle Pin;
        }

        internal sealed class Batch : IDisposable
        {
            internal readonly List<Item> Items = new List<Item>();
            internal readonly List<SafeFileHandle> Dirs = new List<SafeFileHandle>();
            internal readonly Dictionary<string,int> Skips = new Dictionary<string,int>();
            internal readonly Stopwatch Age = new Stopwatch();
            internal long Bytes;
            internal long? Free;
            internal int Seen;
            internal bool Partial { get { return Limit != null; } }
            internal string Limit;
            internal int Used;
            private int disposed;
            internal SafeFileHandle Root { get { return Dirs[Dirs.Count-1]; } }
            public void Dispose()
            {
                Interlocked.Exchange(ref Used, 1);
                if (Interlocked.Exchange(ref disposed,1) != 0) return;
                foreach (var item in Items) item.Pin.Dispose();
                for (int i = Dirs.Count - 1; i >= 0; i--) Dirs[i].Dispose();
            }
        }

        private static string ItemId(Item item)
        {
            return String.Format(CultureInfo.InvariantCulture, "{0:X8}:{1:X8}{2:X8}",
                item.Data.Volume, item.Data.IndexHigh, item.Data.IndexLow);
        }

        internal sealed class PreviewItem
        {
            internal readonly string Id, Name, Group;
            internal readonly long LogicalBytes;

            internal PreviewItem(Item item)
            {
                Id = ItemId(item);
                Name = item.Name;
                Group = Path.GetExtension(item.Name).ToLowerInvariant();
                LogicalBytes = item.Data.Length;
            }
        }

        internal sealed class Preview : IDisposable
        {
            internal readonly string Scope, Limit;
            internal readonly Batch Batch;
            internal readonly CleanerWindows Owner;
            internal readonly DateTime MeasuredUtc;
            internal readonly Stopwatch Age;
            internal readonly int Seen;
            internal readonly long? Available;
            internal readonly IReadOnlyList<PreviewItem> Items;
            internal readonly IReadOnlyDictionary<string,int> Skips;

            internal Preview(CleanerWindows owner, Batch batch, string scope)
            {
                Owner = owner;
                Batch = batch;
                Scope = scope;
                Limit = batch.Limit;
                MeasuredUtc = DateTime.UtcNow;
                Age = batch.Age;
                Seen = batch.Seen;
                Available = batch.Free;
                Items = batch.Items.Select(item => new PreviewItem(item)).ToList().AsReadOnly();
                Skips = new System.Collections.ObjectModel.ReadOnlyDictionary<string,int>(batch.Skips);
            }

            public void Dispose() { Batch.Dispose(); }
        }

        internal sealed class Grant
        {
            internal readonly Preview Snapshot;
            internal readonly IReadOnlyList<Item> Items;
            internal readonly int Generation, Revision;
            private int used;

            internal Grant(Preview snapshot, IEnumerable<string> ids, int generation, int revision)
            {
                Snapshot = snapshot;
                Generation = generation;
                Revision = revision;
                var wanted = new HashSet<string>(ids,StringComparer.Ordinal);
                Items = snapshot.Batch.Items.Where(item=>wanted.Contains(ItemId(item))).ToList().AsReadOnly();
                if (Items.Count == 0 || Items.Count != wanted.Count) throw new InvalidOperationException();
            }

            internal bool Take(CleanerWindows owner, int generation, int revision)
            {
                return Interlocked.Exchange(ref used,1) == 0 && Snapshot.Owner == owner &&
                    generation == Generation && revision == Revision && Snapshot.Age.ElapsedMilliseconds < PreviewLifetimeMs;
            }
        }

        internal enum OutcomeKind { NotProcessed, VerifiedDeleted, Skipped, Unverified }

        internal sealed class Outcome
        {
            internal readonly string Id, Reason;
            internal readonly OutcomeKind Kind;
            internal readonly long VerifiedLogicalBytes;

            internal Outcome(Item item, OutcomeKind kind, string reason)
            {
                Id = ItemId(item);
                Kind = kind;
                Reason = reason;
                VerifiedLogicalBytes = kind == OutcomeKind.VerifiedDeleted ? item.Data.Length : 0;
            }
        }

        internal sealed class SpaceSample
        {
            internal readonly string Volume;
            internal readonly long Available;
            internal readonly DateTime Utc;

            internal SpaceSample(string volume, long available)
            {
                Volume = volume;
                Available = available;
                Utc = DateTime.UtcNow;
            }

            internal static long? ObservedDelta(SpaceSample before, SpaceSample after)
            {
                if (before == null || after == null || !String.Equals(before.Volume,after.Volume,StringComparison.OrdinalIgnoreCase))
                    return null;
                return after.Available - before.Available;
            }
        }

        internal sealed class Result
        {
            private readonly Outcome[] outcomes;
            internal readonly IReadOnlyList<Outcome> Outcomes;
            internal string StopReason;
            internal const string Unverified = "Chưa xác minh được";
            internal SpaceSample BeforeSample, AfterSample;
            internal long? Before { get { return BeforeSample == null ? (long?)null : BeforeSample.Available; } }
            internal long? After { get { return AfterSample == null ? (long?)null : AfterSample.Available; } }
            internal long? Delta { get { return SpaceSample.ObservedDelta(BeforeSample,AfterSample); } }
            internal long Bytes { get { return outcomes.Sum(item=>item.VerifiedLogicalBytes); } }
            internal int Deleted { get { return outcomes.Count(item=>item.Kind == OutcomeKind.VerifiedDeleted); } }
            internal int Skipped { get { return outcomes.Count(item=>item.Kind == OutcomeKind.Skipped); } }
            internal int Unknown { get { return outcomes.Count(item=>item.Kind == OutcomeKind.Unverified); } }
            internal int NotProcessed { get { return outcomes.Count(item=>item.Kind == OutcomeKind.NotProcessed); } }
            internal Dictionary<string,int> Skips
            {
                get
                {
                    return outcomes.Where(item=>item.Reason != null).GroupBy(item=>item.Reason)
                        .ToDictionary(group=>group.Key,group=>group.Count());
                }
            }

            internal Result(IReadOnlyList<Item> items)
            {
                outcomes = items.Select(item=>new Outcome(item,OutcomeKind.NotProcessed,null)).ToArray();
                Outcomes = Array.AsReadOnly(outcomes);
            }

            internal void Set(int index, Item item, OutcomeKind kind, string reason)
            { outcomes[index] = new Outcome(item,kind,reason); }
        }

        private static long Time(System.Runtime.InteropServices.ComTypes.FILETIME time)
        { return ((long)time.dwHighDateTime << 32) | (uint)time.dwLowDateTime; }

        internal static void Count(Dictionary<string,int> counts, string reason, int amount = 1)
        { int count; counts.TryGetValue(reason, out count); counts[reason] = count + amount; }

        private static bool SafeName(string name)
        {
            return Regex.IsMatch(name, @"\A[A-Za-z0-9_][A-Za-z0-9_. -]{0,120}\.(tmp|temp)\z", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)
                && !Regex.IsMatch(name, @"^(con|prn|aux|nul|com[0-9]|lpt[0-9])\s*\.|agent|checkpoint|backup|cookie|session|password|cache|browser|chrome|firefox|edge|game|installer|update|sqlite|\.git|\.log|\.db", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
        }

        private static Info Metadata(SafeFileHandle handle)
        {
            Info info;
            if (!GetFileInformationByHandle(handle, out info) || (info.IndexLow | info.IndexHigh) == 0) throw new IOException();
            return info;
        }

        private static string FinalPath(SafeFileHandle handle)
        {
            var path = new StringBuilder(1024);
            uint size = GetFinalPathNameByHandle(handle, path, (uint)path.Capacity, 0);
            if (size == 0 || size >= path.Capacity || !path.ToString().StartsWith(@"\\?\")) throw new IOException();
            return path.ToString().Substring(4).TrimEnd('\\');
        }

        private void CheckDirectories(Batch batch)
        {
            if (root == null || !Regex.IsMatch(root, @"^[A-Za-z]:\\") || GetDriveType(Path.GetPathRoot(root)) != 3) throw new IOException();
            var dirs = new Stack<DirectoryInfo>();
            for (var dir = new DirectoryInfo(root); dir != null; dir = dir.Parent) dirs.Push(dir);
            int index = 0;
            foreach (var dir in dirs)
            {
                string expected = dir.FullName.TrimEnd('\\');
                if (protectedLocations.Contains(expected) || String.Equals(expected, appRoot, Paths) || Regex.IsMatch(dir.Name, @"^(desktop|documents|downloads|windows|\.git|checkpoints?|backups?)$", RegexOptions.IgnoreCase))
                    throw new IOException();
                if (index == batch.Dirs.Count)
                {
                    var handle = CreateFile(dir.FullName, ReadAttributes | Traverse | (dirs.Count == index + 1 ? ReadControl : 0u), 3, IntPtr.Zero, 3, 0x02000000 | OpenReparse, IntPtr.Zero);
                    if (handle.IsInvalid) { handle.Dispose(); throw new IOException(); }
                    batch.Dirs.Add(handle);
                }
                var held = batch.Dirs[index++];
                if ((Metadata(held).Attributes & (Reparse | DirectoryFlag)) != DirectoryFlag ||
                    !String.Equals(FinalPath(held), expected, Paths)) throw new IOException();
                // Probe .git without following it. Any error besides a missing entry fails closed.
                using (var git = Child(held, ".git", 0, 7)) { if (!git.IsInvalid) throw new IOException(); }
            }
        }

        private static bool SameOwner(SafeFileHandle handle, SecurityIdentifier sid)
        {
            IntPtr owner, group, dacl, sacl, descriptor;
            if (GetSecurityInfo(handle, 1, 1, out owner, out group, out dacl, out sacl, out descriptor) != 0) return false;
            try { return owner != IntPtr.Zero && sid.Equals(new SecurityIdentifier(owner)); }
            finally { LocalFree(descriptor); }
        }

        private static bool SingleStream(SafeFileHandle handle)
        {
            var buffer = new byte[1024];
            if (!GetFileInformationByHandleEx(handle, 7, buffer, (uint)buffer.Length)) return false;
            int length = BitConverter.ToInt32(buffer, 4);
            return BitConverter.ToInt32(buffer, 0) == 0 && length == 14 && Encoding.Unicode.GetString(buffer, 24, length) == "::$DATA";
        }

        private string Validate(Batch batch, string name, SafeFileHandle file, Info data, SecurityIdentifier sid)
        {
            if (!SafeName(name) || !String.Equals(FinalPath(file), Path.Combine(FinalPath(batch.Root), name), StringComparison.Ordinal)
                || data.Volume != Metadata(batch.Root).Volume || data.Links != 1 || data.Length < 0
                || (data.Attributes & ~(0x20u | 0x80u | 0x100u)) != 0 || !SameOwner(file, sid) || !SingleStream(file)) return "Được bảo vệ";
            long cutoff = DateTime.UtcNow.AddDays(-7).ToFileTimeUtc();
            return Time(data.Creation) <= 0 || Time(data.Write) <= 0 || Time(data.Creation) > cutoff || Time(data.Write) > cutoff
                ? "Chưa đủ 7 ngày" : null;
        }

        private static void VerifyVolume(SafeFileHandle handle)
        {
            var fs = new StringBuilder(32);
            uint serial, max, flags;
            if (!GetVolumeInformationByHandleW(handle, null, 0, out serial, out max, out flags, fs, 32)
                || fs.ToString() != "NTFS" || serial != Metadata(handle).Volume) throw new IOException();
        }

        private long? FreeSpace()
        {
            ulong free, total, physical;
            return GetDiskFreeSpaceEx(root, out free, out total, out physical) && free <= long.MaxValue ? (long?)free : null;
        }

        internal Preview ReadPreview(CancellationToken token)
        {
            var batch = Scan(token);
            try
            {
                token.ThrowIfCancellationRequested();
                CheckDirectories(batch);
                VerifyVolume(batch.Root);
                return new Preview(this, batch, FinalPath(batch.Root));
            }
            catch { batch.Dispose(); throw; }
        }

        internal Batch Scan(CancellationToken token)
        {
            var clock = Stopwatch.StartNew();
            var batch = new Batch();
            try
            {
                CheckDirectories(batch);
                VerifyVolume(batch.Root);
                using (var account = WindowsIdentity.GetCurrent())
                {
                    if (!SameOwner(batch.Root, account.User)) throw new IOException();
                    batch.Free = FreeSpace();
                    using (var names = Directory.EnumerateFileSystemEntries(root).GetEnumerator())
                    {
                        while (true)
                        {
                            token.ThrowIfCancellationRequested();
                            if (batch.Seen >= EntryLimit) batch.Limit = "Đạt giới hạn mục";
                            else if (batch.Items.Count >= FileLimit) batch.Limit = "Đạt giới hạn tệp";
                            else if (clock.ElapsedMilliseconds >= ScanLimitMs) batch.Limit = "Đạt giới hạn thời gian";
                            if (batch.Partial) break;
                            try { if (!names.MoveNext()) break; }
                            catch (IOException) { batch.Limit = "Không đọc hết thư mục"; break; }
                            catch (UnauthorizedAccessException) { batch.Limit = "Không đọc hết thư mục"; break; }
                            batch.Seen++;
                            string name = Path.GetFileName(names.Current);
                            if (!SafeName(name)) { Count(batch.Skips, "Ngoài quy tắc tên hoặc đuôi"); continue; }
                            try
                            {
                                using (var file = Child(batch.Root, name, ReadData | ReadAttributes | ReadControl, 0))
                                {
                                    if (file.IsInvalid) { Count(batch.Skips, "Đã biến mất"); continue; }
                                    var info = Metadata(file);
                                    string reason = Validate(batch, name, file, info, account.User);
                                    if (reason != null) { Count(batch.Skips, reason); continue; }
                                    var pin = Child(batch.Root, name, 0, 7);
                                    try
                                    {
                                        if (pin.IsInvalid || !info.SameId(Metadata(pin))) throw new IOException();
                                        long change = ChangeTime(file);
                                        batch.Bytes = checked(batch.Bytes + info.Length);
                                        batch.Items.Add(new Item { Name = name, Data = info, Change = change, Pin = pin });
                                        pin = null;
                                    }
                                    finally { if (pin != null) pin.Dispose(); }
                                }
                            }
                            catch (Win32Exception e) { Count(batch.Skips, ErrorReason(e)); }
                            catch (IOException) { Count(batch.Skips, "Chưa xác minh được"); }
                        }
                    }
                }
                batch.Age.Start();
                return batch;
            }
            catch { batch.Dispose(); throw; }
        }

        private static string ErrorReason(Win32Exception e)
        { return e.NativeErrorCode == 32 || e.NativeErrorCode == 33 ? "Đang sử dụng" : e.NativeErrorCode == 5 ? "Lỗi quyền hạn" : Result.Unverified; }

#if CLEANER_FIXTURE
        internal Result Clean(Batch batch, CancellationToken token, Action<int> progress)
        {
            return CleanItems(batch,batch.Items,token,progress);
        }
#endif

        internal Result Execute(Grant grant, int generation, int revision, CancellationToken token)
        {
            if (!grant.Take(this,generation,revision))
                return new Result(grant.Items) { StopReason = "Bản xem trước hết hiệu lực" };
            return CleanItems(grant.Snapshot.Batch,grant.Items,token,ignored=>{});
        }

        private Result CleanItems(Batch batch, IReadOnlyList<Item> items, CancellationToken token, Action<int> progress)
        {
            var result = new Result(items);
            if (Interlocked.Exchange(ref batch.Used, 1) != 0 || batch.Age.ElapsedMilliseconds >= PreviewLifetimeMs)
            {
                result.StopReason = "Bản xem trước hết hiệu lực";
                return result;
            }
            var clock = Stopwatch.StartNew();
            int inProgress = -1;
            try
            {
                CheckDirectories(batch);
                VerifyVolume(batch.Root);
                result.BeforeSample = MeasureVolume(batch.Root);
                using (var account = WindowsIdentity.GetCurrent())
                {
                    for (int i = 0; i < items.Count; i++)
                    {
                        if (token.IsCancellationRequested || clock.ElapsedMilliseconds >= 30000)
                        {
                            result.StopReason = token.IsCancellationRequested ? "Đã hủy" : "Hết thời gian";
                            break;
                        }
                        CheckDirectories(batch);
                        VerifyVolume(batch.Root);
                        if (!SameOwner(batch.Root, account.User))
                        {
                            result.StopReason = "Không xác minh được thư mục tạm";
                            break;
                        }
                        var item = items[i];
                        inProgress = i;
                        string reason;
                        try { reason = DeleteOne(batch, item, account.User, token, clock); }
                        catch (Win32Exception e) { reason = ErrorReason(e); }
                        if (reason == "Đã hủy" || reason == "Hết thời gian")
                        {
                            result.StopReason = reason;
                            break;
                        }
                        var kind = reason == null ? OutcomeKind.VerifiedDeleted :
                            reason == Result.Unverified ? OutcomeKind.Unverified : OutcomeKind.Skipped;
                        result.Set(i,item,kind,reason);
                        inProgress = -1;
                        if (reason == Result.Unverified)
                        {
                            result.StopReason = "Không xác minh được kết quả của một mục";
                            break;
                        }
                        progress(i + 1);
                    }
                }
            }
            catch (Exception)
            {
                if (inProgress >= 0)
                    result.Set(inProgress,items[inProgress],OutcomeKind.Unverified,Result.Unverified);
                result.StopReason = "Gặp lỗi khi dọn dẹp";
            }
            finally
            {
                result.AfterSample = MeasureVolume(batch.Root);
            }
            return result;
        }

        private static SpaceSample MeasureVolume(SafeFileHandle root)
        {
            // Resolve the volume from the retained handle, independently of drive-letter mappings.
            var path = new StringBuilder(1024);
            uint length = GetFinalPathNameByHandle(root,path,(uint)path.Capacity,1);
            if (length == 0 || length >= path.Capacity) return null;
            const string prefix = @"\\?\Volume{";
            string current = path.ToString();
            if (!current.StartsWith(prefix,StringComparison.OrdinalIgnoreCase)) return null;
            int end = current.IndexOf('}',prefix.Length);
            if (end < 0 || current.Length <= end + 1 || current[end+1] != '\\') return null;
            string volume = current.Substring(0,end+2);
            ulong available,total,physical;
            return GetDiskFreeSpaceEx(volume,out available,out total,out physical) && available <= long.MaxValue
                ? new SpaceSample(volume,(long)available) : null;
        }

        private static long ChangeTime(SafeFileHandle file)
        {
            // FILE_BASIC_INFO on the same NTFS handle includes change time even if write time was restored.
            var data = new byte[40];
            if (!GetFileInformationByHandleEx(file,0,data,(uint)data.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
            long change = BitConverter.ToInt64(data,24);
            if (change <= 0) throw new IOException();
            return change;
        }

        private string DeleteOne(Batch batch, Item item, SecurityIdentifier sid, CancellationToken token, Stopwatch clock)
        {
            if (!SafeName(item.Name)) return "Được bảo vệ";
            using (var file = Child(batch.Root, item.Name, ReadData | ReadAttributes | ReadControl | DeleteAccess, 0))
            {
                if (file.IsInvalid) return "Đã biến mất";
                var info = Metadata(file);
                if (!item.Data.Matches(info) || item.Change != ChangeTime(file)) return "Danh tính hoặc metadata đã đổi";
                string reason = Validate(batch, item.Name, file, info, sid);
                if (reason != null) return reason;
                CheckDirectories(batch);
                VerifyVolume(batch.Root);
                if (!SameOwner(batch.Root,sid)) throw new IOException();
                item.Pin.Dispose();
                if (clock.ElapsedMilliseconds >= 30000) return "Hết thời gian";
                // This last cancellation check admits at most the current operation to the OS.
                if (token.IsCancellationRequested) return "Đã hủy";
                byte remove = 1;
                if (!SetFileInformationByHandle(file, 4, ref remove, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());
            }
            // Disposition has been accepted. A failed observation cannot classify the original deletion.
            try
            {
                using (var check = Child(batch.Root, item.Name, 0, 7))
                    return check.IsInvalid ? null : Result.Unverified;
            }
            catch (Win32Exception) { return Result.Unverified; }
        }

        [StructLayout(LayoutKind.Sequential)] private struct UnicodeName { internal ushort Length, Maximum; internal IntPtr Buffer; }
        [StructLayout(LayoutKind.Sequential)] private struct Attributes { internal int Length; internal IntPtr Parent, Name; internal uint Flags; internal IntPtr Security, Quality; }
        [StructLayout(LayoutKind.Sequential)] private struct IoStatus { internal IntPtr Status, Information; }
        // Relative to a held directory object. A missing leaf is the sole non-exceptional open failure.
        private static SafeFileHandle Child(SafeFileHandle parent, string name, uint access, uint sharing)
        {
            var chars = Marshal.StringToHGlobalUni(name);
            var descriptor = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UnicodeName)));
            try
            {
                ushort length = checked((ushort)(name.Length * 2));
                Marshal.StructureToPtr(new UnicodeName { Length = length, Maximum = length, Buffer = chars }, descriptor, false);
                var attr = new Attributes { Length = Marshal.SizeOf(typeof(Attributes)), Parent = parent.DangerousGetHandle(),
                    Name = descriptor, Flags = 0x40 };
                SafeFileHandle file;
                IoStatus status;
                int error = NtOpenFile(out file, access | ReadAttributes | Synchronize, ref attr, out status, sharing, OpenReparse | SynchronousNonAlert);
                GC.KeepAlive(parent);
                if (error >= 0) return file;
                file.Dispose();
                if (error == unchecked((int)0xc0000034)) return new SafeFileHandle(IntPtr.Zero, true);
                throw new Win32Exception((int)RtlNtStatusToDosError(error));
            }
            finally { Marshal.FreeHGlobal(descriptor); Marshal.FreeHGlobal(chars); }
        }

        [DllImport("shell32.dll")] private static extern int SHGetKnownFolderPath(ref Guid id, uint flags, IntPtr token, out IntPtr path);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)] private static extern SafeFileHandle CreateFile(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
        [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetFileInformationByHandle(SafeFileHandle handle,out Info info);
        [DllImport("kernel32.dll",SetLastError=true)] private static extern bool GetFileInformationByHandleEx(SafeFileHandle file,int kind,[Out]byte[] data,uint size);
        [DllImport("kernel32.dll",SetLastError=true)] private static extern bool SetFileInformationByHandle(SafeFileHandle file,int kind,ref byte data,uint size);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] private static extern uint GetFinalPathNameByHandle(SafeFileHandle file,StringBuilder path,uint length,uint flags);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] private static extern bool GetDiskFreeSpaceEx(string path,out ulong free,out ulong total,out ulong physical);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] private static extern uint GetDriveType(string path);
        [DllImport("kernel32.dll",CharSet=CharSet.Unicode)] private static extern bool GetVolumeInformationByHandleW(SafeFileHandle file,StringBuilder label,uint size,out uint serial,out uint max,out uint flags,StringBuilder fs,uint length);
        [DllImport("advapi32.dll")] private static extern uint GetSecurityInfo(SafeFileHandle file,int kind,uint flags,out IntPtr owner,out IntPtr group,out IntPtr dacl,out IntPtr sacl,out IntPtr descriptor);
        [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr ptr);
        [DllImport("ntdll.dll")] private static extern int NtOpenFile(out SafeFileHandle file,uint access,ref Attributes attributes,out IoStatus status,uint sharing,uint options);
        [DllImport("ntdll.dll")] private static extern uint RtlNtStatusToDosError(int status);
    }
}

