param(
  [Parameter(Mandatory = $true)][string]$OutDir
)

# Ephemeral loopback-only CA + leaf for the pinned Electron/Edge proof.
# Nothing here is used by the packaged application or written into the repo.
$ErrorActionPreference = "Stop"
trap {
  $details = (($_ | Out-String) + $_.ScriptStackTrace).Trim()
  if ($details.Length -gt 2000) { $details = $details.Substring(0, 2000) }
  Write-Output "::error title=Certificate generator::$([Uri]::EscapeDataString($details))"
  exit 1
}
New-Item -ItemType Directory -Force $OutDir | Out-Null

function Write-Pem([string]$Label, [byte[]]$Bytes, [string]$File) {
  $base64 = [Convert]::ToBase64String($Bytes, [System.Base64FormattingOptions]::InsertLineBreaks)
  $text = "-----BEGIN $Label-----`n$base64`n-----END $Label-----`n"
  [IO.File]::WriteAllText($File, $text, [System.Text.UTF8Encoding]::new($false))
}

$notBefore = [DateTimeOffset]::UtcNow.AddDays(-1)
$notAfter = $notBefore.AddDays(2)
$caRsa = [System.Security.Cryptography.RSA]::Create(2048)
$caRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  "CN=ARS Ephemeral Proof CA",
  $caRsa,
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
)
$caRequest.CertificateExtensions.Add(
  [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $false, 0, $true)
)
$caUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyCertSign -bor [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::CrlSign
$caRequest.CertificateExtensions.Add(
  [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($caUsage, $true)
)
$caCert = $caRequest.CreateSelfSigned($notBefore, $notAfter)

$serverRsa = [System.Security.Cryptography.RSA]::Create(2048)
$serverRequest = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
  "CN=localhost",
  $serverRsa,
  [System.Security.Cryptography.HashAlgorithmName]::SHA256,
  [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
)
$serverRequest.CertificateExtensions.Add(
  [System.Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true)
)
$san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
$san.AddDnsName("localhost")
# The CI-only provider stub is reached through Edge's loopback host-resolver
# mapping. The certificate is still validated normally for both names.
$san.AddDnsName("accounts.google.com")
$serverRequest.CertificateExtensions.Add($san.Build())
$oids = [System.Security.Cryptography.OidCollection]::new()
$oids.Add([System.Security.Cryptography.Oid]::new("1.3.6.1.5.5.7.3.1")) | Out-Null # serverAuth
$serverRequest.CertificateExtensions.Add(
  [System.Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($oids, $false)
)
$serverUsage = [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature -bor [System.Security.Cryptography.X509Certificates.X509KeyUsageFlags]::KeyEncipherment
$serverRequest.CertificateExtensions.Add(
  [System.Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($serverUsage, $true)
)
$serial = [byte[]]::new(16)
[System.Security.Cryptography.RandomNumberGenerator]::Fill($serial)
$serverPublic = $serverRequest.Create($caCert, $notBefore, $notAfter, $serial)

# cert.der/ca.pem are the ephemeral root; cert.pem/key.pem are the HTTPS leaf.
# Node receives the public leaf and PKCS#8 key separately, so no Windows-specific
# CopyWithPrivateKey extension-method conversion is needed.
$caDer = $caCert.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
$serverDer = $serverPublic.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Cert)
[IO.File]::WriteAllBytes((Join-Path $OutDir "cert.der"), $caDer)
Write-Pem "CERTIFICATE" $caDer (Join-Path $OutDir "ca.pem")
Write-Pem "CERTIFICATE" $serverDer (Join-Path $OutDir "cert.pem")
Write-Pem "PRIVATE KEY" ($serverRsa.ExportPkcs8PrivateKey()) (Join-Path $OutDir "key.pem")
$caCert.Thumbprint | Out-File (Join-Path $OutDir "thumbprint.txt") -Encoding ascii
