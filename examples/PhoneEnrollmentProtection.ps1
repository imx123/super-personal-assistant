# Internal, local Windows PowerShell 5 DPAPI bridge. No secrets in arguments, stderr or stdout.
# Protect returns ciphertext; unprotect returns plaintext masked with an independent one-time pad
# supplied through the private stdin pipe. No file is read/written by this process.
$ErrorActionPreference = 'Stop'
try {
  Add-Type -AssemblyName System.Security
  $req = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $entropy = [Convert]::FromBase64String($req.scope)
  $inputBytes = [Convert]::FromBase64String($req.data)
  $user = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
  if ($entropy.Length -ne 32 -or $inputBytes.Length -gt 65536) { throw 'bad size' }
  if ($req.op -ceq 'protect') {
    $out = [System.Security.Cryptography.ProtectedData]::Protect($inputBytes, $entropy, $user)
  } elseif ($req.op -ceq 'unprotect') {
    $out = [System.Security.Cryptography.ProtectedData]::Unprotect($inputBytes, $entropy, $user)
    $pad = [Convert]::FromBase64String($req.mask)
    if ($out.Length -gt $pad.Length -or $pad.Length -ne 32768) { throw 'bad size' }
    for ($i = 0; $i -lt $out.Length; $i++) { $out[$i] = $out[$i] -bxor $pad[$i] }
  } else { throw 'bad mode' }
  [Console]::Out.Write([Convert]::ToBase64String($out))
  exit 0
} catch { exit 1 }
