param([Parameter(Mandatory)][string]$Fixture,[Parameter(Mandatory)][string]$LargeFixture,[Parameter(Mandatory)][string]$Evidence,[switch]$PendingClose,[ValidateSet(0,96,120,144)][int]$NativeDpi = 0)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
function Owned-Batch([string]$Path) {
    $full = (Resolve-Path -LiteralPath $Path).Path
    $name = [IO.Path]::GetFileName($full)
    if ((Split-Path -Parent $full) -ine (Join-Path $root 'dist') -or
        $name -cnotmatch '\Astorage-v430-fixture-[a-f0-9]{32}\z' -or
        ((Get-Item -LiteralPath $full).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unverified fixture path' }
    $receipt = Get-Content -Raw -LiteralPath (Join-Path $full 'owner.json') | ConvertFrom-Json
    if ($receipt.fixtureId -cne $name -or $receipt.version -ne 1) { throw 'Unverified fixture owner' }
    return $full
}
$fixtureRoot = Owned-Batch $Fixture
$largeRoot = Owned-Batch $LargeFixture
$artifactRoot = [IO.Path]::GetFullPath($Evidence)
if ((Split-Path -Parent $artifactRoot) -ine (Join-Path $root 'dist') -or (Test-Path -LiteralPath $artifactRoot)) {
    throw 'Evidence must be a new local directory in dist'
}
[IO.Directory]::CreateDirectory($artifactRoot) | Out-Null
$files = @('desktop/AgentWindow.cs','desktop/SmartDiagnosticsPage.cs','desktop/OptimizerWindows.cs','desktop/OptimizerPage.cs',
    'desktop/CleanerWindows.cs','desktop/CleanerPage.cs','desktop/StoragePolicy.cs','desktop/StorageScanContract.cs',
    'desktop/StorageWorkerLoader.cs','desktop/StorageScanBridge.cs','desktop/StorageScratch.cs','desktop/StoragePage.cs',
    'benchmarks/storage-v430-contract.cs','benchmarks/storage-v430-gui-probe.cs')
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $root $_)) }) -join [Environment]::NewLine
if ($NativeDpi) {
    # Keep a real worker busy long enough for the prescribed UI observation.
    $point = 'StorageScanContract.WriteFrame(stdin, requestBytes, StorageScanContract.RequestLimit);'
    if ([regex]::Matches($code,[regex]::Escape($point)).Count -ne 1) { throw 'Missing request boundary' }
    $code = $code.Replace($point,'token.WaitHandle.WaitOne(3500); token.ThrowIfCancellationRequested();' + [Environment]::NewLine + $point)
}
if ($PendingClose) {
    $point = 'if (token.IsCancellationRequested || IsDisposed) return;'
    if ([regex]::Matches($code, [regex]::Escape($point)).Count -ne 1) { throw 'Progress observer location changed' }
    $code = $code.Replace($point, 'StorageGuiProbe.WaitForRelease();' + [Environment]::NewLine + $point)
}
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml
$node = (Get-Command node.exe -CommandType Application).Source
$report = if ($NativeDpi) {
    [PersonalAgent.StorageGuiProbe]::NativeLayout($root,$node,$largeRoot,$artifactRoot,$NativeDpi)
} elseif ($PendingClose) {
    [PersonalAgent.StorageGuiProbe]::PendingClose($root,$node,$largeRoot)
} else { [PersonalAgent.StorageGuiProbe]::Run($root,$node,$fixtureRoot,$largeRoot,$artifactRoot) }
[IO.File]::WriteAllText((Join-Path $artifactRoot 'result.json'),$report,[Text.UTF8Encoding]::new($false))
$report
$artifactRoot
