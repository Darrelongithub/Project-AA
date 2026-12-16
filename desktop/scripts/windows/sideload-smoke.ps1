# ARS desktop — LOCAL SIDELOAD PROOF (Windows 10/11, PowerShell 5.1+).
#
# Exercises, on THIS machine: self-signed cert -> signed MSIX build ->
# install v1 -> packaged launch (backend-unreachable smoke + profile
# retention marker) -> build v2 (version bumped in the working copy only)
# -> upgrade install -> retention check -> uninstall -> orphan checks.
#
# The certificate is ephemeral and self-signed (winapp cert generate,
# subject inferred from the placeholder manifest). It exists ONLY so
# Windows will install the local-proof package on this machine. It is not
# a Store, production, or distribution certificate. KES 0: nothing bought.
#
# Usage (from the desktop folder, in an Administrator PowerShell if
# `winapp cert install` asks for elevation):
#   pwsh -File scripts/windows/sideload-smoke.ps1
# Writes a step-by-step JSON summary to $WorkDir\summary.json and exits
# non-zero if any step failed. The repo working copy's package.json
# version is restored before exit.
param(
  [string]$WorkDir = (Join-Path $env:TEMP "ars-sideload-proof"),
  [switch]$SkipUpgrade
)
$ErrorActionPreference = "Continue"
$desktop = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$steps = @()
function Step($name, $ok, $detail) {
  $script:steps += [ordered]@{ name = $name; ok = [bool]$ok; detail = "$detail" }
  Write-Output ("[{0}] {1} — {2}" -f ($(if ($ok) { "PASS" } else { "FAIL" })), $name, $detail)
}
New-Item -ItemType Directory -Force $WorkDir | Out-Null
$summaryPath = Join-Path $WorkDir "summary.json"
$pkgPath = Join-Path $desktop "package.json"
$originalVersion = (Get-Content $pkgPath -Raw | ConvertFrom-Json).version
$familyName = $null
$installedLocation = $null

function Invoke-Smoke($exe, $scenario, $outName, $backendUrl) {
  $out = Join-Path $WorkDir $outName
  $env:ARS_SMOKE_OUT = $out
  if ($backendUrl) { $env:ARS_BACKEND_URL = $backendUrl }
  $proc = Start-Process $exe -ArgumentList "--ars-smoke=$scenario" -Wait -PassThru -WindowStyle Hidden
  $json = $null
  if (Test-Path $out) { $json = Get-Content $out -Raw | ConvertFrom-Json }
  return @{ exitCode = $proc.ExitCode; json = $json; out = $out }
}

