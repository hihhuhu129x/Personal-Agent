# Session preparation only. Runs under a Job and requires a controller handshake.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$wireIn = [Console]::OpenStandardInput()
$wireOut = [Console]::OpenStandardOutput()
function Expect-Line([string]$value) {
    foreach ($byte in [Text.Encoding]::ASCII.GetBytes($value + [char]10)) {
        if ($wireIn.ReadByte() -ne $byte) { exit 40 }
    }
}
function Send-Line([string]$value) {
    $frame = [Text.Encoding]::ASCII.GetBytes($value + [char]10)
    $wireOut.Write($frame,0,$frame.Length)
    $wireOut.Flush()
}
try {
    Expect-Line 'prepare-v430'
    $runtime = [Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()
    $compiler = Join-Path $runtime 'csc.exe'
    $compilerPin = [IO.File]::Open($compiler,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $compiler
        if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'O=Microsoft Corporation') { Send-Line 'prepare-signature'; exit 40 }
        $root = [IO.Directory]::GetCurrentDirectory()
        $standard = (' /reference:"{0}" /reference:"{1}" /reference:"{2}" /reference:"{3}" /reference:"{4}"' -f
            (Join-Path $runtime 'System.dll'),(Join-Path $runtime 'System.Xml.dll'),
            (Join-Path $runtime 'System.Runtime.Serialization.dll'),(Join-Path $runtime 'System.Web.Extensions.dll'),(Join-Path $runtime 'System.Core.dll'))
        foreach ($kind in 'scanner','loader') {
            $target = 'library'
            $out = 'scanner.dll'
            $src = 'StorageWindows.cs'
            if ($kind -eq 'loader') { $target = 'exe'; $out = 'loader.exe'; $src = 'StorageWorkerLoader.cs' }
            $info = [Diagnostics.ProcessStartInfo]::new()
            $info.FileName = $compiler
            $info.WorkingDirectory = $root
            $info.Arguments = ('/nologo /noconfig /codepage:65001 /target:{0} /out:{1} {2} StoragePolicy.cs StorageScanContract.cs' -f $target,$out,$src) + $standard
            $info.UseShellExecute = $false
            $info.CreateNoWindow = $true
            $info.RedirectStandardOutput = $true
            $info.RedirectStandardError = $true
            $child = [Diagnostics.Process]::Start($info)
            try {
                $stdout = $child.StandardOutput.ReadToEndAsync()
                $stderr = $child.StandardError.ReadToEndAsync()
                if (-not $child.WaitForExit(5000)) { exit 40 }
                if ($child.ExitCode -ne 0 -or $stderr.Result.Length) {
                    $code = [regex]::Match($stdout.Result + $stderr.Result,'CS[0-9]{4}').Value
                    $message = 'prepare-compile'
                    if ($code) { $message += ':' + $code }
                    Send-Line $message
                    exit 40
                }
                if ($stdout.Result.Length -gt 4096) { exit 40 }
            } finally { $child.Dispose() }
        }
        $scan = [IO.File]::Open((Join-Path $root 'scanner.dll'),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $loader = [IO.File]::Open((Join-Path $root 'loader.exe'),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            if ($scan.Length -gt 1048576 -or $loader.Length -gt 1048576) { exit 40 }
            $scanHash = [BitConverter]::ToString($sha.ComputeHash($scan)).Replace('-','').ToLowerInvariant()
            $loaderHash = [BitConverter]::ToString($sha.ComputeHash($loader)).Replace('-','').ToLowerInvariant()
            Send-Line ($scanHash + '|' + $loaderHash)
            Expect-Line 'captured'
        } finally { $scan.Dispose(); $loader.Dispose(); $sha.Dispose() }
    } finally { $compilerPin.Dispose() }
} catch { exit 40 }
