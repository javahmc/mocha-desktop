<#
.SYNOPSIS
  Mocha Desktop v5.1 — one-time XTTS-v2 voice-cloning setup (Windows).

.DESCRIPTION
  Builds a self-contained Python environment for XTTS-v2 under
  %APPDATA%\MochaDesktop\models\xtts\ :
    python\       embeddable CPython 3.11 (no system Python touched)
    python\Lib\site-packages\  PyTorch (CUDA 12.1) + Coqui TTS
    model-cache\  XTTS-v2 weights (~1.8GB, downloads on first worker start)
    installed.json  marker the app checks

  Nothing is installed system-wide and nothing auto-runs: the app only
  invokes this when Coffee clicks "Set up XTTS" (or he runs it by hand).
  Progress lines are machine-readable for the app:
    MOCHA_PROGRESS|<pct>|<label>   MOCHA_DONE|<label>   MOCHA_ERROR|<label>

  Download size: Python ~11MB + PyTorch CUDA ~2.5GB + TTS deps ~0.5GB.
  The XTTS model itself (~1.8GB) downloads later, on first voice use.
  Total first-run footprint: roughly 5-6GB on disk.

  License: XTTS-v2 weights are Coqui Public Model License (CPML),
  NON-COMMERCIAL use. Personal desktop pet = fine. Selling a product
  with this voice = not fine.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File helpers\setup-xtts.ps1
#>
param(
  [string]$InstallDir = (Join-Path $env:APPDATA 'MochaDesktop\models\xtts')
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'  # Invoke-WebRequest is slow otherwise

function Report([int]$Pct, [string]$Label) {
  Write-Output "MOCHA_PROGRESS|$Pct|$Label"
}

try {
  $installedMarker = Join-Path $InstallDir 'installed.json'
  $pythonExeEarly = Join-Path $InstallDir 'python\python.exe'
  if ((Test-Path $installedMarker) -and (Test-Path $pythonExeEarly)) {
    & $pythonExeEarly -c "import torch, TTS" 2>$null
    if ($LASTEXITCODE -eq 0) {
      Report 100 'XTTS already set up — nothing to download'
      Write-Output 'MOCHA_DONE|XTTS already set up'
      exit 0
    }
  }
  $pythonDir = Join-Path $InstallDir 'python'
  $pythonExe = Join-Path $pythonDir 'python.exe'
  New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null

  # ---- 1. Embeddable Python 3.11 -------------------------------------
  if (-not (Test-Path $pythonExe)) {
    Report 2 'Downloading Python 3.11 (embeddable, ~11MB)…'
    $pyZip = Join-Path $InstallDir 'python-embed.zip'
    Invoke-WebRequest -UseBasicParsing `
      -Uri 'https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip' `
      -OutFile $pyZip
    Report 5 'Extracting Python…'
    Expand-Archive -LiteralPath $pyZip -DestinationPath $pythonDir -Force
    Remove-Item $pyZip -Force
    # Embeddable builds ship with site-packages disabled; enable it so
    # pip-installed packages (torch, TTS) are importable.
    $pth = Get-ChildItem $pythonDir -Filter 'python*._pth' | Select-Object -First 1
    if ($pth) {
      (Get-Content $pth.FullName) -replace '^#\s*import site', 'import site' |
        Set-Content $pth.FullName
    }
  } else {
    Report 5 'Python already present'
  }

  # ---- 2. pip ---------------------------------------------------------
  Report 8 'Bootstrapping pip…'
  $getPip = Join-Path $InstallDir 'get-pip.py'
  if (-not (Test-Path (Join-Path $pythonDir 'Scripts\pip.exe'))) {
    Invoke-WebRequest -UseBasicParsing -Uri 'https://bootstrap.pypa.io/get-pip.py' -OutFile $getPip
    & $pythonExe $getPip --no-warn-script-location | Out-Null
    Remove-Item $getPip -Force -ErrorAction SilentlyContinue
  }
  # v5.5: no pip self-upgrade on re-runs (avoids surprise re-downloads)

  # ---- 3. PyTorch with CUDA (RTX 3080) --------------------------------
  Report 15 'Installing PyTorch CUDA (~2.5GB, the big one — go get coffee)…'
  & $pythonExe -m pip install torch==2.3.1 torchaudio==2.3.1 `
    --index-url https://download.pytorch.org/whl/cu121 --quiet
  if ($LASTEXITCODE -ne 0) { throw "PyTorch install failed (exit $LASTEXITCODE)" }

  # ---- 4. Coqui TTS (XTTS-v2) -----------------------------------------
  # TTS 0.22.0 setup.py imports numpy at build time; build isolation env
  # lacks it -> ModuleNotFoundError. Preinstall numpy+build tools, then
  # install with --no-build-isolation so setup.py sees them.
  Report 65 'Installing numpy + build tools…'
  & $pythonExe -m pip install 'numpy==1.26.4' setuptools wheel --quiet
  if ($LASTEXITCODE -ne 0) { throw "numpy/build-tools install failed (exit $LASTEXITCODE)" }
  Report 70 'Installing Coqui TTS (XTTS-v2)…'
  & $pythonExe -m pip install 'TTS==0.22.0' --no-build-isolation --quiet
  if ($LASTEXITCODE -ne 0) { throw "Coqui TTS install failed (exit $LASTEXITCODE)" }

  # ---- 5. Verify --------------------------------------------------------
  Report 92 'Verifying install…'
  $check = & $pythonExe -c "import torch; from TTS.api import TTS; print('cuda' if torch.cuda.is_available() else 'cpu')"
  if ($LASTEXITCODE -ne 0) { throw 'Verification import failed' }
  $device = ($check | Select-Object -Last 1).Trim()

  @{
    installedAt = (Get-Date).ToString('o')
    python      = '3.11.9-embed-amd64'
    torch       = '2.3.1+cu121'
    tts         = '0.22.0'
    model       = 'tts_models/multilingual/multi-dataset/xtts_v2'
    device      = $device
    license     = 'XTTS-v2 weights: Coqui Public Model License (CPML), non-commercial'
  } | ConvertTo-Json | Set-Content (Join-Path $InstallDir 'installed.json')

  Report 100 "XTTS environment ready ($device). Model (~1.8GB) downloads on first voice use."
  Write-Output "MOCHA_DONE|XTTS ready on $device"
} catch {
  Write-Output "MOCHA_ERROR|XTTS setup failed: $($_.Exception.Message)"
  exit 1
}
