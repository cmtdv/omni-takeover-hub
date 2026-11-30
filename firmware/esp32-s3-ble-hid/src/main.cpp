#include <Arduino.h>
#include <NimBLEDevice.h>
#include <NimBLEHIDDevice.h>
#include <ArduinoJson.h>
#include "hid_descriptors.h"
#include "keymap_ascii.h"

/**
 * OmniTakeover Hub — Standard ESP32-S3 USB-to-BLE HID KVM Bridge Firmware
 *
 * Exposes a standard Bluetooth Low Energy Keyboard (Report ID 1) and
 * Absolute Pointer (Report ID 2, range 0..10000) controlled over USB CDC Serial
 * at 921600 baud using deterministic newline-delimited JSON frames.
 * Never echoes keystrokes or input payloads back over serial.
 */

static NimBLEHIDDevice* gHid = nullptr;
static NimBLECharacteristic* gKbdInput = nullptr;
static NimBLECharacteristic* gPtrInput = nullptr;
static volatile bool gBleConnected = false;

static String gSerialLine;
static uint16_t gLastX = 5000;
static uint16_t gLastY = 5000;

class KvmServerCallbacks : public NimBLEServerCallbacks {
  void onConnect(NimBLEServer* pServer, ble_gap_conn_desc* desc) override {
    gBleConnected = true;
    pServer->updateConnParams(desc->conn_handle, 6, 12, 0, 200);
  }
  void onDisconnect(NimBLEServer* pServer) override {
    gBleConnected = false;
    NimBLEDevice::startAdvertising();
  }
};

static uint16_t clampNorm(int val) {
  if (val < 0) return 0;
  if (val > 10000) return 10000;
  return static_cast<uint16_t>(val);
}

static void sendAck(long seq, bool ok, const char* errCode = nullptr) {
  JsonDocument doc;
  doc["seq"] = seq;
  doc["ok"] = ok;
  doc["bleConnected"] = gBleConnected;
  if (!ok && errCode != nullptr) {
    doc["error"] = errCode;
  }
  serializeJson(doc, Serial);
  Serial.print('\n');
}

static void sendPointerReport(uint8_t buttons, uint16_t xNorm, uint16_t yNorm) {
  if (!gBleConnected || !gPtrInput) return;
  gLastX = xNorm;
  gLastY = yNorm;
  AbsolutePointerHidReport report{buttons, xNorm, yNorm};
  gPtrInput->setValue(reinterpret_cast<uint8_t*>(&report), sizeof(report));
  gPtrInput->notify();
}

static void sendKeyboardReport(uint8_t modifiers, uint8_t keyUsage) {
  if (!gBleConnected || !gKbdInput) return;
  KeyboardHidReport report{modifiers, 0, {keyUsage, 0, 0, 0, 0, 0}};
  gKbdInput->setValue(reinterpret_cast<uint8_t*>(&report), sizeof(report));
  gKbdInput->notify();
}

static void releaseKeyboard() {
  sendKeyboardReport(0, 0);
}

static uint8_t parseButtonMask(const char* btn) {
  if (!btn || strcmp(btn, "left") == 0) return 0x01;
  if (strcmp(btn, "right") == 0) return 0x02;
  if (strcmp(btn, "middle") == 0) return 0x04;
  return 0x01;
}

