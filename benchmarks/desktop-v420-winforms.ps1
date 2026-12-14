param([string]$Source = (Get-Location).Path, [Parameter(Mandatory=$true)][string]$Evidence)
$ErrorActionPreference = 'Stop'
$HandoffFixture = $env:PA_V420_HANDOFF_FIXTURE
$Source = (Resolve-Path -LiteralPath $Source).Path
[IO.Directory]::CreateDirectory($Evidence) | Out-Null
$files = 'AgentWindow.cs','SmartDiagnosticsPage.cs','OptimizerWindows.cs','OptimizerPage.cs','CleanerWindows.cs','CleanerPage.cs'
$files += @('StoragePolicy.cs','StorageScanContract.cs','StorageWorkerLoader.cs','StorageScanBridge.cs','StorageScratch.cs','StoragePage.cs' | Where-Object { Test-Path -LiteralPath (Join-Path $Source ('desktop/' + $_)) })
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $Source ('desktop/' + $_))) }) -join [Environment]::NewLine
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml -WarningAction SilentlyContinue
Add-Type -AssemblyName System.Windows.Forms
$node = (Get-Command node.exe -CommandType Application).Source
$root = $Source
if ($HandoffFixture) {
    $root = (Resolve-Path -LiteralPath $HandoffFixture).Path
    if ((Split-Path -Parent $root) -ne (Join-Path $Source 'dist\v420-fixture-evidence') -or
        (Split-Path -Leaf $root) -notmatch '^source-[a-f0-9]{32}$') { throw 'Expected an isolated fixture source' }
    foreach ($file in 'desktop/AgentWindow.cs','desktop/SmartDiagnosticsPage.cs','desktop/trusted-release.sha256') {
        Copy-Item -LiteralPath (Join-Path $Source $file) -Destination (Join-Path $root $file)
    }
}
$window = New-Object PersonalAgent.AgentWindow($root,$node)
try {
    $window.Show()
    [Windows.Forms.Application]::DoEvents()
    $flags = [Reflection.BindingFlags]'Instance,NonPublic'
    $type = $window.GetType()
    $nav = $type.GetField('nav',$flags).GetValue($window)
    if ($nav.Items.Count -ne 5) { throw 'Sidebar count is not five' }
    $operations = @($nav.Items | ForEach-Object { $_.Operation })
    if (($operations -join ',') -ne 'overview,optimizer,cleaner,capacity,tools') { throw 'Sidebar destinations differ' }
    foreach ($name in 'cpuValue','ramValue','diskValue') {
        if ($type.GetField($name,$flags).GetValue($window).Text -ne '—') { throw "Startup measured $name" }
    }
    $buttons = @($type.GetField('navigationLinks',$flags).GetValue($window))
    $links = @($buttons | ForEach-Object { $_.Tag })
    foreach ($operation in 'diagnose','processes','checkup') {
        if ($operation -notin $links) { throw "Missing direct link $operation" }
        $type.GetMethod('NavigateTo',$flags).Invoke($window,@($operation,$false)) | Out-Null
        [Windows.Forms.Application]::DoEvents()
        $current = $type.GetProperty('Current',$flags).GetValue($window,$null)
        if ($current.Operation -ne $operation) { throw "Direct navigation failed for $operation" }
        $type.GetMethod('NavigateTo',$flags).Invoke($window,@('overview',$false)) | Out-Null
    }
    $json = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $fixture = $json.DeserializeObject([IO.File]::ReadAllText((Join-Path $Source 'tests/fixtures/desktop-v420.json')))
    $runType = $type.Assembly.GetType('PersonalAgent.DiagnosticRun')
    $ctor = $runType.GetConstructors([Reflection.BindingFlags]'Instance,NonPublic,Public')[0]
    $run = $ctor.Invoke(@([long]1,[long]1,'diagnose',''))
    $render = $type.Assembly.GetType('PersonalAgent.SmartDiagnosticsPage').GetMethod('Render',[Reflection.BindingFlags]'Static,NonPublic,Public')
    $partial = $fixture['diagnose']
    $partial['status'] = 'partial'
    $partial['cpu'] = $json.DeserializeObject('{"status":"unavailable","code":"cpu-counters-unavailable"}')
    $report = [string]$render.Invoke($null,@($run,$partial,'partial'))
    if (!$report.Contains('CPU: chưa xác minh') -or !$report.Contains('RAM vật lý: dùng 12,0 GiB')) {
        throw ('Partial system sample lost a verified source or invented a CPU value: ' + $report)
    }
    if ($null -ne $render.Invoke($null,@($run,$null,'partial'))) { throw 'Unreceived result rendered data' }
    $checkupRun = $ctor.Invoke(@([long]2,[long]2,'checkup',''))
    $checkupPartial = $json.DeserializeObject([IO.File]::ReadAllText((Join-Path $Source 'tests/fixtures/desktop-v420.json')))['checkup']
    $checkupPartial['status'] = 'partial'
    $checkupPartial['measurements']['processes'] = $json.DeserializeObject('{"status":"unavailable","code":"process-timeout"}')
    $checkupText = [string]$render.Invoke($null,@($checkupRun,$checkupPartial,'partial'))
    if (!$checkupText.Contains('CPU toàn máy: 87,0%') -or !$checkupText.Contains('process-timeout') -or $checkupText.Contains('Top CPU')) {
        throw 'Partial checkup did not isolate unavailable process reader'
    }
    $bad = $json.DeserializeObject([IO.File]::ReadAllText((Join-Path $Source 'tests/fixtures/desktop-v420.json')))['checkup']
    $bad['status'] = 'partial'
    $bad['scope']['drive'] = 'D:'
    if ($null -ne $render.Invoke($null,@($checkupRun,$bad,'partial'))) { throw 'Wrong scope rendered a checkup' }
    if ($HandoffFixture) {
        function Wait-Ui($done) {
            $clock = [Diagnostics.Stopwatch]::StartNew()
            do {
                [Windows.Forms.Application]::DoEvents()
                Start-Sleep -Milliseconds 15
                if ($clock.ElapsedMilliseconds -gt 15000) { throw 'Handoff fixture timed out' }
            } until (& $done)
        }
        $current = $type.GetProperty('Current',$flags)
        $active = $type.GetField('active',$flags)
        $intent = $type.GetField('foregroundIntent',$flags)
        $inputBox = $type.GetField('input',$flags).GetValue($window)
        $runButton = $type.GetField('run',$flags).GetValue($window)
        $reviewButton = $type.GetField('returnReview',$flags).GetValue($window)
        $details = $type.GetField('report',$flags).GetValue($window)
        function Follow-Link($operation,$fromIndex) {
            $hub = @('overview','optimizer','cleaner','capacity','tools')[$fromIndex]
            if ($nav.SelectedIndex -eq $fromIndex -and $current.GetValue($window).Operation -ne $hub) {
                $back = @($type.GetField('navigationLinks',$flags).GetValue($window) |
                    Where-Object { $_.Tag -eq $hub -and $_.Visible })
                if ($back.Count -ne 1) { throw "Expected back link to $hub" }
                $back[0].PerformClick()
            } else { $nav.SelectedIndex = $fromIndex }
            [Windows.Forms.Application]::DoEvents()
            $links = @($type.GetField('navigationLinks',$flags).GetValue($window) |
                Where-Object { $_.Tag -eq $operation -and $_.Visible })
            if ($links.Count -ne 1) { throw "Expected one visible link to $operation, received $($links.Count) from $($current.GetValue($window).Operation)" }
            $links[0].PerformClick()
            Wait-Ui { $null -eq $active.GetValue($window) -and !$intent.GetValue($window) }
            if ($current.GetValue($window).Operation -ne $operation) { throw "Wrong route for $operation" }
        }
        function Child-Controls($control) {
            foreach ($child in $control.Controls) { $child; Child-Controls $child }
        }
        function Edit-FixtureRecord($action, $titleField, $bodyField, $saveText, $value) {
            $dialogTimer = [Windows.Forms.Timer]::new()
            $dialogTimer.Interval = 30
            $edit = @{ SawDialog = $false; Error = $null }
            $owner = $window
            $dialogTimer.Add_Tick({
                $dialog = @([Windows.Forms.Application]::OpenForms | Where-Object { $_ -ne $owner -and $_.Modal }) | Select-Object -First 1
                if (!$dialog) { return }
                $dialogTimer.Stop()
                try {
                    $controls = @(Child-Controls $dialog)
                    $titleControl = $controls | Where-Object AccessibleName -eq $titleField | Select-Object -First 1
                    $bodyControl = $controls | Where-Object AccessibleName -eq $bodyField | Select-Object -First 1
                    if (!$titleControl -or !$bodyControl) { throw 'Personal editor fields missing' }
                    $edit.SawDialog = $true
                    $titleControl.Text = $value
                    $bodyControl.Text = 'Fixture V4.2.0'
                    $button = $controls | Where-Object { $_ -is [Windows.Forms.Button] -and $_.Text -eq $saveText } | Select-Object -First 1
                    if (!$button) { throw 'Personal editor action missing' }
                    $button.PerformClick()
                } catch { $edit.Error = $_; $dialog.Close() }
            })
            $dialogTimer.Start()
            try {
                $action.PerformClick()
                Wait-Ui { $null -eq $active.GetValue($window) -and !$intent.GetValue($window) }
                if ($edit.Error) { throw $edit.Error }
                if (!$edit.SawDialog) { throw 'Personal editor did not open' }
            } finally { $dialogTimer.Stop(); $dialogTimer.Dispose() }
        }
        foreach ($op in 'optimizer','capacity','memory-list','task-list') { Follow-Link $op 0 }
        $browse = $type.GetField('browse',$flags).GetValue($window)
        $suffix = [Guid]::NewGuid().ToString('N').Substring(0,8)
        foreach ($page in 'memory-list','task-list') {
            Follow-Link $page 0
            $isMemory = $page -eq 'memory-list'
            $titleField = if ($isMemory) {'Tiêu đề'} else {'Tên công việc'}
            $bodyField = if ($isMemory) {'Nội dung ghi nhớ'} else {'Mô tả'}
            $saveText = if ($isMemory) {'Lưu ghi nhớ'} else {'Lưu công việc'}
            $editButton = $type.GetField($(if ($isMemory) {'editMemory'} else {'editTask'}),$flags).GetValue($window)
            $list = $type.GetField($(if ($isMemory) {'memoryItems'} else {'taskItems'}),$flags).GetValue($window)
            $title = "Fixture $page $suffix"
            $before = $list.Items.Count
            Edit-FixtureRecord $browse $titleField $bodyField 'Hủy' "$title cancelled"
            if ($list.Items.Count -ne $before) { throw 'Cancelled personal form changed the visible store' }
            Edit-FixtureRecord $browse $titleField $bodyField $saveText $title
            $saved = $list.Items | Where-Object { $_.ToString().Contains($title) } | Select-Object -First 1
            if (!$saved) { throw 'Saved personal record was not read back' }
            $list.SelectedItem = $saved
            Edit-FixtureRecord $editButton $titleField $bodyField $saveText "$title edited"
            if (!($list.Items | Where-Object { $_.ToString().Contains("$title edited") })) {
                throw 'Personal record edit was not read back'
            }
        }
        foreach ($op in 'memory-list','task-list','knowledge','apps','startup','repository-review','repository-plan','automation','file-backup','status','trusted-clone') {
            Follow-Link $op 4
        }
        $id = [Guid]::NewGuid().ToString()
        $commit = 'a' * 40
        $project = Join-Path $root "projects\$id"
        $gitDir = Join-Path $project '.git'
        [IO.Directory]::CreateDirectory($gitDir) | Out-Null
        $headFile = Join-Path $gitDir 'HEAD'
        [IO.File]::WriteAllText($headFile, $commit + "`n")
        [IO.File]::WriteAllText((Join-Path $project 'package.json'), '{"name":"v420-fixture","version":"1.0.0","scripts":{"test":"node fixture.mjs"}}')
        [IO.File]::WriteAllText((Join-Path $project 'fixture.mjs'), 'import {writeFileSync} from "node:fs"; writeFileSync("ran.txt","unexpected");')
        $receipt = Join-Path $root "projects\$id.json"
        $seed = @'
import { lstatSync, writeFileSync } from 'node:fs';
const [directory, receipt, commit] = process.argv.slice(2);
const stat = lstatSync(directory, { bigint: true });
writeFileSync(receipt, JSON.stringify({ url: 'https://github.com/example/fixture.git',
    commit, identity: stat.dev + ':' + stat.ino }), { flag: 'wx' });
'@
        $seedPath = Join-Path $root 'seed-v420-receipt.mjs'
        [IO.File]::WriteAllText($seedPath,$seed)
        & $node $seedPath $project $receipt $commit
        if ($LASTEXITCODE -ne 0) { throw 'Fixture receipt creation failed' }
        $receiptHash = (Get-FileHash -LiteralPath $receipt).Hash
        foreach ($changed in $false,$true) {
            $task = $type.GetMethod('StartTask',$flags).Invoke($window,@($false,$id,$null,$null))
            Wait-Ui { $task.IsCompleted }
            $reply = $task.GetAwaiter().GetResult()
            if ($reply.Status -ne 'completed' -or !$reviewButton.Visible -or $type.GetField('executeTrusted',$flags).GetValue($window).Enabled) {
                throw "Checkout open did not preserve review before execution: $($reply.Code)"
            }
            $reviewButton.PerformClick()
            if ($current.GetValue($window).Operation -ne 'repository-review' -or $inputBox.Text -ne $project -or $active.GetValue($window)) {
                throw 'Handoff must wait for explicit read on the repository form'
            }
            if ($changed) { [IO.File]::WriteAllText($headFile, ('b' * 40) + "`n") }
            $runButton.PerformClick()
            Wait-Ui { $null -eq $active.GetValue($window) -and !$intent.GetValue($window) }
            if (!$changed) {
                if (!$details.Text.Contains($commit)) { throw 'Review did not show the selected commit' }
                Follow-Link 'trusted-clone' 4
            } elseif (!$details.Text.Contains('checkout-mismatch') -or $inputBox.Text.Length -ne 0) {
                throw 'Changed commit did not require selecting checkout again'
            }
        }
        if ((Get-FileHash -LiteralPath $receipt).Hash -ne $receiptHash -or (Test-Path -LiteralPath (Join-Path $project 'ran.txt'))) {
            throw 'Read-only handoff changed the receipt or executed the repository'
        }
        [pscustomobject]@{ Handoff='verified'; ChangedCommit='rejected'; ReceiptUnchanged=$true; NpmScriptRan=$false;
            MemoryAndTasks='cancelled, saved and edited' } | ConvertTo-Json -Compress
        return
    }
    $type.GetField('cpuValue',$flags).GetValue($window).Text = '87,0%'
    $type.GetField('ramValue',$flags).GetValue($window).Text = '75,0%'
    $type.GetField('diskValue',$flags).GetValue($window).Text = '—'
    $type.GetField('cpuNote',$flags).GetValue($window).Text = 'Mẫu 850 ms · fixture'
    $type.GetField('ramNote',$flags).GetValue($window).Text = '12,0 / 16,0 GiB · fixture'
    $type.GetField('resourceState',$flags).GetValue($window).Text = 'Dữ liệu fixture · chưa đo máy thật'
    [Windows.Forms.Application]::DoEvents()
    $bitmap = New-Object Drawing.Bitmap($window.Width,$window.Height)
    try {
        $window.DrawToBitmap($bitmap,[Drawing.Rectangle]::new(0,0,$window.Width,$window.Height))
        $bitmap.Save((Join-Path $Evidence 'dashboard-fixture.png'),[Drawing.Imaging.ImageFormat]::Png)
    } finally { $bitmap.Dispose() }
    [pscustomobject]@{ Sidebar=$operations; DirectLinks=@('diagnose','processes','checkup'); Screenshot=(Join-Path $Evidence 'dashboard-fixture.png') } | ConvertTo-Json -Compress
} finally { $window.Close(); $window.Dispose() }
