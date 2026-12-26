# TimeRing MCP M1 验收记录（2026-12-16）

基线：`95d345a`（MCP 首版四笔提交 `4688925` → `9d58945` → `d1aa3e0` → `95d345a`）。
本轮是 M1 集中收口：授权撤回失败修复、跨设备接入准备、Minis 接入核对、回归与文档。未 push。

---

## 1. 分层证据（哪一层过了、哪一层没跑）

| 层 | 内容 | 状态 | 证据 |
| --- | --- | --- | --- |
| ① 桌面数据层 | 只读工具 `timering_today` 的契约、跨午夜切段、排序、`next_item`（只取未结束项）、空列表、错误码、日志去内容 | ✅ 通过 | `node scripts/verify-mcp-today-core.cjs` → `VERIFY_MCP_TODAY_CORE_PASS (26 assertions)` |
| ② 桌面端到端（真实 Electron + 真实 HTTP） | 默认关闭、逐条勾选、改期、撤回、撤销配对、暂停、冷重启清空、**存储写入失败反例**、**开启且已勾选时直接冷重启反例**、**默认端口被占用 → 备用端口首次会话存储失败 → `sharing_unavailable` 零条目** | ✅ 通过 | `node scripts/verify-mcp-electron.cjs` → `VERIFY_MCP_PASS (44 assertions)` |
| ③ MCP 协议客户端（独立进程） | `initialize` → `notifications/initialized` → `tools/list` → `tools/call`；错令牌 401；带参数/未知工具 `-32602`；未知方法 `-32601`；输出只描述令牌是否存在与格式（不含任何令牌片段） | ✅ 通过 | `scripts/mcp-client-probe.cjs`（真实子进程，由 ② 调用并断言，E23a–E23f） |
| ④ Tailscale 跨设备连通性 | 节点状态、Serve 映射归属、端口比对、verify 收紧（映射不一致不发认证请求） | ✅ 逻辑回归通过 / ⏳ 真实流量未验证 | 假 CLI 回归 `node scripts/verify-mcp-tailscale-mapping.cjs` → `VERIFY_MCP_TAILSCALE_PASS (18 assertions)`；本机 `tailscale status --json` 报 `Self.Online: false`，无 Serve 映射；`-Action check` 实跑如实输出「节点离线 / 还没有映射」。**没有真实跨设备流量证据。** |
| ⑤ Minis 真机工具调用 | iPad 上 Minis 会话实际调用 `timering_today` | ⏳ 未验证 | 未连接真实 iPad。兼容性依据是对 OpenMinis 源码的核对（commit `1a71df0f`，见 `docs/MCP.md` §3），不是真机结果。 |
| ⑥ 真实大模型自然语言回答 | iPad 自然语言提问后，工具结果与 PA 最终回答分别核对 | ⏳ 未验证 | 本机无可用模型密钥；只有协议层证据，不能算通过。 |

> 未验证的四/五/六层不计入通过项；按卡片要求单列，等允许的设备上接一次再签认。

---

## 2. 本轮改了什么（授权撤回失败 → 共享停止）

问题：`setShare` / `renameShare` / `clearShares` 写盘失败时会被静默吞掉，界面显示的范围与实际共享的范围可能不一致；心跳随后还会把旧范围重新发布出去。

修复：

- `apps/web/src/lib/mcp-sharing.ts`：会话内状态为权威；写盘失败 → `degraded=true` 并通知主进程 `mcpMarkUnsafe({unsafe:true})`；恢复后 `degraded=false` 并 `mcpMarkUnsafe({unsafe:false})`；`sharingHealth()` 暴露 `{ok, error}`；取消勾选先调 `mcpInvalidate()` 清主进程快照。
- `apps/web/src/components/McpSharingPublisher.tsx`：`health.ok` 为假时发布空计划并带 `degraded:true`，心跳不会把旧范围带回来。
- `apps/web/src/components/McpSharingPanel.tsx`：`data-degraded`、状态文案「共享已停止（授权保存失败）」、原因与恢复方法。
- `electron/main.cjs`：`mcpRuntime.scopeUnsafe`；`gp:mcp:mark-unsafe`；`gp:mcp:invalidate`；`gp:mcp:publish` 收到 `degraded:true` 时置 `scopeUnsafe` 并清快照、返回 `ERR_MCP_SCOPE_UNSAFE`。
- `electron/lib/mcp/server.cjs`：`scope_unsafe` 时查询返回领域错误 `sharing_unavailable`（不是空列表，也不是「桌面未就绪」）。
- `electron/preload.cjs`：新增 `mcpMarkUnsafe` / `mcpInvalidate` 桥接。

