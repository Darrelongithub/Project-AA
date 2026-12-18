$ErrorActionPreference = "Stop"

# This policy is deliberately fail-closed. The ephemeral machine-root proof is
# approved only for disposable GitHub-hosted windows-latest jobs, never for a
# self-hosted runner, developer workstation or customer machine.
function Assert-ArsProofRunner {
  if ($env:GITHUB_ACTIONS -ne "true") { throw "GITHUB_ACTIONS is not true" }
  if ($env:GITHUB_SERVER_URL -ne "https://github.com") { throw "GITHUB_SERVER_URL is not github.com" }
  if ($env:GITHUB_REPOSITORY -ne "Darrelongithub/Project-AA") { throw "GITHUB_REPOSITORY is not Darrelongithub/Project-AA" }
  if ($env:RUNNER_OS -ne "Windows") { throw "RUNNER_OS is not Windows" }
  if ($env:RUNNER_ENVIRONMENT -ne "github-hosted") {
    throw "RUNNER_ENVIRONMENT was '$env:RUNNER_ENVIRONMENT' instead of github-hosted"
  }
  # GitHub uses win19/win22/win25, including variants such as win25-vs2026.
  if ($env:ImageOS -notmatch '^win(?:19|22|25)(?:-vs[0-9]{4})?$') {
    throw "ImageOS was '$env:ImageOS' instead of an allowed GitHub Windows image identifier"
  }
  if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or
      [string]::IsNullOrWhiteSpace($env:GITHUB_WORKSPACE)) {
    throw "The proof runner paths are not available"
  }
  if ($env:RUNNER_TEMP -match '\s') {
    throw "The proof runner temporary path must not contain whitespace"
  }
  $identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = [System.Security.Principal.WindowsPrincipal]::new($identity)
  if (-not $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "The ephemeral LocalMachine root proof requires an elevated runner"
  }
  return [ordered]@{
    gitHubActions = $true
    gitHubServer = $env:GITHUB_SERVER_URL
    gitHubRepository = $env:GITHUB_REPOSITORY
    runnerOs = $env:RUNNER_OS
    runnerEnvironment = $env:RUNNER_ENVIRONMENT
    imageOs = $env:ImageOS
    elevated = $true
  }
}

function Test-ArsProofTemporaryPath {
  param([Parameter(Mandatory = $true)][string]$Path)
  try {
    if ([string]::IsNullOrWhiteSpace($Path) -or
        [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP) -or
        [string]::IsNullOrWhiteSpace($env:GITHUB_WORKSPACE)) { return $false }
    $wildcards = [char[]]@('*', '?', '[', ']')
    if ($Path.IndexOfAny($wildcards) -ge 0 -or
        $env:RUNNER_TEMP.IndexOfAny($wildcards) -ge 0 -or
        $env:GITHUB_WORKSPACE.IndexOfAny($wildcards) -ge 0) { return $false }
    $full = [IO.Path]::GetFullPath($Path)
    $tempRoot = [IO.Path]::GetFullPath($env:RUNNER_TEMP)
    $workspaceRoot = [IO.Path]::GetFullPath($env:GITHUB_WORKSPACE)
    $separators = [char[]]@('\', '/')
    $fullComparable = $full.TrimEnd($separators)
    $tempComparable = $tempRoot.TrimEnd($separators)
    $workspaceComparable = $workspaceRoot.TrimEnd($separators)
    $tempPrefix = $tempComparable + [IO.Path]::DirectorySeparatorChar
    $workspacePrefix = $workspaceComparable + [IO.Path]::DirectorySeparatorChar
    $comparison = [System.StringComparison]::OrdinalIgnoreCase
    $isTempRoot = [string]::Equals($fullComparable, $tempComparable, $comparison)
    $isWorkspaceRoot = [string]::Equals($fullComparable, $workspaceComparable, $comparison)
    $insideTemp = $full.StartsWith($tempPrefix, $comparison) -and -not $isTempRoot
    $outsideWorkspace = -not $isWorkspaceRoot -and -not $full.StartsWith($workspacePrefix, $comparison)
    return $insideTemp -and $outsideWorkspace
  } catch {
    return $false
  }
}

function Write-ArsProofEvidence {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][object]$Evidence
  )
  if (-not (Test-ArsProofTemporaryPath $Path)) {
    throw "Proof evidence must be outside the repository and under RUNNER_TEMP"
  }
  $full = [IO.Path]::GetFullPath($Path)
  $parent = [IO.Path]::GetDirectoryName($full)
  New-Item -ItemType Directory -Force $parent | Out-Null
  $Evidence | ConvertTo-Json -Depth 6 | Out-File -FilePath $full -Encoding utf8
}
