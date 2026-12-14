# Run from a trusted source tree in Windows PowerShell 5.1 STA.
param([string]$Source = (Get-Location).Path, [Parameter(Mandatory=$true)][string]$Evidence,
    [ValidateSet('Navigation','Launcher')][string]$Mode = 'Navigation', [string]$Baseline)
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path -LiteralPath $Source).Path
[IO.Directory]::CreateDirectory($Evidence) | Out-Null
if ($Mode -eq 'Navigation') {
    $sources = @('desktop/AgentWindow.cs','desktop/SmartDiagnosticsPage.cs','desktop/OptimizerWindows.cs','desktop/OptimizerPage.cs','desktop/CleanerWindows.cs',
        'desktop/CleanerPage.cs' | Where-Object { Test-Path -LiteralPath (Join-Path $Source $_) }) + 'benchmarks/desktop-v413-navigation.cs'
    $code = ($sources | ForEach-Object { [IO.File]::ReadAllText((Join-Path $Source $_)) }) -join [Environment]::NewLine
    Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions
    $node = (Get-Command node.exe -CommandType Application).Source
    [PersonalAgent.NavigationProbe]::Run($Source,$node,$Evidence)
    return
}

Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Text;

public static class CandidateWindow
{
    private delegate bool Walk(IntPtr hwnd, IntPtr data);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, Walk visit, IntPtr data);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr dc, uint options);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int limit);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")]
    private static extern IntPtr Read(IntPtr hwnd, uint message, IntPtr first, StringBuilder text, uint options, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, EntryPoint="SendMessageTimeoutW")]
    private static extern IntPtr Send(IntPtr hwnd, uint message, IntPtr first, IntPtr second, uint options, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr first, IntPtr second);
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }

    public static IntPtr Find(IntPtr window, string classMarker, string caption, bool prefix)
    {
        IntPtr found = IntPtr.Zero;
        EnumChildWindows(window, (hwnd, data) => {
            if (!IsWindowVisible(hwnd)) return true;
            var cls = new StringBuilder(200);
            GetClassName(hwnd, cls, cls.Capacity);
            if (!cls.ToString().StartsWith("WindowsForms10." + classMarker, StringComparison.OrdinalIgnoreCase)) return true;
            if (caption != null)
            {
                var text = new StringBuilder(200);
                IntPtr result;
                if (Read(hwnd, 13, (IntPtr)text.Capacity, text, 2, 500, out result) == IntPtr.Zero) return true;
                if (!(prefix ? text.ToString().StartsWith(caption, StringComparison.Ordinal) : text.ToString() == caption)) return true;
            }
            found = hwnd;
            return false;
        }, IntPtr.Zero);
        return found;
    }

    public static int Message(IntPtr hwnd, uint message, int first)
    {
        IntPtr result;
        if (Send(hwnd, message, (IntPtr)first, IntPtr.Zero, 2, 2000, out result) == IntPtr.Zero)
            throw new InvalidOperationException("Window message timed out.");
        return result.ToInt32();
    }

    public static void Select(IntPtr hwnd, int index)
    {
        Message(hwnd, 407, index);
        int top = Message(hwnd, 398, 0);
        int height = Message(hwnd, 417, index);
        IntPtr point = (IntPtr)(((index - top) * height + height / 2) * 65536 + 18);
        IntPtr result;
        if (Send(hwnd, 513, (IntPtr)1, point, 2, 2000, out result) == IntPtr.Zero
            || Send(hwnd, 514, IntPtr.Zero, point, 2, 2000, out result) == IntPtr.Zero)
            throw new InvalidOperationException("Sidebar click timed out.");
    }

    public static void Capture(IntPtr hwnd, string path)
    {
        Rect rect;
        if (!GetWindowRect(hwnd, out rect)) throw new InvalidOperationException("Window bounds unavailable.");
        using (var bitmap = new Bitmap(rect.Right - rect.Left, rect.Bottom - rect.Top))
        using (var graphics = Graphics.FromImage(bitmap))
        {
            IntPtr dc = graphics.GetHdc();
            try { if (!PrintWindow(hwnd, dc, 2)) throw new InvalidOperationException("Window capture failed."); }
            finally { graphics.ReleaseHdc(dc); }
            bitmap.Save(path, System.Drawing.Imaging.ImageFormat.Png);
        }
    }
}
'@

function Wait-Window([scriptblock]$Check, [string]$Name, [int]$Limit=20000) {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $value = & $Check
        if ($value -and $value -ne [IntPtr]::Zero) { return $value }
        Start-Sleep -Milliseconds 15
    } while ($clock.ElapsedMilliseconds -lt $Limit)
    throw "Timed out waiting for $Name"
}

