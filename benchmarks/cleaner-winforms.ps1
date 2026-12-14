param([string]$Source=(Get-Location).Path,[Parameter(Mandatory=$true)][string]$Evidence,
    [ValidateSet('Stage1','Confirm','Lifecycle','Integrity','Native','Full','Identity','Scope','EarlySuccess','Progress','Canonical')][string]$Mode='Stage1',[ValidateSet(96,120,144)][int]$ExpectedDpi=120)
$ErrorActionPreference='Stop'
$local = [Environment]::GetFolderPath('LocalApplicationData')
if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($local)).DriveFormat -ne 'NTFS') { throw 'Fixture requires NTFS' }
for ($dir=[IO.DirectoryInfo]::new($local); $null -ne $dir; $dir=$dir.Parent) {
    if ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Redirected fixture ancestor' }
}
$nonce = [Guid]::NewGuid().ToString('N')
$parent = Join-Path $local ('PA440-Fixture-' + $nonce)
if (Test-Path -LiteralPath $parent) { throw 'Fixture already exists' }
$null = New-Item -ItemType Directory -Path $parent
$marker = [IO.File]::Open((Join-Path $parent 'owner.txt'), 'CreateNew', 'Write', 'None')
try {
    $bytes = [Text.Encoding]::ASCII.GetBytes($nonce)
    $marker.Write($bytes,0,$bytes.Length)
} finally { $marker.Dispose() }
[IO.Directory]::CreateDirectory($Evidence) | Out-Null
$files=@('AgentWindow','SmartDiagnosticsPage','OptimizerWindows','OptimizerPage','CleanerWindows','CleanerPage','StoragePolicy','StorageScanContract','StorageWorkerLoader','StorageScanBridge','StorageScratch','StoragePage' | Where-Object {
    Test-Path -LiteralPath (Join-Path $Source "desktop\$_.cs")
})
$code=($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $Source "desktop\$_.cs")) }) -join [Environment]::NewLine
function Edit-Probe([string]$Code,[string]$Before,[string]$After) {
    if (!$Code.Contains($Before)) { throw "Mutation anchor missing in $Mode" }
    $Code.Replace($Before,$After)
}
$code=Edit-Probe $code 'new CleanerWindows(root)' 'new CleanerWindows(CleanerProbe.Root,true)'
$expected=@{
    Identity='replacement sentinel lost'
    Scope='outside sentinel lost'
    EarlySuccess='count differs from actual deletion'
    Progress='progress failure preserves verified result and stops dispatch'
    Canonical='canonical root preserves exact leaf spelling'
}
if ($Mode -eq 'Identity') { $code=Edit-Probe $code 'if (!item.Data.Matches(info) || item.Change != ChangeTime(file))' 'if (false)' }
if ($Mode -eq 'Scope') {
    $code=Edit-Probe $code 'if ((Metadata(held).Attributes & (Reparse | DirectoryFlag)) != DirectoryFlag ||' 'if (false &&'
    $code=Edit-Probe $code '0x02000000 | OpenReparse' '0x02000000'
    $code=Edit-Probe $code '!String.Equals(FinalPath(file), Path.Combine(FinalPath(batch.Root), name), StringComparison.Ordinal)' 'false'
}
if ($Mode -eq 'EarlySuccess') { $code=Edit-Probe $code 'catch (Win32Exception e) { reason = ErrorReason(e); }' 'catch (Win32Exception) { reason = null; }' }
if ($Mode -eq 'Progress') { $code=Edit-Probe $code 'progress(i + 1);' 'try { progress(i + 1); } catch (Exception) { }' }
if ($Mode -eq 'Canonical') {
    $code=Edit-Probe $code 'Path.Combine(FinalPath(batch.Root), name), StringComparison.Ordinal' 'Path.Combine(root, name), StringComparison.Ordinal'
}
$code=Edit-Probe $code 'if (!names.MoveNext()) break;' 'CleanerProbe.BeforeEnumerate(clock); if (!names.MoveNext()) break;'
$code=Edit-Probe $code 'var batch = new Batch();' 'CleanerProbe.RecordScan(); var batch = new Batch();'
$code=Edit-Probe $code 'if (token.IsCancellationRequested) return "Đã hủy";' 'CleanerProbe.BeforeDisposition(FinalPath(file)); if (token.IsCancellationRequested) return "Đã hủy";'
$code=Edit-Probe $code 'byte remove = 1;' 'CleanerProbe.RecordDisposition(); byte remove = 1;'
$code=Edit-Probe $code 'if (!SetFileInformationByHandle(file, 4, ref remove, 1)) throw new Win32Exception(Marshal.GetLastWin32Error());' 'if (!SetFileInformationByHandle(file, 4, ref remove, 1)) throw new Win32Exception(Marshal.GetLastWin32Error()); if (CleanerProbe.dispositionCompleted != null) CleanerProbe.dispositionCompleted();'
$storageEntry = 'internal StorageBridgeReply Run(byte[] requestBytes, CancellationToken token, Action<int> progress, Lifecycle lifecycle = null)'
if ([regex]::Matches($code,[regex]::Escape($storageEntry)).Count -ne 1) { throw 'Storage observation anchor changed' }
$code = [regex]::Replace($code,[regex]::Escape($storageEntry)+'\s*\{',[Text.RegularExpressions.MatchEvaluator]{
    param($m)
    $m.Value+' Interlocked.Increment(ref CleanerProbe.storageDispatches);'
})
$code += [Environment]::NewLine + [IO.File]::ReadAllText((Join-Path $Source 'benchmarks\cleaner-winforms-probe.cs'))
Add-Type -TypeDefinition ("#define CLEANER_FIXTURE" + [Environment]::NewLine + $code) -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml -IgnoreWarnings -WarningAction SilentlyContinue
[Windows.Forms.Application]::EnableVisualStyles()
$node=(Get-Command node.exe -CommandType Application).Source
[PersonalAgent.CleanerProbe]::CheckOwner($parent,$nonce)
if ($Mode -eq 'Native') {
    [PersonalAgent.CleanerProbe]::NativeLayout($Source,$node,$parent,$Evidence,$nonce,$ExpectedDpi)
    return
}
if ($Mode -eq 'Integrity') {
    [PersonalAgent.CleanerProbe]::ValidateIntegrity($Source,$node,$parent,$Evidence,$nonce)
    $secondNonce=[Guid]::NewGuid().ToString('N')
    $second=Join-Path (Split-Path -Parent $PSScriptRoot) "dist/PA440-Second-$secondNonce"
    if ([IO.Path]::GetPathRoot($parent) -ne [IO.Path]::GetPathRoot($second) -and
        [IO.DriveInfo]::new([IO.Path]::GetPathRoot($second)).DriveFormat -eq 'NTFS') {
        $second = [IO.Path]::GetFullPath($second)
        for ($dir=[IO.DirectoryInfo]::new((Split-Path -Parent $second)); $null -ne $dir; $dir=$dir.Parent) {
            if (!$dir.Exists -or ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe second volume ancestor' }
        }
        $null=New-Item -ItemType Directory -Path $second
        [IO.File]::WriteAllText((Join-Path $second 'owner.txt'),$secondNonce)
        [IO.File]::WriteAllText((Join-Path $second 'sentinel.tmp'),'synthetic second volume')
        $junction=Join-Path $parent 'cross-volume'
        $null=New-Item -ItemType Junction -Path $junction -Target $second
        [PersonalAgent.CleanerProbe]::CrossVolume($parent,$nonce,$junction,$second,$secondNonce)
    } else { 'UNTESTED C05 second fixed NTFS volume unavailable' }
    'UNTESTED C05 separate Windows profile: no authorized second-profile fixture'
    return
}
if ($Mode -eq 'Lifecycle') {
    [PersonalAgent.CleanerProbe]::Lifecycle($Source,$node,$parent,$Evidence,$nonce)
    return
}
if ($Mode -eq 'Confirm') {
    [PersonalAgent.CleanerProbe]::Confirm($Source,$node,$parent,$Evidence,$nonce)
    return
}
if ($Mode -eq 'Stage1') {
    $root = Join-Path $parent 'Temp'
    $outside = Join-Path $parent 'Temp-sibling'
    $null = New-Item -ItemType Directory -Path $root,$outside
    $null = New-Item -ItemType Junction -Path (Join-Path $root 'junction.tmp') -Target $outside
    $ads = Join-Path $root 'stream.tmp'
    [IO.File]::WriteAllText($ads,'stream')
    Set-Content -LiteralPath $ads -Stream extra -Value 'stage1-sentinel'
    [IO.File]::SetCreationTimeUtc($ads,[DateTime]::UtcNow.AddDays(-9))
    [IO.File]::SetLastWriteTimeUtc($ads,[DateTime]::UtcNow.AddDays(-9))
    [PersonalAgent.CleanerProbe]::StageOne($Source,$node,$parent,$Evidence,$nonce)
    if ((Get-Content -LiteralPath $ads -Stream extra -Raw).TrimEnd() -ne 'stage1-sentinel') { throw 'ADS sentinel changed' }
    return
}
$temp=Join-Path $parent 'Temp'
$outside=Join-Path $parent 'outside'
$null=New-Item -ItemType Directory -Path $temp,$outside
$null=New-Item -ItemType Junction -Path (Join-Path $temp 'junction.tmp') -Target $outside
foreach ($leaf in 'stream.tmp','access.tmp') {
    $file=Join-Path $temp $leaf
    [IO.File]::WriteAllText($file, $(if ($leaf -eq 'stream.tmp') { 'stream' } else { 'acl' }))
    if ($leaf -eq 'stream.tmp') { Set-Content -LiteralPath $file -Stream extra -Value 'stream payload' }
    [IO.File]::SetCreationTimeUtc($file,[DateTime]::UtcNow.AddDays(-9))
    [IO.File]::SetLastWriteTimeUtc($file,[DateTime]::UtcNow.AddDays(-9))
}
try {
    [PersonalAgent.CleanerProbe]::Run($parent,$nonce,$Mode)
} catch {
    $cause=$_.Exception.GetBaseException()
    if ($Mode -ne 'Full' -and $cause -is [InvalidOperationException] -and $cause.Message -ceq $expected[$Mode]) {
        "$Mode caught at behavior assertion: $($cause.Message)"
        return
    }
    throw
}
if ($Mode -ne 'Full') { throw "Mutation passed without the expected assertion in $Mode" }
if ((Get-Content -LiteralPath (Join-Path $temp 'stream.tmp') -Stream extra -Raw).TrimEnd() -ne 'stream payload') { throw 'ADS sentinel changed' }
