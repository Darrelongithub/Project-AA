# Verifies a built ARS .msix against identity.config.json + package.json.
# Usage:
#   pwsh -File scripts/windows/verify-msix.ps1 -MsixPath release/msix/<file>.msix [-Out release/msix/verify.json]
# Checks: manifest Identity Name / Publisher / Version (x.y.z.0) /
# PublisherDisplayName / DisplayName, ars-desktop.exe present, file size +
# SHA256. Exits non-zero on any mismatch. Read-only; installs nothing.
param(
  [Parameter(Mandatory = $true)][string]$MsixPath,
  [string]$Out = ""
)
$ErrorActionPreference = "Stop"
$desktop = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path

$identity = Get-Content (Join-Path $desktop "identity.config.json") -Raw | ConvertFrom-Json
$pkg = Get-Content (Join-Path $desktop "package.json") -Raw | ConvertFrom-Json
$active = $identity.placeholder
$expectedVersion = "$($pkg.version).0"
$expectedPublisher = if ($env:ARS_MSIX_PUBLISHER) { $env:ARS_MSIX_PUBLISHER } else { $active.publisher }

$item = Get-Item $MsixPath
$hash = (Get-FileHash $MsixPath -Algorithm SHA256).Hash.ToLower()

Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::OpenRead($item.FullName)
try {
  $names = $zip.Entries | ForEach-Object { $_.FullName }
  $manifestEntry = $zip.Entries | Where-Object { $_.FullName -eq "AppxManifest.xml" } | Select-Object -First 1
  if (-not $manifestEntry) { throw "AppxManifest.xml not found at package root" }
  $reader = New-Object System.IO.StreamReader($manifestEntry.Open())
  $xmlText = $reader.ReadToEnd()
  $reader.Close()
} finally { $zip.Dispose() }

[xml]$manifest = $xmlText
$ns = New-Object System.Xml.XmlNamespaceManager($manifest.NameTable)
$ns.AddNamespace("f", "http://schemas.microsoft.com/appx/manifest/foundation/windows10")
$idNode = $manifest.SelectSingleNode("/f:Package/f:Identity", $ns)
$props = $manifest.SelectSingleNode("/f:Package/f:Properties", $ns)

$checks = @()
function Check($name, $actual, $expected) {
  $script:checks += [ordered]@{ name = $name; actual = "$actual"; expected = "$expected"; ok = ("$actual" -eq "$expected") }
}
Check "Identity.Name" $idNode.Name $active.identityName
Check "Identity.Publisher" $idNode.Publisher $expectedPublisher
Check "Identity.Version" $idNode.Version $expectedVersion
Check "Properties.DisplayName" $props.DisplayName $active.displayName
Check "Properties.PublisherDisplayName" $props.PublisherDisplayName $active.publisherDisplayName
$checks += [ordered]@{ name = "ars-desktop.exe present"; actual = ($names -contains "ars-desktop.exe"); expected = "True"; ok = ($names -contains "ars-desktop.exe") }

$failed = $checks | Where-Object { -not $_.ok }
$result = [ordered]@{
  artefact = $item.FullName
  bytes = $item.Length
  sha256 = $hash
  identityVerified = [bool]$identity.verified
  identityStatus = $identity.status
  checks = $checks
  ok = ($failed.Count -eq 0)
}
$result | ConvertTo-Json -Depth 5 | Write-Output
if ($Out) { $result | ConvertTo-Json -Depth 5 | Out-File $Out -Encoding utf8 }
if ($failed) { Write-Error "MSIX verification FAILED: $($failed.name -join ', ')"; exit 1 }
Write-Output "MSIX verification PASSED (identityVerified=$($identity.verified) — placeholder builds are NOT FOR STORE SUBMISSION)"
