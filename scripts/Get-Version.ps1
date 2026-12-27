#requires -Version 7.0
[CmdletBinding()]
param([string]$Tag = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Path $PSScriptRoot -Parent
function Read-VersionSource([string]$RelativePath) {
    Get-Content -LiteralPath (Join-Path $root $RelativePath) -Raw -Encoding utf8 | ConvertFrom-Json -AsHashtable
}
$version = (Read-VersionSource 'package.json').version
$lock = Read-VersionSource 'package-lock.json'
$extension = (Read-VersionSource 'extension/manifest.json').version
if ($version -cnotmatch '\A(?:0|[1-9][0-9]{0,4})(?:\.(?:0|[1-9][0-9]{0,4})){2}\z') { throw 'Expected a numeric X.Y.Z version.' }
if ($version -eq '0.0.0' -or ($version.Split('.') | Where-Object { [int]$_ -gt 65535 })) { throw 'Version outside the Chrome range.' }
if ($lock.version -cne $version -or $lock.packages[''].version -cne $version -or $extension -cne $version) {
    throw 'Versions in package.json, package-lock.json and extension/manifest.json must match.'
}
if ($Tag -and $Tag -cne "v$version") { throw "Release tag must match v$version." }
Write-Output $version
