# OmniTakeover Hub

**OmniTakeover Hub** 是一套以 **Windows 11** 为总控中心的「云端 Agent 浏览器集群 + Android / iPhone 物理真机」统一监控、毫秒级人工接管（HITL）与 **7×24 无人值守自动填密平台**（支持 **1Password** 与 **Apple 密码**）。

---

## 核心特性

1. **云端 Bot 浏览器零侵入汇聚 (`@omni-hub/cdp-sidecar`)**
   - 适配 Grok Bot、GPT Bot、Playwright / Puppeteer 等独立 Chromium 实例。
   - 支持 `1 FPS` 矩阵巡检墙与点击秒切 `30 FPS` 实时键鼠接管，内置 Agent 暂停互斥锁防止人机争抢焦点。
2. **Windows 11 双端真机纳管与标准硬件 KVM**
   - **Android 真机**：`ADB` + `scrcpy` H.264 `WebCodecs` 超低延迟投屏控屏 + `UIAutomator2` 受控密码框盲注。
   - **iPhone 真机**：支持 **ESP32-S3 标准 USB-to-BLE HID KVM**（标准蓝牙键盘 + AssistiveTouch 绝对指针透传）配合本地 **AirPlay (`UxPlay`) / USB UVC 采集卡**进行实时画面查看与人工接管；同时提供本地回环 `IosWdaUsbDriver` 可选测试驱动。
3. **同屏双视图协同（Side-by-Side Companion Viewport）**
   - 在接管云端浏览器处理扫码或二次验证时，可在接管弹窗右侧一键并排挂载任意在线真机实时画面，人工查看确认无需后台抓取短信。
4. **7×24 无人值守零信任盲注（1Password + Apple 密码）**
   - **1Password**：集成 `@1password/sdk`（Service Account 读取独立授权保险库 + 实时生成 6 位 TOTP）。
   - **Apple 密码**：支持官方导出 CSV 离线导入与本地确认剪贴板入库，采用 **Windows DPAPI**（支持 TPM KSP 与 `CurrentUser` 自适应回退）本地加密存储。
   - **LLM 全盲与失败熔断**：凭据经临时公钥加密直达执行端并自动遮罩画面；连续 2 次未脱离登录态立即持久熔断并唤醒人工接管。

---

## 快速开发与验证

```powershell
pnpm install
pnpm typecheck
pnpm test
pnpm build
```

- 工程规范与安全准则：[AGENTS.md](./AGENTS.md)
- 技术架构说明：[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)
- 任务模块说明：[docs/TASKS.md](./docs/TASKS.md)
- ESP32-S3 BLE KVM 固件说明：[firmware/esp32-s3-ble-hid/README.md](./firmware/esp32-s3-ble-hid/README.md)
