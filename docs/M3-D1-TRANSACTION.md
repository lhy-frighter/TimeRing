# M3·D1 多文件事务方案（CreateAction 开工前冻结）

> 解决的问题：一条领域命令（如 CreateAction）会同时改 **对象(raw-materials.json)、事件(event-ledger.json)、元数据(storage-meta.json，含 generation/seq/幂等台账)**。多个文件各自 `tmp→rename` 不是一个事务——进程可能在第二次 rename 前崩溃，留下"对象已写、事件没写"的半提交。本文件冻结选型与崩溃矩阵，CreateAction 及后续所有领域命令都走同一事务原语。

## 1. 选型：方案 A——事务清单（journal）+ 两阶段替换

| 方案 | 做法 | 结论 |
|---|---|---|
| A 事务日志/WAL | prepare（全部 stage 文件写好并校验）→ committing（提交点）→ 逐个 rename → committed | **采用**。现有分桶文件保留、改动面可控；D2 迁移状态机、last-known-good 可直接复用同一恢复器 |
| B 单一权威提交文件 | 对象/事件/meta 合入一个版本化状态文件原子替换，分桶仅作派生视图 | 暂不采用：要重排现有五个桶文件，自用期数据量虽小，但会与 D2 迁移叠加风险；若后续单文件膨胀或桶间一致性成本过高，再评估迁到 B |

选 A 的根本原因：**提交点是单个 journal 文件的一次原子状态翻转**，而不是"多个 rename 恰好都成功"。

## 2. 磁盘布局与状态机

```
<dataDir>/
  raw-materials.json / event-ledger.json / storage-meta.json / ...   // 正式文件
  txn/
    <txid>.journal     // {state, targets:[{file, sha256}], generation, created_at, updated_at}
    <txid>/<file>.stage // 每个目标文件的完整新内容（DataFile 信封）
```

journal.state：

```
prepared ──(全部 stage 写好并回读 SHA-256 校验通过)──▶ committing
committing ──(所有目标 rename 收敛到期望校验和)──▶ committed ──▶ 清理(删 stage 目录与 journal)
```

- `prepared`：只写了 stage，**绝不动正式文件**；
- `committing`：**唯一提交点**，从此恢复器保证把所有目标收敛到新内容；
- `committed`：收尾，幂等清理。

## 3. 提交流程（单写者串行队列内执行）

1. 生成 txid（由命令名+幂等键派生，保证重试对应同一事务）；在内存工作副本上完成全部业务变更与校验（幂等、generation、seq、Schema），**先不碰正式文件**。
2. `prepared`：把每个目标文件的最终内容写入 `txn/<txid>/<file>.stage`，逐个回读并算 SHA-256，与预期比对；任一失败：清理 stage，整体失败返回，正式文件不变。
3. journal 翻到 `committing`（原子写 journal 自身）。
4. 逐个目标：若正式文件当前 SHA-256 已等于目标值则跳过，否则把对应 stage 原子 rename 覆盖正式文件。
5. 全部收敛后 journal 翻 `committed`，删除 stage 目录与 journal。
6. 返回持久化回执；**只有走到这里才允许"已保存"**。

## 4. 崩溃矩阵（恢复器在构造 storage 时运行）

| 崩溃点 | journal 状态 | 正式文件现状 | 恢复动作 | 结果 |
|---|---|---|---|---|
| 对象 stage 写入前/中 | prepared 或无 journal | 全旧 | 删 stage/journal | 全部**不存在**（回到提交前） |
| 全部 stage 写完、未翻 committing | prepared | 全旧 | 同上，放弃 | 全部不存在 |
| committing 已翻、rename 第 1 个文件后 | committing | 部分新部分旧 | 对每个目标按期望 SHA-256 补齐 rename | 收敛为**全部存在** |
| 多个 rename 之间 | committing | 部分新 | 同上，已新的跳过、未新的补上 | 全部存在 |
| 全部 rename 完、未翻 committed | committing | 全新 | 校验全部=期望→翻 committed→清理 | 全部存在 |
| committed 后、清理前 | committed | 全新 | 幂等清理残留 | 全部存在 |
| stage 自身损坏 | committing | 部分 | 期望 stage 缺失/校验不过 → ERR_STORAGE_CORRUPT，**不猜、不半提交**，等备份/人工 | 显式失败 |

**不变量**：恢复完成后，本次命令涉及的 Action 对象与 Event 必须**同时存在或同时不存在**；不允许"对象在、事件缺"或反之。恢复器对每个 journal 必须收敛到唯一结果，且可重复执行（幂等）。

