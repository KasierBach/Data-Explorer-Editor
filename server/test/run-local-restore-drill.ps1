#Requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$OutputDirectory)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$server = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$out = [IO.Path]::GetFullPath($OutputDirectory, (Get-Location).ProviderPath)
$prisma = Join-Path $server 'node_modules/prisma/build/index.js'
if (Test-Path -LiteralPath $out) { throw 'Choose a fresh evidence directory.' }
if (Test-Path -LiteralPath (Join-Path $server '.env')) { throw 'Use a clean server checkout without .env.' }
if (-not (Test-Path -LiteralPath $prisma -PathType Leaf)) { throw 'Install server dependencies first.' }

$context = docker context show
if ($LASTEXITCODE -ne 0 -or -not $context) { throw 'Cannot determine the Docker context.' }
$endpoint = docker context inspect $context --format '{{.Endpoints.docker.Host}}'
if ($LASTEXITCODE -ne 0 -or $endpoint -notmatch '^(npipe|unix)://') { throw 'This drill requires a local Docker socket.' }

function Invoke-DrillDocker([string[]]$Arguments) {
    $result = & docker --context $context @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Docker $($Arguments[0]) failed with exit $LASTEXITCODE." }
    $result
}

function Invoke-FixtureSql([string]$Database, [string]$Sql) {
    Invoke-DrillDocker @('exec', $container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', $owner, '-d', $Database, '-c', $Sql)
}

if ((Invoke-DrillDocker @('info', '--format', '{{.OSType}}')) -ne 'linux') { throw 'This drill requires Linux containers.' }
New-Item -ItemType Directory -Path $out | Out-Null
$name = "data-explorer-de13-$([guid]::NewGuid().ToString('N'))"
$label = "com.data-explorer.restore-drill=$name"
$owner = 'de13_fixture'
$password = 'de13-local-only'
$source = 'de13_source'
$candidate = 'de13_candidate'
$rejected = 'de13_rejected'
$dump = '/tmp/de13-fixture.dump'
$previousUrl = $env:DATABASE_URL
$container = $null
$receipt = [ordered]@{ status = 'failed'; fixture = $name; dockerContext = $context }

$snapshotSql = @'
SELECT jsonb_build_object(
  'migrations', (SELECT jsonb_agg(jsonb_build_array(migration_name, checksum) ORDER BY migration_name)
                 FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL),
  'tables', (SELECT count(*) FROM pg_tables WHERE schemaname = 'public'),
  'foreignKeys', (SELECT count(*) FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace),
  'users', (SELECT jsonb_agg(jsonb_build_array(id, email, "aiEnabled") ORDER BY id) FROM "User"),
  'organizations', (SELECT jsonb_agg(jsonb_build_array(id, name, slug) ORDER BY id) FROM "Organization"),
  'members', (SELECT jsonb_agg(jsonb_build_array("organizationId", "userId", role) ORDER BY id) FROM "OrganizationMember"),
  'queries', (SELECT jsonb_agg(jsonb_build_array(id, name, sql, "userId", "organizationId") ORDER BY id) FROM "SavedQuery"),
  'payments', (SELECT jsonb_agg(jsonb_build_array(id, "userId", status, "amountVnd") ORDER BY id) FROM "Payment")
)::text;
'@

try {
    $container = Invoke-DrillDocker @('create', '--name', $name, '--label', $label,
        '--publish', '127.0.0.1::5432', '--tmpfs', '/var/lib/postgresql/data',
        '--env', "POSTGRES_USER=$owner", '--env', "POSTGRES_PASSWORD=$password", '--env', "POSTGRES_DB=$source", 'postgres:16-alpine')
    if ($container -notmatch '^[a-f0-9]{64}$') { throw 'Unexpected fixture container ID.' }
    Invoke-DrillDocker @('start', $container) | Out-Null
    $ready = $false
    foreach ($attempt in 1..30) {
        docker --context $context exec $container pg_isready -q -h 127.0.0.1 -U $owner -d $source
        if ($LASTEXITCODE -eq 0) { $ready = $true; break }
        Start-Sleep -Seconds 1
    }
    if (-not $ready) { throw 'Fixture PostgreSQL did not become ready.' }
    $binding = Invoke-DrillDocker @('port', $container, '5432/tcp')
    if ($binding -notmatch '^127\.0\.0\.1:(\d+)$') { throw 'Unexpected fixture TCP binding.' }
    $receipt.hostPort = [int]$Matches[1]
    $env:DATABASE_URL = "postgresql://${owner}:${password}@${binding}/${source}"
    if ((Invoke-FixtureSql $source 'SELECT current_database();') -ne $source) { throw 'Unexpected source database.' }
    Push-Location -LiteralPath $server
    try {
        node $prisma migrate deploy 2>&1 | Set-Content -LiteralPath (Join-Path $out 'prisma.log')
        if ($LASTEXITCODE -ne 0) { throw 'Failed to apply migrations to the fixture.' }
    } finally { Pop-Location }

    Invoke-FixtureSql $source @'
INSERT INTO "User" (id, email, "updatedAt") VALUES ('owner', 'owner@example.test', now());
INSERT INTO "Organization" (id, name, slug, "updatedAt") VALUES ('org', 'DE-13 synthetic', 'de13-fixture', now());
INSERT INTO "OrganizationMember" (id, "organizationId", "userId", role) VALUES ('member', 'org', 'owner', 'OWNER');
INSERT INTO "SavedQuery" (id, name, sql, "userId", "organizationId", "updatedAt")
VALUES ('sample', 'Synthetic query', 'SELECT 42', 'owner', 'org', now());
INSERT INTO "Payment" (id, "userId", provider, "planCode", "amountVnd", "displayAmountUsd", "providerOrderId", "updatedAt")
VALUES ('payment', 'owner', 'fixture', 'fixture', 10000, '0.40', 'de13-order', now());
'@ | Out-Null
    $expected = Invoke-FixtureSql $source $snapshotSql
    $snapshot = $expected | ConvertFrom-Json
    $receipt.migrations = @($snapshot.migrations).Count
    $receipt.tables = $snapshot.tables
    $receipt.foreignKeys = $snapshot.foreignKeys
    if (-not $receipt.migrations -or -not $receipt.foreignKeys -or -not $snapshot.payments) { throw 'Source fixture is incomplete.' }
    $receipt.postgres = Invoke-DrillDocker @('exec', $container, 'pg_restore', '--version')

    $clock = [Diagnostics.Stopwatch]::StartNew()
    $receipt.backupStartedAt = [DateTimeOffset]::UtcNow.ToString('o')
    Invoke-DrillDocker @('exec', $container, 'pg_dump', '--format=custom', '-U', $owner, '-d', $source, '-f', $dump)
    $receipt.backupMs = $clock.ElapsedMilliseconds
    $receipt.archiveSha256 = (Invoke-DrillDocker @('exec', $container, 'sha256sum', $dump)).Split(' ')[0]
    $receipt.archiveBytes = [long]((Invoke-DrillDocker @('exec', $container, 'wc', '-c', $dump)).Trim().Split(' ')[0])
    if ($receipt.archiveSha256 -notmatch '^[a-f0-9]{64}$' -or $receipt.archiveBytes -le 0) { throw 'Invalid archive evidence.' }
    Invoke-DrillDocker @('exec', $container, 'pg_restore', '--list', $dump) | Set-Content -LiteralPath (Join-Path $out 'archive-toc.log')
    Invoke-FixtureSql $source 'UPDATE "SavedQuery" SET name = ''After backup'' WHERE id = ''sample'';' | Out-Null
    $receipt.postBackupWriteAt = [DateTimeOffset]::UtcNow.ToString('o')

    $clock.Restart()
    Invoke-DrillDocker @('exec', $container, 'createdb', '-U', $owner, '-T', 'template0', $candidate)
    if ((Invoke-FixtureSql $candidate 'SELECT count(*) FROM pg_tables WHERE schemaname = ''public'';') -ne '0') { throw 'Restore target is not empty.' }
    $restore = @('pg_restore', '--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', '-U', $owner)
    $restoreClock = [Diagnostics.Stopwatch]::StartNew()
    Invoke-DrillDocker (@('exec', $container) + $restore + @('-d', $candidate, $dump))
    $receipt.restoreMs = $restoreClock.ElapsedMilliseconds
    if ((Invoke-FixtureSql $candidate 'SELECT current_database();') -ne $candidate -or (Invoke-FixtureSql $candidate $snapshotSql) -ne $expected) {
        throw 'Restored schema or checked fixture rows differ from the backup point.'
    }
    $receipt.restoreToValidatedMs = $clock.ElapsedMilliseconds

    Invoke-DrillDocker @('exec', $container, 'createdb', '-U', $owner, '-T', 'template0', $rejected)
    Invoke-FixtureSql $rejected 'CREATE TABLE "_prisma_migrations" (marker text); INSERT INTO "_prisma_migrations" VALUES (''retained'');' | Out-Null
    $negativeArgs = @('exec', $container) + $restore + @('--verbose', '-d', $rejected, $dump)
    $failure = & docker --context $context @negativeArgs 2>&1
    $negativeExit = $LASTEXITCODE
    $failure | Set-Content -LiteralPath (Join-Path $out 'rejected-restore.log')
    $failureText = $failure -join "`n"
    if ($negativeExit -eq 0 -or $failureText -notmatch 'creating TABLE "public\.SavedQuery"(?s:.*)relation "_prisma_migrations" already exists' -or
        (Invoke-FixtureSql $rejected 'SELECT (SELECT count(*) FROM pg_tables WHERE schemaname = ''public'')::text || '':'' || marker FROM "_prisma_migrations";') -ne '1:retained') {
        throw 'Restore failure did not preserve the collision target atomically.'
    }
    $receipt.rejectedRestoreExit = $negativeExit

    $readQueryName = 'SELECT name FROM "SavedQuery" WHERE id = ''sample'';'
    $activeDatabase = $candidate
    $receipt.candidateRead = Invoke-FixtureSql $activeDatabase $readQueryName
    $clock.Restart()
    $activeDatabase = $source
    $receipt.rollbackRead = Invoke-FixtureSql $activeDatabase $readQueryName
    $receipt.rollbackReadMs = $clock.ElapsedMilliseconds
    if ($receipt.candidateRead -ne 'Synthetic query' -or $receipt.rollbackRead -ne 'After backup') { throw 'Read-target rollback verification failed.' }
    $receipt.status = 'passed'
} finally {
    $env:DATABASE_URL = $previousUrl
    if ($container -match '^[a-f0-9]{64}$') {
        try {
            & docker --context $context logs $container 2>&1 | Set-Content -LiteralPath (Join-Path $out 'postgres.log')
        } finally {
            Invoke-DrillDocker @('rm', '-f', '-v', $container) | Out-Null
        }
    }
    $receipt.remainingContainers = @(Invoke-DrillDocker @('ps', '-aq', '--filter', "label=$label")).Count
    $receipt | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $out 'drill.json') -Encoding utf8
    if ($receipt.remainingContainers) { throw 'Restore fixture container remains.' }
}

$receipt | ConvertTo-Json
