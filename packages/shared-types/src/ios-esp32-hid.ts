import type { DeviceKind } from './device.js';

/**
 * Standard Operator USB-to-BLE HID KVM & Unified Mobile Driver Contracts
 *
 * Hardware KVM Strategy for iOS:
 *   ESP32-S3 Composite Bluetooth BLE HID (Standard Keyboard + Absolute Pointer)
 *   paired with an operator-owned iPhone (AssistiveTouch enabled), combined with
 *   local AirPlay (`UxPlay`) or USB UVC video capture for live operator takeover.
 */

export type IosControlBackend = 'esp32-ble-hid' | 'wda-usb';

export type IosVideoBackend = 'uxplay-airplay' | 'uvc-capture-card' | 'wda-mjpeg';

/**
 * Normalized coordinates in range [0, 10000] mapped linearly to HID Absolute Pointer Logical Max.
 */
export interface NormalizedPoint {
  xNorm: number; // 0..10000
  yNorm: number; // 0..10000
}

/**
 * Deterministic commands sent from Windows 11 `hub-server` over USB CDC Serial to ESP32-S3 KVM.
 */
export type Esp32HidCommand =
  | { cmd: 'PING'; seq: number }
  | { cmd: 'STATUS'; seq: number }
  | {
      cmd: 'CALIBRATE_SCREEN';
      seq: number;
      logicalWidth: number;
      logicalHeight: number;
    }
  | {
      cmd: 'POINTER_BUTTON';
      seq: number;
      action: 'down' | 'move' | 'up' | 'cancel';
      point: NormalizedPoint;
      button?: 'left' | 'right' | 'middle';
    }
  | {
      cmd: 'ABS_TAP';
      seq: number;
      point: NormalizedPoint;
    }
  | {
      cmd: 'LINEAR_SWIPE';
      seq: number;
      from: NormalizedPoint;
      to: NormalizedPoint;
      durationMs: number;
    }
  | {
      cmd: 'KEY_EVENT';
      seq: number;
      action: 'down' | 'up';
      key: string;
    }
  | {
      /**
       * Type printable ASCII text over BLE HID Keyboard.
       * `text` MUST NOT be persisted to logs.
       */
      cmd: 'KEY_TEXT';
      seq: number;
      text: string;
      sensitive?: boolean;
      pressEnterAfter?: boolean;
    }
  | {
      cmd: 'HOTKEY';
      seq: number;
      modifiers: Array<'CMD' | 'CTRL' | 'ALT' | 'SHIFT'>;
      key: string;
    };

export interface Esp32HidAck {
  seq: number;
  ok: boolean;
  bleConnected: boolean;
  error?: string;
}

export interface IosEsp32KvmConfig {
  deviceId: string;
  name: string;
  comPort: string; // e.g. "COM5" on Windows 11
  baudRate: number;
  width: number;
  height: number;
  videoSource:
    | { kind: 'uxplay-airplay'; rtpPort: number }
    | { kind: 'uvc-capture-card'; captureDevice: string; deviceNumber: number };
}

/**
 * Unified Mobile Driver interface implemented by:
 *   1. `AndroidScrcpyDriver` (ADB + scrcpy + UIAutomator2)
 *   2. `IosEsp32KvmDriver` (ESP32-S3 Standard BLE HID KVM + Local AirPlay/UVC Video)
 *   3. `IosWdaUsbDriver` (Local Loopback WebDriverAgent USB Session)
 */
export interface MobileDeviceDriver {
  readonly deviceId: string;
  readonly kind: Extract<DeviceKind, 'android-phone' | 'ios-phone'>;
  readonly backendName: 'android-scrcpy' | 'ios-esp32-ble-hid' | 'ios-wda-usb';

  connect(): Promise<void>;
  disconnect(): Promise<void>;

  launchApp(appIdentifier: string): Promise<void>;
  captureFrameJpeg(): Promise<Buffer>;

  tapNormalized(point: NormalizedPoint): Promise<void>;
  swipeNormalized(from: NormalizedPoint, to: NormalizedPoint, durationMs: number): Promise<void>;

  /**
   * Injects secret text into a verified target input without logging plaintext.
   */
  blindInjectText(options: {
    text: string;
    focusPoint?: NormalizedPoint;
    pressEnterAfter?: boolean;
    expectedAppIdentifier?: string;
  }): Promise<void>;
}
