param([string]$Source = (Get-Location).Path)
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path -LiteralPath $Source).Path
$files = 'AgentWindow.cs','SmartDiagnosticsPage.cs','OptimizerWindows.cs','OptimizerPage.cs','CleanerWindows.cs','CleanerPage.cs'
$files += @('StoragePolicy.cs','StorageScanContract.cs','StorageWorkerLoader.cs','StorageScanBridge.cs','StorageScratch.cs','StoragePage.cs' | Where-Object { Test-Path -LiteralPath (Join-Path $Source ('desktop/' + $_)) })
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $Source ('desktop/' + $_))) }) -join [Environment]::NewLine
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml -WarningAction SilentlyContinue
Add-Type -AssemblyName System.Windows.Forms
$window = New-Object PersonalAgent.AgentWindow($Source,(Get-Command node.exe -CommandType Application).Source)
try {
    $window.Show()
    [Windows.Forms.Application]::DoEvents()
    $flags = [Reflection.BindingFlags]'Instance,NonPublic'
    $type = $window.GetType()
    $current = $type.GetProperty('Current',$flags).GetValue($window,$null)
    if ($current.Operation -ne 'overview') { throw 'Startup route is not overview' }
    foreach ($name in 'cpuValue','ramValue','diskValue') {
        if ($type.GetField($name,$flags).GetValue($window).Text -ne [char]0x2014) { throw "Startup measured $name" }
    }
    $buttons = @($type.GetField('navigationLinks',$flags).GetValue($window))
    $report = $type.GetField('diagnosticReport',$flags).GetValue($window)
    $active = $type.GetField('active',$flags)
    $intent = $type.GetField('foregroundIntent',$flags)
    $outcomes = foreach ($operation in 'diagnose','processes','checkup') {
        $button = @($buttons | Where-Object { $_.Tag -eq $operation -and $_.Visible -and $_.Parent.Visible })
        if ($button.Count -ne 1) { throw "No button for $operation (found $($button.Count))" }
        if (!$button[0].CanSelect) { throw "Button not selectable for $operation; visible=$($button[0].Visible) enabled=$($button[0].Enabled) parent=$($button[0].Parent.Visible)" }
        $before = $report.Text
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $button[0].PerformClick()
        do {
            [Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 20
        } while (($active.GetValue($window) -ne $null -or $intent.GetValue($window) -or $report.Text -eq $before) -and $watch.ElapsedMilliseconds -lt 25000)
        $updated = $report.Text -ne $before
        $named = $report.Text.Contains($operation)
        $kind = switch ($operation) {
            'diagnose' { $report.Text.Contains('CPU') -and $report.Text.Contains('RAM') -and $report.Text.Contains('GiB') }
            'processes' { $report.Text.Contains('Top CPU') -and $report.Text.Contains('Top RAM') }
            'checkup' { $report.Text.Contains('Top CPU') -and $report.Text.Contains('Top RAM') -and $report.Text.Contains('CPU') }
        }
        [pscustomobject]@{ Operation=$operation; ReportUpdated=$updated; OperationNamed=$named; ReaderFields=$kind;
            DurationMs=[math]::Round($watch.Elapsed.TotalMilliseconds,1); ReportChars=$report.Text.Length }
    }
    $outcomes | ConvertTo-Json -Compress
    if (@($outcomes | Where-Object { !$_.ReportUpdated -or !$_.OperationNamed -or !$_.ReaderFields }).Count -gt 0) {
        throw 'Live GUI to reader integration failed'
    }
} finally { $window.Close(); $window.Dispose() }
