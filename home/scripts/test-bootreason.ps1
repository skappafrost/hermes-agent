# Regression test for the dep-failure branch in hermes-expose.ps1.
# Extracts the REAL BootReason body from the launcher and runs it against fixtures, so the
# branch cannot silently stop matching the wording Hermes prints.
$ErrorActionPreference = 'Stop'
$root = 'C:\Users\Ha Trung\AppData\Local\hermes'
$src = Get-Content -Raw (Join-Path $root 'scripts\hermes-expose.ps1')
$m = [regex]::Match($src, '(?s)function BootReason.*?\r?\n\}')
if (-not $m.Success) { throw 'BootReason not found in launcher' }
Invoke-Expression $m.Value

$tmp = Join-Path $env:TEMP ('brtest-' + (Get-Random))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
    @(
        'Your settings file has a formatting error at line 1096.',
        'The dashboard can''t start: its web-server packages (fastapi, uvicorn) are missing from this install.',
        'Run `hermes pm install` to prepare the declared dependencies.',
        'If an installed dependency is damaged, run `hermes pm repair`, then restart Hermes.',
        'Details: No module named ''pydantic_core._pydantic_core''',
        'EXITCODE=1'
    ) | Set-Content -Path (Join-Path $tmp 'dep-fail.err') -Encoding ascii
    'Dashboard binding to 0.0.0.0 with auth gate enabled. Providers: basic' |
        Add-Content -Path (Join-Path $tmp 'other-fail.err') -Encoding ascii
    'Port 9119 already in use by another backend (exit 78 EX_CONFIG)' |
        Add-Content -Path (Join-Path $tmp 'other-fail.err') -Encoding ascii
    'no listening sockets at all' | Set-Content -Path (Join-Path $tmp 'empty-note.err') -Encoding ascii

    $rx = 'missing from this install|install out of sync|No module named|pm repair'
    $cases = @(
        @{ f = 'dep-fail.err';   want = $true },
        @{ f = 'other-fail.err'; want = $false },
        @{ f = 'empty-note.err'; want = $false }
    )
    $fail = 0
    foreach ($c in $cases) {
        $bootErr = Join-Path $tmp $c.f
        $bootOut = Join-Path $tmp 'absent.out'
        $why = BootReason
        $got = ($why -match $rx)
        if ($got -ne $c.want) { $fail++ }
        '{0}  {1,-16} matched={2,-5} want={3}' -f $(if ($got -eq $c.want) { 'PASS' } else { 'FAIL' }), $c.f, $got, $c.want
    }
    if ($fail -gt 0) { throw "$fail case(s) failed" }
    'ALL-BOOTREASON-CASES-PASS'
} finally {
    Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
}
