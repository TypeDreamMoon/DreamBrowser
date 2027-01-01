using System.Text.Json;

namespace DreamBrowser;

// A setup port starts with a different first packet from a profile session.
// It has no named pipe, no page access and no arbitrary download or launch verb.
internal static class MediaSetup
{
    private static Task Reply(Stream output, object payload) =>
        Wire.Write(output, JsonSerializer.SerializeToUtf8Bytes(payload), CancellationToken.None);

    private static async Task WatchCancel(Stream input, CancellationTokenSource stop)
    {
        try { await Wire.Read(input, 256, CancellationToken.None); }
        catch (Exception) { /* Closing the port also cancels. */ }
        try { stop.Cancel(); } catch (ObjectDisposedException) { }
    }

    private static MediaError Explain(Exception error) => error switch
    {
        MediaError known => known,
        OperationCanceledException => new("SPEECH_CANCELLED", "下载已取消或超时，未启用语音转录。"),
        HttpRequestException => new("SPEECH_DOWNLOAD_FAILED", "无法获取语音组件，请检查网络后重试。"),
        UnauthorizedAccessException => new("MEDIA_ACCESS", "没有目录访问权限，请选择可写的本地目录。"),
        _ => new("MEDIA_SETUP_FAILED", "无法访问该位置或安装组件，请检查路径、网络和磁盘空间。")
    };

    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    public static async Task Run(JsonElement message, Stream input, Stream output)
    {
        try
        {
            if (message.GetProperty("version").GetRawText() != "1" ||
                message.GetProperty("action").GetString() is not string action)
                throw new InvalidDataException();
            if (action == "locations")
            {
                if (!Wire.HasKeys(message, "kind", "version", "action", "exportDir", "inboxDir") ||
                    message.GetProperty("exportDir").GetString() is not string export ||
                    message.GetProperty("inboxDir").GetString() is not string inbox)
                    throw new InvalidDataException();
                var exportDir = MediaPaths.Normalize(export);
                var inboxDir = MediaPaths.Normalize(inbox);
                if (inboxDir.Length > 0 && !Directory.Exists(inboxDir))
                    throw new MediaError("VIDEO_INBOX_MISSING", "请选择已经存在的视频收件箱。");
                await Reply(output, new { ok = true, exportDir, inboxDir });
                return;
            }
            if (!Wire.HasKeys(message, "kind", "version", "action", "cacheDir", "modelDir") ||
                message.GetProperty("cacheDir").GetString() is not string cache ||
                message.GetProperty("modelDir").GetString() is not string model)
                throw new InvalidDataException();
            if (action is "pickCache" or "pickModel" or "pickExport" or "pickInbox")
            {
                var path = await MediaPaths.Pick(action);
                await Reply(output, new { ok = true, path });
                return;
            }
            if (action is not ("inspect" or "install")) throw new InvalidDataException();
            var cacheDir = MediaPaths.Normalize(cache);
            var modelDir = MediaPaths.Normalize(model);
            var target = MediaPaths.Speech(modelDir);
            if (cacheDir.Length != 0 && (cacheDir + "\\").StartsWith(target + "\\", StringComparison.OrdinalIgnoreCase))
                throw new MediaError("MEDIA_DIRECTORY_OVERLAP", "请将视频缓存放在模型文件夹以外。");
            using var stop = new CancellationTokenSource(TimeSpan.FromMinutes(20));
            var installed = false;
            string? problem = null;
            if (action == "install")
            {
                _ = Task.Run(() => WatchCancel(input, stop));
                await SpeechBundle.Install(target, null, bytes =>
                    Reply(output, new { kind = "progress", bytes, total = SpeechBundle.Total }), stop.Token);
                installed = true;
            }
            else
            {
                try { installed = await SpeechBundle.Installed(target, stop.Token); }
                catch (MediaError error) when (error.Code == "SPEECH_DIRECTORY_OCCUPIED") { problem = error.Message; }
            }
            await Reply(output, new { ok = true, cacheDir, modelDir, target, installed, problem });
        }
        catch (Exception failure)
        {
            var error = Explain(failure);
            await Reply(output, new { ok = false, code = error.Code, message = error.Message });
        }
    }

    // Explicit local PowerShell action, independent of the browser and MCP.
    public static async Task<int> InstallLocal(string modelParent, string cache)
    {
        await using var output = new StreamWriter(Console.OpenStandardOutput(), new System.Text.UTF8Encoding(false));
        try
        {
            using var stop = new CancellationTokenSource(TimeSpan.FromMinutes(20));
            var folder = MediaPaths.Speech(MediaPaths.Normalize(modelParent));
            await SpeechBundle.Install(folder, cache.Length == 0 ? null : MediaPaths.Normalize(cache),
                _ => Task.CompletedTask, stop.Token);
            await output.WriteLineAsync("已校验本地语音组件，位置为 " + folder);
            return 0;
        }
        catch (Exception failure)
        {
            var error = Explain(failure);
            await output.WriteLineAsync(error.Code + " " + error.Message);
            return 1;
        }
    }
}
