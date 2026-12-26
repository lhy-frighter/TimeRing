# 成长合伙人 · 桌面版交付说明（v1.0.0）

本文件对应体验层 A/B 合并执行卡的「安装交付」项。版本号取自 `package.json`（`1.0.0`），构建产物位于 `release/`。

## 1. 产物与运行入口

| 产物 | 路径 | 用途 |
| --- | --- | --- |
| 免安装目录版 | `release/win-unpacked/成长合伙人.exe` | 直接双击运行，便于验证与排查 |
| 免安装压缩包 | `release/成长合伙人-1.0.0-win-x64-dir.zip` | 解压后运行 `成长合伙人.exe`，作为本机可安装测试包 |
| 源码开发 | `npm run electron:dev` | 先构建再以 Electron 启动 |

> NSIS 安装包与便携单文件在当前构建机上无法生成：electron-builder 调用卸载器/`elevate.exe` 时被本机 Application Control 策略拦截（日志 `spawn UNKNOWN`，与直接运行打包 exe 被拦截同源）。在策略允许的机器上执行 `npx electron-builder --win nsis portable` 即可产出 `成长合伙人-1.0.0-x64.exe` 与 `成长合伙人-1.0.0-portable.exe`；`package.json` 里的 `build.win.target` 已配好，无需改代码。

系统要求：Windows 10/11 x64，约 300 MB 磁盘空间；无需单独安装 Node.js。

## 2. 安装与首次启动

