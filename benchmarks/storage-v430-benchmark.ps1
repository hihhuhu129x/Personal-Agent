param([Parameter(Mandatory)][string]$Fixture,[Parameter(Mandatory)][string]$Evidence,[switch]$PipeOwnership)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$Fixture = [IO.Path]::GetFullPath($Fixture)
$Evidence = [IO.Path]::GetFullPath($Evidence)
if ((Split-Path -Parent $Fixture) -ine (Split-Path -Parent $root) -or
    (Split-Path -Leaf $Fixture) -cnotmatch '^PA-S07-[a-f0-9]{32}$') { throw 'Invalid fixture scope' }
if ((Split-Path -Parent $Evidence) -ine (Join-Path $root 'dist') -or (Test-Path -LiteralPath $Evidence)) { throw 'Use new evidence directory in dist' }
function Verify-Fixture {
    & python -B (Join-Path $PSScriptRoot 'storage-v430-benchmark-fixture.py') $Fixture
    if ($LASTEXITCODE -ne 0) { throw 'Independent fixture oracle failed' }
}
Verify-Fixture
$null = New-Item -ItemType Directory -Path $Evidence
$disk = Get-Partition -DriveLetter $Fixture.Substring(0,1) | Get-Disk
$physical = @(Get-PhysicalDisk | Where-Object DeviceId -eq $disk.Number)
$volume = Get-Volume -DriveLetter $Fixture.Substring(0,1)
$cpu = Get-CimInstance Win32_Processor
$os = Get-CimInstance Win32_OperatingSystem
$defender = Get-MpComputerStatus -ErrorAction SilentlyContinue
@{ commit=(git -C $root rev-parse HEAD); osBuild=$os.BuildNumber; cpu=$cpu.Name; load=$cpu.LoadPercentage;
   ramKiB=$os.TotalVisibleMemorySize; disk=$disk.FriendlyName; media=@($physical.MediaType); fs=$volume.FileSystem;
   power=(powercfg /getactivescheme); defenderRealtime=$defender.RealTimeProtectionEnabled;
   node=(node --version); clr=$PSVersionTable.CLRVersion.ToString(); standardUserVerified=$true;
   oracleSha256=(Get-FileHash -LiteralPath (Join-Path $Fixture 'fixture-manifest.json')).Hash
} | ConvertTo-Json | Set-Content -Encoding UTF8 -LiteralPath (Join-Path $Evidence 'host.json')
if ($volume.FileSystem -ne 'NTFS' -or $physical.Count -ne 1 -or $physical[0].MediaType -ne 'SSD') { throw 'SSD NTFS gate unverified' }
$files = 'AgentWindow','SmartDiagnosticsPage','OptimizerWindows','OptimizerPage','CleanerWindows','CleanerPage','StoragePolicy',
    'StorageScanContract','StorageWorkerLoader','StorageScanBridge','StorageScratch','StoragePage'
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $root ("desktop\" + $_ + ".cs"))) }) -join [Environment]::NewLine
foreach ($name in 'storage-v430-contract.cs','storage-v430-gui-probe.cs','storage-v430-benchmark.cs') {
    $code += [Environment]::NewLine + [IO.File]::ReadAllText((Join-Path $PSScriptRoot $name))
}
$points = [ordered]@{
 'if (!integrity.Verify()) throw new IOException("storage-integrity");'='StorageGuiProbe.Preparing = Stopwatch.GetTimestamp(); if (!integrity.Verify()) throw new IOException("storage-integrity");';
 'return prepared;'='StorageGuiProbe.Prepared = Stopwatch.GetTimestamp(); return prepared;';
 'public static class StorageGuiProbe'='public static partial class StorageGuiProbe';
 'var lifecycle = new StorageScanBridge.Lifecycle();'='var lifecycle = new StorageScanBridge.Lifecycle(); StorageGuiProbe.Flight = lifecycle; StorageGuiProbe.Dispatch = Stopwatch.GetTimestamp();';
 'if (!StartBinaryProcess(process)) throw new IOException("storage-process-unavailable");'='if(lifecycle != null) StorageGuiProbe.Spawn = Stopwatch.GetTimestamp(); if (!StartBinaryProcess(process)) throw new IOException("storage-process-unavailable");';
 'if (lifecycle != null) Volatile.Write(ref lifecycle.Pid, process.Id);'='if (lifecycle != null) { Volatile.Write(ref lifecycle.Pid, process.Id); StorageGuiProbe.CaptureOwners(job,process); } StorageGuiProbe.Sample(job,process);';
 'StorageScanContract.WriteFrame(stdin, requestBytes, StorageScanContract.RequestLimit);'='Interlocked.Exchange(ref StorageGuiProbe.Ready,Stopwatch.GetTimestamp()); if(StorageGuiProbe.HoldForTimeout) stdout.ReadByte(); StorageScanContract.WriteFrame(stdin, requestBytes, StorageScanContract.RequestLimit);';
 'var frame = StorageScanContract.ReadFrame(stdout, StorageScanContract.ResultLimit);'='StorageGuiProbe.Marker = Stopwatch.GetTimestamp(); var frame = StorageScanContract.ReadFrame(stdout, StorageScanContract.ResultLimit);';
 'storagePage.Present(report);'='StorageGuiProbe.Report = report; StorageGuiProbe.Bind = Stopwatch.GetTimestamp(); storagePage.Present(report); StorageGuiProbe.Bound = Stopwatch.GetTimestamp();'
}
$points['if (errors.IsFaulted || errors.Status == TaskStatus.RanToCompletion && errors.Result != -1)']='if (!process.HasExited) StorageGuiProbe.Sample(job,process); if (errors.IsFaulted || errors.Status == TaskStatus.RanToCompletion && errors.Result != -1)'
if ($PipeOwnership) {
    $points['stdin.WriteByte(0x18); stdin.Flush();']='stdin.WriteByte(0x18); stdin.Flush(); StorageGuiProbe.StopFrameFlushed = Stopwatch.GetTimestamp();'
    $points['lifecycle.JobEmpty = empty;']='lifecycle.JobEmpty = empty; if (empty) StorageGuiProbe.EmptyObserved = Stopwatch.GetTimestamp();'
    $points['lifecycle.ChildExited = process.HasExited;']='lifecycle.ChildExited = process.HasExited; if(lifecycle.ChildExited) StorageGuiProbe.ExitObserved = Stopwatch.GetTimestamp();'
    $points['var errorPipe = process.StandardError.BaseStream;']='var errorPipe = process.StandardError.BaseStream; StorageGuiProbe.CaptureOwners(job,process);'
    $branch = 'if (!job.Attach(process))'
    $anchor = 'StorageGuiProbe.CaptureOwners(job,process);' + [Environment]::NewLine + '                ' + $branch
    $points[$anchor]=$anchor.Replace($branch,'if (StorageGuiProbe.FailAttach || !job.Attach(process))')
    $points['routineLease.ReleaseMutex();']='StorageGuiProbe.ObserveRelease(); routineLease.ReleaseMutex();'
    $points['if (token.IsCancellationRequested || IsDisposed) return;']='if (StorageGuiProbe.HoldProgress) StorageGuiProbe.WaitForRelease(); if (token.IsCancellationRequested || IsDisposed) return;'
}
foreach ($anchor in $points.Keys) {
    if ([regex]::Matches($code,[regex]::Escape($anchor)).Count -ne 1) { throw "Changed observation point $anchor" }
    $code = $code.Replace($anchor,$points[$anchor])
}
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml
$node = (Get-Command node.exe).Source
if ($PipeOwnership) {
    [PersonalAgent.StorageGuiProbe]::FocusedPipes($root,$node,$Fixture,$Evidence)
    exit 0
}
foreach ($cohort in 'tree-10k','mixed-size','tree-50k','cycles','timeout','close') {
    [PersonalAgent.StorageGuiProbe]::Benchmark($root,$node,$Fixture,$Evidence,$cohort)
    Verify-Fixture
}

& python -B (Join-Path $PSScriptRoot 'storage-v430-benchmark-summary.py') $Evidence
exit $LASTEXITCODE
