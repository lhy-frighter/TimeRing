# UI V2 实施证据（时间账）

状态：IMPLEMENTED / VISUAL REVIEW REQUIRED
基线：`milestone/m3` @ `277d0b4`
工作分支：`feature/ui-v4-time-ledger`
日期：2026-12-06

## 本轮交付

- 一级空间固定为「此刻 / 工作空间 / 成长」；「跨场景汇总」收进工作空间，能力与设置留在顶部按需入口。
- 此刻首页只保留一个主要动作：无行动时发起需求，有行动时继续最近行动；其余回看入口降为次级。
- 工作空间成为临时工作台、长期场景与最近任务的进入点。
- 成长页移除首页同款沙漏，使用横向 ∞ 时间环、本周记录、完成行动、能力证据四个层级；「能力证据」和「能力管理」不再混为同一入口。
- 助手为可关闭的右侧层，含「对话 / 运行 / 权限与能力」三个语义化 tab；运行直接读取真实 run 摘要。
- 保留既有 PageKey、状态字、业务保存/授权/运行链路及全部冻结 test-id。

## 真实验证

| 检查 | 结果 |
| --- | --- |
| `npm.cmd run build` | PASS；`MANIFEST_OK files=217 roots=electron,packages commitment=248f5c0094cdb7fe` |
| 全量 `npm.cmd test` | PASS；web 30 files / 244 tests，kernel 72 files / 1604 tests，model-gateway 1 file / 17 tests |
| `node scripts/verify-ui-v4-v2-electron.cjs` | PASS；7 assertions，真实 Electron + 正式 IPC + 隔离存储 |
| `node scripts/verify-ui-v4-v2-interactions.cjs` | PASS；7 assertions / 7 screenshots，0 page errors |
| 390×844 | PASS；无文档级横向溢出，移动入口与单列布局可达 |
| 1440×900 深色 | PASS；工作空间与工作台可读 |
| scoped ESLint | PASS；本轮 TS/TSX 无 lint error |
| `git diff --check` | PASS |

### 连续实录

`node scripts/verify-ui-v4-v2-electron.cjs` 走通：

1. 空首页单焦点；
2. 工作台生成候选、装配场景锚点、确认、启动并创建真实行动；
3. 回到此刻继续行动；
4. 成长时间环；
5. 能力证据；
6. 助手对话、运行、权限；
7. 能力管理。

视频：`artifacts/ui-v4/v2/ui-v2-electron-chain.webm`
逐帧截图：`artifacts/ui-v4/v2/01-now-empty.png` 至 `10-skills.png`
交互与窄屏/深色：`artifacts/ui-v4/v2/interactions/`

## 边界

- 本记录只验收 UI、导航与真实链路的呈现连续性。
- P8 维持原 PASSED / FROZEN @ `277d0b4`；本分支不扩大其范围。
- P3/P6 两个真实长期场景仍等产品自用，不因 UI 实录而改写为通过。
- 本轮未提交、未 push；保留工作区原有文档与业务改动。
