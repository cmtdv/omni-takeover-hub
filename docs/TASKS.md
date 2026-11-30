# OmniTakeover Hub 开发任务拆解清单 (Codex Execution Plan)

本文档将系统拆解为 **10 个原子级、边界清晰、可独立测试验收的开发任务**，并已同步至本仓库 **GitHub Issues**。建议按以下阶段与依赖顺序推进。

## 任务依赖拓扑

```mermaid
flowchart LR
    T1["TASK-01: 核心底座与互斥锁注册中心"] --> T2["TASK-02: Win11 DPAPI 凭据库与 Apple 密码导入"]
    T1 --> T3["TASK-03: 1Password SDK + TOTP + 熔断策略引擎"]
    T1 --> T4["TASK-04: 云端 Bot CDP Sidecar 探针与盲注"]
    T2 --> T5["TASK-05: Hub Server 网关 + E2EE 盲注编排 + MCP 工具"]
    T3 --> T5
    T4 --> T5
    T5 --> T6["TASK-06: Next.js 监控墙与实时接管控制台"]
    T5 --> T7["TASK-07: Android ADB + scrcpy + UIAutomator2 接入"]
    T5 --> T8["TASK-08: iPhone 无代理防风控驱动 (ESP32 BLE HID + AirPlay)"]
    T8 --> T9["TASK-09: ESP32-S3 复合蓝牙 HID 固件与校准脚本"]
    T6 --> T10["TASK-10: 云浏览器 × 真机同屏验证码协同与可选 WDA 扩展"]
    T7 --> T10
    T8 --> T10
```

---

## Milestone 1：核心底座与无人值守凭据引擎

### TASK-01：[Core] 初始化 Monorepo 测试流水线、SQLite 存储层与会话互斥锁注册中心
- **目标包**：`apps/hub-server`, `packages/shared-types`
- **实现内容**：
  1. 配置 Vitest 单元测试框架与全局 `pnpm typecheck` / `pnpm test` 流水线。
  2. 基于 `better-sqlite3`（或 Node `node:sqlite`）建立持久化 Schema：`devices`、`autofill_policies`、`credential_metadata`、`intervention_events`、`audit_logs`（严禁包含任何明文密码列）。
  3. 实现 `SessionRegistry` 与 `TakeoverLeaseManager`：管理设备状态流转（`AGENT_ACTIVE` / `AUTOFILL_IN_FLIGHT` / `NEED_HUMAN_TAKEOVER` / `HUMAN_TAKEOVER` / `CIRCUIT_BROKEN`），保证同一设备人工租约锁与 Bot 执行严格互斥，支持租约超时自动回收。
- **验收标准**：`pnpm typecheck` 与并发抢锁、租约过期回收单元测试全部通过。

### TASK-02：[Vault] 实现 Windows 11 DPAPI 硬件加密凭据库、Apple 密码 CSV 导入器与无痕剪贴板捕获桥
- **目标包**：`packages/dpapi-vault`
- **实现内容**：
  1. 封装 Windows 11 原生 DPAPI (`CryptProtectData` / `CryptUnprotectData`，绑定当前用户与 TPM) 加解密接口，并在非 Windows CI 环境下提供显式标记的内存 Mock Adapter 以便跨平台跑单测。
  2. 实现 Apple「iCloud 密码」标准导出 CSV 解析器（解析 `Title, URL, Username, Password, OTPAuth`），导入加密库后对原 CSV 文件执行覆写删除。
  3. 实现 Windows 无痕剪贴板一次性捕获助手（设置 `ExcludeClipboardContentFromMonitorProcessing` 与 `CanIncludeInClipboardHistory=false`，捕获后 100ms 内清空剪贴板）。
- **验收标准**：CSV 解析、URL 到标准 Origin 归一化、DPAPI 密文存取及日志零明文泄漏断言测试全部通过。

