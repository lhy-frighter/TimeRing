# M3·D3a-3-4 唯一激活提交器（Activation Committer）—— 实现设计 v0.2.2（待签认，复签前不编码）

> 状态：**v0.2.2 草案，停等签认**。本片是 D3a-3 六片中唯一真正改写权威状态的一片，属不可逆高风险变更，按「大改先方案签认」纪律先出本文档。
> 上游已封板：D3a-3-0=`47571f9`、3-1=`7925f01`、3-2=`e986d46`、3-3A=`21510bb`、3-3B=`92c50c0`（均 PASSED/FROZEN）。
> 设计依据：`docs/M3-D3A-3-ACTIVATION-MIGRATION-DESIGN.md` v0.2.1（b585380 签认）§6/§8/§9/§11。
> **红线（不变）**：hardDelete 全程 BLOCKED；不新增 renderer/preload/IPC **写**通道；Web 本阶段不可激活；激活后无「无损一键回内联」。

## 0. v0.1 → v0.2 差异表（本轮收口）

| # | 级别 | v0.1 | v0.2 收口 |
| --- | --- | --- | --- |
| 1 | P0 | 复用通用 `FileTransaction`，但其根目录 .json 白名单/删除白名单/BASENAME_RE 承载不了 receipt、两份 .enc、keys，也不能删 event-ledger.json | 新增**激活专用事务 `ActivationFileTransaction`**（独立 `txn-activation/` 目录、独立封闭白名单与固定根文件名）；**通用 FileTransaction 一行不放宽**（见 §5.1） |
| 2 | P0 | stage fsync+回读后立即翻 prepared→committing，无提交前 guard | 激活事务在 **prepared journal 落盘之后、committing 翻转之前**插入 `preCommitGuard`：重算当前六源 + staging hash，全一致才放行，否则零修改 abort（见 §5.3） |
| 3 | P0 | 两份密文/密钥登记的事务边界与命名含糊（动态文件名、子目录） | **固定根文件名**；两份密文各一把**独立 DEK**；`archive-keys.json` 同时登记两条 key entry；两份密文+keys+Receipt+meta+committed journal+删内联**同一激活事务**；崩溃恢复**复用已 stage 密文，绝不重算 DEK/IV**（见 §5.2、§6） |
| 4 | P0 | Receipt 自带 `receipt_ref` 又对含该字段的 Receipt 算 digest → 自引用哈希无法构造 | Receipt 内只有稳定 `receipt_id`；封套 digest 对**不含 digest 的 receipt 规范 JSON**计算；`meta.receipt_ref` 保存**冻结编码**的「固定文件名#digest」（见 §7.1） |
| 5 | P0 | 重启验证把 Receipt.status 从 pending 改 verified，使 digest 与 meta.receipt_ref 失效、破坏永久凭证不可变 | Receipt **固定为 committed、一次写入永不改写**；验证结果只是**运行时派生状态**；如确需持久化另写**独立追加式** `gp-activation-verification.json`，本片默认不建（见 §7.3、§8） |
| 6 | P0 | 激活前后 generation/seq 接续未冻结 | 冻结：头 `{g,n}` → 边界 `{g+1, n}`；提交后 meta `generation=g+1, nextEventSeq=n`；**激活不伪造任何业务事件**；首条激活后业务事务从 `generation=g+2、ledger_seq=n` 接续（见 §5.4） |

**四项拍板裁决（已采纳）**：① 固定根文件名、不允许动态路径进事务；② Receipt 不写业务治理对象；③ 本片不开放生产按钮；④ 独立密钥登记，但**必须同时登记两份密文并纳入激活事务**。

## 0.1 v0.2 → v0.2.1 差异表（纯文档收口，三处恢复边界 + 两项口径）

| # | 级别 | v0.2 | v0.2.1 收口 |
| --- | --- | --- | --- |
| 7 | P0 | 固定白名单只限制「允许写哪些」，仍允许只提交子集；journal 未绑定身份 | 激活事务严格 journal **必须绑定 activation_id、确定性 txid（`activation-<id>`）、source_snapshot digest**；目标集**精确等于 10 个写目标 + `event-ledger.json` 唯一删除目标**，缺一/多一均在零写前拒绝；recover 交叉核对 persistent journal/meta 的 activation_id，预先存在但**不属于同一 activation 的 receipt/keys/密文一律 recovery，禁止覆盖**（见 §5.1、§5.3） |
| 8 | P0 | 既要求 committed journal 存在，又说验证后删除 journal，二次启动矛盾；与 D2 bootstrap「同位」未冻结先后，激活后 event-ledger 缺失可能被 D2 误判 cutover 损坏 | **冻结启动决策树**：先 recover 激活事务→重读证据；只要存在任一激活证据（journal/meta/receipt/triple header），**激活 bootstrap 独占处理**（prepared→维护态；committed→三证验证）；**完全无激活证据才进入 D2 bootstrap**。committed journal **验证后不删除、不改名**，长期保留为凭证；meta 是唯一模式事实源，journal/receipt 只是被校验的一致性副本（见 §3、§8、§9） |
| 9 | P0 | 直接复用 3-2 的 `abortActivation`（只删 persistent journal，不了解 txn-activation），会留下无归属事务并阻塞后续 | abort 由**激活协调器提供原子语义**：仅当激活事务不存在或仍 prepared 才可 abort；先验证 activation_id 并**清理 prepared stage/事务 journal，确认完成后才删 persistent journal**；事务已 committing/committed 则**拒绝 abort**，只能收敛或进 recovery_required（见 §9） |
| 10 | 口径 | source_snapshot 笼统写「六源」，B 盘清单用 `nextEventSeq` | source_snapshot 改为**按 route 判别的严格联合**，列明 A/B 各自六个精确文件键；适配器统一输出 **`next_event_seq`**（B 的 `nextEventSeq` 在适配器边界归一，禁止隐式混用）（见 §2） |
| 11 | 口径 | preCommitGuard 只核六源与 stage hash | guard **再加新产物旧状态检查**：Receipt、两份密文、keys 必须原本不存在，或属于同一 activation 的合法恢复现场（同 activation_id 且内容 hash 一致）；**禁止覆盖无归属残留**（见 §5.3） |

