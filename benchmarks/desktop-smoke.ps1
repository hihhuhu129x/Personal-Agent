# Run from a trusted checkout on an interactive Windows desktop.
param([string]$TrustedUrl, [switch]$LocalModel, [switch]$CheckClipboard,
    [ValidateSet('holdout','transfer')][string]$PlanningSet, [string]$PlanningRoot,
    [ValidateSet('development','holdout','final-holdout','lifecycle')][string]$StabilitySet, [string]$StabilityRoot,
    [string]$BenchmarkRoot = $PSScriptRoot)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DesktopSmoke {
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageW")]
    public static extern IntPtr Text(IntPtr window, uint message, IntPtr first, string value);
    [DllImport("user32.dll", EntryPoint="SendMessageW")]
    public static extern IntPtr Message(IntPtr window, uint message, IntPtr first, IntPtr second);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")]
    private static extern IntPtr Read(IntPtr window, uint message, IntPtr first, System.Text.StringBuilder text, uint flags, uint timeout, out IntPtr result);
    public static string Report(IntPtr window) {
        var text = new System.Text.StringBuilder(100000);
        IntPtr result;
        if (Read(window, 13, (IntPtr)text.Capacity, text, 2, 1000, out result) == IntPtr.Zero) throw new InvalidOperationException("Could not read report.");
        return text.ToString();
    }
}'

