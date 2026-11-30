# Hub server

Use `pnpm build` and `pnpm dev:server` from the workspace. The Hub loads the root `.env` and listens on loopback. For remote sidecars, terminate WSS at a trusted ingress and forward to the loopback listener.

`HUB_ACCESS_JSON` provisions operators, agents and sidecars independently. Each entry requires a unique secret token. Operator entries have an `operatorId`, agent entries have an `agentName`, and sidecar entries have a fixed `deviceId`, `agentName` and display `name`. Use separate random tokens with at least 32 URL-safe characters. Keep credentials in local configuration.

- `/api` exposes metadata, policy CRUD, redacted audit records, interventions and operator lease actions. Operator REST clients authenticate with their own bearer token.
- `/ws/sidecar` authenticates each provisioned browser by its own bearer token. A browser cannot claim another device ID or agent identity. The Hub masks console frames independently of the browser session during autofill.
- `/ws/console` provides operator-only frames and input. Web clients on allowed origins request a single-use ticket at `POST /api/console-ticket`, then offer the subprotocols `omni-console-v1` and `ticket.<ticket>`.
- `/mcp` serves stateless Streamable HTTP. Use the agent bearer token with `request_human_takeover`. The tool waits for acknowledged operator control and an explicit handback, and returns a fixed status. Device frames and vault contents stay outside MCP.

On Windows, Apple credential metadata is indexed from the local DPAPI vault at startup. An operator can register an authorized 1Password item through `POST /api/credentials/onepassword` with its item ID and bound target. Enabled policies must reference an exact target in that credential's metadata.

A circuit-open intervention is restored from SQLite on restart. Reset it through the operator endpoint, then complete and release a takeover to resume the agent.
