function Get-LocalFixtureProjects {
    param($Receipt)

    if ($Receipt.Version -ne 1 -or $Receipt.Gate -cnotin @('api', 'full-stack') -or
        $Receipt.RunId -cnotmatch '^[a-f0-9]{32}$' -or
        $Receipt.Context -notmatch '^[a-z0-9][a-z0-9_.-]{0,63}$' -or
        $Receipt.Endpoint -notmatch '^(npipe|unix)://') {
        throw 'Invalid local Docker fixture receipt.'
    }
    $primary = "data-explorer-local-$($Receipt.RunId)"
    $projects = [ordered]@{}
    if ($Receipt.Gate -eq 'api') {
        $projects["ai-eval-local-$($Receipt.RunId)"] = @('-f', (Join-Path $PSScriptRoot 'compose.ai-eval.yml'))
    }
    $projects[$primary] = @('-f', (Join-Path $PSScriptRoot 'compose.e2e.yml'))
    if ($Receipt.Gate -eq 'api') {
        $projects[$primary] += '-f', (Join-Path $PSScriptRoot 'compose.r03.yml')
    }
    $projects[$primary] += '-f', (Join-Path $PSScriptRoot 'compose.pipelines-postgres.e2e.yml')
    return $projects
}

function Invoke-LocalFixtureCleanup {
    param($Receipt, [string]$RunDirectory)

    $projects = Get-LocalFixtureProjects $Receipt
    $context = $Receipt.Context
    $endpoint = docker context inspect $context --format '{{.Endpoints.docker.Host}}'
    if ($LASTEXITCODE -ne 0 -or $endpoint -cne $Receipt.Endpoint) {
        throw 'The original local Docker context has changed.'
    }
    $log = Join-Path $RunDirectory 'docker-cleanup.log'
    $exitCode = 0
    $remaining = @()
    foreach ($name in $projects.Keys) {
        $compose = @('--context', $context, 'compose', '--project-name', $name) + $projects[$name]
        try {
            docker @compose logs --no-color *>> (Join-Path $RunDirectory "$name.log")
            docker @compose down --volumes --remove-orphans 2>&1 | Tee-Object -FilePath $log -Append | Out-Host
            if ($LASTEXITCODE -ne 0) { $exitCode = 1 }
            foreach ($resource in @('container', 'network', 'volume')) {
                $list = @('--context', $context, $resource, 'ls', '--filter', "label=com.docker.compose.project=$name", '--quiet')
                if ($resource -eq 'container') { $list += '--all' }
                $remaining += @(docker @list)
                if ($LASTEXITCODE -ne 0) { $exitCode = 1 }
            }
        } catch {
            $exitCode = 1
            $_ | Out-String | Tee-Object -FilePath $log -Append | Out-Host
        }
    }
    if ($remaining.Count) { $exitCode = 1 }
    return [pscustomobject]@{
        CleanupExit = $exitCode
        Projects = @($projects.Keys)
        RemainingResources = $remaining
    }
}
