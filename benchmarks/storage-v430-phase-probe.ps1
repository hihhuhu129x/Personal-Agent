param([Parameter(Mandatory)][string]$Fixture)
$ErrorActionPreference = 'Stop'
& python -B (Join-Path $PSScriptRoot 'storage-v430-benchmark-fixture.py') $Fixture | Out-Null
if ($LASTEXITCODE) { throw 'Unverified fixture' }
$root = Split-Path -Parent $PSScriptRoot
$code = ('StoragePolicy','StorageScanContract','StorageWindows' | ForEach-Object {
    [IO.File]::ReadAllText((Join-Path $root "desktop\$_.cs"))
}) -join [Environment]::NewLine
$points = [ordered]@{
 'string expected = Mapping(drive);'='PhaseProbe.Start(); string expected = Mapping(drive);';
 'Walk(current, branch, state, 0);'='PhaseProbe.Mark("rootOpenVerify"); Walk(current, branch, state, 0); PhaseProbe.Mark("walk");';
 'DateTime observed = DateTime.UtcNow;'='PhaseProbe.Mark("commitAndRootRechecks"); DateTime observed = DateTime.UtcNow;';
 'report["categories"] = categories;'='report["categories"] = categories; PhaseProbe.Mark("aggregation");';
 'return StorageScanContract.Serialize(result);'='PhaseProbe.Mark("releasePins"); var bytes = StorageScanContract.Serialize(result); PhaseProbe.Mark("serialization"); return bytes;'
}
foreach ($key in $points.Keys) {
 if ([regex]::Matches($code,[regex]::Escape($key)).Count -ne 1) { throw "Observation point changed: $key" }
 $code=$code.Replace($key,$points[$key])
}
$code += @"
namespace PersonalAgent {
 using System.Collections.Generic;
 using System.Diagnostics;
 using System.Web.Script.Serialization;
 public static class PhaseProbe {
    static readonly Dictionary<string,double> Phases = new Dictionary<string,double>();
    static long last;
    internal static void Start() { last = Stopwatch.GetTimestamp(); }
    internal static void Mark(string phase) {
        long now = Stopwatch.GetTimestamp();
        Phases.Add(phase,(now-last)*1000.0/Stopwatch.Frequency);
        last = now;
    }
    public static string Run(string scope) {
        var request = StorageScanContract.EncodeRequest(scope,null,"phase-diagnostic",1);
        var bytes = StorageWindows.Work(request,()=>false,null);
        var result = StorageScanContract.Result(bytes,StorageScanContract.Request(request));
        return new JavaScriptSerializer().Serialize(new { diagnosticOnly=true, phasesMs=Phases,status=result["status"],coverage=result["coverage"] });
    }
 }
}
"@
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Web.Extensions,System.Runtime.Serialization,System.Xml
[PersonalAgent.PhaseProbe]::Run((Join-Path $Fixture 'tree-50k'))
