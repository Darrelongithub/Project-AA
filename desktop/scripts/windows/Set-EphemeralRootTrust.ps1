param(
  [Parameter(Mandatory = $true)][ValidateSet("Add", "Remove")][string]$Operation,
  [Parameter(Mandatory = $true)][string]$CertificatePath,
  [Parameter(Mandatory = $false)][string]$Thumbprint = "",
  [Parameter(Mandatory = $true)][string]$EvidencePath
)

# Approved only by proof-runner-policy.ps1 for a disposable, elevated,
# GitHub-hosted Windows job. No -user flag is ever used: the target is explicitly
# LocalMachine Root. Certificate verification is never disabled.
$ErrorActionPreference = "Stop"
$evidence = [ordered]@{
  ok = $false
  operation = $Operation
  storeLocation = "LocalMachine"
  storeName = "Root"
}

try {
  . (Join-Path $PSScriptRoot "proof-runner-policy.ps1")
  $runner = Assert-ArsProofRunner
  $evidence.runnerEnvironment = $runner.runnerEnvironment
  $evidence.imageOs = $runner.imageOs
  $evidence.elevated = $runner.elevated
  if (-not (Test-ArsProofTemporaryPath $CertificatePath) -or
      -not (Test-ArsProofTemporaryPath $EvidencePath)) {
    throw "Certificate and evidence paths must be under RUNNER_TEMP and outside the repository"
  }

  $fullCertificatePath = [IO.Path]::GetFullPath($CertificatePath)
  $certificate = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($fullCertificatePath)
  if ($certificate.HasPrivateKey) { throw "Only the public CA certificate may be imported" }
  if ($certificate.Subject -notmatch '^CN=ARS Ephemeral Proof CA [a-f0-9]{32}$') {
    throw "The CA subject is not a unique ARS proof identity"
  }
  $basic = $certificate.Extensions |
    Where-Object { $_ -is [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension] } |
    Select-Object -First 1
  if ($null -eq $basic -or $basic.CertificateAuthority -ne $true) {
    throw "The ephemeral certificate is not a CA"
  }
  $now = [DateTime]::UtcNow
  $notBefore = $certificate.NotBefore.ToUniversalTime()
  $notAfter = $certificate.NotAfter.ToUniversalTime()
  if ($notBefore -gt $now.AddMinutes(5) -or $notBefore -lt $now.AddMinutes(-10) -or
      $notAfter -le $now -or $notAfter -gt $now.AddMinutes(65)) {
    throw "The ephemeral CA validity window is not the approved short-lived window"
  }

  $actualThumbprint = $certificate.Thumbprint.ToLowerInvariant()
  $expectedThumbprint = $Thumbprint.Trim().ToLowerInvariant()
  if ($expectedThumbprint -notmatch '^[a-f0-9]{40}$') {
    throw "A SHA-1 CA thumbprint is required for exact import and removal"
  }
  if ($expectedThumbprint -and $expectedThumbprint -ne $actualThumbprint) {
    throw "The supplied thumbprint does not match the public CA certificate"
  }
  $expectedBase64 = [Convert]::ToBase64String([IO.File]::ReadAllBytes($fullCertificatePath))
  $evidence.thumbprint = $actualThumbprint
  $evidence.subject = $certificate.Subject
  $evidence.notBefore = $notBefore.ToString("o")
  $evidence.notAfter = $notAfter.ToString("o")
  $evidence.publicCertificateOnly = $true

  $matching = @(Get-ChildItem "Cert:\LocalMachine\Root" |
    Where-Object { $_.Thumbprint.ToLowerInvariant() -eq $actualThumbprint })
  if ($Operation -eq "Add" -and $matching.Count -ne 0) {
    throw "The unique CA is already present; refusing to reuse a trust identity"
  }
  if ($Operation -eq "Remove" -and $matching.Count -gt 1) {
    throw "Multiple certificates match the proof thumbprint"
  }
  if ($Operation -eq "Remove" -and $matching.Count -eq 1 -and
      [Convert]::ToBase64String($matching[0].RawData) -ne $expectedBase64) {
    throw "The installed certificate bytes differ from the owned public CA"
  }

  if ($Operation -eq "Remove" -and $matching.Count -eq 0) {
    $evidence.verifiedAbsent = $true
    $evidence.ok = $true
    $evidence.durationMs = 0
    Write-ArsProofEvidence -Path $EvidencePath -Evidence $evidence
    return
  }

  $arguments = if ($Operation -eq "Add") {
    @("-f", "-addstore", "Root", $fullCertificatePath)
  } else {
    @("-f", "-delstore", "Root", $actualThumbprint)
  }
  $operationName = $Operation.ToLowerInvariant()
  $stdoutPath = Join-Path $env:RUNNER_TEMP "certutil-$operationName.stdout.log"
  $stderrPath = Join-Path $env:RUNNER_TEMP "certutil-$operationName.stderr.log"
  Remove-Item -Force $stdoutPath, $stderrPath -ErrorAction SilentlyContinue
  $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
  $process = Start-Process certutil -ArgumentList $arguments -NoNewWindow -PassThru `
    -RedirectStandardOutput $stdoutPath -RedirectStandardError $stderrPath
  $remainingMs = [Math]::Max(1, 30000 - $stopwatch.ElapsedMilliseconds)
  if (-not $process.WaitForExit([int]$remainingMs)) {
    Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
    throw "LocalMachine Root $Operation timed out after 30 seconds"
  }
  $evidence.exitCode = $process.ExitCode
  $evidence.durationMs = $stopwatch.ElapsedMilliseconds
  if ($process.ExitCode -ne 0) {
    throw "LocalMachine Root $Operation failed with exit code $($process.ExitCode)"
  }

  $verified = @(Get-ChildItem "Cert:\LocalMachine\Root" |
    Where-Object { $_.Thumbprint.ToLowerInvariant() -eq $actualThumbprint })
  if ($Operation -eq "Add") {
    if ($verified.Count -ne 1 -or
        [Convert]::ToBase64String($verified[0].RawData) -ne $expectedBase64) {
      throw "The exact public CA was not present after import"
    }
    $evidence.verifiedPresent = $true
  } else {
    if ($verified.Count -ne 0) { throw "The exact CA remains in LocalMachine Root" }
    $evidence.verifiedAbsent = $true
  }
  $evidence.ok = $true
  Write-ArsProofEvidence -Path $EvidencePath -Evidence $evidence
} catch {
  $evidence.ok = $false
  $evidence.errorType = $_.Exception.GetType().FullName
  $evidence.error = $_.Exception.Message
  try { Write-ArsProofEvidence -Path $EvidencePath -Evidence $evidence } catch { }
  $safe = "$($_.Exception.GetType().FullName): $($_.Exception.Message)"
  if ($safe.Length -gt 1500) { $safe = $safe.Substring(0, 1500) }
  Write-Output "::error title=Ephemeral root ${Operation}::$([Uri]::EscapeDataString($safe))"
  throw
}
