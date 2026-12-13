$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $PSScriptRoot
Push-Location $Root
try {
    python -m venv .local/voice-venv
    if ($LASTEXITCODE -ne 0) { throw 'Python virtual environment creation failed.' }
    & './.local/voice-venv/Scripts/python.exe' -m pip install piper-tts==1.8.0
    if ($LASTEXITCODE -ne 0) { throw 'Piper installation failed.' }
    & './.local/voice-venv/Scripts/python.exe' -m piper.download_voices nl_NL-mls-medium --data-dir .local/voices
    if ($LASTEXITCODE -ne 0) { throw 'Dutch voice download failed.' }
    Write-Output 'Local Dutch voice installed. Set VTO_LOCAL_VOICE=true in .env and restart VTO Studio.'
    Write-Output 'Read THIRD-PARTY-NOTICES.md for engine and dataset licensing.'
} finally { Pop-Location }
