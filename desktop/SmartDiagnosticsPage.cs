namespace PersonalAgent
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.Diagnostics;
    using System.Globalization;
    using System.Text;

    internal sealed class DiagnosticRun
    {
        internal readonly long Id;
        internal readonly long Generation;
        internal readonly string Operation;
        internal readonly string ScopeSnapshot;
        internal readonly DateTime StartedAtUtc;
        internal readonly Stopwatch Elapsed;
        internal DateTime? FinishedAtUtc;
        internal string State;
        internal int LastStorageProgress = -1;

        internal DiagnosticRun(long id, long generation, string operation, string scopeSnapshot)
        {
            Id = id;
            Generation = generation;
            Operation = operation;
            ScopeSnapshot = scopeSnapshot;
            StartedAtUtc = DateTime.UtcNow;
            Elapsed = Stopwatch.StartNew();
            State = "running";
        }
    }

    // The dashboard only presents checked reader fields. Suggestions remain text and navigation.
    internal static class SmartDiagnosticsPage
    {
        private static IDictionary<string, object> Map(IDictionary<string, object> parent, string key)
        {
            object value;
            return parent != null && parent.TryGetValue(key, out value) ? value as IDictionary<string, object> : null;
        }

        private static IList Rows(IDictionary<string, object> parent, string key)
        {
            object value;
            return parent != null && parent.TryGetValue(key, out value) ? value as IList : null;
        }

        private static string Word(IDictionary<string, object> parent, string key)
        {
            object value;
            return parent != null && parent.TryGetValue(key, out value) ? value as string : null;
        }

        private static double? Number(IDictionary<string, object> parent, string key)
        {
            object value;
            if (parent == null || !parent.TryGetValue(key, out value) || value is bool) return null;
            if (!(value is int || value is long || value is double || value is float || value is decimal)) return null;
            double number = Convert.ToDouble(value, CultureInfo.InvariantCulture);
            return Double.IsNaN(number) || Double.IsInfinity(number) ? (double?)null : number;
        }

        private static bool InRange(double? number, double min, double max)
        { return number.HasValue && number.Value >= min && number.Value <= max; }

        private static bool ScanCount(double? value)
        {
            return InRange(value, 0, 9007199254740991d) && value.Value == Math.Truncate(value.Value);
        }

        private static bool AppendScanRows(StringBuilder text, IList rows, long? thresholdBytes)
        {
            foreach (var item in rows)
            {
                var row = item as IDictionary<string, object>;
                var path = Word(row, "path");
                var bytes = Number(row, "bytes");
                if (String.IsNullOrEmpty(path) || path.IndexOf(':') >= 0 || !ScanCount(bytes)
                    || (thresholdBytes.HasValue && bytes.Value <= thresholdBytes.Value)) return false;
                foreach (var c in path)
                    if (Char.IsControl(c) || Char.GetUnicodeCategory(c) == UnicodeCategory.Format) return false;
                foreach (var part in path.Split('/', '\\'))
                    if (part.Length == 0 || part == "." || part == "..") return false;
                text.AppendLine("  " + Safe(path) + " · " + bytes.Value.ToString("N0") + " byte logic");
            }
            return true;
        }

        private static string ScanCategoryLabel(string category)
        {
            switch (category)
            {
                case "ai-model": return "Model AI";
                case "installer": return "Bộ cài";
                case "cache": return "Cache";
                case "source": return "Mã nguồn";
                case "personal-data": return "Tệp cá nhân";
                case "unknown": return "Chưa rõ loại";
                default: return null;
            }
        }

        internal static string RenderCapacityScan(IDictionary<string, object> result, string operation, string scope,
            long? thresholdBytes, string status)
        {
            bool filesOnly = operation == "large-files";
            if (!filesOnly && operation != "folder-usage" || String.IsNullOrEmpty(scope)) return null;
            var coverage = Map(result, "coverage");
            var visited = Number(coverage, "visitedEntries");
            var eligible = Number(coverage, "eligibleFiles");
            var files = Rows(result, "files");
            if ((status != "completed" && status != "partial") || Number(result, "schemaVersion") != 1
                || Word(result, "status") != status || Word(result, "directory") != scope || scope.Length < 2
                || Word(result, "drive") != scope.Substring(0, 2).ToUpperInvariant()
                || Word(result, "kind") != (filesOnly ? "pc-large-files" : "pc-folder-usage")
                || Word(result, "interpretation") != (filesOnly ? "size-only" : "observed-logical-bytes")
                || !ScanCount(visited) || !ScanCount(eligible) || visited < eligible
                || Number(Map(result, "limits"), "results") != 20 || files == null || files.Count > 20
                || files.Count > eligible || Number(result, "displayedRows") != files.Count
                || Number(result, "observedFiles") != eligible) return null;
            var skippedNames = new[] { "skippedSensitive", "skippedLinks", "skippedNames", "skippedOtherVolume", "unreadable" };
            var skipped = new double[skippedNames.Length];
            for (int i = 0; i < skipped.Length; i++)
            {
                var count = Number(coverage, skippedNames[i]);
                if (!ScanCount(count)) return null;
                skipped[i] = count.Value;
            }
            bool echoedThreshold = result.ContainsKey("thresholdBytes");
            if (echoedThreshold != thresholdBytes.HasValue
                || (echoedThreshold && Number(result, "thresholdBytes") != thresholdBytes.Value)
                || (filesOnly && Number(result, "verifiedAboveThreshold") != files.Count)) return null;

            var text = new StringBuilder();
            text.AppendLine(status == "completed" ? "Hoàn tất trong phạm vi cho phép. Kết quả chỉ bao gồm các mục đã duyệt."
                : "Kết quả một phần trong phạm vi đã chọn.");
            text.AppendLine(String.Format("Đã duyệt {0:N0} mục; {1:N0} tệp đủ điều kiện; {2:N0} hàng tệp hiển thị.",
                visited.Value, eligible.Value, files.Count));
            if (filesOnly) text.AppendLine(thresholdBytes.HasValue
                ? String.Format("{0:N0} tệp vượt ngưỡng trong dữ liệu reader trả về.", files.Count)
                : "chưa đặt ngưỡng kích thước.");
            text.AppendLine(String.Format("Bỏ qua · nhạy cảm: {0:N0} · liên kết: {1:N0} · tên không hợp lệ: {2:N0} · ổ khác: {3:N0}.",
                skipped[0], skipped[1], skipped[2], skipped[3]));
            text.AppendLine(String.Format("Không đọc được: {0:N0} lượt.", skipped[4]));
            if (eligible > 20)
                text.AppendLine("Danh sách nguồn giới hạn top 20 tệp. Có thể còn tệp phù hợp ngoài danh sách.");
            if (!filesOnly)
            {
                var directories = Rows(result, "directories");
                var observedBytes = Number(result, "observedBytes");
                if (directories == null || directories.Count > 12 || !ScanCount(observedBytes)) return null;
                text.AppendLine(String.Format("Tổng kích thước quan sát: {0:N0} byte logic.", observedBytes.Value));
                var categories = Rows(result, "categories");
                if (categories != null && categories.Count <= 6)
                    foreach (var item in categories)
                    {
                        var category = item as IDictionary<string, object>;
                        var label = ScanCategoryLabel(Word(category, "category"));
                        var bytes = Number(category, "bytes");
                        var count = Number(category, "files");
                        if (label != null && ScanCount(bytes) && ScanCount(count))
                            text.AppendLine(String.Format("  {0}: {1:N0} tệp · {2:N0} byte logic", label, count.Value, bytes.Value));
                    }
                text.AppendLine(String.Format("{0:N0} hàng thư mục hiển thị. Thư mục lồng nhau có thể tính cùng một tệp.", directories.Count));
                if (!AppendScanRows(text, directories, null)) return null;
                text.AppendLine("Tệp:");
            }
            return AppendScanRows(text, files, thresholdBytes) ? text.ToString() : null;
        }

        private static string Safe(string value)
        {
            if (String.IsNullOrEmpty(value)) return "không rõ tên";
            var text = new StringBuilder();
            foreach (var c in value)
                if (!Char.IsControl(c) && !Char.IsSurrogate(c) && text.Length < 80) text.Append(c);
            return text.Length == 0 ? "không rõ tên" : text.ToString();
        }

        private static string Percent(double number)
        { return number.ToString("N1", CultureInfo.GetCultureInfo("vi-VN")) + "%"; }

        private static string GiB(double bytes)
        { return (bytes / 1073741824d).ToString("N1", CultureInfo.GetCultureInfo("vi-VN")) + " GiB"; }

        private static void System(StringBuilder text, IDictionary<string, object> source)
        {
            var cpu = Map(source, "cpu");
            var memory = Map(source, "memory");
            var utilization = Number(cpu, "utilizationPercent");
            var sample = Number(cpu, "sampleMs");
            if (Word(cpu, "status") == "ok" && InRange(utilization, 0, 100) && InRange(sample, 1, 12000))
                text.AppendLine("CPU toàn máy: " + Percent(utilization.Value) + " · mẫu " + sample.Value.ToString("N0") + " ms.");
            else text.AppendLine("CPU: chưa xác minh (" + Safe(Word(cpu, "code") ?? "thiếu mẫu hợp lệ") + ").");
            var total = Number(memory, "totalBytes");
            var available = Number(memory, "availableBytes");
            if (Word(memory, "status") == "ok" && InRange(total, 1, 9007199254740991d)
                && InRange(available, 0, total.Value))
                text.AppendLine("RAM vật lý: dùng " + GiB(total.Value - available.Value) + " / " + GiB(total.Value)
                    + "; khả dụng " + GiB(available.Value) + " (" + Percent(100 * (total.Value - available.Value) / total.Value) + " dùng).");
            else text.AppendLine("RAM: chưa xác minh (" + Safe(Word(memory, "code") ?? "thiếu số đo hợp lệ") + ").");
        }

        private static bool Processes(StringBuilder text, IDictionary<string, object> source)
        {
            var cpu = Rows(source, "topCpu");
            var memory = Rows(source, "topMemory");
            if (cpu == null || memory == null || cpu.Count > 10 || memory.Count > 10) return false;
            var coverage = Map(source, "coverage");
            var observed = Number(coverage, "observed");
            if (observed.HasValue && observed >= 0) text.AppendLine("Đã quan sát " + observed.Value.ToString("N0") + " tiến trình trong mẫu; bảng tối đa 10 hàng.");
            text.AppendLine("Top CPU · % trong mẫu:");
            foreach (var item in cpu)
            {
                var row = item as IDictionary<string, object>;
                var pid = Number(row, "pid"); var usage = Number(row, "cpuPercent");
                if (!InRange(pid, 1, 2147483647) || !InRange(usage, 0, 100)) return false;
                text.AppendLine("  " + Safe(Word(row, "name")) + " · PID " + pid.Value.ToString("N0") + " · " + Percent(usage.Value));
            }
            text.AppendLine("Top RAM · Working Set:");
            foreach (var item in memory)
            {
                var row = item as IDictionary<string, object>;
                var pid = Number(row, "pid"); var bytes = Number(row, "workingSetBytes");
                if (!InRange(pid, 1, 2147483647) || !InRange(bytes, 0, 9007199254740991d)) return false;
                text.AppendLine("  " + Safe(Word(row, "name")) + " · PID " + pid.Value.ToString("N0") + " · " + GiB(bytes.Value));
            }
            var limitations = Rows(source, "limitations");
            if (limitations != null) foreach (var item in limitations)
                text.AppendLine("Giới hạn: " + Safe(item as string) + ".");
            return true;
        }

        private static void Findings(StringBuilder text, IDictionary<string, object> source)
        {
            var findings = Rows(source, "findings");
            text.AppendLine("Nhận định từ số đo:");
            if (findings == null || findings.Count == 0) text.AppendLine("  Chưa thấy tín hiệu vượt mốc ưu tiên trong mẫu này.");
            else foreach (var item in findings)
            {
                var row = item as IDictionary<string, object>;
                if (row == null) continue;
                var value = Number(row, "valuePercent");
                var threshold = Number(row, "thresholdPercent");
                if (!InRange(value, 0, 100) || !InRange(threshold, 0, 100)) continue;
                var code = Word(row, "code");
                var label = code == "high-cpu-sample" ? "CPU toàn máy"
                    : code == "high-physical-memory-use" ? "RAM vật lý"
                    : code == "process-cpu-sample" ? "CPU tiến trình"
                    : code == "process-private-working-set" ? "RAM riêng tiến trình" : null;
                if (label != null) text.AppendLine("  " + label + " " + Percent(value.Value) + " đạt mốc "
                    + Percent(threshold.Value) + "; nguyên nhân chưa xác minh.");
            }
            var steps = Rows(source, "nextSteps");
            if (steps == null) return;
            text.AppendLine("Bước tiếp theo do người dùng chọn:");
            foreach (var item in steps)
            {
                var row = item as IDictionary<string, object>;
                var code = Word(row, "code");
                var label = code == "repeat-system-cpu-sample" ? "Đo CPU lại khi máy chậm."
                    : code == "resample-process-cpu" ? "Đối chiếu tiến trình trong một mẫu mới."
                    : code == "compare-process-private-memory-over-time" ? "Theo dõi RAM riêng của tiến trình qua nhiều mẫu."
                    : code == "check-memory-pressure-over-time" ? "Theo dõi RAM khả dụng qua nhiều mẫu."
                    : code == "repeat-incomplete-measurements" ? "Đo lại nguồn còn thiếu."
                    : code == "repeat-during-slowdown" ? "Đo lại lúc máy chậm." : null;
                if (label != null) text.AppendLine("  " + label);
            }
        }

        internal static string Render(DiagnosticRun run, IDictionary<string, object> result, string status)
        {
            if (run == null || result == null || (status != "completed" && status != "partial")
                || Number(result, "schemaVersion") != 1 || Word(result, "status") != status) return null;
            if (run.Operation == "processes" && Word(result, "kind") != "pc-processes") return null;
            if (run.Operation == "checkup" && Word(result, "kind") != "pc-checkup") return null;
            var text = new StringBuilder();
            text.AppendLine(run.Operation + " · " + run.StartedAtUtc.ToLocalTime().ToString("HH:mm:ss") + "–"
                + (run.FinishedAtUtc ?? DateTime.UtcNow).ToLocalTime().ToString("HH:mm:ss")
                + (status == "partial" ? " · kết quả một phần" : " · hoàn tất"));
            if (run.Operation == "diagnose")
            {
                if (Map(result, "cpu") == null || Map(result, "memory") == null
                    || Word(Map(result, "disk"), "status") != "not-requested") return null;
                System(text, result);
                Findings(text, result);
            }
            else if (run.Operation == "processes")
            {
                if (!Processes(text, result)) return null;
            }
            else if (run.Operation == "checkup")
            {
                var scope = Map(result, "scope");
                var measurements = Map(result, "measurements");
                var system = Map(measurements, "system");
                var processes = Map(measurements, "processes");
                object folder, apps;
                if (scope == null || scope.ContainsKey("drive") || !scope.TryGetValue("folderRequested", out folder)
                    || !Equals(folder, false) || !scope.TryGetValue("appsRequested", out apps) || !Equals(apps, false)
                    || system == null || processes == null || Word(Map(measurements, "disk"), "status") != "not-requested"
                    || Word(Map(measurements, "folder"), "status") != "not-requested"
                    || Word(Map(measurements, "apps"), "status") != "not-requested") return null;
                text.AppendLine("Hệ thống:"); System(text, system);
                text.AppendLine("Tiến trình:");
                if (Word(processes, "status") == "completed" || Word(processes, "status") == "partial")
                { if (!Processes(text, processes)) return null; }
                else text.AppendLine("Chưa xác minh tiến trình (" + Safe(Word(processes, "code") ?? "thiếu nguồn") + ").");
                Findings(text, result);
            }
            else return null;
            return text.ToString();
        }
    }
}
