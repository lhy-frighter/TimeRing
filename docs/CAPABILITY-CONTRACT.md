# 能力契约（Capability Contract）

> 状态（0016 签认后分层）：**接入纪律为正式 v1.0**——"没有 Manifest 的能力场景层不得调用、没有 ReferenceCard 的项目不得产出 Manifest、最小权限、输出默认候选、单一事实源、可卸载擦除、fail-closed"已冻结；**下列具体字段/枚举/状态机保持候选 v0.1**，M4E 静态原型 + OpenMAIC/WorldMonitor 两个真实 PoC、两类项目复用同一契约并至少修订一次后才升 v1.0（0016 §3.3）。
> 2026-09-06。定义外部能力进入产品必须填写的两类记录：ProjectReferenceCard（项目事实）与 CapabilityManifest（能力登记）。配套 EXTERNAL-PROJECT-ASSIMILATION-SPEC.md。
> **三平面定位（0016-A）**：Capability 不默认等于 Agent。确定性能力直连受控 Tool/Connector；Agentic 能力才经 AgentRuntime（可选执行适配器，非 Kernel 上级）；Builder 只在开发期改能力包，不在业务运行时。
> 原则：字段先以 Markdown 表/TS 类型双轨表达，M5A 能力注册中心落地时再固化为 Schema（zod），现在不建正式数据库表。

> **M5A 固化记录（2026-11-17）**：上述两类记录已固化为严格 zod Schema——
> `ProjectReferenceCardSchema` 与 `CapabilityManifestSchema`，见
> `packages/kernel/src/services/capability-registry.ts`（经 `@growth-partner/kernel`
> 服务出口导出）。同时落地的还有：范围词候选表（`CAPABILITY_SCOPE_NAMES`，`none` 只能
> 单独出现）、调用闸门 `createCapabilityRegistry().assertInvocation`（未登记/停用/越权
> 读写/未声明联网一律 fail-closed 阻断并留审计）、内置确定性能力种子清单
> `BUILTIN_CAPABILITY_MANIFESTS`（0016-A 点名的确定性能力 + M4 已落地的导入/预览，
> 全部不联网、无密钥、无账户、无模型）。**字段仍为候选 v0.1**：待 M5B（OpenMAIC）与
> M5C（World Monitor）两个真实 PoC 复用本契约并至少修订一次后，才按 0016 §3.3 升 v1.0。
> 静态门：`node scripts/verify-m5-capability-registry.cjs`。

> **M5A closeout 收紧记录（2026-11-17，裁决 m01221）**：在第一个外部项目接入前补齐四道缺口——
> ① **ReferenceCard 成为注册前置**：新增 `registerReferenceCard`；Manifest 的每个
> `source_project` 必须已登记事实卡；缺卡（`ERR_CAPABILITY_PROJECT_NOT_REGISTERED`）、
> 重复登记（`ERR_CAPABILITY_ALREADY_REGISTERED`）与 commit SHA 漂移
> （`ERR_CAPABILITY_PROJECT_DRIFT`）全部 fail-closed。
> ② **内部状态深冻结**：注册表存储的 Manifest/事实卡经 `deepFreeze`；`get/require/list/
> getReferenceCard/getAuditLog` 等读取出口全部不可变，篡改直接抛 `TypeError`。
> ③ **调用请求严格化**：新增 `CapabilityInvocationRequestSchema`（strict）——caller
> 限 1..120 且格式受限、purpose 限 1..300 且禁控制字符、未知字段拒绝；网络语义自洽：
> 带 `network_domains` 必须 `network=true`，`network=true` 必须携带明确域名；域名经
> `normalizeNetworkDomain` 严格规范化（大小写/首尾空白/结尾点归一；scheme/port/path 拒绝）。
> ④ **默认授权清零**：`read_scopes`/`write_scopes` 缺省一律为空（此前 write 缺省开放
> candidates+scene_workspace 属默认授权，已废除）；内置能力读写范围逐项显式声明。
> 审计同步收紧：只记录稳定码与数量（如 `requested_domains=1 outside_allowlist=1`），
> 不记录域名原文、用途原文等可能含敏感信息的原始输入。
>
> **边界降格声明**：`assertInvocation` 目前是 **Manifest 合同预检**，不是完整安全授权——
> `caller` 仍是任意受限字符串，尚未绑定 Scene Registry 签发的可信会话身份/票据，也未与
> 实际执行绑定。可信 Scene 身份与执行绑定在 **M5B** 落地；在此之前不得宣称已形成真实
> 调用授权闸门。
>
> **P0 修补（2026-11-17，裁决 m01316）**：① 解析失败的调用审计只记固定占位符
> `(unspecified)` / `(invalid)`，不再回显任何未通过 Schema 的 caller/capability_id
> 原文；② Manifest `network_access.allowlist` 与调用请求复用同一
> `normalizedDomainSchema`——登记时即规范化、规范化后重复项拒绝，杜绝
> "登记 `API.Example.COM.`、调用 `api.example.com` 被误拒"的两侧规范不一致；
> ③ §二 `write_scopes` 字段说明改为"默认不写，fail-closed"，清除旧的
> "缺省即开放候选层/场景工作空间写权限"口径。

