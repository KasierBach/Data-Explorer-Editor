[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$RunDirectory
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
. (Join-Path $PSScriptRoot 'local-docker-fixtures.ps1')

$path = (Resolve-Path -LiteralPath $RunDirectory).ProviderPath
$receipt = Get-Content -LiteralPath (Join-Path $path 'fixture-run.json') -Raw | ConvertFrom-Json
$null = Get-LocalFixtureProjects $receipt
try {
    $lease = [IO.File]::Open((Join-Path $path 'fixture-run.lock'), [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch [IO.IOException] {
    throw 'Cannot acquire the fixture lease. Stop the gate or wait for the current cleanup to finish.'
}

try {
    $result = Invoke-LocalFixtureCleanup $receipt $path
    $result | ConvertTo-Json | Tee-Object -FilePath (Join-Path $path 'cleanup-result.json')
    exit $result.CleanupExit
} finally {
    $lease.Dispose()
}
