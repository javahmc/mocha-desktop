<#
.SYNOPSIS
  Mocha Desktop v5: attach/detach the ambient window behind the desktop
  icons (the Progman / WorkerW live-wallpaper trick).

.DESCRIPTION
  Called one-shot by modules/wallpaper-workerw.js (Electron main):

    powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass `
      -File helpers\workerw.ps1 -Action Attach -Hwnd 123456 `
      -X 0 -Y 0 -Width 1920 -Height 1080

  Actions:
    Probe   Spawn WorkerW (SendMessageTimeout 0x052C to Progman) and
            report whether a usable WorkerW exists. Attaches nothing.
    Attach  SetParent the given HWND into WorkerW, restyle it as a
            child window, position it at X/Y/Width/Height (screen
            coords). Returns prevStyle/prevExStyle for Detach.
    Detach  SetParent back to the desktop (NULL), restore the style
            saved at Attach, optionally reposition.

  Output: exactly one JSON line on stdout, always, exit code 0:
    {"ok":true,"action":"attach","workerHwnd":"...","progmanHwnd":"...",
     "prevStyle":"...","prevExStyle":"...","x":0,"y":0,"width":1920,
     "height":1080,"reason":""}
  Failure is ok:false + reason; the caller falls back to the normal
  fullscreen ambient window. This script NEVER kills, restarts, or
  reconfigures explorer.exe, never touches the icon view
  (SHELLDLL_DefView), and refuses to parent anything into Progman
  itself. The 0x052C message is the documented-by-usage shell message
  that asks Progman to spawn the WorkerW wallpaper layer; sending it
  is what every live-wallpaper app (Lively, Wallpaper Engine) does.

  Windows 10 vs 11: on Win10 the wallpaper WorkerW is a top-level
  sibling after the window hosting SHELLDLL_DefView; on Win11 it is
  often a child of Progman next to SHELLDLL_DefView. Both layouts are
  searched, classic first. If neither is found, ok:false — the caller
  keeps fullscreen ambient, which is a fine place to be.
#>
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('Probe', 'Attach', 'Detach')]
    [string]$Action,
    [long]$Hwnd = 0,
    [int]$X = 0,
    [int]$Y = 0,
    [int]$Width = 0,
    [int]$Height = 0,
    [long]$PrevStyle = 0,
    [long]$PrevExStyle = 0
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}

$result = [ordered]@{
    ok           = $false
    action       = $Action.ToLowerInvariant()
    workerHwnd   = '0'
    progmanHwnd  = '0'
    prevStyle    = '0'
    prevExStyle  = '0'
    x            = $X
    y            = $Y
    width        = $Width
    height       = $Height
    reason       = ''
}

function Write-Result {
    Write-Output ($result | ConvertTo-Json -Compress)
    exit 0
}

