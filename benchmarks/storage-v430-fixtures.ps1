param(
    [ValidateSet('edge','full')]
    [string]$Profile = 'edge'
)
$ErrorActionPreference = 'Stop'
& python (Join-Path $PSScriptRoot 'storage-v430-fixtures.py') --profile $Profile
exit $LASTEXITCODE
