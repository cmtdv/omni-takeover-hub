# Hub server

Use `pnpm build` and `pnpm dev:server` from the workspace. The Hub loads the root `.env` and listens on loopback. For remote sidecars, terminate WSS at a trusted ingress and forward to the loopback listener.

`HUB_ACCESS_JSON` provisions operators, agents and sidecars independently. Each entry requires a unique secret token. Operator entries have an `operatorId`, agent entries have an `agentName`, and sidecar entries have a fixed `deviceId`, `agentName` and display `name`. Use separate random tokens with at least 32 URL-safe characters. Keep credentials in local configuration.

- `/api` exposes metadata, policy CRUD, redacted audit records, interventions and operator lease actions. Operator REST clients authenticate with their own bearer token.
- `/ws/sidecar` authenticates each provisioned browser by its own bearer token. A browser cannot claim another device ID or agent identity. The Hub masks console frames independently of the browser session during autofill.
- `/ws/console` provides operator-only frames and input. Web clients on allowed origins request a single-use ticket at `POST /api/console-ticket`, then offer the subprotocols `omni-console-v1` and `ticket.<ticket>`.
- `/mcp` serves stateless Streamable HTTP. Use the agent bearer token with `request_human_takeover`. The tool waits for acknowledged operator control and an explicit handback, and returns a fixed status. Device frames and vault contents stay outside MCP.

On Windows, Apple credential metadata is indexed from the local DPAPI vault at startup. An operator can register an authorized 1Password item through `POST /api/credentials/onepassword` with its item ID and bound target. Enabled policies must reference an exact target in that credential's metadata.

A circuit-open intervention is restored from SQLite on restart. Reset it through the operator endpoint, then complete and release a takeover to resume the agent.

## Android host

Run `scripts/setup-android-adb.ps1` with the official [scrcpy 3.3.3 release](https://github.com/Genymobile/scrcpy/releases/tag/v3.3.3) server file and its trusted SHA-256. The Windows Hub also needs Android SDK Platform Tools and FFmpeg. Only explicitly provisioned devices that have already granted ADB authorization can connect. ADB pairing and permission prompts are handled by Android.

`HUB_ANDROID_JSON` has `scrcpyServerPath`, `scrcpyServerSha256` and `bindings`. Each binding has `serial`, `deviceId`, `name`, `agentName` and `allowedApps`. The optional `uiAutomator2` member holds a loopback Appium `endpoint` and the `sessionId` of a separately provisioned UIAutomator2 session. Use the same authorized serial in its `appium:udid` capability. Without that session the device can still be monitored and manually controlled.

Android autofill checks the current package, focused password control, provisioned app list, exact policy, and credential binding before writing supported printable ASCII through the scrcpy control socket. Clipboard sync and audio are disabled. Raw video is withheld during autofill and for the rest of the affected app's foreground session. The bridge respects Android's screenshot restrictions. On an unsupported field or unverified package, use manual takeover.

The matrix samples H.264 keyframes and an active takeover receives the full stream. Use a secure browser context with H.264 WebCodecs support. The hardware and codec determine end-to-end latency.
## Windows UVC preview

Set `HUB_UVC_PREVIEW_JSON` to enable a local iPhone capture-card preview. Leave it empty to keep capture disabled. Select the video input by its DirectShow device name. If the name is duplicated, set the zero-based `deviceNumber`.

```json
{"deviceId":"ios-preview","name":"iPhone preview","captureDevice":"USB Video","deviceNumber":0,"width":1280,"height":720}
```

The host needs FFmpeg with DirectShow support. Use the video input name printed by `ffmpeg -hide_banner -list_devices true -f dshow -i dummy` on the Windows host. The adapter streams one JPEG per second to authenticated operator consoles. It opens only the configured video input and does not record frames or transmit audio. Preview devices do not have a control lease or a browser login target. If the capture stops, fix the local input and restart the Hub.