## 0.2 v0.2.1 → v0.2.2 差异表（最后一处内部一致性）

| # | 级别 | v0.2.1 | v0.2.2 收口 |
| --- | --- | --- | --- |
| 12 | P0 | 规定 committed journal 验证后**永久保留**，与已封板 3-0 `resolveLedgerMode` 冲突——后者把**任何** committed activation journal 识别为 `activating/JOURNAL_COMMITTED_PENDING_VERIFY`，永久保留会使 JsonFileStorage 写入门始终认为系统仍在 activating，验证成功也无法开放三层业务写 | 恢复「**验证成功后幂等删除 committed journal**」：journal 是**可选**证据（存在则必须 committed 且 ID 一致，不存在则凭完整 meta+Receipt+triple header 验证）；三证通过后先安全、幂等删除 journal，**删除成功后才构造业务存储/开放业务写，删除失败保持维护态**；崩溃后 journal 在/不在均可重新验证。**不改动已封板的 3-0 解析语义**（见 §3、§8、§9、§14） |

---

## 1. 本片目标与非目标

### 1.1 目标（唯一激活提交器必须做到）
1. 消费 3-3A（A 类）/3-3B（B 类）产出的 staging，把账本从 `inline_with_validated_shadow` 一次性、单事务切到 `triple_authoritative`（仅 Electron/file）。
2. 在同一激活事务内：写双维激活边界 + 完整激活元组 + ActivationReceipt + 两份密文（内联归档、ProvenanceBody）+ 双 DEK 密钥登记，并把在线内联账本迁出删除。
3. 提交后当前会话**保持维护态**，不开始 triple 业务写；受控重启后由新会话验证器三证一致才恢复业务写。
4. 提供 prepared 阶段干净放弃（abort）、逐阶段崩溃收敛/回滚、销毁适配器重建重载的完整恢复矩阵。
5. Web/BrowserStorage 激活路径**显式返回「未支持/需密钥方案」**，不写 triple、不假加密。

### 1.2 非目标（留后置，不在本片）
- D3a-4 redaction storage primitive、真实擦除/ErasureReceipt/HMAC、归档 DEK 吊销 UI（D3b）。
- 归档密文物理删除（只做在线迁出+加密隔离；物理删除是独立后置步骤）。
- 「迁移恢复导出」UI（仅预留主进程内部只读端口，不接普通导出）。
- triple 之后回退内联的补偿事务实现（本片只**禁止并识别**，不实现回退器）。
- 生产环境正式激活入口 UI（沿用 D2 既有「显式用户确认票据」门；本片主路径在隔离 userData 上由 verify 驱动，见 §11）。

---

## 2. 输入统一：两类 staging 归一为 ActivationPayload

3-4 不感知 A/B 准备过程的差异，只消费一个归一的 **ActivationPayload**（纯函数在 kernel、经 vendor bundle 供 CJS 调用；两个只读输入适配器构造）：

| 字段 | 含义 |
| --- | --- |
| `route` | `'a_first_cutover' \| 'b_shadow_promotion'` |
| `activation_id` | 激活身份（prepared journal 已先持久化，崩溃重跑不变） |
| `source_snapshot` | 按 route 判别的严格联合（见下），恰好六个精确文件键 + `generation` + `next_event_seq` |
| `final_triples` | 激活后唯一权威的 envelopes/links/bodies/stubs |
| `counts` | 三计数 expected/actual/quarantined/blocking（必须已过 materialization gate） |
| `provenance_entries` | 逐事件 `legacy_event_id↔target_event_id/legacy_index/source_checksum`（仅进加密 ProvenanceBody） |
| `identity_mutations` | B 类：被补建 event_id 集合、被原样晋升集合（供「身份零字节改动」对账） |
| `ledger_head` | 冻结点 `{generation:g, next_event_seq:n}`，供双维边界纯函数 |

**source_snapshot 严格联合（v0.2.1 冻结，`.strict()`，两路由文件键集合不同，缺一/多一即拒绝）：**

```
// B 类（运行期 validated shadow 晋升；对齐 offline-shadow-reader 的 SOURCE_FILES）
{ route:'b_shadow_promotion',
  generation, next_event_seq,
  hashes: {
    'event-ledger.json': sha, 'event-envelopes.json': sha, 'event-links.json': sha,
    'event-bodies.json': sha, 'event-alignment-stubs.json': sha, 'storage-meta.json': sha } }

// A 类（D2 首次 cutover；对齐 finalize-cutover 的 SIX_FILES）
{ route:'a_first_cutover',
  generation, next_event_seq,
  hashes: {
    'raw-materials.json': sha, 'event-ledger.json': sha, 'storage-meta.json': sha,
    'event-envelopes.json': sha, 'event-links.json': sha, 'event-bodies.json': sha } }
```

- 两适配器**统一输出 snake_case `next_event_seq`**：3-3B 磁盘计划清单内部用 `nextEventSeq`，在 B 适配器边界显式归一为 `next_event_seq`，禁止把驼峰键透传进 payload；
- `hashes` 用 `hasOnlyKeys` 校验恰好六键；route 与文件键集合不匹配（如 B 缺 stubs、A 带 stubs）一律 fail-closed；
- 激活事务 journal 绑定该 snapshot 的 `digest = sha256(canonical(source_snapshot))`（见 §5.1）。

- **A 类适配器**（`a-payload-from-cutover.cjs`）：读 D2 `finalize-cutover` finalDir 六文件 + StagingStore assembled；`final_triples` 即 3-3A 完整 shadow（无 live shadow 之外的合并）；正文以 archive 为准的结论沿用 3-3A。
- **B 类适配器**（`b-payload-from-shadow.cjs`）：读 live dataDir 已校验影子（envelopes/links/bodies/stubs）**原样作为晋升基底**，再把 3-3B staging 中 disposition=`backfilled` 的三份数据**按 event_id 合并**；`promoted`/`carried_stub` 已在 live 桶，不重复、不重排、不改身份。合并后必须：
  - 无重复 event_id/body_id、无孤儿 link/body、一个 event 至多一个 body；
  - 调用 kernel `assertMaterializationGate(semantics, triples, quarantined)`（3-1 终闸，**含 quarantine**）；
  - 被晋升 triple 与 live 影子逐字节相同（只允许 backfill 新增与 stubs 保留）。
