using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Globalization;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32.SafeHandles;

namespace PersonalAgent
{
    internal sealed class CoreJob : SafeHandleZeroOrMinusOneIsInvalid
    {
        [StructLayout(LayoutKind.Sequential)]
        private struct BasicLimits
        {
            public long ProcessTime, JobTime;
            public uint Flags;
            public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass, SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct ExtendedLimits
        {
            public BasicLimits Basic;
            public ulong ReadOperations, WriteOperations, OtherOperations;
            public ulong ReadBytes, WriteBytes, OtherBytes;
            public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct Accounting
        {
            public long UserTime, KernelTime, PeriodUserTime, PeriodKernelTime;
            public uint PageFaults, TotalProcesses, ActiveProcesses, TerminatedProcesses;
        }

        private CoreJob() : base(true) { }

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern CoreJob CreateJobObject(IntPtr attributes, IntPtr name);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(CoreJob job, int kind, ref ExtendedLimits limits, uint size);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(CoreJob job, IntPtr process);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool TerminateJobObject(CoreJob job, uint exitCode);
        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool QueryInformationJobObject(CoreJob job, int kind, out Accounting accounting, uint size, IntPtr returned);
        [DllImport("kernel32.dll")]
        private static extern bool CloseHandle(IntPtr handle);

        public static CoreJob Create()
        {
            var job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            var limits = new ExtendedLimits();
            limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (job.IsInvalid || !SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(limits)))
            {
                job.Dispose();
                throw new IOException("job-unavailable");
            }
            return job;
        }

        public bool Attach(Process process) { return AssignProcessToJobObject(this, process.Handle); }
        internal int CountAssignedProcesses()
        {
            Accounting accounting;
            return QueryInformationJobObject(this, 1, out accounting, (uint)Marshal.SizeOf(typeof(Accounting)), IntPtr.Zero)
                ? checked((int)accounting.TotalProcesses) : -1;
        }

        internal bool DrainRoutine()
        {
            Accounting accounting;
            uint size = (uint)Marshal.SizeOf(typeof(Accounting));
            if (!QueryInformationJobObject(this, 1, out accounting, size, IntPtr.Zero)) return false;
            if (accounting.ActiveProcesses == 0) return true;
            if (!TerminateJobObject(this, 1)) return false;
            var elapsed = Stopwatch.StartNew();
            do
            {
                if (!QueryInformationJobObject(this, 1, out accounting, size, IntPtr.Zero)) return false;
                if (accounting.ActiveProcesses == 0) return true;
                Thread.Sleep(10);
            } while (elapsed.ElapsedMilliseconds < 500);
            return false;
        }
        protected override bool ReleaseHandle() { return CloseHandle(handle); }
    }

    internal sealed class CoreReply
    {
        public string Status;
        public string Code;
        public object Result;
        public IDictionary<string, object> FollowUp;
        public IDictionary<string, object> ReviewHandoff;
        public IDictionary<string, object> DecisionTrace;
        public IDictionary<string, object> Session;
        public string Display;
        public long Milliseconds;
        public long PeakRss;
        public int StderrBytes;
        public string WarningCode;
        public int? ExitCode;
        public bool ProtocolFault;
    }

    internal static class CoreProcess
    {
        private sealed class TrustedDecision
        {
            internal string Nonce;
            internal bool Sent, Allowed, WriteFailed;
        }

        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private const int OutputLimit = 60 * 1024;
        private static readonly string[] Statuses = {
            "completed", "partial", "blocked", "rejected", "clarify", "unavailable", "failed", "cancelled"
        };

        private static async Task<byte[]> ReadBounded(Stream input, int limit)
        {
            using (var data = new MemoryStream())
            {
                var buffer = new byte[4096];
                int count;
                while ((count = await input.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) != 0)
                {
                    if (data.Length + count > limit) throw new InvalidDataException();
                    data.Write(buffer, 0, count);
                }
                return data.ToArray();
            }
        }

        private static async Task<byte[]> ReadTrusted(Process process, Stream stdin, JavaScriptSerializer json,
            Func<IDictionary<string, object>, Func<bool>, bool> approve, Action<string, int, int> progress, Func<bool> stopped,
            TrustedDecision recorded, object requestAction)
        {
            var stdout = process.StandardOutput.BaseStream;
            var buffer = new byte[4096];
            byte[] final = null;
            bool hasApproval = false;
            int count, frames = 0;
            using (var frame = new MemoryStream())
            {
                while ((count = await stdout.ReadAsync(buffer, 0, buffer.Length).ConfigureAwait(false)) != 0)
                {
                    for (int i = 0; i < count; i++)
                    {
                        if (final != null) throw new FormatException();
                        if (buffer[i] != 10)
                        {
                            if (frame.Length >= OutputLimit + 1) throw new InvalidDataException();
                            frame.WriteByte(buffer[i]);
                            continue;
                        }
                        if (++frames > 192) throw new InvalidDataException();
                        var bytes = frame.ToArray();
                        frame.SetLength(0);
                        var envelope = DecodeReply(json, bytes);
                        object status, version, result;
                        if (envelope == null || !envelope.TryGetValue("status", out status)
                            || !envelope.TryGetValue("version", out version) || !Equals(version, 1))
                            throw new FormatException();
                        if (!Equals(status, "progress") && !Equals(status, "approval"))
                        {
                            final = bytes;
                            continue;
                        }
                        if (!envelope.TryGetValue("result", out result)) throw new FormatException();
                        var data = result as IDictionary<string, object>;
                        if (data == null) throw new FormatException();
                        if (Equals(status, "progress"))
                        {
                            object phase, entries, size;
                            if (bytes.Length > 512 || !data.TryGetValue("phase", out phase) || !(phase is string))
                                throw new FormatException();
                            int items = data.TryGetValue("entries", out entries) && entries is int ? (int)entries : -1;
                            int hashed = data.TryGetValue("bytes", out size) && size is int ? (int)size : -1;
                            if (!stopped() && progress != null) progress((string)phase, items, hashed);
                            continue;
                        }
                        object nonce, action;
                        if (hasApproval || approve == null || bytes.Length > 16384
                            || !data.TryGetValue("nonce", out nonce) || !(nonce is string)
                            || !data.TryGetValue("action", out action) || !(action is string) || !Equals(action, requestAction))
                            throw new FormatException();
                        hasApproval = true;
                        recorded.Nonce = (string)nonce;
                        if (stopped()) throw new OperationCanceledException();
                        bool allow = approve(data, stopped);
                        if (stopped()) throw new OperationCanceledException();
                        var decision = Utf8.GetBytes(json.Serialize(new { version = 1, nonce, allow }) + "\n");
                        if (stopped()) throw new OperationCanceledException();
                        try
                        {
                            await stdin.WriteAsync(decision, 0, decision.Length).ConfigureAwait(false);
                            stdin.Flush();
                            recorded.Sent = true;
                            recorded.Allowed = allow;
                        }
                        catch (IOException) { recorded.WriteFailed = true; }
                        catch (ObjectDisposedException) { recorded.WriteFailed = true; }
                    }
                }
            }
            if (final == null) throw new FormatException();
            return final;
        }

        private static bool ConsistentRun(CoreReply reply, object action, TrustedDecision decision)
        {
            if (decision.WriteFailed)
                return reply.Status == "rejected" && reply.Code == "approval-expired";
            var result = reply.Result as IDictionary<string, object>;
            object execution, nonce, returnedAction, exit, install;
            bool spawned = result != null && result.TryGetValue("execution", out execution) && Equals(execution, "spawned");
            if (spawned)
                return decision.Sent && decision.Allowed
                    && result.TryGetValue("approvalNonce", out nonce) && Equals(nonce, decision.Nonce)
                    && result.TryGetValue("action", out returnedAction) && Equals(returnedAction, action)
                    && (reply.Status != "completed" || result.TryGetValue("exit", out exit) && Equals(exit, 0));
            if (reply.Status != "completed") return true;
            return decision.Nonce == null && Equals(action, "install") && result != null
                && result.TryGetValue("action", out returnedAction) && Equals(returnedAction, action)
                && result.TryGetValue("execution", out execution) && Equals(execution, "not-spawned")
                && result.TryGetValue("installState", out install) && Equals(install, "current")
                && !result.ContainsKey("exit") && !result.ContainsKey("approvalNonce");
        }

        private static IDictionary<string, object> DecodeReply(JavaScriptSerializer json, byte[] bytes)
        {
            int length = bytes.Length;
            if (length > 0 && bytes[length - 1] == 10) length--;
            if (length > 0 && bytes[length - 1] == 13) length--;
            if (length > OutputLimit) throw new InvalidDataException();
            try { return json.DeserializeObject(Utf8.GetString(bytes, 0, length)) as IDictionary<string, object>; }
            catch (ArgumentException) { throw new FormatException(); }
            catch (InvalidOperationException) { throw new FormatException(); }
        }

        private static void RecordDiagnostics(CoreReply reply, Task<byte[]> errors)
        {
            if (errors.Status != TaskStatus.RanToCompletion) return;
            reply.StderrBytes = errors.Result.Length;
            if (reply.StderrBytes == 0) return;
            // Keep only an allowlisted category. stderr may contain private data.
            var warning = Regex.Match(Encoding.ASCII.GetString(errors.Result),
                @"(?m)^\(node:\d+\) \[(DEP\d{4})\] DeprecationWarning:");
            if (warning.Success) reply.WarningCode = warning.Groups[1].Value;
        }

        public static CoreReply Run(string node, string root, string operation, string field, string value,
            CancellationToken token, IDictionary<string, object> extra = null,
            Func<IDictionary<string, object>, Func<bool>, bool> approve = null, Action<string, int, int> progress = null,
            int? maximumWaitMs = null, string taskKey = null, bool verifyDiagnosticDrain = false)
        {
            var watch = Stopwatch.StartNew();
            var reply = new CoreReply { Status = "failed", Code = "core-unavailable" };
            var json = new JavaScriptSerializer { MaxJsonLength = 65536, RecursionLimit = 32 };
            var fields = new Dictionary<string, object> { { "version", 1 }, { "operation", operation } };
            if (field != null) fields.Add(field, value);
            if (extra != null) foreach (var pair in extra) fields.Add(pair.Key, pair.Value);
            bool trusted = operation == "trusted-clone" || operation == "trusted-open" || operation == "trusted-run"
                || operation == "trusted-accept";
            bool routine = operation == "routine-run";
            bool drainJob = routine || operation == "optimizer-read" || verifyDiagnosticDrain;
            var decision = new TrustedDecision();
            object requestAction;
            fields.TryGetValue("action", out requestAction);
            int timeoutMs = trusted ? (approve == null ? 140000 : 630000)
                : operation == "ask" ? 60000 : operation == "knowledge" && fields.ContainsKey("localModel") ? 50000 : 18000;
            if (routine) timeoutMs = 6000;
            if (maximumWaitMs.HasValue) timeoutMs = Math.Min(timeoutMs, maximumWaitMs.Value);
            int sessionClosed = 0;
            Func<bool> stopped = () => Volatile.Read(ref sessionClosed) != 0 || token.IsCancellationRequested
                || watch.ElapsedMilliseconds >= timeoutMs;

            try
            {
                var input = Utf8.GetBytes(json.Serialize(fields) + (trusted ? "\n" : ""));
                if (operation == "task-save" && input.Length > TaskContract.SaveBytes)
                    return new CoreReply { Status = "rejected", Code = "task-frame-limit", Display = TaskContract.FrameMessage };
                if (input.Length > 4096)
                    return new CoreReply { Status = "rejected", Code = operation == "ask" ? "ask-input-limit" : "invalid-request",
                        Display = operation == "ask" ? "Khung JSON vượt 4096 byte UTF-8. Hãy chia nhỏ nội dung gửi." : null };
                using (var job = CoreJob.Create())
                using (var process = new Process())
                {
                    process.StartInfo = new ProcessStartInfo(node, trusted ? @"core\trusted-local.mjs" : @"core\desktop-bridge.mjs") {
                        WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
                    };
                    if (operation == "ask") process.StartInfo.Arguments += " --progress";
                    process.StartInfo.EnvironmentVariables.Remove("NODE_OPTIONS");
                    process.StartInfo.EnvironmentVariables.Remove("NODE_PATH");
                    process.StartInfo.EnvironmentVariables.Remove("NODE_V8_COVERAGE");
                    process.StartInfo.EnvironmentVariables.Remove("NODE_COMPILE_CACHE");
                    process.StartInfo.EnvironmentVariables.Remove("PA_DESKTOP_TASK_KEY");
                    if (operation == "ask" && taskKey != null)
                        process.StartInfo.EnvironmentVariables.Add("PA_DESKTOP_TASK_KEY", taskKey);
                    if (token.IsCancellationRequested) return new CoreReply { Status = "cancelled" };
                    process.Start();
                    if (!job.Attach(process))
                    {
                        if (!process.HasExited) process.Kill();
                        return new CoreReply { Status = "failed", Code = drainJob ? "routine-cleanup-unverified" : "job-unavailable" };
                    }

                    var errors = ReadBounded(process.StandardError.BaseStream, 4 * 1024);
                    using (var stdin = process.StandardInput.BaseStream)
                    {
                        try
                        {
                            stdin.Write(input, 0, input.Length);
                            if (trusted) stdin.Flush();
                            else stdin.Dispose();
                            var output = trusted || operation == "ask" ? Task.Run(() => ReadTrusted(process, stdin, json, approve, progress, stopped, decision, requestAction))
                                : ReadBounded(process.StandardOutput.BaseStream, OutputLimit + 2);
                            long? faultDeadline = null;
                            while (true)
                            {
                                bool exited = process.HasExited;
                                if (!exited)
                                {
                                    process.Refresh();
                                    try { reply.PeakRss = Math.Max(reply.PeakRss, process.PeakWorkingSet64); }
                                    catch (InvalidOperationException) { } // The process may exit between observations.
                                    catch (System.ComponentModel.Win32Exception) { }
                                }
                                if (token.IsCancellationRequested)
                                {
                                    reply.Status = "cancelled";
                                    reply.Code = null;
                                    break;
                                }
                                if (output.IsFaulted || errors.IsFaulted)
                                {
                                    var outputFailure = output.IsFaulted ? output.Exception.GetBaseException() : null;
                                    var errorFailure = errors.IsFaulted ? errors.Exception.GetBaseException() : null;
                                    if (outputFailure is InvalidDataException || errorFailure is InvalidDataException)
                                    {
                                        reply.Code = "output-limit";
                                        break;
                                    }
                                    reply.ProtocolFault = outputFailure is FormatException;
                                    if (!faultDeadline.HasValue)
                                        faultDeadline = Math.Min(timeoutMs, watch.ElapsedMilliseconds + 200);
                                    if ((!exited || !errors.IsCompleted) && watch.ElapsedMilliseconds < faultDeadline.Value)
                                    {
                                        token.WaitHandle.WaitOne((int)Math.Max(0, Math.Min(35, faultDeadline.Value - watch.ElapsedMilliseconds)));
                                        continue;
                                    }
                                    if (process.HasExited) reply.ExitCode = process.ExitCode;
                                    if (reply.ExitCode.HasValue && reply.ExitCode.Value != 0)
                                    {
                                        reply.Code = "core-exit";
                                    }
                                    else reply.Code = outputFailure is FormatException ? "invalid-core-response" : "core-unavailable";
                                    RecordDiagnostics(reply, errors);
                                    break;
                                }
                                if (watch.ElapsedMilliseconds >= timeoutMs)
                                {
                                    reply.Code = "core-timeout";
                                    break;
                                }
                                if (exited && output.IsCompleted && errors.IsCompleted)
                                {
                                    RecordDiagnostics(reply, errors);
                                    reply.ExitCode = process.ExitCode;
                                    if (process.ExitCode != 0)
                                    {
                                        reply.Code = "core-exit";
                                        break;
                                    }
                                    var result = DecodeReply(json, output.Result);
                                    object version, status, code, data, display, followUp, session, reviewHandoff;
                                    if (result == null || !result.TryGetValue("version", out version) || !Equals(version, 1)
                                        || !result.TryGetValue("status", out status) || Array.IndexOf(Statuses, status as string) < 0
                                        || (result.TryGetValue("code", out code) && code != null && !(code is string))
                                        || (result.TryGetValue("display", out display) && display != null && !(display is string))
                                        || (result.TryGetValue("followUp", out followUp) && followUp != null && !(followUp is IDictionary<string, object>))
                                        || (result.TryGetValue("session", out session) && session != null && !(session is IDictionary<string, object>))
                                        || (TaskContract.IsOperation(operation) && !TaskContract.ValidReply(operation, result))
                                        || (routine && !RoutineContract.ValidReply(value, result)))
                                    {
                                        reply.Code = "invalid-core-response";
                                        break;
                                    }
                                    reply.Status = (string)status;
                                    reply.Code = result.TryGetValue("code", out code) ? code as string : null;
                                    if (result.TryGetValue("result", out data)) reply.Result = data;
                                    if (result.TryGetValue("display", out display)) reply.Display = display as string;
                                    if (result.TryGetValue("followUp", out followUp)) reply.FollowUp = followUp as IDictionary<string, object>;
                                    if (result.TryGetValue("session", out session)) reply.Session = session as IDictionary<string, object>;
                                    if (operation == "ask" && result.TryGetValue("reviewHandoff", out reviewHandoff))
                                        reply.ReviewHandoff = reviewHandoff as IDictionary<string, object>;
                                    object decisionTrace;
                                    if (operation == "ask" && result.TryGetValue("decisionTrace", out decisionTrace))
                                        reply.DecisionTrace = decisionTrace as IDictionary<string, object>;
                                    if (operation == "trusted-run" && !ConsistentRun(reply, requestAction, decision))
                                    {
                                        reply.Status = "failed";
                                        reply.Code = "approval-result-mismatch";
                                        reply.Result = null;
                                        reply.Display = null;
                                        reply.ProtocolFault = true;
                                    }
                                    break;
                                }
                                token.WaitHandle.WaitOne(35);
                            }
                        }
                        finally
                        {
                            Interlocked.Exchange(ref sessionClosed, 1);
                            if (drainJob && !job.DrainRoutine())
                            {
                                reply.Status = "failed";
                                reply.Code = "routine-cleanup-unverified";
                                reply.Result = null;
                            }
                        }
                    }
                }
            }
            catch (Exception error)
            {
                if (reply.Code != "routine-cleanup-unverified") reply.Code = error is InvalidDataException ? "output-limit"
                    : error is FormatException ? "invalid-core-response" : "core-unavailable";
            }
            reply.Milliseconds = watch.ElapsedMilliseconds;
            return reply;
        }
    }

    internal static class TaskContract
    {
        internal const int SaveBytes = 3200;
        internal const int PageSize = 24;
        internal const string FrameMessage = "Yêu cầu lưu công việc vượt 3200 byte UTF-8 sau khi tạo JSON. Hãy rút ngắn nội dung hoặc checklist.";
        internal static readonly string[] Statuses = { "pending", "in-progress", "completed", "cancelled" };
        internal static readonly string[] Priorities = { "low", "normal", "high" };
        internal static readonly string[] EditKeys = { "title", "description", "status", "priority", "dueDate", "checklist" };
        internal static readonly string[] Buckets = { "today", "overdue", "upcoming", "undated", "later", "completed", "cancelled" };
        internal static readonly string[] BucketLabels = { "Đến hạn hôm nay", "Quá hạn", "Trong 7 ngày tới", "Chưa có deadline", "Đến hạn sau 7 ngày", "Đã hoàn thành", "Đã hủy" };
        private static readonly System.Globalization.CultureInfo Invariant = System.Globalization.CultureInfo.InvariantCulture;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);

        internal static bool IsOperation(string operation)
        { return operation == "task-list" || operation == "task-show" || operation == "task-save"; }

        internal static bool Keys(IDictionary<string, object> fields, params string[] keys)
        { return fields != null && fields.Count == keys.Length && Array.TrueForAll(keys, fields.ContainsKey); }

        internal static object Value(IDictionary<string, object> fields, string key)
        {
            object value;
            return fields != null && fields.TryGetValue(key, out value) ? value : null;
        }

        internal static bool Id(object value)
        { return value is string && Regex.IsMatch((string)value, @"\A[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\z"); }

        internal static bool Revision(object value)
        { return Date(value, "yyyy-MM-dd'T'HH:mm:ss.fff'Z'"); }

        private static bool Date(object value, string format)
        {
            DateTime parsed;
            return value is string && DateTime.TryParseExact((string)value, format, Invariant,
                System.Globalization.DateTimeStyles.None, out parsed) && parsed.ToString(format, Invariant) == (string)value;
        }

        internal static bool Text(object value, int limit, bool empty = false, bool multiline = false)
        {
            string text = value as string;
            if (text == null || !empty && (text.Length == 0 || text != text.Trim())) return false;
            try { if (Utf8.GetByteCount(text) > limit) return false; }
            catch (EncoderFallbackException) { return false; }
            for (int i = 0; i < text.Length; i++)
            {
                if (multiline && text[i] == '\n') continue;
                var category = System.Globalization.CharUnicodeInfo.GetUnicodeCategory(text, i);
                if (category == System.Globalization.UnicodeCategory.Control || category == System.Globalization.UnicodeCategory.Format) return false;
                if (Char.IsHighSurrogate(text[i])) i++;
            }
            return true;
        }

        private static bool Common(IDictionary<string, object> record)
        {
            return Text(record["title"], 160) && Array.IndexOf(Statuses, record["status"] as string) >= 0
                && Array.IndexOf(Priorities, record["priority"] as string) >= 0
                && (record["dueDate"] == null || Date(record["dueDate"], "yyyy-MM-dd"));
        }

        internal static bool ValidRecord(IDictionary<string, object> record, bool saved)
        {
            if (!Keys(record, saved ? new[] { "title", "description", "status", "priority", "dueDate", "checklist", "id", "createdAt", "updatedAt" } : EditKeys)
                || !Common(record) || !Text(record["description"], 768, true, true)) return false;
            var items = record["checklist"] as IList;
            if (items == null || items.Count > 12) return false;
            foreach (var item in items)
            {
                var fields = item as IDictionary<string, object>;
                if (!Keys(fields, "text", "done") || !Text(fields["text"], 96) || !(fields["done"] is bool)) return false;
            }
            return !saved || Id(record["id"]) && Revision(record["createdAt"]) && Revision(record["updatedAt"])
                && String.CompareOrdinal((string)record["createdAt"], (string)record["updatedAt"]) <= 0;
        }

        internal static bool FitsEdit(IDictionary<string, object> arguments)
        {
            var update = new Dictionary<string, object>(arguments) { { "version", 1 }, { "operation", "task-save" } };
            if (!update.ContainsKey("id")) update.Add("id", "00000000-0000-4000-8000-000000000000");
            if (!update.ContainsKey("revision")) update.Add("revision", "2026-01-01T00:00:00.000Z");
            return Utf8.GetByteCount(new JavaScriptSerializer().Serialize(update)) <= SaveBytes;
        }

        private static bool Count(object value, int max) { return value is int && (int)value >= 0 && (int)value <= max; }

        private static bool ValidSummary(IDictionary<string, object> row)
        {
            return Keys(row, "id", "revision", "title", "status", "priority", "dueDate", "bucket", "done", "total")
                && Id(row["id"]) && Revision(row["revision"]) && Common(row)
                && Array.IndexOf(Buckets, row["bucket"] as string) >= 0 && Count(row["total"], 12) && Count(row["done"], (int)row["total"]);
        }

        internal static bool ValidReply(string operation, IDictionary<string, object> reply)
        {
            if (reply == null || !Equals(Value(reply, "version"), 1) || !Text(Value(reply, "display"), 512, false, true)) return false;
            var status = Value(reply, "status") as string;
            var code = Value(reply, "code") as string;
            var result = Value(reply, "result") as IDictionary<string, object>;
            if (status == "rejected" || status == "cancelled" || status == "partial" && code == "task-reply-invalid")
                return Keys(reply, "version", "status", "display", "code") && code != null && Regex.IsMatch(code, @"\A[a-z-]+\z");
            if (status == "partial") return operation == "task-save" && code == "lock-release-failed"
                && Keys(reply, "version", "status", "display", "code", "result") && Keys(result, "id", "revision", "committed")
                && Equals(result["committed"], true) && Id(result["id"]) && Revision(result["revision"]);
            if (status != "completed" || !Keys(reply, "version", "status", "display", "result")) return false;
            if (operation == "task-show") return ValidRecord(result, true);
            if (operation == "task-save") return Keys(result, "id", "revision") && Id(result["id"]) && Revision(result["revision"]);
            if (!Keys(result, "tasks", "offset", "nextOffset", "withheld", "total", "today", "overdue")
                || !Count(result["offset"], 127) || (int)result["offset"] % PageSize != 0
                || result["nextOffset"] != null && (!Count(result["nextOffset"], 127) || (int)result["nextOffset"] != (int)result["offset"] + PageSize)
                || !Count(result["withheld"], 128) || !Count(result["total"], 128) || !Count(result["today"], 128) || !Count(result["overdue"], 128)) return false;
            var rows = result["tasks"] as IList;
            if (rows == null || rows.Count > PageSize) return false;
            foreach (var row in rows) if (!ValidSummary(row as IDictionary<string, object>)) return false;
            return true;
        }
    }

    internal static class RoutineContract
    {
        internal static readonly string[] Presets = { "pc-resources", "task-reminders" };
        internal static readonly string[] Names = { "Kiểm tra tài nguyên PC", "Nhắc công việc" };
        internal static readonly string[] Buckets = { "overdue", "today", "upcoming" };
        internal static readonly string[] BucketNames = { "Quá hạn", "Hôm nay", "Trong 7 ngày tới" };