function Assert-Smoke($condition, [string]$reason) {
    if (!$condition) { throw $reason }
}
function Wait-Smoke([scriptblock]$action, [int]$ms = 8000) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($watch.ElapsedMilliseconds -lt $ms) {
        $found = & $action
        if ($found) { return $found }
        Start-Sleep -Milliseconds 40
    }
    throw 'Timed out waiting for a UI condition.'
}
function Find-Control([string]$name, [string]$class = '*') {
    foreach ($element in $window.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition)) {
        $current = $element.Current
        if ($current.Name -like $name -and $current.ClassName -like $class) { return $element }
    }
}
function Control-Handle($element) {
    if (!$element) { throw 'Control was not found.' }
    return [IntPtr]$element.Current.NativeWindowHandle
}
function Read-Report {
    [DesktopSmoke]::Report((Control-Handle (Find-Control '*' 'WindowsForms10.RichEdit*')))
}
function Click-Control([string]$name) {
    $handle = Control-Handle (Find-Control $name 'WindowsForms10.BUTTON*')
    $null = [DesktopSmoke]::Message($handle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero) # BM_CLICK
}
function Select-Page([int]$index) {
    $handle = Control-Handle (Find-Control '*' 'WindowsForms10.LISTBOX*')
    if ([DesktopSmoke]::Message($handle, 395, [IntPtr]::Zero, [IntPtr]::Zero).ToInt32() -eq 6) {
        if ($index -in 0,1,2,3) {
            $null = [DesktopSmoke]::Message($handle, 256, [IntPtr]36, [IntPtr]::Zero) # Home
            $null = [DesktopSmoke]::Message($handle, 256, [IntPtr]40, [IntPtr]::Zero) # Down
            if ($index -eq 0) { return }
            $null = [DesktopSmoke]::Message($handle, 256, [IntPtr]40, [IntPtr]::Zero)
            Click-Control (@{ 1='Chẩn đoán tổng hợp'; 2='CPU và RAM'; 3='Tiến trình' }[$index])
            return
        }
        $null = [DesktopSmoke]::Message($handle, 256, [IntPtr]35, [IntPtr]::Zero) # End
        $null = [DesktopSmoke]::Message($handle, 256, [IntPtr]13, [IntPtr]::Zero) # Enter
        if ($index -in 5,11) {
            $null = [DesktopSmoke]::Message($handle, 256, [IntPtr]38, [IntPtr]::Zero) # Up
            Click-Control (@{ 5='Tìm tệp chiếm nhiều dung lượng'; 11='Tìm thư mục chiếm nhiều dung lượng' }[$index])
        } else {
            Click-Control (@{ 4='Phần mềm'; 6='Đánh giá repository'; 7='Kế hoạch GitHub'; 8='Xem trước sao lưu';
                9='Trạng thái Agent'; 10='Dự án tin cậy'; 12='Ứng dụng khởi động'; 13='Bộ nhớ'; 14='Kiến thức' }[$index])
        }
        return
    }
    $null = [DesktopSmoke]::Message($handle, 0x0100, [IntPtr]0x24, [IntPtr]::Zero) # VK_HOME
    for ($step = 0; $step -lt $index; $step++) {
        $null = [DesktopSmoke]::Message($handle, 0x0100, [IntPtr]0x28, [IntPtr]::Zero) # VK_DOWN
    }
}
function Children-Of([int]$id) {
    Get-CimInstance Win32_Process -Filter ('ParentProcessId = {0}' -f $id)
}
function Find-SmokeWindow($runner) {
    Wait-Smoke {
        Get-Process -Name powershell | Where-Object { $_.MainWindowTitle -match '^Personal Agent(?: \d+\.\d+\.\d+)?$' } | Where-Object {
            $candidate = $_.Id
            Children-Of $runner.Id | Where-Object ProcessId -eq $candidate
        } | Select-Object -First 1
    }
}
function Test-Page([int]$index, [string]$title, [string]$inputValue, [string[]]$statuses, [string]$marker) {
    Select-Page $index
    $candidateTitle = @{ 0='Trợ lý AI'; 5='Tìm tệp chiếm nhiều dung lượng'; 11='Tìm thư mục chiếm nhiều dung lượng' }[$index]
    if ($candidateTitle -and (Find-Control $candidateTitle 'WindowsForms10.STATIC*')) { $title = $candidateTitle }
    Assert-Smoke (Find-Control $title 'WindowsForms10.STATIC*') ('Could not select ' + $title)
    if ($inputValue) {
        $handle = Control-Handle (Find-Control '*' 'WindowsForms10.EDIT*')
        Assert-Smoke ([DesktopSmoke]::Text($handle, 12, [IntPtr]::Zero, $inputValue) -ne [IntPtr]::Zero) 'Could not set input.'
    }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    if ($index -in 5,11 -and $title -eq $candidateTitle) { Click-Control 'Quét phạm vi đã chọn' }
    else { Click-Control 'Bắt đầu' }
    $state = Wait-Smoke {
        foreach ($name in $statuses) {
            if (Find-Control $name 'WindowsForms10.STATIC*') { return $name }
        }
        if ($statuses -notcontains 'Lỗi' -and (Find-Control 'Lỗi' 'WindowsForms10.STATIC*')) { throw "Unexpected error on $title" }
    } 19500
    $report = Read-Report
    Assert-Smoke ($report.Contains($marker)) ("Missing report field on $title ($marker)")
    $peak = if ($report -match 'Peak RSS của Core \(byte\)\s+·\s+(\d+)') { [long]$Matches[1] }
    [PSCustomObject]@{ page = $title; expectedText = $marker; status = $state; elapsedMs = $watch.ElapsedMilliseconds
        reportCorePeakBytes = $peak
        connection = (Find-Control '*Tiến trình kết nối Core*').Current.Name }
}

function Test-DailyCancel([int]$index, [string]$title, [string]$inputValue) {
    Select-Page $index
    if ($inputValue) {
        $handle = Control-Handle (Find-Control '*' 'WindowsForms10.EDIT*')
        Assert-Smoke ([DesktopSmoke]::Text($handle, 12, [IntPtr]::Zero, $inputValue) -ne [IntPtr]::Zero) 'Could not set input.'
    }
    if ($index -eq 11 -and (Find-Control 'Tìm thư mục chiếm nhiều dung lượng' 'WindowsForms10.STATIC*')) { Click-Control 'Quét phạm vi đã chọn' }
    else { Click-Control 'Bắt đầu' }
    $worker = Wait-Smoke { Children-Of $gui.Id | Where-Object Name -eq 'node.exe' | Select-Object -First 1 }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    Click-Control 'Hủy'
    $null = Wait-Smoke { Find-Control 'Đã hủy' }
    $null = Wait-Smoke { !(Get-Process -Id $worker.ProcessId -ErrorAction SilentlyContinue) }
    [PSCustomObject]@{ cancelledPage = $title; cancelMs = $watch.ElapsedMilliseconds; remainingTrackedCoreProcesses = 0 }
}