- 两个适配器**只读**；任何 blocking/不闭合直接抛错，不产出 payload。

---

## 3. 激活状态机（persistent activation journal + storage-meta）

沿用 3-0 严格信封：dataDir 根 `activation-journal.json` = `{version:1,data:{phase,activation_id}}`，`parseActivationJournalEvidence` 唯一解析，坏 journal 只读不改不删。**注意它与 FileTransaction 的 `txn/*.journal.json` 是两套东西**：前者是跨重启的激活阶段凭证，后者是单文件事务的临时提交点。

```
inline_with_validated_shadow
   │ ①就绪闸+预检+用户确认票据
   ▼
activating（原子持久化 prepared activation-journal.json，activation_id 此刻冻结；
            全窗口业务写冻结，不排队、提示稍后重试）
   │ ②构造/校验 payload → 密封两份密文 → 激活事务 stage 全部目标 → preCommitGuard 重核当前源
   ├──(prepared 任一步失败/用户放弃)──► abortActivation：删 prepared journal，回 validated_shadow（内联与业务桶从未被改）
   ▼
committed（激活事务单提交点：新三层桶+meta+receipt+两份密文+keys+committed journal 落位，在线 event-ledger.json 同点删除；
           当前会话仍维护态，不开始 triple 业务写）
   │ ③受控重启
   ▼
新会话 activation-bootstrap 三证验证：一致 ──是──► 幂等删除 committed journal → triple_authoritative（删除成功才开放三层原生写；删除失败保持维护态）
                                              └─否──► recovery_required（不猜源、不自动续跑）
```

- `activation_id` 在 **prepared journal 原子落盘时**冻结（先于 payload 构造与任何 stage），崩溃重跑身份不变；激活事务 txid 固定为 `` `activation-${activation_id}` ``；禁止提交瞬间随机生成。
- prepared→committed 之间不允许第二个激活：识别到非本 id 的 prepared/committed journal 一律 `META_JOURNAL_CONFLICT`/拒绝。
- committed 之后 `abortActivation` 必须拒绝（3-2 状态门）；triple 为终态。
- **committed journal 是可选的过渡凭证，验证成功后幂等删除（v0.2.2 冻结，对齐已封板 3-0 解析器）**：`resolveLedgerMode` 把任何 committed activation journal 识别为 `activating/JOURNAL_COMMITTED_PENDING_VERIFY`；只有无 journal 且完整 meta 激活元组 + Receipt + triple header 齐备才进入 `triple_authoritative`。因此三证验证通过后必须先安全、幂等删除 committed journal，删除成功后才构造业务存储；journal 缺失但 meta+Receipt+triple 完整时直接走稳态验证，journal 存在时先比对 activation_id、验证后再删。删除崩溃则下次重验重删，在/不在两种现场都必须收敛到同一稳态。

---

## 4. 首要硬门：提交前重新核对「当前权威源」（用户冻结）

**绝不能只信计划清单里固化的历史快照。** 重核发生在两个时刻，缺一不可：

1. **冻结态预检**：进入维护态、全窗口停写后，对**当前磁盘权威源**重算六源 SHA-256（B：dataDir 的 inline/envelopes/links/bodies/stubs/meta；A：finalDir 六文件），与 payload.`source_snapshot.hashes`（恰好六键）比对。
2. **提交点 guard（§5.3）**：激活事务把**全部**目标 stage、fsync、回读完成、prepared **事务** journal 落盘之后，**committing 翻转之前**，再对当前六源与 staging 期望 hash 重算一次。

任一时刻不符 → `ERR_ACTIVATION_SOURCE_MUTATED`，**零修改**终止（激活事务 abort 清 stage 与事务 journal；persistent prepared journal 停留 activating，走 abort/恢复），不得用清单快照覆盖当前源。

---

## 5. 激活专用事务与单提交点（file/Electron）

### 5.1 不放宽通用事务，另建 ActivationFileTransaction
现有 `FileTransaction`（`packages/kernel/src/storage/transaction.ts`）封闭白名单只收 dataDir 根业务 .json、删除白名单仅 `activation-journal.json`、`BASENAME_RE` 强制 .json 单层——**承载不了** receipt、两份 `.enc`、keys，也不能删 `event-ledger.json`。按裁决**不放宽通用 FileTransaction**（避免任意路径/后缀进入业务事务），而是：

- 新增 **`ActivationFileTransaction`**（kernel TS，与 FileTransaction 同构的 stage→prepared→[guard]→committing→committed→recover 机制），使用**独立目录 `txn-activation/`**（通用 `FileTransaction.recover` 只扫 `txn/`，天然看不到激活事务，不会误判白名单）；
- 它有自己的两套**固定字面量**封闭白名单（无动态文件名、无子目录、无 `..`/绝对路径）：

  | 类别 | 固定根文件（精确字面量） |
  | --- | --- |
  | 可写 | `event-envelopes.json`、`event-links.json`、`event-bodies.json`、`event-alignment-stubs.json`、`storage-meta.json`、`activation-journal.json`、`gp-activation-receipt.json`、`legacy-event-archive.enc`、`migration-provenance.enc`、`archive-keys.json` |
  | 可删 | `event-ledger.json`（仅此一个：在线内联迁出） |

  - `.enc` 仅以上述两个精确文件名合法（专用校验放行这两个字面量，仍禁任意 `.enc`/分隔符/子目录）；
  - 同 FileTransaction：封闭 journal Schema（独立 schema 名）、目标去重、写删交集为空、stage fsync+回读验 hash、跨 journal 同目标异 hash 零修改、坏 journal fail-closed 不删不改、未收敛前禁止新建事务；
