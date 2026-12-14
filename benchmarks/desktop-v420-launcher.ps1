param([string]$Source = (Get-Location).Path, [Parameter(Mandatory=$true)][string]$Evidence,
    [switch]$InheritConsole, [string]$Baseline, [ValidateRange(1,5)][int]$Runs = 1, [ValidateSet(0,96,120,144)][int]$ExpectedDpi = 0)
$ErrorActionPreference = 'Stop'
$Source = (Resolve-Path -LiteralPath $Source).Path
[IO.Directory]::CreateDirectory($Evidence) | Out-Null
$Evidence = (Resolve-Path -LiteralPath $Evidence).Path
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class LauncherDpi {
    private delegate bool ChildVisitor(IntPtr child, IntPtr state);
    [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr window);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr parent, ChildVisitor visit, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern bool IsWindowEnabled(IntPtr window);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr window, StringBuilder value, int capacity);
    public static bool HasInput(IntPtr window) {
        bool found = false;
        EnumChildWindows(window, delegate(IntPtr child, IntPtr state) {
            if (!IsWindowVisible(child) || !IsWindowEnabled(child)) return true;
            var name = new StringBuilder(128);
            GetClassName(child, name, name.Capacity);
            string type = name.ToString();
            found = type.IndexOf(".BUTTON.", StringComparison.OrdinalIgnoreCase) >= 0
                || type.IndexOf(".LISTBOX.", StringComparison.OrdinalIgnoreCase) >= 0;
            return !found;
        }, IntPtr.Zero);
        return found;
    }
}
'@
function Measure-Launcher([string]$Root, [bool]$CheckDpi = $true) {
$version = (Get-Content -Raw -LiteralPath (Join-Path $Root 'package.json') | ConvertFrom-Json).version
$title = 'Personal Agent ' + $version
$watch = [Diagnostics.Stopwatch]::StartNew()
$windowOptions = if ($InheritConsole) { @{ NoNewWindow=$true } } else { @{ WindowStyle='Hidden' } }
$launcher = Start-Process -FilePath $env:ComSpec -ArgumentList ('/d /c call "' + (Join-Path $Root 'Open-Personal-Agent.cmd') + '"') `
    -WorkingDirectory $Evidence @windowOptions -PassThru
$gui = $null
try {
    do {
        Start-Sleep -Milliseconds 40
        $children = @(Get-CimInstance Win32_Process -Filter ('ParentProcessId = ' + $launcher.Id) |
            Where-Object Name -eq 'powershell.exe')
        foreach ($child in $children) {
            $candidate = Get-Process -Id $child.ProcessId -ErrorAction SilentlyContinue
            if ($candidate -and $candidate.MainWindowTitle -eq $title -and $candidate.MainWindowHandle -ne [IntPtr]::Zero -and
                [LauncherDpi]::HasInput($candidate.MainWindowHandle)) {
                $gui = $candidate; break
            }
        }
    } while (!$gui -and $watch.ElapsedMilliseconds -lt 20000)
    if (!$gui) { throw 'Launcher did not create the expected WinForms window' }
    $watch.Stop()
    $dpi = [LauncherDpi]::GetDpiForWindow($gui.MainWindowHandle)
    if ($CheckDpi -and $ExpectedDpi -and $dpi -ne $ExpectedDpi) { throw "Window DPI was $dpi; expected $ExpectedDpi" }
    [pscustomobject]@{Version=$version;StartupMs=[math]::Round($watch.Elapsed.TotalMilliseconds,1); Dpi=$dpi;
        WindowTitle=$gui.MainWindowTitle;WorkingDirectory=$Evidence} | ConvertTo-Json
} finally {
    if ($gui) {
        $gui.CloseMainWindow() | Out-Null
        if (!$gui.WaitForExit(8000)) { Stop-Process -Id $gui.Id }
    }
    if (!$launcher.WaitForExit(8000)) { Stop-Process -Id $launcher.Id }
}
}
if (!$Baseline) {
    for ($trial=1; $trial -le $Runs; $trial++) { Measure-Launcher $Source }
    return
}
$Baseline = (Resolve-Path -LiteralPath $Baseline).Path
if ($Runs -ne 5) { throw 'Baseline comparison requires five interleaved runs' }
$baselineTimes = @()
$candidateTimes = @()
for ($trial=1; $trial -le $Runs; $trial++) {
    $baselineTimes += (Measure-Launcher $Baseline $false | ConvertFrom-Json)
    $candidateTimes += (Measure-Launcher $Source | ConvertFrom-Json)
}
$baseMedian = @($baselineTimes.StartupMs | Sort-Object)[2]
$candidateMedian = @($candidateTimes.StartupMs | Sort-Object)[2]
$ratio = $candidateMedian / $baseMedian
$result = [pscustomobject]@{ Baseline=$baselineTimes; Candidate=$candidateTimes; BaselineMedianMs=$baseMedian;
    CandidateMedianMs=$candidateMedian; Ratio=[math]::Round($ratio,4); Passed=($ratio -le 1.2) } | ConvertTo-Json -Depth 4
[IO.File]::WriteAllText((Join-Path $Evidence "launcher-dpi-$ExpectedDpi.json"),$result)
$result
if ($ratio -gt 1.2) { throw 'Candidate startup median exceeded 120% of baseline' }
