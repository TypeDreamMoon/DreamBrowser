#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param(
    [ValidateSet('Check', 'Register', 'Unregister', 'Doctor', 'Config', 'InstallSpeech')]
    [string]$Action = 'Check',
    [string]$SpeechCache
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw '此版本仅支持 Windows。' }

$hostName = 'com.dreambrowser.host'
$extensionId = 'emdbboikiimgggfpbbcmdmboaedoamgb'
$keyPath = "Software\Google\Chrome\NativeMessagingHosts\$hostName"
$manifestPath = Join-Path $PSScriptRoot "native\$hostName.json"
$binary = Join-Path $PSScriptRoot 'native\DreamBrowser.Host.exe'
$server = Join-Path $PSScriptRoot 'server.mjs'
$extension = Join-Path $PSScriptRoot 'extension'
if ($PSScriptRoot.StartsWith('\\')) { throw '请先解压到本地磁盘的固定目录。' }

function Get-DreamRegistration {
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($keyPath)
    if ($null -eq $key) { return }
    try {
        [pscustomobject]@{
            Matches = [string]::Equals($key.GetValue(''), $manifestPath, [StringComparison]::OrdinalIgnoreCase)
            HasExtra = ($key.ValueCount -gt 1 -or $key.SubKeyCount -gt 0)
        }
    } finally { $key.Dispose() }
}

