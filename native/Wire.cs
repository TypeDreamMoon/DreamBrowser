using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace DreamBrowser;

internal static class Wire
{
    public const int MaxRequest = 256 * 1024;
    public const int MaxResponse = 16 * 1024 * 1024;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    public static async Task<byte[]> Read(Stream stream, int limit, CancellationToken token)
    {
        byte[] header = new byte[4];
        await stream.ReadExactlyAsync(header, token);
        int size = BinaryPrimitives.ReadInt32LittleEndian(header);
        if (size <= 0 || size > limit) throw new InvalidDataException();
        byte[] payload = new byte[size];
        await stream.ReadExactlyAsync(payload, token);
        return payload;
    }

    public static async Task Write(Stream stream, byte[] data, CancellationToken token)
    {
        byte[] header = new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(header, data.Length);
        await stream.WriteAsync(header, token);
        await stream.WriteAsync(data, token);
        await stream.FlushAsync(token);
    }

    public static JsonDocument Parse(byte[] payload)
    {
        StrictUtf8.GetCharCount(payload);
        return JsonDocument.Parse(payload);
    }

    private static bool HasKeys(JsonElement obj, params string[] keys)
    {
        if (obj.ValueKind != JsonValueKind.Object) return false;
        var remaining = new HashSet<string>(keys, StringComparer.Ordinal);
        foreach (var entry in obj.EnumerateObject())
            if (!remaining.Remove(entry.Name)) return false;
        return remaining.Count == 0;
    }

    private static string? Text(JsonElement obj, string key) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var item)
            && item.ValueKind == JsonValueKind.String ? item.GetString() : null;

    private static bool IsId(string? id) =>
        id is { Length: 36 } && Guid.TryParseExact(id, "D", out var value) && id == value.ToString("D");

    public static string? GetId(JsonElement obj) => Text(obj, "id") is string id && IsId(id) ? id : null;

    public static bool IsDescriptor(byte[] payload, string profileId)
    {
        using var doc = Parse(payload);
        var msg = doc.RootElement;
        return HasKeys(msg, "version", "profileId", "label", "pid")
            && msg.GetProperty("version").GetRawText() == "1" && Text(msg, "profileId") == profileId
            && Text(msg, "label") is { Length: <= 128 } label && !label.Any(char.IsControl)
            && msg.GetProperty("pid").TryGetInt32(out var pid) && pid > 0;
    }

    public static (string ProfileId, string Label) Hello(byte[] payload)
    {
        using var doc = Parse(payload);
        var msg = doc.RootElement;
        if (!HasKeys(msg, "kind", "version", "profileId", "label") || Text(msg, "kind") != "hello"
            || msg.GetProperty("version").GetRawText() != "1"
            || Text(msg, "profileId") is not string profileId || !IsId(profileId)
            || Text(msg, "label") is not string label || label.Length > 128 || label.Any(char.IsControl))
            throw new InvalidDataException();
        return (profileId, label);
    }

    public static bool IsRequest(JsonElement msg)
    {
        if (!HasKeys(msg, "kind", "id", "tool", "args") || Text(msg, "kind") != "request"
            || GetId(msg) == null || msg.GetProperty("args").ValueKind != JsonValueKind.Object)
            return false;
        var fields = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in msg.GetProperty("args").EnumerateObject())
            if (!fields.Add(field.Name)) return false;
        return Text(msg, "tool") is "browser_status" or "browser_tabs" or "browser_open"
            or "browser_close" or "browser_navigate" or "browser_back" or "browser_snapshot"
            or "browser_click" or "browser_type" or "browser_select" or "browser_scroll"
            or "browser_screenshot" or "browser_wait" or "browser_read" or "browser_find"
            or "browser_links" or "browser_images" or "browser_image" or "browser_export_check"
            or "browser_view_image" or "browser_cancel";
    }

    public static bool IsResponse(JsonElement msg)
    {
        if (Text(msg, "kind") != "response" || GetId(msg) == null || !msg.TryGetProperty("ok", out var ok))
            return false;
        if (ok.ValueKind == JsonValueKind.True)
            return HasKeys(msg, "kind", "id", "ok", "result")
                && msg.GetProperty("result").ValueKind == JsonValueKind.Object;
        if (ok.ValueKind != JsonValueKind.False || !HasKeys(msg, "kind", "id", "ok", "error"))
            return false;
        var error = msg.GetProperty("error");
        return HasKeys(error, "code", "message") && Text(error, "code") is { Length: <= 64 } code
            && Regex.IsMatch(code, @"\A[A-Z][A-Z0-9_]*\z") && Text(error, "message") is { Length: <= 4096 };
    }

    public static bool IsCancel(byte[] packet, string id)
    {
        using var doc = Parse(packet);
        var msg = doc.RootElement;
        return HasKeys(msg, "kind", "id") && Text(msg, "kind") == "cancel" && GetId(msg) == id;
    }

    public static byte[] Error(string id, string code, string message) =>
        JsonSerializer.SerializeToUtf8Bytes(new { kind = "response", id, ok = false, error = new { code, message } });
}