$root = [IO.Path]::GetFullPath((Join-Path $BenchmarkRoot '..'))
if ($StabilitySet) {
    if (!$StabilityRoot) { throw 'Use a separate release copy with synthetic stability fixtures.' }
    $root = (Resolve-Path -LiteralPath $StabilityRoot).Path
    $fixture = Join-Path $root 'projects\stability-fixture'
    $paths = @{ desktop = (Join-Path $root 'desktop'); missing = (Join-Path $fixture 'missing'); literal = (Join-Path $fixture 'literal!') }
    $labels = @{ completed = 'Hoàn thành'; partial = 'Kết quả một phần'; unavailable = 'Dữ liệu chưa có';
        clarify = 'Cần làm rõ yêu cầu'; rejected = 'Yêu cầu bị từ chối'; failed = 'Lỗi' }

    function Start-StabilityGui {
        Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList '/d','/c','Open-Personal-Agent.cmd' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    }
    function Enter-StabilityTurn([string]$value) {
        $edit = Control-Handle (Find-Control '*' 'WindowsForms10.EDIT*')
        $null = [DesktopSmoke]::Text($edit, 12, [IntPtr]::Zero, $value)
        Click-Control 'Bắt đầu'
    }
    function Wait-StabilityTurn {
        $null = Wait-Smoke { (Find-Control 'Bắt đầu' 'WindowsForms10.BUTTON*').Current.IsEnabled } 62000
        ((Read-Report) -split '\r?\nAgent\r?\n')[-1].Trim()
    }
    $launcher = Start-StabilityGui
    $gui = $null
    try {
        $gui = Find-SmokeWindow $launcher
        $window = [Windows.Automation.AutomationElement]::FromHandle($gui.MainWindowHandle)
        Select-Page 0
        if ($StabilitySet -eq 'lifecycle') {
            Enter-StabilityTurn 'Tôi muốn giải phóng 10 GB dung lượng nhưng không muốn mất dữ liệu quan trọng.'
            Assert-Smoke ((Wait-StabilityTurn).Contains('đường dẫn đầy đủ')) 'Expected a storage clarification.'
            foreach ($i in 1..10) {
                foreach ($page in 13,14,11,0) { Select-Page $page }
            }
            Enter-StabilityTurn 'D:'
            Assert-Smoke ((Wait-StabilityTurn).Contains('Mục tiêu bạn nêu')) 'Pending storage goal was lost on tab switch.'
            Enter-StabilityTurn $paths.missing
            Assert-Smoke ((Wait-StabilityTurn).Contains('directory-unavailable')) 'Missing folder was not reported.'
            Enter-StabilityTurn $paths.desktop
            Assert-Smoke ((Wait-StabilityTurn).Contains('AgentWindow.cs')) 'Retry did not read the replacement folder.'
            Test-DailyCancel 0 'Trang chính' 'Kiểm tra tình trạng máy tính'
            Enter-StabilityTurn 'Kiểm tra CPU và RAM'
            Assert-Smoke ((Wait-StabilityTurn).Contains('RAM vật lý')) 'Cannot run another task after cancelling.'
            Enter-StabilityTurn 'Kiểm tra tình trạng máy tính'
            $worker = Wait-Smoke { Children-Of $gui.Id | Where-Object Name -eq 'node.exe' | Select-Object -First 1 }
            Assert-Smoke ($gui.CloseMainWindow() -and $gui.WaitForExit(5000)) 'Window did not close during measurement.'
            $null = Wait-Smoke { !(Get-Process -Id $worker.ProcessId -ErrorAction SilentlyContinue) }
            Assert-Smoke ($launcher.WaitForExit(5000)) 'Launcher did not exit.'
            $launcher = Start-StabilityGui
            $gui = Find-SmokeWindow $launcher
            $window = [Windows.Automation.AutomationElement]::FromHandle($gui.MainWindowHandle)
            Select-Page 0
            Assert-Smoke (Find-Control 'Sẵn sàng') 'Restart did not reach ready.'
            Enter-StabilityTurn 'Nhớ lại dự án LamThạch giúp tôi.'
            Assert-Smoke ((Wait-StabilityTurn).Contains('bản ghi phiên chiều')) 'Persistent fixture was not recalled after restart.'
            [PSCustomObject]@{ tabSwitches = 40; recovered = $true; cancelled = $true; closedDuringTask = $true; reopenedAndRecalled = $true }
            return
        }
        $cases = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $BenchmarkRoot ("stability-v311-" + $StabilitySet + ".json")) | ConvertFrom-Json
        foreach ($case in $cases) {
            $watch = [Diagnostics.Stopwatch]::StartNew()
            $checks = @()
            foreach ($turn in $case.turns) {
                $value = $turn.ask
                foreach ($key in $paths.Keys) { $value = $value.Replace('{' + $key + '}', $paths[$key]) }
                Enter-StabilityTurn $value
                $answer = Wait-StabilityTurn
                $checks += [PSCustomObject]@{ expected = $turn.status; status = !!(Find-Control $labels[$turn.status] 'WindowsForms10.STATIC*')
                    evidence = @($turn.required | Where-Object { !$answer.Contains($_) }).Count -eq 0
                    relevant = @($turn.forbidden | Where-Object { $_ -and $answer.Contains($_) }).Count -eq 0
                    chars = $answer.Length }
            }
            $elapsed = $watch.ElapsedMilliseconds
            $gui.Refresh()
            [PSCustomObject]@{ task = $case.id; elapsedMs = $elapsed; guiMiB = [Math]::Round($gui.WorkingSet64 / 1MB,1); turns = $checks }
            Enter-StabilityTurn 'Thôi'
            $null = Wait-StabilityTurn
        }
    } finally {
        if ($gui -and !$gui.HasExited) { $null = $gui.CloseMainWindow(); $null = $gui.WaitForExit(5000) }
        if (!$launcher.WaitForExit(5000)) { $launcher.Kill() }
    }
    return
}
if ($PlanningSet) {
    $cases = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $PSScriptRoot ("planning-" + $PlanningSet + ".json")) | ConvertFrom-Json
    if ($PlanningRoot) { $root = (Resolve-Path -LiteralPath $PlanningRoot).Path }
    $launcher = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList '/d','/c','Open-Personal-Agent.cmd' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $gui = $null
    try {
        $gui = Find-SmokeWindow $launcher
        $window = [Windows.Automation.AutomationElement]::FromHandle($gui.MainWindowHandle)
        foreach ($case in $cases) {
            $watch = [Diagnostics.Stopwatch]::StartNew()
            foreach ($turn in @($case.ask,$case.next)) {
                if (!$turn) { continue }
                $value = $turn.Replace('{desktop}', (Join-Path $root 'desktop'))
                $edit = Control-Handle (Find-Control '*' 'WindowsForms10.EDIT*')
                $null = [DesktopSmoke]::Text($edit, 12, [IntPtr]::Zero, $value)
                Click-Control 'Bắt đầu'
                $null = Wait-Smoke { (Find-Control 'Bắt đầu' 'WindowsForms10.BUTTON*').Current.IsEnabled } 62000
            }
            $elapsed = $watch.ElapsedMilliseconds
            $gui.Refresh()
            $answer = ((Read-Report) -split '\r?\nAgent\r?\n')[-1]
            $missing = @($case.required | Where-Object { !$answer.Contains($_) })
            [PSCustomObject]@{ task = $case.id; elapsedMs = $elapsed; guiMiB = [Math]::Round($gui.WorkingSet64 / 1MB,1)
                matchedExpectedText = $missing.Length -eq 0; evidence = if ($case.source) { $answer.Contains($case.source) } }
        }
    } finally {
        if ($gui -and !$gui.HasExited) { $null = $gui.CloseMainWindow(); $null = $gui.WaitForExit(5000) }
        if (!$launcher.WaitForExit(5000)) { $launcher.Kill() }
    }
    return
}
$base = Join-Path (Join-Path $root 'projects') ('PA GUI trial ' + [Guid]::NewGuid().ToString('N'))
New-Item -Path $base -ItemType Directory | Out-Null
$source = Join-Path $base 'sample.txt'
[IO.File]::WriteAllText($source, 'Synthetic desktop smoke input.')
[IO.File]::WriteAllText((Join-Path $base 'package.json'), '{"name":"desktop-smoke","scripts":{"test":"node never.mjs"}}')
[IO.File]::WriteAllText((Join-Path $base 'README.md'), "# Desktop smoke" + [char]10 + [char]10 + 'Synthetic repository.')
$gui = $null
$launcher = $null
try {
    $started = [Diagnostics.Stopwatch]::StartNew()
    $launcher = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList '/d','/c','Open-Personal-Agent.cmd' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $gui = Find-SmokeWindow $launcher
    $startupMs = $started.ElapsedMilliseconds
    $window = [Windows.Automation.AutomationElement]::FromHandle($gui.MainWindowHandle)
    Select-Page 0
    Assert-Smoke (Find-Control 'Sẵn sàng') 'Desktop did not reach ready.'
    $cancelHandle = Control-Handle (Find-Control 'Hủy' 'WindowsForms10.BUTTON*')
    Assert-Smoke (!(Children-Of $gui.Id | Where-Object Name -eq 'node.exe')) 'Unexpected Node process at startup.'
    [PSCustomObject]@{ startupMs = $startupMs; guiWorkingSetBytes = $gui.WorkingSet64; idleCore = $false }
    Test-Page 0 'Trang chính' 'Kiểm tra CPU và RAM' @('Hoàn thành','Kết quả một phần') 'RAM vật lý'
    Test-Page 0 'Trang chính' 'Tôi không muốn kiểm tra tình trạng máy tính' @('Yêu cầu bị từ chối') 'phép kiểm tra chỉ đọc'
    Test-Page 0 'Trang chính' 'Máy tôi hôm nay hơi ì, kiểm tra giúp tôi.' @('Hoàn thành','Kết quả một phần') 'Số đo'
    if ($CheckClipboard) {
        Add-Type -AssemblyName System.Windows.Forms
        $previous = [Windows.Forms.Clipboard]::GetDataObject()
        try {
            Click-Control 'Sao chép'
            $clipboard = [Windows.Forms.Clipboard]::GetText()
            Assert-Smoke ($clipboard.Contains('Số đo') -and $clipboard.Contains("`r`n") -and !$clipboard.StartsWith("Bạn`r`n")) 'Copy did not preserve the latest multiline answer.'
            [PSCustomObject]@{ clipboardMultiline = $true }
        } finally {
            if ($previous) { [Windows.Forms.Clipboard]::SetDataObject($previous, $true) }
            else { [Windows.Forms.Clipboard]::Clear() }
        }
    }
    Test-Page 0 'Trang chính' 'Ổ D còn bao nhiêu dung lượng?' @('Hoàn thành') 'Ổ D: còn trống'
    Test-Page 0 'Trang chính' 'Kiểm tra xem Chrome đang chiếm bao nhiêu RAM.' @('Hoàn thành','Kết quả một phần') 'chrome'
    $conversation = Read-Report
    Assert-Smoke ($conversation.Contains('Ổ D còn bao nhiêu dung lượng?') -and $conversation.Contains('Kiểm tra xem Chrome')) 'Recent turns are missing.'
    Test-Page 0 'Trang chính' 'Tôi muốn giải phóng 10 GB dung lượng thì nên làm gì?' @('Cần làm rõ yêu cầu') 'đường dẫn đầy đủ'
    Test-Page 0 'Trang chính' 'D:' @('Hoàn thành') 'Mục tiêu bạn nêu'
    Test-Page 0 'Trang chính' $base @('Hoàn thành','Kết quả một phần') 'Mục tiêu của bạn là'
    Test-Page 0 'Trang chính' 'Kiểm tra ứng dụng khởi động cùng Windows.' @('Hoàn thành','Kết quả một phần') 'Startup Folder'
    Test-Page 0 'Trang chính' 'Phân tích dự án GitHub này và hướng dẫn cài đặt.' @('Cần làm rõ yêu cầu') 'đường dẫn đầy đủ'
    Test-Page 0 'Trang chính' $base @('Hoàn thành','Kết quả một phần') 'Runtime và dependency khai báo'
    Test-DailyCancel 0 'Trang chính' 'Kiểm tra tình trạng máy tính'
    if ($LocalModel) {
        Click-Control 'Dùng Ollama khi cần'
        Test-Page 0 'Trang chính' 'Mục nào đang ngốn tài nguyên của máy?' @('Cần làm rõ yêu cầu') 'Ollama đề xuất đo'
        Test-Page 0 'Trang chính' 'Đồng ý' @('Hoàn thành','Kết quả một phần') 'Ollama đề xuất phạm vi và bạn đã xác nhận'
        Click-Control 'Dùng Ollama khi cần'
    }
    Test-Page 1 'Chẩn đoán tổng hợp' '' @('Hoàn thành','Kết quả một phần') 'Nên kiểm tra theo thứ tự'
    Test-Page 2 'CPU và RAM' '' @('Hoàn thành','Kết quả một phần') 'CPU'
    Test-Page 3 'Tiến trình' '' @('Hoàn thành','Kết quả một phần') 'Số đo'
    Test-Page 4 'Phần mềm' '' @('Hoàn thành','Kết quả một phần') 'Số đo'
    Test-Page 5 'Tệp lớn' $base @('Hoàn thành','Kết quả một phần') 'sample.txt'
    Test-Page 6 'Đánh giá repository' $base @('Hoàn thành','Kết quả một phần') 'repository-review'
    Test-Page 7 'Kế hoạch GitHub' $base @('Bị chặn') 'Lý do chặn'
    Test-Page 8 'Xem trước sao lưu' $source @('Bị chặn') 'Đích dự kiến'
    $agentVersion = (Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
    Test-Page 9 'Trạng thái Agent' '' @('Hoàn thành') $agentVersion
    Test-Page 6 'Đánh giá repository' (Join-Path $base 'missing') @('Lỗi') 'repository-unavailable'
    Test-Page 11 'Dung lượng thư mục' $base @('Hoàn thành','Kết quả một phần') 'sample.txt'
    Test-Page 12 'Ứng dụng khởi động' '' @('Hoàn thành','Kết quả một phần') 'Startup Folder'
    Test-Page 14 'Kiến thức' 'Trần chống spam npm và giới hạn nhật ký' @('Hoàn thành') 'limits.md#L'
    Test-Page 14 'Kiến thức' 'OrbitQuartz calibration multiplier' @('Hoàn thành') 'Chưa đủ bằng chứng'
    Test-DailyCancel 11 'Dung lượng thư mục'
    Test-DailyCancel 12 'Ứng dụng khởi động'

    if ($TrustedUrl) {
        Select-Page 10
        Assert-Smoke (Find-Control 'Dự án tin cậy' 'WindowsForms10.STATIC*') 'Trusted page missing.'
        $urlEdit = Control-Handle (Find-Control '*' 'WindowsForms10.EDIT*')
        Assert-Smoke ([DesktopSmoke]::Text($urlEdit, 12, [IntPtr]::Zero, $TrustedUrl) -ne [IntPtr]::Zero) 'Could not set URL.'
        Click-Control 'Tải và đọc'
        $null = Wait-Smoke { Find-Control 'Hoàn thành' 'WindowsForms10.STATIC*' } 140000
        $checkout = Read-Report
        Assert-Smoke ($checkout.Contains('Commit lúc tải') -and $checkout.Contains('README')) 'Checkout report incomplete.'
        Click-Control 'Duyệt bước…'
        $approval = Wait-Smoke {
            $window.FindFirst('Descendants', (New-Object Windows.Automation.PropertyCondition(
                [Windows.Automation.AutomationElement]::NameProperty, 'Xác nhận chạy dự án tin cậy')))
        }
        $approvalHandle = Control-Handle $approval
        $null = [DesktopSmoke]::Message($approvalHandle, 0x0111, [IntPtr]7, [IntPtr]::Zero) # IDNO
        $null = Wait-Smoke { Find-Control 'Yêu cầu bị từ chối' 'WindowsForms10.STATIC*' }
        Assert-Smoke ((Read-Report).Contains('approval-required')) 'Refusal missing.'
        [PSCustomObject]@{ trustedClone = $true; trustedApprovalDeclined = $true }
    }

    Select-Page 3
    Click-Control 'Bắt đầu'
    $child = Wait-Smoke { Children-Of $gui.Id | Where-Object Name -eq 'node.exe' | Select-Object -First 1 }
    $worker = Wait-Smoke { Children-Of $child.ProcessId | Where-Object Name -eq 'node.exe' | Select-Object -First 1 }
    $null = [DesktopSmoke]::Message($cancelHandle, 0x00F5, [IntPtr]::Zero, [IntPtr]::Zero)
    $null = Wait-Smoke { Find-Control 'Đã hủy' }
    $null = Wait-Smoke { !(Get-Process -Id $child.ProcessId,$worker.ProcessId -ErrorAction SilentlyContinue) }
    [PSCustomObject]@{ cancelled = $true; remainingTrackedCoreProcesses = 0 }

    Click-Control 'Bắt đầu'
    $child = Wait-Smoke { Children-Of $gui.Id | Where-Object Name -eq 'node.exe' | Select-Object -First 1 }
    $worker = Wait-Smoke { Children-Of $child.ProcessId | Where-Object Name -eq 'node.exe' | Select-Object -First 1 }
    $helpers = @(Wait-Smoke { Children-Of $worker.ProcessId | Where-Object Name -eq "powershell.exe" | Select-Object -ExpandProperty ProcessId } 1500)
    $tracked = @($child.ProcessId, $worker.ProcessId) + $helpers
    Assert-Smoke ($gui.CloseMainWindow()) 'Could not request GUI close.'
    Assert-Smoke ($gui.WaitForExit(5000)) 'GUI did not close.'
    Assert-Smoke ($launcher.WaitForExit(5000)) 'Launcher did not exit.'
    $null = Wait-Smoke { !(Get-Process -Id $tracked -ErrorAction SilentlyContinue) }
    Assert-Smoke (([IO.File]::ReadAllText($source)) -eq 'Synthetic desktop smoke input.') 'Fixture changed.'
    [PSCustomObject]@{ closed = $true; remainingTrackedCoreProcesses = 0; trackedCoreAndHelperProcesses = $tracked.Count }

    $restart = [Diagnostics.Stopwatch]::StartNew()
    $launcher = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList '/d','/c','Open-Personal-Agent.cmd' -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $gui = Find-SmokeWindow $launcher
    $window = [Windows.Automation.AutomationElement]::FromHandle($gui.MainWindowHandle)
    Assert-Smoke (Find-Control 'Sẵn sàng') 'Restart did not reach ready.'
    Assert-Smoke (!(Children-Of $gui.Id | Where-Object Name -eq 'node.exe')) 'Restart launched an unexpected worker.'
    Select-Page 0
    Assert-Smoke (!(Read-Report).Contains('Kiểm tra xem Chrome')) 'A previous conversation appeared after restart.'
    [PSCustomObject]@{ restarted = $true; restartMs = $restart.ElapsedMilliseconds }
} finally {
    if ($gui -and !$gui.HasExited) {
        $null = $gui.CloseMainWindow()
        if (!$gui.WaitForExit(5000)) { $gui.Kill() }
    }
    if ($launcher -and !$launcher.WaitForExit(5000)) { $launcher.Kill() }
    $resolved = (Resolve-Path -LiteralPath $base).Path
    Assert-Smoke ($resolved -eq $base -and [IO.Path]::GetFileName($resolved) -match '^PA GUI trial [a-f0-9]{32}$') 'Invalid cleanup scope.'
    Remove-Item -LiteralPath $resolved -Recurse -Force
}