### TASK-03：[Vault] 集成 `@1password/sdk` 无人值守读取、TOTP 动态码生成与域名/包名熔断策略引擎
- **目标包**：`apps/hub-server/src/vault`, `apps/hub-server/src/policy`
- **实现内容**：
  1. 封装 `OnePasswordServiceAccountProvider`（读取 `OP_SERVICE_ACCOUNT_TOKEN`，支持按域名或 App 包名检索指定 Vault 条目）。
  2. 集成 `otpauth` 根据 `otpauth://totp/...` URI 实时计算 6 位动态验证码（剩余有效期 `< 3s` 时自动等待下一周期避免跨秒失效）。
  3. 实现 `AutofillPolicyEngine` 与 `CircuitBreaker`：严格校验真实顶层 `Origin` / `packageName` 白名单；同一 `(deviceId, targetIdentifier)` 连续 2 次未脱离登录态立即触发熔断并生成 `InterventionEvent`。
- **验收标准**：覆盖子域名欺骗拦截、`http` 降级拒绝、TOTP 计算、第 2 次失败自动熔断的完整单测。

---

## Milestone 2：云端 Bot 浏览器汇聚与实时接管控制台

### TASK-04：[Browser] 开发 `@omni-hub/cdp-sidecar` 旁路探针（适配 Grok Bot / GPT Bot）
- **目标包**：`packages/cdp-sidecar`
- **实现内容**：
  1. 连接本地 Chromium `--remote-debugging-port`，通过出站 WebSocket 注册至 `hub-server`，生成会话临时公私钥对用于接收 `BLIND_SECRET_INJECT` 密文包。
  2. 实现 CDP `Page.startScreencast` 动态帧率推流（默认 `1 FPS`，接管态 `30 FPS`）及 `HUMAN_INPUT_EVENT` 键鼠事件注入。
  3. 实现 DOM 登录框自动嗅探（仅信任顶层 Frame `Origin`）、React/Vue 受控输入框兼容盲注，以及盲注期间对密码框 `BoundingBox` 叠加黑色矩形遮罩。
- **验收标准**：使用本地 Headless Chromium 跑通帧采集、受控表单盲注与遮罩单测。

### TASK-05：[Server] 实现 Hub Server WebSocket 网关、E2EE 盲注编排器与 Agent MCP 挂起工具
- **目标包**：`apps/hub-server`
- **实现内容**：
  1. 搭建 Fastify HTTP API 与双路 WebSocket 网关（一路面向远端 Sidecar/设备桥，一路面向前端控制台实时画面与输入转发）。
  2. 串联 `LOGIN_FORM_DETECTED` -> `PolicyEngine` -> `Vault` -> E2EE 加密下发 `BLIND_SECRET_INJECT` 全链路，写入脱敏审计日志。
  3. 暴露标准 MCP Server 工具 `request_human_takeover(deviceId, reason, targetIdentifier)`，供任意云端 Agent 主动挂起求助并等待人工释放锁后返回。
- **验收标准**：端到端集成测试跑通“自动识别 -> 策略放行 -> 盲注成功”与“未授权站点 -> 自动转人工挂起”两条闭环。

### TASK-06：[UI] 开发 Next.js 15 统一监控矩阵墙、实时接管台与白名单策略界面
- **目标包**：`apps/web-console`
- **实现内容**：
  1. **多宫格巡检墙**：按状态分组展示所有云浏览器与真机实时画面卡（置顶标红 `NEED_HUMAN_TAKEOVER` 与 `CIRCUIT_BROKEN` 设备）。
  2. **单机毫秒级接管抽屉/全屏台**：高帧率画布渲染、坐标自适应映射、键鼠滚轮透传、「一键触发受控填密」、「手动导入 Apple 密码 / 无痕粘贴入库」、「完成并交还 Agent」按钮。
  3. **策略与审计中心**：配置 `Agent <-> 域名/包名 <-> 凭据条目` 白名单映射、重置熔断器、查看脱敏填密审计记录。
- **验收标准**：`pnpm build` 与前端类型检查零错误，核心交互组件具备测试覆盖。

---

## Milestone 3：Windows 11 安卓与 iPhone 无代理防风控真机接入

