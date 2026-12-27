<#
.SYNOPSIS
  Mocha Desktop v5.1 — one-time XTTS-v2 voice-cloning setup (Windows).

.DESCRIPTION
  Builds a self-contained Python environment for XTTS-v2 under
  %APPDATA%\MochaDesktop\models\xtts\ :
    python\       full CPython 3.11 (NuGet, headers incl.; no system Python touched)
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

  # ---- 1. Full Python 3.11 (NuGet, with headers) ---------------------
  # Embeddable Python has no Include/Python.h, so TTS's monotonic_align
  # C extension cannot compile. NuGet 'python' package is the full
  # distribution (Include/, libs/, Lib/, pip) in a zip: tools\ is the
  # install root. Existing embeddable envs migrate: site-packages
  # (torch! ~2.5GB) and Scripts are preserved across the swap.
  $headers = Join-Path $pythonDir 'Include\Python.h'
  if (-not (Test-Path $headers)) {
    Report 2 'Downloading full Python 3.11 (NuGet, with headers)…'
    $pyZip = Join-Path $InstallDir 'python-nuget.zip'
    $pyTmp = Join-Path $InstallDir 'python-nuget-tmp'
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 120 `
      -Uri 'https://www.nuget.org/api/v2/package/python/3.11.9' `
      -OutFile $pyZip
    Report 5 'Extracting Python (preserving installed packages)…'
    if (Test-Path $pyTmp) { Remove-Item $pyTmp -Recurse -Force }
    Expand-Archive -LiteralPath $pyZip -DestinationPath $pyTmp -Force
    Remove-Item $pyZip -Force
    $tools = Join-Path $pyTmp 'tools'
    if (-not (Test-Path (Join-Path $tools 'Include\Python.h'))) {
      throw 'NuGet Python package missing Include/Python.h'
    }
    $keepSite = Join-Path $InstallDir 'site-packages-keep'
    $keepScripts = Join-Path $InstallDir 'Scripts-keep'
    foreach ($keep in @($keepSite, $keepScripts)) {
      if (Test-Path $keep) { Remove-Item $keep -Recurse -Force }
    }
    $oldSite = Join-Path $pythonDir 'Lib\site-packages'
    if (Test-Path $oldSite) { Move-Item $oldSite $keepSite }
    $oldScripts = Join-Path $pythonDir 'Scripts'
    if (Test-Path $oldScripts) { Move-Item $oldScripts $keepScripts }
    if (Test-Path $pythonDir) { Remove-Item $pythonDir -Recurse -Force }
    Move-Item $tools $pythonDir
    Remove-Item $pyTmp -Recurse -Force -ErrorAction SilentlyContinue
    if (Test-Path $keepSite) {
      $newSite = Join-Path $pythonDir 'Lib\site-packages'
      if (Test-Path $newSite) { Remove-Item $newSite -Recurse -Force }
      Move-Item $keepSite $newSite
    }
    if (Test-Path $keepScripts) {
      $newScripts = Join-Path $pythonDir 'Scripts'
      if (Test-Path $newScripts) {
        Copy-Item (Join-Path $keepScripts '*') $newScripts -Recurse -Force
        Remove-Item $keepScripts -Recurse -Force
      } else { Move-Item $keepScripts $newScripts }
    }
  } else {
    Report 5 'Full Python already present (headers found)'
  }

  # ---- 2. pip ---------------------------------------------------------
  # v5.5.11: detect pip by asking Python itself (`python -m pip`), not by
  # looking for Scripts\pip.exe — pip can be fully installed (module in
  # site-packages, e.g. via ensurepip) while that exe check misleads, and
  # the old flow then sat on an unbounded get-pip.py download at 8%
  # forever. Every web request in this step now has a hard timeout: a
  # stalled network must produce a visible error, never an infinite 8%.
  Report 8 'Bootstrapping pip…'
  $getPip = Join-Path $InstallDir 'get-pip.py'
  function Test-Pip {
    & $pythonExe -m pip --version 2>$null | Out-Null
    return ($LASTEXITCODE -eq 0)
  }
  if (Test-Pip) {
    $pipVer = (& $pythonExe -m pip --version 2>$null | Select-Object -First 1)
    Report 10 "pip already installed ($pipVer) — skipping bootstrap"
  } else {
    & $pythonExe -m ensurepip --upgrade 2>$null | Out-Null
    if (-not (Test-Pip)) {
      Invoke-WebRequest -UseBasicParsing -TimeoutSec 60 -Uri 'https://bootstrap.pypa.io/get-pip.py' -OutFile $getPip
      & $pythonExe $getPip --no-warn-script-location | Out-Null
      Remove-Item $getPip -Force -ErrorAction SilentlyContinue
    }
    if (-not (Test-Pip)) { throw 'pip bootstrap failed (see setup-xtts.log)' }
    Report 10 'pip bootstrapped'
  }
  # v5.5: no pip self-upgrade on re-runs (avoids surprise re-downloads)

  # ---- 3. PyTorch with CUDA (RTX 3080) --------------------------------
  & $pythonExe -c "import torch, torchaudio" 2>$null
  if ($LASTEXITCODE -eq 0) {
    Report 60 'PyTorch already installed — skipping the 2.5GB download'
  } else {
    Report 15 'Installing PyTorch CUDA (~2.5GB, the big one — go get coffee)…'
    & $pythonExe -m pip install torch==2.3.1 torchaudio==2.3.1 `
      --index-url https://download.pytorch.org/whl/cu121 --quiet
    if ($LASTEXITCODE -ne 0) { throw "PyTorch install failed (exit $LASTEXITCODE)" }
  }

  # ---- 4. Coqui TTS (XTTS-v2) -----------------------------------------
  # TTS 0.22.0 setup.py imports numpy at build time; build isolation env
  # lacks it -> ModuleNotFoundError (numpy, then Cython). Preinstall
  # numpy+Cython+build tools, then
  # install with --no-build-isolation so setup.py sees them.
  Report 65 'Installing numpy + build tools…'
  & $pythonExe -m pip install 'numpy==1.26.4' 'Cython==0.29.37' setuptools wheel --quiet
  if ($LASTEXITCODE -ne 0) { throw "numpy/build-tools install failed (exit $LASTEXITCODE)" }
  Report 70 'Installing Coqui TTS (XTTS-v2)…'
  # Prefer the prebuilt cp311 win_amd64 wheel: no C compile at all.
  & $pythonExe -m pip install 'TTS==0.22.0' --only-binary=:all: --quiet
  if ($LASTEXITCODE -ne 0) {
    Report 75 'No wheel — building TTS from source (headers present)…'
    & $pythonExe -m pip install 'TTS==0.22.0' --no-build-isolation --quiet
    if ($LASTEXITCODE -ne 0) { throw "Coqui TTS install failed (exit $LASTEXITCODE). Source build also needs MSVC Build Tools." }
  }
  # v5.5.19: pin transformers to the generation TTS 0.22 was built for.
  # TTS declares transformers>=4.33 unpinned, so a fresh install pulls
  # transformers 5.x, which removed BeamSearchScorer — the XTTS model
  # then dies at load with an ImportError (live incident, 2026-12-27:
  # engine "installed" but every load crashed until 4.40.2 was pinned).
  Report 82 'Pinning transformers 4.40.2 (TTS 0.22 compatibility)…'
  & $pythonExe -m pip install 'transformers==4.40.2' --quiet
  if ($LASTEXITCODE -ne 0) { throw "transformers pin failed (exit $LASTEXITCODE)" }

  # ---- 5. Verify --------------------------------------------------------
  Report 92 'Verifying install…'
  # Import BeamSearchScorer explicitly: it is the exact symbol whose
  # removal in transformers 5.x broke the engine — a bare TTS import
  # does NOT exercise it, so the old check passed a broken install.
  $check = & $pythonExe -c "import torch; from transformers import BeamSearchScorer; from TTS.api import TTS; print('cuda' if torch.cuda.is_available() else 'cpu')"
  if ($LASTEXITCODE -ne 0) { throw 'Verification import failed' }
  $device = ($check | Select-Object -Last 1).Trim()

  @{
    installedAt = (Get-Date).ToString('o')
    python      = '3.11.9-nuget-full'
    torch       = '2.3.1+cu121'
    tts         = '0.22.0'
    transformers = '4.40.2'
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
