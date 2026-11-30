# AGENTS.md — Instructions for Autonomous Coding Agents & Contributors

Welcome to **OmniTakeover Hub**. Read this file completely before modifying or extending any package in this repository.

## 1. Mission & System Context

**OmniTakeover Hub** runs on **Windows 11** as an all-in-one control center and device host that:
1. Aggregates remote **Cloud Bot Browsers** (e.g., Grok Bot, GPT Bot, Playwright/Puppeteer/Chromium instances) via a lightweight outbound CDP sidecar (`@omni-hub/cdp-sidecar`).
2. Aggregates **Real Physical Phones** attached to the Windows 11 host:
   - **Android** via `ADB` + `scrcpy` (low-latency H.264 stream & control) + `UIAutomator2`.
   - **iPhone** via standard **ESP32-S3 USB-to-BLE HID KVM** (standard Bluetooth Keyboard + Absolute Pointer with iOS AssistiveTouch) paired with local **AirPlay (`UxPlay`)** or **USB UVC capture**, plus an optional local loopback `WebDriverAgent (WDA)` USB driver (`IosWdaUsbDriver`).
3. Performs **Unattended Blind Autofill** supporting both **1Password** (`@1password/sdk` Service Accounts) and **Apple Passwords** (official CSV offline import + operator-confirmed clipboard capture into a **Windows DPAPI** encrypted store, plus TOTP generation).
4. Provides instant **Human-in-the-Loop (HITL) Live Takeover** with mutual-exclusion session locks and a **Side-by-Side Companion Viewport** so operators can view a paired phone alongside a cloud browser during 2FA or QR sign-in.

---

## 2. Non-Negotiable Security & Engineering Rules

1. **Zero Plaintext Credential Exposure to LLMs or Logs**
   - Plaintext passwords, TOTP seeds, TOTP codes, and `OP_SERVICE_ACCOUNT_TOKEN` values **MUST NEVER** be logged, stored in unencrypted SQLite columns, or returned in tool/API responses accessible to AI agents.
   - During blind password injection, outbound screenshots/streams are masked for at least 2 seconds.
2. **Strict Origin & Package Policy Verification**
   - For Cloud Browsers, verify the **top-level frame Origin** directly from CDP, rejecting cross-origin iframes or `http:` downgrades.
   - For mobile unattended injection (`AndroidScrcpyDriver` / `IosWdaUsbDriver`), verify both provisioned app scope and focused password/secure text field before injecting. Agentless hardware KVM (`IosEsp32KvmDriver`) is strictly for operator-controlled interactive takeover.
3. **Circuit Breaker on Auth Failure**
   - If unattended autofill fails `>= 2` consecutive times for the same `(deviceId, targetIdentifier)` within 10 minutes without leaving the login state, trip the circuit breaker (`CIRCUIT_BROKEN`), pause the bot, and escalate to human takeover.
4. **No Bypassing OS / Vendor Access Controls or Anti-Bot Defenses**
   - Never bypass OS credential protections, never implement trajectory/input spoofing to evade anti-bot or anti-fraud checks, and never silently intercept or forward SMS OTP messages in the background.

---

## 3. Verification Commands

- Install dependencies: `pnpm install`
- Typecheck all packages: `pnpm typecheck`
- Run all unit/integration tests: `pnpm test`
- Build all packages: `pnpm build`
