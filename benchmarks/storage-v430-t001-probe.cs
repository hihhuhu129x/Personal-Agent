// T001 feasibility probe only. Run against the manifest-owned synthetic tree.
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class StorageT001Probe
{
    private const int TagClass = 9, IdClass = 18, DirectoryClass = 19, RestartClass = 20;
    private const int Reparse = 0x400, OrdinaryDirectory = 0x10, Offline = 0x1000;
    private const int List = 1, ReadAttributes = 0x80, Synchronize = 0x100000;
    private const int ShareReadWrite = 3, OpenExisting = 3;
    private const int OpenDirectory = 0x02000000, OpenReparse = 0x00200000;
    private const int NoMoreFiles = 18, BufferSize = 65536;
    private const int EntryBudget = 50000, DepthBudget = 32, ScanBudget = 4500;
    private static int handles, peakHandles;
    private const int JournalSlotBytes = 48;
    private const int StagingBudgetBytes = 12 * 1024 * 1024;

    [StructLayout(LayoutKind.Sequential)]
    private struct NtName { public ushort Length, MaximumLength; public IntPtr Buffer; }
    [StructLayout(LayoutKind.Sequential)]
    private struct NtAttributes
    {
        public int Length;
        public IntPtr Parent, Name;
        public int Flags;
        public IntPtr SecurityDescriptor, SecurityQualityOfService;
    }
    [StructLayout(LayoutKind.Sequential)]
    private struct NtStatus { public IntPtr Code, Information; }

    [DllImport("ntdll.dll")]
    private static extern int NtOpenFile(out SafeFileHandle file, int access, ref NtAttributes attributes,
        out NtStatus status, int share, int options);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, int access, int share, IntPtr security,
        int mode, int flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle h, StringBuilder path, int cap, int flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind,
        [Out] byte[] bytes, int capacity);

    private static IOException NativeError(string where, int code)
    {
        return new IOException(where + ":" + code.ToString("X8"));
    }

    private static void CountHandle()
    {
        handles++;
        peakHandles = Math.Max(handles, peakHandles);
        if (handles > 66) throw new IOException("handle-budget");
    }

    private static SafeFileHandle Leaf(SafeFileHandle parent, string name, bool directory)
    {
        if (String.IsNullOrEmpty(name) || name == "." || name == ".." ||
            name.IndexOfAny(new [] { '\\', '/', ':', '\0' }) >= 0) throw new IOException("unsafe-probe-name");
        var memory = Marshal.StringToHGlobalUni(name);
        var descriptor = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NtName)));
        try
        {
            var n = new NtName { Length = checked((ushort)(name.Length * 2)),
                MaximumLength = checked((ushort)(name.Length * 2 + 2)), Buffer = memory };
            Marshal.StructureToPtr(n, descriptor, false);
            var a = new NtAttributes { Length = Marshal.SizeOf(typeof(NtAttributes)),
                Parent = parent.DangerousGetHandle(), Name = descriptor, Flags = 0x40 | 0x1000 };
            SafeFileHandle h;
            NtStatus native;
            int status = NtOpenFile(out h, ReadAttributes | Synchronize | (directory ? List : 0),
                ref a, out native, ShareReadWrite, 0x00200000 | 0x20);
            GC.KeepAlive(parent);
            if (status < 0)
            {
                if (h != null) h.Dispose();
                throw NativeError("relative-open", status);
            }
            return h;
        }
        finally
        {
            Marshal.FreeHGlobal(descriptor);
            Marshal.FreeHGlobal(memory);
        }
    }

    private static byte[] Info(SafeFileHandle h, int kind, int bytes)
    {
        var data = new byte[bytes];
        if (!GetFileInformationByHandleEx(h, kind, data, bytes))
            throw NativeError("handle-info-" + kind, Marshal.GetLastWin32Error());
        return data;
    }

    private static bool GoodKind(SafeFileHandle h, bool directory)
    {
        int attrs = BitConverter.ToInt32(Info(h, TagClass, 8), 0);
        return (attrs & (Offline | Reparse)) == 0 && ((attrs & OrdinaryDirectory) != 0) == directory;
    }

    private static string FinalPath(SafeFileHandle h)
    {
        var result = new StringBuilder(1024);
        uint count = GetFinalPathNameByHandleW(h, result, result.Capacity, 1);
        if (count == 0 || count >= result.Capacity) throw new IOException("canonical-unverified");
        return result.ToString();
    }

    private static bool SameBytes(byte[] a, int offsetA, byte[] b, int offsetB, int count)
    {
        for (var i = 0; i < count; i++)
            if (a[offsetA + i] != b[offsetB + i]) return false;
        return true;
    }

    private sealed class ScanState
    {
        public Stopwatch Clock = Stopwatch.StartNew();
        public int Seen, Junctions, Discarded, LostEntries, VerifiedFiles;
        public long Logical;
        public bool InjectBranchInvalidation, RunBarrier;
        public string LiveMode;
        public byte[] StagingProbe = new byte[EntryBudget * JournalSlotBytes];
        public int PeakStagingBytes;
        public int RaceBlocked;
    }

    private static void Walk(SafeFileHandle directory, byte[] volume, ScanState scan, int depth)
    {
        if (depth > DepthBudget) throw new IOException("depth-budget");
        var data = new byte[BufferSize];
        int stagedBytes = scan.StagingProbe.Length + (depth + 1) * BufferSize;
        if (stagedBytes > StagingBudgetBytes) throw new IOException("staging-budget");
        scan.PeakStagingBytes = Math.Max(scan.PeakStagingBytes, stagedBytes);
        bool first = true;
        while (true)
        {
            if (scan.Clock.ElapsedMilliseconds > ScanBudget) throw new IOException("scan-budget");
            Array.Clear(data, 0, data.Length);
            if (!GetFileInformationByHandleEx(directory, first ? RestartClass : DirectoryClass, data, data.Length))
            {
                int error = Marshal.GetLastWin32Error();
                if (error == NoMoreFiles) return;
                throw NativeError("enumeration", error);
            }
            first = false;
            int offset = 0;
            while (true)
            {
                if (scan.Clock.ElapsedMilliseconds > ScanBudget) throw new IOException("scan-budget");
                if (offset > data.Length - 88) throw new IOException("directory-record");
                int step = BitConverter.ToInt32(data, offset);
                int nameBytes = BitConverter.ToInt32(data, offset + 60);
                if (nameBytes < 2 || (nameBytes & 1) != 0 || nameBytes > data.Length - offset - 88 ||
                    step != 0 && (step < 88 + nameBytes || step > data.Length - offset || (step & 7) != 0))
                    throw new IOException("directory-record");
                string name = Encoding.Unicode.GetString(data, offset + 88, nameBytes);
                if (name != "." && name != "..")
                {
                    if (++scan.Seen > EntryBudget) throw new IOException("entry-budget");
                    int mark = (scan.Seen - 1) * JournalSlotBytes;
                    Array.Copy(data, offset + 72, scan.StagingProbe, mark, 16);
                    scan.StagingProbe[mark + JournalSlotBytes - 1] = 1;
                    int attrs = BitConverter.ToInt32(data, offset + 56);
                    if (scan.RunBarrier && depth == 0 && name == "replace-here")
                    {
                        Console.WriteLine("barrier|before-child-open");
                        if (Console.ReadLine() != "continue") throw new IOException("barrier-input");
                        try
                        {
                            using (var raced = Leaf(directory, name, true))
                            {
                                var tag = Info(raced, TagClass, 8);
                                var id = Info(raced, IdClass, 24);
                                if ((BitConverter.ToInt32(tag, 0) & Reparse) == 0 ||
                                    SameBytes(id, 8, data, offset + 72, 16)) throw new IOException("reparse-followed-or-race-missed");
                            }
                        }
                        catch (IOException error)
                        {
                            if (error.Message != "relative-open:C000050B") throw;
                        }
                        scan.RaceBlocked++;
                    }
                    else if ((attrs & Reparse) != 0)
                    {
                        // An enumeration reparse hint may only suppress work.
                        scan.Junctions++;
                    }
                    else
                    {
                        bool isDirectory = (attrs & OrdinaryDirectory) != 0;
                        bool liveBranch = scan.LiveMode == "live-branch" && depth == 0 && name == "live-branch" && isDirectory;
                        int branchStart = scan.Seen - 1, previousFiles = scan.VerifiedFiles;
                        long previousLogical = scan.Logical;
                        using (var child = Leaf(directory, name, isDirectory))
                        {
                            CountHandle();
                            try
                            {
                                if (!GoodKind(child, isDirectory)) throw new IOException("leaf-kind");
                                var id = Info(child, IdClass, 24);
                                if (!SameBytes(id, 0, volume, 0, 8) || !SameBytes(id, 8, data, offset + 72, 16))
                                    throw new IOException("leaf-identity");
                                if (isDirectory)
                                {
                                    int beforeCount = scan.VerifiedFiles;
                                    long beforeBytes = scan.Logical;
                                    Walk(child, volume, scan, depth + 1);
                                    if (liveBranch) Barrier("branch-pinned");
                                    if (scan.InjectBranchInvalidation && depth == 0 && name == "discard")
                                    {
                                        scan.LostEntries += scan.VerifiedFiles - beforeCount;
                                        scan.VerifiedFiles = beforeCount;
                                        scan.Logical = beforeBytes;
                                        scan.Discarded++;
                                    }
                                }
                                else
                                {
                                    var metadata = Info(child, 1, 24);
                                    if (metadata[20] != 0 || metadata[21] != 0 ||
                                        BitConverter.ToInt32(metadata, 16) != 1)
                                        throw new IOException("file-standard-info");
                                    scan.VerifiedFiles++;
                                    scan.Logical += BitConverter.ToInt64(metadata, 8);
                                }
                            }
                            finally { handles--; }
                        }
                        if (liveBranch)
                        {
                            Barrier("branch-released");
                            using (var current = Leaf(directory, name, true))
                            {
                                CountHandle();
                                try
                                {
                                    var id = Info(current, IdClass, 24);
                                    if (!GoodKind(current, true) || !SameBytes(id, 0, volume, 0, 8))
                                        throw new IOException("branch-reopen-unverified");
                                    if (SameBytes(id, 8, data, offset + 72, 16))
                                        throw new IOException("branch-identity-did-not-change");
                                }
                                finally { handles--; }
                            }
                            scan.LostEntries += scan.VerifiedFiles - previousFiles;
                            scan.VerifiedFiles = previousFiles;
                            scan.Logical = previousLogical;
                            scan.Discarded++;
                            Array.Clear(scan.StagingProbe, branchStart * JournalSlotBytes,
                                (scan.Seen - branchStart) * JournalSlotBytes);
                        }
                    }
                }
                if (step == 0) break;
                offset += step;
            }
        }
    }

    private static void Barrier(string stage)
    {
        Console.WriteLine("barrier|" + stage);
        if (Console.ReadLine() != "continue") throw new IOException("barrier-input");
    }

    private static string AtRoot(SafeFileHandle h, byte[] id, ScanState scan, bool invalidate)
    {
        string resolved = FinalPath(h);
        Walk(h, id, scan, 0);
        if (scan.LiveMode == "live-root") Barrier("root-pinned");
        if (scan.RunBarrier)
        {
            if (scan.RaceBlocked != 1) throw new IOException("race-missed");
            return String.Format("race-blocked|{0}|{1}|{2}", scan.Seen, scan.VerifiedFiles, peakHandles);
        }
        if (invalidate || !GoodKind(h, true) || !SameBytes(id, 0, Info(h, IdClass, 24), 0, 24) ||
            !String.Equals(resolved, FinalPath(h), StringComparison.Ordinal))
            return String.Format("root-invalid|{0}|{1}|{2}", scan.Seen, peakHandles, scan.Clock.ElapsedMilliseconds);
        return String.Format("verified|{0}|{1}|{2}|{3}|{4}|{5}|{6}|{7}|{8}",
            scan.Seen, scan.VerifiedFiles, scan.Logical, scan.Junctions, scan.Discarded, scan.LostEntries,
            peakHandles, scan.Clock.ElapsedMilliseconds, scan.PeakStagingBytes);
    }

    private static string Descend(SafeFileHandle h, string[] parts, int depth, byte[] volume,
        ScanState scan, bool invalidate)
    {
        if (depth == parts.Length) return AtRoot(h, Info(h, IdClass, 24), scan, invalidate);
        using (var child = Leaf(h, parts[depth], true))
        {
            CountHandle();
            try
            {
                if (!GoodKind(child, true) || !SameBytes(Info(child, IdClass, 24), 0, volume, 0, 8))
                    throw new IOException("root-chain");
                return Descend(child, parts, depth + 1, volume, scan, invalidate);
            }
            finally { handles--; }
        }
    }

    public static string Run(string scope, string mode)
    {
        if (handles != 0 || scope.Length < 4 || scope[1] != ':' || scope[2] != '\\')
            throw new IOException("invalid-probe-scope");
        var parts = scope.Substring(3).Split('\\');
        if (parts.Length > DepthBudget) throw new IOException("root-depth");
        var drive = new DriveInfo(scope.Substring(0, 3));
        if (drive.DriveType != DriveType.Fixed || drive.DriveFormat != "NTFS")
            throw new IOException("unsupported-volume");
        using (var volume = CreateFileW(drive.RootDirectory.FullName, ReadAttributes | Synchronize,
            ShareReadWrite, IntPtr.Zero, OpenExisting, OpenDirectory | OpenReparse, IntPtr.Zero))
        {
            if (volume.IsInvalid) throw NativeError("volume-root", Marshal.GetLastWin32Error());
            if (!GoodKind(volume, true) || !FinalPath(volume).EndsWith("}\\", StringComparison.Ordinal))
                throw new IOException("volume-root-unverified");
            peakHandles = 0;
            CountHandle();
            try
            {
                return Descend(volume, parts, 0, Info(volume, IdClass, 24),
                    new ScanState { InjectBranchInvalidation = mode == "branch", RunBarrier = mode == "race",
                        LiveMode = mode }, mode == "root");
            }
            finally { handles--; }
        }
    }
}
