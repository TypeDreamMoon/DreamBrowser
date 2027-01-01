using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;
using System.Text.Json;

namespace DreamBrowser;

internal sealed record SpeechAsset(string Url, string Name, long Length, string Sha256);
internal sealed record SpeechDefinition(string Directory, SpeechAsset Runtime, SpeechAsset Model,
    Dictionary<string,string> Files);

internal static class SpeechBundle
{
    public static readonly SpeechDefinition Definition = Load();
    public static long Total => Definition.Runtime.Length + Definition.Model.Length;
    private static SpeechDefinition Load()
    {
        using var source = typeof(SpeechBundle).Assembly.GetManifestResourceStream("DreamBrowser.Speech")!;
        return JsonSerializer.Deserialize<SpeechDefinition>(source,
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;
    }
    private static MediaError Corrupt() => new("SPEECH_INTEGRITY", "语音组件校验失败。已停止安装，请检查网络后重试。");
    private static MediaError Occupied() => new("SPEECH_DIRECTORY_OCCUPIED",
        "目标目录已存在且不是完整的语音组件。为保留原文件，请换一个安装位置。");

    private static async Task<bool> Matches(string file, string digest, CancellationToken token)
    {
        var info = new FileInfo(file);
        if (!info.Exists || (info.Attributes & FileAttributes.ReparsePoint) != 0) return false;
        await using var stream = new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read, 131072,
            FileOptions.Asynchronous | FileOptions.SequentialScan);
        return string.Equals(Convert.ToHexString(await SHA256.HashDataAsync(stream, token)), digest,
            StringComparison.OrdinalIgnoreCase);
    }

    public static async Task<bool> Installed(string folder, CancellationToken token)
    {
        MediaPaths.Check(folder);
        if (!Directory.Exists(folder)) return false;
        var expected = Definition.Files;
        if (Directory.EnumerateFileSystemEntries(folder).Take(expected.Count + 2).Count() != expected.Count + 1)
            throw Occupied();
        foreach (var (name, hash) in expected)
            if (!await Matches(Path.Combine(folder, name), hash, token)) throw Occupied();
        var model = Path.Combine(folder, Definition.Model.Name);
        if (!await Matches(model, Definition.Model.Sha256, token)) throw Occupied();
        return true;
    }

    // Never forward cookies or system credentials to the component distributors.
    private static async Task<HttpResponseMessage> Fetch(HttpClient client, string source, CancellationToken token)
    {
        var url = new Uri(source);
        for (var n = 0; n <= 8; n++)
        {
            if (url.Scheme != Uri.UriSchemeHttps || url.UserInfo.Length != 0) throw Corrupt();
            var response = await client.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, token);
            if (response.StatusCode == HttpStatusCode.OK) return response;
            using (response)
            {
                if ((int)response.StatusCode is not (301 or 302 or 303 or 307 or 308) ||
                    response.Headers.Location is not Uri next) throw new HttpRequestException();
                url = new Uri(url, next);
            }
        }
        throw new HttpRequestException();
    }

    private static async Task Acquire(HttpClient client, SpeechAsset file, string stage, string? cache, long previous,
        Func<long,Task> report, CancellationToken token)
    {
        using var response = cache is null ? await Fetch(client, file.Url, token) : null;
        await using Stream input = response is null
            ? File.OpenRead(Path.Combine(cache!, file.Name))
            : await response.Content.ReadAsStreamAsync(token);
        var output = Path.Combine(stage, file.Name);
        await using var stream = new FileStream(output, FileMode.CreateNew, FileAccess.Write, FileShare.None,
            131072, FileOptions.Asynchronous | FileOptions.SequentialScan);
        using var digest = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        long size = 0, next = 0;
        var buffer = new byte[131072];
        while (true)
        {
            var n = await input.ReadAsync(buffer, token);
            if (n == 0) break;
            size += n;
            if (size > file.Length) throw Corrupt();
            digest.AppendData(buffer, 0, n);
            await stream.WriteAsync(buffer.AsMemory(0, n), token);
            if (size >= next || size == file.Length)
            {
                next = size + 1024 * 1024;
                await report(previous + size);
            }
        }
        if (size != file.Length ||
            !string.Equals(Convert.ToHexString(digest.GetHashAndReset()), file.Sha256, StringComparison.OrdinalIgnoreCase))
            throw Corrupt();
    }

    public static async Task Install(string folder, string? cache, Func<long,Task> report, CancellationToken token)
    {
        if (await Installed(folder, token)) return;
        var parent = Path.GetDirectoryName(folder)!;
        MediaPaths.Check(parent, create: true);
        if (new DriveInfo(Path.GetPathRoot(folder)!).AvailableFreeSpace < Total + 32 * 1024 * 1024)
            throw new MediaError("SPEECH_DISK_SPACE", "模型安装位置可用空间不足，请至少留出 240 MB。");
        // One writer across profiles. A fresh staging folder is never used as
        // the runtime. Publish by a same-volume rename only after verification.
        using var owner = LockTarget(folder);
        if (await Installed(folder, token)) return;
        var stage = Path.Combine(parent, ".dreambrowser-speech-" + Guid.NewGuid().ToString("N"));
        MediaPaths.Check(stage, create: true);
        try
        {
            using var client = new HttpClient(new HttpClientHandler
            {
                UseCookies = false, UseDefaultCredentials = false, AllowAutoRedirect = false
            }) { Timeout = TimeSpan.FromSeconds(75) };
            await Acquire(client, Definition.Runtime, stage, cache, 0, report, token);
            var zipFile = Path.Combine(stage, Definition.Runtime.Name);
            using (var zip = ZipFile.OpenRead(zipFile))
            {
                foreach (var name in Definition.Files.Keys)
                {
                    token.ThrowIfCancellationRequested();
                    var entry = zip.GetEntry("Release/" + name) ?? throw Corrupt();
                    entry.ExtractToFile(Path.Combine(stage, name), false);
                }
            }
            File.Delete(zipFile);
            await Acquire(client, Definition.Model, stage, cache, Definition.Runtime.Length, report, token);
            if (!await Installed(stage, token)) throw Corrupt();
            token.ThrowIfCancellationRequested();
            MediaPaths.Check(parent);
            Directory.Move(stage, folder);
        }
        finally
        {
            // Never walk or delete a user-selected directory.
            if (Directory.Exists(stage))
            {
                MediaPaths.Check(stage);
                foreach (var name in Definition.Files.Keys.Append(Definition.Model.Name).Append(Definition.Runtime.Name))
                    File.Delete(Path.Combine(stage, name));
                Directory.Delete(stage, false);
            }
        }
    }

    private static FileStream LockTarget(string folder)
    {
        try { return new FileStream(folder + ".installing", FileMode.CreateNew, FileAccess.Write,
            FileShare.None, 4096, FileOptions.DeleteOnClose); }
        catch (IOException) { throw new MediaError("SPEECH_BUSY", "该位置正在安装或已被占用，请稍后重新检查。"); }
    }
}
