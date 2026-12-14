param([string]$Source=(Get-Location).Path,[ValidateSet('','visited','eligible','limit','rows','scope','threshold','bytes')][string]$Mutant='')
$ErrorActionPreference='Stop'
$source=(Resolve-Path -LiteralPath $Source).Path
$file=Join-Path $source 'desktop/SmartDiagnosticsPage.cs'
$code=[IO.File]::ReadAllText($file)
if ($Mutant) {
    $mutations=@{
        visited=@(' || visited < eligible','')
        eligible=@('!ScanCount(eligible) || visited < eligible','!eligible.HasValue || visited < eligible')
        limit=@('Number(Map(result, "limits"), "results") != 20 || ','')
        rows=@(' || files.Count > 20','')
        scope=@(' || Word(result, "directory") != scope','')
        threshold=@(' || (echoedThreshold && Number(result, "thresholdBytes") != thresholdBytes.Value)','')
        bytes=@('!ScanCount(bytes)','!bytes.HasValue')
    }
    $old,$new=$mutations[$Mutant]
    if (!$code.Contains($old)) { throw "Mutation anchor missing: $Mutant" }
    $code=$code.Replace($old,$new)
    if ($Mutant -eq 'eligible') {
        # Both bounds protect negative eligible values. Let the test catch the combined regression.
        $code=$code.Replace('files.Count > eligible','(eligible >= 0 && files.Count > eligible)')
    }
}
Add-Type -TypeDefinition $code -ReferencedAssemblies System,System.Core -IgnoreWarnings -WarningAction SilentlyContinue
Add-Type -AssemblyName System.Web.Extensions
$json=New-Object System.Web.Script.Serialization.JavaScriptSerializer
$script:format=[AppDomain]::CurrentDomain.GetAssemblies() | ForEach-Object { $_.GetType('PersonalAgent.SmartDiagnosticsPage',$false) } |
    Where-Object { $_ } | Select-Object -First 1
$script:render=$script:format.GetMethod('RenderCapacityScan',[Reflection.BindingFlags]'Static,NonPublic')
function Fixture {
    @{
        schemaVersion=1;kind='pc-large-files';status='partial';directory='C:\';drive='C:';interpretation='size-only'
        thresholdBytes=1000000000
        limits=@{results=20}
        coverage=@{visitedEntries=34;eligibleFiles=25;skippedSensitive=3;skippedLinks=2;skippedNames=1;skippedOtherVolume=1;unreadable=1}
        displayedRows=1;observedFiles=25;verifiedAboveThreshold=1
        files=@(@{path='valid.bin';bytes=2000000001})
    }
}
function Render-Fixture($record,[string]$operation='large-files') {
    $result=$json.DeserializeObject(($record | ConvertTo-Json -Depth 8 -Compress))
    $threshold=if($operation -eq 'large-files'){[long]1000000000}else{$null}
    $render.Invoke($null,@($result,$operation,'C:\',$threshold,$record.status))
}
if (-not (Render-Fixture (Fixture))) { throw 'Valid file rendering control failed' }
$folder=Fixture
$folder.Remove('thresholdBytes')
$folder.Remove('verifiedAboveThreshold')
$folder.kind='pc-folder-usage'
$folder.interpretation='observed-logical-bytes'
$folder.status='completed'
$folder.observedBytes=2
$folder.files=@(@{path='data/cache.bin';bytes=2})
$folder.directories=@(@{path='data';bytes=2})
$folder.categories=@(@{category='cache';files=1;bytes=2})
$folderText=Render-Fixture $folder 'folder-usage'
if (!$folderText -or !$folderText.Contains('Cache: 1') -or !$folderText.Contains('data/cache.bin')) {
    throw 'Valid folder rendering lost classification or rows'
}
$cases=[ordered]@{
    visited={param($r) $r.coverage.visitedEntries=24}
    eligible={param($r) $r.coverage.eligibleFiles=-1;$r.observedFiles=-1;$r.files=@();$r.displayedRows=0;$r.verifiedAboveThreshold=0}
    limit={param($r) $r.limits.results=21}
    rows={param($r) $r.files=@(1..21 | ForEach-Object {@{path="file-$_.bin";bytes=2000000001}});$r.displayedRows=21;$r.verifiedAboveThreshold=21}
    scope={param($r) $r.directory='C:\different'}
    threshold={param($r) $r.thresholdBytes=1000000001}
    bytes={param($r) $r.files[0].bytes=2000000001.5}
    boundary={param($r) $r.files[0].bytes=1000000000}
    type={param($r) $r.files[0].bytes='2000000001'}
}
foreach($key in $cases.Keys) {
    $result=Fixture
    & $cases[$key] $result
    if ($null -ne (Render-Fixture $result)) { throw "Render guard admitted: $key" }
}
"Scan renderer passed $($cases.Count) negative cases and both valid controls."