        private static bool Number(object value, double min, double max)
        {
            if (!(value is int || value is long || value is decimal || value is double)) return false;
            double number = Convert.ToDouble(value);
            return number >= min && number <= max;
        }
        private static long? Bytes(object value)
        { return (value is int || value is long) && Number(value, 0, 9007199254740991d) ? (long?)Convert.ToInt64(value) : null; }

        internal static bool ValidReply(string preset, IDictionary<string, object> reply)
        {
            var status = TaskContract.Value(reply, "status") as string;
            if (status == "rejected") return TaskContract.Keys(reply,"version","status","code")
                && Equals(reply["code"], "invalid-routine");
            if (!TaskContract.Keys(reply,"version","status","result") || !Equals(reply["version"], 1)) return false;
            var data = reply["result"] as IDictionary<string, object>;
            if (data == null || Array.IndexOf(Presets, preset) < 0 || !Equals(TaskContract.Value(data,"preset"),preset)
                || !TaskContract.Revision(TaskContract.Value(data,"at"))) return false;
            if (status == "unavailable" || status == "cancelled") return TaskContract.Keys(data,"preset","at");
            if (preset == "pc-resources")
            {
                if (!TaskContract.Keys(data,"preset","at","cpu","memory")) return false;
                var cpu = data["cpu"] as IDictionary<string, object>;
                var memory = data["memory"] as IDictionary<string, object>;
                if (data["cpu"] != null && (!TaskContract.Keys(cpu,"utilizationPercent","sampleMs")
                    || !Number(cpu["utilizationPercent"],0,100) || !Number(cpu["sampleMs"],0.000001,3000))) return false;
                if (data["memory"] != null)
                {
                    if (!TaskContract.Keys(memory,"totalBytes","availableBytes","usedBytes")) return false;
                    long? total = Bytes(memory["totalBytes"]), available = Bytes(memory["availableBytes"]), used = Bytes(memory["usedBytes"]);
                    if (total == null || total <= 0 || !available.HasValue || !used.HasValue || available + used != total) return false;
                }
                return cpu != null && memory != null ? status == "completed" : (cpu != null || memory != null) && status == "partial";
            }
            if (status != "completed" || !TaskContract.Keys(data,"preset","at","counts","items","fingerprint")) return false;
            var counts = data["counts"] as IDictionary<string, object>;
            var rows = data["items"] as IList;
            string fingerprint = data["fingerprint"] as string;
            if (!TaskContract.Keys(counts,Buckets) || rows == null || fingerprint == null
                || !Regex.IsMatch(fingerprint,@"\A[a-f0-9]{64}\z")) return false;
            int sum = 0;
            foreach (var key in Buckets)
            {
                if (!(counts[key] is int) || !Number(counts[key],0,128)) return false;
                sum += (int)counts[key];
            }
            if (sum > 128 || rows.Count != Math.Min(8,sum)) return false;
            var seen = new int[Buckets.Length];
            foreach (var row in rows)
            {
                var item = row as IDictionary<string, object>;
                if (!TaskContract.Keys(item,"title","dueDate","bucket") || !TaskContract.Text(item["title"],160)
                    || !TaskContract.Revision((item["dueDate"] as string) + "T00:00:00.000Z")) return false;
                int index = Array.IndexOf(Buckets,item["bucket"] as string);
                if (index < 0 || ++seen[index] > (int)counts[Buckets[index]]) return false;
            }
            return true;
        }
    }

    internal sealed class RoutineSchedule
    {
        private readonly Func<long> clock;
        private long interval, generation;
        private long? activeTicket;
        internal bool Enabled { get; private set; }
        internal bool Paused { get; private set; }
        internal bool Running { get { return activeTicket.HasValue; } }
        internal long Next { get; private set; }
        internal long Remaining { get { return Math.Max(0, Next - clock()); } }

        internal RoutineSchedule(Func<long> clock) { this.clock = clock; }

        internal bool Enable(int minutes)
        {
            if (Enabled || Running || (minutes != 5 && minutes != 15 && minutes != 30 && minutes != 60)) return false;
            interval = minutes * 60000L;
            Enabled = true;
            Next = clock() + interval;
            return true;
        }

        internal void Pause() { if (Enabled) Paused = true; }
        internal void Resume()
        {
            if (!Enabled || !Paused) return;
            Paused = false;
            Next = clock() + interval;
        }

        internal void Stop()
        {
            Enabled = Paused = false;
            generation++;
        }

        internal long? Begin(bool scheduled, bool busy, out bool skipped)
        {
            skipped = false;
            if (Running || scheduled && (!Enabled || Paused || clock() < Next)) return null;
            if (busy)
            {
                if (scheduled) { Next = clock() + interval; skipped = true; }
                return null;
            }
            activeTicket = ++generation;
            return activeTicket;
        }

        internal bool Finish(long ticket)
        {
            if (activeTicket != ticket) return false;
            activeTicket = null;
            if (Enabled && !Paused) Next = clock() + interval;
            return ticket == generation;
        }
    }

    internal sealed class TrustedIntegrity
    {
        private static readonly string[] Files = {
            "Open-Personal-Agent.cmd", "desktop/AgentWindow.cs", "desktop/SmartDiagnosticsPage.cs", "core/trusted-local.mjs", "core/github-url.mjs", "core/trusted-runtime.mjs",
            "core/trusted-snapshot.mjs", "core/trusted-diagnostics.mjs", "core/tool-contract.mjs", "core/windows-volume.mjs",
            "core/windows-system-tool.mjs", "core/knowledge/sensitive.mjs", "tools/github-agent.mjs", "tools/repository-review.mjs",
            "tools/review-documents.mjs", "tools/review-signals.mjs", "tools/review-python.mjs", "tools/node-version-range.mjs",
            "desktop/CleanerPage.cs", "desktop/CleanerWindows.cs", "desktop/OptimizerPage.cs", "desktop/OptimizerWindows.cs", "core/pc-optimizer-read.mjs",
            "core/windows-processes.mjs", "core/pc-diagnostics.mjs", "desktop/StoragePolicy.cs", "desktop/StorageScanContract.cs",
            "desktop/StorageScanBridge.cs", "desktop/StorageWorkerLoader.cs", "desktop/StorageWorker.ps1", "desktop/StorageWindows.cs",
            "desktop/StorageScratch.cs", "desktop/StoragePage.cs"
        };
        private readonly string root;
        private readonly Dictionary<string, string> expected = new Dictionary<string, string>(StringComparer.Ordinal);
        private bool stopped;

        internal TrustedIntegrity(string root)
        {
            this.root = Path.GetFullPath(root);
            try
            {
                foreach (string line in Read("desktop/trusted-release.sha256", 8192).Split('\n'))
                {
                    if (line.Length == 0) continue;
                    var record = Regex.Match(line, @"^([a-f0-9]{64})  ([a-zA-Z0-9./-]+)$");
                    if (!record.Success || Array.IndexOf(Files, record.Groups[2].Value) < 0) { stopped = true; return; }
                    expected.Add(record.Groups[2].Value, record.Groups[1].Value);
                }
                stopped = expected.Count != Files.Length || !Verify();
            }
            catch { stopped = true; }
        }

        private string Read(string relative, int limit)
        {
            string file = Path.Combine(root, relative.Replace('/', Path.DirectorySeparatorChar));
            for (string segment = file; segment != null; segment = Path.GetDirectoryName(segment))
                if ((File.GetAttributes(segment) & FileAttributes.ReparsePoint) != 0) throw new IOException();
            using (var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read))
            using (var reader = new StreamReader(stream, new UTF8Encoding(false, true), false))
            {
                if (stream.Length > limit) throw new IOException();
                return reader.ReadToEnd().Replace("\r\n", "\n");
            }
        }

        internal byte[] VerifiedSource(string relative)
        {
            string known;
            if (stopped || !expected.TryGetValue(relative, out known)) throw new IOException("agent-integrity-mismatch");
            byte[] bytes = Encoding.UTF8.GetBytes(Read(relative, 512 * 1024));
            using (var hash = SHA256.Create())
            {
                string actual = BitConverter.ToString(hash.ComputeHash(bytes)).Replace("-", "").ToLowerInvariant();
                if (actual != known) { stopped = true; throw new IOException("agent-integrity-mismatch"); }
            }
            return bytes;
        }

