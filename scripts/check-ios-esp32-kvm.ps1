param(
  [string]$ComPort = "",
  [int]$BaudRate = 921600
)

$ErrorActionPreference = "Stop"

Write-Host "=== OmniTakeover Hub: ESP32-S3 BLE KVM Host Check ==="
$ports = [System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object
if (-not $ports -or $ports.Count -eq 0) {
  Write-Host "No serial COM ports detected on this Windows 11 host."
  exit 0
}

Write-Host ("Detected COM ports: " + ($ports -join ", "))
if (-not $ComPort) {
  Write-Host "Pass -ComPort COMx to run an interactive PING handshake."
  exit 0
}

if ($ComPort -notmatch '^COM[1-9][0-9]{0,2}$') {
  throw "Invalid COM port format: $ComPort"
}

$sp = New-Object System.IO.Ports.SerialPort($ComPort, $BaudRate, [System.IO.Ports.Parity]::None, 8, [System.IO.Ports.StopBits]::One)
$sp.NewLine = "`n"
$sp.ReadTimeout = 2000
$sp.WriteTimeout = 2000
$sp.DtrEnable = $true
$sp.RtsEnable = $true

try {
  $sp.Open()
  $sp.DiscardInBuffer()
  $sp.WriteLine('{"cmd":"PING","seq":1}')
  $reply = $sp.ReadLine()
  Write-Host "ESP32 KVM reply: $reply"
} finally {
  if ($sp.IsOpen) { $sp.Close() }
  $sp.Dispose()
}
