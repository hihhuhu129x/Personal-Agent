# The launcher and app run from a fresh source ZIP. All inputs are synthetic.
param(
    [Parameter(Mandatory=$true)][string]$Archive,
    [Parameter(Mandatory=$true)][string]$Extraction,
    [ValidateSet('Baseline','Candidate')][string]$Profile = 'Candidate',
    [ValidateSet('Memory','Count','Bytes','Deadline','PersonalTasks','Automation','Composite','R3','ReviewR2','MemoryRouting')][string]$Scenario = 'Memory',
    [ValidateSet('3.9.0','3.9.1','3.9.2','3.9.3','3.9.4','4.0.0','4.0.1','4.0.2','4.1.0','4.1.3')][string]$ExpectedVersion
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $Extraction) { throw 'Use a fresh extraction directory.' }
Expand-Archive -LiteralPath $Archive -DestinationPath $Extraction
$root = (Resolve-Path -LiteralPath $Extraction).Path
$snapshot = Join-Path $root 'memory\knowledge\records.json'
if (Test-Path -LiteralPath $snapshot) { throw 'Fixture must start with an empty store.' }
$version = (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version
if (!$ExpectedVersion) { $ExpectedVersion = if($Profile -eq 'Baseline'){'3.9.0'}else{'3.9.1'} }
if ($version -ne $ExpectedVersion) { throw 'Unexpected package version.' }
$windowTitle = if($version -in '3.9.2','3.9.3','3.9.4','4.0.0','4.0.1','4.0.2','4.1.0','4.1.3') { 'Personal Agent ' + $version } else { 'Personal Agent' }

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

public static class MemoryLauncherGui
{
    private delegate bool Callback(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr l);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, Callback callback, IntPtr l);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowEnabled(IntPtr h);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr h, StringBuilder text, int max);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")] private static extern IntPtr ReadText(
        IntPtr h, uint message, IntPtr first, StringBuilder text, uint flags, uint time, out IntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")] private static extern IntPtr WriteText(
        IntPtr h, uint message, IntPtr first, string text, uint flags, uint time, out IntPtr result);
    [DllImport("user32.dll", EntryPoint="SendMessageTimeoutW")] private static extern IntPtr Send(
        IntPtr h, uint message, IntPtr first, IntPtr second, uint flags, uint time, out IntPtr result);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint message, IntPtr first, IntPtr second);

    public static IntPtr[] Windows(int pid)
    {
        var result = new List<IntPtr>();
        EnumWindows((h,l) => { int owner; GetWindowThreadProcessId(h,out owner); if (owner == pid && IsWindowVisible(h)) result.Add(h); return true; },IntPtr.Zero);
        return result.ToArray();
    }
    public static IntPtr[] Children(IntPtr parent)
    {
        var result = new List<IntPtr>();
        EnumChildWindows(parent,(h,l) => { if (IsWindowVisible(h)) result.Add(h); return true; },IntPtr.Zero);
        return result.ToArray();
    }
    public static string Class(IntPtr h) { var text = new StringBuilder(200); GetClassName(h,text,200); return text.ToString(); }
    public static string Text(IntPtr h)
    {
        var text = new StringBuilder(24000);
        IntPtr result;
        ReadText(h,13,(IntPtr)text.Capacity,text,2,1000,out result);
        return text.ToString();
    }
    public static void SetText(IntPtr h,string value)
    {
        IntPtr result;
        if (WriteText(h,12,IntPtr.Zero,value,2,1000,out result) == IntPtr.Zero) throw new InvalidOperationException("Set input failed.");
    }
    public static int Message(IntPtr h,uint message,int value)
    {
        IntPtr result;
        if (Send(h,message,(IntPtr)value,IntPtr.Zero,2,1000,out result) == IntPtr.Zero) throw new InvalidOperationException("UI message failed.");
        return result.ToInt32();
    }
}
'@