- **journal 必须绑定身份与完整目标集（v0.2.1 P0）**：激活事务 journal（`txn-activation/<txid>.journal.json`）在通用字段外**强制携带** `activation_id`、确定性 `txid`（固定为 `` `activation-${activation_id}` ``，崩溃重跑幂等）、`source_snapshot_digest`、完整 `targets`；
- **目标集精确相等（v0.2.1 P0）**：每次激活提交的目标集合必须**恰好 = 上表 10 个写目标 + `event-ledger.json` 唯一删除目标**（A 路由无导入存根时 `event-alignment-stubs.json` 写空包装，仍必须在集）。少写或多写任一目标，在**创建 stage 目录之前**零修改拒绝（白名单只限制「允许哪些」，精确集校验再保证「一个都不能少/多」）；
- **recover 身份交叉核对（v0.2.1 P0）**：`ActivationFileTransaction.recover` 必须核对事务 journal 的 `activation_id` === persistent `activation-journal.json`（存在时）与 storage-meta（存在激活声明时）的 activation_id；预先存在的 `gp-activation-receipt.json`/两份 `.enc`/`archive-keys.json` 若**不属于同一 activation**（缺失、activation_id 不符或内容 hash 不一致），一律 `recovery_required`，**禁止覆盖**；属于同一 activation 的合法恢复现场才允许幂等收敛；
  - `raw-materials.json`、`view-cache.json`、`reminder-state.json`、`proposals.json` 不在激活事务目标集（对象/候选不在本片改动）。
- 激活恢复/收敛由 `ActivationFileTransaction.recover` 在**业务存储构造之前**由激活协调器/bootstrap 调用；正常业务启动路径不扫 `txn-activation/`。

### 5.2 单提交点目标集（全部同一激活事务，要么全成要么全不动）
按固定根文件名提交（activation_id 只进文件内容/AAD，不进文件名）：
1. 最终三层桶 `event-envelopes/links/bodies.json`（B=合并结果，A=完整 shadow）；`event-envelopes.json` **信封层**显式 `ledger_format_version:2`（与 `{version:2,data}` 包装版本同层、相互独立，即 triple_header 副本）；
2. `event-alignment-stubs.json` 原样保留（孤立 stubs 在 payload 构造期已 fail-closed）；
3. `legacy-event-archive.enc`（内联明文密文，§6）；
4. `migration-provenance.enc`（ProvenanceBody 密文，§7.2）；
5. `archive-keys.json`（**同时**含两把独立 DEK 的 wrapped key entry，§6）；
6. `storage-meta.json`（完整激活元组 + `receipt_ref`，§5.4/§7）；
7. `gp-activation-receipt.json`（Receipt 封套，§7）；
8. `activation-journal.json` 翻为 `{phase:'committed',activation_id}`（与 meta 同事务，id 必须严格相等）；
9. 删除清单：`event-ledger.json`（归档落盘与在线移除**同一提交点**，任何时刻二者不得同时作为可读在线事实源）。

### 5.3 preCommitGuard（真正的提交前重核点）
`ActivationFileTransaction.run(targets, txid, { preCommitGuard })` 时序冻结为：
1. 封闭校验（零写前）→ 建 stage；
2. 逐目标写 `<file>.stage`、fsync、回读比对期望 SHA；删除目标登记 sha=null；
3. 写 **prepared 事务 journal** 并 fsync；
4. **调用 `preCommitGuard()`**：
   - **(a) 当前源重核**：重算当前六源 hash === route 对应 source_snapshot、重算 stage 各目标 hash === 期望、确认在线内联仍存在且未被改；
   - **(b) 新产物旧状态检查（v0.2.1 口径）**：`gp-activation-receipt.json`、`legacy-event-archive.enc`、`migration-provenance.enc`、`archive-keys.json` 这四个新产物在正式目录中必须**原本不存在**；若已存在，只允许是「同一 activation_id 且内容 hash 与本次 stage 完全一致」的合法恢复现场（幂等续跑）。存在无归属残留、归属其他 activation、或同名内容不一致 → 零修改拒绝并转 recovery，**禁止覆盖**；
   - guard 抛错 → 等同未到提交点：丢弃 stage、删 prepared 事务 journal，正式目录零修改，persistent prepared activation-journal 保留（activating 可 abort/重试）；
5. guard 通过才允许 journal 翻 **committing** → 逐目标 rename 收敛（sha=null 删内联）→ committed → 清理。
崩溃恢复复用已 stage 字节（含两份密文与 keys），**收敛阶段不重新密封、不重算 DEK/IV**；stage 缺失/损坏且 live 未达标 → fail-closed，不猜。

### 5.4 世代/序号接续（冻结）
冻结点头 `{generation:g, next_event_seq:n}`，由 `buildActivationBoundary` 纯函数得边界 `{generation_exclusive:g+1, event_seq_exclusive:n}`：
- 激活前事件 ⇔ `ledger_seq < n`；激活前提交 ⇔ `generation < g+1`（即 ≤ g）；
- 激活提交后 `storage-meta`：**`generation = g+1`、`nextEventSeq = n`（不变）**、`ledger_format_version=2`、完整激活元组；
- **激活本身不追加任何业务事件/信封**（Receipt、activation journal 是账本外治理/激活凭证，不占 ledger_seq）；
- 首条激活后真实业务事务：乐观锁从 `g+1` 推进到 **`g+2`**，其首条事件 `ledger_seq = n`；
- 整数上限沿用 MAX_SAFE_INTEGER 保护；三后端对该接续语义一致（Web 不可激活，仅文件端生效）。

---

## 6. 两份密文、双 DEK 与密钥登记（固定根文件，同事务）

复用 D2-3 已有 `key-protector.cjs`（随机 DEK + AES-256-GCM，DEK 经 safeStorage 包装）与 `safe-seal.cjs` 范式，**不新造加密算法**；新增薄封装 `legacy-event-archive.cjs`。

- **两把相互独立的随机 DEK**：一把封内联账本（purpose `gp-legacy-inline-archive`），一把封 ProvenanceBody（purpose `gp-migration-provenance`）；GCM 随机 IV 每次密封独立生成，AAD 绑定 `activation_id + purpose`。
- 固定根文件：
  - `legacy-event-archive.enc` = `{alg, key_id, iv, tag, ciphertext}`（无正文明文、文件外部元数据不含可猜测正文指纹）；
  - `migration-provenance.enc` 同构；
  - `archive-keys.json` = `{version:1, entries:[ {key_id, purpose, activation_id, alg:'electron-safeStorage', wrapped_dek, kek_ref, created_at, status:'active'}, ... ]}`，**两条 entry 齐备**（测试用 `createTestKeyProtector`，alg 显式 not-for-production）。
