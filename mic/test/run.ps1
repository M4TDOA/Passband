# Checks VST3 and CLAP plugins on real Windows: working, mono, broken and crashing ones.
$ErrorActionPreference = 'Stop'; Set-Location $PSScriptRoot
$hex = -join ([Text.Encoding]::ASCII.GetBytes('PASSBANDTESTPLG') | ForEach-Object { $_.ToString('X2') })
# number, what it is, expected left and right level, expected error
$cases = @(@(0, 'gain', '0.0354', '0.0177', 0), @(1, 'mono', '0.0198', '0.0198', 0), @(2, 'side chain', '0.0354', '0.0177', 0), @(3, 'crash while running', '0.0707', '0.0354', 9), @(4, 'crash at start', '0.0707', '0.0354', 9), @(5, 'hang at start', '0.0707', '0.0354', 0), @(6, 'broken numbers', '0.0000', '0.0000', 0), @(7, 'runaway level', '0.0000', '0.0000', 0), @(8, 'instrument', '0.0707', '0.0354', 8))
$bad = 0
foreach ($f in 'vst3', 'clap') {
  foreach ($c in $cases) {
    $id = if ($f -eq 'vst3') { $hex + $c[0].ToString('X2') } else { "ca.m4tdoa.test$($c[0])" }
    $o = (& .\drive.exe PassbandBridge.dll "$PSScriptRoot\test.$f" $id - 2 1) -join "`n"
    $ok = ([regex]::Matches($o, "L $($c[2]) R $($c[3]) peak \S+ bad 0 error $($c[4]) ").Count -eq 2) -and $o.EndsWith('closed')
    "{0,-5} {1,-20} {2}" -f $f, $c[1], $(if ($ok) { 'ok' } else { $bad++; "FAILED`n$o" })
  }
  $p = Start-Process .\PassbandVst.exe -ArgumentList 'info', "`"$PSScriptRoot\test.$f`"", "list.$f.txt", 'PassbandBridge.dll' -PassThru -Wait
  $n = @(Get-Content "list.$f.txt" | Where-Object { $_ -like 'L|*' }).Count
  if ($p.ExitCode -ne 20 -or $n -ne 9) { $bad++; "$f list FAILED: $($p.ExitCode) $n" } else { "$f list ok" }
}
if ($bad) { throw "$bad failed" }