---

## 3. 反例（真实 Electron，不是单元测试替身）

| 反例 | 做法 | 结果 |
| --- | --- | --- |
| 存储写入失败 | 只让 `Storage.prototype.setItem` 对 `gp:mcp-sharing*` 抛 `QuotaExceededError`，其它键照常；取消勾选一条已共享的排期 | `data-degraded=1`；状态「共享已停止（授权保存失败）」；文案含 `QuotaExceededError` 与恢复方法；等过一个完整心跳（10s）后查询返回 `sharing_unavailable`，**拿不到任何 items**；恢复存储并重新勾选后数据回来、降级提示消失（E24–E28） |
| 冷重启（开启 + 已勾选，不先撤销配对） | 直接关应用 → 重开 | 本机共享清单 `null`；入口「默认关闭」；主进程 `enabled=false` 且不再暴露端点（E29–E32） |
| 暂停共享 | 面板「暂停共享」 | 服务停止、客户端 `fetch failed`、状态不再暴露端点（E20–E21） |
| 撤销配对 | 面板「撤销配对」 | 客户端无法再查、面板回到默认关闭（E14–E15） |
| 错令牌 / 带参数 / 未知工具 / 未知方法 | 独立探针与直接 POST | 401 + 退出码 11；`-32602`；`-32602`；`-32601`（E23c–E23f） |
| 默认端口被占用 + 首次备用端口会话存储失败 | 用 `net.createServer().listen(8787,'127.0.0.1')` 占住默认端口；开启后得到备用端口（实测 49429）；让 `gp:mcp-sharing*` 写入抛 `QuotaExceededError` 并勾选一条 | 备用端口自动切换（E33）；`data-degraded=1`；`tools/call` 返回 `sharing_unavailable` 而不是 `desktop_unavailable`（E34）；结果对象只有 `ok/code/message`、无 `items`（E35）；恢复存储后重新勾选拿到 1 条（E36） |

---

## 4. 跨设备接入准备（Tailscale Serve）

- `scripts/mcp-serve-tailscale.ps1`（`check | enable | verify | stop`，幂等、不开 Funnel、不写仓库文件、令牌不落盘）。
  - **映射归属**：TimeRing 固定挂在 `/timering`，只有「路径是 `/timering` 且目标是本机回环 http」的映射才被视为 TimeRing 的。其它服务（如 `/` → 其它端口）的映射只列出来、不关不改。
  - `enable` 只建立/更新 `/timering`；`/timering` 被非回环目标占用（无法确认归属）时停止（exit 4）；端口变化时只 `--set-path=/timering off` 再按新端口建（不再用会连别人映射一起撤的 `--https=443 off`）。
  - `verify` 先核对实际 HTTPS 地址、路径（`/timering`）与目标端口；不一致就停止（exit 6），**不发送认证请求**；一致才调协议客户端探针打 `https://<设备>.<tailnet>.ts.net/timering/mcp`，令牌走环境变量并在 `finally` 里清掉。
  - `stop` 只撤 `/timering`；遇到非回环占用也停止不改。
  - 回归：`node scripts/verify-mcp-tailscale-mapping.cjs` → `VERIFY_MCP_TAILSCALE_PASS (18 assertions)`，用假 CLI 模拟：已有其它服务映射时 enable/stop 不动它、`/timering` 指向其它回环端口时 enable 只更新自己、非回环占用时 enable/stop 拒绝且状态文件未变、verify 在端口不一致/无 `/timering`/路径不符时停止且不进入探针阶段、一致时才进入探针、全程没有不带 `--set-path` 的 off。
  - `-CliPath` 参数是给回归脚本用的假 CLI 接缝，日常不需要传。
- 本机实跑：`-Action check` → EXIT 0，输出「在线: False」「没有 Serve 映射」「还没有映射：跨设备要先 -Action enable -Port 8787（iPad 现在连不上）」。
- **没有执行** `enable` / `stop`（会改本机网络配置，且节点离线时 enable 会直接退出 3）。节点离线原因属本机环境，未做网络策略改动。
- 文档修正：不再说「填局域网地址」；明确 `127.0.0.1` 仅本机、跨设备必须走私网 HTTPS 且地址是 `https://<设备>.<tailnet>.ts.net/timering/mcp`；说明归属规则与端口变化时只更新 `/timering`。