$registration = Get-DreamRegistration
if ($Action -eq 'Unregister') {
    if (-not $registration) { Write-Output '未注册，无需操作。'; return }
    if (-not $registration.Matches -or $registration.HasExtra) {
        throw '注册内容不属于此目录或包含额外项目。已保留原有设置。'
    }
    if ($PSCmdlet.ShouldProcess("HKCU\$keyPath", '移除此目录的 Chrome 宿主注册')) {
        [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey($keyPath, $false)
        if (Get-DreamRegistration) { throw '未能移除注册。' }
        Write-Output '已移除本目录的 DreamBrowser 宿主注册。扩展、MCP 客户端与研究资料未改动。'
    }
    return
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$nodeVersion = & $node -p 'process.versions.node'
if ($LASTEXITCODE -ne 0 -or [version]$nodeVersion -lt [version]'22.16.0') { throw '需要 Node.js 22.16 或更高版本。' }
if ($Action -eq 'Config') {
    @{mcpServers = @{dreambrowser = @{command = $node; args = @($server)}}} | ConvertTo-Json -Depth 6
    return
}

$dotnet = (Get-Command dotnet.exe -ErrorAction Stop).Source
$runtimes = & $dotnet --list-runtimes
if ($LASTEXITCODE -ne 0 -or -not ($runtimes -match '^Microsoft\.NETCore\.App 8\.0\.')) { throw '需要 .NET 8 x64 运行时。' }
foreach ($file in @($manifestPath, $binary, $server, (Join-Path $PSScriptRoot 'doctor.mjs'),
    (Join-Path $extension 'worker.js'), (Join-Path $extension 'panel.html'))) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "缺少程序文件 $file" }
}
$manifest = Get-Content -LiteralPath $manifestPath -Encoding utf8 -Raw | ConvertFrom-Json
$mv3 = Get-Content -LiteralPath (Join-Path $extension 'manifest.json') -Encoding utf8 -Raw | ConvertFrom-Json
$publicKey = [Convert]::FromBase64String($mv3.key)
$digest = [System.Security.Cryptography.SHA256]::HashData($publicKey)
$calculated = -join ([Convert]::ToHexString($digest).Substring(0,32).ToCharArray() | ForEach-Object {
    [char](97 + [Convert]::ToInt32([string]$_, 16))
})
if ($calculated -cne $extensionId -or $mv3.manifest_version -ne 3 -or
    ($mv3.host_permissions -join ',') -cne 'https://*/*,http://*/*' -or
    $manifest.name -cne $hostName -or $manifest.type -cne 'stdio' -or
    @($manifest.allowed_origins).Count -ne 1 -or $manifest.allowed_origins[0] -cne "chrome-extension://$extensionId/" -or
    [IO.Path]::GetFullPath($manifest.path, [IO.Path]::GetDirectoryName($manifestPath)) -ine $binary) {
    throw '扩展 ID 或宿主清单不匹配。请使用同一份完整的正式包。'
}
if ($Action -eq 'InstallSpeech') {
    $destination = Join-Path $PSScriptRoot 'speech'
    if (Test-Path -LiteralPath $destination) { throw '已存在 speech 目录，未覆盖。可直接运行 Doctor 检查。' }
    if (-not $PSCmdlet.ShouldProcess($destination, '获取并校验 whisper.cpp x64 和多语言 small 模型')) { return }
    $stage = Join-Path $PSScriptRoot ('.speech-' + [guid]::NewGuid().ToString('N'))
    $archive = 'whisper-bin-x64.zip'
    $model = 'ggml-small-q5_1.bin'
    $files = @(
        @{ Name=$archive; Hash='ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b'
           Uri="https://github.com/ggml-org/whisper.cpp/releases/download/b5907/$archive" },
        @{ Name=$model; Hash='ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb'
           Uri="https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/$model" }
    )
    $created = [Collections.Generic.List[string]]::new()
    New-Item -ItemType Directory -Path $stage | Out-Null
    try {
        foreach ($file in $files) {
            $path = Join-Path $stage $file.Name
            $created.Add($path)
            if ($SpeechCache) {
                Copy-Item -LiteralPath (Join-Path $SpeechCache $file.Name) -Destination $path
            } else {
                Write-Output "正在下载 $($file.Name)"
                Invoke-WebRequest -Uri $file.Uri -OutFile $path -MaximumRedirection 8
            }
            if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash -ine $file.Hash) {
                throw "SHA-256 校验失败，未安装 $($file.Name)"
            }
        }
        $zipFile = Join-Path $stage $archive
        $zip = [IO.Compression.ZipFile]::OpenRead($zipFile)
        try {
            foreach ($entry in $zip.Entries) {
                if ($entry.FullName -cnotmatch '^Release/(?:whisper-cli\.exe|whisper\.dll|ggml(?:-base|-cpu-[a-z0-9]+)?\.dll)$') { continue }
                $path = Join-Path $stage $entry.Name
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $path, $false)
                $created.Add($path)
            }
        } finally { $zip.Dispose() }
        foreach ($name in @('whisper-cli.exe','whisper.dll','ggml.dll','ggml-base.dll','ggml-cpu-x64.dll')) {
            if (-not (Test-Path -LiteralPath (Join-Path $stage $name) -PathType Leaf)) { throw '语音组件不完整。' }
        }
        Remove-Item -LiteralPath $zipFile
        # A same-directory rename fails if another installer has already published its files.
        [IO.Directory]::Move($stage, $destination)
        Write-Output '已安装本地语音组件。仅启用转录的任务会运行本机模型。'
    } finally {
        if (Test-Path -LiteralPath $stage -PathType Container) {
            foreach ($path in $created) {
                if (Test-Path -LiteralPath $path -PathType Leaf) { Remove-Item -LiteralPath $path }
            }
            [IO.Directory]::Delete($stage, $false)
        }
    }
    return
}
if ($Action -eq 'Register') {
    if ($registration -and -not $registration.Matches) {
        throw '已有同名宿主指向其他位置，未覆盖。请先从旧目录注销。'
    }
    if (-not $registration -and $PSCmdlet.ShouldProcess("HKCU\$keyPath", '注册当前用户的 DreamBrowser 宿主')) {
        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($keyPath)
        try {
            if ($key.ValueCount -or $key.SubKeyCount) { throw '注册位置已有其他内容，停止写入。' }
            $key.SetValue('', $manifestPath, [Microsoft.Win32.RegistryValueKind]::String)
        } finally { $key.Dispose() }
        $registration = Get-DreamRegistration
        if (-not $registration.Matches) { throw '注册后校验未通过。' }
    }
}
Write-Output "DreamBrowser $($mv3.version) · Node $nodeVersion · .NET 8"
Write-Output "扩展目录    $extension"
Write-Output "扩展 ID     $extensionId"
Write-Output "MCP 命令    $node"
Write-Output "MCP 参数    $server"
if ($registration.Matches) { Write-Output '本目录的 Chrome 宿主已注册。' }
elseif ($registration) { Write-Output '同名宿主已指向其他目录，未做修改。' }
else { Write-Output '本目录尚未注册 Chrome 宿主。' }
if ($Action -eq 'Doctor') {
    & $node (Join-Path $PSScriptRoot 'doctor.mjs')
    if ($LASTEXITCODE -ne 0) { throw "诊断未完成，退出码 $LASTEXITCODE。" }
}
