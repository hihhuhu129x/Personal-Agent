namespace PersonalAgent
{
    using System;
    using System.Collections;
    using System.Collections.Generic;
    using System.IO;
    using System.Globalization;
    using System.Text;
    using System.Web.Script.Serialization;

    public static class StorageContractProbe
    {
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
        private static int passed;

        private static Dictionary<string, object> Object(string s)
        {
            return (Dictionary<string, object>)Json.DeserializeObject(s);
        }

        private static Dictionary<string, object> At(IDictionary<string, object> map, string key)
        {
            return (Dictionary<string, object>)map[key];
        }

        private static byte[] Bytes(object obj) { return Encoding.UTF8.GetBytes(Json.Serialize(obj)); }

        private static void Reject(Action act)
        {
            try { act(); }
            catch (InvalidDataException) { passed++; return; }
            throw new Exception("invalid fixture accepted, case " + (passed + 1));
        }

        private const string RequestJson = @"{
          ""version"":1,""kind"":""storage-scan"",""engine"":""win32-strict"",""operation"":""scan"",
          ""owner"":{""runId"":""test-01"",""generation"":4},
          ""selection"":{""localRoot"":""D:\\fixture"",""thresholdBytes"":""1000000000""},
          ""limits"":{""entries"":50000,""depth"":32,""scanMs"":4500,""files"":20,""directories"":100,""resultBytes"":1048576}
        }";
        private const string ResultJson = @"{
          ""version"":1,""kind"":""storage-scan"",""engine"":""win32-strict"",
          ""owner"":{""runId"":""test-01"",""generation"":4},""status"":""completed"",
          ""scope"":{""localRoot"":""D:\\fixture"",""drive"":""D:"",""thresholdBytes"":""1000000000""},
          ""limits"":{""entries"":50000,""depth"":32,""scanMs"":4500,""files"":20,""directories"":100,""resultBytes"":1048576},
          ""startedAtUtc"":""2026-12-11T00:00:00.000Z"",""observedThroughUtc"":""2026-12-11T00:00:01.000Z"",
          ""finishedAtUtc"":""2026-12-11T00:00:02.000Z"",""elapsedMs"":2400,""limitations"":[""allocation-unknown""],
          ""measurements"":{""fileCount"":1,""logicalBytes"":""1000000001"",""allocatedBytes"":null,
            ""allocatedKnownBytes"":""0"",""allocationUnknownFiles"":1,""estimatedReclaimableBytes"":null},
          ""coverage"":{""visitedEntries"":3,""eligibleFiles"":1,""matchedFiles"":1,""displayedFiles"":1,
            ""displayedDirectories"":0,""skippedSensitive"":1,""skippedLinks"":0,""skippedNames"":0,
            ""skippedOtherVolume"":0,""skippedHardLinks"":0,""skippedCloud"":0,""unreadable"":0,""invalidatedEntries"":0},
          ""files"":[{""path"":""sample.bin"",""logicalBytes"":""1000000001"",""allocatedBytes"":null,
            ""category"":""unknown"",""evidence"":""insufficient-metadata""}],
          ""directories"":{""rows"":[],""directFiles"":{""fileCount"":1,""logicalBytes"":""1000000001"",""allocatedBytes"":null,
            ""allocatedKnownBytes"":""0"",""allocationUnknownFiles"":1,""estimatedReclaimableBytes"":null},
            ""omitted"":{""fileCount"":0,""logicalBytes"":""0"",""allocatedBytes"":""0"",
            ""allocatedKnownBytes"":""0"",""allocationUnknownFiles"":0,""estimatedReclaimableBytes"":null}},
          ""categories"":[{""category"":""unknown"",""measurements"":{""fileCount"":1,""logicalBytes"":""1000000001"",
            ""allocatedBytes"":null,""allocatedKnownBytes"":""0"",""allocationUnknownFiles"":1,""estimatedReclaimableBytes"":null}}]
        }";

        // Two eligible files, only the large unknown-allocation file is above threshold.
        internal static Dictionary<string, object> MixedAllocation()
        {
            var result = Object(ResultJson);
            At(result, "coverage")["eligibleFiles"] = 2;
            var category = (Dictionary<string, object>)((IList)result["categories"])[0];
            foreach (var sum in new [] { At(result, "measurements"), At(category, "measurements"),
                    At(At(result, "directories"), "directFiles") })
            {
                sum["fileCount"] = 2;
                sum["logicalBytes"] = "1000004098";
                sum["allocatedKnownBytes"] = "8192";
            }
            return StorageScanContract.Result(Bytes(result), StorageScanContract.Request(Encoding.UTF8.GetBytes(RequestJson)));
        }

        public static string Run()
        {
            passed = 0;
            var request = StorageScanContract.Request(Encoding.UTF8.GetBytes(RequestJson));
            passed++;
            StorageScanContract.Result(Encoding.UTF8.GetBytes(ResultJson), request);
            passed++;
            foreach (string root in new [] {@"D:relative", @"\\remote\share", @"\\?\D:\fixture", @"D:\fixture\..", @"D:\fixture:ads", @"D:\secret\report"})
                Reject(() => {
                    var requestRecord = Object(RequestJson);
                    At(requestRecord, "selection")["localRoot"] = root;
                    StorageScanContract.Request(Bytes(requestRecord));
                });
            foreach (string bad in new [] { "", "{", RequestJson + "{}", RequestJson.Replace("\"version\":1", "\"version\":1,\"version\":1"),
                RequestJson.Replace("\"1000000000\"", "\"01\""), RequestJson.Replace("50000", "60000") })
                Reject(() => StorageScanContract.Request(Encoding.UTF8.GetBytes(bad)));
            foreach (Action<IDictionary<string, object>> mutate in new Action<IDictionary<string, object>>[] {
                d => At(d, "owner")["generation"] = 5,
                d => At(d, "scope")["localRoot"] = @"D:\fixture-sibling",
                d => At(d, "scope")["thresholdBytes"] = "2000000000",
                d => At(d, "coverage")["visitedEntries"] = 0,
                d => At(d, "coverage")["eligibleFiles"] = -1,
                d => At(d, "limits")["files"] = 21,
                d => ((IDictionary<string, object>)((IList)d["files"])[0])["logicalBytes"] = "1000000000",
                d => ((IDictionary<string, object>)((IList)d["files"])[0])["allocatedBytes"] = "9223372036854775808",
                d => ((IDictionary<string, object>)((IList)d["files"])[0])["path"] = "cookies.sqlite",
                d => ((IDictionary<string, object>)((IList)d["files"])[0])["path"] = @"..\outside.bin",
                d => { var rows = new ArrayList(); for (int i = 0; i < 21; i++) rows.Add(((IList)d["files"])[0]); d["files"] = rows; },
                d => At(d, "measurements")["allocatedBytes"] = "0",
                d => At(At(d, "directories"), "directFiles")["allocatedKnownBytes"] = "1",
                d => { var dirs = At(d, "directories"); var extra = At(dirs, "omitted");
                    extra["fileCount"] = 1; extra["logicalBytes"] = Int64.MaxValue.ToString(); },
                d => d["status"] = "cancelled",
                d => d["untrusted"] = true
            })
                Reject(() => {
                    var record = Object(ResultJson);
                    mutate(record);
                    StorageScanContract.Result(Bytes(record), request);
                });
            Reject(() => StorageScanContract.ReadFrame(new MemoryStream(new byte[] { 10, 0, 0 }), 16));
            Reject(() => StorageScanContract.ReadFrame(new MemoryStream(new byte[] { 20, 0, 0, 0 }), 16));
            string threshold;
            foreach (var candidate in new [] { "", "1", "0.000000001", "1,25", "9223372036.854775807", "0.0000000010" })
            {
                var known = new Dictionary<string, string> { { "", null }, { "1", "1000000000" },
                    { "0.000000001", "1" }, { "1,25", "1250000000" }, { "9223372036.854775807", "9223372036854775807" },
                    { "0.0000000010", "1" } };
                if (!StorageScanContract.TryThreshold(candidate, CultureInfo.GetCultureInfo("vi-VN"), out threshold)
                    || threshold != known[candidate]) throw new IOException("threshold-exact");
                passed++;
            }
            foreach (var candidate in new [] { "-1", "1e3", "0.0000000001", "9223372036.854775808", "1.000,00" })
            {
                if (StorageScanContract.TryThreshold(candidate, CultureInfo.GetCultureInfo("vi-VN"), out threshold))
                    throw new IOException("threshold-invalid");
                passed++;
            }
            return "storage-contract " + passed + "/43";
        }
    }
}
