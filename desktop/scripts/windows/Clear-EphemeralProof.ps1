param(
  [Parameter(Mandatory = $false)][string]$ProofDir = "",
  [Parameter(Mandatory = $false)][string]$ProfilePath = "",
  [Parameter(Mandatory = $false)][string]$DatabasePath = "",
  [Parameter(Mandatory = $true)][string]$EvidencePath
)

$ErrorActionPreference = "Stop"
$script:failed = $false
$script:errors = @()
$policyRemoved = $false
$trustAttempted = $false
$trustRemoved = $false
$proofDataRemoved = $false

function Register-CleanupError {
  param(
    [Parameter(Mandatory = $true)][string]$Stage,
    [Parameter(Mandatory = $true)][System.Management.Automation.ErrorRecord]$ErrorRecord
  )
  $script:failed = $true
  $safe = "${Stage}: $($ErrorRecord.Exception.GetType().FullName): $($ErrorRecord.Exception.Message)"
  if ($safe.Length -gt 1500) { $safe = $safe.Substring(0, 1500) }
  $script:errors += $safe
  Write-Output "::error title=Proof cleanup ${Stage}::$([Uri]::EscapeDataString($safe))"
}

try {
  . (Join-Path $PSScriptRoot "proof-runner-policy.ps1")
  $null = Assert-ArsProofRunner
} catch {
  Register-CleanupError -Stage "preflight" -ErrorRecord $_
}

if (-not $script:failed) {
  try {
    $policyPath = "HKLM:\SOFTWARE\Policies\Microsoft\Edge"
    $policyNames = @(
      "AutoLaunchProtocolsFromOrigins",
      "DoNotSilentlyBlockProtocolsFromOrigins",
      "AutoLaunchProtocolsComponentEnabled"
    )
    Remove-ItemProperty -Path $policyPath -Name $policyNames -ErrorAction SilentlyContinue
    $policy = Get-ItemProperty -Path $policyPath -ErrorAction SilentlyContinue
    if ($policy) {
      foreach ($name in $policyNames) {
        if ($policy.PSObject.Properties[$name]) { throw "Edge policy $name remains" }
      }
    }
    foreach ($path in @("HKCU:\Software\Classes\ars-desktop", "HKLM:\Software\Classes\ars-desktop")) {
      Remove-Item $path -Recurse -Force -ErrorAction SilentlyContinue
      if (Test-Path $path) { throw "Protocol registration remains at $path" }
    }
    $policyRemoved = $true
  } catch {
    Register-CleanupError -Stage "policy" -ErrorRecord $_
  }

  try {
    if ($ProofDir) {
      if (-not (Test-ArsProofTemporaryPath $ProofDir)) { throw "Refusing an unowned proof directory" }
      $thumbprintPath = Join-Path $ProofDir "thumbprint.txt"
      $certificatePath = Join-Path $ProofDir "cert.der"
      $addEvidencePath = Join-Path $env:RUNNER_TEMP "trust-add.json"
      $trustMayHaveBeenAttempted = (Test-Path $addEvidencePath) -or
        (Test-Path $thumbprintPath) -or (Test-Path $certificatePath)
      if ($trustMayHaveBeenAttempted) {
        $trustAttempted = $true
        if (-not (Test-Path $certificatePath) -or -not (Test-Path $thumbprintPath)) {
          throw "The owned public CA or its exact thumbprint is missing; cannot prove removal"
        }
        $thumbprint = (Get-Content $thumbprintPath -Raw).Trim()
        & (Join-Path $PSScriptRoot "Set-EphemeralRootTrust.ps1") `
          -Operation Remove -CertificatePath $certificatePath -Thumbprint $thumbprint `
          -EvidencePath (Join-Path $env:RUNNER_TEMP "trust-remove.json")
        if (-not $?) { throw "LocalMachine Root removal failed" }
        $trustRemoved = $true
      }
    }
  } catch {
    Register-CleanupError -Stage "trust" -ErrorRecord $_
  }

  try {
    $ownedPaths = @()
    foreach ($path in @($ProfilePath, $ProofDir)) {
      if ($path) {
        if (-not (Test-ArsProofTemporaryPath $path)) { throw "Refusing to delete an unowned proof path" }
        $ownedPaths += $path
      }
    }
    if ($DatabasePath) {
      foreach ($path in @($DatabasePath, "$DatabasePath-wal", "$DatabasePath-shm", "$DatabasePath-journal")) {
        if (-not (Test-ArsProofTemporaryPath $path)) { throw "Refusing to delete an unowned database path" }
        $ownedPaths += $path
      }
    }
    foreach ($operation in @("add", "remove")) {
      foreach ($stream in @("stdout", "stderr")) {
        $ownedPaths += Join-Path $env:RUNNER_TEMP "certutil-$operation.$stream.log"
      }
    }
    foreach ($path in $ownedPaths) {
      if (-not (Test-ArsProofTemporaryPath $path)) { throw "Refusing to delete an unowned temporary path" }
      Remove-Item $path -Recurse -Force -ErrorAction SilentlyContinue
    }
    foreach ($path in $ownedPaths) {
      if (Test-Path $path) { throw "Proof data remains at $path" }
    }
    $proofDataRemoved = $true
  } catch {
    Register-CleanupError -Stage "data" -ErrorRecord $_
  }
}

$evidence = [ordered]@{
  ok = (-not $script:failed)
  policyRemoved = $policyRemoved
  trustAttempted = $trustAttempted
  trustRemoved = $trustRemoved
  trustNotNeeded = (-not $trustAttempted)
  proofDataRemoved = $proofDataRemoved
  errors = $script:errors
}
try {
  Write-ArsProofEvidence -Path $EvidencePath -Evidence $evidence
} catch {
  Register-CleanupError -Stage "evidence" -ErrorRecord $_
  $evidence.ok = $false
  $evidence.errors = $script:errors
}

if ($script:failed) { throw "One or more proof cleanup operations failed" }
