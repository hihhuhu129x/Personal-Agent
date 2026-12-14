param([Parameter(Mandatory)][string]$Fixture, [switch]$LifecycleBarrier, [switch]$CommitBarriers, [switch]$Boundary, [switch]$AllocationAudit)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$verified = [IO.Path]::GetFullPath($Fixture)
$fixtureParent = [IO.Path]::Combine($root, 'dist')
$owner = [IO.Path]::Combine([IO.Path]::GetDirectoryName($verified), 'owner.json')
$batch = [IO.Path]::GetDirectoryName($verified)
$name = [IO.Path]::GetFileName($batch)
if ($name -notmatch '\Astorage-v430-fixture-[a-f0-9]{32}\z' -or
    [IO.Path]::GetDirectoryName($batch) -ine $fixtureParent -or
    [IO.Path]::GetFileName($verified) -cne 'edge' -or
    -not (Test-Path -LiteralPath $owner -PathType Leaf)) { throw 'Fixture was not created by the Stage 1 harness' }
foreach ($path in @($owner, $verified, $batch, $fixtureParent, $root,
        (Join-Path $batch 'race-root'), (Join-Path $batch 'race-branch'))) {
    if ((Get-Item -LiteralPath $path -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unverified fixture path' }
}
$receipt = Get-Content -LiteralPath $owner -Raw | ConvertFrom-Json
if ($receipt.fixtureId -cne $name -or $receipt.version -ne 1) { throw 'Unverified fixture owner' }
$files = @('desktop/AgentWindow.cs','desktop/SmartDiagnosticsPage.cs','desktop/OptimizerPage.cs','desktop/OptimizerWindows.cs',
    'desktop/CleanerPage.cs','desktop/CleanerWindows.cs','desktop/StoragePolicy.cs','desktop/StorageScanContract.cs',
    'desktop/StorageWorkerLoader.cs','desktop/StorageScanBridge.cs','desktop/StorageScratch.cs','desktop/StoragePage.cs','desktop/StorageWindows.cs','benchmarks/storage-v430-stage-probe.cs','benchmarks/storage-v430-boundary.cs')
$code = ($files | ForEach-Object { [IO.File]::ReadAllText([IO.Path]::Combine($root, $_)) }) -join [Environment]::NewLine
if ($CommitBarriers) {
    # Insert observation points in the harness assembly only. The prepared child loads verified production bytes.
    $points = [ordered]@{
        'StorageScanContract.WriteFrame(stdin, requestBytes, StorageScanContract.RequestLimit);' =
            'StorageStageProbe.BeforeRequest(stdout);'
        'var result = StorageScanContract.Result(frame, request);' =
            'StorageStageProbe.FramePoint("before-validate");'
        'return new StorageBridgeReply(null, result);' = 'StorageStageProbe.FramePoint("after-validate");'
        'Duplicates(root, new HashSet<Identity>(), reused);' =
            'if (StorageStageProbe.DuplicateSample) root.Children[1].Files[0].Id = root.Children[0].Files[0].Id;'
        'return Build(state, branch, drive, current, () => VerifyRoot(state, expected, drive, pins, names, ids));' = 'StorageStageProbe.BeforeBuild();'
    }
    foreach ($point in $points.Keys) {
        if ([regex]::Matches($code, [regex]::Escape($point)).Count -ne 1) { throw 'Barrier location changed' }
        $code = $code.Replace($point, $points[$point] + [Environment]::NewLine + $point)
    }
}
if ($Boundary) {
    $anchor = 'if (clock.ElapsedMilliseconds >= DeadlineMs) throw new TimeoutException();'
    $first = $code.IndexOf($anchor, [StringComparison]::Ordinal)
    if ($first -lt 0) { throw 'Missing Job sampling point' }
    $code = $code.Insert($first, 'if (lifecycle != null) StorageBoundaryProbe.ObserveJob(job, process.Id);' + [Environment]::NewLine)
}
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml
if ($AllocationAudit) {
    [PersonalAgent.StorageStageProbe]::AllocationAudit($root,$verified)
} elseif ($Boundary) {
    $tree = Join-Path $batch 'tree-50k'
    if ((Get-Item -LiteralPath $tree -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unverified fixture tree' }
    $signature = Get-AuthenticodeSignature -LiteralPath (Join-Path ([Environment]::SystemDirectory) 'conhost.exe')
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') {
        throw 'Unverified Windows console host'
    }
    $scope = Join-Path $fixtureParent ('stage4-boundary-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $scope -ErrorAction Stop | Out-Null
    [IO.File]::WriteAllText((Join-Path $scope 'report & echo STAGE4.txt'),'fixture')
    [IO.File]::WriteAllText((Join-Path $scope 'cookies-STAGE4-PRIVATE.sqlite'),'fixture')
    [PersonalAgent.StorageBoundaryProbe]::Run($root,$scope,$tree)
} elseif ($CommitBarriers) {
    [PersonalAgent.StorageStageProbe]::CommitBarriers($root, $batch)
} elseif ($LifecycleBarrier) {
    $tree = Join-Path $batch 'tree-50k'
    if ((Get-Item -LiteralPath $tree -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unverified fixture tree' }
    [PersonalAgent.StorageStageProbe]::CancelBarrier($root, $tree)
} else {
    [PersonalAgent.StorageStageProbe]::Run($root,$verified)
}
