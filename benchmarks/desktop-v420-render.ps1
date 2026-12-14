param([string]$Source = (Get-Location).Path)
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path -LiteralPath $Source).Path
$files = 'AgentWindow.cs','SmartDiagnosticsPage.cs','OptimizerWindows.cs','OptimizerPage.cs','CleanerWindows.cs','CleanerPage.cs'
$files += @('StoragePolicy.cs','StorageScanContract.cs','StorageWorkerLoader.cs','StorageScanBridge.cs','StorageScratch.cs','StoragePage.cs' | Where-Object { Test-Path -LiteralPath (Join-Path $Source ('desktop/' + $_)) })
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $Source ('desktop/' + $_))) }) -join [Environment]::NewLine
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml -WarningAction SilentlyContinue
$json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$fixture = [IO.File]::ReadAllText((Join-Path $Source 'tests/fixtures/desktop-v420.json'))
$flags = [Reflection.BindingFlags]'NonPublic,Instance,Static'
$runType = ([PersonalAgent.AgentWindow]).Assembly.GetType('PersonalAgent.DiagnosticRun',$true)
$run = $runType.GetConstructors($flags)[0].Invoke(@([long]1,[long]1,'checkup',''))
$renderer = ([PersonalAgent.AgentWindow]).Assembly.GetType('PersonalAgent.SmartDiagnosticsPage',$true).GetMethod('Render',$flags)
function Report([string]$state) {
    $result = $json.DeserializeObject($fixture)['checkup']
    if ($state -eq 'normal') {
        $result['measurements']['system']['cpu']['utilizationPercent'] = 14
        $result['measurements']['system']['memory']['usedPercent'] = 55
        $result['findings'] = [object[]]@()
    }
    if ($state -eq 'missing') {
        $result['status'] = 'partial'
        $result['measurements']['processes']['status'] = 'unavailable'
        $result['measurements']['processes']['code'] = 'checkup-timeout'
        $result['findings'] = [object[]]@()
    }
    $renderer.Invoke($null,@($run,$result,$result['status']))
}
$high = Report 'high'
$normal = Report 'normal'
$missing = Report 'missing'
if (!$high.Contains('87,0%') -or !$high.Contains('85,0%') -or !$high.Contains('Top CPU') -or !$high.Contains('Top RAM')) {
    throw 'High fixture lost measured evidence or ranks'
}
if (!$normal.Contains('14,0%') -or $normal.Contains('85,0%')) { throw 'Normal fixture inherited a high finding' }
if (!$missing.Contains('87,0%') -or !$missing.Contains('checkup-timeout')) { throw 'Partial fixture lost valid system data or missing reason' }
[pscustomobject]@{HighChars=$high.Length;NormalChars=$normal.Length;PartialChars=$missing.Length} | ConvertTo-Json