---

## 5. Minis 配置模板与兼容性

- 模板：`docs/mcp-minis-servers.example.json`（`mcpServers.timering`，`url` 用 `https://<设备名>.<tailnet>.ts.net/timering/mcp`，`headers.Authorization` 用 `$TIMERING_MCP_TOKEN` 引用环境变量，不写明文令牌）。
- OpenMinis 源码核对（commit `1a71df0f381cefde80bf912b723de6f9831bc177`）：
  - 客户端强制 `Content-Type: application/json` + `Accept: application/json, text/event-stream`，同时解析 JSON 与 SSE 响应体；发送 `Bearer`；跟踪 `mcp-session-id`；`initialize` → `notifications/initialized`；会话错误自动 reset 重试一次。
  - `servers.json` 为 Claude-Desktop 兼容的 `mcpServers` 对象，路径 `/var/minis/mcp-servers/servers.json`，有 `enabled` 开关；**没有按工具的允许列表字段**。
  - `headers` 值支持 `$VAR` / `${VAR}` / `$$VAR` / `$$${VAR}` 展开（读客户端进程环境变量）。
- 结论：服务端（POST only、纯 JSON 响应、无 session、Bearer、`protocolVersion 2025-06-18`）与该客户端兼容；授权范围因此是**设备级**，已在面板与文档中如实写明。

---

## 6. 回归

| 套件 | 结果 |
| --- | --- |
| `npm run build`（含 `verify:persistence-manifest`） | EXIT 0，`MANIFEST_OK files=224 roots=electron,packages`，web `built in 6.3s`；清空 dist 与 `kernel-main.cjs` 后冷构建同结果 |
| `verify-mcp-today-core.cjs` | 26 断言 PASS（见 §10） |
| `verify-mcp-tailscale-mapping.cjs` | 18 断言 PASS（假 CLI） |
| `verify-mcp-electron.cjs` | 44 断言 PASS |
| `verify-mcp-clients.cjs` | **51** 断言 PASS（含 C47–C51 时钟边界：13:06 / 21:05 / 23:59 / 跨午夜 / 周日边界） |
| `verify-mcp-scope-electron.cjs` | **26** 断言 PASS（含 S22–S26：甲只选今日、乙只选本周、同一行双标签、授权池与仅指定互不混淆） |
| `verify-t1-time-plan-electron.cjs` | 66 断言 PASS |
| `verify-b-profile-electron.cjs` | 18 断言 PASS |
| `verify-u-continuous-electron.cjs` | 19 断言 PASS |
| `verify-b-knowledge-map-electron.cjs` | 28 断言 PASS |
| `verify-b-backup-electron.cjs` | 30 断言 PASS |
| `verify-confirm-defer-mcp-legacy-electron.cjs` | 19 断言 PASS（见 §8） |
| `verify-go-schedule-electron.cjs` | 13 断言 PASS（见 §9） |
| `verify-w2-action-backflow.cjs` | 51 断言 PASS |
| `verify-w2-backflow-electron.cjs` | 35 断言 PASS |
| `verify-w3-desktop-polish.cjs` | 24 断言 PASS |
| `verify-m3-d2-m1-migration-desktop.cjs` | 25 断言 PASS |
| `verify-m4e-scene-electron.cjs` / `verify-m5b-scene-electron.cjs` | 26 / 24 断言 PASS |
| `verify-m5c-scene-electron.cjs` / `verify-m5d-scene-electron.cjs` | 23 / 86 断言 PASS |
| `git diff --check` | EXIT 0 |

持久化清单从 221 变为 224：新增 `mcpPairingFs` 的写点豁免、`electron/lib/mcp/server.cjs` 与 `electron/lib/mcp/connections.cjs` 注册，无违规。

---

## 7. 停点与边界

- 不扩新工具：`timering_propose_action` 等写工具本版不做。
- 未验证项：Tailscale 真实跨设备流量、Minis 真机调用、真实大模型自然语言回答（见 §1）。
- 现有发行 ZIP 仍是旧版，不含本轮 MCP 修复；最终 UI 精修后统一重新打包。
- 未 push。

---

## 8. 追加修复（2026-12-17）：两处「点了没反应」

