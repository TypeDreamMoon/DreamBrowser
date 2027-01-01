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

    private static FileStream CreateDescriptor(string path, string profileId)
    {
        static FileStream Create(string fileName) => new(fileName, FileMode.CreateNew, FileAccess.Write,
            FileShare.Read, 4096, FileOptions.DeleteOnClose);
        try { return Create(path); }
        catch (IOException ex) when ((ex.HResult & 0xffff) is 80 or 183)
        {
            // DeleteOnClose can leave a record after a machine reset. We already
            // own the first instance of this profile's pipe. PID reuse is normal.
            // Refuse reparse points, active writers, and anything other than our
            // exact v1 record. Never truncate a file or follow it for writing.
            if ((File.GetAttributes(path) & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != 0)
                throw;
            using (var stale = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Delete))
            {
                if (stale.Length is < 1 or > 4096) throw;
                var bytes = new byte[checked((int)stale.Length)];
                stale.ReadExactly(bytes);
                if (!Wire.IsDescriptor(bytes, profileId)) throw;
                File.Delete(path);
            }
            return Create(path);
        }
    }

    private static FileStream Publish(string profileId, string label)
    {
        var dir = Environment.GetEnvironmentVariable("DREAMBROWSER_RUN_DIR")
            ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "DreamBrowser", "run");
        if (!Path.IsPathFullyQualified(dir) || Path.GetFullPath(dir).StartsWith(@"\\", StringComparison.Ordinal))
            throw new InvalidDataException();
        var directory = Directory.CreateDirectory(dir);
        if ((directory.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
        var file = CreateDescriptor(Path.Combine(dir, profileId + ".json"), profileId);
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
            if (OperatingSystem.IsWindows() && args.Length == 3 && args[0] == "--install-speech")
                return await MediaSetup.InstallLocal(args[1], args[2]);
            if (!OperatingSystem.IsWindows() || args.Length == 0 || !IsAllowedOrigin(args[0])) return 2;
            var input = Console.OpenStandardInput();
            var output = Console.OpenStandardOutput();
            var first = await Wire.Read(input, 16384, CancellationToken.None);
            using (var packet = Wire.Parse(first))
            {
                var msg = packet.RootElement;
                if (msg.TryGetProperty("kind", out var kind) && kind.GetString() == "media")
                {
                    await MediaSetup.Run(msg, input, output);
                    return 0;
                }
            }
            if (first.Length > 4096) return 1;
            var (profileId, label) = Wire.Hello(first);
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
