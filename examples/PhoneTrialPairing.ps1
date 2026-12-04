# Only the narrowly scoped Android bearer. No provider, DSH-node or console credential.
# DPAPI protects and authenticates the file for the current Windows user. Entropy binds it to
# the exact HTTPS origin, node ID and local deployment directory. No network or device access.
function Get-PhonePairingScope([string]$Path, [string]$Origin, [string]$NodeId) {
  $canonicalPath = [IO.Path]::GetFullPath($Path).ToUpperInvariant()
  $bytes = [Text.Encoding]::UTF8.GetBytes(("Superagent-PhonePairing-v1", $canonicalPath, $Origin, $NodeId -join [char]10))
  $hash = [Security.Cryptography.SHA256]::Create()
  try { return ,$hash.ComputeHash($bytes) } finally { $hash.Dispose() }
}
function Initialize-PhonePairingProtection {
  if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Phone credential persistence requires Windows DPAPI.' }
  if (-not ('System.Security.Cryptography.ProtectedData' -as [type])) { Add-Type -AssemblyName System.Security }
}
function Read-PhonePairing([string]$Path, [string]$Origin, [string]$NodeId) {
  Initialize-PhonePairingProtection
  $plain = $null
  try {
    $file = [IO.FileInfo]::new($Path)
    if (!$file.Exists -or $file.Length -le 0 -or $file.Length -gt 32768) { throw 'Invalid pairing.' }
    $scope = Get-PhonePairingScope $Path $Origin $NodeId
    $plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($Path), $scope, [Security.Cryptography.DataProtectionScope]::CurrentUser)
    $token = [Text.UTF8Encoding]::new($false,$true).GetString($plain)
    if ($token.Length -lt 24 -or $token.Length -gt 4096 -or $token -match '[\x00-\x1f\x7f]') { throw 'Invalid pairing.' }
    return $token
  } catch { throw 'Saved Android pairing could not be opened for this Windows user and origin. Check the original trial root and origin; deliberately rotate with -RotatePhoneToken if replacing it.' }
  finally { if ($null -ne $plain) { [Array]::Clear($plain,0,$plain.Length) } }
}
function Protect-PhonePairing([string]$Path, [string]$Origin, [string]$NodeId, [string]$Token) {
  Initialize-PhonePairingProtection
  if ($Token.Length -lt 24 -or $Token.Length -gt 4096 -or $Token -match '[\x00-\x1f\x7f]') { throw 'Invalid Android bearer.' }
  $scope = Get-PhonePairingScope $Path $Origin $NodeId
  $plain = [Text.Encoding]::UTF8.GetBytes($Token)
  try { return ,[Security.Cryptography.ProtectedData]::Protect($plain,$scope,[Security.Cryptography.DataProtectionScope]::CurrentUser) }
  finally { [Array]::Clear($plain,0,$plain.Length) }
}
function Write-PhonePairing([string]$Path, [string]$Origin, [string]$NodeId, [string]$Token, [switch]$Replace) {
  $blob = Protect-PhonePairing $Path $Origin $NodeId $Token
  [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Path))
  $tmp = "$Path.$([Guid]::NewGuid().ToString('N')).tmp"
  try {
    $target = [IO.FileStream]::new($tmp,[IO.FileMode]::CreateNew,[IO.FileAccess]::Write,[IO.FileShare]::None)
    try { $target.Write($blob,0,$blob.Length); $target.Flush($true) } finally { $target.Dispose() }
    # Never overwrite a pairing created concurrently with first enrollment.
    if ($Replace) { [IO.File]::Replace($tmp,$Path,[NullString]::Value) } else { [IO.File]::Move($tmp,$Path) }
  } finally { if ([IO.File]::Exists($tmp)) { [IO.File]::Delete($tmp) } }
}