## 一、ProjectReferenceCard（P0 事实卡，一个项目一张）

| 字段 | 含义 | 填写要求 |
|---|---|---|
| project_id | 稳定内部标识 | slug，如 `worldmonitor` |
| name | 项目名 | 与仓库一致 |
| repository_url | 原始 URL | 逐字记录 |
| canonical_repository_url | 重定向后的规范 URL | 如组织迁移，记实际地址 |
| commit_sha | 锁定的提交 | **P0 必填**，不以浮动分支为准 |
| version | tag/版本（若有） | 无则标 N/A |
| license | 许可证 | 到具体版本（AGPL-3.0-only 等），子依赖另列 |
| technology_stack | 技术栈 | 语言/框架/运行时/数据库 |
| capabilities | 它真正能做什么 | P1 拆解后的能力点，不照抄 README 宣传 |
| external_services | 依赖的外部服务/端点 | 联网域名、云服务、模型 API |
| data_collected | 收集/读取什么数据 | 含遥测、埋点、崩溃上报 |
| security_model | 安全边界自述 | 是否沙箱、权限模型、官方明确的限制 |
| maintenance_status | 维护状态 | 活跃度/发布节奏（带抓取日期快照，不记 star 数作决策依据） |
| adoptable_parts | 可采用部分 | 精确到模块/包 |
| forbidden_parts | 禁止采用部分及原因 | 如自动 Persona、copyleft 模块、遥测 |
| recommended_integration_mode | 建议接入级别 | L0–L6（见名录词汇表）+ 理由 |
| reviewed_at | 审查日期与审查人 | 复审周期 |

## 二、CapabilityManifest（能力登记，一个可调用能力一张）

| 字段 | 含义 |
|---|---|
| capability_id | 稳定能力标识 |
| name | 能力名（用户可理解，面向"人能控制什么"命名，不用内部类名） |
| category | 类别：检索/生成/转换/连接/分析/渲染/执行 |
| source_projects | 来源项目 project_id 列表（可多源） |
| input_schema | 输入契约（zod，P6 固化） |
| output_schema | 输出契约；输出默认包成候选信封 |
| read_scopes | 允许读取的数据空间（最小化，枚举到命名空间） |
| write_scopes | 允许写入哪里（**默认不写**，fail-closed；需要写入的能力必须逐项显式声明；禁写内核数据空间 actions/weekly） |
| network_access | 是否联网 + 域名白名单；默认不联网 |
| account_access | 需要什么账户，最小授权，如何撤销 |
| secret_requirements | 需要什么密钥；经密钥代理，密钥不进能力运行环境 |
| model_requirements | 是否需要模型、本地/云端、失败降级 |
| offline_behavior | 无网/无额度时的行为与停止点（不得伪装成功） |
| candidate_types | 会产生哪几类候选（认识/机会/行动草稿/学习包…） |
| confirmation_points | 哪些结果必须经用户确认、哪些只是展示 |
| data_retention | 中间产物/缓存/日志保留多久、在哪、怎么删 |
| uninstall_residue | 卸载后残留清单与清理方式 |
| license | 该能力涉及的许可证与 NOTICE 要求 |
| version | 能力版本 |
| rollback_strategy | 关闭/回滚方式（关掉后不残留授权与数据） |

## 三、调用铁律

