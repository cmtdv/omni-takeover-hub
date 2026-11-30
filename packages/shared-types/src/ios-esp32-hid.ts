import type { BoundingBox, DeviceKind } from './device.js';

/**
 * Anti-Risk Agentless iOS & Unified Mobile Driver Contracts
 *
 * Primary iOS Strategy:
 *   ESP32-S3 Composite Bluetooth BLE HID (Keyboard + Absolute Touch/Mouse Digitizer)
 *   + AirPlay Receiver (UxPlay on Windows 11) or USB UVC HDMI Capture Card.
 *
 * Why:
 *   - Zero sideloaded IPA / WebDriverAgent on the iPhone
 *   - Zero developer certificate expiration / 7-day re-signing maintenance
 *   - Indistinguishable from physical Bluetooth keyboard & AssistiveTouch pointer to strict anti-fraud SDKs
 */

export type IosControlBackend = 'esp32-ble-hid' | 'wda-usb';

export type IosVideoBackend = 'uxplay-airplay' | 'uvc-capture-card' | 'wda-mjpeg';

/**
 * Normalized coordinates in range [0, 10000] mapped to HID Digitizer / Absolute Pointer Logical Max
 */
export interface NormalizedPoint {
  xNorm: number; // 0..10000
  yNorm: number; // 0..10000
}

/**
 * Commands sent from Windows 11 `hub-server` over USB CDC Serial (115200/921600 baud) to ESP32-S3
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
      /** Move pointer & tap with optional human-like micro-jitter */
      cmd: 'ABS_TAP';
      seq: number;
      point: NormalizedPoint;
      holdMs?: number;
      jitterRangeNorm?: number;
    }
  | {
      /** Humanized cubic-bezier swipe trajectory to avoid linear bot velocity signatures */
      cmd: 'BEZIER_SWIPE';
      seq: number;
      from: NormalizedPoint;
      to: NormalizedPoint;
      durationMs: number;
      controlPointJitter?: number;
    }
  | {
      /**
       * Type text over BLE HID Keyboard with randomized inter-keystroke cadence.
       * NOTE: `text` field MUST NOT be persisted to serial debug logs when `sensitive` is true.
       */
      cmd: 'KEY_TYPE';
      seq: number;
      text: string;
      sensitive: boolean;
      minDelayMs?: number;
      maxDelayMs?: number;
      pressEnterAfter?: boolean;
    }
  | {
      cmd: 'HOTKEY';
      seq: number;
      modifiers: Array<'CMD' | 'CTRL' | 'ALT' | 'SHIFT'>;
      key: string; // e.g. 'h' (Cmd+H Home on iOS), 'space' (Spotlight), 'a', 'v', 'BACKSPACE', 'ENTER'
    };

export interface Esp32HidAck {
  seq: number;
  ok: boolean;
  bleConnected: boolean;
  pairedDeviceMac?: string;
  error?: string;
}

export interface IosEsp32DeviceConfig {
  deviceId: string;
  name: string;
  comPort: string; // e.g. "COM5" on Windows 11
  baudRate: number;
  videoSource:
    | { kind: 'uxplay-airplay'; deviceNameFilter: string; localRtspOrPipeUrl: string }
    | { kind: 'uvc-capture-card'; videoDeviceIndex: number; width: number; height: number; fps: number };
  screenLogicalSize: { width: number; height: number };
}

/**
 * Because agentless ESP32+AirPlay mode does not read iOS private accessibility trees via WDA,
 * this interface abstracts local visual/OCR login field detection on captured video frames.
 */
export interface VisualAuthFieldDetection {
  detectedAppIdentifier?: string; // Matched via visual header/icon anchor or operator session tag
  usernameBox?: BoundingBox;
  passwordBox?: BoundingBox;
  totpBox?: BoundingBox;
  submitButtonBox?: BoundingBox;
  iosSystemAutofillBarBox?: BoundingBox; // Native iCloud Keychain bar above iOS keyboard
  confidence: number;
}

export interface VisualLoginDetector {
  inspectFrame(frameJpeg: Buffer, hintAppId?: string): Promise<VisualAuthFieldDetection | null>;
}

/**
 * Unified Mobile Driver interface implemented by:
 *   1. `AndroidScrcpyDriver` (ADB + scrcpy + UIAutomator2)
 *   2. `IosEsp32BleHidDriver` (ESP32-S3 BLE HID + UxPlay AirPlay / UVC Capture — Primary Anti-Risk)
 *   3. `IosWdaUsbDriver` (pymobiledevice3 + WebDriverAgent — Optional USB Software Fallback)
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
   * Injects secret text into currently focused input or target coordinates without logging plaintext.
   */
  blindInjectText(options: {
    text: string;
    focusPoint?: NormalizedPoint;
    pressEnterAfter?: boolean;
    expectedAppIdentifier?: string;
  }): Promise<void>;
}
