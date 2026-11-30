# OmniTakeover Hub 技术架构规范

## 1. 系统设计定位

**OmniTakeover Hub** 部署于 **Windows 11** 主机，作为多云 AI Agent（如 Grok Bot、GPT Bot）浏览器集群与本地物理手机（**Android + iPhone**）的统一监控、人工随时接管（HITL）及 **7×24 无人值守零信任自动填密中心**。

---

## 2. 总体拓扑结构

```mermaid
flowchart TB
    subgraph Win11["Windows 11 一体化总控主机"]
        UI["Next.js 统一监控与接管控制台"]
        Hub["Hub Server (Fastify + WebSocket + SQLite)"]
        Policy["白名单校验与连续失败熔断引擎"]
        Vault["无人值守凭据引擎 (1Password SDK + Windows DPAPI)"]
        AndHost["Android 驱动栈 (ADB + scrcpy + UIAutomator2)"]
        IosEsp32["iPhone 防风控驱动栈 (ESP32-S3 BLE HID + UxPlay AirPlay / UVC)"]

        UI <--> Hub
        Hub <--> Policy
        Policy <--> Vault
        Hub <--> AndHost
        Hub <--> IosEsp32
    end

    subgraph CloudBots["云端 Bot 浏览器集群"]
        BotA["Grok Bot + Chromium + @omni-hub/cdp-sidecar"]
        BotB["GPT Bot + Chromium + @omni-hub/cdp-sidecar"]
    end

    subgraph Devices["物理真机"]
        Android["Android 真机 (USB / Wireless ADB)"]
        IPhone["iPhone 真机 (零越狱 · 零代理 · 蓝牙 HID + AirPlay/HDMI)"]
    end

    BotA <-->|"WSS / Tailscale 反向隧道 (E2EE 盲注)"| Hub
    BotB <-->|"WSS / Tailscale 反向隧道 (E2EE 盲注)"| Hub
    AndHost <--> Android
    IosEsp32 <-->|"USB 串口 -> ESP32 BLE HID + AirPlay/UVC 视频流"| IPhone
```

---

## 3. 核心子系统规范

### 3.1 云端 Bot 浏览器旁路汇聚 (`@omni-hub/cdp-sidecar`)
- **非侵入式部署**：云端 Bot 启动 Chromium 开启 `--remote-debugging-port=9222`，同机运行 `@omni-hub/cdp-sidecar`，主动出站连接 Hub Server，无需暴露云主机入站端口。
- **自适应帧率**：默认通过 CDP `Page.startScreencast` 推送 `1 FPS` 巡检帧；当操作员进入单机接管态（`HUMAN_TAKEOVER`）时切换至 `30 FPS`，并将前端键鼠事件映射为 `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent`。
- **互斥暂停锁**：人工接管期间下发 `SET_AGENT_PAUSE(true)`，拦截或挂起 Bot 侧自动化操作，防止争抢鼠标与输入框焦点。
- **受控组件兼容盲注**：通过原生 `HTMLInputElement.prototype.value` Setter / `Input.insertText` 配合触发 `input`、`change` 事件填入凭据，并在填充前后对密码框区域执行视觉涂黑遮罩。

### 3.2 iPhone 真机无代理防风控架构（ESP32-S3 BLE HID + AirPlay/UVC）
为彻底规避传统 `WebDriverAgent (WDA)` 在严苛 App 上的调试端口检测、企业证书掉签以及每 7 天免费证书续签负担，主推**物理外设级无代理架构**（对应接口 `@omni-hub/shared-types/src/ios-esp32-hid.ts`）：
1. **视频输入层（双选）**：
   - **局域网无线模式**：Windows 11 运行开源 AirPlay 镜像接收端 `UxPlay`，iPhone 控制中心一键开启「屏幕镜像」即可输出低延迟 H.264 画面流。
   - **有线零延迟模式**：Lightning / USB-C 转 HDMI 线接入百元 USB UVC 采集卡直连 Windows 11。
2. **控制与盲注输入层（ESP32-S3 USB-to-BLE HID Bridge）**：
   - ESP32-S3 通过 USB CDC 串口（921600 baud）接收来自 `hub-server` 的 JSON/二进制指令帧（`Esp32HidCommand`），对 iPhone 广播标准蓝牙复合外设（**BLE Keyboard + Absolute Pointer/Digitizer**，配合 iOS 辅助触控 AssistiveTouch）。
   - **防风控行为拟人化**：
     - 点击坐标加入微米级高斯随机抖动（`jitterRangeNorm`）；
     - 滑动轨迹采用三阶贝塞尔曲线加减速（`BEZIER_SWIPE`），消除匀速直线机器特征；
     - 密码键入采用随机按键间隔（`minDelayMs..maxDelayMs`），且当 `sensitive: true` 时串口层与宿主层严禁打印明文日志。
   - **App 启动方式**：通过 ESP32 发送 `CMD + Space` 唤起 iOS Spotlight 搜索目标 App 名称并回车直接拉起，全程无需任何私有 API。
3. **无代理登录框视觉检测（`VisualLoginDetector`）**：
   - 对采集到的 iPhone 视频帧执行本地轻量 OCR / UI 框检测，定位用户名框、密码框及键盘上方原生 **iCloud 密码自动填充条**（`iosSystemAutofillBarBox`）的归一化坐标 `[0..10000]`。
4. **软件栈兜底接口**：同时保留 `IosWdaUsbDriver`（基于 Windows 11 `pymobiledevice3` RemoteXPC + `WDA`）实现同一 `MobileDeviceDriver` 接口，供内网常规测试机按需选用。

### 3.3 Android 真机驱动栈
- 基于 `ADB` 热插拔监听 + `scrcpy-server` H.264 裸流直推前端 `WebCodecs` 解码（延迟 < 45ms）。
- 基于 `UIAutomator2` 获取前台 `packageName` 与 `password="true"` 控件坐标，通过 `scrcpy` 控制通道注入文本（不经过 `adb shell input text` 命令行参数以防特殊字符截断与进程列表泄密）。

### 3.4 7×24 无人值守凭据引擎（1Password + Apple 密码）
1. **1Password 无人值守源**：
   - 使用官方 `@1password/sdk` 配合独立保险库（如 `Agent-Unattended`）的 `OP_SERVICE_ACCOUNT_TOKEN`，免人工弹窗读取账号、密码并实时生成 6 位 TOTP。
2. **Apple 密码无人值守源（Windows 11 DPAPI 硬件绑定库）**：
   - 支持将 Apple「iCloud 密码」导出的标准 CSV 离线导入并立即通过 Windows 原生 **DPAPI (`CryptProtectData` CurrentUser/TPM)** 加密落盘，随后安全擦除原 CSV。
   - 支持增量“一次复制、永久托管”：人工接管时在 Windows iCloud 密码客户端解锁复制一次，本地无痕剪贴板模块（设置 `ExcludeClipboardContentFromMonitorProcessing` 与 `CanIncludeInClipboardHistory=false`）拦截加密直送远端，并在 100ms 内清空剪贴板，同时可勾选存入本地 DPAPI 库供后续无人值守复用。
3. **白名单与熔断护栏**：
   - 仅当 CDP 校验的真实顶层 `Origin`（或移动端 `packageName` / 视觉锚点）命中 `AutofillPolicyRule` 白名单时才触发盲注。
   - 同一 `(deviceId, targetIdentifier)` 连续自动填密失败 `>= 2` 次立即熔断（`CIRCUIT_BROKEN`），停止自动重试并置顶告警请求人工接管，杜绝异常重试导致封号。
