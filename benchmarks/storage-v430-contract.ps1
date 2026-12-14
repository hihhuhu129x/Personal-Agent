$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$files = @('desktop/StoragePolicy.cs', 'desktop/StorageScanContract.cs', 'benchmarks/storage-v430-contract.cs')
$code = ($files | ForEach-Object { [IO.File]::ReadAllText([IO.Path]::Combine($root, $_)) }) -join [Environment]::NewLine
Add-Type -TypeDefinition $code -ReferencedAssemblies System.Web.Extensions,System.Runtime.Serialization,System.Xml
[PersonalAgent.StorageContractProbe]::Run()