## 5. 与幂等台账的配合

- 幂等台账（键→{command,fingerprint,receipt}）是 storage-meta 的一部分，**与对象/事件在同一事务内提交**，因此不会出现"事件提交了、台账没提交"。
- 重试同一命令：若上次已 committed，幂等台账命中→回第一次原始回执，不再产生第二个 Action/Event；若上次停在 committing，恢复器先收敛，命令层随后同样命中幂等。
- 指纹仍由领域命令层按**调用方原始输入**用 canonical v1 + SHA-256 计算（不含主进程补的时间戳）。

## 6. 统一原语 commitDomain（三后端同语义）

```ts
commitDomain(req: {
  command: string;                 // 领域命令名，如 'CreateAction'
  idempotencyKey?: string;
  fingerprint?: string;            // 领域层按原始输入算的 canonical SHA-256
  baseGeneration?: number;         // 乐观并发；过期 -> ERR_VERSION_CONFLICT
  upsertObjects?: AnyObject[];     // 本事务内写入的对象（新增）
  appendEvents?: LedgerEvent[];    // 本事务内追加的事件
}): { receipt: WriteReceipt; objects: AnyObject[]; events: LedgerEvent[] }
```

- 一条领域命令**只推进一次 generation**（不是每个文件一次）；对象 seq、事件 seq 在同一工作副本内分配。
- 文件后端：upsertObjects→raw-materials、appendEvents→event-ledger、台账/序号→storage-meta，三者通过 §3 事务一次性提交。
- 内存后端：同步一次性变更（天然原子）；浏览器 localStorage 后端：单 JS tick 内连续写多键（单线程无交错，但非断电原子，局限写入文档，正式权威数据以桌面文件端为准）。
- 旧的单目标方法（insertObject/appendEvent 等）内部也改走同一事务原语（单目标事务），行为与契约测试不变。

## 7. 验收（在宣称"一条命令原子产生对象和事件"前必须全绿）

1. 逐点模拟 §4 崩溃矩阵：在 prepared/各 rename 之间/committed 前注入崩溃（直接在磁盘布置对应状态后重新构造 storage），恢复后 Action 与 Event 同时在或同时不在。
2. 同一 CreateAction 命令重放（含重启后）不产生第二个 Action 或 Event，回第一次回执。
3. 并发 N 条领域命令串行提交，generation 恰好 +N，无交错半提交。
4. stage 损坏 → ERR_STORAGE_CORRUPT，不产生半提交。
5. 内存/文件/浏览器三后端同一组 commitDomain 契约测试语义一致。


## 8. 幂等台账容量与保留策略（D1 只冻结设计，D2 实现）

幂等台账（storage-meta.idem / localStorage gp:storage-meta）支持跨重启重放，但不能无限增长。D1 先冻结以下口径，D2 落地清理器，当前不实现自动过期。

1. **只存指纹，不存原始 payload**：每条记录仅保存 { command, fingerprint, receipt }，禁止把调用方原始输入（可能含对话原文、健康/身份等敏感内容）复制进台账。
2. **幂等键格式与长度**：idempotencyKey 为调用方生成的不透明字符串，长度上限 128；超长在领域命令入口拒绝（ERR_PAYLOAD_TOO_LARGE），不截断后静默使用。
3. **按命令类型设保留期**（D2 实现，D1 先登记默认值）：
   - 迁移类命令（D2 迁移状态机）与永久治理事件（RecordGovernanceDecision）：长期保留，保证迁移/授权可安全重放，清理器不得删除；
   - 普通创建类命令（CreateAction 等）：默认保留 90 天，足以覆盖网络重试、崩溃重放与短期重复提交；
   - 草稿/临时类命令：保留 7 天。
4. **总量上限与告警**：台账条目设软上限（默认 5 万条）；达到上限时不删除仍在保留期或标记为永久的记录，而是停止清理并产生可观测告警（ERR_STORAGE_* 之外的运维信号），避免静默丢失重放能力。
5. **清理安全约束**：清理只删除"超过保留期且非永久、非进行中迁移"的条目；正在进行的迁移命令、其引用的第一次回执不得被清理；清理动作本身记录 generation 推进，可重入、幂等。
6. **擦除联动**：D3b 擦除某对象/对话时，相关幂等记录按擦除凭证一并处理；台账中不允许残留足以重建已擦除原文的信息（第 1 条已保证只存指纹）。

