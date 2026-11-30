#pragma once
#include <stdint.h>
#include <string.h>

// Standard USB HID Modifier Bits
static constexpr uint8_t HID_MOD_LCTRL  = 0x01;
static constexpr uint8_t HID_MOD_LSHIFT = 0x02;
static constexpr uint8_t HID_MOD_LALT   = 0x04;
static constexpr uint8_t HID_MOD_LGUI   = 0x08; // Command key on iOS/macOS

struct HidKeyStroke {
  uint8_t usage;
  uint8_t modifiers;
};

/**
 * Deterministic US-QWERTY printable ASCII [0x20..0x7E] to USB HID Usage lookup.
 */
inline bool mapAsciiToHid(char ch, HidKeyStroke& out) {
  out = {0, 0};
  if (ch >= 'a' && ch <= 'z') {
    out.usage = static_cast<uint8_t>(0x04 + (ch - 'a'));
    return true;
  }
  if (ch >= 'A' && ch <= 'Z') {
    out.usage = static_cast<uint8_t>(0x04 + (ch - 'A'));
    out.modifiers = HID_MOD_LSHIFT;
    return true;
  }
  if (ch >= '1' && ch <= '9') {
    out.usage = static_cast<uint8_t>(0x1E + (ch - '1'));
    return true;
  }
  if (ch == '0') {
    out.usage = 0x27;
    return true;
  }
  switch (ch) {
    case ' ':  out = {0x2C, 0}; return true;
    case '\n':
    case '\r': out = {0x28, 0}; return true;
    case '\t': out = {0x2B, 0}; return true;
    case '!':  out = {0x1E, HID_MOD_LSHIFT}; return true;
    case '@':  out = {0x1F, HID_MOD_LSHIFT}; return true;
    case '#':  out = {0x20, HID_MOD_LSHIFT}; return true;
    case '$':  out = {0x21, HID_MOD_LSHIFT}; return true;
    case '%':  out = {0x22, HID_MOD_LSHIFT}; return true;
    case '^':  out = {0x23, HID_MOD_LSHIFT}; return true;
    case '&':  out = {0x24, HID_MOD_LSHIFT}; return true;
    case '*':  out = {0x25, HID_MOD_LSHIFT}; return true;
    case '(':  out = {0x26, HID_MOD_LSHIFT}; return true;
    case ')':  out = {0x27, HID_MOD_LSHIFT}; return true;
    case '-':  out = {0x2D, 0}; return true;
    case '_':  out = {0x2D, HID_MOD_LSHIFT}; return true;
    case '=':  out = {0x2E, 0}; return true;
    case '+':  out = {0x2E, HID_MOD_LSHIFT}; return true;
    case '[':  out = {0x2F, 0}; return true;
    case '{':  out = {0x2F, HID_MOD_LSHIFT}; return true;
    case ']':  out = {0x30, 0}; return true;
    case '}':  out = {0x30, HID_MOD_LSHIFT}; return true;
    case '\\': out = {0x31, 0}; return true;
    case '|':  out = {0x31, HID_MOD_LSHIFT}; return true;
    case ';':  out = {0x33, 0}; return true;
    case ':':  out = {0x33, HID_MOD_LSHIFT}; return true;
    case '\'': out = {0x34, 0}; return true;
    case '"':  out = {0x34, HID_MOD_LSHIFT}; return true;
    case '`':  out = {0x35, 0}; return true;
    case '~':  out = {0x35, HID_MOD_LSHIFT}; return true;
    case ',':  out = {0x36, 0}; return true;
    case '<':  out = {0x36, HID_MOD_LSHIFT}; return true;
    case '.':  out = {0x37, 0}; return true;
    case '>':  out = {0x37, HID_MOD_LSHIFT}; return true;
    case '/':  out = {0x38, 0}; return true;
    case '?':  out = {0x38, HID_MOD_LSHIFT}; return true;
    default:   return false;
  }
}

inline uint8_t mapNamedKeyToHid(const char* name) {
  if (!name) return 0;
  if (strlen(name) == 1) {
    HidKeyStroke ks;
    if (mapAsciiToHid(name[0], ks)) return ks.usage;
  }
  if (strcasecmp(name, "ENTER") == 0 || strcasecmp(name, "RETURN") == 0) return 0x28;
  if (strcasecmp(name, "ESCAPE") == 0 || strcasecmp(name, "ESC") == 0) return 0x29;
  if (strcasecmp(name, "BACKSPACE") == 0) return 0x2A;
  if (strcasecmp(name, "TAB") == 0) return 0x2B;
  if (strcasecmp(name, "SPACE") == 0) return 0x2C;
  if (strcasecmp(name, "ARROW_RIGHT") == 0 || strcasecmp(name, "ARROWRIGHT") == 0) return 0x4F;
  if (strcasecmp(name, "ARROW_LEFT") == 0 || strcasecmp(name, "ARROWLEFT") == 0) return 0x50;
  if (strcasecmp(name, "ARROW_DOWN") == 0 || strcasecmp(name, "ARROWDOWN") == 0) return 0x51;
  if (strcasecmp(name, "ARROW_UP") == 0 || strcasecmp(name, "ARROWUP") == 0) return 0x52;
  return 0;
}
