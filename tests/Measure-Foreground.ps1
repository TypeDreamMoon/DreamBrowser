#requires -Version 7.0
# Passive measurement only. No window contents, identifiers or input are logged.
[CmdletBinding()]
param([ValidateSet('e2e','roundtrip','registered','pointer')][string]$Test = 'e2e', [string]$Bundle = 'dist')
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Requires a Windows desktop session.' }
if (-not ('DreamBrowserTests.Foreground' -as [type])) {
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace DreamBrowserTests {
  public sealed class Foreground : IDisposable {
    const uint EVENT_SYSTEM_FOREGROUND = 3;
    delegate void Handler(IntPtr hook, uint e, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr SetWinEventHook(uint min, uint max, IntPtr module, Handler handler, uint proc, uint thread, uint flags);
    [DllImport("user32.dll")] static extern bool UnhookWinEvent(IntPtr hook);
    [StructLayout(LayoutKind.Sequential)] struct Msg {
      public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam;
      public uint time; public int x; public int y; public uint lPrivate;
    }
    [DllImport("user32.dll")] static extern bool PeekMessage(out Msg msg, IntPtr hwnd, uint min, uint max, uint remove);
    readonly ManualResetEventSlim ready = new ManualResetEventSlim(false);
    readonly Thread pump;
    volatile bool stop;
    public bool Available {get; private set;}
    public bool SameAtEnd {get; private set;}
    public int Samples {get; private set;}
    public int Events {get; private set;}
    public int Different {get; private set;}
    readonly HashSet<uint> foregroundProcesses = new HashSet<uint>();
    public bool WasForeground(uint pid) { return foregroundProcesses.Contains(pid); }
    public bool RelatedExecutable {get; private set;}
    public int UnknownOwners {get; private set;}
    void Observe(IntPtr window) {
      if (GetWindowThreadProcessId(window, out uint pid) == 0) { UnknownOwners++; return; }
      if (!foregroundProcesses.Add(pid)) return;
      try {
        using var proc = System.Diagnostics.Process.GetProcessById((int)pid);
        switch(proc.ProcessName.ToLowerInvariant()) {
          case "dreambrowser.host": case "node": case "conhost": case "cmd":
            RelatedExecutable = true;
            break;
        }
      } catch { UnknownOwners++; }
    }
    public Foreground() {
      pump = new Thread(Measure) {IsBackground=true};
      pump.Start();
      ready.Wait();
    }
    void Measure() {
      Handler handler = (h, e, w, o, c, t, ms) => { Events++; Observe(w); };
      IntPtr hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, IntPtr.Zero, handler, 0, 0, 0);
      IntPtr before = GetForegroundWindow();
      Available = hook != IntPtr.Zero && before != IntPtr.Zero;
      ready.Set();
      try {
        do {
          while (PeekMessage(out _, IntPtr.Zero, 0, 0, 1)) {}
          Samples++;
          var current = GetForegroundWindow();
          if (current != before) { Different++; Observe(current); }
          Thread.Sleep(8);
        } while (!stop);
        SameAtEnd = GetForegroundWindow() == before;
      } finally {
        if (hook != IntPtr.Zero) UnhookWinEvent(hook);
        GC.KeepAlive(handler);
      }
    }
    public void Dispose() { stop = true; pump.Join(); ready.Dispose(); }
  }
}
'@
}
$prior = $env:DREAMBROWSER_MEASURE
$env:DREAMBROWSER_MEASURE = '1'
$browserIds = [Collections.Generic.List[uint32]]::new()
$observer = [DreamBrowserTests.Foreground]::new()
try {
    $entry = Join-Path $PSScriptRoot "$Test.ts"
    & node --import tsx $entry $Bundle | ForEach-Object {
        if ($_ -match '^ISOLATED_BROWSER_PID=(\d+)$') { $browserIds.Add([uint32]$Matches[1]) }
        else { Write-Output $_ }
    }
    $code = $LASTEXITCODE
    if ($code -ne 0) { throw "$Test failed ($code)" }
} finally {
    $observer.Dispose()
    $env:DREAMBROWSER_MEASURE = $prior
    $taken = @($browserIds | Where-Object { $observer.WasForeground($_) }).Count
    [pscustomobject]@{
        Test = $Test
        ObserverAvailable = $observer.Available
        ForegroundEvents = $observer.Events
        Samples = $observer.Samples
        DifferentSamples = $observer.Different
        SameAtEnd = $observer.SameAtEnd
        IsolatedBrowsers = $browserIds.Count
        IsolatedBrowserActivations = $taken
        PossibleHelperForeground = $observer.RelatedExecutable
        UnknownOwners = $observer.UnknownOwners
    } | ConvertTo-Json -Compress
}
if (-not $observer.Available -or -not $browserIds.Count -or -not $observer.SameAtEnd -or $observer.Events -or $observer.Different) {
    throw 'Foreground not verifiably stable. This can include unrelated user switches. No window was manipulated.'
}
