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
New-Item -ItemType Directory -Path $assets | Out-Null
& (Join-Path $PSScriptRoot 'Stage-Windows.ps1') -Destination $stage
$manifest = Get-Content -LiteralPath (Join-Path $stage 'extension/manifest.json') -Raw -Encoding utf8 | ConvertFrom-Json
if ($manifest.version -cne $version) { throw 'Stale extension build. Rebuild before packaging.' }
$files = @(Get-ChildItem -LiteralPath $stage -File -Recurse)
if ($files.Count -ne 19 -or -not (Test-Path -LiteralPath (Join-Path $stage '使用指南.md') -PathType Leaf)) {
    throw 'Unexpected Windows package contents.'
}

function New-VerifiedPackage([string]$Source, [string]$Kind, [bool]$IncludeDirectory) {
    $filename = "DreamBrowser-$version-$Kind.zip"
    $zip = Join-Path $assets $filename
    $base = if ($IncludeDirectory) { Split-Path -Path $Source -Parent } else { $Source }
    $expected = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($file in Get-ChildItem -LiteralPath $Source -Recurse -File -Force) {
        $relative = [IO.Path]::GetRelativePath($base, $file.FullName).Replace('\','/')
        $expected.Add($relative, (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash)
    }
    if ($Kind -eq 'chrome') {
        # The ZIP itself must be the extension root. Never ship the desktop host
        # or the isolated test worker in this archive.
        $names = @('manifest.json','worker.js','panel.html','panel.css','panel.js',
                   'icon-16.png','icon-32.png','icon-48.png','icon-128.png')
        if (Compare-Object -ReferenceObject $names -DifferenceObject @($expected.Keys) -CaseSensitive) {
            throw 'Only the release extension files are allowed in the Chrome ZIP.'
        }
        if (Select-String -LiteralPath (Join-Path $Source 'worker.js') -Pattern 'dreamTest' -Encoding utf8 -Quiet) {
            throw 'Unexpected test entry point in Chrome ZIP.'
        }
    }
    [IO.Compression.ZipFile]::CreateFromDirectory($Source, $zip, [IO.Compression.CompressionLevel]::Optimal,
        $IncludeDirectory, [Text.Encoding]::UTF8)
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        foreach ($entry in $archive.Entries) {
            if (-not $expected.ContainsKey($entry.FullName)) { throw 'Unexpected or duplicate ZIP entry.' }
            $stream = $entry.Open()
            try { $actual = (Get-FileHash -InputStream $stream -Algorithm SHA256).Hash }
            finally { $stream.Dispose() }
            if ($actual -cne $expected[$entry.FullName]) { throw "Content mismatch in $($entry.FullName)" }
            $null = $expected.Remove($entry.FullName)
        }
        if ($expected.Count) { throw 'Incomplete ZIP.' }
        $count = $archive.Entries.Count
    } finally { $archive.Dispose() }
    $hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    "$hash  $filename" | Set-Content -LiteralPath "$zip.sha256" -Encoding utf8
    Write-Output "Verified $count files in $filename. SHA256 $hash"
}

New-VerifiedPackage -Source $stage -Kind 'win-x64' -IncludeDirectory $true
New-VerifiedPackage -Source (Join-Path $stage 'extension') -Kind 'chrome' -IncludeDirectory $false