1. 场景/UI 只面向 CapabilityManifest 声明的能力编程，不直接 import 外部项目实现。
2. 能力运行在其声明的隔离边界内（独立进程/Worker/服务），主程序只通过契约收发。
3. 能力拿到的是"限定上下文包 + 权限票据"，不是完整内核；票据有范围、期限、用途、可撤销。
4. 能力返回的一切进入候选信封（带来源、事实/推断分界、契约版本、时间、失效时间、确认状态）。
5. 能力调用全过程产生可审计记录，并在场景退出时汇入 SceneReceipt。
6. 任何越权读写、未声明联网、未登记能力调用：fail-closed 阻断并留审计。

## 四、与 M3 数据主权的衔接

- Manifest 的 read/write_scopes 最终由 M3 的治理层（授权事件、scope、有效期）承载，能力本身不持久化授权。
- 能力产生的候选复用既有 CandidateEnvelope（M2C·C1），不另造第二套候选结构。
- 能力的缓存/索引属于"派生索引层"，可删除、可重建，不是事实源（0011）。

## 五、M5B 首个真实消费者（2026-11-17，M5B-1）

- `openmaic-learning-room`：首个登记的生成类能力。ReferenceCard=THU-MAIC/OpenMAIC @
  `2da5a456e4f0330fe0963fbd0da22869c6fb9870`（L3，独立子进程）；Manifest：read `['knowledge']`、
  write `['scene_workspace']`、network 关闭、无密钥/账户；模型为 **Worker 本地确定性测试双**
  （`worker_local_deterministic_double`；本片未接真实模型，也未接 ModelGateway 代理），
  Worker 无密钥、无账户。
- **closeout 收紧（2026-11-17，用户裁决）**：预览凭据 CAS（`ERR_SCENE_PREVIEW_STALE`）、
  引擎产物逐文件 SHA-256 验真（`ERR_SCENE_ENGINE_DRIFT`）、Worker 结果 strict Schema 绑定
  （`ERR_SCENE_WORKER_RESULT_INVALID`）、Node permission model + 入口层网络能力拆除的
  真实沙箱（恶意探针实证六项越权全阻断；网络为入口层拆除，非 OS 级断网）、投影超限进
  `blocked_items`、`source_refs` 只含 Worker 实收条目。
- **第二次短收口（2026-11-18，用户裁决）**：投影废除静默截断——预算内正文**完整送达**；
  新增只读 `ScenePreview` 在启动前公开送达/阻断/字节预算；启动时对
  `expected_projection.delivered_ids` 逐项 CAS。硬取消改为 `{promise,cancel,pid}` 句柄
  （验真期取消不 spawn）；宽限未退出 → `ERR_SCENE_WORKER_TERMINATION_PENDING`，后台监督
  确认 close 后才签 `temporary_permissions_revoked=true`。
- 调用链：Scene Broker（可信身份/票据）→ M5A `assertInvocation`（Manifest 合同预检 + 审计）→
  独立 Worker 执行 → 候选信封过 Schema/措辞门 → 用户裁决 → SceneReceipt 汇总审计 id。
- 边界重申：`assertInvocation` 仍是 Manifest 合同预检，不是完整安全授权；可信 Scene 会话身份、
  一次性票据与执行绑定由 M5B Scene Broker 承载（本片已落地），晋升到行动留待 M5D。

## 六、M5C 首个连接类消费者（2026-11-18，世界视野舱；closeout 修订）

- `world-cabin-connector`：首个登记的**连接类**能力（category `connect`），验证与 M5B
  （本地隔离生成型 Worker）相对的第二种真实场景形态——**联网、只读、带出处**的外部信号连接器。
- **closeout 裁决（m04527）**：World Monitor 官方 Hosted API/输出受独立 EULA 管辖
  （free/anonymous 仅限个人评估研究，不覆盖产品用途/超额程序化访问/再分发），源码 AGPL-3.0
  与输出许可是两套边界。处置：**World Monitor 降级为设计参照**（不购买 API、不自托管 AGPL
  服务、停止匿名令牌产品接入），数据源整体替换为官方公开一手来源——arXiv Atom API
  （`export.arxiv.org`）与 GitHub 公开搜索 API（`api.github.com`），**免凭据**。
- Manifest：read `['external_public_signals']`、write `['scene_workspace']`、
  network `{enabled:true, allowlist:['export.arxiv.org','api.github.com']}`、无密钥/账户/模型
  （`model_requirements.mode='none'`）、`source_projects=[]`；candidate_types `['world_signal']`。