用户在真实自用中报了两个按钮无反应的问题，都在未迁移（legacy）档案下出现。

### 8.1 底部待确认浮条的「再暂缓」点不动

- **根因**：浮条里的第一条可能是**暂缓到期**项（`getDueDeferredProposals`）。点「再暂缓」会走 `Kernel.deferProposal` → `transitionProposalRecord(deferred → deferred)`，而 `ALLOWED_TRANSITIONS.deferred` 里没有 `'deferred'`，抛 `ERR_PROPOSAL_INVALID_STATE`；`ConfirmationBar` 的 `onClick` 没有 try/catch，异常冒到 React 事件边界，界面表现为「按钮点了没反应」。
- **语义冲突**：`packages/kernel/src/kernel.ts` 的 `deferProposal` 注释明写「可再暂缓，无次数上限」，schema 表却禁止自转移。
- **修复**：
  - `packages/kernel/src/schema/proposal-record.ts`：`ALLOWED_TRANSITIONS.deferred = ['deferred','pending','confirmed','rejected','expired']`，注释说明 `deferred→deferred` 对应「再暂缓：刷新回看时间」。
  - `packages/kernel/src/__tests__/event-registry.test.ts`：新增 `deferred→deferred 合法（再暂缓：刷新回看时间）`，断言 `canTransitionProposal('deferred','deferred') === true` 且 `deferred_at` / `review_after` 被刷新。
  - `apps/web/src/components/ConfirmationGate.tsx`：`ConfirmationBar` 加 `actionError` 与 `handleDefer()`（try/catch，失败文案 `这条暂时不能延后：…`），按钮加 `data-testid="gp-confirm-defer"`，错误用 `role="alert" data-testid="gp-confirm-error"` 就地显示。
- **回归**：`node node_modules/vitest/vitest.mjs run packages/kernel` → 73 files / 1609 tests passed。

### 8.2 「开启共享」点击无效果

- **根因**：`gp:mcp:enable` / `gp:mcp:rotate` / `gp:mcp:publish` 沿用了文件权威门（`if (!STORAGE_SESSION.fileWritable) return { ok:false, code:'ERR_NOT_MIGRATED' }`）。日常档案默认是 legacy（除非迁移完成），所以按钮永远失败；而错误文案渲染在面板最底部，看起来像没反应。
- **修复**：
  - `electron/main.cjs`：删掉三处 `ERR_NOT_MIGRATED` 门。共享快照只存在主进程内存（`mcpRuntime.snapshot`），不写 growth-data，不需要文件权威。其余 `fileWritable` 门（擦除、来源、知识候选、导出等约 40 处）一律保留。
  - `apps/web/src/components/McpSharingPanel.tsx`：`data-bridge` 标记（`missing` / `ok`）；错误与提示移到按钮行正下方；无 electronAPI 时给出「当前不在桌面应用里运行」的可见说明，不再静默 return；`mapCode` 补 `ERR_MCP_LISTEN_FAILED`。
- **反例与回归**：`scripts/verify-confirm-defer-mcp-legacy-electron.cjs`（19 断言，**刻意不带** `--gp-storage-mode=file`）→ `VERIFY_CONFIRM_DEFER_MCP_LEGACY_PASS (19 assertions)`：legacy 档案下「再暂缓」两次都生效且无 pageerror、浮条消失；面板 `data-bridge=ok`、开启共享成功、拿到 `http://127.0.0.1:8787/mcp` 与一次性令牌、`gp:mcp:publish` 被接受、暂停生效。

---

## 9. 追加修复（2026-12-17）：排期入口找不到

用户接着问「排期是啥 / 为什么还是没排期」。查下来不是共享坏了，而是**入口不可达**：时间规划卡片（`TimePlanBoard`）在「此刻」页最底部，排在「回看与前瞻」之后；而 MCP 面板的空态只写「先在「此刻」给行动排个时间」，既没解释排期是什么，也没给跳转。