- **同事务**：两份 `.enc` 与 `archive-keys.json` 必须在 §5.2 同一激活事务中与其他目标一起提交；密封在 stage 之前一次性完成，密文/IV/wrapped DEK 作为目标文本进入 stage；崩溃恢复只收敛 stage 既有字节，**不重新生成 DEK/IV**（否则 keys 与密文失配）。
- 隔离与不可读：三个文件不在内核加载白名单；format2 loader 绝不读为运行事件；Kernel/搜索/AI/普通 UI/portable/full_audit 默认不可读；仅主进程内部「迁移恢复导出」端口在额外授权+风险提示下可开（本片只留端口不接 UI）。
- D3b 吊销：把对应 entry 标 `revoked`/移除 wrapped_dek 即密码学不可恢复（接口本片预留，不实现擦除联动）；三份文件登记进全域擦除覆盖矩阵与备份传播。

---

## 7. ActivationReceipt 与 MigrationProvenanceBody（kernel Schema + 落点）

### 7.1 ActivationReceipt（永久最小、治理域、自包含、不可变）
kernel 新增严格 `.strict()` Schema。**Receipt 内只有稳定 `receipt_id`，不含自身 digest、不含 receipt_ref**：
```
ActivationReceipt {
  schema: 'gp-activation-receipt-v1',
  receipt_id,                 // 稳定身份：uuidV5(NAMESPACE, 'activation-receipt:'+activation_id)，崩溃重跑确定
  activation_id, activated_at, transform_version,
  route: 'a_first_cutover'|'b_shadow_promotion',
  ledger_mode_result: 'triple_authoritative',
  boundary: { activation_generation_exclusive, activation_event_seq_exclusive },
  counts: { expected_envelopes, expected_links, expected_content_bodies,
            actual_envelopes, actual_links, actual_content_bodies,
            quarantined, blocking },
  archive: { legacy_inline: {ciphertext_sha256, alg, key_id},
             provenance:    {ciphertext_sha256, alg, key_id} },  // 仅密文级引用，无正文指纹
}
```
- 封套文件 `gp-activation-receipt.json` = `{schema:'gp-activation-receipt-envelope-v1', receipt, digest}`；
  **`digest = sha256(canonicalJson(receipt))`，规范输入不含 digest 字段**（canonical 规则与 cutover-manifest 的 canonicalJson/checksumOf 一致：键排序、UTF-8）；
- **`storage-meta.receipt_ref` 冻结编码**为：`` `gp-activation-receipt.json#sha256=${digest}` ``（固定文件名 + `#sha256=` + 64 位小写 hex），协调器在事务前先算好 receipt/digest，再据此生成 meta 文本，无循环依赖；
- 原子写回读验签（tmp→fsync→回读→rename，复用 cutover-manifest 写法），作为激活事务目标之一提交。
- **禁止**任何逐事件 `legacy_event_id↔target_event_id`、legacy_index、正文 checksum 进入 Receipt。

### 7.2 MigrationProvenanceBody（可擦、仅密文）
```
MigrationProvenanceBody {
  schema: 'gp-migration-provenance-body-v1',
  activation_id, transform_version,
  entries: [{ legacy_event_id, target_event_id, legacy_index, source_checksum }],
  quarantined: [ ... ],
}
```
- 仅以固定根文件 `migration-provenance.enc` 密文存在（§6 第二把 DEK）；
- 进全域擦除覆盖矩阵与备份传播（D3b 执行擦除/吊销）；擦除后 Receipt 聚合计数仍成立但无法重建逐条关系；
- portable/full_audit 不含 ProvenanceBody 与 legacy archive。

### 7.3 Receipt 一次写入、永不改写
- Receipt **没有** pending/verified 状态字段，committed 时即终态；重启验证**不得回写** Receipt（否则 digest 与 meta.receipt_ref 失效）。
- 重启验证结果是**运行时派生状态**（bootstrap 返回值 + 内存），不回改 Receipt/meta。
- 若未来确需持久化验证凭证：另建**独立追加式** `gp-activation-verification.json`（只增不改、自带封套 digest），**本片默认不建**。
- SHA-256 在本片一律称「迁移期完整性检查」，不得写防篡改/真实性证明（HMAC 留 D3b）。

---

## 8. 受控重启与新会话验证器

新增 `activation-bootstrap.cjs`（对标 `post-cutover-bootstrap.cjs`，主进程启动最早期、业务存储构造前运行）。

**启动决策树（v0.2.1 冻结，激活 bootstrap 优先于 D2 bootstrap）**：
1. 先 `ActivationFileTransaction.recover(dataDir)` 收敛 `txn-activation/`，再重读激活证据（persistent `activation-journal.json`、storage-meta 激活元组、`gp-activation-receipt.json`、triple header、两份 `.enc`/keys）；
2. **只要存在任一激活证据，激活 bootstrap 独占处理，D2 bootstrap 不得运行**（否则激活后 event-ledger 已删，D2 可能把它误判为 cutover 损坏）：
   - prepared journal（或 prepared 激活事务）→ 返回 `activation_prepared`，维持维护/冻结态，等待 abort 或显式恢复，不自动续跑；
   - committed journal，或 journal 已不在但 **meta 完整激活元组 + Receipt 齐备** → 进入下列三证验证；
3. **完全不存在任何激活证据**时，才进入 D2 `bootstrapAfterRestart`（两条 bootstrap 互斥、不交叉读取对方结论）。

`verifyAfterRestart({dataDir, safeStorage})` 全过返回 `{status:'triple_session'}`，否则 `{status:'recovery', mismatches}`：
1. committed `activation-journal.json` 为**可选证据**：存在时必须严格信封合法、`phase=committed`、activation_id 非空且与 meta/Receipt 一致；不存在时不判失败，改凭完整 meta 激活元组 + Receipt + triple header 验证；prepared（非 committed）一律回到维护态，不进三证稳态；
2. `gp-activation-receipt.json` 存在且封套 digest 验签；`meta.activation_id === receipt.activation_id`；committed journal 若存在，其 activation_id 也必须相等（不存在则跳过该比对）；`meta.receipt_ref` 解出的 digest 与实测一致（**Receipt 字节不变**）；
3. meta 为**完整**激活元组（全有或全无，3-0 规则），`ledger_mode=triple_authoritative`、`ledger_format_version=2`；
4. triple_header：`event-envelopes.json` 信封层 `ledger_format_version===2`（`{version:2}` 包装版本不得冒充）；
5. 三层闭合：envelope/link/body 计数与 Receipt.counts 一致、无孤儿/重复、seq 连续、`getLedgerHead()` 与边界接续（下一 seq=n、generation 从 g+1 起）；
6. 在线 `event-ledger.json` **不存在**；两份 `.enc` 与 `archive-keys.json` 存在且**不被**加载为运行事件；
7. 双维边界与实际 max(seq)/generation 相符。

