# 演示与证据（DEMO）

本文件给复验方两条路径：**① 8 分钟手动走一遍主链路**；**② 一键再生成截图证据**。所有内容跑在隔离档案（`--gp-user-data=<临时目录>`）里，不触碰真实用户数据。

---

## 1. 已随仓库附带的证据

`docs/evidence/` 下六张图由 `node scripts/capture-b-evidence.cjs` 在**真实 Electron 桌面**上、用**真实主进程命令与真实界面操作**生成（不是 `setItem` 伪造数据）。

| 文件 | 内容 | 说明 |
|---|---|---|
| `01-empty-now.png` | 空态「此刻」页 | 全新档案首屏：沙漏时间场 + 三组折叠入口 |
| `04-now-with-data.png` | 有真实数据的「此刻」页 | 一条正式行动、一段复盘、知识地图 6 个节点、回看与前瞻 |
| `05-desktop-1440.png` | 桌面 1440×900 | 标准桌面布局 |
| `07-narrow-820.png` | 窄屏 820×900 | 侧栏收窄、内容单列 |
| `09-knowledge-detail.png` | 知识详情 | 从知识地图点开一个知识单元 |
| `11-error-recovery.png` | 损坏备份如实报错 | 备份预检一个 SHA-256 不符的文件，界面拒绝并说明原因 |

![此刻页（有数据）](evidence/04-now-with-data.png)

> 录制的一段真实连续操作（`core-path-recording.webm`，约 8.8 MB）在证据脚本的临时输出目录里，未入库；需要时用第 3 节命令重新生成。

---

## 2. 8 分钟手动演练（主链路）

启动（务必用隔离档案，别碰真实数据）：

```bash
npx electron . --gp-user-data="$(mktemp -d)" --gp-storage-mode=file
```

Windows PowerShell：

```powershell
npx electron . --gp-user-data="$env:TEMP\growth-demo-$(Get-Random)" --gp-storage-mode=file
```

`npm run electron:dev` 走的是默认真实档案，只适合你自己日常用，不适合按本文演练或截图。以下 `data-testid` / `data-page` 都能在界面上对应到真实控件。

| 步 | 操作路径 | 预期结果 |
|---|---|---|
| 1 | 首屏停在「此刻」 | 沙漏时间场；三组折叠——今天发生了什么 / 需要我亲自判断或行动 / 待确认候选 |
| 2 | 点右上「记录」（`Ctrl+K`） | 五类型快速记录；每类都允许「只记录，不分析」 |
| 3 | 知识 → 导入一篇 `.md` 或 `.docx` | 本地解码（不联网）→ 生成 `document`；随后「提取知识点」给出候选 |
| 4 | 待确认 → 确认 2–3 条知识候选 | 候选 → 正式 `knowledge_unit`；知识地图出现新节点 |
| 5 | 工作空间 → 工作台，建一个行动（如「完成数学建模板型检验」） | 生成正式 `action`（走确认门，AI 不能直接写） |
| 6 | 此刻 → 完成该行动并写一句复盘 | 生成 `reflection`；进入知行校准（差距分类，无评分） |
| 7 | 此刻 → 时间规划看板，把行动拖到某天某时段 | 排期生效；周视图拖动可改期（改后「计划时间」随之变化） |
| 8 | 我的 → 模型与数据 → 备份与恢复 → 选一个损坏文件预检 | **如实报错**「备份文件校验不通过…可能已损坏或被改过」，不静默覆盖 |
| 9 | 我的 → 模型与数据 → AI 连接 → 新建连接（默认只读档位） | 生成一次性令牌；不勾选任何条目时客户端**读不到任何数据**；勾选后才按条共享 |
| 10 | AI 连接 → 展开某条连接 → 范围切成「仅我选中的条目」 → 在该连接下挑具体行动 / 复盘 / 资料 | 只影响这一条连接；面板显示这条连接实际可读条数；再建第二条连接挑别的行动，两条令牌互读不到对方内容 |
| 11 | AI 连接 → 排期 → 「本周共享哪几条排期」勾选 | `timering_week` 能读到本周多天（含今天以外）；「今天共享」只影响 `timering_today`，不会把整周放出去 |

冷重启（关掉应用再开）：第 5–7 步的行动、复盘、排期都还在；MCP「本次共享」的授权池被清空（设计如此）。

---

## 3. 一键再生成证据

```bash
node scripts/capture-b-evidence.cjs
```

输出 `VERIFY_B_EVIDENCE_PASS (10 assertions)`，并打印临时目录，内含 11 份证据（含 1440 / 1024 / 820 三档、减少动效、长文、损坏备份错误恢复与一段 `core-path-recording.webm`）。

---

## 4. 复验命令（建议顺序）

```bash
# 契约层
node scripts/verify-kernel-main.cjs
node scripts/verify-mcp-clients.cjs            # 多连接隔离 / 六工具 / 提案 / 四档档位（44）
node scripts/verify-mcp-today-core.cjs         # MCP 契约与协议（26）

# 真实 Electron + 真实 HTTP
node scripts/verify-mcp-electron.cjs           # 默认关闭、勾选、改期、撤回、撤销、暂停、冷重启、错误态（44）
node scripts/verify-mcp-scope-electron.cjs     # 真实双客户端独立授权：A/B 各读各的、缩小/撤销互不影响、本周数据切片（21）
node scripts/verify-t1-time-plan-electron.cjs  # 时间规划含真实拖动（66）
node scripts/verify-u-continuous-electron.cjs  # 草稿→行动→排期→撞课→改期→冷重启（19）
node scripts/verify-b-backup-electron.cjs      # 备份与恢复（30）
node scripts/verify-go-schedule-electron.cjs   # 空态「去排期」→ 排期 → 客户端读到（13）
node scripts/verify-confirm-defer-mcp-legacy-electron.cjs  # 旧档案开启共享 + 再暂缓（19）

# 构建与写点清单
npm run build
```

---

## 5. 演示时不要做的事（避免误判）

- 不要用真实档案跑验收；一律 `--gp-user-data=<tmp>`。
- 不要把 MCP 面板展示的令牌贴到外部聊天里——令牌等同于对该连接的读取授权。
- 「本次共享」的授权池冷重启即清空是**设计**，不是丢数据；要长期生效请建「长期」连接。
- 真机 iPad Minis 与 Tailscale 真实流量属于**未验证范围**，演示时不要当作已通过项。
