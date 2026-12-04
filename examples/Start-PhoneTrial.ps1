# Starts ONE foreground component, in an isolated trial root; does not alter other deployments or publish a listener.
[CmdletBinding()]
param(
  [Parameter(Mandatory=$true)][ValidateSet('Node','Control')][string]$Role,
  [Parameter(Mandatory=$true)][ValidatePattern('^[a-zA-Z0-9._-]{1,60}$')][string]$ProviderId,
  [string]$PhoneOrigin,
  [string]$M4Endpoint = 'https://api.minimax.io/v1/chat/completions',
  [string]$TrialRoot = (Join-Path $env:LOCALAPPDATA 'Superagent-1210-trial'),
  [string]$NodeProfile = 'superagent-trial',
  [switch]$RotatePhoneToken,
  [switch]$LegacyPhoneToken,
  [string]$PhoneTlsCertificate,
  [ValidateRange(1024,65535)][int]$ControlPort = 47200,
  [ValidateRange(1024,65535)][int]$NodePort = 47201
)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'PhoneTrialPairing.ps1')
if ($RotatePhoneToken -and $Role -ne 'Control') {throw '-RotatePhoneToken is for the stopped Control component only.'}
function Read-LocalSecret([string]$prompt) {
  $v = Read-Host $prompt -AsSecureString
  try { return [Net.NetworkCredential]::new('', $v).Password }
  finally { $v.Dispose() }
}
function Get-HttpsUrl([string]$raw,[bool]$isOrigin) {
  $u = [Uri]::new($raw,[UriKind]::Absolute)
  if ($u.Scheme -ne 'https' -or $u.UserInfo -or $u.Query -or $u.Fragment) {throw 'Expected HTTPS without userinfo, query or fragment.'}
  if ($isOrigin) {
    if ($u.AbsolutePath -ne '/') {throw 'PhoneOrigin must be an HTTPS origin without a path.'}
    return $u.GetLeftPart([UriPartial]::Authority)
  }
  if ($u.AbsolutePath -cne '/v1/chat/completions') {throw 'M4 endpoint must end in /v1/chat/completions.'}
  return $u.AbsoluteUri
}
if ($ControlPort -eq $NodePort) { throw 'Use two distinct loopback ports.' }
if (-not [IO.Path]::IsPathRooted($TrialRoot)) {throw 'TrialRoot must be an absolute path.'}
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
if (-not (Test-Path (Join-Path $repo 'lib/control.js'))) {throw 'Build the candidate checkout first.'}
$nodeUrl = "http://127.0.0.1:$NodePort"; $controlUrl = "http://127.0.0.1:$ControlPort"
# Only the paired Android bearer is persisted (Windows DPAPI, CurrentUser). Change only this terminal's process environment and restore it when the child exits.
$changed = @{}
function Set-ProcessVar([string]$name,[string]$value) {
  if (-not $changed.ContainsKey($name)) { $changed[$name]=[Environment]::GetEnvironmentVariable($name,'Process') }
  [Environment]::SetEnvironmentVariable($name,$value,'Process')
}
try {
  foreach ($n in 'SUPERAGENT_NODE_DEPLOYMENT_FILE','SUPERAGENT_CONTROL_DEPLOYMENT_FILE','SUPERAGENT_CONSOLE_DB','SUPERAGENT_CONSOLE_DIR','SUPERAGENT_CONTROL_VIEWER_TOKEN','SUPERAGENT_WORKSPACE_ROOT','SUPERAGENT_NODE_DATA_DIR','SUPERAGENT_NODES','SUPERAGENT_TRIAL_LIVE_PHONE_PAIRING','SUPERAGENT_TRIAL_CODE_PAIRING','SUPERAGENT_PHONE_TLS_CERT_FILE','SUPERAGENT_PHONE_M4_KEY','SUPERAGENT_CONTROL_TOKEN') { Set-ProcessVar $n '' }
  $nodeRoot = Join-Path $TrialRoot 'node'
  $profileHome = Join-Path $TrialRoot 'dsh'
  Set-ProcessVar 'SUPERAGENT_NODE_ROOT' $nodeRoot
  Set-ProcessVar 'SUPERAGENT_NODE_ID' 'trial-win'
  $nodeToken = Read-LocalSecret 'Trial Windows NODE token (same private test value in BOTH terminals)'
  if ($nodeToken.Length -lt 24) {throw 'Provide a strong node token (at least 24 characters).'}
  Set-ProcessVar 'SUPERAGENT_NODE_TOKEN' $nodeToken
  if ($Role -eq 'Node') {
    if (-not (Test-Path (Join-Path $profileHome "profiles/$NodeProfile/cordis.patch.yml"))) { throw "Provision the DSH trial profile in $profileHome first; see the guide." }
    Set-ProcessVar 'SUPERAGENT_NODE_TRIAL_M4' '1'
    Set-ProcessVar 'SUPERAGENT_NODE_MODEL_PROVIDER' $ProviderId
    Set-ProcessVar 'SUPERAGENT_NODE_MODEL' 'MiniMax-M4'
    Set-ProcessVar 'SUPERAGENT_NODE_HOST' '127.0.0.1'
    Set-ProcessVar 'SUPERAGENT_NODE_PORT' ([string]$NodePort)
    Set-ProcessVar 'SUPERAGENT_CONTROL_URL' $controlUrl
    Set-ProcessVar 'DSH_HOME' $profileHome
    Set-ProcessVar 'DSH_AGENTS_HOME' (Join-Path $TrialRoot 'agents')
    Set-ProcessVar 'DSH_TELEMETRY_DISABLED' '1'
    $key = Read-LocalSecret 'M Plan key for the DSH trial provider (profile apiKeyEnv=TRIAL_MINIMAX_KEY)'
    if ([string]::IsNullOrWhiteSpace($key)) {throw 'Missing provider key.'}
    Set-ProcessVar 'TRIAL_MINIMAX_KEY' $key
    & dsh --profile $NodeProfile
  } else {
    $origin = Get-HttpsUrl $PhoneOrigin $true
    $endpoint = Get-HttpsUrl $M4Endpoint $false
    $pairingFile = Join-Path $TrialRoot 'control/android-pairing.dpapi'
    $saved = Test-Path -LiteralPath $pairingFile -PathType Leaf
    if ($RotatePhoneToken) {
      # Check ONLY the local trial Control port, not the user's other sockets.
      $probe = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,$ControlPort)
      try { $probe.ExclusiveAddressUse = $true; $probe.Start() }
      catch { throw 'Stop Control before rotating its Android bearer; its loopback port must be available.' }
      finally { $probe.Stop() }
    }
    $phone = $null
    if ($saved -and !$RotatePhoneToken) {
      $phone = Read-PhonePairing $pairingFile $origin 'trial-phone'
    } elseif ($RotatePhoneToken -or $LegacyPhoneToken) {
      if ($RotatePhoneToken) { Write-Host 'Rotating the Android bearer: update the phone after restarting Control.' }
      else { Write-Host 'Initial phone pairing: this bearer will be sealed for this Windows user and trial origin.' }
      $phone = Read-LocalSecret 'Trial ANDROID token (match the existing phone, or provision once)'
      if ($RotatePhoneToken -and $saved) {
        # An unreadable/corrupt or deliberately changed-scope record can be explicitly replaced.
        $prior = try { Read-PhonePairing $pairingFile $origin 'trial-phone' } catch { $null }
        if ($null -ne $prior -and $prior -ceq $phone) { throw 'Rotation requires a new Android bearer, not the current one.' }
      }
    }
    $operator = Read-LocalSecret 'Trial Console OPERATOR token (Windows only)'
    if ($operator.Length -lt 24 -or $operator -eq $nodeToken) {throw 'Use distinct strong Windows node and operator tokens.'}
    if ($null -ne $phone -and ($phone.Length -lt 24 -or $phone -eq $operator -or $phone -eq $nodeToken)) {throw 'Use a distinct Android token.'}
    $key = Read-LocalSecret "M Plan key for the tool-free reader at $endpoint"
    if ([string]::IsNullOrWhiteSpace($key)) {throw 'Missing provider key.'}
    if ($null -ne $phone -and (!$saved -or $RotatePhoneToken)) {
      Write-PhonePairing $pairingFile $origin 'trial-phone' $phone -Replace:$saved
    }
    Set-ProcessVar 'SUPERAGENT_PHONE_TRIAL' '1'
    if ($null -ne $phone) { Set-ProcessVar 'SUPERAGENT_TRIAL_LIVE_PHONE_PAIRING' '1' }
    Set-ProcessVar 'SUPERAGENT_TRIAL_CODE_PAIRING' '1'
    if (!$PhoneTlsCertificate) { $PhoneTlsCertificate = Join-Path $TrialRoot 'control/phone-tls-leaf.pem' }
    if (Test-Path -LiteralPath $PhoneTlsCertificate -PathType Leaf) {
      Set-ProcessVar 'SUPERAGENT_PHONE_TLS_CERT_FILE' (Resolve-Path -LiteralPath $PhoneTlsCertificate).Path
    } elseif ($PSBoundParameters.ContainsKey('PhoneTlsCertificate')) {
      throw 'The specified HTTPS leaf certificate file does not exist.'
    }
    Set-ProcessVar 'SUPERAGENT_PHONE_ORIGIN' $origin
    Set-ProcessVar 'SUPERAGENT_PHONE_M4_URL' $endpoint
    Set-ProcessVar 'SUPERAGENT_PHONE_DSH_PROVIDER' $ProviderId
    Set-ProcessVar 'SUPERAGENT_PHONE_M4_KEY' $key
    Set-ProcessVar 'SUPERAGENT_CONTROL_TOKEN' $operator
    Set-ProcessVar 'SUPERAGENT_CONTROL_HOST' '127.0.0.1'
    Set-ProcessVar 'SUPERAGENT_CONTROL_PORT' ([string]$ControlPort)
    Set-ProcessVar 'SUPERAGENT_CONTROL_DB' (Join-Path $TrialRoot 'control/control.sqlite')
    $nodes = @(@{nodeId='trial-win';backendId='dsh';isPrimary=$true;url=$nodeUrl;token=$nodeToken})
    if ($null -ne $phone) { $nodes += @{nodeId='trial-phone';backendId='android-native';kind='android';isPrimary=$false;token=$phone} }
    Set-ProcessVar 'SUPERAGENT_NODES' (ConvertTo-Json -Compress -InputObject $nodes)
    Set-ProcessVar 'SUPERAGENT_MEMORY_MAINTENANCE' 'off'
    Set-ProcessVar 'SUPERAGENT_SCHEDULER_TICK_MS' '0'
    Write-Host "Console: $controlUrl/console | Phone: $origin | New phones: open Nodes in the local console to approve pairing"
    & node (Join-Path $repo 'lib/control.js')
  }
  if ($LASTEXITCODE -ne 0) {throw "Trial $Role exited with code $LASTEXITCODE."}
} finally {
  foreach ($n in $changed.Keys) { [Environment]::SetEnvironmentVariable($n,$changed[$n],'Process') }
}