function Assert-Audit($condition, [string]$message) { if (!$condition) { throw $message } }
function Wait-Audit([scriptblock]$check,[string]$label,[int]$timeout=12000) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $value = & $check
        if ($value) { return $value }
        Start-Sleep -Milliseconds 45
    } while ($clock.ElapsedMilliseconds -lt $timeout)
    throw "Timeout for $label"
}
function Control([IntPtr]$owner,[string]$class,[string]$caption='') {
    foreach ($h in [MemoryLauncherGui]::Children($owner)) {
        if ([MemoryLauncherGui]::Class($h) -like $class -and (!$caption -or [MemoryLauncherGui]::Text($h) -eq $caption)) { return $h }
    }
}
function Post([IntPtr]$target,[int]$message) {
    Assert-Audit ($target -ne [IntPtr]::Zero -and [MemoryLauncherGui]::PostMessage($target,$message,[IntPtr]::Zero,[IntPtr]::Zero)) 'Control could not receive the UI action.'
}
function Click([IntPtr]$owner,[string]$caption) {
    $button = Control $owner 'WindowsForms10.BUTTON*' $caption
    Assert-Audit $button "Button unavailable: $caption"
    Post $button 245
}
function Modal([string]$caption) {
    Wait-Audit {
        foreach($h in [MemoryLauncherGui]::Windows($script:gui.Id)) {
            if([MemoryLauncherGui]::Text($h) -eq $caption){ return $h }
        }
    } $caption
}
function Page([int]$index) {
    $nav = Control $script:window 'WindowsForms10.LISTBOX*'
    if ($version -eq '4.1.3') {
        if ($index -eq 0) {
            $null = [MemoryLauncherGui]::Message($nav,256,36)
            $null = [MemoryLauncherGui]::Message($nav,256,40)
        } elseif ($index -in 13,16) {
            $null = [MemoryLauncherGui]::Message($nav,256,35)
            $null = [MemoryLauncherGui]::Message($nav,256,13)
            $caption = if ($index -eq 13) { 'Bộ nhớ' } else { 'Tự động hóa' }
            Click $script:window $caption
            $null = Wait-Audit { Control $script:window 'WindowsForms10.STATIC*' $caption } $caption
        } else { throw "No launcher fixture route for $index" }
        return
    }
    if ($index -eq 16) {
        $null = [MemoryLauncherGui]::Message($nav,256,35)
        return
    }
    $null = [MemoryLauncherGui]::Message($nav,256,36)
    for ($step=0; $step -lt $index; $step++) { $null = [MemoryLauncherGui]::Message($nav,256,40) }
}
function Report {
    $h=Control $script:window 'WindowsForms10.RichEdit*'
    if($h){ [MemoryLauncherGui]::Text($h) }
}
function LastAnswer {
    ((Report) -split '\r?\nAgent\r?\n')[-1].Trim()
}
function Submit([string]$value,[string]$button,[string]$marker,[switch]$Fresh) {
    $inputBox = Control $script:window 'WindowsForms10.EDIT*'
    Assert-Audit $inputBox 'Input missing.'
    $before = if ($Fresh) { Report }
    [MemoryLauncherGui]::SetText($inputBox,$value)
    Click $script:window $button
    $null = Wait-Audit {
        $control = Control $script:window 'WindowsForms10.BUTTON*' $button
        $body = Report
        $control -and [MemoryLauncherGui]::IsWindowEnabled($control) -and $body -and $body.Contains($marker) -and
            (!$Fresh -or ($body -cne $before -and (LastAnswer).Contains($marker)))
    } "$button result"
    Report
}
function Open-Agent {
    $entry = Join-Path $root 'Open-Personal-Agent.cmd'
    $script:launcher = Start-Process -FilePath (Join-Path $env:SystemRoot 'System32\cmd.exe') -ArgumentList ('/d /s /c ""' + $entry + '""') -WorkingDirectory (Split-Path -Parent $root) -WindowStyle Hidden -PassThru
    $script:gui = Wait-Audit {
        foreach ($child in Get-CimInstance Win32_Process -Filter ("ParentProcessId = " + $script:launcher.Id)) {
            if ($child.Name -ne 'powershell.exe') { continue }
            $process = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
            if ($process -and @([MemoryLauncherGui]::Windows($process.Id) | Where-Object { [MemoryLauncherGui]::Text($_) -eq $windowTitle }).Count -gt 0) { return $process }
        }
    } 'launcher WinForms'
    $script:window = @([MemoryLauncherGui]::Windows($script:gui.Id) | Where-Object { [MemoryLauncherGui]::Text($_) -eq $windowTitle })[0]
    if ($version -eq '4.1.3') {
        Assert-Audit (Control $script:window 'WindowsForms10.STATIC*' 'Tổng quan') 'Candidate did not open the dashboard.'
        Page 0
    }
}
function Close-Agent {
    Post $script:window 16
    Assert-Audit ($script:gui.WaitForExit(6000) -and $script:launcher.WaitForExit(6000)) 'Agent or launcher did not exit.'
    $script:gui = $null
    $script:launcher = $null
}
function Record-For([string]$text) {
    $data = Get-Content -Raw -Encoding UTF8 -LiteralPath $snapshot | ConvertFrom-Json
    Assert-Audit ($data.schemaVersion -eq 1) 'Snapshot schema changed.'
    $found = @($data.records | Where-Object text -ceq $text)
    Assert-Audit ($found.Count -eq 1) 'Expected exactly one recorded value.'
    $record = $found[0]
    Assert-Audit ($record.scope -eq 'personal' -and $record.kind -eq 'user-note' -and $record.verification -eq 'unverified' -and $record.id -match '^[a-f0-9-]{36}$' -and $record.updatedAt.Length -eq 24) 'Record structure mismatch.'
    $record
}
function Assert-Selected([string]$title) {
    $combo = Control $script:window 'WindowsForms10.COMBOBOX*'
    Assert-Audit ($combo -and [MemoryLauncherGui]::Message($combo,327,0) -ge 0 -and [MemoryLauncherGui]::Text($combo) -eq $title) 'Saved record is not selected.'
}
function Store-Hash { (Get-FileHash -Algorithm SHA256 -LiteralPath $snapshot).Hash }
function Save-Draft([string]$marker='Đã lưu ghi nhớ cục bộ') {
    Click $script:window 'Xem bản nháp…'
    Click (Modal 'Ghi nhớ cục bộ') 'Lưu ghi nhớ'
    $null = Wait-Audit {
        $control = Control $script:window 'WindowsForms10.BUTTON*' 'Tìm / xem'
        $control -and [MemoryLauncherGui]::IsWindowEnabled($control) -and (Report) -like "*$marker*"
    } 'memory commit acknowledgement'
}
function Pick-Edit {
    Click $script:window 'Xem bản nháp…'
    Click (Modal 'Chọn cách lưu ghi nhớ') 'Sửa mục đã chọn'
    Modal 'Ghi nhớ cục bộ'
}
function Run-FixtureCore($packet) {
    $previous = $OutputEncoding
    $OutputEncoding = New-Object Text.UTF8Encoding($false)
    try {
        $line = ConvertTo-Json -InputObject $packet -Compress -Depth 8
        $reply = $line | & node.exe (Join-Path $root 'core\desktop-bridge.mjs')
        Assert-Audit ($LASTEXITCODE -eq 0) 'Fixture Core process failed.'
        $reply | ConvertFrom-Json
    } finally { $OutputEncoding = $previous }
}

function Task-Record([string]$title) {
    $tasks = Get-Content -Raw -Encoding UTF8 -LiteralPath $taskSnapshot | ConvertFrom-Json
    $records = @($tasks.tasks | Where-Object title -ceq $title)
    Assert-Audit ($tasks.schemaVersion -eq 1 -and $records.Count -eq 1) 'Task snapshot schema or title mismatch.'
    $records[0]
}
function Task-Editor([string]$caption) {
    $editor = Modal $caption
    $fields = @([MemoryLauncherGui]::Children($editor) | Where-Object { [MemoryLauncherGui]::Class($_) -like 'WindowsForms10.EDIT*' })
    Assert-Audit ($fields.Count -eq 3) 'Task editor did not expose title, description and date.'
    @{ window=$editor; title=$fields[0]; description=$fields[1]; due=$fields[2] }
}
function Task-Save($editor) {
    Click $editor.window 'Lưu công việc'
    $null = Wait-Audit { (Report) -like '*Đã đọc lại đúng ID và phiên bản*' } 'task receipt and refresh'
}

