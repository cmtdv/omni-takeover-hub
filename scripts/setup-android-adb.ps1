[CmdletBinding()]
param(
    [string] $AdbPath = 'adb',
    [string] $FfmpegPath = 'ffmpeg',
    [string] $ScrcpyPath = 'scrcpy',
    [string] $ScrcpyServerPath,
    [ValidatePattern('^[0-9a-fA-F]{64}$')]
    [string] $ScrcpyServerSha256
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$adb = Get-Command $AdbPath -CommandType Application -ErrorAction SilentlyContinue
if (!$adb) {
    Write-Error 'ADB is unavailable. Install Android SDK Platform Tools or supply -AdbPath.'
}
$ffmpeg = Get-Command $FfmpegPath -CommandType Application -ErrorAction SilentlyContinue
if (!$ffmpeg) {
    Write-Error 'FFmpeg is unavailable. Supply -FfmpegPath for JPEG snapshots.'
}

$adbVersion = & $adb.Source version
if ($LASTEXITCODE -ne 0) { Write-Error 'ADB version check failed.' }
$adbVersion | Select-Object -First 1
$ffmpegVersion = & $ffmpeg.Source -version
if ($LASTEXITCODE -ne 0) { Write-Error 'FFmpeg version check failed.' }
$ffmpegVersion | Select-Object -First 1

$scrcpy = Get-Command $ScrcpyPath -CommandType Application -ErrorAction SilentlyContinue
if ($scrcpy) {
    $scrcpyVersion = & $scrcpy.Source --version
    if ($LASTEXITCODE -eq 0) { $scrcpyVersion | Select-Object -First 1 }
}

if (!$ScrcpyServerPath -or !$ScrcpyServerSha256) {
    Write-Error 'Supply the official scrcpy 3.3.3 server file and its trusted SHA-256.'
}
$server = Get-Item -LiteralPath $ScrcpyServerPath
if ($server.PSIsContainer) { Write-Error 'The scrcpy server must be a file.' }
$digest = (Get-FileHash -LiteralPath $server.FullName -Algorithm SHA256).Hash
if ($digest -ine $ScrcpyServerSha256) { Write-Error 'The scrcpy server SHA-256 did not match.' }
Write-Output 'scrcpy server SHA-256 verified.'

$devices = & $adb.Source devices -l
if ($LASTEXITCODE -ne 0) { Write-Error 'ADB device enumeration failed.' }
$authorized = @($devices | Where-Object { $_ -match '^\S+\s+device(?:\s|$)' }).Count
$unauthorized = @($devices | Where-Object { $_ -match '^\S+\s+unauthorized(?:\s|$)' }).Count
Write-Output "ADB authorized devices: $authorized"
Write-Output "ADB devices waiting for authorization: $unauthorized"
