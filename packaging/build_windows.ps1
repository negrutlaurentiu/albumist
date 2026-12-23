# Builds dist\Albumist\ (PyInstaller) and, when Inno Setup is installed, dist\Albumist-<version>-setup.exe, copied
# into site\downloads\ for the local site.
#
#   powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1
#   powershell -ExecutionPolicy Bypass -File packaging\build_windows.ps1 -Python C:\Python312\python.exe
#
# Creates .venv\ (if missing) with the given Python 3.11+, installs app\requirements.txt + pyinstaller into it,
# builds, then runs iscc on packaging\installer.iss.
param(
    [string]$Python = "python"
)
$ErrorActionPreference = "Stop"

function Invoke-Checked {
    param([string]$Exe, [string[]]$Arguments)
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe $($Arguments -join ' ') failed with exit code $LASTEXITCODE" }
}

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

$VenvPy = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $VenvPy)) {
    Invoke-Checked $Python @("-m", "venv", (Join-Path $Root ".venv"))
}
Invoke-Checked $VenvPy @("-m", "pip", "install", "--upgrade", "pip")
Invoke-Checked $VenvPy @("-m", "pip", "install", "-r", "app\requirements.txt", "pyinstaller>=6.10")

$Init = Get-Content -Raw -Encoding UTF8 "app\albumist\__init__.py"
if ($Init -match "__version__\s*=\s*['""]([^'""]+)['""]") { $Version = $Matches[1] }
else { throw "No __version__ in app\albumist\__init__.py" }
Write-Host "Albumist $Version"

if (-not (Test-Path "packaging\icon\albumist.ico")) {
    Invoke-Checked $VenvPy @("packaging\make_icons.py")
}

Invoke-Checked $VenvPy @("-m", "PyInstaller", "--noconfirm", "--clean", "--distpath", "dist",
    "--workpath", "build\pyinstaller", "packaging\albumist.spec")

# The slideshow's MP4 export (PyAV) needs FFmpeg's DLLs inside the bundle (collected from site-packages\av.libs).
if (-not (Get-ChildItem -Path "dist\Albumist" -Recurse -Filter "avcodec*.dll" -ErrorAction SilentlyContinue)) {
    throw "PyAV's FFmpeg DLLs are missing from dist\Albumist"
}

$Iscc = $null
$Found = Get-Command iscc -ErrorAction SilentlyContinue
if ($Found) { $Iscc = $Found.Source }
if (-not $Iscc) {
    foreach ($Candidate in @(
            (Join-Path ${env:ProgramFiles(x86)} "Inno Setup 6\ISCC.exe"),
            (Join-Path $env:ProgramFiles "Inno Setup 6\ISCC.exe"),
            (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"))) {
        if ($Candidate -and (Test-Path $Candidate)) { $Iscc = $Candidate; break }
    }
}
if ($Iscc) {
    Invoke-Checked $Iscc @("/DAppVersion=$Version", "packaging\installer.iss")
    # The local site (site/serve.sh serves site\ only) links its download buttons to site\downloads\.
    $Setup = "dist\Albumist-$Version-setup.exe"
    New-Item -ItemType Directory -Force -Path "site\downloads" | Out-Null
    Copy-Item -Force $Setup "site\downloads\"
    Write-Host "Built $Setup (copied to site\downloads\)"
} else {
    Write-Warning "Inno Setup (iscc) not found: built dist\Albumist\ only. Install it from https://jrsoftware.org/isinfo.php for the installer."
}