- **修复**：
  - `apps/web/src/pages/ProfilePage.tsx`：`ProfileNavigationTarget` 增加 `'now'`，把 `onNavigate` 传给面板。
  - `apps/web/src/components/McpSharingPanel.tsx`：空态补两段说明（排期 = 给一条行动指定「今天几点到几点」，只存本机、不改行动状态；只收排到今天且未完成的行动），并加 `data-testid="gp-mcp-go-schedule"` 的「去「此刻」排期」按钮。
  - `apps/web/src/App.tsx`：新增 `focusTimePlan()`——切到「此刻」后轮询 `[data-testid="gp-time-plan"]`（最多 40×50ms），命中就 `scrollIntoView({block:'start'})` 并打 `data-focused='1'`，2.4s 后移除。
  - `apps/web/src/styles/global.css`：`.gp-plan-board[data-focused='1']` 描边高亮，指明落点。
- **回归**：`scripts/verify-go-schedule-electron.cjs`（13 断言，走真实界面、不手工 setItem）→ `VERIFY_GO_SCHEDULE_PASS (13 assertions)`：空态文案与按钮存在 → 点击后卡片被滚到视口上方（`top≈30`，视口 824）且 `data-focused=1` → 描边自行移除 → 用编辑器排 10:00/30 分钟并写进 `gp:action-schedule-v1` → 回面板空态变成 1 条可勾选 → 开启共享勾选后真实 HTTP `timering_today` 返回该条，对照组不出现、无 pageerror。
- **口径说明**：断言按本地时间比对（落盘是 UTC ISO，`10:00+08:00` → `02:00Z`），不要按字符串 `T10:00` 比。

---

## 10. 追加修复（2026-12-17）：`next_item` 恒返回当天第一条

Minis 真机接入成功后，用户在 iPad 上实测报了一个语义问题：**13:06 查询，`next_item` 给的是 07:30 那条**，早已结束。这是真机证据（截图 `IMG_0747.PNG`），不是推测。

- **根因**：`electron/lib/mcp/today-core.cjs` 选下一项时只跳过 `status === 'completed'`，**完全没有和 `now` 比较**：

  ```js
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].status !== 'completed') { nextIdx = i; break; }
  }
  ```

  `rows` 已按开始时间升序，所以结果恒等于「当天最早一条未完成的」。字段名叫 `next_item`、文档写「下一个要做的事」，行为却是「第一条未完成」，已过去的时间段被答成「接下来要做的事」，客户端会直接误答用户。

- **修复**（`electron/lib/mcp/today-core.cjs`）：下一项改为「运行中优先 → 否则最早开始、且 `end > now`、且未完成」。已过去但未完成的条目**仍然留在 `items[]`**（带自己的 `start` / `end` / `status`），由调用者解读为「过期未完成」，而不是被藏起来——藏掉会让用户以为共享丢了。`now` 缺失或非法时退化为旧行为（最早一条未完成），纯函数语义不因调用方疏漏而崩。

  ```js
  const nowMs = Number.isFinite(now) ? now : -Infinity;
  let nextIdx = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].running) { nextIdx = i; break; }
  }
  if (nextIdx < 0) {
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].status === 'completed') continue;
      if (rows[i].end_ms > nowMs) { nextIdx = i; break; }
    }
  }
  ```

- **契约同步**：`electron/lib/mcp/server.cjs` 的 `TOOL.description` 明写「下一项只取还没结束的条目，已过去的条目仍列在 items 里但不再算下一项」——工具描述是模型唯一能读到的契约，行为改了描述必须跟着改，否则模型会照旧解释。`docs/MCP.md` §1 字段表同步。

- **回归**：`scripts/verify-mcp-today-core.cjs` 从 24 → **26 断言**：
  - `M10b`：13:06 查询时，07:30 与 09:00 两条都已结束 → 两条都在 `items` 里、`next_item === null`、`as_of` 正确；混入 14:00 那条 → 下一项是它而不是更早的；混入 13:00–13:30 那条（跨过 now）→ 下一项是它（运行中优先）。
  - `M10c`：`now` 早于所有条目 → 下一项是最早那条；`now` 恰好等于某条 `end` → 该条已结束（严格 `end > now`），下一项跳到后一条。

  未改动 `items` 的顺序与字段白名单，`verify-mcp-electron.cjs`（44）与端到端链路不受影响。

---

## 11. A 包：多连接授权与六工具（2026-12-18）

基线：`e391e4f`（`next_item` 语义修复）。本轮把 MCP 从「一台设备一条令牌一个工具」扩成「多条 AI 连接、各自独立工具与范围」，并补上「草稿提案 → 桌面确认」的闭环。未 push。