结果处置：
- 全过：**先安全、幂等删除 committed `activation-journal.json`（删除前再确认其 activation_id 与 meta/Receipt 一致），删除成功后才构造业务存储、开放三层原生业务写**；删除失败（EPERM/EBUSY/IO 等）保持维护态、不开放业务写，下次启动重验重删；journal 已不在则直接进入稳态；
- committed 但缺件（崩溃在事务后/重启前）：仅当 `txn-activation/` 存在属于同一 activation_id 的有效 stage 时由 `ActivationFileTransaction.recover` 续成同一事务（复用 stage 密文），否则 `recovery_required`；
- 任一不一致：`recovery_required`，拒绝业务读写，不猜源、不自动续跑；重新激活必须再走用户确认。

主进程接线（`main.cjs`，仅 file-writable 会话）：
- 启动最早期、构造业务 `JsonFileStorage` 前调用 `ActivationFileTransaction.recover` + `verifyAfterRestart`（与 D2 bootstrap 同位）；
- 提交成功后用 Electron `app.relaunch()` + `app.exit(0)` 受控重启（主进程激活流程内部触发，不暴露给 renderer）；
- **不新增 preload/IPC 写通道**；激活入口复用 D2 迁移确认门（主进程串行队列 + 显式用户确认票据）。

---

## 9. 崩溃恢复矩阵与 abort/回滚语义

| 崩溃点 | 重启/恢复所见 | 处置 |
| --- | --- | --- |
| prepared journal 写之前 | 无激活凭证 | 等于未开始，留 validated_shadow |
| prepared 已写、payload/密封/ stage 期 | persistent journal=prepared；激活事务未到 committing | 协调器 abort（先清 txn-activation stage/事务 journal，确认后再删 persistent journal），回 validated_shadow；正式桶零修改；不自动续跑 |
| §5.3 guard 发现源变化 | 同上 | SOURCE_MUTATED，abort 回 validated_shadow |
| stage 完成、committing 翻转前被杀 | txn-activation 留 prepared 事务 journal + 完整 stage（含密文） | recover 判定未到提交点：丢弃 stage/事务 journal；**复用同一 prepared 激活可重跑（重新密封）**，或 abort；在线内联从未被改 |
| committing/committed、rename 中途 | txn-activation committed/committing，部分正式文件已切换 | recover 按期望 SHA **复用 stage（含同一 DEK/IV 密文）**续成；缺有效 stage → recovery_required，不回退半态 |
| 重启验证任一不一致 | committed 但三证不符 | recovery_required，等恢复协调器；不猜源 |
| 三证通过、删除 committed journal 时崩溃 | meta+Receipt+triple 已完整，journal 可能在/不在 | 下次启动：journal 在→比对 ID 后重验再幂等删；journal 不在→直接稳态验证；两种现场都收敛到同一 triple 稳态，不重复激活 |
| journal 已删除之后 | triple_authoritative 稳态（无 activation journal） | 终态；二次重启无 journal 仍稳定 triple；回内联=新补偿事务，本片不提供 |

- **abort 由激活协调器原子执行，不直接复用 3-2 的 `abortActivation`（v0.2.1 P0）**：3-2 的存储端 `abortActivation` 只删 persistent journal、不了解 `txn-activation/`。协调器 `abortActivation(activation_id)` 冻结顺序为：
  1. 状态门：仅当激活事务**不存在**或仍处于 **prepared**（未翻 committing）才允许 abort；事务已 committing/committed 一律**拒绝**，只能走收敛或 recovery_required；
  2. 先验证 activation_id 与 persistent prepared journal、激活事务 journal 三者一致（不匹配拒绝，防中止另一次激活）；
  3. **先**清理 prepared stage 与 `txn-activation/` 事务 journal（确认完成），**最后**才删除 persistent `activation-journal.json`；
  4. 全程业务桶与在线内联零修改，完成后回 `inline_with_validated_shadow`；任一步清理失败不得假装已 abort，保留现场转 recovery。
- 收敛/回滚**不自动续跑**：重新激活必须再走用户确认。
- 硬验收：每个点「杀进程/故障注入 + 销毁适配器 + 重建 + 重载」，断言无半激活、无两事实源、无自动续跑、身份重跑不变、**密文恢复后字节与首次 stage 相同**、**先删 persistent journal 留下无归属 txn 的顺序被测试证伪**。

---

## 10. Web/BrowserStorage：显式不支持激活

- BrowserStorage/MemoryStorage 激活协调入口一律返回稳定错误 `ERR_ACTIVATION_UNSUPPORTED_PLATFORM`（「纯 Web 需先单独立法密钥方案」），不写 prepared journal、不写 triple meta、不密封归档；
- Web 继续停在 `inline_with_validated_shadow`，三层读写与 WAL 维持 3-2 现状；
- 验收矩阵不要求 Web 完成 safeStorage 等价加密；新增负向测试断言 Web 调激活即拒、localStorage 零激活字段。

---

## 11. 主进程接线与 IPC/UI 边界

- 本片**不新增 renderer/preload/IPC 写通道**，不新增公共 API；故障注入钩子仅在本地 verify/模块 opts，不进 preload/IPC；
- 激活协调器是**主进程内部模块**，挂在 D2 既有迁移/维护串行队列与「显式用户确认票据」之后；
- 当前生产自用数据仍在 legacy（`MIGRATION_COMPLETE=false`，file 会话仅测试构建+隔离 userData），故本片端到端激活与崩溃矩阵在**隔离 userData** 上由 `verify-m3-d3a-3-4.cjs` 驱动；`main.cjs` 仅落「启动恢复/验证钩子 + 受控重启 + 平台门」最小接线，不提前开放生产激活按钮；
- 只读状态查询（当前 ledger_mode）沿用既有 StorageSession 只读投影，不新开通道。

