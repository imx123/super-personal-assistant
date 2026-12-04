# Offline integration smoke for the real launcher (Windows PowerShell 5.1 and PowerShell 7).
# Fresh PowerShell processes share only an isolated test directory. No live node, provider,
# installed app or real credentials are consulted.
[CmdletBinding()]
param([string]$Fixture, [string]$Case)
$ErrorActionPreference='Stop'
if ($Fixture) {
  $global:phonePrompts=0
  function Read-Host([string]$Prompt, [switch]$AsSecureString) {
    $value = switch -Wildcard ($Prompt) {
      '*ANDROID token*' { $global:phonePrompts++; if ($Case -eq 'rotate') {'new-synthetic-phone-0123456789'} else {'old-synthetic-phone-0123456789'}; break }
      '*OPERATOR token*' { 'synthetic-operator-0123456789'; break }
      '*NODE token*' { 'synthetic-win-node-0123456789'; break }
      '*M Plan key*' { 'synthetic-test-provider'; break }
      default { throw 'Unexpected secret prompt.' }
    }
    ConvertTo-SecureString $value -AsPlainText -Force
  }
  $origin = if ($Case -eq 'foreign') {'https://different.invalid'} else {'https://phone.invalid'}
  # Use a currently free local port rather than depending on the user's actual deployment.
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback,0)
  $listener.Start(); try { $port = $listener.LocalEndpoint.Port } finally { $listener.Stop() }
  try {
    & (Join-Path $Fixture 'examples/Start-PhoneTrial.ps1') -Role Control -LegacyPhoneToken:($Case -ne 'native') -ProviderId synthetic -ControlPort $port -PhoneOrigin $origin -TrialRoot (Join-Path $Fixture 'trial') -RotatePhoneToken:($Case -in 'rotate','sameToken')
    if ($Case -in 'corrupt','foreign','sameToken') { throw 'Expected a scoped DPAPI refusal.' }
  } catch {
    if ($Case -eq 'sameToken') {
      if ($_.Exception.Message -notlike 'Rotation requires a new Android bearer*') { throw }
    } elseif ($Case -notin 'corrupt','foreign' -or $_.Exception.Message -notlike 'Saved Android pairing*') { throw }
  }
  $expectedPrompts = if ($Case -in 'first','rotate','sameToken') {1} else {0}
  if ($global:phonePrompts -ne $expectedPrompts) { throw "Unexpected phone prompt count in case $Case." }
  exit 0
}
$root = Join-Path ([IO.Path]::GetTempPath()) ("superagent-phone-pairing-test-"+[Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory((Join-Path $root 'examples'))
[void][IO.Directory]::CreateDirectory((Join-Path $root 'lib'))
$repo = Split-Path $PSScriptRoot -Parent
try {
  foreach ($name in 'Start-PhoneTrial.ps1','PhoneTrialPairing.ps1') {
    Copy-Item -LiteralPath (Join-Path $repo "examples/$name") -Destination (Join-Path $root 'examples')
  }
  # Node only inspects the synthetic launch environment. No port is opened.
  $fixtureJs = @"
const assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path');
const cfg = JSON.parse(process.env.SUPERAGENT_NODES), phone = cfg.find(n => n.nodeId === 'trial-phone');
assert.equal(process.env.SUPERAGENT_TRIAL_CODE_PAIRING,'1');
if (!phone) {
  assert.equal(cfg.length, 1);
  assert.notEqual(process.env.SUPERAGENT_TRIAL_LIVE_PHONE_PAIRING, '1');
  process.exit(0);
}
const log = path.join(__dirname, 'starts'), n = fs.existsSync(log) ? Number(fs.readFileSync(log)) : 0;
assert.equal(phone.token, (n < 2 ? 'old' : 'new')+'-synthetic-phone-0123456789');
assert.equal(process.env.SUPERAGENT_PHONE_ORIGIN, 'https://phone.invalid');
assert.equal(process.env.SUPERAGENT_CONTROL_DB, path.join(__dirname,'..','trial','control','control.sqlite'));
fs.writeFileSync(log, String(n+1));
"@
  [IO.File]::WriteAllText((Join-Path $root 'lib/control.js'),$fixtureJs)
  $exe = (Get-Process -Id $PID).Path
  function Invoke-Case([string]$Name) {
    & $exe -NoLogo -NoProfile -NonInteractive -File $PSCommandPath -Fixture $root -Case $Name
    if ($LASTEXITCODE -ne 0) { throw "Child process failed: $Name." }
  }
  Invoke-Case native
  if (Test-Path -LiteralPath (Join-Path $root 'trial/control/android-pairing.dpapi')) {throw 'Default launcher created a legacy phone token.'}
  Invoke-Case first
  $cache = Join-Path $root 'trial/control/android-pairing.dpapi'
  $bytes = [IO.File]::ReadAllBytes($cache)
  if ([Text.Encoding]::UTF8.GetString($bytes) -match 'synthetic') { throw 'A plaintext marker reached the persisted file.' }
  Invoke-Case restart
  Invoke-Case foreign
  Invoke-Case sameToken
  Invoke-Case rotate
  Invoke-Case restartRotated
  $bytes = [IO.File]::ReadAllBytes($cache); [IO.File]::WriteAllBytes($cache, [byte[]]$bytes[0..([int]($bytes.Length/2))])
  Invoke-Case corrupt
  if ([IO.File]::ReadAllText((Join-Path $root 'lib/starts')) -ne '4') {throw 'Unexpected Control launches.'}
  Write-Output 'PASS: code flow needs no Android token; first legacy pair, fresh process, bound origin, same-token refusal, rotation, rotated restart, corrupt cache; four expected launches.'
} finally {
  # Only paths explicitly created by this test, never recursively remove a supplied directory.
  foreach ($p in 'examples/Start-PhoneTrial.ps1','examples/PhoneTrialPairing.ps1','lib/control.js','lib/starts','trial/control/android-pairing.dpapi') {
    $file = Join-Path $root $p; if ([IO.File]::Exists($file)) {[IO.File]::Delete($file)}
  }
  foreach ($p in 'trial/control','trial','lib','examples') {
    $dir = Join-Path $root $p; if ([IO.Directory]::Exists($dir)) {[IO.Directory]::Delete($dir,$false)}
  }
  [IO.Directory]::Delete($root,$false)
}