### TASK-07：[Android] 实现 Windows 11 ADB 热插拔发现、scrcpy 低延迟流转发与 UIAutomator2 无痕填密
- **目标包**：`apps/hub-server/src/bridges/android`
- **实现内容**：
  1. 实现 `AndroidScrcpyDriver`（遵循 `MobileDeviceDriver` 接口）：自动发现 USB / 无线 ADB 设备，拉起 `scrcpy-server` 转发视频流与触控事件。
  2. 通过 `UIAutomator2` 识别前台 `packageName` 及 `password="true"` 输入框，接入 `Vault` 执行无命令行痕迹的盲注。
- **验收标准**：Mock ADB / scrcpy 协议层单元测试通过，并提供 `scripts/setup-android-adb.ps1` 环境自检脚本。

### TASK-08：[iOS-AntiRisk] 实现 iPhone 无代理防风控驱动桥（ESP32-S3 串口 BLE HID + AirPlay/UVC + 视觉定位）
- **目标包**：`apps/hub-server/src/bridges/ios-esp32`
- **实现内容**：
  1. 实现 `IosEsp32BleHidDriver`（遵循 `MobileDeviceDriver` 与 `Esp32HidCommand` 契约）：通过 `serialport` 连接 Windows 11 COM 口，发送带序号确认（`seq/ack`）的 `ABS_TAP`（微抖动）、`BEZIER_SWIPE`（三阶贝塞尔拟人轨迹）、`KEY_TYPE`（随机键入间隔且 `sensitive: true` 零日志）与 `HOTKEY`（`CMD+Space` Spotlight 拉起 App）。
  2. 接入视频源适配器：支持从本地 `UxPlay`（AirPlay 镜像管道）或 `ffmpeg/DirectShow` USB UVC 采集卡抽帧推送至控制台。
  3. 实现可插拔 `VisualLoginDetector` 接口（默认提供基于本地 OCR / 模板锚点的登录框与 iOS 键盘顶部原生 iCloud 自动填充条坐标识别器）。
- **验收标准**：串口帧编解码、超时重传、贝塞尔轨迹点生成、敏感指令日志脱敏测试全部通过。

### TASK-09：[Firmware] 编写 ESP32-S3 复合蓝牙 BLE HID 固件与 Windows 11 坐标校准脚本
- **目标目录**：`firmware/esp32-s3-ble-hid`, `scripts/calibrate-ios-esp32.ps1`
- **实现内容**：
  1. 基于 ESP-IDF / Arduino-ESP32 (`NimBLE-Arduino`) 实现复合 BLE HID 设备（同时声明 Keyboard Report 与 Absolute Digitizer / Mouse `[0..10000]` Report，完美兼容 iOS AssistiveTouch 绝对定位）。
  2. 实现高速 USB CDC 串口 JSON 行协议解析器，执行按键序列、修饰键组合与平滑触控插值并回传 `Esp32HidAck`。
  3. 编写 `scripts/calibrate-ios-esp32.ps1`：在 Windows 11 一键检测 ESP32 COM 口、测试蓝牙连接状态并校准 iPhone 屏幕四角映射精度。
- **验收标准**：固件源码结构完整、附 PlatformIO / Arduino CLI 编译配置（`platformio.ini`）及协议自测用例。

### TASK-10：[Synergy] 实现“云浏览器 × 真实手机”同屏分栏协同、短信验证码自动回填与可选 WDA 驱动
- **目标包**：`apps/hub-server`, `apps/web-console`
- **实现内容**：
  1. **跨端同屏联动**：当云端 Bot 浏览器触发手机短信 2FA 或 App 扫码时，控制台支持在浏览器画面右侧并排挂载关联的受控真机实时画面。
  2. **验证码自动回填**：支持从受控 Android 真机最新通知/短信中按正则提取一次性验证码，经策略校验后自动填入关联云浏览器的验证码输入框。
  3. **可选 `IosWdaUsbDriver` 适配**：基于 `pymobiledevice3` RemoteXPC + WDA 实现 `MobileDeviceDriver` 备选驱动，满足纯 USB 数据线测试场景。
- **验收标准**：短信验证码提取匹配、跨设备会话绑定及驱动切换单测全部通过。