1. 解压 `成长合伙人-1.0.0-win-x64-dir.zip` 到任意目录（或使用 `release/win-unpacked/`）。
2. 双击 `成长合伙人.exe`。首次启动会创建本地档案目录：`%APPDATA%\growth-partner\`（Electron `userData`）。
   - `growth-data\`：正式档案（对象、事件、附件等文件权威数据）。
   - `gp-keys.bin`：模型密钥（Windows 系统加密；不可解密时提示重设）。
   - `gp-last-restore.json`：最近一次恢复记录（如有）。
3. 底部状态栏会显示当前存储模式与档案位置；「我的 → 模型与数据 → 档案位置」可查看完整路径。
4. 若本机策略禁止运行未签名程序（例如 Application Control / AppLocker），需由管理员为该文件放行；这是本机策略限制，不是应用缺陷。

## 3. 升级

- 直接运行新版本安装包覆盖安装即可，`userData` 档案不会被安装程序改写。
- 升级前建议先做一次备份（见第 4 节）。升级后首屏会显示版本号；如需回退，见第 6 节。

## 4. 备份与恢复

入口：「我的 → 模型与数据 → 备份与恢复」。

**备份包含**

- 档案本体：`growth-data\` 下全部文件（逐文件 SHA-256 校验）。
- 本机覆盖层（渲染进程存储，按 `gp:` 前缀导出）：时间排期 `gp:action-schedule-v1`、耗时默认值 `gp:action-estimate-hint-v1`、召回设置、外观与主题、模型连接配置等偏好与引用；单键上限 512 KB、总量上限 24 MB。
- 备份文件为单个 `.gpbackup.json`，含 `app_version`、创建时间与校验摘要。

**恢复流程**

1. 选择备份文件 → 校验格式与每个文件的 SHA-256（不通过则整体拒绝，不静默覆盖）。
2. 校验通过后写入 `userData\gp-pending-restore.json`，界面提示「需要重启」。
3. 重启应用时、在存储会话求值之前完成落位：
   - 现有 `growth-data` 整目录改名为 `growth-data.before-restore-<时间戳>` 留底；
   - 逐文件写回，并写 `gp-last-restore.json` 记录本次恢复；
   - 渲染层覆盖层在界面加载后写回 `localStorage`。
4. 恢复完成后可在「备份与恢复」看到恢复时间与文件数；旧目录保留在同一 `userData` 下，可手工回退。

**覆盖范围核对**

| 数据 | 是否随备份恢复 | 说明 |
| --- | --- | --- |
| 正式对象/事件/附件 | 是 | `growth-data` 全量文件 |
| 时间排期与归档 | 是 | `gp:action-schedule-v1`（含 `archive`、修正记录） |
| 耗时默认参考 | 是 | `gp:action-estimate-hint-v1` |
| 召回开关与频率 | 是 | `gp:recall-*` |
| 外观/主题/浮球 | 是 | `gp:appearance`、`gp:dark` 等 |
| 模型连接配置 | 是 | `gp:model-config`（密钥本身另存于 `gp-keys.bin`，**不进入备份**，恢复后需重设） |
| ICS 原始文件 | 否 | 仅保存来源授权与条目摘要；原文件仍在用户磁盘 |
| 密钥库 | 否 | 安全设计：不导出、不跨机复制 |
| MCP 授权池（`gp:mcp-sharing-v1`） | 否 | 只在本机内存与渲染进程会话内有效，冷重启即清空；不进备份，也不会被恢复带回 |
| MCP 长期连接（`gp-mcp-pairing.json`） | 否 | 只在 `userData` 根目录、safeStorage 加密落盘；不随备份跨机复制，换机后需重新配对 |

## 5. 已知限制与未实现范围

- **未签名**：当前构建未配置代码签名证书，Windows SmartScreen 可能提示「未知发布者」。
- **应用图标**已接入 TimeRing 标志。下面列出的旧版 ZIP 早于这次更新，正式分发前需重建并验证应用图标和启动流程。
- **P11 能力范围**：仅支持登记过的固定 GitHub 样本（获取、评测、批准、安装、启停、回滚）与本地生活来源（ICS）。
- **MCP 方向**：本版本只做「服务端」——把本机档案按你逐条授权的内容，以只读工具 + 待确认草稿的形式提供给外部 AI 客户端（见 `docs/MCP.md`）。**不作为 MCP 客户端去执行外部工具**：通用 GitHub 项目执行、MCP 工具执行、跨主机委托、外部 A2A 均未实现，分别依赖独立执行沙箱、MCP 客户端与远端授权协议，不在本版本范围。
- **MCP 未验证范围**：真机 iPad Minis 的实际工具调用、真实大模型自然语言回答、Tailscale 跨设备真实流量三项仍未验证；协议层与桌面端到端已有自动化证据（见第 7 节）。
- **系统级调度**：应用关闭时没有后台调度，提醒在下次启动时汇总补发。
- 本机 `Application Control` 策略可能阻止直接运行打包产物；开发与验收使用未打包 Electron 完成。

## 6. 回退说明

1. 应用内回退：恢复前的档案保留在 `%APPDATA%\growth-partner\growth-data.before-restore-<时间戳>`；关闭应用后，将当前 `growth-data` 改名，再把该目录改回 `growth-data` 即可。
2. 版本回退：卸载当前版本后安装上一版本安装包；`userData` 不会被卸载程序删除。
3. 模型密钥不随备份迁移；回退或换机后需在「连接与模型」重新保存密钥。

## 7. 本轮验证记录

| 套件 | 结果 |
| --- | --- |
| Web 生产构建 | `tsc -b && vite build` 通过 |
| 持久化清单 | `ok=true files=224 violations=0` |
| T1 时间规划（含退回卡 A–D） | 66 断言通过 |
| P7 经验召回（含擦除收敛） | 53 通过 / 0 失败 |
| A 包：场景提醒 + 运行中心 + 跨场景协作 | 20 断言通过 |
| B 包：知识地图 | 10 断言通过 |
| B 包：个人画像 / 能力 / 连接总览 | 13 断言通过 |
| B 包：备份与恢复 | 20 断言通过 |
| MCP 连接模型与六工具（纯 Node） | 44 断言通过 |
| MCP 桌面端到端（真实 Electron + 真实 HTTP） | 44 断言通过 |
| MCP 契约与协议（today-core） | 26 断言通过 |
| MCP 跨设备映射（假 CLI） | 18 断言通过 |
| MCP 旧档案兼容（legacy 开启共享） | 19 断言通过 |
| MCP 空态去排期链路 | 13 断言通过 |
| 打包 | `electron-builder --win --dir` 成功；asar 75.2 MB，含 `backup-inspect` / `backup-commit` / `backup-cancel` / `backup-restore-result` / `restore-boot-plan` / `gp-run-queue` / `gp-xsp-renew`；renderer 资产 29/29 与 `apps/web/dist` 逐名一致；NSIS/便携版受本机策略限制，见第 1 节 |

### 7.1 第三轮补交制品（提交 `c2f6c5a`，2026-12-16）

| 项 | 值 |
| --- | --- |
| 目录版 | `release/win-unpacked/成长合伙人.exe`（Electron 免安装） |
| ZIP | `release/成长合伙人-1.0.0-win-x64-dir.zip` |
| ZIP SHA256 | `c113735985011c3af48f19b6c45455b8bcf23c962e16595b7a81f2735a78fa3f` |
| app.asar SHA256 | `578976736abadf69085ff80a20a887d441cb4c867bc7beade560f77ff230d1cb` |
| app.asar 大小 | 75.2 MB |
| 源码提交 | `c2f6c5a fix(web): block expired cross-scene retries and unify run entries`（其后仅测试与文档改动） |

> 上一版 ZIP（SHA256 `27F99068…`）内的 asar 缺少备份预检/确认/取消/查询与新版队列，已作废，不得用于恢复真实档案。本版 ZIP 内 asar 已逐项核对上述 IPC 与界面标记；启动验证仍受本机 Application Control 拦截，按卡片要求单列「发布待验证」。

验收均使用隔离 `--gp-user-data` 目录，不触碰真实用户档案。