提交集（七笔，均未 push）：`e6b1ea8` fix(time-plan) / `7312858` feat(mcp) / `a2e8411` feat(mcp-ui) / `2ea0fb9` docs(mcp) / `4fc38de` feat(mcp 四档档位) / `0a304fa` test(mcp 档位) / `f7cc3b9` docs(mcp 档位)。

### 11.1 分层证据

| 层 | 内容 | 状态 | 证据 |
| --- | --- | --- | --- |
| ① 连接模型（纯 Node） | 新连接默认「只读」档位但零对象范围、对外视图永不带令牌、期限 30 天上限、工具清单 = 注册表 ∩ 授权、参数严格校验、只有长期连接落盘、v1 迁移不扩权、解不开令牌的连接跳过、上限 32 条 | ✅ 通过 | `node scripts/verify-mcp-clients.cjs` → `VERIFY_MCP_CLIENTS_PASS (44 assertions)` |
| ①b 权限档位（四档自主程度） | 四档齐全（只读 / 建议 / 协作 / 自定义）、默认只读、写草稿只在建议与协作、`presetPolicy('custom')` 与未知档位都返回 `null`、手工改工具后掉回自定义、legacy 连接不受档位影响、协作档新建即 `scope_mode='pool'` | ✅ 通过 | 同上 C1b–C1f |
| ② A/B 双客户端隔离 | A 只看到自己的工具与条目；A 调 B 的工具 `-32602`；`initialize` 的 instructions 只列本连接工具；A 暂停不影响 B；最近访问按连接记录 | ✅ 通过 | 同上 C12–C17、C29、C33 |
| ③ 五工具 + 草稿提案 | week / list_actions / recall_experience / search_knowledge 各自结构；失效条目一条都不带；不命中给空列表 + 说明；未授权连接 `-32602` 且不触发提案回调；授权后返回 `pending` | ✅ 通过 | 同上 C18–C27 |
| ④ 状态机 | 暂停 `connection_paused`、到期 `authorization_expired`、范围保存失败 `sharing_unavailable`、无快照 `desktop_unavailable`、总开关关闭时所有连接 `sharing_disabled` 且 `tools/list` 为空 | ✅ 通过 | 同上 C28–C36 |
| ⑤ 旧单令牌兼容 | `createTimeringMcpServer({token, getState})` 仍只暴露 `timering_today`，写工具仍被拒 | ✅ 通过 | 同上 C37–C39；`node scripts/verify-mcp-today-core.cjs` → `VERIFY_MCP_TODAY_CORE_PASS (26 assertions)` |
| ⑥ 真实 Electron 端到端 | 默认关闭、逐条勾选、改期、撤回、撤销配对、暂停、冷重启清空、存储写入失败反例、备用端口反例、独立协议客户端握手 | ✅ 通过 | `node scripts/verify-mcp-electron.cjs` → `VERIFY_MCP_PASS (44 assertions)` |
| ⑦ 跨设备映射 | Serve 映射归属与 verify 收紧（假 CLI，不动真实网络） | ✅ 逻辑回归通过 / ⏳ 真实流量未验证 | `node scripts/verify-mcp-tailscale-mapping.cjs` → `VERIFY_MCP_TAILSCALE_PASS (18 assertions)` |
| ⑧ Minis 真机 | iPad Minis 会话实际调用六工具、含提案 | ⏳ 未验证 | 本轮没有连真实 iPad；兼容性依据仍是对 OpenMinis 源码的核对，不是真机结果 |

### 11.2 本轮改了什么

**1) 连接模型（新增 `electron/lib/mcp/connections.cjs`）**

