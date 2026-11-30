# ESP32-S3 Standard BLE HID KVM Firmware

Standard USB-to-Bluetooth Low Energy composite HID KVM firmware (`TASK-09`) matching `packages/shared-types/src/ios-esp32-hid.ts`.

## Overview

1. **Standard Hardware KVM**: Exposes a standard BLE Keyboard (`Report ID 1`) and `[0..10000]` Absolute Pointer (`Report ID 2`) to an operator-owned iPhone (with iOS **Settings -> Accessibility -> Touch -> AssistiveTouch** enabled).
2. **USB CDC Serial Control**: Listens on USB Serial (`921600` baud) for newline-delimited JSON `Esp32HidCommand` frames from the Windows 11 Hub Host and replies with `Esp32HidAck` frames.
3. **Zero Input Logging**: Keystrokes and text payloads are never echoed back to serial or UART logs.

## Building & Flashing (PlatformIO)

```powershell
cd firmware/esp32-s3-ble-hid
pio run -t upload
```

## Pairing & Host Verification on Windows 11

1. Pair the iPhone via Bluetooth to **`OmniHub-BLE-KVM`** and enable **AssistiveTouch**.
2. Run the host verification script from the repository root:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\check-ios-esp32-kvm.ps1 -ComPort COM5
```
