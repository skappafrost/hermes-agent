# Repair Hermes' bundled-git tool dir after an elevated writer left files owned by
# BUILTIN\Administrators with a PROTECTED DACL and no ACE for the standard logon token
# (SDDL ...D:PAI(A;;FA;;;OW)(A;;FA;;;SY)(A;;FA;;;BA)). Such files cannot be opened for read
# or executed by the account the app normally runs as, so every non-elevated `git` shell-out
# dies ("error launching git: Access is denied", exit 1) and `hermes update --check` reports
# "No published stable release could be verified".
# Fix = icacls /reset (drop the explicit protected DACL so each file inherits the parent
# dir's DACL, which already grants the user FullControl). Nothing is deleted. An additive
# /grant does NOT work here because the child DACLs are marked protected.
# Backs up every DACL first with `icacls /save`; restore with `icacls <dir> /restore <bak>`.
# Run once, elevated.
param(
  [string]$HermesHome = "$env:LOCALAPPDATA\hermes",
  [string]$Log = "$env:TEMP\hermes-tool-acl-repair.log"
)
$ErrorActionPreference = 'Continue'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$stamp = Get-Date -Format 'yyyyMMddTHHmmss'
$lines = @("START $stamp  user=$($id.Name)  elevated=$elevated")
if (-not $elevated) {
  $lines += 'ABORT - damaged DACLs deny WRITE_DAC to the standard token; run elevated.'
  $lines | Set-Content -LiteralPath $Log -Encoding ascii
  exit 2
}

$targets = @()
foreach ($gitDir in (Get-ChildItem -LiteralPath (Join-Path $HermesHome 'tools') -Directory -Filter 'git-*')) {
  foreach ($rel in @('mingw64\bin', 'mingw64\libexec\git-core')) {
    $p = Join-Path $gitDir.FullName $rel
    if (Test-Path -LiteralPath $p) { $targets += $p }
  }
}
$lines += "TARGETS $($targets.Count)"

foreach ($d in $targets) {
  $leaf = Split-Path $d -Leaf
  $bak = Join-Path $env:TEMP ("hermes-git-acl-backup-$leaf-$stamp.bak")
  $save = & icacls $d /save $bak /t /l 2>&1
  $lines += "SAVE $leaf rc=$LASTEXITCODE bak=$bak bytes=" + (Get-Item -LiteralPath $bak -ErrorAction SilentlyContinue).Length
  $reset = & icacls $d /reset /t /c /l 2>&1
  $lines += "RESET $leaf rc=$LASTEXITCODE"
  foreach ($o in $reset) {
    $t = "$o"
    if ($t -match 'Successfully processed|failures|Access is denied') { $lines += '   ' + $t }
  }
}
$lines += "END $(Get-Date -Format 's')"
$lines | Set-Content -LiteralPath $Log -Encoding ascii
exit 0