- `TOOL_CATALOG` 六条：`timering_today`、`timering_week`、`timering_list_actions`、`timering_recall_experience`、`timering_search_knowledge`（`kind:'read'`）+ `timering_propose_action`（`kind:'draft'`，必填 `title` / `request_key`）。
- 每条连接：`id`、`name`（≤40）、`tools[]`、`scope_mode`（`pool` / `selected`）、`action_ids[]` / `reflection_ids[]` / `knowledge_unit_ids[]`（各 ≤200）、`expires_at`（≤30 天或 `null`）、`long_term`、`enabled`、`scope_rev`。
- `connectionPublicView()` **永不返回令牌**（明文或密文都不带）；`serializeConnectionFile()` **只落盘 `long_term` 的连接**——短期授权不该在磁盘上留痕。
- `parseConnectionFile()` 兼容旧的 `gp-mcp-pairing-v1`：迁移成一条 `legacy:true`、`tools:['timering_today']`、`scope_mode:'pool'` 的连接，**不扩大旧客户端权限**。
- **权限档位（自主程度）四档**：`read` 只读（五个只读工具，默认档）/ `suggest` 建议（只读 + 提交草稿）/ `collab` 协作（只读 + 草稿，范围默认 `pool`）/ `custom` 自定义。档位**不是新的存储字段**，只是 `tools` + `scope_mode` 的一组预设，所以旧档案读进来自然落到「自定义」、不会被悄悄提权；`presetOf()` 由现有字段反推档位，`applyPreset()` 就地铺开，`presetPolicy('custom')` 返回 `null` 表示「不替你决定」。新建连接默认只读，且对象范围仍是「仅选中条目」且一条都没选，所以**默认连接依然读不到任何数据**。legacy 连接固定只有 `timering_today`，档位对它只显示不可提高（`gp:mcp:client-update` 里显式 `!conn.legacy` 才应用档位）。

**2) 服务端多连接鉴权（重写 `electron/lib/mcp/server.cjs`）**

- `findConnectionByToken` 遍历全部连接做常量时间比较；找不到 → `401 {code:-32001}`，不带任何连接信息。
- `gateConnection` 依次判定：总开关 → 连接暂停 → 期限到期 → 范围不安全 → 快照过期。每一态对应不同错误码，客户端能区分「没给你」和「暂时读不到」。
- `tools/list` 在非 `active` 时返回**空数组**，避免客户端以为还有工具可用。
- 调用未授权工具返回 `-32602 Unknown tool`，**不区分**「没这个工具」和「没给你这个工具」——不泄漏工具存在性。
- `validateArgs` 严格：未声明字段、缺必填、超长、超范围一律 `-32602`。

**3) 主进程连接运行时（`electron/main.cjs`）**

- `mcpRuntime.connections[]` 取代单一 `token`；`mcpPairingFs` 仍是唯一文件原语（已登记 classifier `PRIMITIVE_WRAPPERS`）。
- `mcpApplyPublish(conn, payload)` 校验 `scope_rev`：渲染端拿旧版本发布 → `ERR_MCP_STALE_SCOPE`；`degraded:true` → 置 `scope_unsafe` 并清快照。
- 新增 11 个 IPC：`gp:mcp:clients`、`client-add`、`client-update`、`client-pause`、`client-resume`、`client-rotate`、`client-remove`、`client-publish`、`proposals`、`proposal-decide`、`stop-all`（全部首行 `isTrustedSender`；连同既有 9 个，`gp:mcp:*` 现共 20 个 handler）。
- 工具/范围/期限变化立刻 `mcpInvalidateConnection`（`scope_rev` 自增），旧快照作废。

**4) 提案闭环（新 `timering_propose_action` → 桌面确认）**

- 主进程只存提案、**不建正式行动**：`mcpProposeAction` 按 `${connection_id}:${request_key}` 幂等，同键同指纹返回 `duplicate:true`，同键异指纹返回 `idempotency_conflict`。
- 渲染端 `McpProposalInbox` 每 5 秒轮询，用户点「接受」时走**和手工新建完全相同的提交门禁**（`createAction` → `applyRemoteCommit`），成功后才回写 `action_id` 并标记 `accepted`。
- 设计理由：让主进程直接 `commitDomain` 会绕过渲染端的提交门禁与草稿来源复核，所以提案的落地权留在渲染端。

**5) 渲染端（`McpSharingPanel` / `McpSharingPublisher` / `mcp-sharing.ts`）**

- 面板升级为「AI 连接」：新增连接、**选自主程度（默认只读）**、逐连接勾工具、选范围（授权池全部 / 仅选中条目）、设期限（会话 / 24h / 7d / 30d / 长期）、暂停 / 恢复 / 轮换 / 删除、一键停止全部。
- 授权池扩成三段（排期 / 经验 / 资料），每段各 ≤200 条；取消勾选先 `invalidatePublishedScope()`（fail-closed）。
- `McpSharingPublisher` **按连接逐条推**，不再推单一全局快照——单一快照会让 A 的范围被 B 覆盖。

**6) 时间规划拖放加固（`TimePlanBoard.tsx`）**

- `dropAt` / `dropOnDay` 原先只读 React state `dragId`；dragstart 与 drop 落在同一个任务时闭包仍是 `null`，整次拖动静默丢弃。改为 `dragIdRef` + `draggedId(ev)`（优先 `dataTransfer.getData('text/plain')`）。