---

## 12. 新增/改动文件清单（预期）

**kernel（TS，改后重建 bundle 并连 manifest 双跑）**
- 新增 `storage/activation-transaction.ts`：`ActivationFileTransaction`（独立 `txn-activation/`、§5.1 固定白名单 + 精确目标集 + journal 绑定 activation_id/确定性 txid/snapshot digest、`preCommitGuard`、recover 身份交叉核对）；**不改 `transaction.ts` 通用白名单**；
- 新增 `schema/activation-commit.ts`：`ActivationReceiptSchema`/封套 digest、`MigrationProvenanceBodySchema`、`receipt_id` 派生、`buildActivationPayload`（B 合并+gate+身份零改动对账）、`verifyActivationTriple` 纯三证校验、世代接续纯函数；
- `kernel-main-entry.ts` 显式导出；单测 `__tests__/activation-commit.test.ts`、`activation-transaction.test.ts`。

**Electron 主进程（CJS，纯 LF）**
- 新增 `lib/migration/legacy-event-archive.cjs`：双 DEK 密封两份固定根密文 + `archive-keys.json`（复用 key-protector/safe-seal，测试保护器）；
- 新增 `lib/migration/activation-receipt.cjs`：Receipt/封套规范 digest 与原子写（不含自引用）；
- 新增 `lib/migration/a-payload-from-cutover.cjs`、`lib/migration/b-payload-from-shadow.cjs`（只读输入适配器）；
- 新增 `lib/migration/activation-coordinator.cjs`：prepared 持久化→冻结→payload→密封→激活事务 stage→**preCommitGuard 重核当前源与新产物归属**→单提交点→重启回执；**协调器自带原子 abort（先清 txn-activation 再删 persistent journal），不直接复用存储端 abortActivation**；
- 新增 `lib/migration/activation-bootstrap.cjs`：recover + 启动决策树（激活证据优先于 D2）+ 重启三证验证 + 通过后幂等删除 committed journal；
- 改 `main.cjs`：启动早期恢复/验证钩子 + 受控重启 + Web/file 平台门（最小接线，无新 IPC 写通道）。

**验证/文档**
- 新增 `scripts/verify-m3-d3a-3-4.cjs`（A/B 端到端、guard 改源、崩溃矩阵含 stage 后杀进程、密文恢复字节一致、销毁重建、归档不可读、Web 拒、世代 g+1/seq n 接续、身份零改动、Receipt 重启后字节不变）；
- 必要时扩 `scripts/verify-m3-d2-6-full-matrix.cjs`；更新 `docs/HANDOVER.md`（CRLF 追加）；本文档。

---

## 13. 片内实施顺序（内部步骤，不单独验收，整片一次封板）

1. **3-4-0（kernel 纯函数）**：Receipt/封套（无自引用 digest）/Provenance Schema + receipt_id 派生 + payload 归一/合并 + 三证校验 + 世代接续纯函数 + 单测；不落盘。
2. **3-4-1（激活事务 + 密封）**：`ActivationFileTransaction`（固定白名单、独立 txn 目录、preCommitGuard、recover）；双 DEK 密封固定根密文 + keys 同批；stage 崩溃复用密文测试。
3. **3-4-2（协调器）**：prepared 持久化→冻结→payload→密封→stage→guard 重核当前源与新产物归属→单提交点（精确 10 写+1 删，含删内联/committed journal/meta/receipt）；协调器原子 abort；故障注入矩阵。
4. **3-4-3（重启验证+接线+收尾）**：activation-bootstrap 三证验证（Receipt 不改写；通过后幂等删除 committed journal，删除成功才开放业务写）、受控重启接线、A/B 全通过、Web 显式拒、激活后首条业务事务 generation=g+2/seq=n；重建 bundle、全量回归。

每步内部自检，**整片完成后停一次等封板验收**，不自动进 D3a-4。

---

## 14. 验收矩阵（封板硬门，对齐 v0.2.1 §11 + 本片新增）

**A. 功能与权威切换（file）**
1. B 类 validated_shadow 库（含缺失尾）激活后 = triple_authoritative；被晋升 triple 与激活前影子**逐字节相同**，仅 backfill 新增；
2. A 类 D2 cutover finalDir 经同一协调器激活，结果与 B 同构（语义同源、身份随 IdentityContext）；
3. 激活后在线无 `event-ledger.json`；两份 `.enc` + `archive-keys.json` 存在，内核/搜索/AI/普通 UI/portable/full_audit 均读不到；format2 loader 不加载；
4. 激活后首条真实领域事务：只进三层，`generation=g+2`、首事件 `ledger_seq=n`，不重建内联桶；激活自身**零新增事件/信封**；
5. 物理序保留（legacy_index 一致，时间戳乱序不重排）。

**B. 提交点与凭证**
6. **preCommitGuard**：在 stage 全部 fsync/回读后、committing 翻转前改任一六源（逐文件注入）→ 零修改拒绝；正式目录、stage 前后快照证明 guard 是真实提交前重核点；
7. 两份密文各独立 DEK，`archive-keys.json` 两条 entry 齐备，且与密文/Receipt/meta/committed journal/删内联在**同一事务**；在 committing 后杀进程，恢复后密文字节与首次 stage **逐字节相同**（DEK/IV 未重算）；
8. 激活事务固定白名单与**精确目标集**：动态文件名/子目录/`../`/额外 `.enc`/非白名单删除全部拒绝；**少提交或多提交任一目标（10 写 + 1 删）在零写前拒绝**；journal 必带 activation_id/确定性 txid/source_snapshot_digest；通用 `FileTransaction` 白名单与 `txn/` 行为**零改动**（通用事务写 receipt/.enc/删 event-ledger 仍被拒）；
9. Receipt 无自引用：digest 只依赖不含 digest 的 receipt；`meta.receipt_ref` 编码符合冻结格式；重启验证后 Receipt 文件**字节不变**；Receipt 无逐事件映射/legacy_index/正文 checksum；ProvenanceBody 仅密文且在擦除矩阵/备份传播登记；portable/full_audit 不含归档/Provenance；
10. **新产物归属（v0.2.1）**：Receipt/两份密文/keys 预先存在但归属其他 activation 或内容不一致 → recovery 且不被覆盖；同 activation 同 hash 的合法恢复现场允许幂等续跑；guard 在 stage 后、committing 前注入无归属残留 → 零修改拒绝。

