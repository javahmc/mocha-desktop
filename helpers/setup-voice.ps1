<#
.SYNOPSIS
  Mocha Desktop v5 — one-time local voice setup (Piper TTS + whisper.cpp STT).
  Standalone twin of the in-app downloader (modules/voice-local.js): run this
  if you prefer doing it by hand, or to repair a partial setup. Idempotent —
  existing files are skipped. Nothing here runs automatically.

.DESCRIPTION
  Downloads into %APPDATA%\MochaDesktop\models\ :
    piper\    piper_windows_amd64.zip (rhasspy/piper 2023.11.14-2, ~22MB)
              + voices\en_US-amy-medium.onnx(.json) (HuggingFace, ~63MB)
    whisper\  whisper-bin-x64.zip (ggml-org/whisper.cpp latest CPU build, ~9MB)
              + ggml-base.en.bin (dictation, ~148MB)
              + ggml-tiny.en.bin (wake word "Hey Mocha", ~78MB)
  Total ~320MB. Mic audio never leaves this PC; these downloads are the
  only network traffic local voice ever makes.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File helpers\setup-voice.ps1
  powershell -ExecutionPolicy Bypass -File helpers\setup-voice.ps1 -SkipWake
  powershell -ExecutionPolicy Bypass -File helpers\setup-voice.ps1 -IncludeSmall
#>
[CmdletBinding()]
param(
  [string]$UserDataDir = (Join-Path $env:APPDATA 'MochaDesktop'),
  [switch]$SkipStt,
  [switch]$SkipWake,
  [switch]$IncludeSmall   # ggml-small.en.bin (~488MB) dictation upgrade
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

$PiperDir   = Join-Path $UserDataDir 'models\piper'
$WhisperDir = Join-Path $UserDataDir 'models\whisper'
New-Item -ItemType Directory -Force -Path $PiperDir, $WhisperDir | Out-Null

function Get-File([string]$Url, [string]$Dest, [string]$Label) {
  if (Test-Path $Dest) { Write-Host "  skip  $Label (already there)"; return }
  Write-Host "  get   $Label"
  Write-Host "        $Url"
  $part = "$Dest.part"
  Invoke-WebRequest -Uri $Url -OutFile $part -UseBasicParsing
  Move-Item -Force $part $Dest
}

function Expand-Zip([string]$Zip, [string]$Dest) {
  Write-Host "  unzip $Zip -> $Dest"
  Expand-Archive -LiteralPath $Zip -DestinationPath $Dest -Force
  Remove-Item $Zip -Force
}

Write-Host "Mocha local voice setup -> $UserDataDir\models"

# --- Piper TTS -------------------------------------------------------------
$piperExe = Get-ChildItem $PiperDir -Recurse -Filter 'piper.exe' -ErrorAction SilentlyContinue |
  Select-Object -First 1
if (-not $piperExe) {
  $zip = Join-Path $PiperDir 'piper_windows_amd64.zip'
  Get-File 'https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_windows_amd64.zip' `
    $zip 'Piper binary (~22MB)'
  Expand-Zip $zip $PiperDir
} else { Write-Host "  skip  Piper binary (already there)" }

$voiceDir = Join-Path $PiperDir 'voices'
New-Item -ItemType Directory -Force -Path $voiceDir | Out-Null
$voiceBase = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/amy/medium'
Get-File "$voiceBase/en_US-amy-medium.onnx" `
  (Join-Path $voiceDir 'en_US-amy-medium.onnx') 'Amy voice model (~63MB)'
Get-File "$voiceBase/en_US-amy-medium.onnx.json" `
  (Join-Path $voiceDir 'en_US-amy-medium.onnx.json') 'Amy voice config'

# --- whisper.cpp STT + wake ------------------------------------------------
if (-not $SkipStt -or -not $SkipWake) {
  $whisperExe = Get-ChildItem $WhisperDir -Recurse -Filter 'whisper-cli.exe' `
    -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $whisperExe) {
    $url = $null
    try {
      $rel = Invoke-RestMethod `
        'https://api.github.com/repos/ggml-org/whisper.cpp/releases/latest' `
        -Headers @{ 'User-Agent' = 'MochaDesktop/5.0' }
      $asset = $rel.assets | Where-Object { $_.name -eq 'whisper-bin-x64.zip' } |
        Select-Object -First 1
      if ($asset) { $url = $asset.browser_download_url }
    } catch { Write-Host "  (GitHub API unreachable, using pinned build)" }
    if (-not $url) {
      $url = 'https://github.com/ggml-org/whisper.cpp/releases/download/v1.8.4/whisper-bin-x64.zip'
    }
    $zip = Join-Path $WhisperDir 'whisper-bin-x64.zip'
    Get-File $url $zip 'whisper.cpp binary (~9MB, CPU build)'
    Expand-Zip $zip $WhisperDir
  } else { Write-Host "  skip  whisper.cpp binary (already there)" }
}

$modelBase = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main'
if (-not $SkipStt) {
  Get-File "$modelBase/ggml-base.en.bin" `
    (Join-Path $WhisperDir 'ggml-base.en.bin') 'Dictation model base.en (~148MB)'
}
if (-not $SkipWake) {
  Get-File "$modelBase/ggml-tiny.en.bin" `
    (Join-Path $WhisperDir 'ggml-tiny.en.bin') 'Wake-word model tiny.en (~78MB)'
}
if ($IncludeSmall) {
  Get-File "$modelBase/ggml-small.en.bin" `
    (Join-Path $WhisperDir 'ggml-small.en.bin') 'Dictation upgrade small.en (~488MB)'
}

Write-Host ""
Write-Host "Done. Restart Mocha (or tray -> voice status refresh) and she"
Write-Host "should speak with Piper. Wake word stays OFF until you flip"
Write-Host "tray -> 'Hey Mocha' wake word. Mic audio is processed locally"
Write-Host "only and never stored or transmitted."
