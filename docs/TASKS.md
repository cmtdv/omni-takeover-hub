# OmniTakeover Hub 模块交付清单 (TASK-01 ~ TASK-10)

全部 10 个模块均已完成开发与自动化验证：

- **TASK-01 (`@omni-hub/hub-server`, `@omni-hub/shared-types`)**：Vitest 测试流水线、SQLite 元数据与无明文审计存储、独占接管租约锁。
- **TASK-02 (`@omni-hub/dpapi-vault`)**：Windows DPAPI（TPM / CurrentUser 自适应回退与崩溃恢复写锁）、Apple 密码官方 CSV 导入器、本地确认剪贴板导入。
- **TASK-03 (`apps/hub-server/src/policy`, `src/vault`)**：`@1password/sdk` 服务账号读取、6 位 TOTP 跨周期生成、精确 Origin/App 白名单与跨重启持久化连续失败熔断器。
- **TASK-04 (`@omni-hub/cdp-sidecar`)**：Chromium CDP 探针、接管暂停门控、X25519 临时公钥密文盲注与画面遮罩。
- **TASK-05 (`apps/hub-server/src/gateway`)**：角色分离鉴权 REST/WebSocket 网关、盲注编排器与 Agent `request_human_takeover` MCP 工具。
- **TASK-06 (`@omni-hub/web-console`)**：Next.js 15 监控矩阵墙、实时画布接管面板、白名单策略与审计管理界面。
- **TASK-07 (`apps/hub-server/src/bridges/android`)**：已授权 ADB 设备发现、scrcpy 3.3.3 SHA-256 校验、WebCodecs H.264 视频流转发与 UIAutomator2 受控盲注。
- **TASK-08 (`apps/hub-server/src/bridges/ios-kvm`, `src/bridges/ios-preview`)**：本机 DirectShow UVC 与回环 `UxPlay` AirPlay 视频接入 + 标准操作员 USB-Serial BLE HID KVM 透传驱动 (`IosEsp32KvmDriver`)。
- **TASK-09 (`firmware/esp32-s3-ble-hid`, `scripts/check-ios-esp32-kvm.ps1`)**：ESP32-S3 标准复合 BLE HID（键盘 + 绝对指针）KVM 固件与 Windows 11 串口握手自检脚本。
- **TASK-10 (`apps/web-console`, `apps/hub-server/src/bridges/ios-wda`)**：「主设备 × 伴随真机」同屏左右分栏接管视图 + 本地回环 `IosWdaUsbDriver` 可选 USB 测试驱动。
