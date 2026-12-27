using System.Text.Json;
using System.Text.RegularExpressions;

namespace DreamBrowser;

internal static class Program
{
    private const string HostName = "com.dreambrowser.host";

    private static bool IsAllowedOrigin(string origin)
    {
        if (!Regex.IsMatch(origin, @"\Achrome-extension://[a-p]{32}/\z")) return false;
        var path = Path.Combine(AppContext.BaseDirectory, HostName + ".json");
        using var manifest = JsonDocument.Parse(File.ReadAllText(path));
        var root = manifest.RootElement;
        return root.GetProperty("name").GetString() == HostName
            && root.GetProperty("type").GetString() == "stdio"
            && root.GetProperty("allowed_origins").EnumerateArray().Any(entry => entry.GetString() == origin);
    }

    private static FileStream Publish(string profileId, string label)
    {
        var dir = Environment.GetEnvironmentVariable("DREAMBROWSER_RUN_DIR")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "DreamBrowser", "run");
        if (!Path.IsPathFullyQualified(dir) || Path.GetFullPath(dir).StartsWith(@"\\", StringComparison.Ordinal))
            throw new InvalidDataException();
        Directory.CreateDirectory(dir);
        // An existing descriptor must never be overwritten. Windows closes and deletes
        // our own descriptor on normal exit, lost Chrome port, or forced termination.
        var file = new FileStream(Path.Combine(dir, profileId + ".json"), FileMode.CreateNew,
            FileAccess.Write, FileShare.Read, 4096, FileOptions.DeleteOnClose);
        try
        {
            JsonSerializer.Serialize(file, new { version = 1, profileId, label, pid = Environment.ProcessId });
            file.Flush();
            return file;
        }
        catch
        {
            file.Dispose();
            throw;
        }
    }

    public static async Task<int> Main(string[] args)
    {
        try
        {
            if (!OperatingSystem.IsWindows() || args.Length == 0 || !IsAllowedOrigin(args[0])) return 2;
            var input = Console.OpenStandardInput();
            var output = Console.OpenStandardOutput();
            var (profileId, label) = Wire.Hello(await Wire.Read(input, 4096, CancellationToken.None));
            var broker = new Broker("dreambrowser-v1-" + profileId);
            using var initial = broker.Listen(first: true);
            var accepting = broker.Accept(initial);
            using var descriptor = Publish(profileId, label);
            await Wire.Write(output, JsonSerializer.SerializeToUtf8Bytes(new { kind = "ready", version = 1 }),
                CancellationToken.None);
            await broker.Run(accepting, input, output);
            return 0;
        }
        catch (EndOfStreamException) { return 0; }
        catch (Exception)
        {
            // stdout is reserved for Native Messaging. Never log a page, request or manifest.
            return 1;
        }
    }
}
