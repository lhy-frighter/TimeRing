# 第一轮体验收口设计（正式档案 / 统一导入 / 全局搜索 / 对话附件 / 确认中心）

> 基线：分支 `codex/ui-v8-electron`，HEAD `277d0b4`，工作区 102 条未提交 UI 改动。
> 本文件是设计与实施口径，不是验收记录。实施完成后由用户签认再回填 `docs/PHASE-2-PRODUCT-PLAN.md`。

## 0. 约束（不可回退）

1. 现有 102 条未提交改动一律保留，不回滚、不 stash、不重置。
2. 不新建第二套来源账本、不新建平行 schema 类型来绕过既有治理记录。
3. 主进程侧一切业务写仍先过 `requireFileWritable()` → `assertErasureIdleForBusiness()` → `checkScopePermission()` 三段冻结顺序，新通道不得插队。
4. renderer 不接触文件路径、不接触明文密钥；文件内容只在 renderer 内存中经解析库转成文本。
5. 迁移维护态（`maintenance_entered` … `restart_required`）期间业务写一律拒绝，UI 必须显式告知而不是静默失败。

---

## 1. P0-1 正式个人档案（D2 cutover 接线）

### 1.1 根结

| 位置 | 现状 |
|---|---|
| `electron/main.cjs:736` | `const MIGRATION_COMPLETE = false;` 硬编码，注释写着「D2 迁移状态机落地后由 MigrationLedger.cutover_state 驱动」 |
| `electron/lib/storage-session.cjs:32-34` | `migrationComplete` 为真时直接返回 `{mode:'file', fileWritable:true, reason:'cutover-complete'}` —— 唯一开关点 |
| `electron/preload.cjs` | 无任何 migration 通道 |
| `electron/main.cjs` IPC 清单 | 40 个 `gp:data:*` / `gp:drafts:*` / `gp:conversation:*`，**没有一个驱动 D2** |
| `electron/lib/migration/` | 25 个模块全部实现完毕（audit / ledger / staging / backup / admission / manifest / commit / finalize / bootstrap / rollback / gc） |

即：迁移机器造好了，没有方向盘和仪表盘。

### 1.2 分三刀落

**M0 只读投影（零风险，先做）**

- 新增 `electron/lib/migration/migration-controller.cjs`，只实现 `readMigrationState({dataDir, legacyInventory})`：
  - 读 `growth-data/` 是否已有 `raw-materials.json`（决定 final 是否为空）
  - 读 `gp-cutover-manifest.json`（`cutover-manifest.cjs:readCutoverManifest`）
  - 读 `migration_ledger` 对象（从权威存储 `getDataStorage().getAllObjects()` 过滤 `type==='migration_ledger'`）
  - 跑 `legacy-audit.cjs:inventoryLegacy` 得到 legacy 清单（renderer 侧 localStorage 由 renderer 传 keys/items 摘要进来，主进程只算不计值）
  - 输出 `{ stage, cutover_state, can_migrate, blockers[], legacy:{presentCount,totalBytes,unknownKeys,plaintextSecrets:{found,count}}, final:{empty,objectCount,eventCount} }`
- 新增 IPC `gp:migration:state`（只读，不 require 文件可写门）。
- `gp:data:session` 返回值追加 `migration` 字段（同一次调用内读，避免 UI 二次往返）。
- `StorageBadge` 扩展：模式之外显示「档案状态：正式 / 未迁移 / 迁移中 / 需恢复」，hover 显示数据目录。

**M1 迁移执行（维护态）**

- IPC 族 `gp:migration:*`：
  - `preview` → 两次盘点第一次（`preflight_preview`），返回分级准入 `gradeMigrationReadiness` 结果 + 用户可读的阻断项（blocking / user-accepted / non-blocking 三级）
  - `accept` → `applyUserAcceptance`，记录用户对 user-accepted 项的确认
  - `begin` → 进入 `maintenance_entered`，同时创建 `migration-session`（10 分钟 TTL），返回 `{token, expires_at}`；**此调用成功后所有业务写开始被 `assertBusinessWriteAllowed` 拒绝**
  - `stage` → 分块接收 renderer 上传的 legacy 快照 `{token, key, chunk_index, chunk_total, items[], checksum}`，落 `staging-store`
  - `backup` → `encrypted-backup.createBackup`（AEAD + DEK safeStorage 包裹），返回 `{backup_ref, verified}`
  - `verify` → `prepareVerification`（要求 `grade==='ready'` + `backup.verified` + 计数一致）
  - `commit` → `commitCutover` → `cutover_manifest_committed` → `restart_required`，返回 `{restart_required:true}`
  - `abort` → `revokeSession` + 回滚到 `previewed`（仅 `source_frozen` 之前可用）
