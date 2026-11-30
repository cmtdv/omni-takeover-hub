# OmniTakeover Hub 技术架构说明

## 1. 系统总体结构

**OmniTakeover Hub** 运行于 **Windows 11** 主机，统一收敛云端 Bot 浏览器与本地物理手机（Android / iPhone），提供低延迟人工接管、同屏双视图协同及受白名单与熔断器保护的无人值守凭据盲注。

```mermaid
flowchart TB
    subgraph Win11["Windows 11 一体化总控主机"]
        UI["Next.js 15 统一监控墙 + 同屏双视图接管台"]
        Hub["Hub Server (Fastify + WebSocket + MCP + SQLite)"]
        Policy["精确 Origin/App 白名单与跨重启熔断器"]
        Vault["凭据引擎 (1Password SDK + Windows DPAPI Store)"]
        AndHost["Android 驱动 (ADB + scrcpy H.264 + UIAutomator2)"]
        IosKvm["iPhone KVM 驱动 (ESP32-S3 BLE HID + UxPlay AirPlay / UVC)"]
        IosWda["iPhone 可选测试驱动 (Loopback WDA USB)"]

        UI <--> Hub
        Hub <--> Policy
        Policy <--> Vault
        Hub <--> AndHost
        Hub <--> IosKvm
        Hub <--> IosWda
    end

    subgraph CloudBots["云端 Bot 浏览器集群"]
        BotA["Grok Bot / GPT Bot + Chromium + @omni-hub/cdp-sidecar"]
    end

    BotA <-->|"WSS 反向连接 + X25519/AES-GCM 密文信封"| Hub
```

---

## 2. 关键模块说明

1. **会话互斥租约 (`SessionRegistry` & `TakeoverLeaseManager`)**：管理七种设备状态（含 `PREVIEW_ONLY`、`AGENT_ACTIVE`、`AUTOFILL_IN_FLIGHT`、`NEED_HUMAN_TAKEOVER`、`HUMAN_TAKEOVER`、`CIRCUIT_BROKEN`、`OFFLINE`），确保人工接管期间 Agent 暂停。
2. **Windows DPAPI 凭据库 (`@omni-hub/dpapi-vault`)**：默认 `DPAPI_PROTECTOR_MODE=auto`，在支持 Platform Crypto Provider 的机器上采用 TPM + CurrentUser 双重保护，在未启用 TPM KSP 的主机上自动回退至原生 `CurrentUser DPAPI`，且拒绝静默降级已有的 TPM 密文库；写操作采用 SQLite `BEGIN IMMEDIATE` 事务锁保证进程异常退出后自动释放。
3. **标准 ESP32-S3 USB-to-BLE HID KVM (`IosEsp32KvmDriver` & `firmware/esp32-s3-ble-hid`)**：仅在人工持有接管租约时，将操作员鼠标与键盘事件 1:1 线性映射为标准 BLE HID 键盘与 `[0..10000]` 绝对指针报告，配合本地 `UxPlay` AirPlay 或 DirectShow UVC 视频流实现纯硬件级远程接管。
4. **同屏伴随视图 (`ConsoleApp`)**：在接管任一主设备时，可并排挂载在线手机画面，由操作员人工查看屏幕状态或验证码完成二次确认。
