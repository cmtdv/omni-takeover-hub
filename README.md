# OmniTakeover Hub

**OmniTakeover Hub** 是一套以 **Windows 11** 为总控中心的「云端 Agent 浏览器集群 + Android / iPhone 物理真机」统一监控、毫秒级人工接管（HITL）与 **7×24 无人值守自动填密平台**（原生支持 **1Password** 与 **Apple 密码**）。

---

## 核心特性

1. **云端 Bot 浏览器零侵入汇聚 (`@omni-hub/cdp-sidecar`)**
   - 专为 Grok Bot、GPT Bot、Playwright / Puppeteer 等独立 Agent 浏览器设计。
   - 旁路连接 `--remote-debugging-port` 并通过出站 WSS / Tailscale 反向注册回总控中心；支持 `1 FPS` 矩阵巡检墙与点击秒切 `30–60 FPS` 实时键鼠接管，内置 Agent 暂停互斥锁防止“人机抢焦点”。
2. **Windows 11 免 Mac 双端真机纳管（内置 iPhone 无代理防风控底座）**
   - **Android 真机**：`ADB` + `scrcpy` H.264 零重编码超低延迟投屏（<45ms）+ `UIAutomator2` 登录框感知与无痕注入。
   - **iPhone 真机（首选无代理防风控模式）**：基于 **ESP32-S3 蓝牙复合 BLE HID（拟人化键鼠 + 绝对坐标触控）+ AirPlay (`UxPlay`) / USB UVC 采集卡**，无需越狱、无需安装 WDA、永不掉签、规避严苛 App 调试检测（同时保留 `pymobiledevice3 + WDA` 驱动扩展口）。
3. **7×24 无人值守零信任盲注（1Password + Apple 密码）**
   - **1Password**：集成 `@1password/sdk`（Service Account 免交互读取独立授权库 + 实时计算 6 位 TOTP 验证码）。
   - **Apple 密码**：支持官方 CSV 离线导入与“首次无痕剪贴板捕获即入库”，采用 **Windows DPAPI (`CryptProtectData` 绑定硬件 TPM)** 本地加密存储。
   - **LLM 全盲与自动熔断**：凭据直注底层执行轨（不进日志、不进 LLM 上下文、填充时自动遮罩密码框截图）；连续自动登录失败 `>= 2` 次立即触发熔断并置顶唤醒人工接管。

---

## 仓库目录结构

```text
omni-takeover-hub/
├── AGENTS.md                        # Codex / 编码 Agent 必读工程宪章与安全红线
├── docs/
│   ├── ARCHITECTURE.md              # 完整技术架构与协议设计书
│   └── TASKS.md                     # 10 个原子级开发任务拆解与验收标准 (同步至 GitHub Issues)
├── packages/
│   ├── shared-types/                # 核心 TypeScript 接口契约 (设备状态机 / Vault / CDP / ESP32 BLE HID)
│   ├── dpapi-vault/                 # Windows 11 DPAPI 硬件加密凭据库、Apple 密码导入与 TOTP 模块
│   └── cdp-sidecar/                 # 部署在云端 Bot 旁的轻量 CDP 反向探针与盲注器
├── apps/
│   ├── hub-server/                  # Fastify + WebSocket 控制中枢、策略熔断引擎与真机驱动桥
│   └── web-console/                 # Next.js 统一监控矩阵墙、实时接管台与策略配置界面
└── firmware/
    └── esp32-s3-ble-hid/            # ESP32-S3 蓝牙复合 HID (Keyboard + Absolute Touch) 串口受控固件规范
```

---

## 交给 Codex 开发指南

开发环境使用 Node.js 22.13+（22 系列）或 24+ 与根目录指定的 pnpm 版本。SQLite 元数据层使用 Node 内置的 `node:sqlite`。

本仓库已为 **Codex** 完成任务拆解与类型契约预置：
- **编码规范与安全约束**：详见 [AGENTS.md](./AGENTS.md)
- **总体架构与硬件协议**：详见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- **分阶段开发任务单（TASK-01 ~ TASK-10）**：详见 [docs/TASKS.md](./docs/TASKS.md) 或直接认领仓库 **GitHub Issues** 按编号推进。
