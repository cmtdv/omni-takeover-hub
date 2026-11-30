# AGENTS.md — Instructions for Codex & Autonomous Coding Agents

Welcome to **OmniTakeover Hub**. Read this file completely before planning or implementing any task in this repository.

## 1. Mission & System Context

**OmniTakeover Hub** runs primarily on **Windows 11** as an all-in-one control center and device host that:
1. Aggregates remote **Cloud Bot Browsers** (e.g., Grok Bot, GPT Bot, Playwright/Puppeteer/Chromium instances) via a lightweight outbound CDP sidecar (`@omni-hub/cdp-sidecar`).
2. Aggregates **Real Physical Phones** attached to the Windows 11 host:
   - **Android** via `ADB` + `scrcpy` (low-latency H.264 stream & control) + `UIAutomator2`.
   - **iPhone (Primary Anti-Risk Agentless Path)** via **ESP32-S3 Bluetooth BLE HID** (keyboard + absolute touch/pointer) + **AirPlay (`UxPlay`) / USB UVC capture card**, requiring zero sideloaded apps, zero developer certificate re-signing, and zero WDA detection risk. (Optional fallback driver interface for `pymobiledevice3` + `WDA` is also preserved).
3. Performs **7x24 Unattended Blind Autofill** supporting both **1Password** (`@1password/sdk` Service Accounts) and **Apple Passwords** (official CSV offline import + one-time ephemeral clipboard capture into a hardware-bound **Windows DPAPI** encrypted store, plus TOTP generation).
4. Provides instant **Human-in-the-Loop (HITL) Live Takeover** with strict mutual-exclusion session locks so human operators and AI bots never fight over mouse/touch focus.

---

## 2. Non-Negotiable Security & Engineering Rules

1. **Zero Plaintext Credential Exposure to LLMs or Logs**
   - Plaintext passwords, TOTP seeds, TOTP codes, and `OP_SERVICE_ACCOUNT_TOKEN` values **MUST NEVER** be logged (`console.log`, Pino/Winston, error messages), stored in unencrypted SQLite columns, or returned in tool/API responses accessible to AI agents.
   - During blind password injection on browser or mobile targets, freeze outbound LLM screenshots or apply a black bounding-box mask over password fields for at least 2 seconds around injection.
2. **Strict Origin & Package Policy Verification**
   - Never autofill based on untrusted agent hints alone.
   - For Cloud Browsers, verify the **top-level frame Origin** directly from CDP (`Target.getTargetInfo` / `Page.getFrameTree`), rejecting cross-origin iframes or `http:` downgrades unless explicitly whitelisted.
   - For Android, verify foreground `packageName`. For agentless iOS (`ESP32-S3 + AirPlay`), verify active app context via local visual anchor/OCR title check or explicit session binding before typing secrets over BLE HID.
3. **Circuit Breaker on Auth Failure**
   - If unattended autofill is triggered `>= 2` consecutive times for the same `(deviceId, originOrAppId)` within 10 minutes without leaving the login state, **trip the circuit breaker**, pause the bot, and escalate to `NEED_HUMAN_TAKEOVER` to prevent account lockouts or bans.
4. **No Bypassing OS / Vendor Access Controls**
   - Never attempt to reverse-engineer, hook, or bypass Apple iCloud Passwords' Windows Hello / SRP protection. Use only sanctioned flows: official iCloud CSV import (immediately encrypted with Windows `CryptProtectData` DPAPI and securely shredded) or user-initiated copy via ephemeral privacy-marked clipboard capture.
5. **Type Contract First**
   - `@omni-hub/shared-types` is the single source of truth for all cross-package protocols, state machines, and driver interfaces. Always update and typecheck `@omni-hub/shared-types` first when extending protocols.

---

## 3. Monorepo Layout

- `packages/shared-types` (`@omni-hub/shared-types`): Shared TypeScript interfaces, WebSocket protocol schemas, state machines, Vault types, and `Esp32BleHid` serial protocol definitions.
- `packages/dpapi-vault` (`@omni-hub/dpapi-vault`): Windows 11 DPAPI (`CryptProtectData` / `CryptUnprotectData`) encrypted credential storage, Apple Passwords CSV importer, TOTP generator (`otpauth`), and ephemeral clipboard listener.
- `packages/cdp-sidecar` (`@omni-hub/cdp-sidecar`): Lightweight Node/TS probe deployed alongside cloud bots (Grok Bot / GPT Bot) connecting local Chromium `--remote-debugging-port` to the Hub over outbound WebSocket.
- `apps/hub-server` (`@omni-hub/hub-server`): Fastify + WebSocket control plane, SQLite persistence, session lease lock manager, Policy & Circuit Breaker engine, 1Password SDK adapter, Android (`ADB`/`scrcpy`) host bridge, and iOS (`ESP32-S3 BLE HID + AirPlay/UVC`) host bridge.
- `apps/web-console` (`@omni-hub/web-console`): Next.js 15 operator console (1 FPS matrix wall, 30–60 FPS live takeover view, intervention queue, policy & vault management UI, side-by-side browser + phone SMS synergy view).
- `firmware/esp32-s3-ble-hid`: ESP32-S3 Arduino/ESP-IDF firmware implementing composite BLE HID (Keyboard + Absolute Digitizer/Mouse) driven over USB CDC Serial from Windows 11.
- `docs/ARCHITECTURE.md`: Full technical specification.
- `docs/TASKS.md`: Ordered task breakdown (`TASK-01` through `TASK-10`) with acceptance criteria.

---

## 4. Development & Verification Commands

- Install dependencies: `pnpm install`
- Typecheck all packages: `pnpm typecheck`
- Run all unit/integration tests: `pnpm test`
- Build all packages: `pnpm build`

Every PR / task completion **MUST** pass `pnpm typecheck` and `pnpm test` with zero errors, and include unit tests covering edge cases (especially policy rejections, circuit breaker trips, and protocol serialization).