function Measure-Launcher([string]$Root, [bool]$IsCandidate) {
    $version = (Get-Content -Raw -LiteralPath (Join-Path $Root 'package.json') | ConvertFrom-Json).version
    $title = 'Personal Agent ' + $version
    $launcherPath = Join-Path $Root 'Open-Personal-Agent.cmd'
    $heading = if ($IsCandidate) { 'Tổng quan' } else { 'Trang chính' }
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $launcher = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c call "' + $launcherPath + '"') `
        -WorkingDirectory $Evidence -WindowStyle Hidden -PassThru
    $gui = $null
    $hwnd = [IntPtr]::Zero
    try {
        $gui = Wait-Window {
            $runner = Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $launcher.Id) | Where-Object Name -eq 'powershell.exe'
            if ($runner) { Get-Process -Id $runner.ProcessId -ErrorAction SilentlyContinue | Where-Object MainWindowTitle -eq $title }
        } $title
        $hwnd = $gui.MainWindowHandle
        $null = Wait-Window { [CandidateWindow]::Find($hwnd,'STATIC',$heading,$false) } $heading
        $openMs = $watch.Elapsed.TotalMilliseconds
        $nav = [CandidateWindow]::Find($hwnd,'LISTBOX',$null,$false)
        $items = [CandidateWindow]::Message($nav,395,0)
        if ($items -ne $(if ($IsCandidate) { 6 } else { 19 })) { throw 'Unexpected sidebar item count.' }
        $gui.Refresh()
        $initialRss = $gui.WorkingSet64
        $initialPrivate = $gui.PrivateMemorySize64
        $fontDpi = [CandidateWindow]::GetDpiForWindow($hwnd)
        if ($IsCandidate) {
            if ($version -ne '4.1.3' -or [CandidateWindow]::Message($nav,392,0) -ne 0) { throw 'Unexpected candidate startup page.' }
        }
        $ask = if ($IsCandidate) { 'Trợ lý AI' } else { 'Trang chính' }
        $moves = foreach ($repeat in 1..5) {
            $null = [CandidateWindow]::Message($nav,256,36)
            if ($IsCandidate) { $null = [CandidateWindow]::Message($nav,256,40) }
            $null = Wait-Window { [CandidateWindow]::Find($hwnd,'STATIC',$ask,$false) } $ask
            $timer = [Diagnostics.Stopwatch]::StartNew()
            [CandidateWindow]::Select($nav,$(if ($IsCandidate) { 2 } else { 17 }))
            $null = Wait-Window { [CandidateWindow]::Find($hwnd,'STATIC','Tối ưu máy tính',$false) } 'Optimizer'
            [math]::Round($timer.Elapsed.TotalMilliseconds,2)
        }
        $gui.Refresh()
        $result = [PSCustomObject]@{ version=$version; realWindowDpi=$fontDpi; startupMs=[math]::Round($openMs,2); sidebarItems=$items;
            openingWorkingSetBytes=$initialRss; openingPrivateBytes=$initialPrivate; transitionsMs=$moves;
            laterWorkingSetBytes=$gui.WorkingSet64; laterPrivateBytes=$gui.PrivateMemorySize64 }
        if ($IsCandidate) {
            $null = [CandidateWindow]::Message($nav,256,36)
            $refresh = [CandidateWindow]::Find($hwnd,'BUTTON','Cập nhật số liệu',$false)
            if ($refresh -eq [IntPtr]::Zero) { throw 'Dashboard refresh missing.' }
            $null = [CandidateWindow]::Message($refresh,245,0)
            $null = Wait-Window { [CandidateWindow]::Find($hwnd,'STATIC','Đã đo lúc ',$true) } 'measured CPU and RAM'
            [CandidateWindow]::Capture($hwnd,(Join-Path $Evidence 'dashboard-launcher.png'))
        }
        $result
    } finally {
        if ($hwnd -ne [IntPtr]::Zero) { $null = [CandidateWindow]::PostMessage($hwnd,16,[IntPtr]::Zero,[IntPtr]::Zero) }
        if ($gui -and !$gui.WaitForExit(8000)) { Stop-Process -Id $gui.Id }
        if (!$launcher.WaitForExit(8000)) { Stop-Process -Id $launcher.Id }
    }
}

$results = @()
if ($Baseline) { $results += Measure-Launcher ((Resolve-Path -LiteralPath $Baseline).Path) $false }
$results += Measure-Launcher $Source $true
$json = ConvertTo-Json -InputObject $results -Depth 5
[IO.File]::WriteAllText((Join-Path $Evidence 'launcher-performance.json'),$json,[Text.UTF8Encoding]::new($false))
$json
