# Chromium sidecar

Embed `CdpSidecar.connect(options)` in the agent host and pass its `AgentPauseGate`. Wrap every agent operation affecting the attached tab in `gate.run()`. The gate starts paused and on takeover drains outstanding work before acknowledging the Hub lease. Independent CDP clients must use the same gate or be kept disconnected during operator control.

Use a dedicated Chromium profile and loopback remote debugging endpoint. For an HTTP CDP endpoint, specify the target ID if several eligible tabs exist. Configure only the exact authorized autofill origins for this browser. The Hub connection uses WSS outside loopback and an authorization header. Keep the Hub token in host configuration.

Login inspection runs against the verified top-level Chromium document. Each distinct candidate receives a short-lived, single-use form token. The encrypted envelope binds that token, device, origin and request settings. Automatic submit requires a same-origin POST form.

Before filling, the sidecar sends a black viewport frame. It keeps that document blacked out for the rest of its lifetime and withholds raw frames for at least two seconds after the fill. This also protects visible one-time code inputs and avoids misaligned masks after scrolling or zooming. Operator keystrokes, CDP payloads and credential content are excluded from diagnostics.

The Chromium integration test uses a temporary profile, fixture credentials and loopback-only test servers. To point it at another locally installed Chromium-based executable, set `OMNI_TEST_CHROME_PATH`.