function Personal-Tasks {
    $taskSnapshot = Join-Path $root 'memory\tasks\tasks.json'
    Assert-Audit (!(Test-Path -LiteralPath $taskSnapshot)) 'Tasks must start empty.'
    Open-Agent
    $title = 'Ôn hồ sơ Aurora'
    $today = [DateTime]::Today.ToString('yyyy-MM-dd')
    $firstAsk = 'Tạo công việc ' + $title
    $null = Submit $firstAsk 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    Click $script:window 'Xem bản nháp công việc…'
    Click (Modal 'Công việc mới · Chưa lưu') 'Hủy'
    $null = Wait-Audit { (Report) -like '*Chưa lưu công việc*' } 'task discard'
    Assert-Audit (!(Test-Path -LiteralPath $taskSnapshot)) 'Discard published a snapshot.'
    Page 0
    $null = Submit $firstAsk 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    $null = Submit 'Ghi nhớ: Tôi thích dùng CMD hơn PowerShell.' 'Bắt đầu' 'Bản nháp · Chưa lưu'
    Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp công việc…')) 'Task draft survived replacement.'
    $null = Submit $firstAsk 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp…')) 'Memory draft survived replacement.'
    Click $script:window 'Xem bản nháp công việc…'
    $editor = Task-Editor 'Công việc mới · Chưa lưu'
    Assert-Audit ([MemoryLauncherGui]::Text($editor.title) -ceq $title) 'Draft title changed on navigation.'
    [MemoryLauncherGui]::SetText($editor.due,$today)
    Task-Save $editor
    $first = Task-Record $title
    Assert-Audit ($first.dueDate -eq $today -and $first.status -eq 'pending') 'Initial stored deadline or status mismatch.'
    $null = Submit 'Aurora' 'Tìm / xem' $title
    Page 0
    $null = Submit 'Hôm nay tôi có công việc gì?' 'Bắt đầu' $title
    Assert-Audit ((LastAnswer) -like "*hạn $today*") 'Today recall did not use the saved date.'
    Close-Agent
    Open-Agent
    $null = Submit 'Hôm nay tôi có công việc gì?' 'Bắt đầu' $title
    $reopened = Task-Record $title
    Assert-Audit ($reopened.id -eq $first.id -and $reopened.updatedAt -eq $first.updatedAt) 'Reopen changed ID or revision.'

    $null = Submit ('Đánh dấu công việc ' + $title + ' đã hoàn thành.') 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    Click $script:window 'Xem bản nháp công việc…'
    $editor = Task-Editor 'Cập nhật công việc · Chưa lưu'
    $past = [DateTime]::Today.AddDays(-1).ToString('yyyy-MM-dd')
    [MemoryLauncherGui]::SetText($editor.due,$past)
    [MemoryLauncherGui]::SetText($editor.description,('ế' * 220) + ('"' * 74))
    Task-Save $editor
    $updated = Task-Record $title
    Assert-Audit ($updated.id -eq $first.id -and $updated.updatedAt -gt $first.updatedAt -and $updated.status -eq 'completed' -and $updated.dueDate -eq $past) 'Update did not retain identity or requested values.'
    Page 0
    $null = Submit 'Công việc nào đã quá hạn?' 'Bắt đầu' 'Chưa thấy công việc phù hợp'
    $near = $title + ' nâng cao'
    $null = Submit ('Tạo công việc ' + $near) 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    Click $script:window 'Xem bản nháp công việc…'
    Task-Save (Task-Editor 'Công việc mới · Chưa lưu')
    Page 0
    $null = Submit 'Hủy công việc ôn hồ sơ.' 'Bắt đầu' 'Có nhiều công việc phù hợp'
    Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp công việc…')) 'Ambiguous task prepared an update.'
    $null = Submit ('Hủy công việc ' + $near) 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    $other = Task-Record $near
    $packet = @{ version=1; operation='task-save'; id=$other.id; revision=$other.updatedAt; record=@{
        title=$near; description='Đổi từ phiên ghi đồng thời.'; status='pending'; priority='high'; dueDate=$null; checklist=@() } }
    Assert-Audit ((Run-FixtureCore $packet).status -eq 'completed') 'Concurrent writer fixture failed.'
    $after = (Get-FileHash -LiteralPath $taskSnapshot -Algorithm SHA256).Hash
    Click $script:window 'Xem bản nháp công việc…'
    $null = Wait-Audit { (Report) -like '*Công việc đã thay đổi*' } 'stale task proposal rejected'
    Assert-Audit ((Get-FileHash -LiteralPath $taskSnapshot -Algorithm SHA256).Hash -eq $after) 'Stale task proposal modified the snapshot.'
    Page 0
    $null = Submit 'Kiểm tra RAM.' 'Bắt đầu' 'RAM vật lý'
    Close-Agent
    'WinForms launcher personal tasks passed: title, discard, commit, search, today, persistence, completion, ambiguity, stale revision, draft changes and RAM.'
}