- **契约演进（随本片固化）**：范围词表新增 `external_public_signals`；场景目的新增
  `world_exploration`；候选类型新增 `world_signal`（严格 WorldSignal Schema：provider/
  original_source_url/published_at/observed_at/freshness_state/**freshness_basis**/
  source_kind/statement_kind，外部 URL 不占用 UUID source_refs）；SceneReceipt 新增
  `connector_evidence`（provider/endpoints/observed_at/item_count），与 `worker_evidence`
  **互斥**（Schema superRefine 强制），连接器不得伪造 Worker PID/引擎 commit/退出证据。
- **NetworkGateway（main-only）**：仅 HTTPS、域名必须来自 Manifest allowlist、重定向默认禁止、
  响应字节上限、Content-Type 校验、AbortSignal 真实取消；renderer 不直接 fetch；原始响应
  不写日志/Receipt/持久化。
- **凭据链**：现行数据链**无需任何凭据**（官方公开接口）；不铸造匿名令牌、不落地任何 Key。
- 调用链：Scene Broker（可信身份/票据，票据绑定 topic/time_window/domains）→ M5A
  `assertInvocation`（Manifest 合同预检 + 审计）→ NetworkGateway（allowlist/超时/上限）→
  World Connector（官方端点 → 严格规范化，无出处/缺发布时间/无法判新鲜度一律丢弃）→ 候选信封
  （≤8 条，全部带出处与新鲜度）→ 用户裁决（稍后深入/这次忽略）→ SceneReceipt。
- **连接器生命周期（closeout P0-2）**：每次运行新建连接器实例（无跨场景状态）；
  退出/取消/关窗后网络落定且状态清空，Receipt 才签 `temporary_permissions_revoked=true`。
- 边界重申：`assertInvocation` 仍是合同预检；可信身份由 Scene Broker 承载；输出仍是候选，
  不自动晋升行动/知识目标；不自动轮询、不推送、不留场景数据，退出即权限与请求收敛。

## 七、M5D 跨场景纵贯与契约升级 v1.0（2026-11-18）

- **M5D 交付**：外部世界信号 → 用户选择一条 → 一次性跨场景 handoff 票据（TTL 10 分钟、
  窗口/会话/目标/目的/commitment 绑定，renderer 只拿不透明 ticket_id）→ OpenMAIC 学习拆解
  （只收到用户选中的那一条信号）→ 行动候选 → 场景内临时行动草稿（可编辑）→
  `ConfirmSceneActionDraft` 原子晋升（单写队列事务：最小引用 document + Action
  `why_ref_ids` 精确指向 citation；citation document ID 由 signal 身份确定性派生，
  同 ID 同内容复用、异内容 `ERR_SCENE_CITATION_CONFLICT` fail-closed）→ 既有
  StartAction/CompleteAction/AddReflectionToCompletedAction 生产路径 → Reflection。
- **跨场景字段第三次真实复用**：`WorldSignal` 全字段（signal_id/provider/original_source_url/
  published_at/observed_at/freshness_state/freshness_basis/source_kind/statement_kind）在
  世界舱（M5C）、交接包（SceneHandoffPackage，M5D）、citation document metadata 白名单
  （M5D 持久化）三处一致流转；SceneReceipt 的 `worker_evidence`/`connector_evidence`/
  `handoff_evidence` 三类执行证据按场景类型互斥并存。
- **契约升级：本契约字段自 M5D 起从候选 v0.1 升为 v1.0**。冻结范围=上表 §一/§二 全部字段
  与 §三 调用铁律；后续新增能力必须按 v1.0 字段登记，破坏性变更需新版本号并记录决策。
- 持久化边界：世界信号正文/原始 API 响应/Worker prompt 与输出/票据与草稿均不落盘；
  持久化的只有 citation metadata 白名单（version/signal_id/provider/original_source_url/
  published_at/observed_at/source_kind/statement_kind/freshness_basis）+ 用户编辑后的行动
  字段；擦除 citation 时 Action 保留并精确解链 `why_ref_ids`， Reflection 保留。

### M5D closeout（2026-11-19，评审后收紧产品入口与审计合同）

- **确认命令强制信封**：`ConfirmSceneActionDraft` 必须携带顶层 `baseGeneration`（CAS）
  与 `idempotencyKey`，缺失即 `ERR_PAYLOAD`；幂等命中先于草稿状态与代次检查——
  同键同输入重试（含提交成功但响应丢失）返回首次成功语义、零新增对象；同键异输入
  `ERR_IDEMPOTENCY_CONFLICT`。renderer 为每份草稿冻结一次提交键。
