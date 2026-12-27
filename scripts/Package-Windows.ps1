#requires -Version 7.0
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Destination, [string]$Tag = '')
$ErrorActionPreference = 'Stop'
if (-not $IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {
    throw 'Packaging requires Windows x64.'
}
$root = Split-Path -Path $PSScriptRoot -Parent
$version = & (Join-Path $PSScriptRoot 'Get-Version.ps1') -Tag $Tag
$target = [IO.Path]::GetFullPath($Destination, $PWD.Path)
if (Test-Path -LiteralPath $target) { throw "Destination already exists: $target" }
$stage = Join-Path $target 'DreamBrowser-Windows'
$assets = Join-Path $target 'assets'
$filename = "DreamBrowser-$version-win-x64.zip"
$zip = Join-Path $assets $filename
New-Item -ItemType Directory -Path $assets | Out-Null
& (Join-Path $PSScriptRoot 'Stage-Windows.ps1') -Destination $stage
$manifest = Get-Content -LiteralPath (Join-Path $stage 'extension/manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json
if ($manifest.version -cne $version) { throw 'Stale extension build. Rebuild before packaging.' }
$files = @(Get-ChildItem -LiteralPath $stage -File -Recurse)
if ($files.Count -ne 19 -or -not (Test-Path -LiteralPath (Join-Path $stage '使用指南.md') -PathType Leaf)) {
    throw 'Unexpected Windows package contents.'
}
[IO.Compression.ZipFile]::CreateFromDirectory($stage, $zip, [IO.Compression.CompressionLevel]::Optimal, $true, [Text.Encoding]::UTF8)
$archive = [IO.Compression.ZipFile]::OpenRead($zip)
try {
    $entries = @($archive.Entries | Where-Object { $_.Name })
    if ($entries.Count -ne $files.Count) { throw 'Incorrect ZIP entry count.' }
    foreach ($entry in $entries) {
        if (-not $entry.FullName.StartsWith('DreamBrowser-Windows/') -or $entry.FullName.Contains('..')) {
            throw 'Unexpected ZIP entry.'
        }
        $stream = $entry.Open()
        try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
        finally { $stream.Dispose() }
        $expected = (Get-FileHash -LiteralPath (Join-Path $target $entry.FullName) -Algorithm SHA256).Hash
        if ($actual -cne $expected) { throw "Content mismatch in $($entry.FullName)" }
    }
} finally { $archive.Dispose() }
$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
"$hash  $filename" | Set-Content -LiteralPath "$zip.sha256" -Encoding utf8
Write-Output "Verified $($files.Count) Windows package entries. SHA256 $hash"
