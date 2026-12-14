namespace PersonalAgent
{
    using System;
    using System.Collections.Generic;
    using System.Globalization;
    using System.IO;
    using System.Runtime.Serialization.Json;
    using System.Text;
    using System.Text.RegularExpressions;
    using System.Web.Script.Serialization;
    using System.Xml;

    internal sealed class StorageScanRequest
    {
        internal readonly string RunId, Root, Threshold;
        internal readonly int Generation;
        internal readonly long? Minimum;
        internal StorageScanRequest(string runId, int generation, string root, string threshold, long? minimum)
        { RunId = runId; Generation = generation; Root = root; Threshold = threshold; Minimum = minimum; }
        internal Dictionary<string, object> Owner()
        { return new Dictionary<string, object> { { "runId", RunId }, { "generation", Generation } }; }
    }

    internal static class StorageScanContract
    {
        internal const int RequestLimit = 16384, ProgressLimit = 1024, ResultLimit = 1048576;
        internal const int EntryLimit = 50000, DepthLimit = 32, ScanMs = 4500, FileLimit = 20, DirectoryLimit = 100;
        internal static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private static readonly string[] Categories = { "model", "installer", "cache", "source", "document",
            "image", "video", "audio", "archive", "unknown" };
        private static readonly string[] Evidence = { "model-extension", "installer-extension", "cache-directory-name",
            "source-extension", "document-extension", "image-extension", "video-extension", "audio-extension",
            "archive-extension", "insufficient-metadata" };
        internal static string Category(string fileName, bool cacheDirectory)
        {
            string extension = Path.GetExtension(fileName).ToLowerInvariant();
            switch (extension)
            {
                case ".gguf": case ".safetensors": case ".onnx": return "model";
                case ".msi": case ".msix": case ".msixbundle": return "installer";
            }
            if (cacheDirectory) return "cache";
            switch (extension)
            {
                case ".cs": case ".js": case ".mjs": case ".py": case ".cpp": case ".ts": return "source";
                case ".pdf": case ".docx": case ".txt": case ".md": case ".xlsx": return "document";
                case ".png": case ".jpg": case ".jpeg": case ".webp": case ".gif": return "image";
                case ".mkv": case ".mp4": case ".mov": return "video";
                case ".wav": case ".mp3": case ".flac": return "audio";
                case ".zip": case ".7z": case ".rar": case ".tar": case ".gz": return "archive";
                default: return "unknown";
            }
        }

        internal static bool InCache(string path)
        {
            return Array.Exists(path.Split('\\'), part => String.Equals(part, "cache", StringComparison.OrdinalIgnoreCase));
        }

        internal static string CategoryEvidence(string category)
        { return Evidence[Array.IndexOf(Categories, category)]; }

        private static readonly string[] PartialReasons = { "entry-limit", "time-limit", "depth-limit",
            "output-limit", "unreadable", "branch-changed", "io-error", "cancelled" };
        private static readonly string[] UnavailableReasons = { "invalid-scope", "sensitive-scope", "unsupported-volume",
            "root-changed", "invalid-result", "worker-unavailable", "cleanup-unverified", "measurement-overflow" };

        internal static Dictionary<string, object> Limits()
        {
            return new Dictionary<string, object> { { "entries", EntryLimit }, { "depth", DepthLimit },
                { "scanMs", ScanMs }, { "files", FileLimit }, { "directories", DirectoryLimit }, { "resultBytes", ResultLimit } };
        }

        internal static byte[] Serialize(object value)
        { return Utf8.GetBytes(new JavaScriptSerializer { MaxJsonLength = ResultLimit, RecursionLimit = 12 }.Serialize(value)); }

        private static void Require(bool ok)
        { if (!ok) throw new InvalidDataException("storage-contract"); }

        private static object JsonNode(XmlDictionaryReader reader, int depth)
        {
            Require(depth <= 12 && reader.NodeType == XmlNodeType.Element);
            string type = reader.GetAttribute("type");
            if (type == "object" || type == "array")
            {
                var fields = new Dictionary<string, object>(StringComparer.Ordinal);
                var items = new List<object>();
                bool empty = reader.IsEmptyElement;
                reader.ReadStartElement();
                if (!empty)
                {
                    while (reader.MoveToContent() == XmlNodeType.Element)
                    {
                        if (type == "object")
                        {
                            string name = reader.LocalName;
                            Require(reader.NamespaceURI.Length == 0 && !fields.ContainsKey(name));
                            fields.Add(name, JsonNode(reader, depth + 1));
                        }
                        else
                        {
                            Require(reader.LocalName == "item" && reader.NamespaceURI.Length == 0);
                            items.Add(JsonNode(reader, depth + 1));
                        }
                    }
                    reader.ReadEndElement();
                }
                return type == "object" ? (object)fields : items;
            }
            string raw = reader.ReadElementContentAsString();
            if (type == "null") { Require(raw.Length == 0); return null; }
            if (type == "string") return raw;
            if (type == "boolean") { Require(raw == "true" || raw == "false"); return raw == "true"; }
            int number;
            if (type == "number" && Int32.TryParse(raw, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out number)
                && raw == number.ToString(CultureInfo.InvariantCulture)) return number;
            throw new InvalidDataException("storage-contract");
        }

        private static bool Space(byte value)
        { return value == 32 || value == 9 || value == 13 || value == 10; }

        private static void SingleDocument(byte[] bytes)
        {
            int start = 0, depth = 0;
            while (start < bytes.Length && Space(bytes[start])) start++;
            Require(start < bytes.Length && bytes[start] == '{');
            bool quoted = false, escaped = false;
            for (int i = start; i < bytes.Length; i++)
            {
                byte value = bytes[i];
                if (quoted)
                {
                    if (escaped) escaped = false;
                    else if (value == '\\') escaped = true;
                    else if (value == '"') quoted = false;
                    continue;
                }
                if (value == '"') quoted = true;
                else if (value == '{' || value == '[') depth++;
                else if (value == '}' || value == ']')
                {
                    depth--;
                    if (depth != 0) continue;
                    for (int tail = i + 1; tail < bytes.Length; tail++) Require(Space(bytes[tail]));
                    return;
                }
            }
            throw new InvalidDataException("storage-contract");
        }

        private static Dictionary<string, object> Json(byte[] bytes, int limit)
        {
            Require(bytes != null && bytes.Length > 0 && bytes.Length <= limit - 4);
            try
            {
                Utf8.GetCharCount(bytes);
                SingleDocument(bytes);
                var quotas = new XmlDictionaryReaderQuotas { MaxDepth = 14, MaxStringContentLength = limit,
                    MaxArrayLength = limit, MaxBytesPerRead = 4096, MaxNameTableCharCount = 4096 };
                using (var reader = JsonReaderWriterFactory.CreateJsonReader(bytes, 0, bytes.Length, Utf8, quotas, null))
                {
                    Require(reader.MoveToContent() == XmlNodeType.Element);
                    var map = JsonNode(reader, 0) as Dictionary<string, object>;
                    Require(map != null && reader.MoveToContent() == XmlNodeType.None);
                    return map;
                }
            }
            catch (XmlException) { throw new InvalidDataException("storage-contract"); }
            catch (DecoderFallbackException) { throw new InvalidDataException("storage-contract"); }
        }

        private static Dictionary<string, object> Fields(object value, params string[] expected)
        {
            var map = value as Dictionary<string, object>;
            Require(map != null && map.Count == expected.Length);
            foreach (var name in expected) Require(map.ContainsKey(name));
            return map;
        }

        private static string StringValue(object value)
        { var text = value as string; Require(text != null); return text; }

        private static int Count(object value, int maximum)
        { Require(value is int && (int)value >= 0 && (int)value <= maximum); return (int)value; }

        private static long Bytes(object value)
        {
            string number = StringValue(value);
            long result;
            if (!Int64.TryParse(number, NumberStyles.None, CultureInfo.InvariantCulture, out result)
                || result < 0 || result.ToString(CultureInfo.InvariantCulture) != number)
                throw new InvalidDataException("storage-contract");
            return result;
        }

        private static List<object> List(object value, int maximum)
        { var list = value as List<object>; Require(list != null && list.Count <= maximum); return list; }

        private static Dictionary<string, object> Identity(object value, StorageScanRequest expected)
        {
            var owner = Fields(value, "runId", "generation");
            Require(Regex.IsMatch(StringValue(owner["runId"]), @"\A[A-Za-z0-9_-]{1,64}\z"));
            Count(owner["generation"], Int32.MaxValue);
            if (expected != null)
                Require(Object.Equals(owner["runId"], expected.RunId) && Object.Equals(owner["generation"], expected.Generation));
            return owner;
        }

        private static void ValidateLimits(object value)
        {
            var limits = Limits();
            var map = Fields(value, "entries", "depth", "scanMs", "files", "directories", "resultBytes");
            foreach (var pair in limits) Require(Object.Equals(map[pair.Key], pair.Value));
        }

        private static void Identify(Dictionary<string, object> map)
        {
            Require(Object.Equals(map["version"], 1) && Object.Equals(map["kind"], "storage-scan")
                && Object.Equals(map["engine"], "win32-strict"));
        }

        internal static bool TryThreshold(string text, CultureInfo culture, out string threshold)
        {
            threshold = null;
            text = text.Trim();
            if (text.Length == 0) return true;
            const long scale = 1000000000L;
            string separator = culture.NumberFormat.NumberDecimalSeparator;
            long whole = 0, fraction = 0;
            int places = 0, digits = 0;
            bool fractional = false;
            foreach (char ch in text)
            {
                if (ch == '.' || separator.Length == 1 && ch == separator[0])
                {
                    if (fractional) return false;
                    fractional = true;
                    continue;
                }
                int value = ch - '0';
                if (value < 0 || value > 9) return false;
                digits++;
                if (!fractional)
                {
                    if (whole > (Int64.MaxValue / scale - value) / 10) return false;
                    whole = whole * 10 + value;
                }
                else if (places < 9)
                {
                    fraction = fraction * 10 + value;
                    places++;
                }
                else if (value != 0) return false;
            }
            if (digits == 0 || fractional && places == 0) return false;
            while (places++ < 9) fraction *= 10;
            long bytes = whole * scale;
            if (Int64.MaxValue - bytes < fraction) return false;
            threshold = (bytes + fraction).ToString(CultureInfo.InvariantCulture);
            return true;
        }

        internal static byte[] EncodeRequest(string path, string threshold, string runId, int generation)
        {
            return Serialize(new Dictionary<string, object> { { "version", 1 }, { "kind", "storage-scan" },
                { "engine", "win32-strict" }, { "operation", "scan" }, { "limits", Limits() },
                { "owner", new Dictionary<string, object> { { "runId", runId }, { "generation", generation } } },
                { "selection", new Dictionary<string, object> { { "localRoot", path }, { "thresholdBytes", threshold } } } });
        }

        internal static StorageScanRequest Request(byte[] bytes)
        {
            var map = Fields(Json(bytes, RequestLimit), "version", "kind", "engine", "operation", "owner", "selection", "limits");
            Identify(map);
            Require(Object.Equals(map["operation"], "scan"));
            ValidateLimits(map["limits"]);
            var owner = Identity(map["owner"], null);
            var scope = Fields(map["selection"], "localRoot", "thresholdBytes");
            string root = StringValue(scope["localRoot"]);
            Require(StoragePolicy.RootError(root) == null);
            string threshold = scope["thresholdBytes"] == null ? null : StringValue(scope["thresholdBytes"]);
            return new StorageScanRequest((string)owner["runId"], (int)owner["generation"], root,
                threshold, threshold == null ? (long?)null : Bytes(threshold));
        }

        private static DateTimeOffset Date(object value)
        {
            DateTimeOffset result;
            string at = StringValue(value);
            Require(at.EndsWith("Z", StringComparison.Ordinal));
            if (!DateTimeOffset.TryParseExact(at, new [] { "yyyy-MM-dd'T'HH:mm:ss.FFFFFFF'Z'", "yyyy-MM-dd'T'HH:mm:ss'Z'" },
                CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out result))
                throw new InvalidDataException("storage-contract");
            return result;
        }

        private sealed class Totals
        {
            internal int Files, Unknown;
            internal long Logical, Known;
            internal void Add(Totals other)
            {
                try { checked { Files += other.Files; Unknown += other.Unknown; Logical += other.Logical; Known += other.Known; } }
                catch (OverflowException) { throw new InvalidDataException("storage-contract"); }
            }
            internal bool Same(Totals other)
            { return Files == other.Files && Unknown == other.Unknown && Logical == other.Logical && Known == other.Known; }
        }

        private static Totals Measure(object value)
        {
            var fields = Fields(value, "fileCount", "logicalBytes", "allocatedBytes", "allocatedKnownBytes",
                "allocationUnknownFiles", "estimatedReclaimableBytes");
            var total = new Totals { Files = Count(fields["fileCount"], EntryLimit), Logical = Bytes(fields["logicalBytes"]),
                Known = Bytes(fields["allocatedKnownBytes"]), Unknown = Count(fields["allocationUnknownFiles"], EntryLimit) };
            Require(fields["estimatedReclaimableBytes"] == null && total.Unknown <= total.Files);
            Require(total.Unknown == 0 ? fields["allocatedBytes"] != null && Bytes(fields["allocatedBytes"]) == total.Known
                : fields["allocatedBytes"] == null);
            if (total.Files == 0) Require(total.Logical == 0 && total.Known == 0);
            return total;
        }

        private static void ValidateFiles(Dictionary<string, object> map, StorageScanRequest request, int matched, int displayed, Totals measure)
        {
            var rows = List(map["files"], FileLimit);
            Require(rows.Count == displayed && displayed <= matched);
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            long previous = Int64.MaxValue;
            string priorPath = null;
            Totals files = new Totals();
            foreach (object row in rows)
            {
                var file = Fields(row, "path", "logicalBytes", "allocatedBytes", "category", "evidence");
                string name = StringValue(file["path"]);
                long logical = Bytes(file["logicalBytes"]);
                int category = Array.IndexOf(Categories, StringValue(file["category"]));
                Require(StoragePolicy.SafeRelative(name) && names.Add(name)
                    && (!request.Minimum.HasValue || logical > request.Minimum.Value)
                    && logical <= previous && (logical != previous || priorPath == null || String.CompareOrdinal(priorPath, name) < 0)
                    && category >= 0 && Categories[category] == Category(name, InCache(Path.Combine(request.Root, Path.GetDirectoryName(name) ?? "")))
                    && Object.Equals(file["evidence"], Evidence[category]));
                files.Add(new Totals { Files = 1, Logical = logical, Unknown = file["allocatedBytes"] == null ? 1 : 0,
                    Known = file["allocatedBytes"] == null ? 0 : Bytes(file["allocatedBytes"]) });
                previous = logical;
                priorPath = name;
            }
            Require(files.Logical <= measure.Logical && files.Unknown <= measure.Unknown && files.Known <= measure.Known);
        }

        private static void ValidateBreakdown(Dictionary<string, object> map, Totals measure, int displayed)
        {
            var dirs = Fields(map["directories"], "rows", "directFiles", "omitted");
            var rows = List(dirs["rows"], DirectoryLimit);
            var directorySum = Measure(dirs["directFiles"]);
            directorySum.Add(Measure(dirs["omitted"]));
            Require(rows.Count == displayed);
            var names = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (object row in rows)
            {
                var directory = Fields(row, "path", "measurements", "status");
                string name = StringValue(directory["path"]);
                Require(StoragePolicy.SafeComponent(name) && !StoragePolicy.Sensitive(name) && names.Add(name));
                Require(Object.Equals(directory["status"], "completed") || Object.Equals(directory["status"], "partial"));
                directorySum.Add(Measure(directory["measurements"]));
            }
            Require(directorySum.Same(measure));
            var categorySum = new Totals();
            names.Clear();
            foreach (object row in List(map["categories"], Categories.Length))
            {
                var category = Fields(row, "category", "measurements");
                string name = StringValue(category["category"]);
                Require(Array.IndexOf(Categories, name) >= 0 && names.Add(name));
                categorySum.Add(Measure(category["measurements"]));
            }
            Require(categorySum.Same(measure));
        }

        internal static Dictionary<string, object> Result(byte[] bytes, StorageScanRequest request)
        {
            var map = Fields(Json(bytes, ResultLimit), "version", "kind", "engine", "owner", "status", "scope", "limits",
                "startedAtUtc", "observedThroughUtc", "finishedAtUtc", "elapsedMs", "limitations", "measurements",
                "coverage", "files", "directories", "categories");
            Identify(map);
            Identity(map["owner"], request);
            ValidateLimits(map["limits"]);
            var started = Date(map["startedAtUtc"]);
            var finished = Date(map["finishedAtUtc"]);
            Count(map["elapsedMs"], 10000);
            string status = StringValue(map["status"]);
            var reasons = List(map["limitations"], 12);
            var unique = new HashSet<string>(StringComparer.Ordinal);
            bool clockSkew = reasons.Contains("clock-skew");
            foreach (object reason in reasons)
            {
                string code = StringValue(reason);
                Require(unique.Add(code) && (code == "clock-skew" || code == "allocation-unknown" ||
                    Array.IndexOf(status == "unavailable" ? UnavailableReasons : PartialReasons, code) >= 0));
            }
            Require(clockSkew || started <= finished);
            bool measured = status == "completed" || status == "partial";
            int cuts = 0;
            foreach (string reason in unique) if (reason != "clock-skew" && reason != "allocation-unknown") cuts++;
            if (!measured)
            {
                Require(status == "unavailable" && cuts > 0 || status == "cancelled" && unique.Contains("cancelled") && cuts == 1);
                foreach (string field in new [] { "scope", "observedThroughUtc", "measurements", "coverage", "files", "directories", "categories" })
                    Require(map[field] == null);
                return map;
            }
            Require(status == "completed" ? cuts == 0 : cuts > 0);
            var observed = Date(map["observedThroughUtc"]);
            Require(clockSkew || observed >= started && observed <= finished);
            var scope = Fields(map["scope"], "localRoot", "drive", "thresholdBytes");
            Require(Object.Equals(scope["localRoot"], request.Root) && Object.Equals(scope["thresholdBytes"], request.Threshold)
                && Object.Equals(scope["drive"], request.Root.Substring(0, 2).ToUpperInvariant()));
            var coverage = Fields(map["coverage"], "visitedEntries", "eligibleFiles", "matchedFiles", "skippedSensitive",
                "skippedLinks", "skippedNames", "skippedOtherVolume", "skippedHardLinks", "skippedCloud",
                "unreadable", "invalidatedEntries", "displayedFiles", "displayedDirectories");
            int visited = Count(coverage["visitedEntries"], EntryLimit), eligible = Count(coverage["eligibleFiles"], visited);
            int matched = Count(coverage["matchedFiles"], eligible);
            Require(request.Minimum.HasValue || matched == eligible);
            int shown = Count(coverage["displayedFiles"], FileLimit), dirShown = Count(coverage["displayedDirectories"], DirectoryLimit);
            int consumed = eligible + dirShown;
            foreach (string k in new [] { "skippedSensitive", "skippedLinks", "skippedNames", "skippedOtherVolume",
                "skippedHardLinks", "skippedCloud", "unreadable", "invalidatedEntries" }) consumed += Count(coverage[k], visited);
            Require(consumed <= visited && (unique.Contains("output-limit") || shown == Math.Min(matched, FileLimit)));
            Totals measure = Measure(map["measurements"]);
            Require(measure.Files == eligible && unique.Contains("allocation-unknown") == (measure.Unknown > 0));
            ValidateFiles(map, request, matched, shown, measure);
            ValidateBreakdown(map, measure, dirShown);
            return map;
        }

        internal static int Progress(byte[] bytes, StorageScanRequest request)
        {
            var map = Fields(Json(bytes, ProgressLimit), "version", "kind", "owner", "visitedEntries", "phase");
            Require(Object.Equals(map["version"], 1) && Object.Equals(map["kind"], "progress"));
            Identity(map["owner"], request);
            Require(Array.IndexOf(new [] { "verifying", "enumerating", "finalizing" }, StringValue(map["phase"])) >= 0);
            return Count(map["visitedEntries"], EntryLimit);
        }

        internal static byte[] ReadExact(Stream stream, int length)
        {
            var data = new byte[length];
            for (int offset = 0; offset < length;)
            {
                int read = stream.Read(data, offset, length - offset);
                Require(read > 0);
                offset += read;
            }
            return data;
        }

        internal static byte[] ReadFrame(Stream stream, int limit, bool mayEnd = false)
        {
            int first = stream.ReadByte();
            if (first == -1 && mayEnd) return null;
            Require(first >= 0);
            byte[] tail = ReadExact(stream, 3);
            int length = first | tail[0] << 8 | tail[1] << 16 | tail[2] << 24;
            Require(length > 0 && length <= limit - 4);
            return ReadExact(stream, length);
        }

        internal static void WriteFrame(Stream stream, byte[] bytes, int limit)
        {
            Require(bytes != null && bytes.Length > 0 && bytes.Length <= limit - 4);
            int size = bytes.Length;
            var prefix = new [] { (byte)size, (byte)(size >> 8), (byte)(size >> 16), (byte)(size >> 24) };
            stream.Write(prefix, 0, prefix.Length);
            stream.Write(bytes, 0, size);
            stream.Flush();
        }
    }
}
