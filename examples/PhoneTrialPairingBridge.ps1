# Invoked only by the local trial control process. Standard input is the sole secret-bearing channel.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PhoneTrialPairing.ps1')
try {
  $request = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $old = Read-PhonePairing $request.path $request.origin $request.nodeId
  if ($old -cne $request.previous) { throw 'Credential store changed outside this process.' }
  $blob = Protect-PhonePairing $request.path $request.origin $request.nodeId $request.token
  [Console]::Out.Write([Convert]::ToBase64String($blob))
  exit 0
} catch {
  # No inputs, paths, or exception messages are sent to a log or HTTP.
  exit 1
}