function Try-OriginalCompositeCancellation {
    $question = 'Đo CPU và RAM; xem công việc hôm nay và nhắc lại terminal mặc định của tôi.'
    $inputBox = Control $script:window 'WindowsForms10.EDIT*'
    $run = Control $script:window 'WindowsForms10.BUTTON*' 'Bắt đầu'
    $owner = $script:gui.Id
    $before = Report
    [MemoryLauncherGui]::SetText($inputBox,$question)
    Click $script:window 'Bắt đầu'
    $observed = $null
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while ($clock.ElapsedMilliseconds -lt 850) {
        $cancel = Control $script:window 'WindowsForms10.BUTTON*' 'Hủy'
        if ($cancel -and [MemoryLauncherGui]::IsWindowEnabled($cancel) -and ![MemoryLauncherGui]::IsWindowEnabled($run)) {
            $observed = Get-CimInstance Win32_Process -Filter "ParentProcessId = $owner AND Name = 'node.exe'" |
                Select-Object -First 1
            if ($observed -and [MemoryLauncherGui]::IsWindowEnabled($cancel)) { Post $cancel 245; break }
        }
        Start-Sleep -Milliseconds 12
    }
    $null = Wait-Audit { [MemoryLauncherGui]::IsWindowEnabled($run) -and (Report) -cne $before } 'original composite completion'
    if ($observed -and (Control $script:window 'WindowsForms10.STATIC*' 'Đã hủy')) {
        $null = Wait-Audit { !(Get-Process -Id $observed.ProcessId -ErrorAction SilentlyContinue) } 'original Core process exit'
        return $true
    }
    return $false
}
function Check-R3Questions {
    $cases = @(
        @{ question='RAM hiện tại còn bao nhiêu và tôi có việc nào quá hạn không?'; expected=@('Còn khả dụng','Kiểm định R3 quá hạn'); denied=@('Kiểm định lịch Aurora','Kiểm định R3 Hổ phách','Đang dùng') },
        @{ question='Tôi cần làm gì hôm nay, máy còn bao nhiêu RAM?'; expected=@('Còn khả dụng','Kiểm định lịch Aurora'); denied=@('Kiểm định R3 quá hạn','Kiểm định R3 Hổ phách','Đang dùng') },
        @{ question='Máy đang dùng bao nhiêu RAM, đồng thời xem công việc hôm nay.'; expected=@('Đang dùng','Kiểm định lịch Aurora'); denied=@('Kiểm định R3 quá hạn','Kiểm định R3 Hổ phách','còn khả dụng') },
        @{ question='Nhắc tôi các việc sắp đến hạn rồi kiểm tra CPU.'; expected=@('Kiểm định R3 Hổ phách','% bận trong mẫu'); denied=@('Kiểm định lịch Aurora','Kiểm định R3 quá hạn','RAM vật lý') },
        @{ question='Hôm nay có việc nào cần làm và terminal mặc định của tôi là gì?'; expected=@('Kiểm định lịch Aurora','Tôi thích dùng CMD hơn PowerShell.'); denied=@('Kiểm định R3 quá hạn','Kiểm định R3 Hổ phách','RAM vật lý') }
    )
    foreach ($case in $cases) {
        $null = Submit $case.question 'Bắt đầu' 'Kết quả · hoàn thành' -Fresh
        $answer = LastAnswer
        foreach ($fragment in $case.expected) { Assert-Audit ($answer.Contains($fragment)) "R3 missing $fragment for $($case.question)" }
        foreach ($fragment in $case.denied) { Assert-Audit (!$answer.Contains($fragment)) "R3 read outside scope for $($case.question)" }
        Write-Output "R3 P3 verified $($case.question)"
    }
    $null = Submit 'Đo RAM và nhắc lại ghi chú Alpha và ghi chú Beta.' 'Bắt đầu' 'Hãy chọn một ghi chú' -Fresh
    Assert-Audit ((LastAnswer) -notmatch 'RAM vật lý|Đang dùng|còn khả dụng|Kết quả · hoàn thành' -and
        !(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp…')) 'R3 C1 dispatched or produced a draft.'
    Write-Output 'R3 C1 refused the combined note query.'
    $null = Submit 'RAM còn bao nhiêu và RAM đang dùng bao nhiêu?' 'Bắt đầu' 'còn khả dụng' -Fresh
    $ram = LastAnswer
    Assert-Audit ([regex]::Matches($ram,'RAM vật lý').Count -eq 1 -and
        $ram -match 'Đang dùng\s+\d[\d.,]*\s+[GMK]iB,\s+còn khả dụng\s+\d[\d.,]*\s+[GMK]iB' -and
        $ram -notmatch 'Công việc ·|Bộ nhớ ·') 'R3 combined RAM missed a value or ran another domain.'
    Write-Output 'R3 original WinForms displayed both values in one RAM sample.'
}
function Automation([switch]$Composite,[switch]$R3) {
    $taskSnapshot = Join-Path $root 'memory\tasks\tasks.json'
    $question = 'Xem công việc hôm nay, đo RAM và nhắc lại terminal mặc định của tôi.'
    Assert-Audit (!(Test-Path -LiteralPath $taskSnapshot)) 'Task store must start empty.'
    Open-Agent
    Page 16
    $null = Wait-Audit { (Report) -like '*Chưa bật*' } 'automation off on fresh launcher'
    Click $script:window 'Chạy ngay'
    $null = Wait-Audit { (Report) -like '*RAM vật lý*MiB khả dụng*' -and (Report) -like '*Đã hoàn thành*' } 'PC preset actual sample'
    Assert-Audit ((Report) -like '*Chưa bật*' -and !(Test-Path -LiteralPath $taskSnapshot) -and !(Test-Path -LiteralPath $snapshot)) 'Manual PC run armed a schedule or made a store.'
    Page 0
    if ($Composite) {
        $null = Submit $question 'Bắt đầu' 'Chưa thấy ghi chú đủ liên quan'
        $empty = LastAnswer
        Assert-Audit ($empty -like '*Không có công việc trong phạm vi hạn*' -and
            $empty -like '*PC · Số đo Windows hiện tại*RAM vật lý*Đang dùng*còn khả dụng*' -and
            !(Test-Path -LiteralPath $taskSnapshot) -and !(Test-Path -LiteralPath $snapshot)) 'I20 empty composite wrote a store or omitted a reader.'
    }
    $null = Submit 'Ghi nhớ: Tôi thích dùng CMD hơn PowerShell.' 'Bắt đầu' 'Bản nháp · Chưa lưu'
    Save-Draft 'Đã đọc lại đúng bản ghi'
    Page 0
    $null = Submit 'Terminal mặc định của tôi là gì?' 'Bắt đầu' 'Tôi thích dùng CMD hơn PowerShell.'
    Assert-Audit ((LastAnswer) -like '*Tôi thích dùng CMD hơn PowerShell.*') 'R05 did not recall the saved CMD preference.'
    $memoryHash = Store-Hash
    $fake = 'DSN%40FixtureR05'
    $null = Submit ('Ghi nhớ: postgres://:' + $fake + '@host.invalid:5432/db') 'Bắt đầu' 'Hãy bỏ dữ liệu nhạy cảm'
    Assert-Audit ((Report) -notlike "*$fake*" -and (Store-Hash) -eq $memoryHash -and
        !(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp…')) 'R05 DSN was leaked or saved.'
    $null = Submit 'Kiểm tra RAM.' 'Bắt đầu' 'RAM vật lý'
    Assert-Audit ((LastAnswer) -like '*RAM vật lý*') 'R05 RAM reader did not run.'

    $today = [DateTime]::Today.ToString('yyyy-MM-dd')
    $null = Submit 'Tạo công việc Kiểm định lịch Aurora.' 'Bắt đầu' 'Bản nháp công việc · Chưa lưu'
    Click $script:window 'Xem bản nháp công việc…'
    $editor = Task-Editor 'Công việc mới · Chưa lưu'
    [MemoryLauncherGui]::SetText($editor.due,$today)
    Task-Save $editor
    $saved = Task-Record 'Kiểm định lịch Aurora'
    Assert-Audit ($saved.dueDate -eq $today) 'Task fixture date mismatch.'
    if ($R3) {
        foreach ($fixture in @(
            @{ title='Kiểm định R3 quá hạn'; date=[DateTime]::Today.AddDays(-1).ToString('yyyy-MM-dd') },
            @{ title='Kiểm định R3 Hổ phách'; date=[DateTime]::Today.AddDays(1).ToString('yyyy-MM-dd') }
        )) {
            Page 0
            $null = Submit ('Tạo công việc ' + $fixture.title + '.') 'Bắt đầu' 'Bản nháp công việc · Chưa lưu' -Fresh
            Click $script:window 'Xem bản nháp công việc…'
            $editor = Task-Editor 'Công việc mới · Chưa lưu'
            [MemoryLauncherGui]::SetText($editor.due,$fixture.date)
            Task-Save $editor
            Assert-Audit ((Task-Record $fixture.title).dueDate -eq $fixture.date) 'R3 fixture date mismatch.'
        }
    }
    $taskHash = (Get-FileHash -LiteralPath $taskSnapshot -Algorithm SHA256).Hash
    Page 16
    $combo = Control $script:window 'WindowsForms10.COMBOBOX*'
    $null = [MemoryLauncherGui]::Message($combo,256,40)
    Assert-Audit ([MemoryLauncherGui]::Message($combo,327,0) -eq 1) 'Could not select task reminder preset.'
    Click $script:window 'Chạy ngay'
    $null = Wait-Audit { (Report) -like '*Hôm nay · 1*' -and (Report) -like '*Kiểm định lịch Aurora*' } 'task reader on actual snapshot'
    Assert-Audit ((Store-Hash) -eq $memoryHash -and (Get-FileHash -LiteralPath $taskSnapshot -Algorithm SHA256).Hash -eq $taskHash) 'Automation changed snapshot bytes.'
    Click $script:window 'Bật lịch…'
    $dialog = Modal 'Bật lịch tự động hóa'
    Assert-Audit ([MemoryLauncherGui]::PostMessage($dialog,273,[IntPtr]6,[IntPtr]::Zero)) 'Could not approve periodic routine.'
    $null = Wait-Audit { (Report) -like '*Đang chờ*Dự kiến chạy tiếp*' } 'armed schedule'
    if ($Composite) {
        $routineBefore = ((Report) -split 'Lịch sử trong phiên')[-1]
        Page 0
        $null = Submit $question 'Bắt đầu' 'Công việc phù hợp · 1'
        $answer = LastAnswer
        Assert-Audit ($answer -like '*Công việc · Trạng thái cục bộ*Kiểm định lịch Aurora*' -and $answer.Contains($today) -and
            $answer -like '*PC · Số đo Windows hiện tại*RAM vật lý*Đang dùng*còn khả dụng*' -and
            $answer -like '*Bộ nhớ · Thông tin đã lưu*Tôi thích dùng CMD hơn PowerShell.*' -and
            !(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp…')) 'I21 populated composite missed evidence or exposed a draft.'
        $null = Submit 'Tiếp tục' 'Bắt đầu' 'Bạn muốn thực hiện lại phần nào?'
        if ($version -in '4.0.1','4.0.2','4.1.0') {
            $null = Submit 'Chẩn đoán dự án R2Fixture bị lỗi.' 'Bắt đầu' 'dòng lỗi đầu tiên' -Fresh
            if ($version -eq '4.1.0') {
                $null = Submit $question 'Bắt đầu' 'Công việc phù hợp · 1' -Fresh
                Assert-Audit ((LastAnswer) -like '*lifecycle = start*') 'The independent composite did not start a new lifecycle.'
            } else {
                $null = Submit $question 'Bắt đầu' 'Hãy xác định mục tiêu mới' -Fresh
            }
            $null = Submit 'Bắt đầu nhiệm vụ mới' 'Bắt đầu' 'Đã bắt đầu nhiệm vụ mới' -Fresh
            $null = Submit $question 'Bắt đầu' 'Công việc phù hợp · 1' -Fresh
            if (Try-OriginalCompositeCancellation) {
                Write-Output 'R2 original ZIP observed active Core cancellation and verified process exit.'
            } else {
                Write-Output 'R2 original ZIP did not capture a running cancellation before Core finished.'
            }
            $null = Submit $question 'Bắt đầu' 'Công việc phù hợp · 1' -Fresh
        }
        if ($R3) {
            # Start the matrix with a fresh budget after the cancellation regression.
            $null = Submit 'Bắt đầu nhiệm vụ mới' 'Bắt đầu' 'Đã bắt đầu nhiệm vụ mới' -Fresh
            Check-R3Questions
        }
        Assert-Audit ((Store-Hash) -eq $memoryHash -and (Get-FileHash -LiteralPath $taskSnapshot -Algorithm SHA256).Hash -eq $taskHash) 'I20 composite changed snapshot bytes.'
        Page 16
        $null = Wait-Audit { (Report) -like '*Đang chờ*Dự kiến chạy tiếp*' } 'schedule after composite Ask'
        $routineAfter = ((Report) -split 'Lịch sử trong phiên')[-1]
        Assert-Audit ($routineBefore -ceq $routineAfter) 'I21 composite changed routine history.'
        Write-Output 'I20/I21 WinForms Composite passed: empty and populated stores, three evidence sections, explicit follow-up, armed automation and byte-identical snapshots.'
    }
    Close-Agent
    Open-Agent
    Page 16
    $null = Wait-Audit { (Report) -like '*Chưa bật*' } 'restart remains off'
    Close-Agent
    'WinForms automation launcher and R05 passed from clean ZIP: PC, stored task reminders, snapshot hashes, CMD recall, synthetic DSN, RAM and restart off.'
}

$script:gui = $null
$script:launcher = $null
$cmd = 'tôi thích dùng CMD hơn PowerShell.'
$draft = 'Hãy nhớ rằng ' + $cmd
try {
    if ($Scenario -eq 'MemoryRouting') {
        $fixture = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'tests\fixtures\desktop-v402-r3.json') | ConvertFrom-Json
        $marker = $fixture.markers[0]
        $fixtureText = "Đọc tuyển tập thiên văn $marker cuối tuần."
        Open-Agent
        $null = Submit ('Ghi nhớ: ' + $fixtureText) 'Bắt đầu' 'Bản nháp · Chưa lưu'
        Save-Draft 'Đã đọc lại đúng bản ghi'
        $record = Record-For $fixtureText
        $before = (Get-FileHash -LiteralPath $snapshot -Algorithm SHA256).Hash
        Page 0
        $null = Submit ('Nhắc lại ghi chú ' + $record.title) 'Bắt đầu' $marker -Fresh
        foreach ($item in $fixture.negative) {
            $message = if ($item.domain -eq 'project') { 'phân tích dự án nào' } else { 'tiếp tục tác vụ nào' }
            $null = Submit $item.question 'Bắt đầu' $message -Fresh
            $report = LastAnswer
            Assert-Audit (!$report.Contains($marker) -and !$report.Contains('Ghi chú đã lưu')) "S07 $($item.id) displayed Memory."
            Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Mở Dự án tin cậy')) "S07 $($item.id) opened a review handoff."
        }
        Assert-Audit ((Get-FileHash -LiteralPath $snapshot -Algorithm SHA256).Hash -ceq $before) 'S07 changed the snapshot.'
        Close-Agent
        'S07 WinForms passed 8/8 project and task clarifications, positive recall and byte-identical Memory.'
        return
    }
    if ($Scenario -eq 'ReviewR2') {
        $grammar = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'tests\fixtures\desktop-v402-r2.json') | ConvertFrom-Json
        $cases = @($grammar.required | ForEach-Object { @{ question=$_; url=$grammar.url } })
        if ($version -eq '4.1.0') {
            $development = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $root 'benchmarks\desktop-v410-development.json') | ConvertFrom-Json
            foreach ($item in ($development | Where-Object { $_.id -in 'G01','G02' })) {
                $cases += @{ question=$item.turns[0][0]; url=('https://github.com/' + $item.turns[0][2] + '.git') }
            }
        }
        $projects = Join-Path $root 'projects'
        $before = @(Get-ChildItem -LiteralPath $projects -Force | ForEach-Object Name)
        Open-Agent
        foreach ($case in $cases) {
            $null = Submit $case.question 'Bắt đầu' 'Mới có URL' -Fresh
            $homeInput = Control $script:window 'WindowsForms10.EDIT*'
            Assert-Audit ([MemoryLauncherGui]::Text($homeInput) -eq '') 'FollowUp did not clear Home input.'
            Click $script:window 'Mở Dự án tin cậy'
            $null = Wait-Audit {
                $trustedInput = Control $script:window 'WindowsForms10.EDIT*'
                $trustedInput -and [MemoryLauncherGui]::Text($trustedInput) -ceq $case.url -and
                    (Control $script:window 'WindowsForms10.BUTTON*' 'Tải và đọc')
            } 'native URL handoff'
            Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Chấp nhận cây đã đọc')) 'Handoff opened an approval control.'
            $returnCaption = if ($version -eq '4.1.3') { 'Tiếp tục phân tích tại Trợ lý AI' } else { 'Tiếp tục phân tích tại Trang chính' }
            Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' $returnCaption)) 'Handoff returned without review.'
            Page 0
            Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Mở Dự án tin cậy')) 'Handoff survived consumption.'
        }
        Assert-Audit ((@((Get-ChildItem -LiteralPath $projects -Force | ForEach-Object Name)) -join '|') -ceq ($before -join '|')) 'Handoff created project files.'
        Close-Agent
        "Original ZIP WinForms passed $($cases.Count)/$($cases.Count) GitHub handoffs with no project writes or approval controls."
        return
    }
    if ($Scenario -in 'Automation','Composite','R3') {
        Automation -Composite:($Scenario -ne 'Automation') -R3:($Scenario -eq 'R3')
        return
    }
    if ($Scenario -eq 'PersonalTasks') { Personal-Tasks; return }
    if($Scenario -eq 'Deadline') {
        Open-Agent
        $firstText = 'Hạn cuối của Alpha là ngày 20/12/2026.'
        $updateText = 'Hạn cuối của Alpha là ngày 22/12/2026.'
        $otherText = 'Hạn cuối của Alpha là ngày 27/12/2026.'
        $null = Submit ('Ghi nhớ: ' + $firstText) 'Bắt đầu' 'Bản nháp · Chưa lưu'
        Assert-Audit (!(Test-Path -LiteralPath $snapshot)) 'Draft published a deadline before confirmation.'
        Save-Draft 'Đã đọc lại đúng bản ghi'
        $first = Record-For $firstText
        Page 0
        $null = Submit ('Ghi nhớ: ' + $updateText) 'Bắt đầu' 'Khác giá trị cùng thuộc tính'
        $editor = Pick-Edit
        $null = Wait-Audit {
            $shown = @([MemoryLauncherGui]::Children($editor) | Where-Object {
                [MemoryLauncherGui]::Class($_) -like 'WindowsForms10.EDIT*'
            } | ForEach-Object { [MemoryLauncherGui]::Text($_) })
            $old = @($shown | Where-Object { $_.Contains($firstText) -and $_.Contains($first.updatedAt) })
            $old.Count -eq 1 -and $shown -ccontains $updateText
        } 'display of old and proposed deadlines'
        Click $editor 'Lưu ghi nhớ'
        $null = Wait-Audit { (Report) -like '*Đã đọc lại đúng bản ghi*' } 'deadline edit receipt'
        $updated = Record-For $updateText
        Assert-Audit ($updated.id -eq $first.id -and $updated.updatedAt -gt $first.updatedAt -and $updated.category -eq 'goal') 'Deadline revision or ID mismatch.'
        Assert-Selected $updated.title
        Close-Agent
        Open-Agent
        $null = Submit 'Deadline của Alpha là khi nào?' 'Bắt đầu' '22/12/2026'
        Assert-Audit ((LastAnswer) -like "*$updateText*" -and (LastAnswer) -notlike '*20/12/2026*') 'Recall did not use the approved revision.'

        $null = Submit ('Ghi nhớ: ' + $otherText) 'Bắt đầu' 'Khác giá trị cùng thuộc tính'
        $unchanged = Store-Hash
        Click $script:window 'Xem bản nháp…'
        $chooser = Modal 'Chọn cách lưu ghi nhớ'
        if ($version -in '3.9.2','3.9.3','3.9.4','4.0.0','4.0.1','4.0.2','4.1.0') {
            Assert-Audit (Control $chooser 'WindowsForms10.STATIC*' 'Các ghi chú có giá trị mâu thuẫn. Chọn lưu ghi chú mới sẽ giữ cả hai giá trị.') 'Conflict warning is missing.'
        }
        Assert-Audit ((Store-Hash) -eq $unchanged) 'Opening the chooser wrote to the snapshot.'
        Click $chooser 'Lưu ghi chú mới'
        Click (Modal 'Ghi nhớ cục bộ') 'Lưu ghi nhớ'
        $null = Wait-Audit { (Report) -like '*Đã đọc lại đúng bản ghi*' } 'second deadline receipt'
        $other = Record-For $otherText
        $kept = Record-For $updateText
        Assert-Audit ($other.id -ne $kept.id -and $kept.updatedAt -eq $updated.updatedAt) 'Creating a new conflict changed the existing record.'
        Page 0
        $null = Submit 'Deadline của Alpha là khi nào?' 'Bắt đầu' 'giá trị khác nhau cho cùng một thuộc tính'
        Assert-Audit ((LastAnswer) -like "*$updateText*" -and (LastAnswer) -like "*$otherText*") 'Conflicting recall must show both sources.'
        [PSCustomObject]@{ version=$version; scenario=$Scenario; title=$windowTitle; startedEmpty=$true;
            receipt=$true; oldAndProposedShown=$true; editedSameId=$true; revisionAdvanced=$true; reopened=$true;
            explicitlyKeptBoth=$true; conflictWarning=($version -in '3.9.2','3.9.3','3.9.4','4.0.0','4.0.1','4.0.2','4.1.0'); recallShowedBoth=$true } | ConvertTo-Json -Compress
        Close-Agent
        return
    }
    if($Scenario -ne 'Memory') {
        & node.exe (Join-Path (Get-Location) 'tests\fixtures\v391-capacity.mjs') $root $Scenario
        Assert-Audit ($LASTEXITCODE -eq 0) 'Could not build synthetic capacity fixture.'
        $before = Store-Hash
        $loaded = Get-Item -LiteralPath $snapshot
        Open-Agent
        $capacityDraft = 'Ghi nhớ: Capacity check has no pre-existing equivalent. ' + ('Synthetic ' * 30).Trim()
        $null = Submit $capacityDraft 'Bắt đầu' 'Bản nháp · Chưa lưu'
        Click $script:window 'Xem bản nháp…'
        Click (Modal 'Ghi nhớ cục bộ') 'Lưu ghi nhớ'
        $null = Wait-Audit { (Report) -like '*Kho Bộ nhớ đã đầy*' } 'capacity refusal'
        Click (Modal 'Ghi nhớ cục bộ') 'Hủy'
        $null = Wait-Audit { [MemoryLauncherGui]::IsWindowEnabled($script:window) } 'close rejected editor'
        Assert-Audit ((Store-Hash) -eq $before) 'Refusal changed capacity snapshot.'
        [PSCustomObject]@{ version=$version; scenario=$Scenario; bytes=$loaded.Length; capacityRejected=$true; unchanged=$true } | ConvertTo-Json -Compress
        Close-Agent
        return
    }
    Open-Agent
    Page 13
    $null = Submit 'old-filter-marker' 'Tìm / xem' 'Chưa tìm thấy'
    Page 0
    $null = Submit $draft 'Bắt đầu' 'Bản nháp · Chưa lưu'
    if($Profile -eq 'Candidate') {
        Assert-Audit ((LastAnswer) -notlike '*Ghi chú đã lưu*' -and (Control $script:window 'WindowsForms10.STATIC*' 'Bản nháp chưa lưu')) 'Draft resembles a confirmed save.'
    }
    Assert-Audit (!(Test-Path -LiteralPath $snapshot)) 'Draft published a snapshot.'
    Click $script:window 'Xem bản nháp…'
    Click (Modal 'Ghi nhớ cục bộ') 'Hủy'
    $null = Wait-Audit { Control $script:window 'WindowsForms10.BUTTON*' 'Tìm / xem' } 'editor cancel'
    Assert-Audit (!(Test-Path -LiteralPath $snapshot)) 'Cancelled draft published a snapshot.'
    Page 0
    $null = Submit $draft 'Bắt đầu' 'Bản nháp · Chưa lưu'
    Click $script:window 'Xem bản nháp…'
    Click (Modal 'Ghi nhớ cục bộ') 'Lưu ghi nhớ'
    $null = Wait-Audit { (Test-Path -LiteralPath $snapshot) -and (Report) -like '*Đã lưu ghi nhớ cục bộ*' } 'commit receipt and snapshot'
    $first = Record-For $cmd
    Assert-Audit ($first.category -eq 'preference' -and $first.source -eq 'user-chat') 'Terminal category or source mismatch.'
    $staleFilter = (Report) -like '*Chưa tìm thấy*'
    if($Profile -eq 'Candidate') {
        Assert-Audit (!$staleFilter) 'Search filter hid a newly saved record.'
        Assert-Selected $first.title
    }
    $null = Submit 'CMD' 'Tìm / xem' 'Tìm thấy 1 mục'
    Page 0
    $null = Submit 'Tôi thích dùng terminal nào?' 'Bắt đầu' $cmd
    $null = Submit 'Nhắc lại ghi chú CMD.' 'Bắt đầu' $cmd
    if($Profile -eq 'Candidate') {
        $persisted = Store-Hash
        $null = Submit 'Hướng dẫn kiểm tra phiên bản Node theo sở thích đã lưu.' 'Bắt đầu' 'node --version'
        Assert-Audit ((LastAnswer) -like '*→ cmd*' -and (LastAnswer) -like '*user-chat*') 'Missing stored CMD provenance for Node guide.'
        $null = Submit 'Lần này hướng dẫn kiểm tra phiên bản Node bằng PowerShell.' 'Bắt đầu' '→ powershell'
        Assert-Audit ((LastAnswer) -like '*node --version*' -and (LastAnswer) -notlike '*user-chat*' -and (Store-Hash) -eq $persisted) 'Explicit terminal did not override the saved preference.'
        $null = Submit 'Lần này hướng dẫn bằng PowerShell.' 'Bắt đầu' 'Bạn muốn tôi hướng dẫn thao tác nào'
        Assert-Audit ((LastAnswer) -notlike '*node --version*') 'An underspecified follow-up inherited a command without session evidence.'
    }
    Close-Agent
    Open-Agent
    $null = Submit 'Tôi thích dùng terminal nào?' 'Bắt đầu' $cmd
    $reopened = Record-For $cmd
    Assert-Audit ($reopened.id -eq $first.id -and $reopened.updatedAt -eq $first.updatedAt) 'Reopen changed the receipt.'
    if($Profile -eq 'Candidate') {
        $ps = 'từ nay tôi thích dùng PowerShell hơn CMD.'
        $null = Submit ('Hãy nhớ rằng ' + $ps) 'Bắt đầu' 'Khác giá trị cùng thuộc tính'
        Click (Pick-Edit) 'Lưu ghi nhớ'
        $null = Wait-Audit { (Report) -like '*Đã đọc lại đúng bản ghi*' } 'updated record'
        $updated = Record-For $ps
        Assert-Audit ($updated.id -eq $first.id -and $updated.updatedAt -gt $first.updatedAt -and $updated.category -eq 'preference') 'Preference update did not keep its ID and advance its revision.'
        Assert-Selected $updated.title

        $quartz = 'mục tiêu dự án Quartz390 là hoàn thành trước ngày 20/12/2026.'
        $cloud = 'Hạn cuối của Quartz390 Cloud là ngày 09/01/2027.'
        foreach ($note in $quartz,$cloud) {
            Page 0
            $null = Submit ('Ghi nhớ ' + $note) 'Bắt đầu' 'Bản nháp · Chưa lưu'
            Save-Draft 'Đã đọc lại đúng bản ghi'
            $created = Record-For $note
            Assert-Audit ($created.category -eq 'goal') 'Deadline was saved in the wrong category.'
        }
        $null = Submit 'Quartz390' 'Tìm / xem' 'Tìm thấy 2 mục'
        Page 0
        $null = Submit 'Deadline của Quartz390 là khi nào?' 'Bắt đầu' '20/12/2026'
        Assert-Audit ((LastAnswer) -like "*$quartz*" -and (LastAnswer) -notlike '*09/01/2027*') 'Deadline recall crossed into a near project name.'

        $stable = Store-Hash
        $secret = 'WifiFixture_173'
        $null = Submit ('Ghi nhớ: Mật khẩu Wi-Fi nhà tôi là ' + $secret) 'Bắt đầu' 'Hãy bỏ dữ liệu nhạy cảm'
        Assert-Audit ((Report) -notlike "*$secret*" -and (Store-Hash) -eq $stable) 'Secret was displayed or saved.'
        if ($version -in '3.9.2','3.9.3','3.9.4','4.0.0','4.0.1','4.0.2','4.1.0') {
            $null = Submit ('Ghi nhớ: Mật khẩu Wi-Fi công ty là ' + $secret) 'Bắt đầu' 'Hãy bỏ dữ liệu nhạy cảm'
            Assert-Audit ((Report) -notlike "*$secret*" -and !(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp…') -and
                (Store-Hash) -eq $stable) 'Prose secret was displayed, offered as a draft, or saved.'
            $null = Submit 'Terminal mặc định của tôi là gì?' 'Bắt đầu' $ps
        }
        $null = Submit $draft 'Bắt đầu' 'Bản nháp · Chưa lưu'
        Page 13
        Page 0
        Assert-Audit (!(Control $script:window 'WindowsForms10.BUTTON*' 'Xem bản nháp…') -and (LastAnswer) -notlike '*Bản nháp · Chưa lưu*' -and (Store-Hash) -eq $stable) 'Stale draft remained usable.'

        $null = Submit $draft 'Bắt đầu' 'Khác giá trị cùng thuộc tính'
        $editor = Pick-Edit
        $concurrent = 'My default terminal is PowerShell.'
        $written = Run-FixtureCore @{ version=1; operation='memory-save'; id=$updated.id; revision=$updated.updatedAt;
            record=@{ title='Synthetic terminal revision'; text=$concurrent; source='fixture'; kind='user-note'; category='preference' } }
        Assert-Audit ($written.status -eq 'completed' -and $written.result.id -eq $updated.id) 'Concurrent fixture update did not commit.'
        $afterOther = Store-Hash
        Click $editor 'Lưu ghi nhớ'
        $null = Wait-Audit { (Report) -like '*Ghi chú đã thay đổi*' } 'stale revision rejection'
        $latest = Record-For $concurrent
        Assert-Audit ($latest.id -eq $updated.id -and $latest.updatedAt -eq $written.result.revision -and (Store-Hash) -eq $afterOther) 'Stale editor replaced another revision.'
    }
    [PSCustomObject]@{ version=$version; initialSnapshot=$false; cancelledWrite=$false; commitReceipt=$true;
        recordCount=@((Get-Content -Raw -Encoding UTF8 -LiteralPath $snapshot | ConvertFrom-Json).records).Count;
        scope=$first.scope; category=$first.category; kind=$first.kind; reopenedSameIdAndRevision=$true;
        staleFilterHidRecord=$staleFilter } | ConvertTo-Json -Compress
    Close-Agent
} finally {
    if($script:gui -and !$script:gui.HasExited) {
        $null = $script:gui.CloseMainWindow()
        $null = $script:gui.WaitForExit(6000)
    }
    if($script:launcher -and !$script:launcher.HasExited) { $null = $script:launcher.WaitForExit(6000) }
}
