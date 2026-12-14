param(
    [string]$Source = (Get-Location).Path,
    [Parameter(Mandatory=$true)][string]$Evidence,
    [ValidateSet('Full','Baseline','Identity','Approval','EarlySuccess','NativeLayout')][string]$Mode = 'Full',
    [string]$RunDirectory,
    [string]$HarnessPath = $PSCommandPath
)
$ErrorActionPreference = 'Stop'
$here = Split-Path -Parent $HarnessPath
[IO.Directory]::CreateDirectory($Evidence) | Out-Null
if (!$RunDirectory) {
    $RunDirectory = Join-Path $Evidence ([Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($RunDirectory) | Out-Null
    $fixture = Join-Path $RunDirectory 'PAOptimizerFixture.exe'
    $csc = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'csc.exe'
    & $csc /nologo /target:winexe "/out:$fixture" /reference:System.Windows.Forms.dll /reference:System.Drawing.dll (Join-Path $here 'optimizer-app-fixture.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Fixture compilation failed' }
    $env:PA_V411_HARNESS = $HarnessPath
    $env:PA_V411_SOURCE = $Source
    $env:PA_V411_EVIDENCE = $Evidence
    $env:PA_V411_MODE = $Mode
    $env:PA_V411_RUN = $RunDirectory
    $stdout = Join-Path $Evidence ($Mode + '-winforms.log')
    $stderr = Join-Path $Evidence ($Mode + '-winforms-error.log')
    $command = '& ([scriptblock]::Create([IO.File]::ReadAllText($env:PA_V411_HARNESS))) -HarnessPath $env:PA_V411_HARNESS -Source $env:PA_V411_SOURCE -Evidence $env:PA_V411_EVIDENCE -Mode $env:PA_V411_MODE -RunDirectory $env:PA_V411_RUN'
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $probeProcess = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList '-NoProfile','-STA','-EncodedCommand',$encoded -WindowStyle Hidden -PassThru -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    $null = $probeProcess.Handle
    $started = @{}
    $deadline = [Diagnostics.Stopwatch]::StartNew()
    try {
        while (!$probeProcess.HasExited -and $deadline.Elapsed.TotalSeconds -lt 150) {
            foreach ($request in Get-ChildItem -LiteralPath $RunDirectory -Filter '*.start' -File) {
                if ($request.BaseName -notmatch '^[0-9a-f]{32}$' -or $started.ContainsKey($request.BaseName)) { continue }
                $fixtureMode = [IO.File]::ReadAllText($request.FullName)
                if ($fixtureMode -notin 'exit','ignore','modal','tray','restart') { continue }
                $marker = Join-Path $RunDirectory $request.BaseName
                $started[$request.BaseName] = Start-Process -FilePath $fixture -ArgumentList ('"' + $marker + '"'),$fixtureMode -WindowStyle Normal -PassThru
            }
            Start-Sleep -Milliseconds 30
        }
        Get-Content -Encoding UTF8 -LiteralPath $stdout
        if (!$probeProcess.HasExited) { throw 'Optimizer probe timed out.' }
        if (!(Select-String -LiteralPath $stdout -Pattern '^V411_PROBE_COMPLETED$' -Quiet)) {
            Get-Content -LiteralPath $stderr
            throw "Optimizer probe exited with $($probeProcess.ExitCode)."
        }
    } finally {
        foreach ($key in $started.Keys) {
            [IO.File]::WriteAllText((Join-Path $RunDirectory ($key + '.stop')), '')
            [IO.File]::WriteAllText((Join-Path $RunDirectory ($key + '-new.stop')), '')
        }
    }
    return
}
$fixture = Join-Path $RunDirectory 'PAOptimizerFixture.exe'
$files = @('AgentWindow.cs','SmartDiagnosticsPage.cs','OptimizerWindows.cs','OptimizerPage.cs','CleanerWindows.cs','CleanerPage.cs','StoragePolicy.cs','StorageScanContract.cs','StorageWorkerLoader.cs','StorageScanBridge.cs','StorageScratch.cs','StoragePage.cs' | ForEach-Object {
    $file = Join-Path $Source ('desktop\' + $_)
    if (Test-Path -LiteralPath $file) { [IO.File]::ReadAllText($file) }
})
$code = $files -join [Environment]::NewLine
$edits = @{
    Identity = @('if (!expected.Matches(target) || !expected.Main.Matches(target.Main)) return "changed";',
        'if (target.Main == null) return "changed";')
    Approval = @('answer == DialogResult.Yes && request.Age.ElapsedMilliseconds <= 45000',
        'request.Age.ElapsedMilliseconds <= 45000')
    EarlySuccess = @('if (outcome == "sent") outcome = OptimizerWindows.Observe(target, process, token);',
        'if (outcome == "sent") outcome = "closed";')
}
if ($edits.ContainsKey($Mode)) {
    $pair = $edits[$Mode]
    if (!$code.Contains($pair[0])) { throw 'Mutation anchor missing' }
    $code = $code.Replace($pair[0], $pair[1])
}
$probe = [IO.File]::ReadAllText((Join-Path $here 'optimizer-winforms-probe.cs'))
if ($Mode -eq 'Baseline') { $code = "#define BASELINE" + [Environment]::NewLine + $code + [Environment]::NewLine + $probe }
else { $code += [Environment]::NewLine + $probe }
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Windows.Forms,System.Drawing,System.Web.Extensions,System.Runtime.Serialization,System.Xml -WarningAction SilentlyContinue
[Windows.Forms.Application]::EnableVisualStyles()
$node = (Get-Command node.exe -CommandType Application).Source
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
[PersonalAgent.OptimizerProbe]::Run($Source,$node,$fixture,$RunDirectory,$Evidence,$Mode)
[Console]::WriteLine('V411_PROBE_COMPLETED')
