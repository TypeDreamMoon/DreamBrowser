using System.Text.RegularExpressions;

namespace DreamBrowser;

internal sealed class MediaError(string code, string message) : Exception(message)
{
    public string Code { get; } = code;
}

internal static class MediaPaths
{
    private static MediaError Invalid() => new("INVALID_MEDIA_DIRECTORY",
        "请填写本地磁盘的完整目录，不支持网络位置、目录链接、设备名或相对路径。");

    public static string Normalize(string raw)
    {
        if (raw == "") return "";
        var value = raw.Trim().Replace('/', '\\');
        if (value.Length > 1024 || !Regex.IsMatch(value, @"\A[A-Za-z]:\\") ||
            value.Any(c => char.IsControl(c) || c is '\u202e' or '\u202d')) throw Invalid();
        foreach (var part in value[3..].Split('\\', StringSplitOptions.RemoveEmptyEntries))
        {
            if (part.Length > 255 || part.EndsWith('.') || part.EndsWith(' ') ||
                part.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                Regex.IsMatch(part, @"\A(?:con|prn|aux|nul|clock\$|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(?:\.|\z)",
                    RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)) throw Invalid();
        }
        var result = Path.TrimEndingDirectorySeparator(Path.GetFullPath(value));
        Check(result);
        return result;
    }

    // Check each component before descending. A missing leaf is fine until an
    // explicit download or the first video creates it on the selected volume.
    public static void Check(string path, bool create = false)
    {
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\", StringComparison.Ordinal)) throw Invalid();
        var root = Path.GetPathRoot(path)!;
        var volume = new DriveInfo(root);
        if (volume.DriveType is not (DriveType.Fixed or DriveType.Removable or DriveType.Ram) ||
            !volume.IsReady) throw Invalid();
        var current = root;
        foreach (var part in path[root.Length..].Split('\\', StringSplitOptions.RemoveEmptyEntries))
        {
            current = Path.Combine(current, part);
            var info = new DirectoryInfo(current);
            if ((int)info.Attributes == -1)
            {
                if (!create) return;
                info.Create();
                info.Refresh();
            }
            if (!info.Exists || (info.Attributes & FileAttributes.ReparsePoint) != 0) throw Invalid();
        }
    }

    public static string Speech(string parent) => parent.Length == 0
        ? Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "speech"))
        : Path.Combine(parent, SpeechBundle.Definition.Directory);

    // Called only after the user clicks the matching chooser in the extension.
    // The dialog belongs to a separate, short-lived Native Messaging process.
    [System.Runtime.Versioning.SupportedOSPlatform("windows")]
    public static async Task<string?> Pick(string action)
    {
        var title = action switch
        {
            "pickModel" => "选择语音模型安装位置",
            "pickCache" => "选择视频缓存目录",
            "pickExport" => "选择导出目录",
            "pickInbox" => "选择本地视频收件箱",
            _ => throw Invalid()
        };
        var result = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            try
            {
                dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("Shell.Application", true)!)!;
                dynamic? folder = shell.BrowseForFolder(0, title, 0x51);
                string? path = folder == null ? null : (string)folder.Self.Path;
                result.TrySetResult(path is null ? null : Normalize(path));
            }
            catch (MediaError error) { result.TrySetException(error); }
            catch { result.TrySetException(new MediaError("PICKER_FAILED", "无法打开选择窗口，请直接粘贴本地目录。")); }
        }) { IsBackground = true };
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        return await result.Task;
    }
}
