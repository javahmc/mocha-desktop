<#
.SYNOPSIS
  Mocha Desktop v5 — local brain (Ollama) check + optional model pull.
  This script NEVER installs Ollama for you. Without -Pull it only reports
  status and prints the exact commands. With -Pull it pulls the two
  recommended models for an RTX 3080 (10GB VRAM) using your existing
  Ollama install.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File helpers\setup-brain.ps1
  powershell -ExecutionPolicy Bypass -File helpers\setup-brain.ps1 -Pull
  powershell -ExecutionPolicy Bypass -File helpers\setup-brain.ps1 -Pull -SkipVision
#>
[CmdletBinding()]
param(
  [switch]$Pull,        # actually pull models (explicit opt-in)
  [switch]$SkipVision,  # chat model only
  [string]$OllamaUrl = 'http://localhost:11434'
)

$ErrorActionPreference = 'Continue'

Write-Host "Mocha local brain check ($OllamaUrl)"

$ollama = Get-Command ollama -ErrorAction SilentlyContinue
if (-not $ollama) {
  Write-Host ""
  Write-Host "Ollama is not installed (or not on PATH). One-time setup:"
  Write-Host "  1. Install Ollama for Windows: https://ollama.com/download"
  Write-Host "  2. Re-run this script with -Pull, or pull by hand:"
  Write-Host "       ollama pull qwen2.5:7b     (~4.7GB chat, fits 3080 10GB)"
  Write-Host "       ollama pull qwen2.5vl:7b   (~6GB vision for screen quips)"
  Write-Host "  3. Tray menu -> Local brain -> pick model. Offline Mocha."
  exit 1
}
Write-Host "  ollama CLI: $($ollama.Source)"

try {
  $tags = Invoke-RestMethod "$OllamaUrl/api/tags" -TimeoutSec 3
  $installed = @($tags.models | ForEach-Object { $_.name })
  Write-Host "  server: running, $($installed.Count) model(s) installed"
  $installed | ForEach-Object { Write-Host "    - $_" }
} catch {
  Write-Host "  server: not responding at $OllamaUrl"
  Write-Host "  Start it with:  ollama serve   (or launch the Ollama app)"
  if (-not $Pull) { exit 1 }
}

$wanted = @('qwen2.5:7b')
if (-not $SkipVision) { $wanted += 'qwen2.5vl:7b' }

foreach ($model in $wanted) {
  if ($installed -contains $model) {
    Write-Host "  skip  $model (already pulled)"
  } elseif ($Pull) {
    Write-Host "  pull  $model ..."
    & ollama pull $model
  } else {
    Write-Host "  todo  ollama pull $model   (re-run with -Pull to do it)"
  }
}

Write-Host ""
Write-Host "Local replies are labeled 'local Mocha' in the bubble and logged"
Write-Host "to %APPDATA%\MochaDesktop\local-brain-log.jsonl for bridge sync."
Write-Host "Cloud Mocha remains the one with memory, tools, and job context."
