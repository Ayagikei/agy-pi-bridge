$ErrorActionPreference = 'Stop'
$forward = $args
$candidates = @((Get-Command node -CommandType Application -ErrorAction SilentlyContinue).Source)
$base = if ($env:ANTIGRAVITY_USER_DATA_DIR) { $env:ANTIGRAVITY_USER_DATA_DIR } else { Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'Antigravity' }
$candidates += (Join-Path $base 'bin/agy-node.cmd'), (Join-Path $base 'bin/agy-node.exe')
foreach ($runtime in $candidates) {
    if (!$runtime -or !(Test-Path -LiteralPath $runtime)) { continue }
    $major = & $runtime -p "process.versions.node.split('.')[0]"
    if ($LASTEXITCODE -eq 0 -and [int]$major -ge 22) {
        & $runtime (Join-Path $PSScriptRoot 'scripts/uninstall.mjs') @forward
        exit $LASTEXITCODE
    }
}
throw 'Node.js 22+ or Antigravity agy-node is required.'
