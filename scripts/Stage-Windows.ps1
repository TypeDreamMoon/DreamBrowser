#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Path $PSScriptRoot -Parent
$dist = Join-Path $root 'dist'
$target = [IO.Path]::GetFullPath($Destination, $PWD.Path)
if (Test-Path -LiteralPath $target) { throw "请选择未使用的目录 $target" }
$files = @(
    'DreamBrowser.ps1', 'doctor.mjs', 'server.mjs', 'THIRD-PARTY-NOTICES.txt',
    'extension\manifest.json', 'extension\worker.js', 'extension\panel.html',
    'extension\panel.js', 'extension\panel.css', 'extension\icon-16.png',
    'extension\icon-32.png', 'extension\icon-48.png', 'extension\icon-128.png',
    'native\com.dreambrowser.host.json', 'native\DreamBrowser.Host.exe',
    'native\DreamBrowser.Host.dll', 'native\DreamBrowser.Host.deps.json',
    'native\DreamBrowser.Host.runtimeconfig.json'
)
foreach ($file in $files) {
    if (-not (Test-Path -LiteralPath (Join-Path $dist $file) -PathType Leaf)) { throw "缺少构建产物 $file" }
}
foreach ($dir in @($target,(Join-Path $target 'extension'),(Join-Path $target 'native'))) {
    New-Item -ItemType Directory -Path $dir | Out-Null
}
foreach ($file in $files) {
    Copy-Item -LiteralPath (Join-Path $dist $file) -Destination (Join-Path $target $file)
}
if (Test-Path -LiteralPath (Join-Path $root 'docs\使用指南.md')) {
    Copy-Item -LiteralPath (Join-Path $root 'docs\使用指南.md') -Destination (Join-Path $target '使用指南.md')
}
& (Join-Path $target 'DreamBrowser.ps1') -Action Check
