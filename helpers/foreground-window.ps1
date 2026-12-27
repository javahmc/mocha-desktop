<#
.SYNOPSIS
  Mocha Desktop v4 gremlin helper: report the foreground window as one
  JSON line on stdout.

.DESCRIPTION
  One-shot by default (the coordinator spawns this every ~2s from the
  Electron main process with a hidden window — see INTEGRATION-gremlin.md):

    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
      -File helpers\foreground-window.ps1

  Output (exactly one line, physical pixels — main converts to DIP):
    {"title":"...","className":"...","processName":"...","x":0,"y":0,"width":0,"height":0,
     "minimized":false,"isDesktop":false}

  No foreground window / any failure still prints one valid JSON line
  (empty title/class, zero rect, isDesktop=true) and exits 0, so the
  caller never has to special-case a crash.

  Optional -Watch mode: stay resident and print one JSON line every
  -IntervalMs. This avoids paying PowerShell startup (~100-300ms of CPU)
  on every poll; main spawns it once and kills it on quit. Same output
  contract, one line per sample.
#>
param(
    [switch]$Watch,
    [int]$IntervalMs = 2000
)

$ErrorActionPreference = 'Stop'

try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

if (-not ('MochaGremlin.NativeMethods' -as [type])) {
    Add-Type -Namespace MochaGremlin -Name NativeMethods -MemberDefinition @'
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern System.IntPtr GetForegroundWindow();

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern uint GetWindowThreadProcessId(System.IntPtr hWnd, out uint processId);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern System.IntPtr GetDesktopWindow();

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern System.IntPtr GetShellWindow();

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern int GetWindowText(System.IntPtr hWnd, System.Text.StringBuilder text, int count);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern int GetClassName(System.IntPtr hWnd, System.Text.StringBuilder text, int count);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
        public static extern bool GetWindowRect(System.IntPtr hWnd, out RECT rect);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
        public static extern bool IsIconic(System.IntPtr hWnd);

        // Per-monitor-v2 DPI awareness so GetWindowRect returns physical
        // pixels (not virtualized/scaled coords). Main converts physical
        // px -> DIP with Electron's screen.screenToDipRect before sending
        // the rect to the renderer. -4 = DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2.
        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool SetProcessDpiAwarenessContext(System.IntPtr value);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern bool SetProcessDPIAware();
'@
}

# Best-effort DPI awareness; older Windows falls back gracefully.
try {
    if (-not [MochaGremlin.NativeMethods]::SetProcessDpiAwarenessContext([System.IntPtr](-4))) {
        [void][MochaGremlin.NativeMethods]::SetProcessDPIAware()
    }
} catch {
    try { [void][MochaGremlin.NativeMethods]::SetProcessDPIAware() } catch {}
}

function Get-ForegroundWindowJson {
    $result = [ordered]@{
        title     = ''
        className = ''
        processName = ''
        x         = 0
        y         = 0
        width     = 0
        height    = 0
        minimized = $false
        isDesktop = $true
    }
    try {
        $hwnd = [MochaGremlin.NativeMethods]::GetForegroundWindow()
        if ($hwnd -eq [System.IntPtr]::Zero) {
            return ($result | ConvertTo-Json -Compress)
        }

        $titleSb = New-Object System.Text.StringBuilder 1024
        [void][MochaGremlin.NativeMethods]::GetWindowText($hwnd, $titleSb, $titleSb.Capacity)
        $classSb = New-Object System.Text.StringBuilder 256
        [void][MochaGremlin.NativeMethods]::GetClassName($hwnd, $classSb, $classSb.Capacity)

        $rect = New-Object MochaGremlin.NativeMethods+RECT
        $hasRect = [MochaGremlin.NativeMethods]::GetWindowRect($hwnd, [ref]$rect)

        # Owning process name (v5.5.24 app-peek identity). Best-effort:
        # a dead/denied process just leaves it empty and main falls
        # back to the window class.
        try {
            $pidVal = [uint32]0
            [void][MochaGremlin.NativeMethods]::GetWindowThreadProcessId($hwnd, [ref]$pidVal)
            if ($pidVal -gt 0) {
                $result.processName = [System.Diagnostics.Process]::GetProcessById([int]$pidVal).ProcessName
            }
        } catch {}

        $className = $classSb.ToString()
        $isDesktop = ($hwnd -eq [MochaGremlin.NativeMethods]::GetDesktopWindow()) -or
                     ($hwnd -eq [MochaGremlin.NativeMethods]::GetShellWindow()) -or
                     ($className -in @('Progman', 'WorkerW', '#32769'))

        $result.title     = $titleSb.ToString()
        $result.className = $className
        if ($hasRect) {
            $result.x      = [int]$rect.Left
            $result.y      = [int]$rect.Top
            $result.width  = [int]($rect.Right - $rect.Left)
            $result.height = [int]($rect.Bottom - $rect.Top)
        }
        # Minimized windows report a rect near (-32000,-32000); the flag is
        # what matters — the renderer treats minimized as "hop down".
        $result.minimized = [bool][MochaGremlin.NativeMethods]::IsIconic($hwnd)
        $result.isDesktop = [bool]$isDesktop
    } catch {
        # Fall through with the safe default object above.
    }
    return ($result | ConvertTo-Json -Compress)
}

if ($Watch) {
    # Resident mode: one JSON line per sample until killed by main.
    # Flush after every line so main sees samples in real time.
    while ($true) {
        [Console]::Out.WriteLine((Get-ForegroundWindowJson))
        [Console]::Out.Flush()
        Start-Sleep -Milliseconds ([Math]::Max(250, $IntervalMs))
    }
} else {
    [Console]::Out.WriteLine((Get-ForegroundWindowJson))
}
exit 0