Push-Location $desktop
try {
  # 1 — placeholder manifest + ephemeral dev certificate (subject must
  # exactly match the manifest Publisher; winapp infers it for us).
  node scripts/generate-manifest.mjs | Out-Host
  $cert = Join-Path $WorkDir "devcert.pfx"
  npx.cmd winapp cert generate --manifest (Join-Path $desktop "build\Package.appxmanifest") --output $cert --password password --if-exists overwrite | Out-Host
  Step "generate ephemeral self-signed cert" (Test-Path $cert) $cert
  npx.cmd winapp cert install $cert | Out-Host
  Step "trust cert on this machine (winapp cert install)" ($LASTEXITCODE -eq 0) "exit=$LASTEXITCODE"

  # 2 — signed v1 MSIX.
  $env:ARS_CERT_FILE = $cert
  $env:ARS_CERT_PASSWORD = "password"
  node scripts/package-msix.mjs | Out-Host
  $msixV1 = Get-ChildItem (Join-Path $desktop "release\msix\*.msix") | Select-Object -First 1
  Step "build signed v1 MSIX ($originalVersion)" ($null -ne $msixV1) $msixV1.FullName

  # 3 — install v1.
  if ($msixV1) {
    Add-AppxPackage -Path $msixV1.FullName
    $pkgInstalled = Get-AppxPackage | Where-Object { $_.Name -eq "LOCALPROOF.ARSAutomatedReplySystem" } | Select-Object -First 1
    if ($pkgInstalled) {
      $familyName = $pkgInstalled.PackageFamilyName
      $installedLocation = $pkgInstalled.InstallLocation
      Step "install v1" $true "$($pkgInstalled.PackageFullName) at $installedLocation"
    } else { Step "install v1" $false "Get-AppxPackage found no LOCALPROOF package after Add-AppxPackage" }
  }

  # 4 — packaged launch: unreachable-backend error screen + retention marker.
  if ($installedLocation) {
    $exe = Join-Path $installedLocation "ars-desktop.exe"
    $smoke = Invoke-Smoke $exe "unreachable" "smoke-unreachable-v1.json" "http://127.0.0.1:9"
    Step "packaged launch v1 (unreachable smoke)" ($smoke.exitCode -eq 0 -and $smoke.json.ok) "exit=$($smoke.exitCode) detail=$($smoke.json.detail)"
    $mark = Invoke-Smoke $exe "retention-write" "smoke-retention-write.json" $null
    Step "profile retention marker written" ($mark.exitCode -eq 0 -and $mark.json.ok) $mark.json.detail
  }

  # 5 — upgrade to v2.
  if (-not $SkipUpgrade -and $installedLocation) {
    $parts = $originalVersion.Split(".")
    $nextVersion = "{0}.{1}.{2}" -f $parts[0], $parts[1], ([int]$parts[2] + 1)
    npm.cmd version $nextVersion --no-git-tag-version | Out-Host
    node scripts/package-msix.mjs | Out-Host
    $msixV2 = Get-ChildItem (Join-Path $desktop "release\msix\*.msix") | Select-Object -First 1
    if ($msixV2) {
      Add-AppxPackage -Path $msixV2.FullName
      $upgraded = Get-AppxPackage | Where-Object { $_.Name -eq "LOCALPROOF.ARSAutomatedReplySystem" } | Select-Object -First 1
      Step "upgrade install v2 ($nextVersion)" ($upgraded.Version -eq "$nextVersion.0") "installed version=$($upgraded.Version)"
      $exe2 = Join-Path $upgraded.InstallLocation "ars-desktop.exe"
      $check = Invoke-Smoke $exe2 "retention-check" "smoke-retention-check.json" $null
      Step "profile retained across upgrade" ($check.exitCode -eq 0 -and $check.json.ok) $check.json.detail
      $smoke2 = Invoke-Smoke $exe2 "unreachable" "smoke-unreachable-v2.json" "http://127.0.0.1:9"
      Step "packaged launch v2 (unreachable smoke)" ($smoke2.exitCode -eq 0 -and $smoke2.json.ok) "exit=$($smoke2.exitCode)"
    } else { Step "build signed v2 MSIX" $false "no .msix produced" }
  }
} catch {
  Step "script" $false $_.Exception.Message
} finally {
  # 6 — uninstall + orphan checks (always attempted).
  try {
    $installed = Get-AppxPackage | Where-Object { $_.Name -eq "LOCALPROOF.ARSAutomatedReplySystem" }
    if ($installed) { $installed | Remove-AppxPackage }
    Start-Sleep -Seconds 2
    $stillThere = Get-AppxPackage | Where-Object { $_.Name -eq "LOCALPROOF.ARSAutomatedReplySystem" }
    Step "uninstall removes package" ($null -eq $stillThere) ""
    $procs = Get-Process ars-desktop -ErrorAction SilentlyContinue
    Step "no orphan ars-desktop process" ($null -eq $procs) ""
    if ($familyName) {
      $localState = Join-Path $env:LOCALAPPDATA "Packages\$familyName\LocalState"
      Step "profile data fate on uninstall (observed)" $true "LocalState still exists after uninstall: $(Test-Path $localState) at $localState"
    }
  } catch { Step "uninstall" $false $_.Exception.Message }
  npm.cmd version $originalVersion --no-git-tag-version | Out-Null
  Remove-Item Env:ARS_CERT_FILE -ErrorAction SilentlyContinue
  Remove-Item Env:ARS_CERT_PASSWORD -ErrorAction SilentlyContinue
  Remove-Item Env:ARS_SMOKE_OUT -ErrorAction SilentlyContinue
  Remove-Item Env:ARS_BACKEND_URL -ErrorAction SilentlyContinue
  Pop-Location
}

$ok = ($steps | Where-Object { -not $_.ok }).Count -eq 0
[ordered]@{ ok = $ok; machine = $env:COMPUTERNAME; os = (Get-CimInstance Win32_OperatingSystem).Caption; shellVersion = $originalVersion; steps = $steps } |
  ConvertTo-Json -Depth 5 | Out-File $summaryPath -Encoding utf8
Write-Output "Summary: $summaryPath"
if (-not $ok) { exit 1 }