- UI：`ProfilePage` 新增「档案位置」区块，四态视图（未迁移 / 预览中 / 迁移中 / 需重启），迁移中全屏遮罩显示进度与「不要关闭应用」提示。
- 重启后 `bootstrapAfterRestart` 在 `main.cjs` 启动序列里跑一次，`file_session` 才把 `MIGRATION_COMPLETE` 置真 —— **`MIGRATION_COMPLETE` 从常量改为启动时求值的一次性快照**。

**M2 回滚与恢复（P0 之外，排第三轮）**

- `rollback-retention` / `rollback_required` 的 UI 出口与「导出后再补偿」路径。
- 本轮只做「检测到 `rollback_required` 时显示只读原因 + 提供导出入口」，不做自动补偿。

### 1.3 验收口径（M0/M1）

- 全新空档案：`gp:migration:state` 返回 `stage:'not_started'`、`final.empty:true`、`can_migrate:true`。
- 已有 legacy 数据：返回 legacy 计数与明文密钥扫描结果（只给位置与长度类别，不给值）。
- 迁移中断（kill 进程）后重启：`bootstrapAfterRestart` 返回 `recovery` 或续跑，UI 显示「需恢复」而非静默 legacy。
- 迁移完成后重启：`session.mode==='file'`、`reason==='cutover-complete'`。

---

## 2. P0-2 统一文档导入

### 2.1 现状裂缝

| 入口 | 支持格式 | 解析在哪 |
|---|---|---|
| 知识页「导入资料」`DocumentImport.tsx` | docx/pdf/xlsx/xls/md/txt/html/rtf/csv/tsv/log/json | renderer：`apps/web/src/services/document-parse.ts`（mammoth / pdfjs-dist / xlsx） |
| 侧栏「课程大纲」`SyllabusCandidates.tsx` | **仅 md/markdown/txt/text** | 主进程：`main.cjs:1546 readSyllabusSourceFile`（`TextDecoder('utf-8',{fatal:true})`） |

即：用户拿到一份 `.docx` 课表，走资料导入能解析，走大纲入口直接被 `filters` 挡掉。

### 2.2 方案：一个解析器，两个出口

- 新建 `apps/web/src/lib/document-intake.ts`：把 `DocumentImport.tsx` 里的「选文件 → `preParseFileCheck` → `extractFileText` → `postParseCheck`」抽成纯函数 `intakeFile(file): Promise<{ok,text,format,fileName,bytes,note?}>`，两处复用。
- 主进程新增 `gp:data:syllabus-preview-from-text`：
  - 入参 `{fileName, format, text}`，**不传路径**
  - 主进程校验：`text.length ≤ IMPORT_MAX_BYTES`、非空、`format` 在白名单、`fileName` 只做展示（`basename` 净化）
  - 复用既有 `projectSyllabusCandidates` 提取逻辑与 `SYLLABUS_MESSAGES` 文案
  - 返回与现有 `syllabus-preview` 同构的 `previewId / sourceDigest / candidates[]`
  - `syllabus-persist` / `syllabus-candidates` / `syllabus-confirm` 三条通道**完全复用**，不新增
- `SyllabusCandidates.tsx` 的选文件改为：优先走 renderer 解析（覆盖全格式）；解析失败时回退主进程直读（覆盖超大纯文本）。两条路给同一份 `previewId`。
- `DocumentImport.tsx` 增加第三个 tab「提取行动安排」：解析完不直接 `importDocument`，而是把 `{fileName,format,text}` 交给 syllabus 通道，成功后打开 `SyllabusCandidates` 面板。

### 2.3 边界

