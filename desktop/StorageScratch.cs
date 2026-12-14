namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.IO;
    using System.Runtime.InteropServices;
    using System.Text;
    using Microsoft.Win32.SafeHandles;

    internal sealed class StorageScratch
    {
        private const uint ReadAttributes = 0x80, Synchronize = 0x100000, DeleteAccess = 0x10000;
        private const uint ReadData = 1, WriteData = 2, ShareRead = 1, ShareWrite = 2;
        private const uint FileCreate = 2, FileOpen = 1, NoReparse = 0x00200000, SyncNonAlert = 0x20;

        [StructLayout(LayoutKind.Sequential)]
        private struct NativeName { internal ushort Size, Capacity; internal IntPtr Text; }
        [StructLayout(LayoutKind.Sequential)]
        private struct Attributes
        {
            internal int Length;
            internal IntPtr Parent, Name;
            internal uint Flags;
            internal IntPtr Security, Quality;
        }
        [StructLayout(LayoutKind.Sequential)]
        private struct IoStatus { internal IntPtr Status, Information; }

        [DllImport("ntdll.dll")]
        private static extern int NtCreateFile(out SafeFileHandle file, uint access, ref Attributes attributes,
            out IoStatus status, IntPtr allocation, uint flags, uint share, uint disposition, uint options,
            IntPtr extendedAttributes, uint extendedLength);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security,
            uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int kind, [Out] byte[] bytes, int size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetFileInformationByHandle(SafeFileHandle file, int kind, byte[] bytes, int size);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern uint GetFinalPathNameByHandleW(SafeFileHandle file, StringBuilder path, uint capacity, uint flags);

        private sealed class Entry
        {
            internal readonly byte[] Id;
            internal readonly bool Directory;
            internal Entry(byte[] id, bool directory) { Id = id; Directory = directory; }
        }

        private readonly SafeFileHandle parent, root;
        private readonly string parentPath, name;
        private readonly Entry rootEntry;
        private readonly Dictionary<string, Entry> owned = new Dictionary<string, Entry>(StringComparer.Ordinal);
        private bool? cleaned;
        internal string PathName { get; private set; }
        internal string Temp { get { return Path.Combine(PathName, "temp"); } }

        private StorageScratch(string path, string name, SafeFileHandle parent, SafeFileHandle root)
        {
            this.parent = parent;
            this.root = root;
            this.name = name;
            parentPath = path;
            PathName = Path.Combine(path, name);
            rootEntry = Identify(root, true);
        }

        internal static StorageScratch Create(string directory)
        {
            string parentPath = Path.GetFullPath(directory).TrimEnd(Path.DirectorySeparatorChar);
            if (!StoragePolicy.HasLocalDrive(parentPath) || parentPath.Length <= 3)
                throw new IOException("storage-scratch-unverified");
            for (string part = parentPath; part != null; part = Path.GetDirectoryName(part))
            {
                FileAttributes attrs = File.GetAttributes(part);
                if ((attrs & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                    throw new IOException("storage-scratch-unverified");
            }
            var parent = CreateFileW(parentPath, ReadAttributes, ShareRead | ShareWrite, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
            SafeFileHandle root = null;
            try
            {
                Identify(parent, true);
                CheckPath(parent, parentPath);
                string name = "pa-storage-" + Guid.NewGuid().ToString("N");
                root = OpenAt(parent, name, ReadAttributes, ShareRead | ShareWrite, FileCreate, true);
                var session = new StorageScratch(parentPath, name, parent, root);
                session.CheckRoot();
                using (var temp = OpenAt(root, "temp", ReadAttributes, ShareRead | ShareWrite, FileCreate, true))
                    session.owned.Add("temp", Identify(temp, true));
                return session;
            }
            catch
            {
                if (root != null) root.Dispose();
                parent.Dispose();
                throw;
            }
        }

        private static SafeFileHandle OpenAt(SafeFileHandle directory, string leaf, uint access, uint share,
            uint disposition, bool newDirectory)
        {
            if (!StoragePolicy.SafeComponent(leaf)) throw new IOException("storage-scratch-unverified");
            IntPtr text = Marshal.StringToHGlobalUni(leaf);
            IntPtr buffer = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(NativeName)));
            try
            {
                var native = new NativeName { Text = text, Size = (ushort)(leaf.Length * 2),
                    Capacity = (ushort)(leaf.Length * 2 + 2) };
                Marshal.StructureToPtr(native, buffer, false);
                var attrs = new Attributes { Length = Marshal.SizeOf(typeof(Attributes)), Name = buffer,
                    Parent = directory.DangerousGetHandle(), Flags = 0x1040 };
                SafeFileHandle file;
                IoStatus status;
                int result = NtCreateFile(out file, access | Synchronize, ref attrs, out status, IntPtr.Zero,
                    0, share, disposition, NoReparse | SyncNonAlert | (newDirectory ? 1u : 0u), IntPtr.Zero, 0);
                GC.KeepAlive(directory);
                if (result >= 0 && file != null && !file.IsInvalid) return file;
                if (file != null) file.Dispose();
                throw new IOException("storage-scratch-unverified");
            }
            finally { Marshal.FreeHGlobal(buffer); Marshal.FreeHGlobal(text); }
        }

        private static Entry Identify(SafeFileHandle file, bool directory)
        {
            var tag = new byte[8];
            var info = new byte[24];
            var id = new byte[24];
            if (file.IsInvalid || !GetFileInformationByHandleEx(file, 9, tag, tag.Length)
                || (BitConverter.ToInt32(tag, 0) & 0x410) != (directory ? 0x10 : 0)
                || !GetFileInformationByHandleEx(file, 1, info, info.Length) || info[20] != 0
                || !directory && BitConverter.ToInt32(info, 16) != 1
                || !GetFileInformationByHandleEx(file, 18, id, id.Length)
                || (BitConverter.ToUInt64(id, 8) | BitConverter.ToUInt64(id, 16)) == 0)
                throw new IOException("storage-scratch-unverified");
            return new Entry(id, directory);
        }

        private static void Same(SafeFileHandle handle, Entry entry)
        {
            if (!StorageWorkerLoader.Equal(Identify(handle, entry.Directory).Id, entry.Id))
                throw new IOException("storage-scratch-unverified");
        }

        private static void CheckPath(SafeFileHandle handle, string expected)
        {
            var path = new StringBuilder(32768);
            uint size = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0);
            if (size == 0 || size >= path.Capacity
                || !String.Equals(path.ToString(), @"\\?\" + expected, StringComparison.OrdinalIgnoreCase))
                throw new IOException("storage-scratch-unverified");
        }

        private void CheckRoot()
        {
            CheckPath(parent, parentPath);
            Same(root, rootEntry);
            CheckPath(root, PathName);
        }

        internal FileStream CreateSource(string leaf, byte[] bytes)
        {
            CheckRoot();
            using (var handle = OpenAt(root, leaf, WriteData | ReadAttributes, ShareRead, FileCreate, false))
            using (var file = new FileStream(handle, FileAccess.Write))
            {
                owned.Add(leaf, Identify(handle, false));
                file.Write(bytes, 0, bytes.Length);
            }
            return OpenSource(leaf);
        }

        internal FileStream OpenSource(string leaf)
        {
            CheckRoot();
            Entry entry;
            if (!owned.TryGetValue(leaf, out entry) || entry.Directory) throw new IOException("storage-scratch-unverified");
            return OpenRead(leaf, entry);
        }

        internal byte[] Capture(string leaf, byte[] expected)
        {
            CheckRoot();
            using (FileStream file = OpenRead(leaf, null))
            {
                byte[] bytes = ReadArtifact(file);
                if (!StorageWorkerLoader.Equal(StorageWorkerLoader.Digest(bytes), expected))
                    throw new IOException("storage-artifact-hash");
                owned.Add(leaf, Identify(file.SafeFileHandle, false));
                return bytes;
            }
        }

        private FileStream OpenRead(string leaf, Entry expected)
        {
            var handle = OpenAt(root, leaf, ReadData | ReadAttributes, ShareRead, FileOpen, false);
            try
            {
                if (expected == null) Identify(handle, false);
                else Same(handle, expected);
                return new FileStream(handle, FileAccess.Read);
            }
            catch { handle.Dispose(); throw; }
        }

        internal static byte[] ReadArtifact(Stream stream)
        {
            long length = stream.Length;
            if (length <= 0 || length > StorageScanContract.ResultLimit)
                throw new IOException("storage-artifact-size");
            return StorageScanContract.ReadExact(stream, (int)length);
        }

        private static bool MarkForRemoval(SafeFileHandle handle)
        { return SetFileInformationByHandle(handle, 4, new byte[] { 1 }, 1); }

        internal bool Close(bool drained, Action<string> beforeRootReopen = null)
        {
            if (cleaned.HasValue) return cleaned.Value;
            cleaned = false;
            var deletions = new List<SafeFileHandle>();
            try
            {
                if (!drained) return false;
                CheckRoot();
                foreach (var pair in owned)
                {
                    var handle = OpenAt(root, pair.Key, DeleteAccess | ReadAttributes, ShareRead, FileOpen, false);
                    deletions.Add(handle);
                    Same(handle, pair.Value);
                }
                CheckRoot();
                // No removal by name. Every disposition operates on an enrolled, checked handle.
                foreach (SafeFileHandle handle in deletions)
                    if (!MarkForRemoval(handle)) return false;
                foreach (SafeFileHandle handle in deletions) handle.Dispose();
                deletions.Clear();
                root.Dispose();
                if (beforeRootReopen != null) beforeRootReopen(PathName);
                CheckPath(parent, parentPath);
                using (var reopened = OpenAt(parent, name, DeleteAccess | ReadAttributes, ShareRead, FileOpen, false))
                {
                    Same(reopened, rootEntry);
                    CheckPath(reopened, PathName);
                    cleaned = MarkForRemoval(reopened);
                    return cleaned.Value;
                }
            }
            catch (IOException) { return false; }
            catch (UnauthorizedAccessException) { return false; }
            finally
            {
                foreach (SafeFileHandle handle in deletions) handle.Dispose();
                root.Dispose();
                parent.Dispose();
            }
        }
    }
}
