namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.Globalization;
    using System.IO;
    using System.Threading;
    using System.Threading.Tasks;

    internal sealed class StorageBridgeReply
    {
        internal readonly string Code;
        internal readonly Dictionary<string, object> Report;
        internal StorageBridgeReply(string code, Dictionary<string, object> report = null)
        { Code = code; Report = report; }
    }

    internal sealed class StorageScanBridge : IDisposable
    {
        private const int DeadlineMs = 10000;
        private static readonly string[] SourceNames =
            { "StoragePolicy.cs", "StorageScanContract.cs", "StorageWindows.cs", "StorageWorkerLoader.cs" };
        private readonly object gate = new object();
        private readonly string scratch, temp;
        private readonly StorageScratch owner;
        private bool drainUnverified;
        internal string CleanupStatus { get; private set; }
        private readonly byte[] assembly, assemblyHash, loaderHash;
        private bool stopped;

        private StorageScanBridge(StorageScratch owner, byte[] assembly, byte[] loaderHash)
        {
            this.owner = owner;
            scratch = owner.PathName;
            temp = owner.Temp;
            this.assembly = assembly;
            assemblyHash = StorageWorkerLoader.Digest(assembly);
            this.loaderHash = loaderHash;
        }

        internal static Task<StorageScanBridge> PrepareAsync(TrustedIntegrity integrity, CancellationToken token)
        { return Task.Run(() => Prepare(integrity, token), token); }

        private static string ReadLine(Stream stream, int cap)
        {
            var raw = new byte[cap];
            for (int offset = 0; offset < cap; offset++)
            {
                int current = stream.ReadByte();
                if (current == 10) return StorageScanContract.Utf8.GetString(raw, 0, offset).TrimEnd('\r');
                if (current < 0 || current > 127) throw new IOException("storage-preparation-frame");
                raw[offset] = (byte)current;
            }
            throw new IOException("storage-preparation-limit");
        }

        private static byte[] ParseHash(string hex)
        {
            if (hex.Length != 64) throw new IOException("storage-artifact-hash");
            var output = new byte[32];
            for (int i = 0; i < output.Length; i++)
                if (!Byte.TryParse(hex.Substring(2 * i, 2), NumberStyles.AllowHexSpecifier,
                    CultureInfo.InvariantCulture, out output[i])) throw new IOException("storage-artifact-hash");
            return output;
        }

        private static void WriteLine(Stream stream, string line)
        {
            byte[] frame = StorageScanContract.Utf8.GetBytes(line + "\n");
            stream.Write(frame, 0, frame.Length);
            stream.Flush();
        }

        private static ProcessStartInfo StartInfo(string path, string arguments, string working, string temp)
        {
            var info = new ProcessStartInfo(path, arguments) { WorkingDirectory = working,
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
                RedirectStandardOutput = true, RedirectStandardError = true };
            info.EnvironmentVariables["TEMP"] = temp;
            info.EnvironmentVariables["TMP"] = temp;
            info.EnvironmentVariables["PSModuleAnalysisCachePath"] = Path.Combine(temp, "module-cache");
            return info;
        }

        private static readonly object StartLock = new object();

        private static bool StartBinaryProcess(Process process)
        {
            // .NET Framework creates and auto-flushes StandardInput before Start returns.
            // At CP65001 the default writer emits a preamble even if we only use BaseStream.
            lock (StartLock)
            {
                var encoding = Console.InputEncoding;
                if (encoding.GetPreamble().Length == 0) return process.Start();
                if (encoding.CodePage != 65001) throw new IOException("storage-input-encoding");
                // Keep the console code page; change only the preamble of the managed encoding.
                Console.InputEncoding = new System.Text.UTF8Encoding(false);
                try { return process.Start(); }
                finally { Console.InputEncoding = encoding; }
            }
        }

        private static bool Settled(Task task)
        {
            if (task == null) return true;
            try { return task.Wait(100); }
            catch (AggregateException) { return task.IsCompleted; }
        }

        internal sealed class Lifecycle
        {
            internal int Pid, AssignedProcesses;
            internal bool JobEmpty, ChildExited;
            internal long DrainTicks, ReceivedAt, ValidatedAt, CancelledAt;
            internal void MarkCancelled()
            { Interlocked.CompareExchange(ref CancelledAt, Stopwatch.GetTimestamp(), 0); }
            internal Task HostCompletion = Task.FromResult(0);
        }

        private static async Task CloseAfterExchange(Task exchange, Task errors, Stream input,
            Stream output, Stream error)
        {
            // These pipes are used as binary streams, including by the cancellation sender.
            // Dispose their underlying handles without flushing a text writer to an exited child.
            using (input)
            using (output)
            using (error)
            {
                var settled = Task.WhenAll(exchange, errors);
                try { await settled.ConfigureAwait(false); }
                catch (Exception) { if (!settled.IsFaulted && !settled.IsCanceled) throw; }
            }
        }

        private static T WithJob<T>(ProcessStartInfo info, Func<Process,T> exchange, CancellationToken token,
            Action cleanupFault, Lifecycle lifecycle = null)
        {
            using (var job = CoreJob.Create())
            using (var process = new Process { StartInfo = info })
            {
                token.ThrowIfCancellationRequested();
                var clock = Stopwatch.StartNew();
                if (!StartBinaryProcess(process)) throw new IOException("storage-process-unavailable");
                var inputPipe = process.StandardInput.BaseStream;
                var outputPipe = process.StandardOutput.BaseStream;
                var errorPipe = process.StandardError.BaseStream;
                if (!job.Attach(process))
                {
                    try
                    {
                        if (!process.HasExited) process.Kill();
                        if (!process.WaitForExit(500)) cleanupFault();
                    }
                    catch (System.ComponentModel.Win32Exception) { cleanupFault(); }
                    catch (InvalidOperationException) { cleanupFault(); }
                    finally
                    {
                        using (inputPipe)
                        using (outputPipe)
                        using (errorPipe) { }
                    }
                    throw new IOException("storage-job-unavailable");
                }
                if (lifecycle != null) Volatile.Write(ref lifecycle.Pid, process.Id);
                Task<T> output = null;
                Task<int> errors = null;
                try
                {
                    output = Task.Run(() => exchange(process));
                    errors = Task.Run(() => process.StandardError.BaseStream.ReadByte());
                    while (!output.IsCompleted || !process.HasExited || !errors.IsCompleted)
                    {
                        if (token.IsCancellationRequested)
                        {
                            // Give the control frame a bounded opportunity to stop the reader before the Job drain.
                            try { output.Wait(20); } catch (AggregateException) { }
                            token.ThrowIfCancellationRequested();
                        }
                        if (clock.ElapsedMilliseconds >= DeadlineMs) throw new TimeoutException();
                        if (output.IsFaulted) output.GetAwaiter().GetResult();
                        if (errors.IsFaulted || errors.Status == TaskStatus.RanToCompletion && errors.Result != -1)
                            throw new IOException("storage-worker-transport");
                        Thread.Sleep(5);
                    }
                    token.ThrowIfCancellationRequested();
                    if (clock.ElapsedMilliseconds >= DeadlineMs) throw new TimeoutException();
                    if (output.IsFaulted) output.GetAwaiter().GetResult();
                    if (process.ExitCode != 0 || errors.Result != -1) throw new IOException("storage-worker-transport");
                    return output.GetAwaiter().GetResult();
                }
                finally
                {
                    var drain = Stopwatch.StartNew();
                    bool empty = job.DrainRoutine();
                    if (lifecycle != null)
                    {
                        lifecycle.AssignedProcesses = job.CountAssignedProcesses();
                        lifecycle.JobEmpty = empty;
                        lifecycle.DrainTicks = drain.Elapsed.Ticks;
                        lifecycle.ChildExited = process.HasExited;
                    }
                    if (!empty) job.Dispose(); // Kill-on-close before waiting for any blocked pipe read.
                    bool exchangeSettled = Settled(output);
                    bool errorsSettled = Settled(errors);
                    var closed = CloseAfterExchange((Task)output ?? Task.FromResult(0),
                        (Task)errors ?? Task.FromResult(0), inputPipe, outputPipe, errorPipe);
                    if (lifecycle != null) lifecycle.HostCompletion = closed;
                    // Preparation runs off the UI thread. Keep scratch pinned until its exchange ends.
                    if (lifecycle == null || (exchangeSettled && errorsSettled))
                    {
                        try { closed.GetAwaiter().GetResult(); }
                        catch { cleanupFault(); throw; }
                    }
                    if (!empty || !exchangeSettled || !errorsSettled) cleanupFault();
                }
            }
        }

        private static StorageScanBridge Prepare(TrustedIntegrity integrity, CancellationToken token)
        {
            if (!integrity.Verify()) throw new IOException("storage-integrity");
            token.ThrowIfCancellationRequested();
            StorageScratch owner = StorageScratch.Create(Path.GetTempPath());
            string scratch = owner.PathName, temp = owner.Temp;
            var sources = new List<FileStream>();
            bool cleanupUnverified = false;
            try
            {
                foreach (string name in SourceNames)
                {
                    byte[] source = integrity.VerifiedSource("desktop/" + name);
                    FileStream pinned = owner.CreateSource(name, source);
                    sources.Add(pinned);
                    if (!StorageWorkerLoader.Equal(source, StorageScratch.ReadArtifact(pinned))) throw new IOException("storage-integrity");
                }
                byte[] bootstrap = integrity.VerifiedSource("desktop/StorageWorker.ps1");
                string encoded = Convert.ToBase64String(System.Text.Encoding.Unicode.GetBytes(StorageScanContract.Utf8.GetString(bootstrap)));
                string shell = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
                var info = StartInfo(shell, "-NoLogo -NoProfile -NonInteractive -EncodedCommand " + encoded, scratch, temp);
                var prepared = WithJob(info, process =>
                {
                    Stream stdin = process.StandardInput.BaseStream, stdout = process.StandardOutput.BaseStream;
                    WriteLine(stdin, "prepare-v430");
                    string frame = ReadLine(stdout, 132);
                    if (System.Text.RegularExpressions.Regex.IsMatch(frame, @"\Aprepare-(?:signature|compile)(?::CS[0-9]{4})?\z"))
                        throw new IOException(frame);
                    string[] receipt = frame.Split('|');
                    if (receipt.Length != 2) throw new IOException("storage-preparation-frame");
                    byte[] scanner = owner.Capture("scanner.dll", ParseHash(receipt[0]));
                    byte[] loader = owner.Capture("loader.exe", ParseHash(receipt[1]));
                    WriteLine(stdin, "captured");
                    if (stdout.ReadByte() != -1) throw new IOException("storage-preparation-frame");
                    return new StorageScanBridge(owner, scanner, StorageWorkerLoader.Digest(loader));
                }, token, () => cleanupUnverified = true);
                if (cleanupUnverified) throw new IOException("storage-cleanup-unverified");
                return prepared;
            }
            catch (Exception error)
            {
                foreach (var stream in sources) stream.Dispose();
                sources.Clear();
                if (!owner.Close(!cleanupUnverified))
                    throw new IOException(cleanupUnverified ? "storage-cleanup-unverified" : "storage-scratch-cleanup-unverified", error);
                throw;
            }
            finally
            {
                foreach (var stream in sources) stream.Dispose();
            }
        }

        internal StorageBridgeReply Run(byte[] requestBytes, CancellationToken token, Action<int> progress, Lifecycle lifecycle = null)
        {
            if (!Monitor.TryEnter(gate)) return new StorageBridgeReply("worker-busy");
            try
            {
                if (stopped) return new StorageBridgeReply(drainUnverified ? "cleanup-unverified" : "worker-unavailable");
                if (requestBytes == null || requestBytes.Length > StorageScanContract.RequestLimit - 4)
                    return new StorageBridgeReply("invalid-result");
                var captured = (byte[])requestBytes.Clone();
                var request = StorageScanContract.Request(captured);
                string loader = Path.Combine(scratch, "loader.exe");
                // Both bootstrap path and bytes are pinned while Windows starts it.
                using (var keep = owner.OpenSource("loader.exe"))
                {
                    if (!StorageWorkerLoader.Equal(StorageWorkerLoader.Digest(StorageScratch.ReadArtifact(keep)), loaderHash))
                    { stopped = true; return new StorageBridgeReply("worker-unavailable"); }
                    if (lifecycle == null) lifecycle = new Lifecycle();
                    using (token.Register(lifecycle.MarkCancelled))
                    {
                        var reply = WithJob(StartInfo(loader, "", scratch, temp),
                            process => Exchange(process, captured, request, progress, token, lifecycle), token,
                            () => { drainUnverified = true; stopped = true; }, lifecycle);
                        if (stopped) return new StorageBridgeReply("cleanup-unverified");
                        // Cancellation keeps the previous displayed snapshot, even if validation just finished.
                        if (token.IsCancellationRequested || Interlocked.Read(ref lifecycle.CancelledAt) != 0)
                            return new StorageBridgeReply("cancelled");
                        return reply;
                    }
                }
            }
            catch (OperationCanceledException) { return new StorageBridgeReply(stopped ? "cleanup-unverified" : "cancelled"); }
            catch (TimeoutException) { return new StorageBridgeReply(stopped ? "cleanup-unverified" : "worker-timeout"); }
            catch (InvalidDataException) { return TransportError(); }
            catch (IOException) { return TransportError(); }
            catch (System.ComponentModel.Win32Exception) { return TransportError(); }
            catch (UnauthorizedAccessException) { return TransportError(); }
            catch (InvalidOperationException) { return TransportError(); }
            catch (AggregateException) { return TransportError(); }
            finally { Monitor.Exit(gate); }
        }

        private StorageBridgeReply TransportError()
        { return new StorageBridgeReply(stopped ? "cleanup-unverified" : "invalid-result"); }

        private StorageBridgeReply Exchange(Process process, byte[] requestBytes, StorageScanRequest request, Action<int> progress, CancellationToken token, Lifecycle lifecycle)
        {
            Stream stdin = process.StandardInput.BaseStream, stdout = process.StandardOutput.BaseStream;
            var envelope = new byte[assembly.Length + assemblyHash.Length];
            Buffer.BlockCopy(assemblyHash, 0, envelope, 0, assemblyHash.Length);
            Buffer.BlockCopy(assembly, 0, envelope, assemblyHash.Length, assembly.Length);
            StorageScanContract.WriteFrame(stdin, envelope, StorageWorkerLoader.AssemblyFrameLimit);
            byte[] ready = StorageScanContract.ReadFrame(stdout, StorageScanContract.ProgressLimit);
            if (!StorageWorkerLoader.Equal(ready, assemblyHash)) throw new IOException("storage-worker-integrity");
            StorageScanContract.WriteFrame(stdin, requestBytes, StorageScanContract.RequestLimit);
            Task control = null;
            try
            {
                using (token.Register(() => { control = Task.Run(() => SignalStop(stdin)); }))
                    return ReadResult(stdout, request, progress, token, lifecycle);
            }
            finally
            {
                // Registration disposal joins admission; joining pipe I/O here keeps it on the exchange thread.
                if (control != null) control.GetAwaiter().GetResult();
            }
        }

        private static void SignalStop(Stream stdin)
        {
            try { stdin.WriteByte(0x18); stdin.Flush(); }
            catch (IOException) { }
            catch (ObjectDisposedException) { }
        }

        private static StorageBridgeReply ReadResult(Stream stdout, StorageScanRequest request,
            Action<int> progress, CancellationToken token, Lifecycle lifecycle)
        {
            int marker, visited = 0, pulses = 0;
            while ((marker = stdout.ReadByte()) == 1)
            {
                if (++pulses > 100) throw new IOException("storage-progress-limit");
                int current = StorageScanContract.Progress(StorageScanContract.ReadFrame(stdout, StorageScanContract.ProgressLimit), request);
                if (current < visited) throw new IOException("storage-progress-order");
                visited = current;
                token.ThrowIfCancellationRequested();
                if (progress != null) progress(current);
            }
            if (marker != 2) throw new IOException("storage-result-frame");
            var frame = StorageScanContract.ReadFrame(stdout, StorageScanContract.ResultLimit);
            Interlocked.Exchange(ref lifecycle.ReceivedAt, Stopwatch.GetTimestamp());
            token.ThrowIfCancellationRequested();
            var result = StorageScanContract.Result(frame, request);
            if (stdout.ReadByte() != -1) throw new IOException("storage-result-order");
            Interlocked.Exchange(ref lifecycle.ValidatedAt, Stopwatch.GetTimestamp());
            token.ThrowIfCancellationRequested();
            return new StorageBridgeReply(null, result);
        }

        public void Dispose()
        {
            lock (gate)
            {
                if (CleanupStatus != null) return;
                stopped = true;
                bool cleaned = owner.Close(!drainUnverified);
                CleanupStatus = cleaned ? "cleaned" : drainUnverified ? "cleanup-unverified" : "scratch-cleanup-unverified";
            }
        }
    }
}