- **能力申报如实**：OpenMAIC Manifest `read_scopes = ['knowledge','external_public_signals']`，
  M5D 学习运行按 purpose 精确申报 `external_public_signals`；允许审计 detail 携带
  `read_scopes=… write_scopes=…` 稳定码供外部核对；只申报 knowledge 不得作为外部信号
  授权记录（能力门拒绝）。
- **交接审计链闭合**：`SceneHandoffEvidence` 增加 `source_scene_id/source_scene_session_id/
  source_run_id/source_candidate_id`，目标回执逐字回指来源世界舱运行；接受权威唯一为
  `SceneDecide(accept)`（第三轮修订：签票不改变接受状态、不计 accepted），同一候选只允许
  一张未消费票据，已裁决（ignored）候选禁止交接。

### M5D closeout 第二轮（2026-11-19，复审收紧幂等归属、并发语义与接受状态机）

- **幂等台账归属掩蔽（P0-5）**：幂等记录随提交登记 `web_contents_id + draft_id` 归属元数据；
  非本窗口/非本草稿的命中或冲突一律掩蔽为 `ERR_SCENE_DRAFT_UNKNOWN`，绝不泄露他人回执、
  对象 ID 或键的存在性；归属者的同键同输入重放返回首次完整语义（receipt/action_id/
  citation_document_id/reused_citation，零新增对象与事件），同键异输入仍为
  `ERR_IDEMPOTENCY_CONFLICT`。
- **CAS 在写队列锁内复核（P0-6）**：`baseGeneration` 对照在单写队列内、以提交时刻 store
  当前代次复核，紧邻 `commitDomain`；同代次并发双确认只有一次成功，失败方稳定
  `ERR_VERSION_CONFLICT`，无部分写入。
- **接受状态机权威归 SceneDecide（P0-7）**：交接签票不再自带"接受"语义——候选必须先经
  `SceneDecide(accept)` 才能签票（未裁决 `ERR_SCENE_CANDIDATE_NOT_ACCEPTED`、已忽略
  `ERR_SCENE_CANDIDATE_DECIDED`）；来源场景退出时未消费票据自动撤销，且对应候选的
  accepted 状态与计数精确回滚——来源 Receipt 的 `candidates_accepted` 只统计真实被
  学习室消费的候选。
- **幂等指纹基于规范化输入（P0-8）**：确认输入先经 `canonicalSceneConfirmInput` 规范化
  （去空白、可选字段显式默认：`due_date=null`、`action_kind='task'`、`execution_mode='self'`、
  空描述归一为 `''`）再计算指纹——空白/可选字段缺省形态/枚举空白等语法噪声不产生不同
  指纹，同一语义提交的重试稳定命中同一幂等记录。

### M5D closeout 第三轮（2026-11-19，复审掩蔽擦除台账、收敛票据预览与接受计数）

- **erased 台账零泄露（P0-A）**：erased 墓碑按设计不携带归属元数据，`ConfirmSceneActionDraft`
  幂等预检遇 erased 一律掩蔽为 `ERR_SCENE_DRAFT_UNKNOWN`——任何可信窗口都无法借此探知
  "该键曾存在并被擦除"；D3b 墓碑结构保持不变，不为墓碑添加归属元数据。
- **票据预览零正文（P0-B）**：`ScenePreview`（handoff）仅在票据存活（未撤销/未消费/未过期）
  且来源会话仍 active 时返回正文；来源场景结束即从 broker 清除交接包正文（signal：标题/
  摘要/URL 等），只保留最小票据墓碑与审计字段——退出/撤销后持旧票据也读不回任何信号内容。
- **accepted 只计真实消费（P0-C）**：世界舱 `SceneDecide(accept)` 只登记决策、不推高
  `candidates_accepted`；来源会话 accepted 在交接票据成功消费时恰加一次（消费一次性保证
  不重不漏）；拒绝仍当场计数。`accept→直接退出`、`accept→签票未消费→退出` 均为
  `candidates_accepted=0`，成功消费恰为 1。
- **存储合同对齐（P1）**：`MemoryStorage` 的 `idemStore` 调用补传 `idempotencyMeta`，
  `adapter.lookupIdempotency` hit/conflict 返回类型暴露 `meta`——文件/内存后端幂等台账
  合同一致，同键重放保留并返回归属元数据。