        internal bool Verify()
        {
            if (stopped) return false;
            try
            {
                using (var hash = SHA256.Create())
                    foreach (string file in Files)
                    {
                        string digest = BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(Read(file, 512 * 1024))))
                            .Replace("-", "").ToLowerInvariant();
                        if (digest != expected[file]) { stopped = true; return false; }
                    }
            }
            catch { stopped = true; }
            return !stopped;
        }
    }

    public sealed partial class AgentWindow : Form
    {
        private sealed class Page
        {
            public readonly string Operation, Title, Description, Field, Section;
            public Page(string operation, string title, string description, string field = null, string section = null)
            { Operation = operation; Title = title; Description = description; Field = field; Section = section; }
            public override string ToString() { return Title; }
        }

        private sealed class RuntimeChoice
        {
            public readonly string Id, Label;
            public RuntimeChoice(IDictionary<string, object> fields)
            {
                Id = (string)fields["id"];
                Label = String.Format("Node {0} · npm {1}{2}", fields["node"], fields["npm"], Id == "agent" ? " (Agent)" : "");
            }
            public override string ToString() { return Label; }
        }

        private sealed class MemoryChoice
        {
            public readonly string Id, Title, Revision, Relation;
            public MemoryChoice(IDictionary<string, object> fields)
            {
                Id = (string)fields["id"]; Title = Safe((string)fields["title"]); Revision = (string)fields["revision"];
                object relation;
                if (fields.TryGetValue("relation", out relation)) Relation = relation as string;
            }
            public override string ToString()
            {
                string reason = Relation == "conflict" ? "Khác giá trị · " : Relation == "duplicate" ? "Trùng nội dung · "
                    : Relation == "related" ? "Có thể liên quan · " : "";
                return reason + Title;
            }
        }

        private sealed class MemoryDraft
        {
            public readonly IDictionary<string, object> Record;
            public readonly List<MemoryChoice> Candidates;
            public readonly bool Experience;
            public MemoryDraft(IDictionary<string, object> record, List<MemoryChoice> candidates, bool experience)
            { Record = record; Candidates = candidates; Experience = experience; }
        }

        private sealed class TaskDraft
        {
            public readonly IDictionary<string, object> Record;
            public readonly string Id, Revision;
            public TaskDraft(IDictionary<string, object> record, string id, string revision)
            { Record = record; Id = id; Revision = revision; }
        }

        private sealed class TaskChoice
        {
            public readonly string Id, Revision;
            private readonly string label;
            public TaskChoice(IDictionary<string, object> row)
            {
                Id = (string)row["id"]; Revision = (string)row["revision"];
                var bucket = Array.IndexOf(TaskContract.Buckets, row["bucket"] as string);
                label = row["title"] + " · " + TaskContract.BucketLabels[bucket]
                    + (row["dueDate"] == null ? "" : " " + row["dueDate"])
                    + ((int)row["total"] == 0 ? "" : " · " + row["done"] + "/" + row["total"]);
            }
            public override string ToString() { return label; }
        }

        private static readonly Page[] Pages = {
            new Page("ask", "Trợ lý AI", "Mô tả việc bạn cần làm hoặc sự cố đang gặp. Bạn có thể bổ sung lỗi, tên dự án hay phạm vi đo ở lượt sau.", "question"),
            new Page("checkup", "Chẩn đoán tổng hợp", "Đo CPU, RAM và tiến trình trong một lần kiểm tra.", section: "optimizer"),
            new Page("diagnose", "CPU và RAM", "Đo mức sử dụng CPU và bộ nhớ vật lý.", section: "optimizer"),
            new Page("processes", "Tiến trình", "Xem các tiến trình đứng đầu theo CPU và bộ nhớ.", section: "optimizer"),
            new Page("apps", "Phần mềm", "Xem phần mềm đã đăng ký trên máy này."),
            new Page("large-files", "Tìm tệp chiếm nhiều dung lượng", "Xem tối đa 20 tệp lớn nhất theo kích thước logic trong phần đã quét. Kết quả có thể chưa đầy đủ khi chạm giới hạn hoặc gặp mục không đọc được.", "path", "capacity"),
            new Page("repository-review", "Đánh giá repository", "Chọn repository cục bộ để đọc manifest, tài liệu và tín hiệu tương thích.", "path"),
            new Page("repository-plan", "Kế hoạch GitHub", "Chọn repository cục bộ để xem kế hoạch và lý do K3 chặn thực thi.", "path"),
            new Page("file-backup", "Xem trước sao lưu", "Chọn một tệp để xem đích dự kiến, kích thước và lý do K3 chặn ghi.", "path"),
            new Page("status", "Trạng thái Agent", "Kiểm tra phiên bản, model Ollama trên máy và giới hạn quyền."),
            new Page("trusted-clone", "Dự án tin cậy", "Dán URL GitHub hoặc chọn Mở bản đã tải… để mở thư mục UUID trong projects. Mỗi bước npm cần phê duyệt riêng.", "url"),
            new Page("folder-usage", "Tìm thư mục chiếm nhiều dung lượng", "Xem tối đa 12 thư mục con và 20 tệp theo kích thước logic quan sát được. Các thư mục lồng nhau có thể cùng tính một tệp.", "path", "capacity"),
            new Page("startup", "Ứng dụng khởi động", "Đọc đăng ký Run, RunOnce và Startup Folder để biết mục nào cần đối chiếu."),
            new Page("memory-list", "Bộ nhớ", "Nhập từ khóa để tìm, hoặc để trống để xem các ghi nhớ cá nhân.", "query"),
            new Page("knowledge", "Kiến thức", "Tìm đoạn có nguồn cục bộ. Chọn Ollama để yêu cầu tổng hợp từ các đoạn liên quan.", "question"),
            new Page("task-list", "Công việc", "Tìm theo tên, xem hạn và cập nhật công việc đã lưu.", "query"),
            new Page("automation", "Tự động hóa", "Lịch chỉ đọc trong cửa sổ Agent đang mở."),
            new Page("optimizer", "Tối ưu máy tính", ""),
            new Page("cleaner", "Dọn dẹp", "")
        };

        private static readonly Color Ink = Color.FromArgb(23, 35, 53);
        private static readonly Color Muted = Color.FromArgb(79, 97, 119);
        private static readonly Color Navy = Color.FromArgb(19, 37, 59);
        private static readonly Color Blue = Color.FromArgb(18, 86, 173);
        private static readonly Color Paper = Color.FromArgb(240, 244, 249);
        private readonly ListBox nav = new ListBox();
        private readonly TextBox input = new TextBox();
        private readonly Label urlCaption = new Label { Text = "URL GitHub công khai", AutoSize = true };
        private readonly Button browse = new Button();
        private readonly Button run = new Button();
        private readonly Button cancel = new Button();
        private readonly Button copy = new Button();
        private readonly Label heading = new Label();
        private readonly Label description = new Label();
        private readonly Label state = new Label();
        private readonly Label timing = new Label();
        private readonly RichTextBox report = new RichTextBox();
        private readonly ComboBox trustedStep = new ComboBox();
        private readonly ComboBox trustedRuntime = new ComboBox();
        private readonly ComboBox memoryItems = new ComboBox();
        private readonly Button editMemory = new Button();
        private readonly Button saveExperience = new Button();
        private MemoryDraft memoryDraft;
        private TaskDraft taskDraft;
        private int draftGeneration;
        private bool openingTaskDraft;
        private readonly ComboBox taskItems = new ComboBox();
        private readonly Button editTask = new Button(), previousTasks = new Button(), nextTasks = new Button();
        private int taskOffset;
        private int? taskNextOffset;
        private readonly Button deleteMemory = new Button();
        private readonly Button executeTrusted = new Button();
        private readonly Button acceptCheckout = new Button();
        private readonly Button openReview = new Button(), returnReview = new Button(), newTask = new Button();
        private readonly ComboBox routinePreset = new ComboBox(), routineInterval = new ComboBox();
        private readonly Button routineEnable = new Button(), routineNow = new Button(), routinePause = new Button(),
            routineCancel = new Button(), routineStop = new Button();
        private readonly RichTextBox routineReport = new RichTextBox();
        private readonly Label routineReminder = new Label();
        private readonly List<string> routineHistory = new List<string>();
        private readonly System.Windows.Forms.Timer routineTimer = new System.Windows.Forms.Timer { Interval = 2000 };
        private readonly RoutineSchedule routineSchedule = new RoutineSchedule(() => (long)(Stopwatch.GetTimestamp() * (1000.0 / Stopwatch.Frequency)));
        private CancellationTokenSource routineCancellation;
        private Task routineWork;
        private Mutex routineLease;
        private static int routineWindow;
        private bool routineClosing, routineDrainFault, foregroundIntent;
        private int modalDepth;
        private string routineLatest = "", routineNotice = "", reminderFingerprint;
        private static readonly int[] RoutineIntervals = { 5, 15, 30, 60 };
        private readonly TrustedIntegrity trustedIntegrity;
        private readonly CheckBox localModel = new CheckBox { Text = "Dùng Ollama khi cần", AutoSize = true,
            Margin = new Padding(8, 5, 0, 0) };
        private readonly System.Windows.Forms.Timer progress = new System.Windows.Forms.Timer();
        private readonly Stopwatch runningTime = new Stopwatch();
        private readonly List<KeyValuePair<string, string>> homeTurns = new List<KeyValuePair<string, string>>();
        private string progressPhase, progressText;
        private double phaseStartedSeconds;
        private IDictionary<string, object> checkout;
        private readonly List<string> trustedCompleted = new List<string>();
        private IDictionary<string, object> trustedContinuation;
        private string proposedReviewUrl, activeReviewUrl, prefilledReviewQuestion;
        private IDictionary<string, object> reviewForHome;
        private bool reviewFromLegacyAsk;
        private CheckoutReviewSelection selectedCheckoutReview;

        private sealed class CheckoutReviewSelection
        {
            internal readonly string Id, Url, Directory, Commit, Snapshot;

            internal CheckoutReviewSelection(IDictionary<string, object> reviewed)
            {
                Id = RecordField(reviewed, "id");
                Url = RecordField(reviewed, "url");
                Directory = RecordField(reviewed, "directory");
                Commit = RecordField(reviewed, "commit");
                Snapshot = RecordField(reviewed, "reviewSnapshot");
            }
        }
        private int reviewGeneration;
        private IDictionary<string, object> sessionContext;
        private readonly string taskKey = NewTaskKey();

        private static string NewTaskKey()
        {
            var bytes = new byte[32];
            using (var random = RandomNumberGenerator.Create()) random.GetBytes(bytes);
            return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        }
        private readonly string root, node;
        private readonly Dictionary<string, string> selections = new Dictionary<string, string>(StringComparer.Ordinal);
        private readonly HashSet<string> modelSelections = new HashSet<string>(StringComparer.Ordinal);
        private string memoryReport = "", memoryStatus = "Sẵn sàng", memoryTiming = "";
        private Color memoryStatusColor = Ink;
        private string trustedReport = "", trustedStatus = "Sẵn sàng", trustedTiming = "";
        private Color trustedStatusColor = Ink;
        private bool renderingInput;
        private CancellationTokenSource active;
        private bool closeAfterTask;
        private OptimizerPage optimizer;
        private CleanerPage cleaner;
        private bool optimizerBusy;
        private long diagnosticSequence, diagnosticGeneration;
        private DiagnosticRun diagnosticRun;

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        public static void Open(string root, string node)
        {
            SetProcessDPIAware();
            Application.EnableVisualStyles();
            using (var window = new AgentWindow(root, node)) window.ShowDialog();
        }

        public AgentWindow(string root, string node)
        {
            this.root = root;
            this.node = node;
            trustedIntegrity = new TrustedIntegrity(root);
            Text = WindowTitle(root);
            StartPosition = FormStartPosition.CenterScreen;
            MinimumSize = new Size(750, 565);
            ClientSize = new Size(1050, 690);
            AutoScaleDimensions = new SizeF(96f, 96f);
            AutoScaleMode = AutoScaleMode.Dpi;
            Font = new Font("Segoe UI", 10f);
            ForeColor = Ink;
            BackColor = Paper;

            var sidebar = new Panel { Dock = DockStyle.Left, Width = 210, BackColor = Navy };
            var brand = new Label { Text = "Personal Agent", ForeColor = Color.White,
                Dock = DockStyle.Top, Height = 82, TextAlign = ContentAlignment.MiddleLeft,
                Padding = new Padding(17, 0, 0, 0), Font = new Font(Font.FontFamily, 15, FontStyle.Bold) };
            nav.Dock = DockStyle.Fill;
            nav.AccessibleName = "Điều hướng";
            nav.IntegralHeight = false;
            nav.BorderStyle = BorderStyle.None;
            nav.BackColor = Navy;
            nav.ForeColor = Color.White;
            nav.DrawMode = DrawMode.OwnerDrawFixed;
            nav.ItemHeight = 43;
            nav.DrawItem += DrawPage;
            foreach (var operation in SidebarOperations) nav.Items.Add(FindPage(operation));
            var version = new Label { Text = Text, Dock = DockStyle.Bottom, Height = 42,
                ForeColor = Color.FromArgb(191, 207, 228), TextAlign = ContentAlignment.MiddleLeft,
                Padding = new Padding(17, 0, 0, 0), Font = new Font(Font.FontFamily, 9f) };
            sidebar.Controls.Add(nav);
            sidebar.Controls.Add(brand);
            sidebar.Controls.Add(version);
            routineReminder.Dock = DockStyle.Bottom;
            routineReminder.Height = 40;
            routineReminder.ForeColor = Color.White;
            routineReminder.TextAlign = ContentAlignment.MiddleCenter;
            routineReminder.Visible = false;
            sidebar.Controls.Add(routineReminder);

            content.Dock = DockStyle.Fill;
            content.ColumnCount = 1;
            content.RowCount = 6;
            content.Padding = new Padding(24, 12, 24, 16);
            foreach (int height in new[] { 53, 70, 54, 64 })
                content.RowStyles.Add(new RowStyle(SizeType.Absolute, height));
            content.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            content.RowStyles.Add(new RowStyle(SizeType.Absolute, 39));

            heading.Dock = DockStyle.Fill;
            heading.Font = new Font(Font.FontFamily, 19, FontStyle.Bold);
            description.Dock = DockStyle.Fill;
            description.ForeColor = Muted;
            var introduction = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1, Margin = Padding.Empty };
            introduction.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            introduction.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            trustedRuntime.DropDownStyle = ComboBoxStyle.DropDownList;
            trustedRuntime.AccessibleName = "Runtime Node của dự án";
            trustedRuntime.Width = 236;
            introduction.Controls.Add(description, 0, 0);
            memoryItems.DropDownStyle = ComboBoxStyle.DropDownList;
            memoryItems.AccessibleName = "Ghi nhớ đã lưu";
            memoryItems.Width = trustedRuntime.Width;
            taskItems.DropDownStyle = ComboBoxStyle.DropDownList;
            taskItems.AccessibleName = "Công việc đã lưu";
            taskItems.Width = 282;
            taskItems.DropDownWidth = 520;
            var detailActions = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = Padding.Empty };
            detailActions.Controls.Add(trustedRuntime);
            detailActions.Controls.Add(memoryItems);
            detailActions.Controls.Add(taskItems);
            introduction.Controls.Add(detailActions, 1, 0);
            selection.Dock = DockStyle.Fill;
            selection.ColumnCount = 2;
            selection.RowCount = 1;
            selection.Margin = Padding.Empty;
            selection.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            selection.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            input.Dock = DockStyle.Top;
            input.MaxLength = 1024;
            input.AccessibleName = "Yêu cầu hoặc đường dẫn";
            SetButton(browse, "Chọn…", false);
            var selectionActions = new FlowLayoutPanel { AutoSize = true, WrapContents = false, Margin = Padding.Empty };
            selectionActions.Controls.Add(browse);
            selectionActions.Controls.Add(localModel);
            var inputFields = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 1, RowCount = 2, Margin = Padding.Empty };
            inputFields.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            inputFields.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
            inputFields.Controls.Add(urlCaption, 0, 0);
            inputFields.Controls.Add(input, 0, 1);
            selection.Controls.Add(inputFields, 0, 0);
            selection.Controls.Add(selectionActions, 1, 0);
            routineSettings.Dock = DockStyle.Fill;
            routineSettings.WrapContents = false;
            routinePreset.DropDownStyle = routineInterval.DropDownStyle = ComboBoxStyle.DropDownList;
            routinePreset.Width = 225;
            routineInterval.Width = 105;
            routinePreset.AccessibleName = "Quy trình chỉ đọc";
            routineInterval.AccessibleName = "Chu kỳ tự động hóa";
            routinePreset.Items.AddRange(RoutineContract.Names);
            foreach (int minutes in RoutineIntervals) routineInterval.Items.Add(minutes + " phút");
            routinePreset.SelectedIndex = routineInterval.SelectedIndex = 0;
            routineSettings.Controls.AddRange(new Control[] { routinePreset,routineInterval });
            actions.Dock = DockStyle.Fill;
            actions.Margin = Padding.Empty;
            SetButton(run, "Bắt đầu", true);
            SetButton(cancel, "Hủy", false);
            SetButton(executeTrusted, "Duyệt bước…", true);
            SetButton(acceptCheckout, "Chấp nhận cây đã đọc", false);
            SetButton(openReview, "Mở Dự án tin cậy", false);
            SetButton(newTask, "Bắt đầu nhiệm vụ mới", false);
            newTask.Visible = false;
            SetButton(returnReview, "Mở đánh giá repository", false);
            SetButton(editMemory, "Xem / sửa…", false);
            SetButton(deleteMemory, "Xóa…", false);
            SetButton(editTask, "Xem / sửa công việc…", false);
            SetButton(previousTasks, "Trang trước", false);
            SetButton(nextTasks, "Trang sau", false);
            trustedStep.DropDownStyle = ComboBoxStyle.DropDownList;
            trustedStep.AccessibleName = "Mục tiêu dự án tin cậy";
            trustedStep.Width = 78;
            trustedStep.Margin = new Padding(0, 3, 8, 0);
            state.AutoSize = true;
            state.AccessibleName = "Trạng thái";
            state.Margin = new Padding(12, 8, 0, 0);
            SetButton(saveExperience, "Lưu kinh nghiệm…", false);
            actions.Controls.AddRange(new Control[] { run, trustedStep, executeTrusted, acceptCheckout, editMemory, deleteMemory,
                editTask, previousTasks, nextTasks, saveExperience, cancel, state });
            routineActions.Dock = DockStyle.Fill;
            SetButton(routineEnable, "Bật lịch…", true);
            SetButton(routineNow, "Chạy ngay", false);
            SetButton(routinePause, "Tạm dừng", false);
            SetButton(routineCancel, "Hủy lượt", false);
            SetButton(routineStop, "Dừng lịch", false);
            routineActions.Controls.AddRange(new Control[] { routineEnable,routineNow,routinePause,routineCancel,routineStop });
            saveExperience.Click += async delegate { await RunForeground(async () => {
                if (active != null || Current.Operation != "ask") return;
                if (taskDraft != null)
                {
                    var selectedDraft = taskDraft;
                    ClearDraft();
                    openingTaskDraft = true;
                    try { if (!NavigateTo("task-list", fromDraft: true)) return; }
                    finally { openingTaskDraft = false; }
                    await EditTask(selectedDraft.Record, selectedDraft.Id, selectedDraft.Revision);
                    return;
                }
                if (memoryDraft == null) return;
                var draft = memoryDraft;
                ClearDraft();
                MemoryChoice candidate;
                if (!ChooseMemoryDraft(draft, out candidate))
                {
                    state.Text = "Đã hủy bản nháp";
                    return;
                }
                if (!NavigateTo("memory-list", fromDraft: true)) return;
                await SaveMemory(candidate != null, draft.Record, candidate);
            }); };

            report.Dock = DockStyle.Fill;
            report.ReadOnly = true;
            report.DetectUrls = false;
            report.BackColor = Color.White;
            report.ForeColor = Ink;
            report.BorderStyle = BorderStyle.None;
            report.WordWrap = true;
            report.ScrollBars = RichTextBoxScrollBars.Vertical;
            report.AccessibleName = "Kết quả";
            report.Font = new Font(Font.FontFamily, 10.5f);
            routineReport.Dock = DockStyle.Fill;
            routineReport.ReadOnly = true;
            routineReport.DetectUrls = false;
            routineReport.BackColor = Color.White;
            routineReport.ForeColor = Ink;
            routineReport.BorderStyle = BorderStyle.None;
            routineReport.AccessibleName = "Trạng thái và lịch sử tự động hóa";
            routineReport.Font = report.Font;
            routineReport.Visible = false;
            timing.Dock = DockStyle.Fill;
            timing.AccessibleName = "Số đo tác vụ";
            timing.ForeColor = Muted;
            timing.TextAlign = ContentAlignment.MiddleLeft;
            timing.AutoEllipsis = true;
            var footer = new TableLayoutPanel { Dock = DockStyle.Fill, ColumnCount = 2, RowCount = 1, Margin = Padding.Empty };
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            footer.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
            SetButton(copy, "Sao chép", false);
            copy.Margin = openReview.Margin = returnReview.Margin = newTask.Margin = new Padding(8, 4, 0, 0);
            copy.AccessibleDescription = "Sao chép phần đã chọn hoặc câu trả lời gần nhất";
            var reportActions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, WrapContents = false, Margin = Padding.Empty };
            reportActions.Controls.AddRange(new Control[] { openReview, returnReview, newTask, copy });
            footer.Controls.Add(timing, 0, 0);
            footer.Controls.Add(reportActions, 1, 0);
            content.Controls.Add(heading, 0, 0);
            content.Controls.Add(introduction, 0, 1);
            content.Controls.Add(PagePane(selection,routineSettings), 0, 2);
            content.Controls.Add(PagePane(actions,routineActions), 0, 3);
            content.Controls.Add(PagePane(report,routineReport), 0, 4);
            content.Controls.Add(footer, 0, 5);
            InitializeNavigation();
            Controls.Add(sidebar);

            input.TextChanged += delegate {
                if (renderingInput || Current == null) return;
                selections[Current.Operation] = input.Text;
                if (Current.Operation == "ask")
                {
                    proposedReviewUrl = prefilledReviewQuestion = null;
                    reviewGeneration++;
                }
                if (Current.Field == "url")
                {
                    reviewFromLegacyAsk = false;
                    ResetTrustedSelection();
                    report.Clear();
                    copy.Enabled = false;
                    description.Text = Current.Description;
                    state.Text = trustedStatus;
                    state.ForeColor = trustedStatusColor;
                    timing.Text = trustedTiming;
                    ShowTrustedControls();
                }
                if (Current.Operation == "repository-review") selectedCheckoutReview = null;
                ShowReviewControls();
            };
            openReview.Click += delegate { OpenReviewHandoff(); };
            returnReview.Click += delegate { ReturnReviewHandoff(); };
            newTask.Click += delegate {
                if (Current.Operation != "ask" || active != null || foregroundIntent || modalDepth != 0) return;
                sessionContext = null;
                newTask.Visible = false;
                state.Text = "Nhiệm vụ mới";
                input.Focus();
            };
            browse.Click += async delegate { await RunForeground(async () => {
                if (Current.Field == "url") await OpenCheckout();
                else if (Current.Operation == "memory-list") await SaveMemory(false);
                else if (Current.Operation == "task-list") await EditTask();
                else SelectPath();
            }); };
            run.Click += async delegate { await RunForeground(async () => { if (Current.Operation == "task-list") await LoadTasks(); else await StartTask(); }); };
            executeTrusted.Click += async delegate { await RunForeground(async () => { await StartTask(true); }); };
            acceptCheckout.Click += async delegate { await RunForeground(async () => {
                object snapshot;
                if (checkout != null && checkout.TryGetValue("reviewSnapshot", out snapshot) && snapshot is string)
                    await StartTask(overrideOperation: "trusted-accept", arguments: new Dictionary<string, object> {
                        { "id", checkout["id"] }, { "snapshot", snapshot }
                    });
            }); };
            trustedStep.SelectedIndexChanged += delegate { ResetTrustedWorkflow(); ShowTrustedControls(); };
            trustedRuntime.SelectedIndexChanged += delegate { ResetTrustedWorkflow(); ShowTrustedControls(); };
            editMemory.Click += async delegate { await RunForeground(() => SaveMemory(true)); };
            deleteMemory.Click += async delegate { await RunForeground(DeleteMemory); };
            editTask.Click += async delegate { await RunForeground(async () => {
                var selected = taskItems.SelectedItem as TaskChoice;
                if (selected != null) await EditTask(id: selected.Id, revision: selected.Revision);
            }); };
            previousTasks.Click += async delegate { await RunForeground(async () => { await LoadTasks(Math.Max(0, taskOffset - TaskContract.PageSize)); }); };
            nextTasks.Click += async delegate { await RunForeground(async () => { if (taskNextOffset.HasValue) await LoadTasks(taskNextOffset.Value); }); };
            localModel.CheckedChanged += delegate {
                if (renderingInput || Current == null) return;
                if (localModel.Checked) modelSelections.Add(Current.Operation);
                else modelSelections.Remove(Current.Operation);
            };
            memoryItems.SelectedIndexChanged += delegate { ShowMemoryControls(); };
            taskItems.SelectedIndexChanged += delegate { ShowTaskControls(); };
            copy.Click += delegate { CopyReport(); };
            report.KeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.Control && e.KeyCode == Keys.A) { report.SelectAll(); e.SuppressKeyPress = true; }
            };
            progress.Interval = 1000;
            progress.Tick += delegate { RefreshProgressTime(); };
            routineTimer.Tick += delegate { TryRunRoutine(true); };
            routinePreset.SelectedIndexChanged += delegate { RefreshRoutineUi(); };
            routineEnable.Click += delegate { EnableRoutine(); };
            routineNow.Click += delegate { TryRunRoutine(false); };
            routinePause.Click += delegate {
                if (routineSchedule.Paused) { routineSchedule.Resume(); routineTimer.Start(); }
                else { routineSchedule.Pause(); routineTimer.Stop(); }
                RefreshRoutineUi();
            };
            routineCancel.Click += delegate { if (routineCancellation != null) routineCancellation.Cancel(); };
            routineStop.Click += delegate { StopRoutine(false); };
            cancel.Click += delegate { if (active != null) { ClearDraft(); active.Cancel(); state.Text = "Đang hủy…"; } };
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                if (cleaner != null) cleaner.InvalidatePreview();
                if (optimizer != null) optimizer.InvalidateApproval();
                CancelOptimizer();
                StopRoutine(true);
                ClearDraft();
                if (active == null && !routineSchedule.Running)
                {
                    var preparation = storagePreparation;
                    if (preparation != null && !preparation.IsCompleted)
                    {
                        e.Cancel = true;
                        if (!storageClosePending)
                        {
                            storageClosePending = true;
                            storageLifetime.Cancel();
                            preparation.ContinueWith(ignored => {
                                try { BeginInvoke((Action)Close); }
                                catch (InvalidOperationException) { }
                            }, TaskScheduler.Default);
                        }
                    }
                    return;
                }
                e.Cancel = true;
                closeAfterTask = true;
                if (cancel.Enabled) active.Cancel();
                state.Text = "Đang đóng…";
            };
            NavigateTo("overview");
            FormClosed += delegate { CloseStorage(); progress.Dispose(); routineTimer.Dispose(); };
            Shown += delegate {
                StartStoragePreparation();
                var area = Screen.FromControl(this).WorkingArea;
                MinimumSize = new Size(Math.Min(MinimumSize.Width, area.Width), Math.Min(MinimumSize.Height, area.Height));
                Size = new Size(Math.Min(Width, area.Width), Math.Min(Height, area.Height));
                Location = new Point(Math.Max(area.Left, Math.Min(Left, area.Right - Width)),
                    Math.Max(area.Top, Math.Min(Top, area.Bottom - Height)));
                using (var graphics = nav.CreateGraphics())
                    foreach (Page page in nav.Items)
                        sidebar.Width = Math.Max(sidebar.Width,
                            TextRenderer.MeasureText(graphics, page.Title, Font).Width + 34);
            };
        }

        private static Panel PagePane(Control regular, Control automation)
        {
            var pane = new Panel { Dock = DockStyle.Fill, Margin = Padding.Empty };
            pane.Controls.Add(regular);
            pane.Controls.Add(automation);
            return pane;
        }

        internal T DuringModal<T>(Func<T> show)
        {
            modalDepth++;
            RefreshNavigationAvailability();
            try { return show(); }
            finally { modalDepth--; RefreshNavigationAvailability(); }
        }

        private Task RunForeground(Func<Task> action)
        {
            // PowerShell can host the form without a WinForms synchronization context.
            // Continue on the form thread for control updates and session mutex ownership.
            var previous = SynchronizationContext.Current;
            if (previous is WindowsFormsSynchronizationContext) return RunForegroundOnUiThread(action);
            SynchronizationContext.SetSynchronizationContext(new WindowsFormsSynchronizationContext());
            try { return RunForegroundOnUiThread(action); }
            finally { SynchronizationContext.SetSynchronizationContext(previous); }
        }

        private async Task RunForegroundOnUiThread(Func<Task> action)
        {
            if (foregroundIntent || active != null || modalDepth != 0 || routineClosing) return;
            foregroundIntent = true;
            RefreshNavigationAvailability();
            var page = Current;
            string inputBeforeWait = input.Text;
            try
            {
                if (routineSchedule.Running)
                {
                    run.Enabled = false;
                    routineCancellation.Cancel();
                    await routineWork;
                    if (CanDispatch && !routineClosing) run.Enabled = true;
                }
                if (!CanDispatch || routineClosing || Current != page || input.Text != inputBeforeWait) return;
                if (routineDrainFault)
                {
                    const string message = "Chưa xác minh thu hồi Core. Hãy đóng Agent.";
                    if (page == Overview) SetOverviewResources(null, message);
                    else if (page == Capacity) capacityState.Text = message;
                    else state.Text = message;
                    return;
                }
                await action();
            }
            finally { foregroundIntent = false; RefreshNavigationAvailability(); }
        }

        private Task RunOptimizer(Func<CancellationToken, Task> action)
        {
            return RunForeground(async () => {
                Action<string> blocked;
                switch (Current.Operation)
                {
                    case "cleaner": blocked = cleaner.SetBlocked; break;
                    case "optimizer": blocked = optimizer.SetBlocked; break;
                    case "overview": blocked = message => SetOverviewResources(null, message); break;
                    case "capacity": blocked = message => capacityState.Text = message; break;
                    default: return;
                }
                if (!ClaimRoutineWindow())
                {
                    blocked("Cửa sổ Agent khác đang sử dụng phép đo hoặc công cụ bảo trì.");
                    return;
                }
                optimizerBusy = true;
                using (var cancellation = new CancellationTokenSource())
                {
                    active = cancellation;
                    if (Current == Overview) cancelResources.Enabled = true;
                    if (Current == Capacity) capacityCancel.Enabled = true;
                    try { await action(cancellation.Token); }
                    catch (OperationCanceledException) { blocked("Đã hủy tác vụ."); }
                    catch (Exception)
                    { blocked("Windows chưa trả đủ dữ liệu để hoàn tất tác vụ."); }
                    finally
                    {
                        active = null;
                        optimizerBusy = false;
                        cancelResources.Enabled = false;
                        capacityCancel.Enabled = false;
                        ReleaseRoutineWindow();
                    }
                }
                if (closeAfterTask && CanDispatch) Close();
            });
        }

        private void CancelOptimizer()
        {
            if (optimizerBusy && active != null)
            {
                if (diagnosticRun != null && diagnosticRun.State == "running")
                {
                    diagnosticRun.State = "cancelling";
                    diagnosticGeneration++;
                    RefreshDiagnosticProgress(diagnosticRun);
                }
                active.Cancel();
            }
        }

        private CoreReply ReadOptimizer(string scope, CancellationToken token)
        {
            if (!trustedIntegrity.Verify()) return new CoreReply { Status = "blocked", Code = "agent-integrity-mismatch" };
            var reply = CoreProcess.Run(node, root, "optimizer-read", "scope", scope, token, maximumWaitMs: 13000);
            if (reply.Code == "routine-cleanup-unverified")
            {
                Invoke((Action)(() => { routineDrainFault = true; StopRoutine(false); CancelOptimizer(); }));
            }
            return reply;
        }

        private bool RoutineBusy { get { return active != null || foregroundIntent || modalDepth > 0; } }
        private int RoutinePresetIndex { get { return Math.Max(0,routinePreset.SelectedIndex); } }
        private string RoutineScope
        {
            get { return RoutinePresetIndex == 0
                ? "Đo mức sử dụng CPU và RAM vật lý. Một mẫu cho biết tình trạng tại thời điểm đo."
                : "Đọc Công việc cục bộ. Đếm việc quá hạn, đến hạn hôm nay và đến hạn trong bảy ngày tới."; }
        }

        private bool ClaimRoutineWindow()
        {
            if (routineLease != null) return true;
            if (Interlocked.CompareExchange(ref routineWindow,1,0) != 0) return false;
            Mutex gate = null;
            try
            {
                gate = new Mutex(false,@"Local\PersonalAgent.ControlledAutomation");
                bool claimed;
                try { claimed = gate.WaitOne(0); }
                catch (AbandonedMutexException) { claimed = true; }
                if (!claimed) return false;
                routineLease = gate;
                return true;
            }
            catch (UnauthorizedAccessException) { return false; }
            catch (WaitHandleCannotBeOpenedException) { return false; }
            finally
            {
                if (routineLease == null)
                {
                    if (gate != null) gate.Dispose();
                    Volatile.Write(ref routineWindow,0);
                }
            }
        }

        private void ReleaseRoutineWindow()
        {
            if (routineLease == null || optimizerBusy || routineSchedule.Enabled || routineSchedule.Running || routineDrainFault && !routineClosing) return;
            routineLease.ReleaseMutex();
            routineLease.Dispose();
            routineLease = null;
            Volatile.Write(ref routineWindow,0);
        }

        private void EnableRoutine()
        {
            if (routineClosing || routineDrainFault || RoutineBusy || routineSchedule.Enabled || routineSchedule.Running) return;
            int minutes = RoutineIntervals[routineInterval.SelectedIndex];
            var choice = DuringModal(() => MessageBox.Show(this, RoutineScope + "\n\nChạy mỗi " + minutes
                + " phút khi cửa sổ Agent này đang mở?", "Bật lịch tự động hóa", MessageBoxButtons.YesNo,
                MessageBoxIcon.Question, MessageBoxDefaultButton.Button2));
            if (choice != DialogResult.Yes || routineClosing) return;
            if (!ClaimRoutineWindow()) { RoutineNote("Cửa sổ khác đang dùng tự động hóa.",false); return; }
            if (routineSchedule.Enable(minutes)) { routineNotice = ""; routineTimer.Start(); }
            else ReleaseRoutineWindow();
            RefreshRoutineUi();
        }

        private void TryRunRoutine(bool scheduled)
        {
            if (routineClosing || routineDrainFault || !CanDispatch) return;
            if (!scheduled && !RoutineBusy && !routineSchedule.Running && !ClaimRoutineWindow())
            { RoutineNote("Cửa sổ khác đang dùng tự động hóa.",false); return; }
            bool skipped;
            long? ticket = routineSchedule.Begin(scheduled,RoutineBusy,out skipped);
            if (!ticket.HasValue)
            {
                if (skipped) RoutineNote(LocalTime(DateTimeOffset.Now) + " · Bị bỏ qua vì Agent bận",false);
                else RefreshRoutineUi();
                ReleaseRoutineWindow();
                return;
            }
            routineCancellation = new CancellationTokenSource();
            routineWork = FinishRoutine(ticket.Value,RoutinePresetIndex,routineCancellation);
            RefreshRoutineUi();
        }

        private async Task FinishRoutine(long ticket, int preset, CancellationTokenSource cancellation)
        {
            var started = DateTimeOffset.Now;
            var reply = await Task.Run(() => CoreProcess.Run(node,root,"routine-run","preset",RoutineContract.Presets[preset],cancellation.Token));
            bool cancelled = cancellation.IsCancellationRequested;
            routineCancellation = null;
            cancellation.Dispose();
            bool current = routineSchedule.Finish(ticket);
            if (reply.Code == "routine-cleanup-unverified")
            {
                routineDrainFault = true;
                StopRoutine(false);
                if (!routineClosing) RoutineNote("Chưa xác minh thu hồi Core. Hãy đóng Agent.",false);
            }
            ReleaseRoutineWindow();
            if (routineClosing) { if (closeAfterTask && active == null && CanDispatch) Close(); return; }
            if (current && !routineDrainFault && CanDispatch) ShowRoutineResult(reply,preset,started,cancelled);
            else RefreshRoutineUi();
        }

        private void StopRoutine(bool closing)
        {
            routineClosing |= closing;
            routineTimer.Stop();
            routineSchedule.Stop();
            if (routineCancellation != null)
            {
                routineCancellation.Cancel();
                if (!routineClosing) RoutineNote("Đã hủy · " + LocalTime(DateTimeOffset.Now),true);
            }
            ReleaseRoutineWindow();
            if (!routineClosing) RefreshRoutineUi();
        }

        private static string LocalTime(DateTimeOffset time) { return time.ToLocalTime().ToString("dd/MM/yyyy HH:mm:ss"); }

        private void RoutineNote(string text, bool log)
        {
            if (log)
            {
                routineLatest = text;
                routineNotice = "";
                if (routineHistory.Count == 20) routineHistory.RemoveAt(0);
                routineHistory.Add(text);
            }
            else routineNotice = text;
            RefreshRoutineUi();
        }

        private void ShowRoutineResult(CoreReply reply, int preset, DateTimeOffset started, bool cancelled)
        {
            var data = reply.Result as IDictionary<string, object>;
            DateTimeOffset at;
            if (!DateTimeOffset.TryParse(RecordField(data,"at"),out at)) at = started;
            string outcome = cancelled || reply.Status == "cancelled" ? "Đã hủy" : reply.Status == "completed" ? "Đã hoàn thành"
                : reply.Status == "partial" ? "Một phần" : "Không có đủ dữ liệu";
            var title = LocalTime(at) + " · " + RoutineContract.Names[preset] + " · " + outcome;
            RoutineNote(title,true);
            if (outcome == "Đã hủy" || data == null) return;
            if (preset == 0 && (reply.Status == "completed" || reply.Status == "partial"))
            {
                var cpu = data["cpu"] as IDictionary<string, object>;
                var ram = data["memory"] as IDictionary<string, object>;
                routineLatest += cpu == null ? "\nCPU · Thiếu mẫu" : String.Format("\nCPU · {0:N1}% trong {1:N0} ms",cpu["utilizationPercent"],cpu["sampleMs"]);
                routineLatest += ram == null ? "\nRAM vật lý · Thiếu mẫu" : String.Format("\nRAM vật lý · {0:N0} MiB đang dùng, {1:N0} MiB khả dụng trên {2:N0} MiB",
                    Convert.ToDouble(ram["usedBytes"]) / 1048576, Convert.ToDouble(ram["availableBytes"]) / 1048576, Convert.ToDouble(ram["totalBytes"]) / 1048576);
                routineLatest += "\nMẫu mới tại thời điểm ghi trên. Một mẫu chưa đủ để xác định nguyên nhân máy chậm.";
            }
            if (preset == 1 && reply.Status == "completed")
            {
                var counts = (IDictionary<string, object>)data["counts"];
                var rows = (IList)data["items"];
                int total = 0;
                for (int i = 0; i < RoutineContract.Buckets.Length; i++)
                {
                    int count = (int)counts[RoutineContract.Buckets[i]];
                    total += count;
                    routineLatest += "\n" + RoutineContract.BucketNames[i] + " · " + count;
                }
                foreach (IDictionary<string, object> row in rows)
                    routineLatest += "\n" + Safe(RecordField(row,"title")) + " · " + row["dueDate"];
                if (total > rows.Count) routineLatest += "\nMở tab Công việc để xem thêm.";
                if (reminderFingerprint != (string)data["fingerprint"])
                {
                    reminderFingerprint = (string)data["fingerprint"];
                    routineReminder.Text = "Nhắc công việc · " + total + "\n" + LocalTime(at);
                    routineReminder.Visible = total > 0;
                }
            }
            RefreshRoutineUi();
        }

        private void RefreshRoutineUi()
        {
            if (routineClosing || Current == null || Current.Operation != "automation") return;
            bool running = routineSchedule.Running, enabled = routineSchedule.Enabled, paused = routineSchedule.Paused;
            routinePreset.Enabled = routineInterval.Enabled = !running && !enabled && !routineDrainFault;
            routineEnable.Enabled = !running && !enabled && !routineDrainFault;
            routineNow.Enabled = !running && !routineDrainFault;
            routinePause.Enabled = enabled;
            routinePause.Text = paused ? "Tiếp tục" : "Tạm dừng";
            routineStop.Enabled = enabled || running;
            routineCancel.Enabled = running;
            string status = running ? "Đang chạy" : paused ? "Tạm dừng" : enabled ? "Đang chờ" : "Chưa bật";
            string next = enabled && !paused && !running ? "\nDự kiến chạy tiếp · " + LocalTime(DateTimeOffset.Now.AddMilliseconds(routineSchedule.Remaining)) : "";
            string history = routineHistory.Count == 0 ? "" : "\n\nLịch sử trong phiên\n" + String.Join("\n",routineHistory.ToArray());
            string text = RoutineScope + "\n\n" + status + next + (routineNotice.Length == 0 ? "" : "\n" + routineNotice)
                + (routineLatest.Length == 0 ? "" : "\n\n" + routineLatest) + history;
            if (routineReport.Text != text) routineReport.Text = text;
        }

        private static void SetButton(Button button, string text, bool primary)
        {
            button.Text = text;
            button.AutoSize = true;
            button.MinimumSize = new Size(primary ? 105 : 68, 31);
            button.FlatStyle = FlatStyle.Flat;
            button.FlatAppearance.BorderSize = 0;
            button.BackColor = primary ? Blue : Color.FromArgb(221, 231, 243);
            button.ForeColor = primary ? Color.White : Ink;
            button.Margin = new Padding(0, 0, 8, 0);
        }

        private void DrawPage(object sender, DrawItemEventArgs e)
        {
            if (e.Index < 0 || e.Index >= nav.Items.Count) return;
            bool selected = (e.State & DrawItemState.Selected) != 0;
            using (var brush = new SolidBrush(selected ? Color.FromArgb(34, 64, 103) : Navy)) e.Graphics.FillRectangle(brush, e.Bounds);
            if (selected)
                using (var accent = new SolidBrush(Color.FromArgb(123, 189, 255)))
                    e.Graphics.FillRectangle(accent, e.Bounds.Left, e.Bounds.Top, 4, e.Bounds.Height);
            var textBounds = Rectangle.Inflate(e.Bounds, -17, 0);
            TextRenderer.DrawText(e.Graphics, ((Page)nav.Items[e.Index]).Title, Font, textBounds,
                selected ? Color.White : Color.FromArgb(218, 228, 243), TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
            e.DrawFocusRectangle();
        }

        private void ShowPage(Control selection)
        {
            var page = Current;
            input.Multiline = page.Operation == "ask";
            input.MaxLength = input.Multiline ? 4096 : 1024;
            bool capacity = page.Operation == "large-files" || page.Operation == "folder-usage";
            urlCaption.Visible = page.Field == "url" || capacity;
            urlCaption.Text = capacity ? "Ổ hoặc thư mục cục bộ" : "URL GitHub công khai";
            input.AccessibleName = urlCaption.Visible ? urlCaption.Text : "Yêu cầu hoặc đường dẫn";
            if (input.Multiline) input.Height = 34;
            ShowDraft();
            heading.Text = page.Title;
            description.Text = capacity ? page.Description + "\nGiới hạn quét · 10.000 mục, sâu 6 cấp, "
                + (page.Operation == "large-files" ? "2,5" : "4,5") + " giây." : page.Description;
            selection.Visible = page.Field != null;
            browse.Visible = page.Field == "path" || page.Field == "url" || page.Operation == "memory-list" || page.Operation == "task-list";
            browse.Text = page.Field == "url" ? "Mở bản đã tải…" : page.Operation == "memory-list" ? "Ghi nhớ…"
                : page.Operation == "task-list" ? "Tạo công việc…" : capacity ? "Chọn phạm vi…" : "Chọn…";
            localModel.Visible = page.Operation == "ask" || page.Operation == "knowledge";
            localModel.Text = page.Operation == "knowledge" ? "Chọn đoạn trích bằng Ollama" : "Dùng Ollama khi cần";
            localModel.Checked = modelSelections.Contains(page.Operation);
            string selected;
            RenderInput(selections.TryGetValue(page.Operation, out selected) ? selected : "");
            run.Text = page.Field == "url" ? "Tải và đọc" : page.Operation == "memory-list" || page.Operation == "task-list" ? "Tìm / xem"
                : capacity ? "Quét phạm vi đã chọn" : "Bắt đầu";
            ShowMemoryControls();
            ShowTaskControls();
            ShowTrustedControls();
            ShowReviewControls();
            state.Text = "Sẵn sàng";
            state.ForeColor = Ink;
            timing.Text = "";
            if (page.Operation == "ask") ShowConversation();
            else if (page.Operation == "memory-list")
            {
                report.Text = memoryReport;
                copy.Enabled = report.TextLength > 0;
                state.Text = memoryStatus;
                state.ForeColor = memoryStatusColor;
                timing.Text = memoryTiming;
            }
            else if (page.Field == "url")
            {
                report.Text = trustedReport;
                copy.Enabled = report.TextLength > 0;
                state.Text = trustedStatus;
                state.ForeColor = trustedStatusColor;
                timing.Text = trustedTiming;
            }
            else { report.Clear(); copy.Enabled = false; }
            cancel.Enabled = false;
        }

        private void SelectPath()
        {
            if (Current.Operation == "file-backup")
            {
                using (var dialog = new OpenFileDialog { Title = "Chọn tệp cần xem trước", CheckFileExists = true,
                    DereferenceLinks = false, RestoreDirectory = true,
                    Filter = "Tệp hỗ trợ|*.txt;*.md;*.csv;*.pdf;*.png;*.jpg;*.jpeg" })
                    if (DuringModal(() => dialog.ShowDialog(this)) == DialogResult.OK) input.Text = dialog.FileName;
            }
            else
            {
                bool capacity = Current.Operation == "large-files" || Current.Operation == "folder-usage";
                using (var dialog = new FolderBrowserDialog {
                    Description = capacity ? "Chọn ổ cố định hoặc thư mục cục bộ cần quét. Có thể chọn thư mục nhỏ để xem kết quả đầy đủ hơn."
                        : "Chọn thư mục cục bộ", ShowNewFolderButton = false })
                    if (DuringModal(() => dialog.ShowDialog(this)) == DialogResult.OK) input.Text = dialog.SelectedPath;
            }
        }

        private void ShowTrustedControls()
        {
            bool visible = checkout != null && Current.Field == "url";
            bool accepted = visible && checkout.ContainsKey("checkoutAccepted") && Equals(checkout["checkoutAccepted"], true);
            trustedStep.Visible = executeTrusted.Visible = accepted;
            trustedRuntime.Visible = accepted && trustedRuntime.Items.Count > 0;
            acceptCheckout.Visible = visible && !accepted;
            acceptCheckout.Enabled = acceptCheckout.Visible && active == null;
            string next = TrustedNext(TrustedPlan());
            executeTrusted.Text = next == null ? "Duyệt bước…" : "Duyệt " + next + "…";
            executeTrusted.Enabled = accepted && active == null && next != null && trustedRuntime.SelectedItem != null;
        }

        private void ResetTrustedWorkflow()
        {
            trustedCompleted.Clear();
            trustedContinuation = null;
        }

        private void ResetTrustedSelection()
        {
            checkout = null;
            activeReviewUrl = null;
            reviewForHome = null;
            reviewGeneration++;
            ResetTrustedWorkflow();
            trustedStep.Items.Clear();
            trustedRuntime.Items.Clear();
            trustedReport = trustedTiming = "";
            trustedStatus = "Sẵn sàng";
            trustedStatusColor = Ink;
        }

        private void RenderInput(string text)
        {
            selections[Current.Operation] = text;
            renderingInput = true;
            try { input.Text = text; }
            finally { renderingInput = false; }
        }

        private static string CanonicalGithubUrl(string value)
        {
            if (value == null || Regex.IsMatch(value, @"[^\x00-\x7f]")) return null;
            var parts = Regex.Match(value, @"\Ahttps://github\.com/([a-z0-9][a-z0-9-]{0,38})/([a-z0-9_][a-z0-9_.-]{0,103})/?\z",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            if (!parts.Success) return null;
            string name = parts.Groups[2].Value;
            if (name.EndsWith(".git", StringComparison.OrdinalIgnoreCase)) name = name.Substring(0, name.Length - 4);
            if (name.Length == 0 || name.Length > 100 || name.EndsWith(".", StringComparison.Ordinal)) return null;
            return "https://github.com/" + parts.Groups[1].Value + "/" + name + ".git";
        }

        private static string ReviewPhrase(string value)
        {
            string text = Regex.Replace(value.Normalize(NormalizationForm.FormD).ToLowerInvariant(), @"\p{M}+", "")
                .Replace('đ', 'd').Trim();
            return Regex.Replace(Regex.Replace(text, " +", " "), @"[.!?]\z", "").TrimEnd();
        }

        private const string ReviewCourtesy = @"\A(?:(?:hay|ban hay|vui long|please|(?:toi|minh) (?:muon|can)|i (?:want|need) to|giup (?:toi|minh)|help me) )+";
        private const string ReviewPoliteness = @"(?:\A| )(?:giup (?:toi|minh)|nhe|nhi|a|please)\z";

        private static bool LinkedProjectRequest(string head, string tail, bool review)
        {
            const string install = @"(?:cai(?: dat)?|install)";
            const string target = @"(?:(?:(?:ung dung|phan mem|app|du an|repo(?:sitory)?)(?: tu)?|tu|from)(?: github)?|github)";
            const string host = @"(?:windows(?: (?:10|11))?|(?:may(?: tinh)?|pc)(?: (?:cua )?(?:toi|minh|nay))?|my (?:pc|computer))";
            string prefix = Regex.Replace(head, ReviewCourtesy, "");
            var clauses = Regex.Split(tail, @"[.!?](?: +|\z)");
            string suffix = Regex.Replace(clauses[0], ReviewPoliteness, "");
            bool installing = Regex.IsMatch(prefix, @"\A(?:(?:huong dan(?: (?:toi|minh))?|chi cach|show me how to) )?(?:(?:tai(?: xuong)? (?:va|roi)|download and) )?" + install
                + @"(?: (?:the )?" + target + @")?\z") || review && Regex.IsMatch(head, @"\bcai(?: dat)?\b");
            if (clauses.Length > 1 && (!installing || clauses.Length != 2 || !Regex.IsMatch(
                Regex.Replace(Regex.Replace(clauses[1], ReviewCourtesy, ""), ReviewPoliteness, ""),
                @"\A(?:kiem tra(?: xem)?|check) (?:kha nang )?(?:tuong thich|compatibility)(?: va (?:giup (?:toi|minh)|huong dan) cai(?: dat)?)?\z"))) return false;
            bool compatible = Regex.IsMatch(Regex.Replace(prefix, @" (?:ung dung|phan mem|du an|repo(?:sitory)?|app)(?: github)?\z", ""),
                @"\A(?:check compatibility(?: (?:cua|of))?|(?:kiem tra(?: xem)?|phan tich|danh gia) (?:kha nang (?:tuong thich|chay)(?: cua)?|tuong thich(?: cua)?))\z");
            return (installing || compatible) && (suffix.Length == 0 || Regex.IsMatch(suffix, @"\A(?:tren|voi|cho|on|with) " + host + @"\z"))
                || review && Regex.IsMatch(suffix, @"\A(?:(?:va|and) )?(?:huong dan|chi cach|giup (?:toi|minh)|help me|goi y) " + install + @"\z")
                || Regex.IsMatch(suffix, @"\A(?:co )?(?:chay duoc (?:tren " + host + @" )?khong|tuong thich (?:voi|tren) " + host + @"(?: khong)?|run on " + host + @")\z")
                    && Regex.IsMatch(prefix, @"\A(?:(?:ung dung|phan mem|du an|repo(?:sitory)?|app)(?: github)?|(?:kiem tra(?: xem)?|xem) (?:ung dung|du an|repo(?:sitory)?)(?: github)?|can)\z");
        }

        // Reparse the submitted sentence independently of Core's result.
        private static string RequestedReviewUrl(string question)
        {
            if (Encoding.UTF8.GetByteCount(question) > 512 || Regex.IsMatch(question, @"[\p{Cc}\p{Cf}]")) return null;
            var link = Regex.Match(question.Trim(),
                @"\A(?:(.*?) +)?(?:""(https://github\.com/[^""\s]+)""([.!?]?)|(https://github\.com/[^""\s]+))(?: +(.+))?\z",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant);
            if (!link.Success) return null;
            bool hasHead = link.Groups[1].Success;
            bool hasTail = link.Groups[5].Success;
            string prefix = ReviewPhrase(link.Groups[1].Value);
            const string guidance = @" va (?:huong dan|chi cach|goi y) cai(?: dat)?\z";
            const string subject = @"\A(?:(?:hay|vui long) )?(?:phan tich|danh gia|review|doc) "
                + @"(?:(?:kha nang (?:chay|cai dat|build|test)(?: cua)?|run readiness of) )?"
                + @"(?:du an|repo(?:sitory)?)(?: github)?(?: nay)?\z";
            bool review = Regex.IsMatch(Regex.Replace(prefix, guidance, ""), subject);
            string suffix = ReviewPhrase(link.Groups[5].Value);
            bool sentenceBreak = hasTail && (link.Groups[3].Value == "." || link.Groups[4].Value.EndsWith(".", StringComparison.Ordinal));
            bool explicitGoal = LinkedProjectRequest(prefix, sentenceBreak ? ". " + suffix : suffix,
                review || Regex.IsMatch(Regex.Replace(Regex.Replace(prefix, ReviewCourtesy, ""), guidance, ""), subject));
            if (hasTail)
            {
                if (!explicitGoal && (link.Groups[3].Length != 0 || !(Regex.IsMatch(prefix, subject) && Regex.Replace(" " + suffix, guidance, "") == ""
                    || Regex.IsMatch(prefix, @"\A(?:(?:toi|minh) muon )?tai (?:du an|repo(?:sitory)?)(?: github)?\z")
                        && suffix == "ve de kiem tra"))) return null;
            }
            else if (hasHead && !review && !explicitGoal) return null;
            string urlToken = link.Groups[2].Success ? link.Groups[2].Value : link.Groups[4].Value;
            if (Regex.IsMatch(urlToken, @"\b(?:gh[pousr]_[a-z0-9_]{12,}|github_pat_[a-z0-9_]{20,}|glpat-[a-z0-9_-]{16,}|npm_[a-z0-9]{20,}|sk-(?:proj-)?[a-z0-9_-]{12,}|(?:akia|asia)[a-z0-9]{16}|xox[baprs]-[a-z0-9-]{10,})\b|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}",
                RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) return null;
            return CanonicalGithubUrl(urlToken) ?? (!link.Groups[2].Success && hasHead && (!hasTail || explicitGoal)
                && Regex.IsMatch(urlToken, @"[^/][.!?]\z") ? CanonicalGithubUrl(urlToken.Substring(0, urlToken.Length - 1)) : null);
        }

        private static string ReviewProposal(CoreReply reply, string question)
        {
            var proposal = reply.ReviewHandoff;
            if (reply.Status != "clarify" || reply.Code != null || reply.ProtocolFault
                || proposal == null || proposal.Count != 2 || RecordField(proposal, "kind") != "github-review"
                || reply.FollowUp == null || reply.FollowUp.Count != 1 || RecordField(reply.FollowUp, "wait") != "repository") return null;
            string url = RecordField(proposal, "url");
            return url != null && url == RequestedReviewUrl(question) ? url : null;
        }

        private void ShowReviewControls()
        {
            openReview.Visible = Current.Operation == "ask" && proposedReviewUrl != null;
            returnReview.Visible = Current.Field == "url" && reviewForHome != null;
            openReview.Enabled = active == null && openReview.Visible;
            returnReview.Enabled = active == null && returnReview.Visible;
        }

        private static void AppendDecisionTrace(StringBuilder text, IDictionary<string, object> trace)
        {
            if (trace == null) return;
            text.AppendLine().AppendLine("Quyết định của Agent");
            text.AppendLine("readerCount đếm lượt đọc tính ngân sách. Một lượt có thể trả nhiều số đo. Kiểm tra metadata checkout nằm ngoài bộ đếm này.");
            foreach (string key in new[] { "goal", "domain", "routingReason", "scopeStatus", "lifecycle", "readStatus",
                "approvalStatus", "readerCount", "modelCalls", "stopReason" })
            {
                object value;
                if (!trace.TryGetValue(key, out value)) continue;
                if ((key == "readerCount" || key == "modelCalls") && value is int && (int)value >= 0 && (int)value <= 12)
                    text.AppendLine(key + " = " + value);
                else if (value is string && Regex.IsMatch((string)value, @"\A[a-z][a-z-]{0,47}\z"))
                    text.AppendLine(key + " = " + (string)value);
            }
        }

        private void OpenReviewHandoff()
        {
            if (Current.Operation != "ask" || !NavigationAvailable) return;
            string url = proposedReviewUrl;
            proposedReviewUrl = null;
            ShowReviewControls();
            if (url == null || CanonicalGithubUrl(url) != url) return;
            ResetTrustedSelection();
            selections["trusted-clone"] = activeReviewUrl = url;
            if (!NavigateTo("trusted-clone")) return;
            reviewFromLegacyAsk = true;
            input.Focus();
        }

        private bool MatchesReviewCheckout(IDictionary<string, object> result, string requestedId, string requestedUrl)
        {
            string id = RecordField(result, "id");
            string url = RecordField(result, "url");
            string commit = RecordField(result, "commit");
            string snapshot = RecordField(result, "reviewSnapshot");
            object accepted;
            return url != null && CanonicalGithubUrl(url) == url && (requestedUrl == null || url == requestedUrl)
                && id != null && Regex.IsMatch(id, @"\A[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\z")
                && (requestedId == null || id == requestedId)
                && commit != null && Regex.IsMatch(commit, @"\A[a-f0-9]{40}\z")
                && snapshot != null && Regex.IsMatch(snapshot, @"\A[a-f0-9]{64}\z")
                && String.Equals(RecordField(result, "directory"), Path.GetFullPath(Path.Combine(root, "projects", id)), StringComparison.OrdinalIgnoreCase)
                && result.TryGetValue("checkoutAccepted", out accepted) && accepted is bool;
        }

        private static string ReviewDirectory(IDictionary<string, object> result)
        {
            string reviewStatus = RecordField(result, "reviewStatus");
            object risks, limits;
            if (reviewStatus != "completed" && reviewStatus != "partial"
                || !result.TryGetValue("risks", out risks) || !(risks is IList) || ((IList)risks).Count > 12
                || !result.TryGetValue("reviewLimits", out limits) || !(limits is IList) || ((IList)limits).Count == 0) return null;
            foreach (object item in (IList)risks) if (String.IsNullOrWhiteSpace(item as string)) return null;
            foreach (object item in (IList)limits) if (String.IsNullOrWhiteSpace(item as string)) return null;
            string directory = RecordField(result, "directory");
            if (directory == null || !Regex.IsMatch(directory, @"\A[A-Za-z]:[\\/][^:*?""<>|\p{Cc}\p{Cf}]+\z")) return null;
            return Encoding.UTF8.GetByteCount(directory) <= 1024 ? directory : null;
        }

        private static string ReviewQuestion(IDictionary<string, object> result)
        {
            string directory = ReviewDirectory(result);
            if (directory == null) return null;
            string question = "Phân tích dự án \"" + directory + "\"";
            return Encoding.UTF8.GetByteCount(question) <= 512 ? question : null;
        }

        private void ReturnReviewHandoff()
        {
            if (Current.Field != "url" || !NavigationAvailable || reviewForHome == null) return;
            var reviewed = reviewForHome;
            reviewForHome = null;
            ShowReviewControls();
            if (!ReferenceEquals(checkout, reviewed) || !MatchesReviewCheckout(reviewed, null, null)) return;
            string directory = ReviewDirectory(reviewed);
            if (directory == null) return;
            if (reviewFromLegacyAsk)
            {
                string question = ReviewQuestion(reviewed);
                if (question == null || !NavigateTo("ask")) return;
                RenderInput(question);
                prefilledReviewQuestion = question;
            }
            else
            {
                if (!NavigateTo("repository-review")) return;
                selectedCheckoutReview = new CheckoutReviewSelection(reviewed);
                RenderInput(directory);
                description.Text = "Checkout đã chọn · " + selectedCheckoutReview.Commit + ". Bấm Bắt đầu để xác minh lại rồi đọc.";
            }
            input.Focus();
        }

        private CoreReply ReadSelectedCheckout(CheckoutReviewSelection selection, CancellationTokenSource cancellation)
        {
            if (!trustedIntegrity.Verify()) return new CoreReply { Status = "blocked", Code = "agent-integrity-mismatch" };
            var reply = CoreProcess.Run(node, root, "trusted-open", null, null, cancellation.Token,
                new Dictionary<string, object> { { "id", selection.Id } },
                progress: (phase, count, bytes) => PostProgress(cancellation, phase, count, bytes, null));
            if (cancellation.IsCancellationRequested) return new CoreReply { Status = "cancelled" };
            if (!trustedIntegrity.Verify()) return new CoreReply { Status = "blocked", Code = "agent-integrity-mismatch" };
            if (reply.Status != "completed") return reply;
            var result = reply.Result as IDictionary<string, object>;
            if (!MatchesReviewCheckout(result, selection.Id, selection.Url)
                || !String.Equals(ReviewDirectory(result), selection.Directory, StringComparison.OrdinalIgnoreCase)
                || RecordField(result, "commit") != selection.Commit || RecordField(result, "reviewSnapshot") != selection.Snapshot)
                return new CoreReply { Status = "rejected", Code = "project-changed" };
            return reply;
        }

        private List<string> TrustedPlan()
        {
            var plan = new List<string>();
            string goal = trustedStep.SelectedItem as string;
            if (checkout == null || !checkout.ContainsKey("checkoutAccepted") || !Equals(checkout["checkoutAccepted"], true)
                || goal == null || !trustedStep.Items.Contains("install")) return plan;
            plan.Add("install");
            if (goal == "test" && trustedStep.Items.Contains("build")) plan.Add("build");
            if (goal != "install") plan.Add(goal);
            return plan;
        }

        private string TrustedNext(List<string> plan)
        {
            return plan.Find(step => !trustedCompleted.Contains(step));
        }

        private static string TrustedPurpose(string action)
        {
            switch (action)
            {
                case "install": return "Chuẩn bị dependencies cho đúng checkout và runtime.";
                case "build": return "Kiểm chứng script build đã khai báo trước bước sau.";
                case "test": return "Kiểm chứng script test bằng mã thoát và nhật ký.";
                case "start": return "Chạy script start đã khai báo trong giới hạn thời gian.";
                default: return "Duyệt đúng bước npm đã chọn.";
            }
        }

        private void ShowMemoryControls()
        {
            bool visible = Current.Operation == "memory-list";
            editMemory.Visible = deleteMemory.Visible = visible;
            memoryItems.Visible = visible && memoryItems.Items.Count > 0;
            memoryItems.Enabled = active == null;
            editMemory.Enabled = deleteMemory.Enabled = visible && active == null && memoryItems.SelectedItem != null;
        }

        private void ShowTaskControls()
        {
            bool visible = Current.Operation == "task-list";
            taskItems.Visible = visible && taskItems.Items.Count > 0;
            taskItems.Enabled = active == null;
            editTask.Visible = visible;
            editTask.Enabled = visible && active == null && taskItems.SelectedItem != null;
            previousTasks.Visible = visible && taskOffset > 0;
            nextTasks.Visible = visible && taskNextOffset.HasValue;
            previousTasks.Enabled = nextTasks.Enabled = active == null;
        }

        private void ClearDraft()
        {
            bool clearPreview = (taskDraft != null || memoryDraft != null && !memoryDraft.Experience) && homeTurns.Count > 0;
            draftGeneration++;
            memoryDraft = null;
            taskDraft = null;
            saveExperience.Visible = false;
            if (!clearPreview) return;
            int last = homeTurns.Count - 1;
            homeTurns[last] = new KeyValuePair<string, string>(homeTurns[last].Key, "Bản nháp đã đóng.");
            if (Current != null && Current.Operation == "ask") ShowConversation();
        }

        private void ShowDraft()
        {
            saveExperience.Visible = Current.Operation == "ask" && (memoryDraft != null || taskDraft != null);
            saveExperience.Text = saveExperience.AccessibleName = taskDraft != null ? "Xem bản nháp công việc…"
                : memoryDraft != null && !memoryDraft.Experience ? "Xem bản nháp…" : "Lưu kinh nghiệm…";
        }

        private void ReceiveDraft(IDictionary<string, object> details)
        {
            if (details == null) return;
            int types = (details.ContainsKey("memoryDraft") ? 1 : 0) + (details.ContainsKey("experience") ? 1 : 0)
                + (details.ContainsKey("taskDraft") ? 1 : 0);
            if (types != 1) return;
            if (!details.ContainsKey("taskDraft")) { memoryDraft = ReadMemoryDraft(details); return; }
            var fields = details["taskDraft"] as IDictionary<string, object>;
            bool updating = TaskContract.Keys(fields, "record", "id", "revision");
            if (!updating && !TaskContract.Keys(fields, "record")) return;
            var record = fields["record"] as IDictionary<string, object>;
            if (!TaskContract.ValidRecord(record, false)) return;
            if (updating && (!TaskContract.Id(fields["id"]) || !TaskContract.Revision(fields["revision"]))) return;
            taskDraft = new TaskDraft(record, RecordField(fields, "id"), RecordField(fields, "revision"));
        }

        private void ReceiveDraftForTurn(CoreReply reply, int generation, bool cancelled)
        {
            if (!cancelled && !reply.ProtocolFault && (reply.Status == "completed" || reply.Status == "partial")
                && reply.Code != "task-timeout" && generation == draftGeneration && Current.Operation == "ask")
                ReceiveDraft(reply.Result as IDictionary<string, object>);
            ShowDraft();
        }

        private static IDictionary<string, object> RecordFields(object value, string kind, string source, int textLimit)
        {
            var record = value as IDictionary<string, object>;
            if (record == null || record.Count != 5 || !Equals(RecordField(record, "kind"), kind)
                || !Equals(RecordField(record, "source"), source)) return null;
            var title = RecordField(record, "title");
            var text = RecordField(record, "text");
            var category = RecordField(record, "category");
            if (String.IsNullOrWhiteSpace(title) || String.IsNullOrWhiteSpace(text) || ContainsMemoryControl(title)
                || kind == "user-note" && ContainsMemoryControl(text)
                || Encoding.UTF8.GetByteCount(title) > 160 || Encoding.UTF8.GetByteCount(text) > textLimit
                || Array.IndexOf(new[] { "goal", "preference", "environment", "work", "general" }, category) < 0) return null;
            return new Dictionary<string, object>(record);
        }

        private static bool ContainsMemoryControl(string value)
        {
            foreach (var character in value)
                if (Char.IsControl(character) || Char.GetUnicodeCategory(character) == System.Globalization.UnicodeCategory.Format) return true;
            return false;
        }

        private static string RecordField(IDictionary<string, object> record, string name)
        {
            object value;
            return record != null && record.TryGetValue(name, out value) ? value as string : null;
        }

        private static bool ValidMemoryIdentity(string id, string revision, out DateTime written)
        {
            Guid parsed;
            const string timestamp = "yyyy-MM-dd'T'HH:mm:ss.fff'Z'";
            return DateTime.TryParseExact(revision, timestamp, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.None, out written) && Guid.TryParseExact(id, "D", out parsed);
        }

        private static MemoryDraft ReadMemoryDraft(IDictionary<string, object> result)
        {
            object raw, values;
            if (result == null) return null;
            if (!result.TryGetValue("memoryDraft", out raw))
            {
                if (!result.TryGetValue("experience", out raw)) return null;
                var old = raw as IDictionary<string, object>;
                if (old == null || old.Count != 2) return null;
                var experience = RecordFields(new Dictionary<string, object> {
                    { "title", RecordField(old,"title") }, { "text", RecordField(old,"text") },
                    { "source", "user" }, { "kind", "experience" }, { "category", "work" }
                }, "experience", "user", 1800);
                return experience == null ? null : new MemoryDraft(experience, new List<MemoryChoice>(), true);
            }
            var draft = raw as IDictionary<string, object>;
            if (draft == null || draft.Count != 2 || !draft.TryGetValue("record", out raw)
                || !draft.TryGetValue("candidates", out values)) return null;
            var record = RecordFields(raw, "user-note", "user-chat", 512);
            var items = values as IList;
            if (record == null || items == null || items.Count > 3) return null;
            var candidates = new List<MemoryChoice>();
            foreach (var item in items)
            {
                var row = item as IDictionary<string, object>;
                var id = RecordField(row, "id");
                var revision = RecordField(row, "revision");
                var title = RecordField(row, "title");
                var relation = RecordField(row, "relation");
                DateTime written;
                if (row == null || row.Count != 4 || !ValidMemoryIdentity(id, revision, out written)
                    || String.IsNullOrWhiteSpace(title) || ContainsMemoryControl(title) || Encoding.UTF8.GetByteCount(title) > 160
                    || Array.IndexOf(new[] { "duplicate", "conflict", "related" }, relation) < 0
                    || candidates.Exists(candidate => candidate.Id == id)) return null;
                candidates.Add(new MemoryChoice(row));
            }
            return new MemoryDraft(record, candidates, false);
        }

        private static string WindowTitle(string root)
        {
            const string name = "Personal Agent";
            try
            {
                string manifest = Path.Combine(root, "package.json");
                using (var stream = File.OpenRead(manifest))
                {
                    if (stream.Length > 4096) return name;
                    using (var reader = new StreamReader(stream))
                    {
                        var json = new JavaScriptSerializer { MaxJsonLength = 4096, RecursionLimit = 8 };
                        var package = json.DeserializeObject(reader.ReadToEnd()) as IDictionary<string, object>;
                        string version = RecordField(package, "version");
                        if (version != null && Regex.IsMatch(version, @"\A[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}\z"))
                            return name + " " + version;
                    }
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            return name;
        }

        private bool ChooseMemoryDraft(MemoryDraft draft, out MemoryChoice candidate)
        {
            candidate = null;
            if (draft.Candidates.Count == 0) return true;
            bool conflict = draft.Candidates.Exists(item => item.Relation == "conflict");
            using (var dialog = new Form { Text = "Chọn cách lưu ghi nhớ", ClientSize = new Size(520, conflict ? 155 : 125),
                StartPosition = FormStartPosition.CenterParent, Font = Font, ShowInTaskbar = false,
                MinimizeBox = false, MaximizeBox = false, FormBorderStyle = FormBorderStyle.FixedDialog })
            {
                var layout = new FlowLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(12) };
                var items = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 477, AccessibleName = "Ghi chú ứng viên" };
                items.Items.AddRange(draft.Candidates.ToArray());
                items.SelectedIndex = 0;
                if (conflict) layout.Controls.Add(new Label { Width = 477, Height = 40,
                    Text = "Các ghi chú có giá trị mâu thuẫn. Chọn lưu ghi chú mới sẽ giữ cả hai giá trị." });
                var update = new Button { Text = "Sửa mục đã chọn", DialogResult = DialogResult.Yes, AutoSize = true };
                var create = new Button { Text = "Lưu ghi chú mới", DialogResult = DialogResult.No, AutoSize = true };
                var cancelChoice = new Button { Text = "Hủy", DialogResult = DialogResult.Cancel, AutoSize = true };
                layout.Controls.AddRange(new Control[] { items, update, create, cancelChoice });
                dialog.Controls.Add(layout);
                dialog.CancelButton = cancelChoice;
                var outcome = DuringModal(() => dialog.ShowDialog(this));
                if (outcome == DialogResult.Yes) candidate = items.SelectedItem as MemoryChoice;
                return outcome == DialogResult.No || candidate != null;
            }
        }

        private async Task SaveMemory(bool editing, IDictionary<string, object> initial = null, MemoryChoice candidate = null)
        {
            var selected = candidate ?? memoryItems.SelectedItem as MemoryChoice;
            IDictionary<string, object> previous = null;
            if (editing)
            {
                if (selected == null) return;
                var reply = await StartTask(overrideOperation: "memory-show",
                    arguments: new Dictionary<string, object> { { "id", selected.Id } });
                if (IsDisposed || reply == null || reply.Status != "completed") return;
                previous = reply.Result as IDictionary<string, object>;
                DateTime written;
                if (previous == null || RecordField(previous, "id") != selected.Id || RecordField(previous, "scope") != "personal"
                    || !ValidMemoryIdentity(selected.Id, RecordField(previous, "updatedAt"), out written)
                    || candidate != null && RecordField(previous, "updatedAt") != candidate.Revision)
                {
                    ShowMemoryMessage("Ghi chú đã thay đổi. Hãy mở lại và xác nhận trước khi sửa.", "rejected");
                    return;
                }
            }
            var draft = initial ?? previous;
            string saveError = null;
            while (!IsDisposed)
            {
                draft = EditMemoryForm(draft, saveError, candidate != null ? previous : null);
                if (draft == null)
                {
                    ShowMemoryMessage("Đã hủy thao tác. Chưa lưu thay đổi.", "cancelled");
                    return;
                }
                var fields = new Dictionary<string, object> { { "record", draft } };
                if (previous != null)
                {
                    fields.Add("id", previous["id"]);
                    fields.Add("revision", previous["updatedAt"]);
                }
                var saved = await StartTask(overrideOperation: "memory-save", arguments: fields);
                if (IsDisposed || saved == null) return;
                bool committedWithWarning = ConfirmedMemoryCommit(saved, previous);
                if (saved.Status == "completed" || committedWithWarning)
                {
                    if (Current.Operation != "memory-list") return;
                    // Search terms from before the save may hide the committed record.
                    input.Clear();
                    var refreshed = await StartTask();
                    if (IsDisposed || Current.Operation != "memory-list") return;
                    var receipt = saved.Result as IDictionary<string, object>;
                    string committedId = RecordField(receipt, "id"), committedRevision = RecordField(receipt, "revision");
                    bool readBack = false;
                    if (refreshed != null && refreshed.Status == "completed")
                        for (int i = 0; i < memoryItems.Items.Count; i++)
                        {
                            var item = (MemoryChoice)memoryItems.Items[i];
                            if (item.Id != committedId || item.Revision != committedRevision) continue;
                            memoryItems.SelectedIndex = i;
                            readBack = true;
                            break;
                        }
                    var confirmation = readBack
                        ? "Đã lưu ghi nhớ cục bộ. Đã đọc lại đúng bản ghi."
                        : "Đã lưu ghi nhớ cục bộ và có biên nhận. Chưa đối chiếu được bản ghi khi làm mới danh sách. Hãy bấm “Tìm / xem” để kiểm tra.";
                    if (committedWithWarning) confirmation += "\n" + (saved.Display ?? "Khóa Bộ nhớ chưa được nhả.");
                    ShowMemoryMessage(confirmation, committedWithWarning || !readBack ? "partial" : "completed");
                    return;
                }
                if (Array.IndexOf(new[] { "memory-stale", "memory-missing", "snapshot-conflict", "memory-commit-unverified" }, saved.Code) >= 0) return;
                saveError = "Chưa ghi thay đổi. " + (saved.Display ?? ErrorText(saved.Code));
            }
        }

        private void ShowMemoryMessage(string message, string status)
        {
            report.AppendText("\n\n" + Safe(message));
            if (status != null) state.Text = StatusText(status);
            memoryReport = report.Text;
            memoryStatus = state.Text;
            memoryStatusColor = state.ForeColor;
            copy.Enabled = true;
        }

        private static bool ConfirmedMemoryCommit(CoreReply saved, IDictionary<string, object> previous)
        {
            var fields = saved.Result as IDictionary<string, object>;
            object committed;
            return saved.Status == "partial" && saved.Code == "lock-release-failed" && fields != null && fields.Count == 3
                && fields.TryGetValue("committed", out committed) && Equals(committed, true)
                && ValidMemoryReceipt(fields, previous);
        }

        private static bool ValidMemoryReceipt(IDictionary<string, object> fields, IDictionary<string, object> previous)
        {
            var id = RecordField(fields, "id");
            DateTime written, original;
            return ValidMemoryIdentity(id, RecordField(fields, "revision"), out written)
                && (previous == null || id == RecordField(previous, "id")
                    && ValidMemoryIdentity(id, RecordField(previous, "updatedAt"), out original) && written > original);
        }

        private async Task<CoreReply> LoadTasks(int offset = 0, string selectId = null)
        {
            if (Current.Operation != "task-list" || active != null) return null;
            var fields = new Dictionary<string, object> { { "query", input.Text.Trim() }, { "offset", offset } };
            if (selectId != null) fields.Add("selectId", selectId);
            return await StartTask(overrideOperation: "task-list", arguments: fields);
        }

        private void ReceiveTaskList(CoreReply reply)
        {
            taskItems.Items.Clear();
            taskOffset = 0;
            taskNextOffset = null;
            if (reply.Status != "completed") return;
            var result = (IDictionary<string, object>)reply.Result;
            taskOffset = (int)result["offset"];
            taskNextOffset = result["nextOffset"] as int?;
            foreach (var item in (IList)result["tasks"]) taskItems.Items.Add(new TaskChoice((IDictionary<string, object>)item));
        }

        private async Task EditTask(IDictionary<string, object> draft = null, string id = null, string revision = null)
        {
            if (active != null || Current.Operation != "task-list") return;
            if (id != null)
            {
                var opened = await StartTask(overrideOperation: "task-show", arguments: new Dictionary<string, object> { { "id", id } });
                if (IsDisposed || opened == null || opened.Status != "completed") return;
                var record = opened.Result as IDictionary<string, object>;
                if (RecordField(record, "id") != id || RecordField(record, "updatedAt") != revision)
                {
                    TaskMessage("Công việc đã thay đổi. Hãy làm mới danh sách và mở lại bản ghi.", "rejected");
                    return;
                }
                draft = draft ?? record;
            }
            var fields = EditTaskForm(draft, id, revision);
            if (fields == null)
            {
                TaskMessage("Đã hủy thao tác. Chưa lưu công việc.", "cancelled");
                return;
            }
            var saved = await StartTask(overrideOperation: "task-save", arguments: fields);
            if (IsDisposed || saved == null) return;
            if (saved.Status == "rejected" && !saved.ProtocolFault)
            {
                TaskMessage("Đã từ chối trước commit. " + (saved.Display ?? ErrorText(saved.Code)), "rejected");
                return;
            }
            bool warning = saved.Status == "partial" && saved.Code == "lock-release-failed";
            var receipt = saved.Result as IDictionary<string, object>;
            string writtenId = RecordField(receipt, "id"), writtenRevision = RecordField(receipt, "revision");
            if (saved.Status == "cancelled" && saved.Code == "task-cancelled")
            {
                TaskMessage("Đã hủy trước commit.", "cancelled");
                return;
            }
            if (!(saved.Status == "completed" || warning) || !TaskContract.Id(writtenId) || !TaskContract.Revision(writtenRevision)
                || id != null && (writtenId != id || String.CompareOrdinal(writtenRevision, revision) <= 0))
            {
                TaskMessage("Chưa xác minh được kết quả lưu. Hãy làm mới danh sách để đối chiếu trước khi thử lại.", "partial");
                return;
            }
            input.Clear();
            var refreshed = await LoadTasks(selectId: writtenId);
            if (IsDisposed || Current.Operation != "task-list") return;
            bool matched = false;
            if (refreshed != null && refreshed.Status == "completed")
                foreach (TaskChoice choice in taskItems.Items)
                    if (choice.Id == writtenId && choice.Revision == writtenRevision)
                    {
                        taskItems.SelectedItem = choice;
                        matched = true;
                        break;
                    }
            string message = matched ? "Đã lưu công việc. Đã đọc lại đúng ID và phiên bản."
                : "Đã commit nhưng chưa đối chiếu được bản ghi. Hãy làm mới danh sách trước khi thao tác lại.";
            if (warning) message += "\n" + saved.Display;
            TaskMessage(message, matched && !warning ? "completed" : "partial");
        }

        private void TaskMessage(string text, string status)
        {
            report.AppendText("\n\n" + Safe(text));
            state.Text = StatusText(status);
            copy.Enabled = true;
        }

        private IDictionary<string, object> EditTaskForm(IDictionary<string, object> initial, string id, string revision)
        {
            using (var dialog = new Form { Text = id == null ? "Công việc mới · Chưa lưu" : "Cập nhật công việc · Chưa lưu",
                StartPosition = FormStartPosition.CenterParent, Font = Font, ClientSize = new Size(640, 540),
                MinimumSize = new Size(555, 490), ShowInTaskbar = false, MinimizeBox = false, MaximizeBox = false })
            {
                var fields = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(16), ColumnCount = 2, RowCount = 8 };
                fields.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 135));
                fields.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                fields.RowStyles.Add(new RowStyle(SizeType.Absolute, 36));
                fields.RowStyles.Add(new RowStyle(SizeType.Absolute, 85));
                for (int row = 2; row <= 4; row++) fields.RowStyles.Add(new RowStyle(SizeType.Absolute, 36));
                fields.RowStyles.Add(new RowStyle(SizeType.Percent, 100));
                fields.RowStyles.Add(new RowStyle(SizeType.Absolute, 52));
                fields.RowStyles.Add(new RowStyle(SizeType.Absolute, 36));
                Action<int, string, Control> field = (row, name, control) => {
                    control.AccessibleName = name;
                    control.Dock = DockStyle.Fill;
                    fields.Controls.Add(new Label { Text = name, AutoSize = true }, 0, row);
                    fields.Controls.Add(control, 1, row);
                };
                var title = new TextBox { Text = RecordField(initial, "title") ?? "" };
                var body = new TextBox { Text = (RecordField(initial, "description") ?? "").Replace("\n", "\r\n"),
                    Multiline = true, ScrollBars = ScrollBars.Vertical, AcceptsReturn = true };
                var status = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
                status.Items.AddRange(new object[] { "Chờ thực hiện", "Đang thực hiện", "Đã hoàn thành", "Đã hủy" });
                status.SelectedIndex = Math.Max(0, Array.IndexOf(TaskContract.Statuses, RecordField(initial, "status")));
                var priority = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList };
                priority.Items.AddRange(new object[] { "Thấp", "Bình thường", "Cao" });
                priority.SelectedIndex = initial == null ? 1 : Array.IndexOf(TaskContract.Priorities, RecordField(initial, "priority"));
                var date = new TextBox { Text = RecordField(initial, "dueDate") ?? "" };
                var checklist = new DataGridView { RowHeadersVisible = false, AutoSizeColumnsMode = DataGridViewAutoSizeColumnsMode.Fill,
                    AllowUserToAddRows = true, AllowUserToDeleteRows = true, AllowUserToResizeRows = false, MultiSelect = false,
                    SelectionMode = DataGridViewSelectionMode.FullRowSelect };
                checklist.Columns.Add(new DataGridViewCheckBoxColumn { HeaderText = "Xong", AutoSizeMode = DataGridViewAutoSizeColumnMode.AllCells });
                checklist.Columns.Add(new DataGridViewTextBoxColumn { HeaderText = "Bước công việc" });
                var items = TaskContract.Value(initial, "checklist") as IList;
                if (items != null) foreach (IDictionary<string, object> item in items) checklist.Rows.Add(item["done"], item["text"]);
                field(0, "Tên công việc", title);
                field(1, "Mô tả", body);
                field(2, "Trạng thái công việc", status);
                field(3, "Ưu tiên", priority);
                field(4, "Hạn (YYYY-MM-DD)", date);
                field(5, "Checklist", checklist);
                var notice = new Label { Text = "Để trống hạn nếu chưa xác định. Chọn một dòng và nhấn Delete để bỏ bước.", Dock = DockStyle.Fill,
                    AccessibleName = "Kiểm tra nội dung công việc" };
                fields.Controls.Add(notice, 0, 6);
                fields.SetColumnSpan(notice, 2);
                var actions = new FlowLayoutPanel { Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
                var save = new Button();
                var cancel = new Button { DialogResult = DialogResult.Cancel };
                SetButton(save, "Lưu công việc", true);
                SetButton(cancel, "Hủy", false);
                actions.Controls.AddRange(new Control[] { save, cancel });
                fields.Controls.Add(actions, 0, 7);
                fields.SetColumnSpan(actions, 2);
                IDictionary<string, object> result = null;
                save.Click += delegate {
                    checklist.EndEdit();
                    var steps = new List<IDictionary<string, object>>();
                    foreach (DataGridViewRow row in checklist.Rows)
                    {
                        if (row.IsNewRow) continue;
                        steps.Add(new Dictionary<string, object> { { "text", (row.Cells[1].Value as string ?? "").Trim() },
                            { "done", Equals(row.Cells[0].Value, true) } });
                    }
                    var record = new Dictionary<string, object> {
                        { "title", title.Text.Trim() }, { "description", body.Text.Replace("\r\n", "\n") },
                        { "status", TaskContract.Statuses[status.SelectedIndex] }, { "priority", TaskContract.Priorities[priority.SelectedIndex] },
                        { "dueDate", String.IsNullOrWhiteSpace(date.Text) ? null : date.Text.Trim() }, { "checklist", steps }
                    };
                    if (!TaskContract.ValidRecord(record, false))
                    {
                        notice.Text = "Hãy kiểm tra ngày và giới hạn UTF-8. Tên 160 byte, mô tả 768 byte, checklist tối đa 12 mục và 96 byte mỗi mục.";
                        return;
                    }
                    var arguments = new Dictionary<string, object> { { "record", record } };
                    if (id != null) { arguments.Add("id", id); arguments.Add("revision", revision); }
                    if (!TaskContract.FitsEdit(arguments)) { notice.Text = TaskContract.FrameMessage; return; }
                    result = arguments;
                    dialog.DialogResult = DialogResult.OK;
                };
                dialog.Controls.Add(fields);
                dialog.CancelButton = cancel;
                return DuringModal(() => dialog.ShowDialog(this)) == DialogResult.OK ? result : null;
            }
        }

        private async Task DeleteMemory()
        {
            var selected = memoryItems.SelectedItem as MemoryChoice;
            if (selected == null || DuringModal(() => MessageBox.Show(this, "Xóa ghi nhớ “" + selected.Title + "”?", "Xóa ghi nhớ",
                MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2)) != DialogResult.Yes) return;
            var deleted = await StartTask(overrideOperation: "memory-delete", arguments: new Dictionary<string, object> {
                { "id", selected.Id }, { "revision", selected.Revision }
            });
            if (!IsDisposed && deleted != null && deleted.Status == "completed") await StartTask();
        }

        private IDictionary<string, object> EditMemoryForm(IDictionary<string, object> previous, string saveError,
            IDictionary<string, object> compare = null)
        {
            var kindKeys = new[] { "user-note", "verified", "ai-inference", "experience" };
            var categoryKeys = new[] { "general", "goal", "preference", "environment", "work" };
            Func<string, string, string> field = (key, fallback) => {
                object value;
                return previous != null && previous.TryGetValue(key, out value) ? value as string ?? fallback : fallback;
            };
            using (var dialog = new Form { Text = "Ghi nhớ cục bộ", StartPosition = FormStartPosition.CenterParent,
                ClientSize = new Size(570, compare == null ? 405 : 525), MinimumSize = new Size(490, compare == null ? 375 : 490), Font = Font,
                ShowInTaskbar = false, MinimizeBox = false, MaximizeBox = false })
            {
                var title = new TextBox { Text = field("title", ""), MaxLength = 160, AccessibleName = "Tiêu đề" };
                var source = new TextBox { Text = field("source", "user"), MaxLength = 200, AccessibleName = "Nguồn" };
                var body = new TextBox { Text = field("text", ""), MaxLength = 4096, Multiline = true,
                    ScrollBars = ScrollBars.Vertical, AccessibleName = "Nội dung ghi nhớ" };
                var kind = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "Loại bằng chứng" };
                kind.Items.AddRange(new object[] { "Ghi chú người dùng", "Dữ kiện đã đối chiếu", "Suy luận AI", "Kinh nghiệm chưa kiểm chứng" });
                kind.SelectedIndex = Math.Max(0, Array.IndexOf(kindKeys, field("kind", "")));
                var category = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, AccessibleName = "Chủ đề" };
                category.Items.AddRange(new object[] { "Chung", "Mục tiêu", "Sở thích", "Môi trường", "Công việc" });
                category.SelectedIndex = Math.Max(0, Array.IndexOf(categoryKeys, field("category", "")));
                var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(13), ColumnCount = 2,
                    RowCount = compare == null ? 7 : 8 };
                layout.ColumnStyles.Add(new ColumnStyle(SizeType.Absolute, 108));
                layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                var help = new Label { Text = saveError ?? (field("source", "") == "user-chat"
                    ? "Bản nháp chưa lưu. Bấm “Lưu ghi nhớ” để xác nhận ghi vào Bộ nhớ của bản Agent này."
                    : "Chỉ lưu nội dung bạn cho phép. Bỏ mật khẩu, token và dữ liệu nhạy cảm."),
                    AutoSize = true, Dock = DockStyle.Fill };
                layout.Controls.Add(help, 0, 0);
                layout.SetColumnSpan(help, 2);
                layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 46));
                int first = 1;
                if (compare != null)
                {
                    var current = new TextBox { Text = Safe(RecordField(compare, "title") + "\r\n"
                        + RecordField(compare, "text") + "\r\nNguồn · " + RecordField(compare, "source")
                        + " · " + RecordField(compare, "updatedAt")), ReadOnly = true, Multiline = true,
                        AccessibleName = "Nội dung hiện tại", Dock = DockStyle.Fill, ScrollBars = ScrollBars.Vertical };
                    layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 108));
                    layout.Controls.Add(new Label { Text = "Nội dung hiện tại", Dock = DockStyle.Fill }, 0, first);
                    layout.Controls.Add(current, 1, first++);
                }
                string[] labels = { "Tiêu đề", "Nguồn", "Loại bằng chứng", "Chủ đề",
                    compare == null ? "Nội dung" : "Nội dung dự kiến" };
                Control[] editors = { title, source, kind, category, body };
                for (int i = 0; i < editors.Length; i++)
                {
                    layout.RowStyles.Add(i < 4 ? new RowStyle(SizeType.Absolute, 34) : new RowStyle(SizeType.Percent, 100));
                    layout.Controls.Add(new Label { Text = labels[i], Dock = DockStyle.Fill }, 0, i + first);
                    editors[i].Dock = DockStyle.Fill;
                    layout.Controls.Add(editors[i], 1, i + first);
                }
                var buttons = new FlowLayoutPanel { Dock = DockStyle.Fill };
                var save = new Button { Text = "Lưu ghi nhớ", AutoSize = true, DialogResult = DialogResult.OK };
                var dismiss = new Button { Text = "Hủy", AutoSize = true, DialogResult = DialogResult.Cancel };
                buttons.Controls.Add(save);
                buttons.Controls.Add(dismiss);
                layout.RowStyles.Add(new RowStyle(SizeType.Absolute, 39));
                layout.Controls.Add(buttons, 1, first + 5);
                dialog.Controls.Add(layout);
                dialog.CancelButton = dismiss;
                if (DuringModal(() => dialog.ShowDialog(this)) != DialogResult.OK) return null;
                return new Dictionary<string, object> { { "title", title.Text }, { "source", source.Text },
                    { "text", body.Text }, { "kind", kindKeys[kind.SelectedIndex] }, { "category", categoryKeys[category.SelectedIndex] } };
            }
        }

        private void RefreshProgressTime()
        {
            if (diagnosticRun != null)
            {
                RefreshDiagnosticProgress(diagnosticRun);
                return;
            }
            double seconds = runningTime.Elapsed.TotalSeconds;
            timing.Text = progressText == null ? String.Format("Đã chờ {0:N0} giây", seconds)
                : String.Format("{0} · {1:N0} giây", progressText, seconds - phaseStartedSeconds);
        }

        private void UpdateProgress(string phase, int entries, int bytes, string trustedAction)
        {
            if (phase.StartsWith("done:")) { report.AppendText("\r\n" + phase.Substring(5)); return; }
            if (phase.StartsWith("plan:") || phase.StartsWith("step:"))
            {
                bool first = progressText == null;
                progressText = phase.Substring(5);
                phaseStartedSeconds = runningTime.Elapsed.TotalSeconds;
                if (phase.StartsWith("plan:")) report.Text = "Mục tiêu · " + input.Text + "\r\nKế hoạch · " + progressText;
                else if (first) report.Text = progressText;
                else report.AppendText("\r\n" + progressText);
                RefreshProgressTime();
                return;
            }
            string label;
            switch (phase)
            {
                case "clone": label = "Đang tải checkout"; break;
                case "inspect": label = "Đang đọc checkout và runtime"; break;
                case "runtime": label = "Đang kiểm tra Node.js và npm"; break;
                case "snapshot": label = "Đang tạo snapshot"; break;
                case "recheck": label = "Đang kiểm lại snapshot"; break;
                case "install": label = "Đang cài dependencies bằng npm"; state.Text = "Đang cài…"; break;
                case "run": label = "Đang chạy bước " + trustedAction + " đã duyệt"; state.Text = "Đang chạy " + trustedAction + "…"; break;
                case "postinstall": label = "Đang xác minh sau cài"; state.Text = "Đang xác minh…"; break;
                case "verify-result": label = "Đang kiểm kết quả bước"; state.Text = "Đang xác minh…"; break;
                default: return;
            }
            if (phase != progressPhase) phaseStartedSeconds = runningTime.Elapsed.TotalSeconds;
            progressPhase = phase;
            progressText = entries >= 0 && bytes >= 0
                ? String.Format("{0} · {1:N0} mục · {2:N1} MiB", label, entries, bytes / (1024.0 * 1024)) : label;
            RefreshProgressTime();
        }

        private void ShowConversation()
        {
            report.Clear();
            copy.Enabled = homeTurns.Count > 0;
            if (homeTurns.Count == 0)
            {
                report.Text = "Bạn có thể nhập câu hỏi ở trên hoặc chọn một phép kiểm tra bên trái.";
                return;
            }
            int lastTurn = 0;
            using (var bold = new Font(report.Font, FontStyle.Bold))
            {
                foreach (var turn in homeTurns)
                {
                    lastTurn = report.TextLength;
                    report.SelectionFont = bold;
                    report.AppendText("Bạn\n");
                    report.SelectionFont = report.Font;
                    report.AppendText(turn.Key + "\n\n");
                    report.SelectionFont = bold;
                    report.AppendText("Agent\n");
                    report.SelectionFont = report.Font;
                    report.AppendText(turn.Value.TrimEnd() + "\n\n");
                }
            }
            report.Select(lastTurn, 0);
            report.ScrollToCaret();
        }

        private void CopyReport()
        {
            string text = report.SelectionLength > 0 ? report.SelectedText
                : Current.Operation == "ask" && homeTurns.Count > 0 ? homeTurns[homeTurns.Count - 1].Value : report.Text;
            if (String.IsNullOrWhiteSpace(text)) return;
            try { Clipboard.SetText(Regex.Replace(text, @"\r?\n", "\r\n")); }
            catch (ExternalException) { DuringModal(() => MessageBox.Show(this, "Clipboard đang bận. Hãy thử sao chép lại.", "Sao chép kết quả")); }
        }

        private async Task OpenCheckout()
        {
            var projects = Path.GetFullPath(Path.Combine(root, "projects"));
            using (var dialog = new FolderBrowserDialog { Description = "Chọn một checkout trực tiếp trong thư mục projects",
                SelectedPath = projects, ShowNewFolderButton = false })
            {
                string chosen = DuringModal(() => dialog.ShowDialog(this)) == DialogResult.OK ? dialog.SelectedPath : null;
                await OpenSelectedCheckout(chosen);
            }
        }

        private async Task<CoreReply> OpenSelectedCheckout(string chosen)
        {
            if (chosen == null) return null;
            var directory = new DirectoryInfo(chosen);
            var projects = Path.GetFullPath(Path.Combine(root, "projects"));
            Guid id;
            if (directory.Parent == null || !String.Equals(directory.Parent.FullName, projects, StringComparison.OrdinalIgnoreCase)
                || !Guid.TryParseExact(directory.Name, "D", out id))
            {
                state.Text = "Hãy chọn checkout trong projects";
                return null;
            }
            return await StartTask(openId: id.ToString("D"));
        }

        private bool CanDispatch { get { return !IsDisposed && !Disposing && IsHandleCreated; } }

        private bool ApproveTrusted(IDictionary<string, object> plan, CancellationTokenSource cancellation, Func<bool> stopped)
        {
            if (stopped() || !CanDispatch) return false;
            try { return (bool)Invoke(new Func<bool>(() =>
            {
                if (stopped() || active != cancellation || closeAfterTask || !CanDispatch) return false;
                var summary = new StringBuilder("Chỉ tiếp tục nếu bạn tin cậy nguồn và các dependency.\n"
                    + "Mã có thể đọc và sửa cả Agent, Bộ nhớ và các tệp mà tài khoản Windows của bạn truy cập được. "
                    + "Job Object dừng tiến trình, không cách ly tệp hay mạng.\n\n");
                object action;
                if (plan.TryGetValue("action", out action))
                    summary.AppendLine("Bước " + Safe(action as string) + " · " + TrustedPurpose(action as string)).AppendLine();
                object runtime;
                if (plan.TryGetValue("runtime", out runtime)) ShowRuntime(summary, runtime);
                foreach (var field in new[] { "url", "commit", "directory", "snapshot", "runtimeDigest", "executable", "argv", "script", "timeoutMs" })
                    if (plan.ContainsKey(field)) Render(summary, plan[field], Caption(field), 0);
                state.Text = "Chờ phê duyệt " + Safe(action as string ?? "");
                var allow = DuringModal(() => MessageBox.Show(this, summary.ToString(), "Xác nhận chạy dự án tin cậy",
                    MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2)) == DialogResult.Yes;
                if (stopped() || active != cancellation || closeAfterTask || !CanDispatch) return false;
                if (allow) state.Text = "Đã duyệt " + Safe(action as string ?? "") + ". Đang kiểm lại…";
                return allow;
            })); }
            catch (InvalidOperationException) { if (!stopped() && CanDispatch) throw; return false; }
        }

        private void PostProgress(CancellationTokenSource cancellation, string phase, int count, int bytes, string trustedAction)
        {
            if (!CanDispatch || cancellation.IsCancellationRequested) return;
            try
            {
                BeginInvoke(new Action(() => {
                    if (CanDispatch && active == cancellation && !cancellation.IsCancellationRequested)
                        UpdateProgress(phase, count, bytes, trustedAction);
                }));
            }
            catch (InvalidOperationException) { if (CanDispatch && !cancellation.IsCancellationRequested) throw; }
        }

        private async Task<CoreReply> StartTask(bool execute = false, string openId = null, string overrideOperation = null,
            IDictionary<string, object> arguments = null)
        {
            if (active != null || routineSchedule.Running || routineDrainFault || routineClosing || !HasCoreForm(Current)) return null;
            var page = Current;
            if (page.Operation == "ask" && overrideOperation == null)
            {
                ClearDraft();
                proposedReviewUrl = null;
            }
            int requestDraftGeneration = draftGeneration;
            var value = input.Text.Trim();
            var runtimeChoice = trustedRuntime.SelectedItem as RuntimeChoice;
            var workflow = execute ? TrustedPlan() : null;
            var action = execute ? TrustedNext(workflow) : null;
            if (execute && (action == null || runtimeChoice == null)) return null;
            bool verifyResult = execute && workflow.IndexOf(action) < workflow.Count - 1;
            if (overrideOperation == null && openId == null && page.Field != null && page.Field != "query" && value.Length == 0)
            {
                state.Text = page.Field == "path" ? "Hãy chọn đường dẫn" : "Hãy nhập yêu cầu";
                input.Focus();
                return null;
            }
            var cancellation = new CancellationTokenSource();
            var extra = execute ? new Dictionary<string, object> {
                { "id", checkout["id"] }, { "commit", checkout["commit"] }, { "action", action },
                { "runtimeId", runtimeChoice.Id }
            } : arguments;
            if (execute && verifyResult) extra.Add("verifyResult", true);
            if (execute && trustedContinuation != null) extra.Add("continuation", trustedContinuation);
            var operation = overrideOperation ?? (execute ? "trusted-run" : openId != null ? "trusted-open" : page.Operation);
            var reviewSelection = operation == "repository-review" ? selectedCheckoutReview : null;
            if (openId != null) extra = new Dictionary<string, object> { { "id", openId } };
            if (operation == "knowledge" && localModel.Checked) extra = new Dictionary<string, object> { { "localModel", true } };
            // Submitting the unchanged, explicitly selected checkout starts with fresh Ask context.
            if (operation == "ask" && value == prefilledReviewQuestion) sessionContext = null;
            var previousSession = sessionContext;
            if (operation == "ask")
            {
                prefilledReviewQuestion = null;
                extra = new Dictionary<string, object>();
                if (localModel.Checked) extra.Add("localModel", true);
                if (sessionContext != null)
                    extra.Add("session", sessionContext);
                // A new request consumes the previous turn. A cancellation or
                // transport failure cannot restore an unrelated measurement.
                sessionContext = null;
                saveExperience.Visible = false;
            }
            bool checkoutReview = operation == "trusted-clone" || operation == "trusted-open" || operation == "trusted-accept";
            bool reviewOnly = operation == "trusted-clone" || operation == "trusted-open" && activeReviewUrl != null;
            string requestedReviewUrl = operation == "trusted-clone" ? CanonicalGithubUrl(value)
                : operation == "trusted-accept" ? RecordField(checkout, "url") : null;
            string acceptedCommit = operation == "trusted-accept" ? RecordField(checkout, "commit") : null;
            if (operation == "trusted-open" && reviewOnly) ResetTrustedSelection();
            int requestedReviewGeneration = reviewGeneration;
            if (!execute && page.Field == "url")
            {
                checkout = null;
                ResetTrustedWorkflow();
                description.Text = page.Description;
            }
            if (page.Field == "url") reviewForHome = null;
            active = cancellation;
            RefreshNavigationAvailability();
            browse.Enabled = input.Enabled = run.Enabled = false;
            localModel.Enabled = false;
            executeTrusted.Enabled = acceptCheckout.Enabled = trustedStep.Enabled = trustedRuntime.Enabled = false;
            ShowMemoryControls();
            ShowTaskControls();
            ShowReviewControls();
            cancel.Enabled = operation != "memory-save" && operation != "memory-delete" && operation != "task-save";
            state.Text = execute ? "Đang chuẩn bị bước " + action + "…" : "Đang chạy…";
            state.ForeColor = Ink;
            if (operation != "ask") { report.Clear(); copy.Enabled = false; }
            timing.Text = "";
            progressPhase = progressText = null;
            runningTime.Restart();
            progress.Start();

            bool trustedOperation = operation.StartsWith("trusted-", StringComparison.Ordinal);
            var reply = await Task.Run(() => {
                if (reviewSelection != null) return ReadSelectedCheckout(reviewSelection, cancellation);
                if (trustedOperation && !trustedIntegrity.Verify())
                    return new CoreReply { Status = "blocked", Code = "agent-integrity-mismatch" };
                var result = CoreProcess.Run(node, root, operation,
                    openId == null && overrideOperation == null ? page.Field : null, value, cancellation.Token,
                    extra, execute ? new Func<IDictionary<string, object>, Func<bool>, bool>(
                        (plan, stopped) => trustedIntegrity.Verify() && ApproveTrusted(plan, cancellation, stopped)
                            && trustedIntegrity.Verify()) : null,
                    (phase, count, bytes) => PostProgress(cancellation, phase, count, bytes, action), taskKey: taskKey);
                return trustedOperation && !trustedIntegrity.Verify() ? new CoreReply {
                    Status = "blocked", Code = "agent-integrity-mismatch", Milliseconds = result.Milliseconds
                } : result;
            });
            active = null;
            bool wasCancelled = cancellation.IsCancellationRequested;
            if (reviewSelection != null && wasCancelled) reply = new CoreReply { Status = "cancelled" };
            if (operation == "ask" && wasCancelled && reply.Status != "cancelled")
                reply = new CoreReply { Status = "cancelled", Milliseconds = reply.Milliseconds };
            if (operation == "memory-save" && (reply.Status == "completed" || reply.Code == "lock-release-failed" || reply.Status == "failed"))
            {
                var id = RecordField(arguments, "id");
                var previous = id == null ? null : new Dictionary<string, object> {
                    { "id", id }, { "updatedAt", RecordField(arguments, "revision") }
                };
                var fields = reply.Result as IDictionary<string, object>;
                bool valid = reply.Status == "completed" ? fields != null && fields.Count == 2
                    && ValidMemoryReceipt(fields, previous) : ConfirmedMemoryCommit(reply, previous);
                if (!valid) reply = new CoreReply { Status = "failed", Code = "memory-commit-unverified", Milliseconds = reply.Milliseconds,
                    Display = "Chưa xác nhận được biên nhận lưu. Hãy mở lại danh sách để kiểm tra ghi chú." };
            }
            cancellation.Dispose();
            if (IsDisposed) return reply;
            progress.Stop();
            runningTime.Stop();
            if (closeAfterTask) { Close(); return reply; }
            RefreshNavigationAvailability();
            if (Current != page) return reply;
            if (reviewSelection != null && (reply.Code == "project-changed" || reply.Code == "checkout-mismatch"))
            {
                selectedCheckoutReview = null;
                RenderInput("");
                description.Text = "Checkout đã thay đổi. Chọn lại từ Dự án tin cậy hoặc chọn repository cục bộ để đọc.";
            }
            browse.Enabled = input.Enabled = run.Enabled = true;
            localModel.Enabled = true;
            trustedStep.Enabled = trustedRuntime.Enabled = true;
            if (operation == "ask")
            {
                ReceiveDraftForTurn(reply, requestDraftGeneration, wasCancelled);
                bool sizeRejected = reply.Status == "rejected" && reply.Code == "ask-input-limit" && !reply.ProtocolFault;
                object previousExpiry;
                bool previousActive = previousSession != null && previousSession.TryGetValue("expiresAt", out previousExpiry)
                    && previousExpiry is long && (long)previousExpiry > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
                sessionContext = sizeRejected && previousActive ? previousSession : reply.Status == "cancelled" ? new Dictionary<string, object> {
                    { "phase", "cancelled" }, { "source", "winforms" },
                    { "expiresAt", DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds() }
                } : reply.Session;
                if (!wasCancelled && page == Current && requestedReviewGeneration == reviewGeneration && input.Text.Trim() == value)
                {
                    proposedReviewUrl = ReviewProposal(reply, value);
                    if (reply.FollowUp != null) RenderInput("");
                }
                newTask.Visible = page == Current && !wasCancelled && Array.IndexOf(new[] { "read-budget", "step-budget", "task-state-limit", "model-budget" },
                    RecordField(reply.DecisionTrace, "stopReason")) >= 0;
                input.Focus();
                input.SelectAll();
            }
            var trustedResult = reply.Result as IDictionary<string, object>;
            if (operation == "task-list") ReceiveTaskList(reply);
            if (operation == "memory-list")
            {
                memoryItems.Items.Clear();
                object items;
                if (trustedResult != null && trustedResult.TryGetValue("records", out items) && items is IList)
                    foreach (var item in (IList)items)
                    {
                        var fields = item as IDictionary<string, object>;
                        if (fields != null) memoryItems.Items.Add(new MemoryChoice(fields));
                    }
                if (memoryItems.Items.Count > 0) memoryItems.SelectedIndex = 0;
            }
            object installation = null;
            string installText = trustedResult != null && trustedResult.TryGetValue("installState", out installation)
                ? InstallText(installation as string) : null;
            if (checkoutReview && (wasCancelled || requestedReviewGeneration != reviewGeneration || page != Current))
            {
                reply = new CoreReply { Status = "cancelled", Milliseconds = reply.Milliseconds };
                trustedResult = null;
                if (page != Current) return reply;
            }
            if (checkoutReview && reply.Status == "completed")
            {
                bool valid = MatchesReviewCheckout(trustedResult, openId ?? RecordField(arguments, "id"), requestedReviewUrl)
                    && (operation != "trusted-accept" || acceptedCommit == RecordField(trustedResult, "commit")
                        && RecordField(arguments, "snapshot") == RecordField(trustedResult, "reviewSnapshot"));
                if (!valid)
                {
                    reply = new CoreReply { Status = "rejected", Code = "checkout-mismatch", Milliseconds = reply.Milliseconds };
                    trustedResult = null;
                }
                else if (reviewOnly) trustedResult["checkoutAccepted"] = false;
            }
            if (checkoutReview && reply.Status == "completed")
            {
                if (operation == "trusted-open")
                {
                    string openedUrl = RecordField(trustedResult, "url");
                    if (reviewOnly) activeReviewUrl = openedUrl;
                    RenderInput(openedUrl);
                }
                checkout = trustedResult;
                if (ReviewDirectory(checkout) != null) reviewForHome = checkout;
                object items;
                trustedStep.Items.Clear();
                trustedRuntime.Items.Clear();
                if (checkout != null && checkout.TryGetValue("runtimeOptions", out items) && items is IList)
                    foreach (var item in (IList)items)
                    {
                        var fields = item as IDictionary<string, object>;
                        if (fields != null) trustedRuntime.Items.Add(new RuntimeChoice(fields));
                    }
                if (trustedRuntime.Items.Count > 0) trustedRuntime.SelectedIndex = 0;
                if (checkout != null && checkout.TryGetValue("recommended", out items) && items is IList)
                    foreach (var item in (IList)items) trustedStep.Items.Add(item);
                if (trustedStep.Items.Count != 0)
                    trustedStep.SelectedIndex = trustedStep.Items.Contains("test") ? trustedStep.Items.IndexOf("test")
                        : trustedStep.Items.Contains("build") ? trustedStep.Items.IndexOf("build") : 0;
            }
            object verifiedAction;
            if (execute && reply.Status == "completed" && trustedResult != null
                && trustedResult.TryGetValue("action", out verifiedAction) && Equals(verifiedAction, action))
            {
                object nextEvidence;
                var evidence = trustedResult.TryGetValue("continuation", out nextEvidence) ? nextEvidence as IDictionary<string, object> : null;
                if (!verifyResult || evidence != null)
                {
                    trustedCompleted.Add(action);
                    trustedContinuation = evidence;
                }
                else
                {
                    reply.Status = "partial";
                    reply.Code = "workflow-evidence-unavailable";
                }
            }
            object execution;
            bool skipped = trustedResult != null && trustedResult.TryGetValue("execution", out execution)
                && Equals(execution, "not-spawned");
            bool stoppedWorkflow = reply.Code == "agent-integrity-mismatch" || execute && reply.Status != "completed"
                && (!skipped || reply.Status == "failed" || trustedCompleted.Count > 0
                    || Array.IndexOf(new[] { "workflow-changed", "checkout-mismatch", "runtime-changed", "project-changed",
                        "checkout-review-required", "work-area-changed" }, reply.Code) >= 0);
            if (stoppedWorkflow)
            {
                checkout = null;
                ResetTrustedWorkflow();
            }
            if (page.Field == "url" && checkout != null && trustedRuntime.Items.Count == 0)
                description.Text = "Chưa tìm thấy bộ Node.js kèm npm. Xem cách thêm Node.js portable trong README.";
            ShowTrustedControls();
            ShowReviewControls();
            ShowMemoryControls();
            ShowTaskControls();
            cancel.Enabled = false;
            state.Text = StatusText(reply.Status);
            if (operation == "ask" && (taskDraft != null || memoryDraft != null && !memoryDraft.Experience))
                state.Text = "Bản nháp chưa lưu";
            state.ForeColor = reply.Status == "completed" ? Color.FromArgb(17, 106, 76)
                : reply.Status == "failed" ? Color.FromArgb(148, 46, 39) : Ink;
            timing.Text = String.Format("{0:N0} ms · Tiến trình kết nối Core {1:N1} MiB",
                reply.Milliseconds, reply.PeakRss / (1024.0 * 1024));
            var text = new StringBuilder();
            if (page.Field == "url")
            {
                text.AppendLine("Dự án tin cậy · Mã chạy với quyền Windows của bạn. Job Object không cách ly tệp hay mạng.");
                if (checkout != null)
                {
                    object package;
                    var name = checkout.TryGetValue("packageName", out package) ? package as string : null;
                    text.AppendLine("Package · " + (String.IsNullOrWhiteSpace(name) ? "Chưa rõ tên" : Safe(name)));
                    text.AppendLine("UUID · " + Safe((string)checkout["id"]) + " · commit " + Safe((string)checkout["commit"]));
                    text.AppendLine("Checkout · " + Safe((string)checkout["directory"]));
                }
                if (installText != null) text.AppendLine(installText);
                if (stoppedWorkflow && execute)
                    text.AppendLine("Bằng chứng của phiên cần kiểm tra lại. Các tệp đã tạo hoặc sửa có thể còn trên đĩa.");
                if (checkout != null && checkout.ContainsKey("checkoutAccepted") && Equals(checkout["checkoutAccepted"], false))
                    text.AppendLine("Đọc báo cáo và chấp nhận cây hiện tại trước khi duyệt npm.");
                var plan = TrustedPlan();
                var next = TrustedNext(plan);
                if (plan.Count > 0)
                {
                    text.AppendLine("Mục tiêu · " + trustedStep.SelectedItem + " · Thứ tự " + String.Join(" → ", plan.ToArray()));
                    if (trustedCompleted.Count > 0)
                        text.AppendLine("Đã ghi nhận trong phiên · " + String.Join(", ", trustedCompleted.ToArray()));
                    if (next != null) text.AppendLine("Bước tiếp theo cần duyệt · " + next + " · " + TrustedPurpose(next));
                }
                if (execute && reply.Status == "completed" && trustedCompleted.Contains(action))
                {
                    if (Equals(installation, "current"))
                        text.AppendLine("Đã đối chiếu biên nhận cài đặt. Bước này không chạy lại npm.");
                    else
                        text.AppendLine("Lệnh " + action + " kết thúc với mã thoát 0. Kết quả này chỉ phản ánh mã thoát của lệnh.");
                }
                text.AppendLine();
            }
            if (reply.Code != null)
            {
                if (reply.Display == null) text.AppendLine(ErrorText(reply.Code));
                if (page.Operation != "ask") text.AppendLine("Mã kết quả · " + Safe(reply.Code));
            }
            if (operation == "task-list" && reply.Status == "completed")
            {
                text.AppendLine("Tìm thấy " + trustedResult["total"] + " công việc · Hôm nay " + trustedResult["today"] + " · Quá hạn " + trustedResult["overdue"]);
                if ((int)trustedResult["withheld"] > 0) text.AppendLine("Đã ẩn công việc có dấu hiệu chứa dữ liệu nhạy cảm.");
                foreach (TaskChoice item in taskItems.Items) text.AppendLine(Safe(item.ToString()));
            }
            else if (reply.Display != null)
            {
                foreach (var line in reply.Display.Split('\n')) text.AppendLine(Safe(line.TrimEnd('\r')));
            }
            else if (reply.Result != null)
            {
                if (page.Field == "url" && trustedResult != null) ShowTrustedResult(text, trustedResult);
                else Render(text, reply.Result, "", 0);
                if (text.Length >= 96000)
                {
                    text.Length = 96000;
                    text.AppendLine().AppendLine("Báo cáo đã được rút gọn theo giới hạn hiển thị.");
                }
            }
            if (reply.ExitCode.HasValue && reply.ExitCode.Value != 0)
                text.AppendLine("Chẩn đoán Core · mã thoát " + reply.ExitCode.Value);
            if (reply.ProtocolFault && reply.Code != "invalid-core-response")
                text.AppendLine("Chẩn đoán Core · khung phản hồi không hợp lệ.");
            if (reply.StderrBytes > 0)
                text.AppendLine(String.Format("Chẩn đoán Core · stderr có {0:N0} byte{1}", reply.StderrBytes,
                    reply.WarningCode == null ? "." : " · cảnh báo " + reply.WarningCode + "."));
            if (operation == "ask")
            {
                AppendDecisionTrace(text, reply.DecisionTrace);
                if (reply.Status == "cancelled" && report.Text.StartsWith("Mục tiêu · ")) text.AppendLine(report.Text);
                if (text.Length == 0 || reply.Status == "cancelled") text.AppendLine(StatusText(reply.Status));
                if (homeTurns.Count == 2) homeTurns.RemoveAt(0);
                homeTurns.Add(new KeyValuePair<string, string>(reply.Code == "sensitive-request" ? "Yêu cầu đã được ẩn" : Safe(value),
                    text.ToString().TrimEnd()));
                ShowConversation();
            }
            else
            {
                report.Text = text.ToString();
                copy.Enabled = report.TextLength > 0;
                if (page.Operation == "memory-list")
                {
                    memoryReport = report.Text;
                    memoryStatus = state.Text;
                    memoryStatusColor = state.ForeColor;
                    memoryTiming = timing.Text;
                }
                if (page.Field == "url")
                {
                    trustedReport = report.Text;
                    trustedStatus = state.Text;
                    trustedStatusColor = state.ForeColor;
                    trustedTiming = timing.Text;
                }
            }
            return reply;
        }

        private static void ShowRuntime(StringBuilder text, object value)
        {
            var fields = value as IDictionary<string, object>;
            if (fields == null) return;
            text.AppendLine(String.Format("Node.js {0} · npm {1}", fields["node"], fields["npm"]));
            foreach (var item in (IList)fields["checks"])
            {
                var check = (IDictionary<string, object>)item;
                object declared;
                string component = Equals(check["name"], "node") ? "Node.js" : "npm";
                if (!check.TryGetValue("declared", out declared))
                {
                    text.AppendLine("  " + component + " · dự án chưa khai báo dải phiên bản");
                    continue;
                }
                string status = Equals(check["status"], "matches") ? "khớp khai báo"
                    : Equals(check["status"], "mismatch") ? "ngoài dải khai báo" : "chưa đối chiếu được";
                text.AppendLine("  " + component + " · " + Safe((string)declared) + " · " + status);
            }
            text.AppendLine();
        }

        private static void ShowTrustedResult(StringBuilder text, IDictionary<string, object> result)
        {
            object value;
            if (result.TryGetValue("runtime", out value)) ShowRuntime(text, value);
            if (result.TryGetValue("runtimeOptions", out value) && value is IList && ((IList)value).Count > 0)
            {
                text.AppendLine("Runtime cục bộ và yêu cầu trong package.json");
                foreach (var option in (IList)value) ShowRuntime(text, option);
            }
            if (result.TryGetValue("observation", out value)) text.AppendLine(Safe((string)value)).AppendLine();
            if (result.TryGetValue("suggestion", out value)) text.AppendLine(Safe((string)value)).AppendLine();
            object retained;
            if (result.TryGetValue("outputBytes", out value) && result.TryGetValue("retainedOutputBytes", out retained))
            {
                bool truncated = result.ContainsKey("outputTruncated") && Equals(result["outputTruncated"], true);
                text.AppendLine(String.Format("Nhật ký · Đã nhận {0:N0} byte · Giữ {1:N0} byte{2}",
                    value, retained, truncated ? " · Đã lược phần giữa" : "")).AppendLine();
            }
            foreach (var pair in result)
            {
                switch (pair.Key)
                {
                    case "id":
                    case "runtime":
                    case "runtimeOptions":
                    case "reviewStatus":
                    case "installState":
                    case "steps":
                    case "continuation":
                    case "execution":
                    case "approvalNonce":
                    case "observation":
                    case "suggestion":
                    case "outputBytes":
                    case "retainedOutputBytes":
                    case "outputTruncated":
                        continue;
                    default:
                        Render(text, pair.Value, Caption(pair.Key), 0);
                        break;
                }
            }
        }

        private static string InstallText(string status)
        {
            switch (status)
            {
                case "recorded": return "Agent đã ghi nhận một lần cài thành công. Cây hiện tại sẽ được kiểm trước bước chạy.";
                case "present": return "Đã có node_modules từ trước. Bạn có thể duyệt test để kiểm tra bộ cài hiện tại.";
                case "missing": return "Đã từng cài thành công nhưng hiện thiếu node_modules. Hãy duyệt install để cài lại.";
                case "not-recorded": return "Chưa ghi nhận cài đặt cho checkout này.";
                case "installed": return "Đã cài đặt và ghi nhận dependencies. Xem bước tiếp theo trong kế hoạch.";
                case "current": return "Runtime và dependencies còn khớp lần cài thành công. Đã bỏ qua cài lại.";
                case "unverified": return "npm báo cài thành công. Agent chưa ghi nhận được snapshot sau cài.";
                case "failed": return "Lần cài này gặp lỗi. Xem nhật ký lệnh và gợi ý bên dưới.";
                default: return null;
            }
        }

        private static string ErrorText(string code)
        {
            switch (code)
            {
                case "snapshot-source-entries": return "Cây nguồn có hơn 16.000 mục. Kiểm tra tệp sinh ra bởi build hoặc dùng bản tải mới.";
                case "snapshot-source-bytes": return "Tệp trong cây nguồn vượt tổng 128 MiB. Kiểm tra dữ liệu và tệp sinh ra hoặc dùng bản tải mới.";
                case "snapshot-dependencies-entries": return "node_modules có hơn 48.000 mục. Kiểm tra cây phụ thuộc hoặc chọn dự án nhỏ hơn.";
                case "snapshot-dependencies-bytes": return "Tệp trong node_modules vượt tổng 384 MiB. Kiểm tra cây phụ thuộc hoặc chọn dự án nhỏ hơn.";
                case "snapshot-depth-limit": return "Cây dự án sâu hơn 48 cấp. Kiểm tra cây phụ thuộc lồng nhau và dùng checkout gọn hơn.";
                case "snapshot-time-limit": return "Kiểm tra toàn vẹn vượt 45 giây. Chờ tác vụ đĩa hoàn tất rồi thử lại hoặc chọn dự án nhỏ hơn.";
                case "snapshot-invalid-name": return "Cây dự án có tên tệp chứa ký tự điều khiển. Hãy dùng checkout có tên tệp hợp lệ.";
                case "snapshot-file-type": return "Cây dự án có hardlink hoặc loại tệp ngoài phạm vi. Hãy dùng checkout gồm tệp thông thường.";
                case "project-scope": return "Phát hiện liên kết hoặc thư mục ngoài phạm vi checkout. Hãy mở bản tải có cấu trúc hợp lệ.";
                case "project-changed": return "Nội dung hoặc danh tính checkout thay đổi trong lúc duyệt. Chờ tác vụ đang sửa tệp xong rồi duyệt lại.";
                case "workflow-changed": return "Checkout hoặc runtime đã đổi kể từ bước đã xác minh. Hãy mở lại checkout và duyệt kế hoạch mới.";
                case "workflow-evidence-unavailable": return "Chưa xác minh được kết quả bước vừa chạy. Quy trình đang dừng tại bước này.";
                case "checkout-mismatch": return "Checkout không khớp biên nhận lúc tải. Hãy mở đúng thư mục trong projects hoặc tải bản mới.";
                case "approval-expired": return "Đã hết thời hạn phê duyệt. Hãy mở lại hộp thoại và kiểm tra bước trước khi xác nhận.";
                case "approval-expired-recheck": return "Quyết định đã được nhận. Phê duyệt hết hạn trong lúc kiểm tra lại trước khi chạy.";
                case "approval-required": return "Bước đã dừng vì chưa được bạn xác nhận.";
                case "approval-result-mismatch": return "Kết quả không khớp trạng thái phê duyệt. Quy trình đã dừng.";
                case "agent-integrity-mismatch": return "Tệp trọng yếu của Agent không khớp bản phát hành. Luồng dự án đã dừng trong cửa sổ này.";
                case "checkout-review-required": return "Cây checkout cần được đọc và chấp nhận lại trước khi chạy.";
                case "checkout-postcheck-failed": return "Lệnh báo mã thoát 0. Không xác minh được danh tính checkout hoặc Git HEAD sau khi chạy.";
                case "reserved-project-area": return "Checkout chứa .pa-runtime dành riêng. Hãy giữ dữ liệu cũ và mở một checkout phù hợp.";
                case "work-area-changed": return "Vùng làm việc của Agent đã thay đổi trước khi chạy.";
                case "projects-drive-required": return "Luồng dự án tin cậy cần Agent và thư mục projects trên ổ D cục bộ.";
                case "standard-user-required": return "Hãy mở Agent bằng phiên Windows thông thường để duyệt bước dự án.";
                case "invalid-manifest": return "package.json không hợp lệ. Hãy kiểm tra tệp hoặc tải lại checkout.";
                case "invalid-lockfile": return "package-lock.json không đọc được dưới dạng JSON. Kiểm tra lockfile gốc hoặc tải lại checkout.";
                case "project-unavailable": return "Không đọc được checkout hoặc biên nhận. Kiểm tra thư mục còn tồn tại và quyền truy cập.";
                case "step-unavailable": return "Bước này chưa được hỗ trợ với manifest hoặc cấu hình npm hiện tại.";
                case "npm-unavailable": return "Không tìm thấy npm đi kèm Node.js. Hãy kiểm tra bản cài Node.js.";
                case "runtime-unavailable": return "Không mở hoặc kiểm tra được cặp Node.js và npm đã chọn. Mở lại checkout và chọn bộ runtime cục bộ hợp lệ.";
                case "runtime-mismatch": return "Runtime đã chọn không đáp ứng engines. Hãy chọn cặp Node.js và npm phù hợp.";
                case "runtime-compatibility-unverified": return "Chưa đối chiếu được dải engines khai báo. Kiểm tra manifest và runtime.";
                case "runtime-changed": return "Node.js hoặc npm đã thay đổi sau lúc hiển thị bản duyệt. Hãy kiểm tra lại runtime rồi duyệt bước mới.";
                case "runtime-version-unverified": return "Phiên bản Node.js hoặc npm thực tế chưa khớp bản duyệt. Hãy kiểm tra lại bộ portable hoặc thử runtime của Agent.";
                case "invalid-core-response": return "Không đọc được phản hồi từ Core. Hãy mở lại Agent rồi thử lại.";
                case "install-record-unavailable": return "Không ghi được trạng thái cài. Hãy kiểm tra quyền trong projects rồi duyệt test khi sẵn sàng.";
                case "command-failed": return "Lệnh kết thúc với mã lỗi. Xem mã thoát và dòng lỗi đầu tiên trong nhật ký.";
                case "command-timeout": return "Lệnh vượt thời hạn và đã được dừng.";
                case "core-timeout": return "Tác vụ vượt thời hạn và đã được dừng.";
                case "core-exit": return "Quy trình Core kết thúc với lỗi.";
                case "output-limit": return "Đầu ra vượt giới hạn kích thước.";
                case "output-spam-limit": return "Tổng đầu ra vượt 64 MiB. Tác vụ đã dừng.";
                case "unsupported-runtime": return "Cần Node.js 22 trở lên.";
                case "local-volume-required": return "Hãy chọn checkout trên một ổ cục bộ cố định.";
                case "invalid-request": return "Yêu cầu hoặc ngữ cảnh không hợp lệ. Hãy nhập lại câu hỏi và phạm vi.";
                case "ask-input-limit": return "Yêu cầu vượt giới hạn UTF-8. Hãy chia nhỏ câu hỏi hoặc log.";
                case "frame-input-limit": return "Khung JSON vượt 4096 byte UTF-8. Hãy chia nhỏ nội dung gửi.";
                default: return "Tác vụ chưa trả về kết quả. Hãy kiểm tra đầu vào rồi thử lại.";
            }
        }

        private static string StatusText(string status)
        {
            switch (status)
            {
                case "completed": return "Hoàn thành";
                case "partial": return "Kết quả một phần";
                case "blocked": return "Bị chặn";
                case "rejected": return "Yêu cầu bị từ chối";
                case "clarify": return "Cần làm rõ yêu cầu";
                case "unavailable": return "Dữ liệu chưa có";
                case "cancelled": return "Đã hủy";
                default: return "Lỗi";
            }
        }

        private static string Safe(string value)
        {
            return Regex.Replace(value, @"[\p{Cc}\p{Cf}]", " ");
        }

        private static string Caption(string key)
        {
            switch (key)
            {
                case "missingScripts": return "Script chưa khai báo";
                case "reviewLimits": return "Giới hạn đánh giá";
                case "reviewSnapshot": return "SHA-256 cây làm việc đã đọc";
                case "checkoutAccepted": return "Đã chấp nhận cây làm việc";
                case "cpu": return "CPU";
                case "memory": return "Bộ nhớ";
                case "disk": return "Ổ đĩa";
                case "logicalProcessors": return "Bộ xử lý logic";
                case "utilizationPercent": return "Mức sử dụng (%)";
                case "usedPercent": return "Đã dùng (%)";
                case "totalBytes": return "Tổng dung lượng (byte)";
                case "availableBytes": return "Khả dụng (byte)";
                case "usedBytes": return "Đã dùng (byte)";
                case "processes": return "Tiến trình";
                case "findings": return "Phát hiện";
                case "sampleMs": return "Khoảng lấy mẫu (ms)";
                case "agentVersion": return "Phiên bản Agent";
                case "ollama": return "Ollama cục bộ";
                case "execution": return "Quyền thực thi";
                case "routing": return "Định tuyến";
                case "source": return "Nguồn";
                case "destination": return "Đích dự kiến";
                case "sourceBytes": return "Kích thước (byte)";
                case "url": return "URL GitHub";
                case "commit": return "Commit lúc tải";
                case "directory": return "Thư mục dự án";
                case "snapshot": return "SHA-256 cây hiện tại";
                case "runtimeDigest": return "SHA-256 runtime";
                case "argv": return "Đối số";
                case "executable": return "Chương trình";
                case "script": return "Script trong package.json";
                case "action": return "Bước npm";
                case "exit": return "Mã thoát";
                case "engines": return "Phiên bản khai báo trong engines";
                case "recommended": return "Bước có thể duyệt";
                case "timeoutMs": return "Thời hạn (ms)";
                case "readme": return "README";
                case "output": return "Nhật ký tiến trình · dữ liệu chưa xác minh";
                case "suggestion": return "Gợi ý";
                case "impact": return "Tác động";
                case "blockedReasons": return "Lý do chặn";
                case "status": return "Trạng thái";
                case "diagnostics": return "Số đo";
                case "measurements": return "Kết quả đo";
                case "elapsedMs": return "Thời gian (ms)";
                case "nodePeakRssBytes": return "Peak RSS của Core (byte)";
                default: return Regex.Replace(Safe(key), "([a-z])([A-Z])", "$1 $2");
            }
        }

        private static void Render(StringBuilder text, object value, string label, int depth)
        {
            if (text.Length >= 96000) return;
            var indent = new string(' ', Math.Max(0, depth - 1) * 3);
            var fields = value as IDictionary<string, object>;
            var items = value as IList;
            if (fields != null || items != null)
            {
                if (label.Length != 0) text.AppendLine(indent + label);
                if (fields != null)
                    foreach (var pair in fields) Render(text, pair.Value, Caption(pair.Key), depth + 1);
                else if (items.Count == 0) text.AppendLine(indent + "   (trống)");
                else foreach (var item in items) Render(text, item, "•", depth + 1);
            }
            else if ((label == "Nhật ký lệnh" || label == "README") && value is string)
            {
                text.AppendLine(indent + label);
                foreach (var line in ((string)value).Split('\n')) text.AppendLine(indent + "  " + Safe(line));
            }
            else text.AppendLine(indent + label + "  ·  " + (value == null ? "Chưa xác định" : Safe(value is double ? ((double)value).ToString("N2") : value is decimal ? ((decimal)value).ToString("N2") : value.ToString())));
        }
    }

    public sealed partial class AgentWindow
    {
        private static readonly Page Overview = new Page("overview", "Chẩn đoán thông minh", "Đo tài nguyên theo yêu cầu và mở công cụ cần dùng.");
        private static readonly Page Capacity = new Page("capacity", "Dung lượng", "Chọn một ổ cố định hoặc thư mục cục bộ. Bắt đầu với phạm vi nhỏ để xem kết quả đầy đủ hơn.");
        private static readonly Page Tools = new Page("tools", "Công cụ khác", "");
        private static readonly string[] SidebarOperations = { "overview", "optimizer", "cleaner", "capacity", "tools" };
        private readonly Panel pageHost = new Panel { Dock = DockStyle.Fill };
        private readonly Panel workspace = new Panel { Dock = DockStyle.Fill };
        private readonly TableLayoutPanel content = new TableLayoutPanel(), selection = new TableLayoutPanel();
        private readonly FlowLayoutPanel actions = new FlowLayoutPanel(), routineSettings = new FlowLayoutPanel(), routineActions = new FlowLayoutPanel();
        private readonly FlowLayoutPanel pageLinks = new FlowLayoutPanel { Dock = DockStyle.Top, AutoSize = true,
            Padding = new Padding(24, 12, 12, 2), Visible = false };
        private readonly List<Button> navigationLinks = new List<Button>();
        private readonly Dictionary<string, Panel> hubs = new Dictionary<string, Panel>(StringComparer.Ordinal);
        private readonly Button refreshResources = new Button(), cancelResources = new Button();
        private readonly TextBox diagnosticReport = new TextBox();
        private readonly Label cpuValue = new Label(), ramValue = new Label(), cpuNote = new Label(), ramNote = new Label(), resourceState = new Label();
        private readonly Label diskValue = new Label(), diskNote = new Label();
        private readonly ComboBox capacityDrive = new ComboBox();
        private readonly TextBox capacityPath = new TextBox(), capacityThreshold = new TextBox(), capacityReport = new TextBox();
        private readonly Button capacityBrowse = new Button(), capacityScanFiles = new Button(),
            capacityMeasureVolume = new Button(), capacityCancel = new Button();
        private readonly StoragePage storagePage = new StoragePage();
        private readonly object storageGate = new object();
        private readonly CancellationTokenSource storageLifetime = new CancellationTokenSource();
        private StorageScanBridge storageWorker;
        private bool storagePreparing, storageClosed, storageClosePending;
        private Task storagePreparation;
        private readonly Label capacityState = new Label(), capacityScope = new Label();
        private Page Current { get; set; }
        private bool syncingNavigation;

        private static Page FindPage(string operation)
        {
            switch (operation)
            {
                case "overview": return Overview;
                case "capacity": return Capacity;
                case "tools": return Tools;
                default: return Array.Find(Pages, page => page.Operation == operation);
            }
        }

        private static string SidebarOperation(Page page)
        {
            return page.Section ?? (Array.IndexOf(SidebarOperations, page.Operation) >= 0 ? page.Operation : "tools");
        }

        private bool NavigationAvailable
        {
            get { return !IsDisposed && !Disposing && !routineClosing && !closeAfterTask && !RoutineBusy; }
        }

        private void RefreshNavigationAvailability()
        {
            if (IsDisposed || Disposing) return;
            var enabled = NavigationAvailable;
            nav.Enabled = refreshResources.Enabled = capacityMeasureVolume.Enabled = enabled;
            capacityScanFiles.Enabled = enabled && Current == Capacity && storageWorker != null;
            foreach (var link in navigationLinks) link.Enabled = enabled;
        }

        private static bool HasCoreForm(Page page)
        {
            return page != null && page != Overview && page != Capacity && page != Tools
                && page.Operation != "optimizer" && page.Operation != "cleaner" && page.Operation != "automation";
        }

        private void InitializeNavigation()
        {
            pageHost.Controls.Add(workspace);
            pageHost.Controls.Add(pageLinks);
            workspace.Controls.Add(content);
            Controls.Add(pageHost);
            AddPageLink("optimizer", "← Tối ưu máy tính");
            AddPageLink("capacity", "← Dung lượng");
            AddPageLink("tools", "← Công cụ khác");
            foreach (var id in new[] { "diagnose", "processes", "checkup" }) AddPageLink(id, FindPage(id).Title);

            nav.SelectedIndexChanged += delegate {
                if (!syncingNavigation && !OpenSidebarSelection()) SyncSidebar();
            };
            nav.MouseClick += delegate(object sender, MouseEventArgs e) {
                if (e.Button == MouseButtons.Left && nav.IndexFromPoint(e.Location) == nav.SelectedIndex) OpenSidebarSelection();
            };
            nav.KeyDown += delegate(object sender, KeyEventArgs e) {
                if (e.KeyCode != Keys.Enter) return;
                OpenSidebarSelection();
                e.SuppressKeyPress = true;
            };
        }

        private bool OpenSidebarSelection()
        {
            var page = nav.SelectedItem as Page;
            return page != null && NavigateTo(page.Operation);
        }

        private void SyncSidebar()
        {
            syncingNavigation = true;
            try { nav.SelectedIndex = Current == null ? -1 : Array.IndexOf(SidebarOperations, SidebarOperation(Current)); }
            finally { syncingNavigation = false; }
        }

        private bool NavigateTo(string operation, bool fromDraft = false)
        {
            // The draft editor owns an existing foreground turn while moving from Ask to its form.
            bool draftTransition = fromDraft && foregroundIntent && active == null && modalDepth == 0 && !routineClosing
                && !closeAfterTask && Current != null && Current.Operation == "ask" && (operation == "memory-list" || operation == "task-list");
            if (!NavigationAvailable && !draftTransition) return false;
            var target = FindPage(operation);
            if (target == null) return false;
            if (Current == target) return true;

            var previous = Current;
            if (previous == Overview || previous == Capacity) diagnosticGeneration++;
            if (previous != null && previous.Field == "url") reviewFromLegacyAsk = false;
            if (selectedCheckoutReview != null) selections.Remove("repository-review");
            selectedCheckoutReview = null;
            Current = target;
            SyncSidebar();
            pageHost.SuspendLayout();
            try
            {
                if (previous != null && previous.Operation == "cleaner") cleaner.LeavePage();
                if (previous != null && previous.Operation == "optimizer") optimizer.LeavePage();
                ClearDraft();
                proposedReviewUrl = prefilledReviewQuestion = null;
                newTask.Visible = false;
                if (target.Field != "url")
                {
                    activeReviewUrl = null;
                    reviewForHome = null;
                    reviewGeneration++;
                }
                DisplayPage(target);
            }
            finally { pageHost.ResumeLayout(true); }
            RefreshNavigationAvailability();
            EnterPage(target);
            return true;
        }

        private void DisplayPage(Page page)
        {
            Control view = content;
            if (page.Operation == "cleaner")
            {
                if (cleaner == null)
                {
                    cleaner = new CleanerPage(new CleanerWindows(root), RunOptimizer, CancelOptimizer);
                    workspace.Controls.Add(cleaner);
                }
                view = cleaner;
            }
            else if (page.Operation == "optimizer")
            {
                if (optimizer == null)
                {
                    optimizer = new OptimizerPage(this, RunOptimizer, ReadOptimizer, CancelOptimizer);
                    workspace.Controls.Add(optimizer);
                }
                view = optimizer;
            }
            else if (page == Overview || page == Capacity || page == Tools)
            {
                Panel hub;
                if (!hubs.TryGetValue(page.Operation, out hub))
                {
                    hub = BuildHub(page);
                    hubs.Add(page.Operation, hub);
                    workspace.Controls.Add(hub);
                }
                view = hub;
            }
            else
            {
                content.Visible = true;
                ShowPage(selection);
                bool automation = page.Operation == "automation";
                routineSettings.Visible = routineActions.Visible = routineReport.Visible = automation;
                actions.Visible = report.Visible = copy.Visible = !automation;
            }
            bool showLinks = false;
            foreach (Button link in pageLinks.Controls)
            {
                var id = (string)link.Tag;
                bool visible = page.Operation == "optimizer" ? FindPage(id).Section == "optimizer"
                    : page.Operation != SidebarOperation(page) && id == SidebarOperation(page);
                link.Visible = visible;
                showLinks |= visible;
            }
            pageLinks.Visible = showLinks;
            AcceptButton = HasCoreForm(page) ? run : null;
            foreach (Control child in workspace.Controls) child.Visible = child == view;
            view.BringToFront();
        }

        private async void EnterPage(Page page)
        {
            if (page.Operation == "automation") RefreshRoutineUi();
            else if (page.Operation == "task-list" && !openingTaskDraft)
                await RunForeground(async () => { if (Current == page) await LoadTasks(); });
        }

        private Button Link(string operation, string label = null)
        {
            var button = new Button { Tag = operation };
            SetButton(button, label ?? FindPage(operation).Title, false);
            button.Click += delegate {
                if (operation == "diagnose" || operation == "processes" || operation == "checkup")
                {
                    if (!NavigateTo("overview")) return;
                    resourceState.Text = "Chọn phép đo để xem mẫu mới. Báo cáo hiện có, nếu có, thuộc lượt đo trước.";
                    foreach (var target in navigationLinks)
                        if (target != button && Equals(target.Tag, operation) && target.Parent != null && target.Visible)
                        {
                            var destination = target;
                            BeginInvoke((Action)(() => {
                                if (!CanDispatch || Current != Overview || !NavigationAvailable || !destination.CanSelect) return;
                                hubs["overview"].ScrollControlIntoView(destination);
                                destination.Select();
                            }));
                            break;
                        }
                }
                else NavigateTo(operation);
            };
            navigationLinks.Add(button);
            return button;
        }

        private void AddPageLink(string operation, string text)
        {
            var link = Link(operation, text);
            link.Margin = new Padding(0, 0, 8, 4);
            pageLinks.Controls.Add(link);
        }

        private static Label HubLabel(string text, int size = 10, bool bold = false)
        {
            var label = new Label { Text = text, AutoSize = true, Dock = DockStyle.Top,
                ForeColor = bold ? Ink : Muted, Font = new Font("Segoe UI", size, bold ? FontStyle.Bold : FontStyle.Regular) };
            var font = label.Font;
            label.Disposed += delegate { font.Dispose(); };
            return label;
        }

        private static TableLayoutPanel HubGrid(int columns, Padding padding)
        {
            var grid = new TableLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Dock = DockStyle.Top, ColumnCount = columns, Padding = padding, Margin = Padding.Empty };
            for (var i = 0; i < columns; i++) grid.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f / columns));
            return grid;
        }

        private static void HubHeading(TableLayoutPanel grid, string text)
        {
            var label = HubLabel(text, 13, true);
            label.Margin = new Padding(0, 18, 0, 8);
            grid.Controls.Add(label);
        }

        private Panel BuildHub(Page page)
        {
            var panel = new Panel { Dock = DockStyle.Fill, AutoScroll = true, AccessibleName = page.Title };
            var grid = HubGrid(1, new Padding(28, 23, 28, 18));
            grid.Controls.Add(HubLabel(page.Title, 26, true));
            if (page.Description.Length > 0) grid.Controls.Add(HubLabel(page.Description));
            if (page == Overview) BuildOverview(grid);
            else if (page == Capacity)
            {
                BuildCapacity(grid);
            }
            else
            {
                ToolGroup(grid, "Cá nhân", "memory-list", "knowledge", "task-list");
                ToolGroup(grid, "Windows", "apps", "startup");
                ToolGroup(grid, "GitHub", "repository-review", "repository-plan", "trusted-clone");
                ToolGroup(grid, "Nâng cao", "automation", "file-backup", "status");
            }
            panel.Controls.Add(grid);
            return panel;
        }

        private void BuildCapacity(TableLayoutPanel grid)
        {
            HubHeading(grid, "Phạm vi do bạn chọn");
            var scope = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, WrapContents = true };
            scope.Controls.Add(HubLabel("Ổ cố định:"));
            capacityDrive.DropDownStyle = ComboBoxStyle.DropDownList;
            capacityDrive.Width = 110;
            capacityDrive.AccessibleName = "Chọn ổ cố định";
            try
            {
                foreach (var drive in DriveInfo.GetDrives())
                    if (drive.DriveType == DriveType.Fixed && Regex.IsMatch(drive.Name, @"^[A-Z]:\\$", RegexOptions.IgnoreCase))
                        capacityDrive.Items.Add(drive.Name.Substring(0, 2).ToUpperInvariant());
            }
            catch (IOException) { /* Core checks drive type again before a read. */ }
            catch (UnauthorizedAccessException) { /* A missing list cannot authorize a read. */ }
            capacityDrive.SelectedIndexChanged += delegate { capacityPath.Text = ""; RefreshCapacityScope(); };
            scope.Controls.Add(capacityDrive);
            SetButton(capacityBrowse, "Chọn thư mục…", false);
            capacityBrowse.Click += delegate {
                if (!NavigationAvailable || Current != Capacity) return;
                using (var dialog = new FolderBrowserDialog { Description = "Chọn thư mục cục bộ để quét" })
                    if (DuringModal(() => dialog.ShowDialog(this)) == DialogResult.OK) capacityPath.Text = dialog.SelectedPath;
            };
            scope.Controls.Add(capacityBrowse);
            grid.Controls.Add(scope);

            capacityPath.Width = 420;
            capacityPath.AccessibleName = "Thư mục đã chọn, để trống để dùng gốc ổ";
            capacityPath.TextChanged += delegate { RefreshCapacityScope(); };
            grid.Controls.Add(capacityPath);
            var threshold = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, WrapContents = true };
            threshold.Controls.Add(HubLabel("Tệp lớn hơn (GB thập phân):"));
            capacityThreshold.Width = 95;
            capacityThreshold.AccessibleName = "Ngưỡng GB thập phân, để trống để xem top mặc định";
            capacityThreshold.TextChanged += delegate { RefreshCapacityScope(); };
            threshold.Controls.Add(capacityThreshold);
            threshold.Controls.Add(HubLabel("Để trống để xem top mặc định; chỉ áp dụng cho tệp."));
            grid.Controls.Add(threshold);
            capacityScope.AutoSize = true;
            capacityScope.ForeColor = Muted;
            capacityScope.Text = "Chưa chọn ổ.";
            grid.Controls.Add(capacityScope);

            var actions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, WrapContents = true };
            SetButton(capacityMeasureVolume, "Đo dung lượng ổ", false);
            SetButton(capacityScanFiles, "Quét phạm vi", true);
            capacityScanFiles.Enabled = false;
            SetButton(capacityCancel, "Hủy", false);
            capacityCancel.Enabled = false;
            capacityMeasureVolume.Click += async delegate { await MeasureCapacityVolume(); };
            capacityScanFiles.Click += async delegate { await RunStorage(); };
            capacityCancel.Click += delegate { CancelOptimizer(); };
            actions.Controls.Add(capacityMeasureVolume);
            actions.Controls.Add(capacityScanFiles);
            actions.Controls.Add(capacityCancel);
            grid.Controls.Add(actions);
            capacityState.AutoSize = true;
            capacityState.ForeColor = Muted;
            capacityState.Text = storagePreparationMessage;
            grid.Controls.Add(capacityState);
            capacityReport.Multiline = true;
            capacityReport.ReadOnly = true;
            capacityReport.ScrollBars = ScrollBars.Vertical;
            capacityReport.Dock = DockStyle.Top;
            capacityReport.Height = 62;
            capacityReport.Visible = false;
            capacityReport.BackColor = Color.White;
            capacityReport.AccessibleName = "Số đo dung lượng ổ";
            grid.Controls.Add(capacityReport);
            storagePage.ScopeChosen += path => {
                if (Current != Capacity) return;
                string drive = path.Substring(0, 2).ToUpperInvariant();
                if (!capacityDrive.Items.Contains(drive)) return;
                capacityDrive.SelectedItem = drive;
                capacityPath.Text = path;
            };
            grid.Controls.Add(storagePage);
            grid.Controls.Add(Link("overview", "← Chẩn đoán thông minh"));
        }

        private void RefreshCapacityScope()
        {
            var drive = capacityDrive.SelectedItem as string;
            capacityScope.Text = drive == null ? "Chưa chọn ổ." : "Lựa chọn: " + drive + (capacityPath.Text.Length > 0 ? " · " + capacityPath.Text : " · gốc ổ")
                + (capacityThreshold.Text.Trim().Length > 0 ? " · lớn hơn " + capacityThreshold.Text.Trim() + " GB" : " · top mặc định");
            if (diagnosticRun != null && Current == Capacity)
                capacityScope.Text += "\nLượt đang chạy: " + diagnosticRun.ScopeSnapshot;
        }

        private void StartStoragePreparation()
        {
            if (storagePreparing) return;
            storagePreparing = true;
            storagePreparation = StorageScanBridge.PrepareAsync(trustedIntegrity, storageLifetime.Token).ContinueWith(task => {
                var prepared = task.Status == TaskStatus.RanToCompletion ? task.Result : null;
                var error = task.IsFaulted ? task.Exception.GetBaseException() : null;
                lock (storageGate)
                {
                    if (storageClosed)
                    {
                        if (prepared != null) DisposeStorageWorker(prepared);
                        storageLifetime.Dispose();
                        return;
                    }
                    storageWorker = prepared;
                }
                try
                {
                    BeginInvoke((Action)(() => {
                        if (!CanDispatch || IsDisposed) return;
                        string message = prepared != null ? "Chọn phạm vi rồi bấm Quét."
                            : error != null && error.Message == "storage-cleanup-unverified"
                                ? "Chưa xác minh thu hồi quá trình chuẩn bị."
                                : error != null && error.Message == "storage-scratch-cleanup-unverified"
                                    ? "Chuẩn bị chưa thành công. Một số tệp tạm được giữ lại."
                                    : "Chưa chuẩn bị được trình quét dung lượng.";
                        storagePreparationMessage = message;
                        if (diagnosticRun == null) capacityState.Text = message;
                        RefreshNavigationAvailability();
                    }));
                }
                catch (InvalidOperationException) { }
            }, TaskScheduler.Default);
        }

        private string storagePreparationMessage = "Đang chuẩn bị trình quét…";

        private static void DisposeStorageWorker(StorageScanBridge worker)
        {
            worker.Dispose();
            if (worker.CleanupStatus != "cleaned")
                Trace.TraceWarning("Storage session: " + worker.CleanupStatus);
        }

        private void CloseStorage()
        {
            StorageScanBridge prepared;
            lock (storageGate)
            {
                if (storageClosed) return;
                storageClosed = true;
                storageLifetime.Cancel();
                prepared = storageWorker;
                storageWorker = null;
                if (storagePreparation == null || storagePreparation.IsCompleted) storageLifetime.Dispose();
            }
            if (prepared != null) DisposeStorageWorker(prepared);
        }

        private Task RunStorage()
        {
            var worker = storageWorker;
            if (Current != Capacity || !NavigationAvailable || worker == null) return Task.FromResult(0);
            string drive = capacityDrive.SelectedItem as string;
            if (drive == null)
            {
                capacityState.Text = "Hãy chọn ổ cố định trước khi quét.";
                capacityDrive.Focus();
                return Task.FromResult(0);
            }
            string path = capacityPath.Text.Length == 0 ? drive + "\\" : capacityPath.Text;
            string invalid = StoragePolicy.RootError(path);
            if (invalid != null || !path.StartsWith(drive + "\\", StringComparison.OrdinalIgnoreCase))
            {
                capacityState.Text = invalid == "sensitive-scope" ? StoragePage.Reason(invalid)
                    : "Chọn thư mục tuyệt đối trong ổ đang chọn.";
                capacityPath.Focus();
                return Task.FromResult(0);
            }
            string threshold;
            if (!StorageScanContract.TryThreshold(capacityThreshold.Text, CultureInfo.CurrentCulture, out threshold))
            {
                capacityState.Text = "Nhập ngưỡng GB không âm, đổi chính xác thành byte nguyên.";
                capacityThreshold.Focus();
                return Task.FromResult(0);
            }
            string snapshot = path + (threshold == null ? "" : " · > " + threshold + " byte logic");
            return RunOptimizer(async token => {
                var turn = new DiagnosticRun(++diagnosticSequence, ++diagnosticGeneration, "storage-scan", snapshot);
                diagnosticRun = turn;
                try
                {
                    byte[] request = StorageScanContract.EncodeRequest(path, threshold, Guid.NewGuid().ToString("N"), checked((int)turn.Generation));
                    if (request.Length > StorageScanContract.RequestLimit - 4)
                    {
                        capacityState.Text = "Đường dẫn vượt giới hạn dữ liệu của lượt quét.";
                        return;
                    }
                    RefreshCapacityScope();
                    RefreshDiagnosticProgress(turn);
                    progress.Start();
                    var lifecycle = new StorageScanBridge.Lifecycle();
                    var reply = await Task.Run(() => worker.Run(request, token, visited => {
                        if (token.IsCancellationRequested || IsDisposed) return;
                        BeginInvoke((Action)(() => {
                            PresentStorageProgress(turn, token, visited);
                        }));
                    }, lifecycle));
                    if (reply.Code == "cleanup-unverified")
                    {
                        routineDrainFault = true;
                        capacityState.Text = "Chưa xác minh thu hồi tác vụ. Đang chờ callback kết thúc…";
                        try { await lifecycle.HostCompletion; }
                        catch (Exception) { /* The cleanup fault remains latched. */ }
                    }
                    turn.FinishedAtUtc = DateTime.UtcNow;
                    var gateReply = new CoreReply { Code = reply.Code == "cleanup-unverified" ? "routine-cleanup-unverified" : reply.Code };
                    if (!CanPresentDiagnostic(turn, Capacity, gateReply, token)) return;
                    var report = reply.Report;
                    string status = report == null ? null : (string)report["status"];
                    if (status == "completed" || status == "partial")
                    {
                        storagePage.Present(report);
                        turn.State = status;
                        capacityState.Text = status == "partial" ? "Kết quả một phần"
                            : "Hoàn tất trong phạm vi đã xác minh.";
                    }
                    else
                    {
                        turn.State = "failed";
                        string code = reply.Code;
                        var limitations = report == null ? null : report["limitations"] as IList;
                        if (limitations != null && limitations.Count > 0) code = limitations[0] as string;
                        capacityState.Text = StoragePage.Reason(code) + ". Nếu đang có bảng, đó là kết quả của lượt trước.";
                    }
                }
                finally
                {
                    progress.Stop();
                    if (Object.ReferenceEquals(diagnosticRun, turn)) diagnosticRun = null;
                    RefreshCapacityScope();
                }
            });
        }

        private Task MeasureCapacityVolume()
        {
            if (Current != Capacity || !NavigationAvailable) return Task.FromResult(0);
            string drive = capacityDrive.SelectedItem as string;
            if (drive == null || !Regex.IsMatch(drive, @"^[A-Z]:$"))
            {
                capacityState.Text = "Hãy chọn ổ cố định trước khi đo.";
                capacityDrive.Focus();
                return Task.FromResult(0);
            }
            return RunOptimizer(async token => {
                var turn = new DiagnosticRun(++diagnosticSequence, ++diagnosticGeneration, "volume", drive);
                diagnosticRun = turn;
                RefreshCapacityScope();
                RefreshDiagnosticProgress(turn);
                progress.Start();
                try
                {
                    var reply = await Task.Run(() => trustedIntegrity.Verify()
                        ? CoreProcess.Run(node, root, "volume", "drive", drive, token, verifyDiagnosticDrain: true)
                        : new CoreReply { Status = "blocked", Code = "agent-integrity-mismatch" });
                    turn.FinishedAtUtc = DateTime.UtcNow;
                    if (!CanPresentDiagnostic(turn, Capacity, reply, token)) return;
                    var result = reply.Result as IDictionary<string, object>;
                    if (reply.Status != "completed" || result == null)
                    {
                        capacityState.Text = DiagnosticFailure(reply, drive);
                        return;
                    }
                    var total = OptimizerPage.Number(result, "totalBytes");
                    var free = OptimizerPage.Number(result, "freeBytes");
                    var used = OptimizerPage.Number(result, "usedBytes");
                    DateTime measuredAt;
                    if (!Equals(result.ContainsKey("kind") ? result["kind"] : null, "pc-volume")
                        || !Equals(result.ContainsKey("status") ? result["status"] : null, "completed")
                        || !Equals(result.ContainsKey("driveType") ? result["driveType"] : null, "fixed")
                        || !Equals(result.ContainsKey("drive") ? result["drive"] : null, drive)
                        || !total.HasValue || total <= 0 || !free.HasValue || free < 0 || free > total
                        || !used.HasValue || Math.Abs(used.Value - (total.Value - free.Value)) > 0.5
                        || !ReadSampleTime(result, "measuredAt", out measuredAt))
                    { capacityState.Text = "Số đo ổ chưa được xác minh."; return; }
                    diskValue.Text = (free.Value / 1000000000d).ToString("N0") + " GB";
                    diskNote.Text = drive + " · trống / tổng " + (free.Value / 1000000000d).ToString("N1") + " / "
                        + (total.Value / 1000000000d).ToString("N1") + " GB";
                    diskNote.Text += "\r\nMẫu: " + FormatSampleTime(measuredAt);
                    capacityReport.Text = diskNote.Text;
                    capacityReport.Visible = true;
                    turn.State = "completed";
                    capacityState.Text = "Đã đo xong " + drive;
                }
                finally
                {
                    progress.Stop();
                    if (Object.ReferenceEquals(diagnosticRun, turn)) diagnosticRun = null;
                    RefreshCapacityScope();
                }
            });
        }

        private void ToolGroup(TableLayoutPanel grid, string title, params string[] operations)
        {
            HubHeading(grid, title);
            var group = new FlowLayoutPanel { AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Dock = DockStyle.Top, Margin = Padding.Empty };
            foreach (var operation in operations)
            {
                var link = Link(operation);
                link.AccessibleDescription = FindPage(operation).Description;
                link.Margin = new Padding(0, 0, 8, 6);
                group.Controls.Add(link);
            }
            grid.Controls.Add(group);
        }

        private TableLayoutPanel LinkCard(string operation, string name, string guide)
        {
            var card = HubGrid(1, new Padding(12));
            card.Dock = DockStyle.Fill;
            card.Margin = new Padding(0, 0, 10, 10);
            card.BackColor = Color.White;
            var button = Link(operation, name);
            button.Dock = DockStyle.Top;
            button.AutoSize = false;
            button.Height = 40;
            button.MinimumSize = Size.Empty;
            button.Margin = new Padding(0, 0, 0, 6);
            button.TextAlign = ContentAlignment.MiddleLeft;
            button.AccessibleDescription = guide;
            card.Controls.Add(button);
            card.Controls.Add(HubLabel(guide));
            return card;
        }

        private static TableLayoutPanel ResourceCard(string name, Label value, Label note)
        {
            var card = HubGrid(1, new Padding(14, 12, 12, 12));
            card.BackColor = Color.White;
            card.Margin = new Padding(0, 0, 10, 0);
            card.Controls.Add(HubLabel(name, 11, true));
            value.AutoSize = note.AutoSize = true;
            value.Dock = note.Dock = DockStyle.Top;
            value.AccessibleName = name + " · giá trị";
            var font = new Font("Segoe UI", 21, FontStyle.Bold);
            value.Font = font;
            value.Disposed += delegate { font.Dispose(); };
            value.Text = "—";
            note.ForeColor = Muted;
            note.Text = "Chưa đo";
            card.Controls.Add(value);
            card.Controls.Add(note);
            return card;
        }

        private void BuildOverview(TableLayoutPanel grid)
        {
            HubHeading(grid, "Tài nguyên máy tính");
            var cards = HubGrid(3, Padding.Empty);
            cards.Controls.Add(ResourceCard("CPU toàn máy", cpuValue, cpuNote));
            cards.Controls.Add(ResourceCard("RAM vật lý", ramValue, ramNote));
            cards.Controls.Add(ResourceCard("Dung lượng", diskValue, diskNote));
            diskNote.Text = "Chọn ổ trong Dung lượng";
            grid.Controls.Add(cards);
            var refreshRow = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, Margin = new Padding(0, 10, 0, 0) };
            SetButton(refreshResources, "Đo CPU và RAM", true);
            refreshResources.Click += async delegate { await RefreshOverview(); };
            SetButton(cancelResources, "Hủy", false);
            cancelResources.Enabled = false;
            cancelResources.Click += delegate { resourceState.Text = "Đang hủy…"; CancelOptimizer(); };
            resourceState.AutoSize = true;
            resourceState.ForeColor = Muted;
            resourceState.Margin = new Padding(0, 7, 0, 0);
            resourceState.AccessibleName = "Trạng thái đo";
            refreshRow.Controls.Add(refreshResources);
            refreshRow.Controls.Add(cancelResources);
            refreshRow.Controls.Add(resourceState);
            grid.Controls.Add(refreshRow);

            HubHeading(grid, "Báo cáo chẩn đoán");
            var diagnostics = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, WrapContents = true };
            foreach (var item in new[] { new[] { "diagnose", "CPU và RAM" },
                new[] { "processes", "Xem tiến trình" }, new[] { "checkup", "Chẩn đoán tổng hợp" } })
            {
                var operation = item[0];
                var button = new Button { Tag = operation };
                SetButton(button, item[1], false);
                button.Click += async delegate { await RunDiagnostic(operation); };
                diagnostics.Controls.Add(button);
                navigationLinks.Add(button);
            }
            grid.Controls.Add(diagnostics);
            diagnosticReport.Multiline = true;
            diagnosticReport.ReadOnly = true;
            diagnosticReport.ScrollBars = ScrollBars.Vertical;
            diagnosticReport.BackColor = Color.White;
            diagnosticReport.Dock = DockStyle.Top;
            diagnosticReport.Height = 165;
            diagnosticReport.AccessibleName = "Báo cáo chẩn đoán";
            diagnosticReport.Text = "Chọn một phép đo để xem dữ liệu và giới hạn.";
            grid.Controls.Add(diagnosticReport);

            HubHeading(grid, "Công cụ");
            var shortcuts = HubGrid(3, Padding.Empty);
            shortcuts.Controls.Add(LinkCard("cleaner", "Dọn rác", "Xem các tệp tạm đủ điều kiện dọn."));
            shortcuts.Controls.Add(LinkCard("optimizer", "Tối ưu ứng dụng", "Xem ứng dụng đang dùng CPU và RAM."));
            shortcuts.Controls.Add(LinkCard("capacity", "Quản lý dung lượng", "Tìm tệp hoặc thư mục chiếm chỗ."));
            grid.Controls.Add(shortcuts);
            ToolGroup(grid, "Cá nhân", "memory-list", "task-list");
        }

        private Task RefreshOverview()
        {
            return RunDiagnostic("diagnose");
        }

        private void RefreshDiagnosticProgress(DiagnosticRun owner)
        {
            if (!CanDispatch || !Object.ReferenceEquals(diagnosticRun, owner)) return;
            string source = owner.ScopeSnapshot;
            if (String.IsNullOrEmpty(source))
                source = owner.Operation == "processes" ? "tiến trình" : owner.Operation == "checkup" ? "tổng hợp" : "CPU và RAM";
            string message = owner.State == "cancelling" ? "Đang hủy và thu hồi phép đo"
                : "Đang đo " + source + " · " + owner.Elapsed.Elapsed.TotalSeconds.ToString("N0") + " giây";
            if (Current == Overview) resourceState.Text = message + "…";
            else if (Current == Capacity) capacityState.Text = message + "…";
        }

        private void PresentStorageProgress(DiagnosticRun turn, CancellationToken token, int visited)
        {
            if (!CanDispatch || routineClosing || routineDrainFault || Current != Capacity
                || !Object.ReferenceEquals(diagnosticRun, turn) || turn.Generation != diagnosticGeneration
                || token.IsCancellationRequested || visited <= turn.LastStorageProgress) return;
            turn.LastStorageProgress = visited;
            capacityState.Text = "Đang quét " + turn.ScopeSnapshot + " · " + visited.ToString("N0") + " mục";
        }

        private bool CanPresentDiagnostic(DiagnosticRun owner, Page page, CoreReply reply, CancellationToken token)
        {
            // This continuation runs on the UI thread. It commits validated results atomically with respect to Cancel.
            if (reply.Code == "routine-cleanup-unverified")
            {
                routineDrainFault = true;
                StopRoutine(false);
                owner.State = "failed";
                if (CanDispatch && Current == page && Object.ReferenceEquals(owner, diagnosticRun))
                    (page == Overview ? resourceState : capacityState).Text = "Chưa xác minh thu hồi Core. Hãy đóng Agent.";
                return false;
            }
            if (!CanDispatch || Current != page || closeAfterTask || !Object.ReferenceEquals(owner, diagnosticRun)) return false;
            if (!token.IsCancellationRequested && owner.Generation == diagnosticGeneration) return true;
            owner.State = "cancelled";
            (page == Overview ? resourceState : capacityState).Text = "Đã hủy. Báo cáo cũ, nếu có, thuộc lượt trước.";
            return false;
        }

        private static string DiagnosticFailure(CoreReply reply, string scope)
        {
            string code = reply.Code ?? reply.Status;
            string reason = code == "core-timeout" ? "Hết thời gian đo"
                : code == "output-limit" ? "Kết quả vượt giới hạn"
                : code == "access-denied" || code == "directory-unavailable" ? "Không đọc được phạm vi"
                : code == "scope-mismatch" ? "Kết quả sai phạm vi"
                : "Chưa có kết quả được xác minh";
            return reason + (String.IsNullOrEmpty(scope) ? "" : " · " + scope) + " · " + Safe(code)
                + ". Báo cáo cũ, nếu có, thuộc lượt trước.";
        }

        private Task RunDiagnostic(string operation)
        {
            if (Current != Overview || !NavigationAvailable
                || (operation != "diagnose" && operation != "processes" && operation != "checkup"))
                return Task.FromResult(0);
            return RunOptimizer(async token => {
                var currentRun = new DiagnosticRun(++diagnosticSequence, ++diagnosticGeneration, operation, "");
                diagnosticRun = currentRun;
                RefreshDiagnosticProgress(currentRun);
                progress.Start();
                try
                {
                    var reply = await Task.Run(() => trustedIntegrity.Verify()
                        ? CoreProcess.Run(node, root, operation, null, null, token, verifyDiagnosticDrain: true)
                        : new CoreReply { Status = "blocked", Code = "agent-integrity-mismatch" });
                    currentRun.FinishedAtUtc = DateTime.UtcNow;
                    if (!CanPresentDiagnostic(currentRun, Overview, reply, token)) return;
                    var result = reply.Status == "completed" || reply.Status == "partial"
                        ? reply.Result as IDictionary<string, object> : null;
                    var formatted = SmartDiagnosticsPage.Render(currentRun, result, reply.Status);
                    if (formatted == null)
                    {
                        currentRun.State = "failed";
                        resourceState.Text = DiagnosticFailure(reply, "");
                        return;
                    }
                    currentRun.State = reply.Status;
                    diagnosticReport.Text = formatted;
                    if (operation == "diagnose") SetOverviewResources(result, null);
                    else if (operation == "checkup")
                    {
                        var measurements = OptimizerPage.Map(result, "measurements");
                        SetOverviewResources(OptimizerPage.Map(measurements, "system"), null);
                    }
                    resourceState.Text = (reply.Status == "partial" ? "Kết quả một phần. " : "")
                        + "Lượt " + (operation == "diagnose" ? "CPU và RAM" : operation == "processes" ? "tiến trình" : "tổng hợp")
                        + " kết thúc lúc " + currentRun.FinishedAtUtc.Value.ToLocalTime().ToString("HH:mm:ss")
                        + (reply.Status == "partial" ? ". Nguồn thiếu giữ mẫu cũ nếu có." : ".");
                }
                finally
                {
                    progress.Stop();
                    if (Object.ReferenceEquals(diagnosticRun, currentRun)) diagnosticRun = null;
                }
            });
        }

        private static bool ReadSampleTime(IDictionary<string, object> data, string key, out DateTime value)
        {
            object input;
            return DateTime.TryParseExact(data != null && data.TryGetValue(key, out input) ? input as string : null,
                "yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture,
                DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out value);
        }

        private static string FormatSampleTime(DateTime time)
        {
            return time.ToLocalTime().ToString("dd/MM HH:mm:ss", CultureInfo.InvariantCulture);
        }

        private void SetOverviewResources(IDictionary<string, object> data, string message)
        {
            if (data == null)
            {
                resourceState.Text = (message ?? "Chưa có số liệu được xác minh.")
                    + (cpuValue.Text != "—" || ramValue.Text != "—" ? " Số liệu trên thẻ thuộc lượt đo trước." : "");
                return;
            }
            var cpu = OptimizerPage.Map(data, "cpu");
            var memory = OptimizerPage.Map(data, "memory");
            double? load = OptimizerPage.Number(cpu, "utilizationPercent"), duration = OptimizerPage.Number(cpu, "sampleMs");
            double? total = OptimizerPage.Number(memory, "totalBytes"), available = OptimizerPage.Number(memory, "availableBytes");
            var times = OptimizerPage.Map(data, "sampleTimes");
            DateTime cpuTime, ramTime;
            if (cpu != null && Equals(cpu.ContainsKey("status") ? cpu["status"] : null, "ok")
                && load.HasValue && load >= 0 && load <= 100 && duration > 0 && ReadSampleTime(times, "cpu", out cpuTime))
            {
                cpuValue.Text = String.Format("{0:N1}%", load);
                cpuNote.Text = String.Format("Mức sử dụng · {0:N0} ms\r\nMẫu: {1}", duration, FormatSampleTime(cpuTime));
            }
            if (memory != null && Equals(memory.ContainsKey("status") ? memory["status"] : null, "ok")
                && total > 0 && available.HasValue && available >= 0 && available <= total && ReadSampleTime(times, "memory", out ramTime))
            {
                ramValue.Text = String.Format("{0:N1}%", 100 * (total - available) / total);
                ramNote.Text = String.Format("{0:N1} / {1:N1} GiB đang dùng\r\nMẫu: {2}",
                    (total - available) / 1073741824d, total / 1073741824d, FormatSampleTime(ramTime));
            }
        }
    }
}