if (-not ('MochaWorkerW.NativeMethods' -as [type])) {
    Add-Type -Namespace MochaWorkerW -Name NativeMethods -MemberDefinition @'
        [System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
        public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

        public delegate bool EnumWindowsProc(System.IntPtr hWnd, System.IntPtr lParam);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern System.IntPtr FindWindow(string className, string windowName);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern System.IntPtr FindWindowEx(System.IntPtr parent, System.IntPtr childAfter, string className, string windowName);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
        public static extern bool EnumWindows(EnumWindowsProc callback, System.IntPtr lParam);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern System.IntPtr SendMessageTimeout(
            System.IntPtr hWnd, uint msg, System.IntPtr wParam, System.IntPtr lParam,
            uint flags, uint timeoutMs, out System.IntPtr result);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        public static extern System.IntPtr SetParent(System.IntPtr child, System.IntPtr newParent);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        public static extern System.IntPtr GetParent(System.IntPtr hWnd);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
        public static extern bool IsWindow(System.IntPtr hWnd);

        [System.Runtime.InteropServices.DllImport("user32.dll")]
        [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
        public static extern bool GetWindowRect(System.IntPtr hWnd, out RECT rect);

        [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")]
        public static extern System.IntPtr GetWindowLongPtr(System.IntPtr hWnd, int index);

        [System.Runtime.InteropServices.DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW", SetLastError = true)]
        public static extern System.IntPtr SetWindowLongPtr(System.IntPtr hWnd, int index, System.IntPtr value);

        [System.Runtime.InteropServices.DllImport("user32.dll", SetLastError = true)]
        [return: System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.Bool)]
        public static extern bool SetWindowPos(
            System.IntPtr hWnd, System.IntPtr insertAfter,
            int x, int y, int cx, int cy, uint flags);

        [System.Runtime.InteropServices.DllImport("user32.dll", CharSet = System.Runtime.InteropServices.CharSet.Unicode)]
        public static extern int GetClassName(System.IntPtr hWnd, System.Text.StringBuilder text, int count);

        public static string ClassOf(System.IntPtr hWnd) {
            var sb = new System.Text.StringBuilder(256);
            GetClassName(hWnd, sb, sb.Capacity);
            return sb.ToString();
        }

        // Ask Progman to spawn the WorkerW wallpaper layer, then find it.
        // Returns Zero if no usable WorkerW appears. Never returns
        // Progman or the SHELLDLL_DefView host.
        public static System.IntPtr FindWallpaperWorkerW(out System.IntPtr progman) {
            progman = FindWindow("Progman", null);
            if (progman == System.IntPtr.Zero) return System.IntPtr.Zero;

            System.IntPtr ignored;
            // 0x052C: undocumented shell message, "spawn WorkerW behind
            // the icons". SMTO_NORMAL = 0x0000, 1s timeout so a hung
            // shell can never hang us.
            SendMessageTimeout(progman, 0x052C, System.IntPtr.Zero,
                System.IntPtr.Zero, 0x0000, 1000, out ignored);

            // Classic layout (Win10, some Win11): a top-level window
            // hosts SHELLDLL_DefView; the NEXT top-level WorkerW after
            // it is the wallpaper layer.
            System.IntPtr found = System.IntPtr.Zero;
            EnumWindows(delegate(System.IntPtr top, System.IntPtr l) {
                System.IntPtr defView = FindWindowEx(top, System.IntPtr.Zero,
                    "SHELLDLL_DefView", null);
                if (defView != System.IntPtr.Zero) {
                    System.IntPtr worker = FindWindowEx(System.IntPtr.Zero,
                        top, "WorkerW", null);
                    if (worker != System.IntPtr.Zero) {
                        found = worker;
                        return false; // stop enumerating
                    }
                }
                return true;
            }, System.IntPtr.Zero);
            if (found != System.IntPtr.Zero) return found;

            // Win11 layout: WorkerW is a child of Progman, sibling of
            // SHELLDLL_DefView. Only accept it if the icon view is also
            // a Progman child (otherwise this WorkerW may BE the icon
            // host on some builds and parenting into it would eat the
            // desktop icons — refuse instead).
            System.IntPtr progmanDefView = FindWindowEx(progman,
                System.IntPtr.Zero, "SHELLDLL_DefView", null);
            if (progmanDefView != System.IntPtr.Zero) {
                System.IntPtr child = FindWindowEx(progman,
                    System.IntPtr.Zero, "WorkerW", null);
                if (child != System.IntPtr.Zero) return child;
            }
            return System.IntPtr.Zero;
        }
'@
}

try {
    $NM = [MochaWorkerW.NativeMethods]
    $GWL_STYLE = -16
    $GWL_EXSTYLE = -20
    $WS_CHILD = [long]0x40000000
    $WS_VISIBLE = [long]0x10000000
    $WS_POPUP = [long]0x80000000
    $WS_CAPTION = [long]0x00C00000
    $WS_THICKFRAME = [long]0x00040000
    $SWP_NOZORDER = [uint32]0x0004
    $SWP_NOACTIVATE = [uint32]0x0010
    $SWP_SHOWWINDOW = [uint32]0x0040
    $SWP_FRAMECHANGED = [uint32]0x0020

    if ($Action -eq 'Detach') {
        if ($Hwnd -eq 0) { $result.reason = 'no hwnd'; Write-Result }
        $target = [System.IntPtr]$Hwnd
        if (-not $NM::IsWindow($target)) {
            # Already gone (window closed while attached): nothing to
            # restore, and explorer is unaffected. Report success so
            # the caller clears its state.
            $result.ok = $true
            $result.reason = 'window already gone'
            Write-Result
        }
        [void]$NM::SetParent($target, [System.IntPtr]::Zero)
        $style = $NM::GetWindowLongPtr($target, $GWL_STYLE).ToInt64()
        if ($PrevStyle -ne 0) {
            $newStyle = $PrevStyle
        } else {
            $newStyle = ($style -band (-bnot $WS_CHILD)) -bor $WS_POPUP -bor $WS_VISIBLE
        }
        [void]$NM::SetWindowLongPtr($target, $GWL_STYLE, [System.IntPtr]$newStyle)
        if ($PrevExStyle -ne 0) {
            [void]$NM::SetWindowLongPtr($target, $GWL_EXSTYLE, [System.IntPtr]$PrevExStyle)
        }
        $flags = $SWP_NOZORDER -bor $SWP_SHOWWINDOW -bor $SWP_FRAMECHANGED
        if ($Width -gt 0 -and $Height -gt 0) {
            [void]$NM::SetWindowPos($target, [System.IntPtr]::Zero,
                $X, $Y, $Width, $Height, $flags)
        } else {
            $SWP_NOMOVE = [uint32]0x0002; $SWP_NOSIZE = [uint32]0x0001
            [void]$NM::SetWindowPos($target, [System.IntPtr]::Zero,
                0, 0, 0, 0, ($flags -bor $SWP_NOMOVE -bor $SWP_NOSIZE))
        }
        $result.ok = ($NM::GetParent($target) -eq [System.IntPtr]::Zero)
        if (-not $result.ok) { $result.reason = 'SetParent(NULL) did not take' }
        Write-Result
    }

    # Probe / Attach both need the WorkerW layer.
    $progman = [System.IntPtr]::Zero
    $worker = $NM::FindWallpaperWorkerW([ref]$progman)
    $result.progmanHwnd = $progman.ToInt64().ToString()
    if ($worker -eq [System.IntPtr]::Zero) {
        $result.reason = 'no WorkerW layer found (shell layout not recognized)'
        Write-Result
    }
    $result.workerHwnd = $worker.ToInt64().ToString()

    $workerRect = New-Object MochaWorkerW.NativeMethods+RECT
    if (-not $NM::GetWindowRect($worker, [ref]$workerRect)) {
        $result.reason = 'WorkerW has no rect'
        Write-Result
    }

    if ($Action -eq 'Probe') {
        $result.ok = $true
        $result.x = $workerRect.Left
        $result.y = $workerRect.Top
        $result.width = $workerRect.Right - $workerRect.Left
        $result.height = $workerRect.Bottom - $workerRect.Top
        Write-Result
    }

    # ---- Attach ----
    if ($Hwnd -eq 0) { $result.reason = 'no hwnd'; Write-Result }
    $target = [System.IntPtr]$Hwnd
    if (-not $NM::IsWindow($target)) { $result.reason = 'hwnd is not a window'; Write-Result }
    if ($target -eq $progman -or $target -eq $worker) {
        $result.reason = 'refusing to parent a shell window into itself'
        Write-Result
    }
    $targetClass = $NM::ClassOf($target)
    if ($targetClass -in @('Progman', 'WorkerW', 'SHELLDLL_DefView')) {
        $result.reason = "refusing to parent shell class $targetClass"
        Write-Result
    }
    if ($Width -le 0 -or $Height -le 0) {
        $result.reason = 'attach needs positive width/height'
        Write-Result
    }
    # The requested rect must live inside the WorkerW layer (it spans
    # the virtual desktop on multi-monitor; a rect outside it would
    # be clipped/invisible, so fail and let fullscreen ambient run).
    if ($X -lt $workerRect.Left -or $Y -lt $workerRect.Top -or
        ($X + $Width) -gt $workerRect.Right -or
        ($Y + $Height) -gt $workerRect.Bottom) {
        $result.reason = 'requested rect outside WorkerW bounds'
        Write-Result
    }
    if ($NM::GetParent($target) -eq $worker) {
        $result.ok = $true
        $result.reason = 'already attached'
        Write-Result
    }

    $prevStyle = $NM::GetWindowLongPtr($target, $GWL_STYLE).ToInt64()
    $prevExStyle = $NM::GetWindowLongPtr($target, $GWL_EXSTYLE).ToInt64()
    $result.prevStyle = $prevStyle.ToString()
    $result.prevExStyle = $prevExStyle.ToString()

    $childStyle = (($prevStyle -band (-bnot $WS_POPUP) -band (-bnot $WS_CAPTION) `
        -band (-bnot $WS_THICKFRAME)) -bor $WS_CHILD -bor $WS_VISIBLE)
    [void]$NM::SetWindowLongPtr($target, $GWL_STYLE, [System.IntPtr]$childStyle)
    [void]$NM::SetParent($target, $worker)

    if ($NM::GetParent($target) -ne $worker) {
        # Roll the style back; leave the window exactly as found.
        [void]$NM::SetWindowLongPtr($target, $GWL_STYLE, [System.IntPtr]$prevStyle)
        $result.reason = 'SetParent(WorkerW) did not take'
        Write-Result
    }

    # Position relative to the WorkerW origin (child coords).
    $relX = $X - $workerRect.Left
    $relY = $Y - $workerRect.Top
    $flags = $SWP_NOZORDER -bor $SWP_NOACTIVATE -bor $SWP_SHOWWINDOW -bor $SWP_FRAMECHANGED
    [void]$NM::SetWindowPos($target, [System.IntPtr]::Zero,
        $relX, $relY, $Width, $Height, $flags)

    $result.ok = $true
    Write-Result
} catch {
    $result.ok = $false
    $result.reason = $_.Exception.Message
    Write-Result
}
