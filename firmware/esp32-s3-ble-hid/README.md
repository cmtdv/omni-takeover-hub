# ESP32-S3 Composite BLE HID Firmware (Anti-Risk Agentless iOS Control)

This directory holds the ESP32-S3 firmware specification and implementation (`TASK-09`) corresponding to the TypeScript protocol contract in `packages/shared-types/src/ios-esp32-hid.ts`.

## Design Goals

1. **Zero iOS Agent / Zero Re-Signing**: Controls physical iPhones via standard Bluetooth Low Energy HID (**BLE Keyboard + Absolute Digitizer/Pointer** with iOS AssistiveTouch enabled).
2. **USB CDC High-Speed Bridge**: Connects to the Windows 11 Hub Host via USB Serial (`921600` baud), parsing newline-delimited JSON `Esp32HidCommand` messages and returning `Esp32HidAck` responses.
3. **Anti-Fraud Humanization**:
   - Cubic-bezier trajectory interpolation for swipes (`BEZIER_SWIPE`)
   - Sub-pixel coordinate micro-jitter on taps (`ABS_TAP`)
   - Randomized inter-keystroke delay during `KEY_TYPE`
   - Strict non-echoing of `sensitive: true` payloads over debug UART