- 主进程不引入 `mammoth` / `pdfjs-dist` / `xlsx` —— 打包体积与攻击面都不值得。
- renderer 传文本时长度上限与 `IMPORT_MAX_BYTES` 一致；超限给「文件过大，请拆分后重试」。
- 解析出的 `decode_note`（编码回退说明）原样透传到候选理由里，不隐藏降级。

---

## 3. P0-3 全局搜索

### 3.1 现状

`KnowledgeWorkbench.tsx:540-579` 的搜索框只搜**来源资料的标题与文件名**，不搜正文，不跨对象类型。kernel 无任何全文检索 API（`queryContext` / `queryWorkspace` / `queryGovernance` 都是 `ObjectQuery` 过滤，不是检索）。

### 3.2 方案：renderer 内存倒排索引（不落盘、不新建 schema）

- 新建 `apps/web/src/lib/global-search.ts`：
  - `buildIndex(kernel): SearchDoc[]` —— 取 `queryWorkspace()` + `queryContext()` + `queryGovernance()` + `listDocuments()`，把每个对象压成 `{id, type, title, body, tags, updated_at, route}`。
  - 分词：中文按 **字 bigram**（避免依赖分词库），英文/数字按 `[a-z0-9_]+` 词；标题权重 3、标签权重 2、正文权重 1。
  - `search(index, query, opts)` 返回按分数排序的分组结果，每组最多 5 条 + 总数。
  - 索引在 `useMemo` 里随 `version` 重建（kernel `version` 已经是现成的失效信号）。
- 新建 `apps/web/src/components/GlobalSearch.tsx`：
  - `Ctrl/Cmd + K` 唤起，`Esc` 关闭；顶部输入，下面按类型分组（知识 / 行动 / 承诺 / 对话 / 资料 / 治理）
  - 键盘上下选择 + Enter 跳转；跳转目标由 `route` 决定（`knowledge` / `now` / `chat` / `scenes` / `profile`）
  - 空态文案「没有找到「X」。换个词，或者去对话里问它。」
- `KnowledgeWorkbench` 现有搜索框**保留**（它是「资料库内过滤」，语义不同），但在其空态里加一句「想搜全部内容？按 Ctrl+K」。
- `Sidebar` 顶部加搜索入口按钮（图标 + 快捷键提示），`App.tsx` 挂 `GlobalSearch`。

### 3.3 边界

- 索引纯内存，页面刷新即重建；不做持久化缓存（避免第二份真相）。
- 不索引 `erasure_request` / `migration_ledger` 正文（治理记录不进搜索）。
- 敏感字段（`deepseekApiKey` 等）永不出现在 `body` 里 —— 它们本来也不在对象中，但 `buildIndex` 仍显式跳过 `domain === 'device'` 的对象。

---

## 4. P0-4 对话附件

### 4.1 现状

`ChatPanel.tsx`（1643 行）**没有任何附件/拖拽文件入口**。用户想把一份文档丢进对话，只能先去知识页导入，再从资料库引用。

### 4.2 方案：附件走既有 document 链路，不改 kernel turn 协议

- `ChatPanel` 输入区加「＋」按钮 + 整个输入区支持拖拽。
- 选文件 → `intakeFile(file)` → 若 `modelLevel > Level0 && text.length > 50`：
  1. `kernel.importDocument({title: fileName, content: text, original_format, file_size, metadata:{filename, imported_at, imported_via:'chat_attachment'}})` 得到 `docId`
  2. 生成一条 `context_input`（`scope: global_workspace`, `origin: user_statement`），正文为**文件名 + 前 200 字摘要**，`source_document_id` 指向 docId
  3. 把该 `context_input` 的 id 推入 `chatEntryCarry`，与既有「问题枝条带证据」完全同一条路
- 输入框上方显示附件胶囊：文件名 + 字数 + 「移除」。发送后胶囊清空。
- **不改** `gp:conversation:run-turn` 的协议 —— 附件在进入 turn 前已经变成 `context_input`，主进程照常处理。

### 4.3 边界

- 附件必落 document 对象（可回溯、可擦除、可进资料库），不做「临时上下文」这种第二形态。
- 单次最多 5 个附件，单文件 `IMPORT_MAX_BYTES`。
- 解析失败给行内错误（`DocumentParseError.kind` 映射成中文），不阻塞继续输入。

---

## 5. P0-5 确认中心