static void handleCommandLine(const String& line) {
  JsonDocument doc;
  DeserializationError err = deserializeJson(doc, line);
  if (err) return;

  long seq = doc["seq"] | -1;
  const char* cmd = doc["cmd"] | "";
  if (seq < 0 || cmd[0] == '\0') return;

  if (strcmp(cmd, "PING") == 0 || strcmp(cmd, "STATUS") == 0 || strcmp(cmd, "CALIBRATE_SCREEN") == 0) {
    sendAck(seq, true);
    return;
  }

  if (!gBleConnected) {
    sendAck(seq, false, "ble_disconnected");
    return;
  }

  if (strcmp(cmd, "POINTER_BUTTON") == 0) {
    const char* action = doc["action"] | "";
    uint16_t x = clampNorm(doc["point"]["xNorm"] | gLastX);
    uint16_t y = clampNorm(doc["point"]["yNorm"] | gLastY);
    uint8_t mask = parseButtonMask(doc["button"] | "left");
    if (strcmp(action, "down") == 0 || strcmp(action, "move") == 0) {
      sendPointerReport(mask, x, y);
    } else {
      sendPointerReport(0, x, y);
    }
    sendAck(seq, true);
    return;
  }

  if (strcmp(cmd, "ABS_TAP") == 0) {
    uint16_t x = clampNorm(doc["point"]["xNorm"] | 0);
    uint16_t y = clampNorm(doc["point"]["yNorm"] | 0);
    sendPointerReport(0x01, x, y);
    delay(25);
    sendPointerReport(0x00, x, y);
    sendAck(seq, true);
    return;
  }

  if (strcmp(cmd, "LINEAR_SWIPE") == 0) {
    uint16_t x0 = clampNorm(doc["from"]["xNorm"] | 0);
    uint16_t y0 = clampNorm(doc["from"]["yNorm"] | 0);
    uint16_t x1 = clampNorm(doc["to"]["xNorm"] | 0);
    uint16_t y1 = clampNorm(doc["to"]["yNorm"] | 0);
    int durationMs = doc["durationMs"] | 200;
    if (durationMs < 16) durationMs = 16;
    if (durationMs > 5000) durationMs = 5000;
    int steps = durationMs / 16;
    if (steps < 1) steps = 1;

    sendPointerReport(0x01, x0, y0);
    for (int i = 1; i <= steps; i++) {
      delay(durationMs / steps);
      uint16_t cx = static_cast<uint16_t>(x0 + ((static_cast<int32_t>(x1) - x0) * i) / steps);
      uint16_t cy = static_cast<uint16_t>(y0 + ((static_cast<int32_t>(y1) - y0) * i) / steps);
      sendPointerReport(0x01, cx, cy);
    }
    sendPointerReport(0x00, x1, y1);
    sendAck(seq, true);
    return;
  }

  if (strcmp(cmd, "KEY_EVENT") == 0) {
    const char* action = doc["action"] | "";
    const char* key = doc["key"] | "";
    uint8_t usage = mapNamedKeyToHid(key);
    if (usage == 0) {
      sendAck(seq, false, "unsupported_key");
      return;
    }
    if (strcmp(action, "down") == 0) {
      sendKeyboardReport(0, usage);
    } else {
      releaseKeyboard();
    }
    sendAck(seq, true);
    return;
  }

  if (strcmp(cmd, "KEY_TEXT") == 0) {
    const char* text = doc["text"] | "";
    bool enterAfter = doc["pressEnterAfter"] | false;
    for (size_t i = 0; text[i] != '\0' && i < 300; i++) {
      HidKeyStroke ks;
      if (mapAsciiToHid(text[i], ks)) {
        sendKeyboardReport(ks.modifiers, ks.usage);
        delay(12);
        releaseKeyboard();
        delay(12);
      }
    }
    if (enterAfter) {
      sendKeyboardReport(0, 0x28);
      delay(12);
      releaseKeyboard();
    }
    sendAck(seq, true);
    return;
  }

  if (strcmp(cmd, "HOTKEY") == 0) {
    uint8_t modMask = 0;
    JsonArray mods = doc["modifiers"].as<JsonArray>();
    for (JsonVariant v : mods) {
      const char* m = v.as<const char*>();
      if (!m) continue;
      if (strcasecmp(m, "CMD") == 0) modMask |= HID_MOD_LGUI;
      else if (strcasecmp(m, "CTRL") == 0) modMask |= HID_MOD_LCTRL;
      else if (strcasecmp(m, "ALT") == 0) modMask |= HID_MOD_LALT;
      else if (strcasecmp(m, "SHIFT") == 0) modMask |= HID_MOD_LSHIFT;
    }
    uint8_t usage = mapNamedKeyToHid(doc["key"] | "");
    if (usage == 0) {
      sendAck(seq, false, "unsupported_key");
      return;
    }
    sendKeyboardReport(modMask, usage);
    delay(20);
    releaseKeyboard();
    sendAck(seq, true);
    return;
  }

  sendAck(seq, false, "unknown_cmd");
}

void setup() {
  Serial.begin(921600);
  gSerialLine.reserve(1024);

  NimBLEDevice::init("OmniHub-BLE-KVM");
  NimBLEDevice::setSecurityAuth(true, true, true);

  NimBLEServer* server = NimBLEDevice::createServer();
  server->setCallbacks(new KvmServerCallbacks());

  gHid = new NimBLEHIDDevice(server);
  gKbdInput = gHid->inputReport(1);
  gPtrInput = gHid->inputReport(2);

  gHid->manufacturer()->setValue("OmniTakeover");
  gHid->pnp(0x02, 0xE502, 0xA111, 0x0110);
  gHid->hidInfo(0x00, 0x01);
  gHid->reportMap(const_cast<uint8_t*>(COMPOSITE_KVM_HID_REPORT_MAP), sizeof(COMPOSITE_KVM_HID_REPORT_MAP));
  gHid->startServices();

  NimBLEAdvertising* adv = server->getAdvertising();
  adv->setAppearance(HID_KEYBOARD);
  adv->addServiceUUID(gHid->hidService()->getUUID());
  adv->start();
}

void loop() {
  while (Serial.available() > 0) {
    char c = static_cast<char>(Serial.read());
    if (c == '\n') {
      if (gSerialLine.length() > 0) {
        handleCommandLine(gSerialLine);
        gSerialLine = "";
      }
    } else if (c != '\r') {
      if (gSerialLine.length() < 2048) {
        gSerialLine += c;
      } else {
        gSerialLine = "";
      }
    }
  }
}
