# Run the tool-pairing-guard checks with the packaged Electron runtime.
# Windows Desktop's Electron is a GUI-subsystem executable, so `&` does not
# reliably wait for it; this script starts each check as a redirected child.
#
#   pwsh -File test/run.ps1                # all checks
#   pwsh -File test/run.ps1 -Only check    # one file (check|wiring|trim|fixture|fuzz)

param(
  [ValidateSet('check', 'wiring', 'trim', 'budget', 'fixture', 'fuzz', 'all')]
  [string]$Only = 'all'
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = $env:DSH_NODE_EXECUTABLE
if (-not $runtime) { $runtime = 'D:\Program Files\DSH\DeepSeek Harness.exe' }

$files = @('check', 'wiring', 'trim', 'budget', 'fixture', 'fuzz')
if ($Only -ne 'all') { $files = @($Only) }

$failures = 0
foreach ($name in $files) {
  $path = Join-Path $PSScriptRoot "$name.mjs"
  if (-not (Test-Path -LiteralPath $path)) { Write-Host "skip $name (missing)"; continue }

  Write-Host "==> $name.mjs"
  $start = [System.Diagnostics.ProcessStartInfo]::new($runtime)
  $start.ArgumentList.Add($path)
  $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
  $start.UseShellExecute = $false
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $process = [System.Diagnostics.Process]::Start($start)
  $stderr = $process.StandardError.ReadToEndAsync()
  $stdout = $process.StandardOutput.ReadToEnd()
  $process.WaitForExit()
  [Console]::Out.Write($stdout)
  [Console]::Error.Write($stderr.Result)
  if ($process.ExitCode -ne 0) {
    $failures++
    Write-Host "FAILED $name (exit $($process.ExitCode))"
  } else {
    Write-Host "passed $name"
  }
}

if ($failures -gt 0) { exit 1 }
Write-Host "all checks passed"