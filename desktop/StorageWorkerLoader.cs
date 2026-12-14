namespace PersonalAgent
{
    using System;
    using System.IO;
    using System.Reflection;
    using System.Security.Cryptography;
    using System.Threading;
    using System.Threading.Tasks;

    internal static class StorageWorkerLoader
    {
        internal const int AssemblyFrameLimit = StorageScanContract.ResultLimit + 36;
        private const int DigestBytes = 32;

        private static int Main()
        {
            try
            {
                Stream input = Console.OpenStandardInput(), output = Console.OpenStandardOutput();
                byte[] envelope = StorageScanContract.ReadFrame(input, AssemblyFrameLimit);
                if (envelope.Length <= DigestBytes) return 40;
                var expected = new byte[DigestBytes];
                var bytes = new byte[envelope.Length - DigestBytes];
                Buffer.BlockCopy(envelope, 0, expected, 0, DigestBytes);
                Buffer.BlockCopy(envelope, DigestBytes, bytes, 0, bytes.Length);
                if (!Equal(expected, Digest(bytes))) return 42;
                Assembly assembly = Assembly.Load(bytes);
                if (!String.IsNullOrEmpty(assembly.Location)) return 40;
                MethodInfo work = assembly.GetType("PersonalAgent.StorageWindows", true)
                    .GetMethod("Work", BindingFlags.Static | BindingFlags.Public);
                if (work == null) return 40;
                StorageScanContract.WriteFrame(output, expected, StorageScanContract.ProgressLimit);
                byte[] request = StorageScanContract.ReadFrame(input, StorageScanContract.RequestLimit);
                StorageScanContract.Request(request);
                int stopped = 0;
                Task.Run(() =>
                {
                    try { input.ReadByte(); }
                    finally { Interlocked.Exchange(ref stopped, 1); }
                });
                Action<byte[]> progress = value =>
                {
                    output.WriteByte(1);
                    StorageScanContract.WriteFrame(output, value, StorageScanContract.ProgressLimit);
                };
                byte[] report = (byte[])work.Invoke(null, new object[] { request, (Func<bool>)(() =>
                    Volatile.Read(ref stopped) != 0), progress });
                output.WriteByte(2);
                StorageScanContract.WriteFrame(output, report, StorageScanContract.ResultLimit);
                return 0;
            }
            catch { return 40; }
        }

        internal static byte[] Digest(byte[] bytes)
        { using (var sha = SHA256.Create()) return sha.ComputeHash(bytes); }

        internal static bool Equal(byte[] left, byte[] right)
        {
            if (left.Length != right.Length) return false;
            int difference = 0;
            for (int i = 0; i < left.Length; i++) difference |= left[i] ^ right[i];
            return difference == 0;
        }
    }
}