### 11.3 反例（真实 Electron）

| 反例 | 期望 | 结果 |
| --- | --- | --- |
| A 调 B 的工具 | `-32602`，不泄漏存在性 | ✅ C14 |
| A 暂停后 B 仍可用 | B 不受影响 | ✅ C29 |
| 连接到期 | `authorization_expired` + `tools/list` 空 | ✅ C30 |
| 范围保存失败 | `sharing_unavailable`（不是「今天没事」） | ✅ C31 |
| 总开关关闭 | 所有连接 `sharing_disabled` + `tools/list` 空 | ✅ C35 / C36 |
| 不属于任何连接的令牌 | `401`，不带连接信息 | ✅ C34 |
| 未授权连接提草稿 | `-32602` 且**不触发**提案回调 | ✅ C25 |
| 草稿缺 `request_key` | 参数校验拒绝 | ✅ C27 |
| 渲染端用旧 `scope_rev` 发布 | `ERR_MCP_STALE_SCOPE` | ✅ 代码路径 |
| 旧单令牌客户端 | 仍只 `timering_today`，写工具仍被拒 | ✅ C37 / C38 |
| 新建连接未勾选任何条目 | 只读档位给五个只读工具，但一条数据都读不到（范围为空） | ✅ C1 |
| 想给 legacy 连接切「协作」 | 档位对 legacy 不生效，工具集不变 | ✅ C1e |
| 在「自定义」下手动摘掉工具 | 档位显示掉回「自定义」，不残留上一档语义 | ✅ C1d |

### 11.4 回归

```bash
node scripts/verify-mcp-clients.cjs           # 44 条：多连接隔离、五工具、提案、状态机、四档档位、旧兼容
node scripts/verify-mcp-today-core.cjs        # 26 条：契约、切段、排序、协议、认证、错误态
node scripts/verify-mcp-electron.cjs          # 44 条：真实 Electron + 真实 HTTP + 独立协议客户端
node scripts/verify-mcp-tailscale-mapping.cjs # 18 条：Serve 映射归属（假 CLI）
node scripts/verify-confirm-defer-mcp-legacy-electron.cjs  # 19 条：legacy 档案下开启共享 + 再暂缓
node scripts/verify-go-schedule-electron.cjs  # 13 条：空态「去排期」→ 排期 → 勾选 → 客户端读到
node scripts/verify-t1-time-plan-electron.cjs # 66 条：时间规划（含拖放加固后的真实拖动）
node scripts/verify-u-continuous-electron.cjs # 19 条：跨场景连续链（草稿 → 正式行动 → 排期 → 冷重启）
```

时间规划侧另跑了 `verify-w1-signoff-electron`（39）、`verify-p7-recall-electron`（53）、`verify-m3-m4-knowledge-branch-electron`（154），均 PASS。

> **T1-6 说明**：`verify-t1-time-plan-electron.cjs` 的周视图拖动原先用裸 `dragTo`，在源块滚出视口、目标 slot 落在 sticky 表头遮挡区时浏览器**一个拖放事件都不派发**，表现为计划时间原地不动。已在脚本侧加 `dragPlanBlockTo()`：先扫描出「源与目标同时通过命中测试」的滚动位置，再执行真实拖动。这是脚本驱动方式的问题，不是产品缺陷——产品侧拖放在滚到位后一直可用。

### 11.5 构建与写点清单

- `npx tsc --noEmit -p apps/web/tsconfig.json` → EXIT 0。
- `npm run build` → EXIT 0，`MANIFEST_OK files=224 roots=electron,packages`（224 条写点，0 违规；新增 `electron/lib/mcp/connections.cjs` 使文件数从 223 增至 224）。
- `git diff --check` 干净（仅 CRLF 提示）。

### 11.6 停点与边界

- 未 push、未公开仓库、未启用公网（仍只监听 `127.0.0.1`）。
- 未覆盖用户已有配对与真实档案：所有验收跑在隔离 profile（`--gp-user-data=<tmp>`）。
- 真机 Minis 与真实大模型回答仍是**未验证范围**，需要你在允许的设备上接一次再签认。
- 跨设备真实流量仍未验证：`tailscale status` 报节点离线，`-Action check` 如实输出「节点离线 / 还没有映射」。