using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Text.Json;
using System.Threading.Channels;

namespace DreamBrowser;

internal sealed class Broker(string name)
{
    private const int MaxClients = 24;
    private readonly ConcurrentDictionary<string, TaskCompletionSource<byte[]>> pending = new();
    private readonly HashSet<string> seen = new(StringComparer.Ordinal);
    private readonly Channel<byte[]> outgoing = Channel.CreateBounded<byte[]>(128);
    private readonly TaskCompletionSource overflow = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private int clients;

    public NamedPipeServerStream Listen(bool first) => new(name, PipeDirection.InOut,
        NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte,
        PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly | (first ? PipeOptions.FirstPipeInstance : 0));

    public async Task Run(Task accepting, Stream input, Stream output)
    {
        // Chrome's inherited stdio handles can block synchronously. Only a single
        // writer touches stdout. Exit closes every pipe even if one peer stalls.
        var completed = await Task.WhenAny(accepting, Task.Run(() => Receive(input)),
            Task.Run(() => Send(output)), overflow.Task);
        await completed;
    }

    public async Task Accept(NamedPipeServerStream listener)
    {
        while (true)
        {
            // A probe may already have closed between CreateNamedPipe and ConnectNamedPipe.
            // Retire just that instance on BROKEN_PIPE, NO_DATA or PIPE_NOT_CONNECTED.
            try { await listener.WaitForConnectionAsync(); }
            catch (IOException ex) when ((ex.HResult & 0xffff) is 109 or 232 or 233)
            {
                var old = listener;
                listener = Listen(first: false);
                old.Dispose();
                continue;
            }
            var connection = listener;
            // Always retain a server instance to own the profile's pipe name.
            listener = Listen(first: false);
            if (Interlocked.Increment(ref clients) > MaxClients)
            {
                Interlocked.Decrement(ref clients);
                connection.Dispose();
                continue;
            }
            _ = Serve(connection);
        }
    }

    private void Enqueue(byte[] data)
    {
        // A stuck extension must not silently drop cancellations or grow the queue indefinitely.
        if (!outgoing.Writer.TryWrite(data)) overflow.TrySetException(new IOException());
    }

    private async Task Send(Stream output)
    {
        await foreach (var packet in outgoing.Reader.ReadAllAsync())
            await Wire.Write(output, packet, CancellationToken.None);
    }

    private async Task Receive(Stream input)
    {
        while (true)
        {
            var packet = await Wire.Read(input, Wire.MaxResponse, CancellationToken.None);
            using var doc = Wire.Parse(packet);
            var msg = doc.RootElement;
            if (Wire.GetId(msg) is string id && pending.TryGetValue(id, out var completion))
            {
                completion.TrySetResult(Wire.IsResponse(msg) ? packet :
                    Wire.Error(id, "INVALID_RESPONSE", "扩展返回的消息格式无效。"));
            }
        }
    }

    private async Task Serve(NamedPipeServerStream pipe)
    {
        using var connection = pipe;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            var packet = await Wire.Read(connection, Wire.MaxRequest, deadline.Token);
            using var doc = Wire.Parse(packet);
            var msg = doc.RootElement;
            if (Wire.GetId(msg) is not string id) return;
            byte[] result;
            if (!Wire.IsRequest(msg))
                result = Wire.Error(id, "INVALID_REQUEST", "请求格式或工具名称无效。");
            else
            {
                deadline.CancelAfter(TimeSpan.FromMinutes(3));
                result = await Forward(connection, packet, id, deadline.Token);
            }
            deadline.CancelAfter(TimeSpan.FromSeconds(15));
            await Wire.Write(connection, result, deadline.Token);
        }
        catch (Exception)
        {
            // Empty discovery probes, malformed messages, timeouts and broken
            // pipes are local to this connection. Do not expose their contents.
        }
        finally { Interlocked.Decrement(ref clients); }
    }

    private async Task<byte[]> Forward(Stream pipe, byte[] packet, string id, CancellationToken token)
    {
        // Never reuse IDs within a session, even after cancellation: a late response
        // from Chrome must not be delivered to a new pipe. Bound the session history.
        lock (seen)
        {
            if (seen.Count >= 250_000)
                return Wire.Error(id, "SESSION_LIMIT", "请在扩展中重新连接。");
            if (!seen.Add(id))
                return Wire.Error(id, "DUPLICATE_ID", "请求编号已使用。");
        }
        var completion = new TaskCompletionSource<byte[]>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (!pending.TryAdd(id, completion)) throw new InvalidDataException();
        Enqueue(packet);
        try
        {
            using var monitor = CancellationTokenSource.CreateLinkedTokenSource(token);
            var cancel = Wire.Read(pipe, 1024, monitor.Token);
            if (await Task.WhenAny(completion.Task, cancel) == cancel)
            {
                if (!Wire.IsCancel(await cancel, id)) throw new InvalidDataException();
                return Wire.Error(id, "CANCELLED", "请求已取消。");
            }
            monitor.Cancel();
            try { await cancel; }
            catch (OperationCanceledException) { }
            return await completion.Task;
        }
        finally
        {
            pending.TryRemove(id, out _);
            if (!completion.Task.IsCompleted)
                Enqueue(JsonSerializer.SerializeToUtf8Bytes(new { kind = "cancel", id }));
        }
    }
}
