namespace PersonalAgent
{
    using System;
    using System.Diagnostics;
    using System.IO;

    public static class StorageCleanupProbe
    {
        private static readonly byte[] Sample = { 37, 19, 42 };
        private static void Need(bool condition, string code)
        { if (!condition) throw new IOException(code); }

        private static StorageScratch Session(string fixture)
        {
            var session = StorageScratch.Create(fixture);
            using (var pin = session.CreateSource("sample.bin", Sample))
                Need(StorageWorkerLoader.Equal(StorageScratch.ReadArtifact(pin), Sample), "scratch-source");
            return session;
        }

        private static void DirectoryReplacement(string fixture)
        {
            var session = Session(fixture);
            string retired = session.PathName + "-retired";
            bool result = session.Close(true, old =>
            {
                Directory.Move(old, retired);
                Directory.CreateDirectory(old);
            });
            Need(!result && Directory.Exists(session.PathName) && Directory.Exists(retired), "directory-replacement");
        }

        private static void SameName(string fixture)
        {
            var session = Session(fixture);
            string live = Path.Combine(session.PathName, "sample.bin");
            string prior = live + ".old";
            File.Move(live, prior);
            File.WriteAllBytes(live, Sample);
            Need(!session.Close(true) && StorageWorkerLoader.Equal(File.ReadAllBytes(live), Sample)
                && StorageWorkerLoader.Equal(File.ReadAllBytes(prior), Sample), "same-name-replacement");
        }

        private static void Reparse(string fixture)
        {
            var session = Session(fixture);
            string outside = Path.Combine(fixture, "junction-target");
            Directory.CreateDirectory(outside);
            string marker = Path.Combine(outside, "sentinel.bin");
            File.WriteAllBytes(marker, Sample);
            Directory.Move(session.Temp, session.Temp + "-old");
            string cmd = Path.Combine(Environment.SystemDirectory, "cmd.exe");
            var info = new ProcessStartInfo(cmd, "/d /c mklink /J \"" + session.Temp + "\" \"" + outside + "\"") {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true };
            using (var process = Process.Start(info))
            {
                process.WaitForExit();
                Need(process.ExitCode == 0 && (File.GetAttributes(session.Temp) & FileAttributes.ReparsePoint) != 0,
                    "scratch-junction-fixture");
            }
            Need(!session.Close(true) && Directory.Exists(session.Temp)
                && StorageWorkerLoader.Equal(File.ReadAllBytes(marker), Sample), "reparse-cleanup");
        }

        public static string Run(string fixture)
        {
            var normal = Session(fixture);
            Need(normal.Close(true) && !Directory.Exists(normal.PathName), "normal-cleanup");
            DirectoryReplacement(fixture);
            SameName(fixture);
            Reparse(fixture);
            var unknown = Session(fixture);
            Need(!unknown.Close(false) && File.Exists(Path.Combine(unknown.PathName, "sample.bin"))
                && Directory.Exists(unknown.Temp), "cleanup-drain-unverified");
            return "storage-cleanup 5/5 valid/replaced-directory/reparse/replaced-file/unverified-drain";
        }
    }
}