### 5.1 现状：八处各自为政

| 位置 | 确认语义 |
|---|---|
| `ConfirmationGate.tsx:ConfirmationBar` | 底部药丸，只显示**第一条**待确认提案 |
| `NowPage.tsx:1282-1385` | 「待确认候选」组，全选 + `GatePanel` |
| `ChatPanel.tsx` | 对话内提案确认 |
| `OpportunityCandidatePanel.tsx` | 机会候选 |
| `WorkspacePage.tsx` / `GrowthPage.tsx` | 工作台/成长内联确认 |
| `ScenarioWorkbench.tsx` | 场景动作草稿确认（`ConfirmSceneActionDraft`） |
| `KnowledgeWorkbench.tsx` | 知识单元 `ConfirmKnowledgeUnit` / `RejectKnowledgeUnit` |
| `SyllabusCandidates.tsx` | 课程大纲候选 `syllabusConfirm` |

用户要「一次看完所有等我点头的事」，现在必须走五个页面。

### 5.2 方案：只读聚合页 + 复用既有决策组件

- 新增 `PageKey = 'confirmations'`，`Sidebar` 在「知识」下方加「待确认」入口，带数量徽标。
- 新建 `apps/web/src/pages/ConfirmationCenterPage.tsx`：
  - 数据源全部**只读**：
    - `kernel.getPendingProposals()` + `kernel.getDueDeferredProposals()`
    - `gpData.syllabusCandidates()`（未确认项）
    - `kernel.queryWorkspace({type:'knowledge_unit', status:'proposed'})`
    - 场景动作草稿：`gpData.sceneStatus` 返回的 pending draft（只读投影）
  - 每条卡片显示：类型、来源（AI 提案 / 系统生成 / 文件提取）、一句理由、置信度文字、时间
  - 点击任一条 → 打开对应既有决策面板（`GatePanel` / 知识确认 / 大纲确认），**不新建决策通道**
  - 支持「按来源筛选」「按类型筛选」「只看高影响」
- `ConfirmationBar` 药丸保留，但「看看」改为跳转确认中心（而不是就地弹第一条）。

### 5.3 边界

- 确认中心**不产生新的持久化状态**，它是读模型。
- 「暂缓」语义原样透传（暂缓中的不出现，绝不催促）。
- 高影响项拒绝必须填理由 —— 沿用 `validateGateDecision`。

---

## 6. 实施顺序与交付切片

| 切片 | 内容 | 主进程改动 | 风险 |
|---|---|---|---|
| **S1** | 全局搜索（`global-search.ts` + `GlobalSearch.tsx` + 快捷键 + 侧栏入口） | 无 | 低 |
| **S2** | 确认中心（`ConfirmationCenterPage.tsx` + 路由 + 徽标） | 无 | 低 |
| **S3** | 统一文档导入（`document-intake.ts` + `syllabus-preview-from-text` + 两处接入） | 1 条 IPC + preload | 中 |
| **S4** | 对话附件（`ChatPanel` 附件区 + document/context_input 落库） | 无 | 中 |
| **S5** | 档案 M0 只读投影（`migration-controller.cjs` 的 read 部分 + `gp:migration:state` + `StorageBadge`/`ProfilePage`） | 1 条 IPC + session 字段 | 中 |
| **S6** | 档案 M1 迁移执行（`gp:migration:*` 全族 + 维护态 UI + 启动 bootstrap 接线） | 8 条 IPC + 启动序列 | 高 |

S1–S4 是纯体验补口，S5 是仪表盘，S6 才是真正打开正式档案的闸门。S6 单独一轮交付并需要真实自用验收。

---

## 7. 与既有契约的关系

- 不修改 `docs/M3-D2-MIGRATION-DESIGN.md` 的任何阶段定义与不变量；`gp:migration:*` 只是把已有模块接上方向盘。
- 不修改 `docs/WORKBENCH-SESSION-CONTRACT.md`。
- `docs/PHASE-2-PRODUCT-PLAN.md` 在第一轮签认后追加一段「体验收口」记录，不改既有 P1–P13 条目。
- 新增文件全部落在 `apps/web/src/` 与 `electron/lib/migration/`，不改 `packages/kernel/src` 的 schema（搜索索引是 renderer 纯函数）。
