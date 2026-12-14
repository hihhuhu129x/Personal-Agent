$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$fixture = Join-Path $root ('dist/storage-v430-cleanup-' + [Guid]::NewGuid().ToString('N'))
[IO.Directory]::CreateDirectory($fixture) | Out-Null
$files = @('desktop/StoragePolicy.cs','desktop/StorageScanContract.cs','desktop/StorageWorkerLoader.cs',
    'desktop/StorageScratch.cs','benchmarks/storage-v430-cleanup-probe.cs')
$code = ($files | ForEach-Object { [IO.File]::ReadAllText((Join-Path $root $_)) }) -join [Environment]::NewLine
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Web.Extensions,System.Runtime.Serialization,System.Xml
[PersonalAgent.StorageCleanupProbe]::Run($fixture)
