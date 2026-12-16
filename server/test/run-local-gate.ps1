[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('api', 'full-stack')]
    [string]$Gate,

    [Parameter(Mandatory)]
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
. (Join-Path $PSScriptRoot 'local-docker-fixtures.ps1')
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).Path
$client = Join-Path (Split-Path -LiteralPath $server) 'client'
$output = [IO.Path]::GetFullPath($OutputDirectory, (Get-Location).ProviderPath)
if (Test-Path -LiteralPath $output) { throw "Choose a new evidence directory: $output" }
if (Test-Path -LiteralPath (Join-Path $server '.env')) {
    throw 'Run from a clean test checkout without server/.env.'
}
if ($Gate -eq 'full-stack') {
    foreach ($file in @('.env', '.env.local', '.env.development', '.env.development.local')) {
        if (Test-Path -LiteralPath (Join-Path $client $file)) {
            throw "Run the browser gate from a clean test checkout without client/$file."
        }
    }
    if (!(Test-Path -LiteralPath (Join-Path $server 'dist/src/main.js') -PathType Leaf)) {
        throw 'Build the server in the test checkout before running the full-stack gate.'
    }
}

$context = docker context show
if ($LASTEXITCODE -ne 0 -or !$context) { throw 'Could not identify the Docker context.' }
$endpoint = docker context inspect $context --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -notmatch '^(npipe|unix)://') {
    throw 'The local fixture requires a local Docker socket.'
}

$null = [IO.Directory]::CreateDirectory($output)
$log = Join-Path $output 'gate.log'
$cleanupLog = Join-Path $output 'docker-cleanup.log'
$receipt = [pscustomobject]@{
    Version = 1
    RunId = [guid]::NewGuid().ToString('N')
    Gate = $Gate.ToLowerInvariant()
    Context = $context
    Endpoint = $endpoint
}
$suffix = $receipt.RunId
$project = "data-explorer-local-$suffix"
$evalProject = "ai-eval-local-$suffix"
$projects = Get-LocalFixtureProjects $receipt
$compose = @('--context', $context, 'compose', '--project-name', $project) + $projects[$project]
$dockerEnv = @{
    DOCKER_CONTEXT = $context
    E2E_DATABASE_URL = 'postgresql://e2e:e2e-local-only@127.0.0.1:15432/data_explorer_e2e'
    E2E_REDIS_URL = 'redis://127.0.0.1:16379/15'
    AI_EVAL_RUNNER_CONTAINER = $null
    PIPELINE_POSTGRES_BROWSER = '1'
    PLAYWRIGHT_JSON_OUTPUT_NAME = (Join-Path $output 'browser-results.json')
}
$dockerEnv.DATABASE_URL = $dockerEnv.E2E_DATABASE_URL
if ($Gate -eq 'api') { $dockerEnv.AI_EVAL_RUNNER_CONTAINER = "$evalProject-eval-runner-1" }
$previousEnv = @{}
foreach ($name in $dockerEnv.Keys) {
    $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name)
}

function Invoke-GateStep {
    param([string]$Program, [string[]]$Arguments)
    & $Program @Arguments 2>&1 | Tee-Object -FilePath $log -Append | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "$Program exited $LASTEXITCODE during $Gate." }
}

$testExit = 0
$cleanupExit = 0
$remaining = @()
$lease = [IO.File]::Open((Join-Path $output 'fixture-run.lock'), [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
Push-Location -LiteralPath $server
try {
    $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $output 'fixture-run.json')
    foreach ($name in $dockerEnv.Keys) {
        Set-Item -LiteralPath "Env:$name" -Value $dockerEnv[$name]
    }
    Invoke-GateStep docker ($compose + @('up', '-d', '--wait'))
    if ($Gate -eq 'api') {
        $evalCompose = @('--context', $context, 'compose', '--project-name', $evalProject) + $projects[$evalProject]
        Invoke-GateStep docker ($evalCompose + @('up', '-d', '--wait'))
    }
    Invoke-GateStep node @('node_modules/prisma/build/index.js', 'migrate', 'deploy')
    $npm = if ($IsWindows) { 'npm.cmd' } else { 'npm' }
    Invoke-GateStep $npm @('ci', '--prefix', 'workers/pipelines')
    if ($Gate -eq 'api') {
        Invoke-GateStep $npm @('run', 'build')
        Invoke-GateStep $npm @('run', 'test:e2e', '--', '--json', "--outputFile=$output/api-results.json")
        Invoke-GateStep $npm @('run', 'test:pipelines:postgres', '--', '--json', "--outputFile=$output/pipelines-postgres-results.json")
    } else {
        Push-Location -LiteralPath $client
        try {
            Invoke-GateStep $npm @('run', 'test:full-stack', '--', '--reporter=list,json', "--output=$output/browser-artifacts")
        } finally {
            Pop-Location
        }
    }
} catch {
    $testExit = 1
    $_ | Out-String | Tee-Object -FilePath $log -Append | Out-Host
} finally {
    try {
        if ($Gate -eq 'api') {
            $temp = node -p "require('node:os').tmpdir()"
            $nativeReport = Join-Path $temp "$evalProject-native-results.json"
            if (Test-Path -LiteralPath $nativeReport) {
                Move-Item -LiteralPath $nativeReport -Destination (Join-Path $output 'api-native-results.json')
            }
        }
    } catch {
        $cleanupExit = 1
        $_ | Out-String | Tee-Object -FilePath $cleanupLog -Append | Out-Host
    }
    try {
        $cleanup = Invoke-LocalFixtureCleanup $receipt $output
        $cleanupExit = [math]::Max($cleanupExit, $cleanup.CleanupExit)
        $remaining = $cleanup.RemainingResources
    } catch {
        $cleanupExit = 1
        $_ | Out-String | Tee-Object -FilePath $cleanupLog -Append | Out-Host
    }
    try {
        foreach ($name in $previousEnv.Keys) {
            Set-Item -LiteralPath "Env:$name" -Value $previousEnv[$name]
        }
    } finally {
        Pop-Location
        $lease.Dispose()
    }
}

if ($remaining.Count) { $cleanupExit = 1 }
[pscustomobject]@{
    Gate = $Gate
    GateExit = $testExit
    CleanupExit = $cleanupExit
    Projects = @($projects.Keys)
    RemainingResources = $remaining
} | ConvertTo-Json | Tee-Object -FilePath (Join-Path $output 'result.json')
exit [int](($testExit -ne 0) -or ($cleanupExit -ne 0))
