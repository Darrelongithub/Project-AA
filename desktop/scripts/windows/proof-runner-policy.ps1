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

function Protect-ArsProofDiagnosticText {
  param([Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text)
  $safe = $Text
  $safe = $safe -replace '(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*?-----END [A-Z0-9 ]*PRIVATE KEY-----', '[redacted private key]'
  $safe = $safe -replace '(?i)ars-desktop://[^\s"<>]+', '[redacted deep link]'
  $safe = $safe -replace '(?i)\b(SECRETS_ENCRYPTION_KEY|ARS_PROOF_CONTROL_KEY|GOOGLE_CLIENT_SECRET|ARS_CERT_PASSWORD)(\s*[=:]\s*)[^\s]+', '${1}${2}[redacted]'
  $safe = $safe -replace '(?i)("(?:code|state|verifier|challenge|desktop_state|desktop_challenge|desktop_ticket|ticket|sid|session_id|sessionId|sessionToken|access_token|refresh_token|client_secret|token|password)"\s*:\s*")[^"]*(")', '${1}[redacted]${2}'
  $safe = $safe -replace '(?i)(\b(?:code|state|verifier|challenge|desktop_state|desktop_challenge|desktop_ticket|ticket|access_token|refresh_token)=)[^&\s]+', '${1}[redacted]'
  $safe = $safe -replace '(?i)(\bsid=)[^;\s]+', '${1}[redacted]'
  $safe = $safe -replace '(?i)(\bauthorization:\s*bearer\s+)[^\s]+', '${1}[redacted]'
  $safe = $safe -replace '(?i)(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])', '[redacted-64-hex]'
  $safe = $safe -replace '(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])', '[redacted-43-base64url]'
  return $safe
}

function Write-ArsProofDiagnosticLog {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text
  )
  if (-not (Test-ArsProofTemporaryPath $Path)) {
    throw "Diagnostic logs must be outside the repository and under RUNNER_TEMP"
  }
  $safe = Protect-ArsProofDiagnosticText $Text
  if ($safe.Length -gt 20000) { $safe = $safe.Substring($safe.Length - 20000) }
  $full = [IO.Path]::GetFullPath($Path)
  $parent = [IO.Path]::GetDirectoryName($full)
  New-Item -ItemType Directory -Force $parent | Out-Null
  [IO.File]::WriteAllText($full, $safe, [System.Text.UTF8Encoding]::new($false))
}

function Write-ArsProofResultAnnotation {
  param(
    [Parameter(Mandatory = $true)][string]$Title,
    [AllowNull()][object]$Evidence
  )
  $json = ConvertTo-Json -InputObject $Evidence -Depth 6 -Compress
  if ($null -eq $json) { $json = "null" }
  $safe = Protect-ArsProofDiagnosticText ([string]$json)
  if ($safe.Length -gt 900) { $safe = $safe.Substring(0, 900) }
  Write-Output "::error title=${Title}::$([Uri]::EscapeDataString($safe))"
}

function Write-ArsProofResultAnnotations {
  param([Parameter(Mandatory = $true)][string]$Path)
  if (-not (Test-ArsProofTemporaryPath $Path)) {
    throw "Proof result annotations require a path outside the repository and under RUNNER_TEMP"
  }
  $parsed = $null
  try { $parsed = Get-Content -Raw -LiteralPath $Path | ConvertFrom-Json } catch { }
  if ($null -eq $parsed) {
    $raw = (Get-Content -Raw -LiteralPath $Path).Trim()
    Write-ArsProofResultAnnotation -Title "Non-secret proof evidence" -Evidence $raw
    return
  }
  $activation = [ordered]@{
    phase = $parsed.phase
    stage = $parsed.stage
    error = $parsed.error
    deepLinkActivations = $parsed.deepLinkActivations
    protocolInvocations = $parsed.protocolInvocations
    malformedDeepLinkActivations = $parsed.malformedDeepLinkActivations
    lastActivatedFlow = $parsed.lastActivatedFlow
    externalLaunches = $parsed.externalLaunches
    passwordResumes = $parsed.passwordResumes
    backend = $parsed.arsProofState
  }
  $window = [ordered]@{
    mainStatus = $parsed.mainStatus
    externalPageLocations = $parsed.externalPageLocations
    driverError = $parsed.driverError
  }
  Write-ArsProofResultAnnotation -Title "Proof activation and backend" -Evidence $activation
  Write-ArsProofResultAnnotation -Title "Proof fetch outcomes" -Evidence $parsed.diagnostics.fetch
  Write-ArsProofResultAnnotation -Title "Proof cookie outcomes" -Evidence $parsed.diagnostics.cookies
  Write-ArsProofResultAnnotation -Title "Proof parser outcomes" -Evidence $parsed.diagnostics.parsers
  Write-ArsProofResultAnnotation -Title "Proof transaction outcomes" -Evidence $parsed.diagnostics.transactions
  Write-ArsProofResultAnnotation -Title "Proof CDP outcomes" -Evidence $parsed.diagnostics.cdp
  Write-ArsProofResultAnnotation -Title "Proof window state" -Evidence $window
}