## 9. D1 第二纵切验收结论与五条约束边界（2026-09-05，用户签认）

**验收结论**：CreateAction 纵切正式验收通过——"一个由主进程解释的领域命令，可以经过幂等校验和事务协调，同时产生对象、事件、meta 与持久化回执，并在重启后保持一致"已成立，是 D1 的关键架构证明。第三纵切 CreateCommitment 按同口径实现并通过 `scripts/verify-d1-createcommitment.cjs` 十项端到端清单。

以下五条约束边界为后续所有领域命令纵切与 D2/D3 的**硬性要求**：

1. **擦除回执的安全边界**：真边界 = ①renderer/preload 无对应 IPC 命令；②`actor=system` 只能由主进程写入、不接受 payload 传入；③只能由 `EraseContent` 协调器的内部结果触发；④回执 outcome 由删除目标**逐项验证结果**计算，不存在"直接指定 success"的调用路径。bundle 不导出工厂只是辅助措施。HMAC 落地前措辞统一为"**生成系统回执**"，不称"签发"（governance.ts 注释已同步）。
2. **有效敏感等级不信任调用方申报**：`max(declared, floor)` 方向不变，但 floor 必须由主进程根据**实际看见的**信息计算——命令类型、payload 字段、subject/source 元数据、是否发送云端、所属知识空间；renderer 申报的 `data_categories` 只能作为补充证据，不能作为事实来源（少报不得绕过）。当前 data_consent 已按命令类型抬 floor 到 sensitive；后续每新增命令类型都要在该函数登记其类型下限。
3. **浏览器后端异常原子性（本轮已实现）**：BrowserStorage `commitDomain` 提交前快照（对象/事件/seq/幂等台账），任一 localStorage 写入失败（配额/异常）→ 内存整体回滚 + 已写键尽力恢复旧值 → 抛稳定 `ERR_WRITE_FAILED`；generation 不推进、幂等键不残留、重放可干净重做（`browser-commit-domain.test.ts` 四路径）。**能力差异如实标注**：多键 localStorage 无法等价防御"页面终止级"半提交——措辞为"**逻辑语义一致，崩溃原子性尚未与文件端等价**"，不宣称三后端完全等价。
4. **FileTransaction 措辞与耐久性**：保证级别表述为"**应用语义下可恢复原子提交**"——外部文件观察者在 committing 窗口可能看到部分目标已替换的中间态；应用内读取全部经主进程单写者串行队列，启动先 `recover` 再水合，committing 为同步段不与并发 IPC 交错。stage/journal 写入已改为 **fsync 后才返回**（回执前数据真正落盘）；journal/stage/target 同目录同保护级别。
5. **D2 cutover 前不混用后端**：新文件管线仅经实验开关/隔离 userData 验证（正式 UI 数据仍走 localStorage 旧路径）；同一用户操作**不得同时写 localStorage 与文件**；D2 迁移与切换完成前不宣布文件后端为正式事实源；UI 接线后必须显式显示当前存储模式与 generation。

**下一纵切顺序（按领域依赖）**：CreateCommitment ✅ → UpdateCommitment/WithdrawCommitment → CreateAction UI 接线（保存中/已保存/失败三态）→ Action 关联/解除 Commitment → CompleteAction → 复盘与认识候选 → 对话和情境 → 删除请求。

## 10. 第四/五纵切补充约束（2026-09-05，用户评审冻结）

