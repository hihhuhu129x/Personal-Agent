param([string]$Source = (Get-Location).Path, [Parameter(Mandatory=$true)][string]$Evidence)
$ErrorActionPreference = 'Stop'
$expectedDpi = [int]$env:PA_V420_EXPECTED_DPI
$Source = (Resolve-Path -LiteralPath $Source).Path
[IO.Directory]::CreateDirectory($Evidence) | Out-Null
$Evidence = (Resolve-Path -LiteralPath $Evidence).Path
$archive = Join-Path $Evidence ('tracked-' + [Guid]::NewGuid().ToString('N') + '.zip')
$fixture = Join-Path $Evidence ('source-' + [Guid]::NewGuid().ToString('N'))
git -C $Source archive --format=zip --output=$archive HEAD
if ($LASTEXITCODE -ne 0) { throw 'git archive failed' }
Expand-Archive -LiteralPath $archive -DestinationPath $fixture
foreach ($file in 'package.json','Open-Personal-Agent.cmd','desktop/AgentWindow.cs','desktop/SmartDiagnosticsPage.cs','desktop/trusted-release.sha256','core/desktop-bridge.mjs','core/pc-diagnostics.mjs','core/pc-checkup.mjs') {
    Copy-Item -LiteralPath (Join-Path $Source $file) -Destination (Join-Path $fixture $file)
}
Copy-Item -LiteralPath (Join-Path $Source 'benchmarks/desktop-v420-fixture-cli.mjs') -Destination (Join-Path $fixture 'core/cli.mjs')
Copy-Item -LiteralPath (Join-Path $Source 'tests/fixtures/desktop-v420.json') -Destination (Join-Path $fixture 'tests/fixtures/desktop-v420.json')
$audit = Join-Path $Evidence ('dispatch-' + [Guid]::NewGuid().ToString('N') + '.txt')
$env:PA_V420_FIXTURE_AUDIT = $audit
$env:PA_V420_FIXTURE_DELAY_MS = '350'
$files = 'AgentWindow.cs','SmartDiagnosticsPage.cs','OptimizerWindows.cs','OptimizerPage.cs','CleanerWindows.cs','CleanerPage.cs'
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $fixture ('desktop/' + $_))) }) -join [Environment]::NewLine
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions -WarningAction SilentlyContinue
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class FixtureDpi {
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
}
'@
[FixtureDpi]::SetProcessDPIAware() | Out-Null
$window = New-Object PersonalAgent.AgentWindow($fixture,(Get-Command node.exe -CommandType Application).Source)
try {
    $window.Show()
    $window.Activate()
    [Windows.Forms.Application]::DoEvents()
    $dpi = [FixtureDpi]::GetDpiForWindow($window.Handle)
    if ($expectedDpi -and $dpi -ne $expectedDpi) { throw "Expected native DPI $expectedDpi, found $dpi" }
    $workArea = [Windows.Forms.Screen]::FromHandle($window.Handle).WorkingArea
    if ($window.MinimumSize.Width -gt $workArea.Width -or $window.MinimumSize.Height -gt $workArea.Height) {
        throw "Minimum window size $($window.MinimumSize) exceeds monitor work area $workArea"
    }
    $flags = [Reflection.BindingFlags]'Instance,NonPublic'
    $type = $window.GetType()
    $nav = $type.GetField('nav',$flags).GetValue($window)
    $buttons = @($type.GetField('navigationLinks',$flags).GetValue($window))
    $report = $type.GetField('diagnosticReport',$flags).GetValue($window)
    $active = $type.GetField('active',$flags)
    $intent = $type.GetField('foregroundIntent',$flags)
    if ($nav.Items.Count -ne 5 -or (Test-Path -LiteralPath $audit)) { throw 'Startup route or dispatch invalid' }
    foreach ($name in 'cpuValue','ramValue','diskValue') {
        if ($type.GetField($name,$flags).GetValue($window).Text -ne [char]0x2014) { throw "Startup measured $name" }
    }
    $cpuNote = $type.GetField('cpuNote',$flags).GetValue($window)
    $ramNote = $type.GetField('ramNote',$flags).GetValue($window)
    $resourceState = $type.GetField('resourceState',$flags).GetValue($window)
    function LocalSample([string]$iso) {
        'Mẫu: ' + [DateTimeOffset]::Parse($iso).LocalDateTime.ToString('dd/MM HH:mm:ss',[Globalization.CultureInfo]::InvariantCulture)
    }
    $outcomes = foreach ($operation in 'diagnose','processes','checkup') {
        $button = @($buttons | Where-Object { $_.Tag -eq $operation -and $_.Visible -and $_.Parent.Visible })
        if ($button.Count -ne 1 -or !$button[0].CanSelect) { throw "No visible button for $operation" }
        $before = $report.Text
        $watch = [Diagnostics.Stopwatch]::StartNew()
        $button[0].PerformClick()
        [Windows.Forms.Application]::DoEvents()
        if ($active.GetValue($window) -eq $null -or $nav.Enabled) { throw "Foreground guard missing for $operation" }
        do {
            [Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 15
        } while (($active.GetValue($window) -ne $null -or $intent.GetValue($window) -or $report.Text -eq $before) -and $watch.ElapsedMilliseconds -lt 20000)
        if ($report.Text -eq $before) { throw "No report for $operation" }
        $text = $report.Text
        if (!$text.Contains($operation) -or $text -notmatch '\d\d:\d\d:\d\d') { throw "Missing operation or timestamp for $operation" }
        if ($operation -eq 'diagnose') {
            if ($type.GetField('cpuValue',$flags).GetValue($window).Text -notmatch '^87[,.]0%$' -or
                $type.GetField('ramValue',$flags).GetValue($window).Text -notmatch '^75[,.]0%$' -or
                !$text.Contains('12,0 GiB') -or !$text.Contains('4,0 GiB')) { throw 'Fixture CPU/RAM differs' }
        }
        if ($operation -eq 'processes' -or $operation -eq 'checkup') {
            if (!$text.Contains('Top CPU') -or !$text.Contains('Top RAM') -or
                $text.IndexOf('cpu-fixture') -gt $text.IndexOf('Top RAM') -or
                $text.IndexOf('ram-fixture',$text.IndexOf('Top RAM')) -lt 0) { throw "Different process rankings not rendered for $operation" }
        }
        if ($operation -eq 'checkup') {
            $cpuSample = LocalSample '2026-01-02T03:05:05.000Z'
            $ramSample = LocalSample '2026-01-02T03:05:10.000Z'
        } else {
            $cpuSample = LocalSample '2026-01-02T03:04:05.000Z'
            $ramSample = LocalSample '2026-01-02T03:04:10.000Z'
        }
        if (!$cpuNote.Text.Contains($cpuSample) -or !$ramNote.Text.Contains($ramSample) -or
            $resourceState.Text -notmatch 'kết thúc lúc \d\d:\d\d:\d\d' -or $resourceState.Text.Contains('Mẫu:')) {
            throw "Card samples and run completion are not independent for $operation"
        }
        [pscustomobject]@{Operation=$operation;DurationMs=[math]::Round($watch.Elapsed.TotalMilliseconds,1);ReportChars=$text.Length}
    }
    $seen = @(Get-Content -LiteralPath $audit | ForEach-Object { ($_ -split ' ')[0] })
    if (($seen -join ',') -ne 'diagnose,processes,checkup') { throw 'Dispatch count or scope differs' }
    if (Test-Path -LiteralPath (Join-Path $fixture 'memory/knowledge/records.json')) { throw 'Unexpected memory mutation' }
    $bitmap = New-Object Drawing.Bitmap($window.Width,$window.Height)
    try {
        $window.DrawToBitmap($bitmap,[Drawing.Rectangle]::new(0,0,$window.Width,$window.Height))
        $bitmap.Save((Join-Path $Evidence 'dashboard-checkup-fixture.png'),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
    $links = $type.GetField('pageLinks',$flags).GetValue($window)
    foreach ($operation in 'diagnose','processes','checkup') {
        $nav.SelectedIndex = 1
        [Windows.Forms.Application]::DoEvents()
        if ($type.GetProperty('Current',$flags).GetValue($window,$null).Operation -ne 'optimizer') { throw 'Optimizer navigation failed' }
        $link = @($links.Controls | Where-Object { $_.Tag -eq $operation -and $_.Visible })
        if ($link.Count -ne 1) { throw "Optimizer shortcut missing for $operation" }
        $link[0].PerformClick()
        [Windows.Forms.Application]::DoEvents()
        if ($type.GetProperty('Current',$flags).GetValue($window,$null).Operation -ne 'overview' -or $nav.SelectedIndex -ne 0) {
            throw "Optimizer shortcut missed dashboard for $operation"
        }
        $target = @($buttons | Where-Object { $_.Tag -eq $operation -and $_.Visible -and $_.Parent.Visible })
        $focusWatch = [Diagnostics.Stopwatch]::StartNew()
        while ($target.Count -eq 1 -and !$target[0].Focused -and $focusWatch.ElapsedMilliseconds -lt 500) {
            [Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 10
        }
        if ($target.Count -ne 1 -or !$target[0].Focused) {
            $inForeground = [FixtureDpi]::GetForegroundWindow() -eq $window.Handle
            throw "Optimizer shortcut focus missed $operation (visible targets=$($target.Count), foreground=$inForeground)"
        }
        if (@(Get-Content -LiteralPath $audit).Count -ne 3) { throw 'Optimizer shortcut measured without a click' }
    }
    $env:PA_V420_FIXTURE_DELAY_MS = '3000'
    $cancelButton = $type.GetField('cancelResources',$flags).GetValue($window)
    $resourceState = $type.GetField('resourceState',$flags).GetValue($window)
    $slow = @($buttons | Where-Object { $_.Tag -eq 'checkup' -and $_.Visible -and $_.Parent.Visible })[0]
    $priorReport = $report.Text
    $priorCpuNote = $cpuNote.Text
    $priorRamNote = $ramNote.Text
    $slow.PerformClick()
    $slow.PerformClick()
    $watchSpawn = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while ((!(Test-Path -LiteralPath $audit) -or @(Get-Content -LiteralPath $audit).Count -lt 4) -and $watchSpawn.ElapsedMilliseconds -lt 5000)
    $auditRows = @(Get-Content -LiteralPath $audit)
    if ($auditRows.Count -ne 4) { throw 'Slow fixture child did not start' }
    $cancelledChild = [int](($auditRows[3] -split ' ')[1])
    if ($active.GetValue($window) -eq $null -or $nav.Enabled -or !$cancelButton.Enabled) { throw 'Slow run did not own foreground' }
    $nav.SelectedIndex = 1
    [Windows.Forms.Application]::DoEvents()
    if ($type.GetProperty('Current',$flags).GetValue($window,$null).Operation -ne 'overview') { throw 'Navigation bypassed foreground guard' }
    $schedule = $type.GetField('routineSchedule',$flags).GetValue($window)
    $scheduleType = $schedule.GetType()
    if (!$scheduleType.GetMethod('Enable',$flags).Invoke($schedule,@(5))) { throw 'Cannot set up due schedule' }
    $scheduleType.GetProperty('Next',$flags).GetSetMethod($true).Invoke($schedule,@([long]0)) | Out-Null
    $type.GetMethod('TryRunRoutine',$flags).Invoke($window,@($true)) | Out-Null
    if ($scheduleType.GetProperty('Running',$flags).GetValue($schedule) -or
        $scheduleType.GetProperty('Next',$flags).GetValue($schedule) -le 0) { throw 'Due schedule did not yield to the foreground owner' }
    $scheduleType.GetMethod('Stop',$flags).Invoke($schedule,@()) | Out-Null
    $heartbeat = [Windows.Forms.Timer]::new()
    $heartbeat.Interval = 100
    $pulse = @{ Watch = [Diagnostics.Stopwatch]::StartNew(); Last = 0.0; Max = 0.0; Count = 0 }
    $heartbeat.Add_Tick({
        $now = $pulse.Watch.Elapsed.TotalMilliseconds
        $pulse.Max = [math]::Max($pulse.Max, $now - $pulse.Last)
        $pulse.Last = $now
        $pulse.Count++
    })
    $heartbeat.Start()
    try {
        $window.Size = $window.MinimumSize
        $window.Location = $workArea.Location
        while ($pulse.Watch.ElapsedMilliseconds -lt 1200) {
            [Windows.Forms.Application]::DoEvents()
            Start-Sleep -Milliseconds 10
        }
        if ($pulse.Count -lt 5 -or $pulse.Max -gt 500 -or !$resourceState.Text.Contains('giây')) {
            throw "Heartbeat or elapsed progress failed: $($pulse.Count) ticks, $($pulse.Max) ms"
        }
        if (!$cancelButton.Focus() -or !$workArea.Contains($cancelButton.RectangleToScreen($cancelButton.ClientRectangle))) {
            throw 'Cancel is not reachable at minimum window size'
        }
    } finally { $heartbeat.Stop(); $heartbeat.Dispose() }
    $watchCancel = [Diagnostics.Stopwatch]::StartNew()
    $cancelButton.PerformClick()
    $cancelFeedbackMs = $watchCancel.Elapsed.TotalMilliseconds
    if (!$resourceState.Text.StartsWith('Đang hủy') -or $cancelFeedbackMs -gt 500) { throw 'Cancel feedback exceeded 500 ms or was absent' }
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (($active.GetValue($window) -ne $null -or $intent.GetValue($window)) -and $watchCancel.ElapsedMilliseconds -lt 15000)
    $watchCancel.Stop()
    if ($active.GetValue($window) -ne $null -or $report.Text -ne $priorReport) { throw 'Cancel did not retain the verified prior report' }
    if (Get-Process -Id $cancelledChild -ErrorAction SilentlyContinue) { throw 'Cancelled child is still running' }
    if ($cpuNote.Text -ne $priorCpuNote -or $ramNote.Text -ne $priorRamNote -or !$resourceState.Text.StartsWith('Đã hủy')) {
        throw 'Cancellation changed a resource sample or presented a new completion'
    }
    $nav.SelectedIndex = 1
    [Windows.Forms.Application]::DoEvents()
    if ($type.GetProperty('Current',$flags).GetValue($window,$null).Operation -ne 'optimizer') { throw 'Cannot leave after cancelled child drained' }
    Start-Sleep -Milliseconds 350
    [Windows.Forms.Application]::DoEvents()
    if ($report.Text -ne $priorReport) { throw 'Late callback overwrote prior report' }
    $nav.SelectedIndex = 0
    [Windows.Forms.Application]::DoEvents()
    if ($type.GetProperty('Current',$flags).GetValue($window,$null).Operation -ne 'overview') { throw 'Cannot return after cancelled child drained' }
    $env:PA_V420_FIXTURE_DELAY_MS = '350'
    $again = @($buttons | Where-Object { $_.Tag -eq 'diagnose' -and $_.Visible -and $_.Parent.Visible })[0]
    $watchAgain = [Diagnostics.Stopwatch]::StartNew()
    $again.PerformClick()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (($active.GetValue($window) -ne $null -or $intent.GetValue($window) -or !$report.Text.StartsWith('diagnose')) -and $watchAgain.ElapsedMilliseconds -lt 15000)
    $watchAgain.Stop()
    if (!$report.Text.StartsWith('diagnose')) { throw 'Lease not reusable after cancel' }
    $seen = @(Get-Content -LiteralPath $audit | ForEach-Object { ($_ -split ' ')[0] })
    if (($seen -join ',') -ne 'diagnose,processes,checkup,checkup,diagnose') { throw 'Cancel/retry dispatch count differs' }
    $nav.SelectedIndex = 3
    [Windows.Forms.Application]::DoEvents()
    if ($type.GetProperty('Current',$flags).GetValue($window,$null).Operation -ne 'capacity') { throw 'Capacity navigation failed' }
    $drive = $type.GetField('capacityDrive',$flags).GetValue($window)
    $threshold = $type.GetField('capacityThreshold',$flags).GetValue($window)
    $folder = $type.GetField('capacityPath',$flags).GetValue($window)
    $fileButton = $type.GetField('capacityScanFiles',$flags).GetValue($window)
    $volumeButton = $type.GetField('capacityMeasureVolume',$flags).GetValue($window)
    $capacityText = $type.GetField('capacityReport',$flags).GetValue($window)
    $scopeLabel = $type.GetField('capacityScope',$flags).GetValue($window)
    if ('D:' -notin @($drive.Items) -or 'C:' -notin @($drive.Items)) { throw 'Fixture requires fixed C and D drives' }
    $drive.SelectedItem = 'D:'
    $threshold.Text = '1'
    $env:PA_V420_FIXTURE_DELAY_MS = '1800'
    $fileButton.PerformClick()
    $watchStorage = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (@(Get-Content -LiteralPath $audit).Count -lt 6 -and $watchStorage.ElapsedMilliseconds -lt 5000)
    if (@(Get-Content -LiteralPath $audit).Count -ne 6) { throw 'D scope scan did not start' }
    $drive.SelectedItem = 'C:'
    $threshold.Text = '2'
    if (!$scopeLabel.Text.Contains('D:') -or !$scopeLabel.Text.Contains('C:')) { throw 'Run scope snapshot lost during selection change' }
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while ($active.GetValue($window) -ne $null -and $watchStorage.ElapsedMilliseconds -lt 12000)
    if (!$capacityText.Text.Contains('D:\') -or !$capacityText.Text.Contains('3 tệp vượt ngưỡng')) {
        throw 'D result was relabeled or counted under new C selection'
    }
    $env:PA_V420_FIXTURE_DELAY_MS = '350'
    $threshold.Text = '1'
    $fileButton.PerformClick()
    $watchC = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (($active.GetValue($window) -ne $null -or !$capacityText.Text.Contains('C:\')) -and $watchC.ElapsedMilliseconds -lt 12000)
    if (!$capacityText.Text.Contains('C:\') -or !$capacityText.Text.Contains('3 tệp vượt ngưỡng')) { throw 'C/1 result failed' }
    $threshold.Text = '2'
    $fileButton.PerformClick()
    $watchC2 = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (($active.GetValue($window) -ne $null -or !$capacityText.Text.Contains('1 tệp vượt ngưỡng')) -and $watchC2.ElapsedMilliseconds -lt 12000)
    if (!$capacityText.Text.Contains('C:\') -or !$capacityText.Text.Contains('1 tệp vượt ngưỡng')) { throw 'C/2 result failed' }
    foreach ($piece in 'Đã duyệt 34 mục','25 tệp đủ điều kiện','1 hàng tệp hiển thị','top 20','nhạy cảm: 3',
        'liên kết: 2','tên không hợp lệ: 1','ổ khác: 1','Không đọc được: 1') {
        if (!$capacityText.Text.Contains($piece)) { throw "Missing coverage evidence: $piece" }
    }
    $scanImage = New-Object Drawing.Bitmap($window.Width,$window.Height)
    try {
        $window.DrawToBitmap($scanImage,[Drawing.Rectangle]::new(0,0,$window.Width,$window.Height))
        $scanImage.Save((Join-Path $Evidence 'capacity-scan-fixture.png'),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $scanImage.Dispose() }
    $localFolder = Join-Path $fixture 'projects/storage-fixture'
    [IO.Directory]::CreateDirectory($localFolder) | Out-Null
    $drive.SelectedItem = 'D:'
    $folder.Text = $localFolder
    $threshold.Text = ''
    $fileButton.PerformClick()
    $watchFolder = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (($active.GetValue($window) -ne $null -or !$capacityText.Text.Contains($localFolder)) -and $watchFolder.ElapsedMilliseconds -lt 12000)
    if (!$capacityText.Text.Contains($localFolder) -or !$capacityText.Text.Contains('20 hàng tệp hiển thị') -or
        !$capacityText.Text.Contains('chưa đặt ngưỡng') -or !$capacityText.Text.Contains('6 cấp')) {
        throw 'Chosen folder did not restore default top and display verified limits'
    }
    $threshold.Text = 'invalid'
    $beforeInvalid = @(Get-Content -LiteralPath $audit).Count
    $fileButton.PerformClick()
    [Windows.Forms.Application]::DoEvents()
    if (@(Get-Content -LiteralPath $audit).Count -ne $beforeInvalid) { throw 'Invalid threshold dispatched' }
    $threshold.Text = '2'
    $drive.SelectedItem = 'C:'
    $folder.Text = ''
    $volumeButton.PerformClick()
    $watchVolume = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (($active.GetValue($window) -ne $null -or !$capacityText.Text.StartsWith('volume')) -and $watchVolume.ElapsedMilliseconds -lt 12000)
    if (!$capacityText.Text.StartsWith('volume') -or !$capacityText.Text.Contains('C:')) { throw 'Selected fixed volume result failed' }
    $diskCard = $type.GetField('diskValue',$flags).GetValue($window)
    $diskCaption = $type.GetField('diskNote',$flags).GetValue($window)
    if ($diskCard.Text -eq [char]0x2014 -or !$diskCaption.Text.Contains('C:') -or !$diskCaption.Text.Contains('GB') -or
        $diskCaption.Text -notmatch 'Mẫu: \d\d/\d\d \d\d:\d\d:\d\d') {
        throw 'Volume card missed verified C sample'
    }
    $volumeImage = New-Object Drawing.Bitmap($window.Width,$window.Height)
    try {
        $window.DrawToBitmap($volumeImage,[Drawing.Rectangle]::new(0,0,$window.Width,$window.Height))
        $volumeImage.Save((Join-Path $Evidence 'capacity-volume-fixture.png'),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $volumeImage.Dispose() }
    $drive.SelectedItem = 'D:'
    if (!$diskCaption.Text.Contains('C:') -or $diskCaption.Text.Contains('D:')) { throw 'Changing drive relabeled an old volume sample' }
    $storageOps = @(Get-Content -LiteralPath $audit | ForEach-Object { ($_ -split ' ')[0] })
    if (($storageOps -join ',') -ne 'diagnose,processes,checkup,checkup,diagnose,large-files,large-files,large-files,large-files') {
        throw 'Storage dispatch count differs'
    }
    $nav.SelectedIndex = 0
    [Windows.Forms.Application]::DoEvents()
    $priorCpuNote = $cpuNote.Text
    $priorDiskNote = $diskCaption.Text
    $env:PA_V421_FIXTURE_SAMPLE = 'partial'
    $again.PerformClick()
    $sampleWatch = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while ($active.GetValue($window) -ne $null -and $sampleWatch.ElapsedMilliseconds -lt 15000)
    if ($cpuNote.Text -ne $priorCpuNote -or !$ramNote.Text.Contains((LocalSample '2026-01-02T03:06:10.000Z')) -or
        $diskCaption.Text -ne $priorDiskNote -or !$resourceState.Text.StartsWith('Kết quả một phần. Lượt CPU và RAM kết thúc lúc')) {
        throw 'Partial diagnostic changed unavailable samples or lost the verified RAM time'
    }
    $priorRamNote = $ramNote.Text
    $env:PA_V421_FIXTURE_SAMPLE = 'failure'
    $again.PerformClick()
    $sampleWatch.Restart()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while ($active.GetValue($window) -ne $null -and $sampleWatch.ElapsedMilliseconds -lt 15000)
    if ($cpuNote.Text -ne $priorCpuNote -or $ramNote.Text -ne $priorRamNote -or $diskCaption.Text -ne $priorDiskNote -or
        !$resourceState.Text.Contains('measurement-failed') -or $resourceState.Text.Contains('kết thúc lúc')) {
        throw 'Failed diagnostic changed a resource sample or presented a successful run'
    }
    $env:PA_V421_FIXTURE_SAMPLE = $null
    $env:PA_V420_FIXTURE_DELAY_MS = '3000'
    $slow.PerformClick()
    $closeWatch = [Diagnostics.Stopwatch]::StartNew()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
        $beforeClose = @(Get-Content -LiteralPath $audit)
    } while ($beforeClose.Count -lt 12 -and $closeWatch.ElapsedMilliseconds -lt 5000)
    if ($beforeClose.Count -ne 12 -or (($beforeClose[9..11] | ForEach-Object { ($_ -split ' ')[0] }) -join ',') -ne 'diagnose,diagnose,checkup') { throw 'Close test did not start a single child' }
    $closeChild = [int](($beforeClose[-1] -split ' ')[1])
    $window.Close()
    do {
        [Windows.Forms.Application]::DoEvents()
        Start-Sleep -Milliseconds 15
    } while (!$window.IsDisposed -and $closeWatch.ElapsedMilliseconds -lt 15000)
    if (!$window.IsDisposed -or (Get-Process -Id $closeChild -ErrorAction SilentlyContinue) -or
        $type.GetField('routineLease',$flags).GetValue($window)) { throw 'Close did not drain the child and lease' }
    [pscustomobject]@{FixtureRoot=$fixture;Audit=$audit;Operations=$outcomes;CancelDrainMs=[math]::Round($watchCancel.Elapsed.TotalMilliseconds,1);
        RetryMs=[math]::Round($watchAgain.Elapsed.TotalMilliseconds,1);StorageDispatches=4;HeartbeatMaxMs=[math]::Round($pulse.Max,1);
        CancelFeedbackMs=[math]::Round($cancelFeedbackMs,1);CloseDrainVerified=$true;DueScheduleYielded=$true;
        Dpi=$dpi;WorkAreaWidth=$workArea.Width;WorkAreaHeight=$workArea.Height;
        Screenshot=(Join-Path $Evidence 'dashboard-checkup-fixture.png');ScanScreenshot=(Join-Path $Evidence 'capacity-scan-fixture.png');
        VolumeScreenshot=(Join-Path $Evidence 'capacity-volume-fixture.png')} | ConvertTo-Json -Depth 4
} finally {
    $window.Close(); $window.Dispose()
    [Environment]::SetEnvironmentVariable('PA_V420_FIXTURE_AUDIT',$null,'Process')
    [Environment]::SetEnvironmentVariable('PA_V420_FIXTURE_DELAY_MS',$null,'Process')
}