**C. 启动优先级、崩溃/恢复/平台**
11. **启动决策树（v0.2.1）**：存在任一激活证据时激活 bootstrap 独占，D2 bootstrap 不运行（构造「event-ledger 已删 + 激活证据齐备」现场，D2 不得误判 cutover 损坏）；完全无激活证据才进 D2；prepared 证据返回 activation_prepared 维护态；committed（或 journal 不在但 meta+Receipt 完整）走三证验证；
12. §9 每个崩溃点：杀进程 + 销毁适配器 + 重建 + 重载，无半激活、无两事实源、不自动续跑；**abort 顺序**：prepared stage/txn journal 未清前 persistent journal 仍在；committing/committed 调 abort 被拒；
13. committed journal / meta / receipt 三证 activation_id 严格一致；完整激活元组全有或全无；triple_header=2 且不被文件包装版本冒充；**真实 `resolveLedgerMode` 断言：删除 committed journal 前为 `activating`（JOURNAL_COMMITTED_PENDING_VERIFY），幂等删除后为 `triple_authoritative`；二次重启无 journal 仍稳定 triple**；删除 journal 失败时不开放业务写；
14. Web/Memory 调激活返回 ERR_ACTIVATION_UNSUPPORTED_PLATFORM，无任何激活字段落 localStorage；
15. 六类 blocking 无一可用户放行；坏 journal/坏 receipt/坏激活事务 journal/缺件/计数不符/source_snapshot 键集合与 route 不符全部 recovery 或零修改拒绝。

**D. 回归与纪律**
16. 双 tsc=0；全量 vitest（kernel + web）绿；全部 `verify-m3-*.cjs`（含 D2、3-0…3-3B、真 Electron 导出链）FAIL_COUNT=0；
17. bundle 双跑 SHA 一致 + verify-kernel-main；新增 CJS `node --check`、纯 LF、`git diff --check` 干净；
18. preload/IPC 无新写通道；hardDelete 仍 BLOCKED；不碰 master。

---

## 15. 风险与对策

| 风险 | 等级 | 对策 |
| --- | --- | --- |
| 信清单历史快照、源已变仍激活 | 高 | 冻结预检 + §5.3 committing 前 preCommitGuard 双重当前源重核，不符零修改 |
| 白名单只限制可写项、提交子集或覆盖无归属残留 | 高 | journal 绑定身份/snapshot digest，目标集精确 10+1，guard 核新产物旧状态，非本 activation 残留一律 recovery |
| 激活证据与 D2 bootstrap 抢跑、误判 cutover 损坏 | 高 | 启动决策树冻结：有任一激活证据激活 bootstrap 独占，全无才进 D2；journal 为可选证据 |
| committed journal 永久残留致写入门永远判 activating | 高 | 三证通过后幂等删除 journal 才开放业务写；删除失败保持维护态；在/不在均可重验，3-0 解析语义不改 |
| abort 先删 persistent journal 留下无归属 txn | 高 | 协调器原子 abort：先清 txn-activation 再删 persistent journal；committing/committed 拒绝 abort |
| 为激活把通用事务放宽成任意路径 | 高 | 独立 ActivationFileTransaction + 固定字面量白名单 + 独立 txn 目录，通用事务零改动 |
| 切权威与迁内联拆两步留下两事实源 | 高 | 同一激活事务（写入+删除清单），归档落盘即删在线 |
| 崩溃后重算 DEK/IV 致 keys 与密文失配 | 高 | 密封先于 stage，恢复只收敛 stage 字节，不重新密封；密文逐字节回归测试 |
| 归档明文/DEK 与密文同放 | 高 | 双 DEK + safeStorage 包装、独立 keys 登记；Web 直接不激活 |
| 合并 B staging 改写既有身份/重排 | 高 | 晋升项逐字节对账、只允许 backfill 新增、gate 终闸 |
| committed 后崩溃进半态 | 高 | 重启三证验证 + 只收敛/回滚不自动续跑 |
| Receipt 自引用 digest / 验证后改写 | 高 | receipt_id 与封套 digest 分离、receipt_ref 冻结编码、Receipt 终态不可变 |
| 旧归档绕过 redaction 复活正文 | 中高 | 不进普通导出/加载器，独立恢复导出，D3b 吊销 DEK |
| 溯源逐事件映射永久泄露关系 | 中高 | Receipt/Provenance 拆分，映射加密可擦 |
| 出现第二套激活器（D2 直切） | 中高 | 唯一协调器，A 适配器只产 payload，finalize 不复制激活逻辑 |
| 当前会话误开始 triple 业务写 | 中 | committed 后维持维护态仅重启；新会话验证通过才开放 |

---

## 16. 拍板记录（v0.2 已固化）

1. **文件命名（裁决①）**：全部固定根文件名——`legacy-event-archive.enc`、`migration-provenance.enc`、`archive-keys.json`、`gp-activation-receipt.json`、`activation-journal.json`；activation_id 只进内容/AAD；动态路径不得进入任何事务。
2. **Receipt 不写业务治理对象（裁决②，通过）**：仅主进程独占的早期可读凭证文件（对标 CutoverManifest）。
3. **本片不开放生产按钮（裁决③，通过）**：主进程内部门 + 隔离 userData verify；生产入口随 D2 cutover 正式启用。
4. **独立密钥登记（裁决④，通过并加强）**：`archive-keys.json` 独立于 D2 备份密钥库，但**必须同时含 archive/provenance 两条 wrapped DEK entry，并与两份密文一起纳入同一激活事务**。

---

**v0.2.2 完。复签通过后按 §13 顺序编码，整片一次封板；复签前不创建任何 D3a-3-4 运行时代码、不写激活 journal/meta、不迁出内联桶，hardDelete 继续 BLOCKED。**