1. **命令更名**：`CancelCommitment` → **`WithdrawCommitment`**（领域结果就是 status=withdrawn；"取消向导"= 不产生任何记录的 CancelCommitmentWizard 概念，两者永不混用）。已全仓更名（代码/测试/验证脚本/vendor）。
2. **命令检查顺序冻结**：①IPC 来源与 envelope → ②scope 权限 → ③canonical 指纹 → ④幂等查询 → ⑤expected generation → ⑥状态机 → ⑦事务。**幂等命中不得绕过第②步权限**（知道幂等键不能用于探测历史治理决定）；`lookupIdempotency` 保持主进程内部能力，不进 preload/renderer。main.cjs 已用 `checkScopePermission` 显式落位（当前单用户桌面 = 可信发送方；D6 扩展为按 scope 权限票据）。
3. **承诺撤回后，关联行动语义**：不自动删除、不自动取消、不标记失败；`commitment_ref_id` 保留作为**历史来源**（Withdraw 不清除它）；查询投影负责标注"所关联承诺已撤回"；用户可继续独立完成、重新挂其他承诺或暂缓；不因撤回要求解释。**新行动不得挂到已撤回承诺**（LinkActionToCommitment 对非 active 承诺抛 ERR_INVALID_STATE——已实现并验证）。
4. **changed:false 语义确认**：全无变化不推进 generation、不产生 updated 事件、回执标 changed:false；部分变化只为实际改变的对象产生事件；`changed_fields` 由主进程比较 before/after 生成（builder 在主进程 vendor 内运行，renderer 只发 narrow 输入，无法声明）。
5. **UI 接线前置约束（CreateAction UI 纵切适用）**：D2 cutover 前只允许在实验存储开关/隔离 userData/专门测试模式下连接文件命令管线；禁止"页面读旧 localStorage + 写新文件"的分裂读写；禁止过渡期双写；正式自用数据保持当前权威路径直到 D2 完成切换。保存状态由主进程回执驱动：正在保存 → 已保存 / 保存失败·重试；重试沿用原 idempotency key；失败保留用户输入、显示为"尚未保存的草稿"而非正式行动；`changed:false/existing:true` 显示已保存但不插入第二条；收到新 generation 才更新读模型版本。
6. **关联/解除必须用领域命令**：`LinkActionToCommitment` / `UnlinkActionFromCommitment`（不开放通用 UpdateAction）。主进程校验行动与承诺存在、承诺 active；允许行动不挂承诺；解除不要求理由；不自动修改 why_ref_ids；关联变化产生可追溯 updated 事件。（两者已实现并通过 verify-d1-link-unlink.cjs。）

## 11. P0 修正与 UI 纵切收口（2026-09-05，用户评审后）

**两项 P0 修正**：

1. **存储模式主进程权威（P0-1）**：`gp:flags.experimentalFileStorage` 停止参与后端选择（已从 flags 移除）。模式由主进程启动时决定——`--gp-storage-mode=file`（E2E/实验）或 D2 后 MigrationLedger.cutover_state；默认 'legacy'（正式自用数据仍走 localStorage 权威路径）；**一次会话固定，renderer 只能经 StorageSession 读取 mode，preload 不提供 setStorageMode**。杜绝"不同窗口不同后端/运行中切换/误以为退出即撤销"。
2. **草稿迁出 localStorage（P0-2）**：主进程草稿区 `growth-drafts.json`（fsync 持久化）+ 白名单 IPC `gp:drafts:save`（同键幂等）/`gp:drafts:delete`。草稿特性冻结：独立于正式 Action、**不产生成长事件**、显式 status='draft'、默认不进普通备份（D2 备份框架排除该文件）、**纳入擦除范围**（D3b 扩展位置）、7 天过期自动清理、提交成功后删除（失败由重启对账兜底）。`gp:action-drafts` localStorage 键废弃（e2e 断言不存在；真实用户此前无草稿存量，无迁移需求）。

**session 接口投影化**：`gp:data:session` 返回**只读应用投影**（mode/schema_version/generation/projection{objects,events}/drafts/migration_state）——**不含**幂等台账、事务 journal、文件路径、内部校验材料。legacy 模式不带投影。

**UI 按稳定错误码分流恢复**（action-save-flow.ts，纯逻辑可注入故障注入测试 10 条）：

| 错误码 | 行为 |
|---|---|
| 临时 IO（ERR_WRITE_FAILED 等） | 保留草稿，原键重试 |
| ERR_VERSION_CONFLICT | 重新水合投影 → 同一意图同一幂等键继续（generation 不是意图指纹的一部分，不得换键绕过） |
| ERR_SCOPE_DENIED | 不自动重试，提示无权访问 |
| ERR_NOT_MIGRATED | 停止写入，提示存储模式尚未准备 |
| ERR_IDEMPOTENCY_CONFLICT | 不换键绕过，进入冲突处理 |
| ERR_INVALID_STATE | 重水合 + 保留输入供重新判断 |

**UI 纵切真实页面 E2E（e2e/create-action-ui.spec.ts，3 条）**：①实验闭环（创建→只出现一次→业务 localStorage 键冻结含 gp:action-drafts 不存在→重启持久）；②双击保存→session 快照恰 1 条→重启仍 1；③非实验模式零文件写入。事故记录：一次失败构建遗留孤儿 bundle（index-Bvy_D_7w.js）曾被 index.html 继续引用，导致守卫"看似生效实则未加载"——修复=清理孤儿 + 排查手段（grep dist 引用）。D-017.9 家族新条目：清理失败构建残留必须作为构建规程。
