# M3 · D0 数据资产与写入链路审计（零行为变更）

> 分支 `milestone/m3`，对应 M3-PLAN v2 §3·D0。本文**只审计、不改运行行为**。
> 方法：静态枚举全部 localStorage 键与写入调用点、追踪候选/回执/处置/备份/导入的落盘去向、逐方法比对两个存储适配器。
> 结论用于 M3-PLAN §2 的**迁移范围复签**（见第 6 节）。

---

## 1. 完整数据资产表（当前真实落盘项）

> 包装格式：内核四桶为 `{v:2,data}`；其余键格式见"物理形态"列。敏感等级：高=可识别人生内容/密钥；中=个人内容或治理决策；低=设备/界面。

| # | 存储键 | 内容 | 物理形态 | 事实权威 | 敏感 | 设备/用户归属 | 现写入方式/失败语义 | 备份是否含 | 初判分层（待复签） |
|---|---|---|---|---|---|---|---|---|---|
| 1 | `gp:raw-materials` | 全部对象当前态（承诺/目标/行动/问题/笔记/反思/认识/导入 Document 等） | `{v:2,data:{id:obj}}` 对象映射 | **成长内核（权威）** | 高 | 用户 | 每次 insert/update **同步**写 localStorage；写失败（配额）直接抛、多数 UI 未兜 | 是 | **文件·权威层** |
| 2 | `gp:event-ledger` | append-only 事件账本（含 proposed/confirmed/rejected/deferred 等治理事件、document_imported） | `{v:2,data:LedgerEvent[]}` | **治理与事件层（权威）** | 高 | 用户 | appendEvent 同步写；Browser 版按 event.id 静默去重 | 是 | **文件·权威层** |
| 3 | `gp:view-cache` | 派生视图缓存（getGrowthView 等） | `{v:2,data:{key:val}}` | 派生索引（**可删重建**） | 中 | 用户（可重建） | 同步写；坏数据按空降级 | 是（但本就可重建） | **文件·派生层**（D5 验证重建） |
| 4 | `gp:reminder-state` | 规则提醒处置：snoozed/dismiss-object/dismiss-forever + snooze_until（含"关闭与期限"） | `{v:2,data:Record<key,decision>}` | **治理层（用户对提醒的权威决定）** | 中 | 用户 | kernel.decideReminder → setReminderState 同步写 | 否（**遗漏，见 F-2**） | **文件·治理层** |
| 5 | `gp:chat-threads` | 多对话线程与消息（工作数据，不进个人模型，"沉淀"才过确认门入内核） | 服务层自管（loadState，含最旧修剪/配额容错/损坏恢复） | 工作记录（非内核，但**含个人原文**） | 高 | 用户 | 服务层同步写、带配额修剪 | 否（**遗漏，见 F-2**） | **文件·工作数据层** |
| 6 | `gp:model-config` | **仅非密文**：deepseek/ollama 的 baseUrl、model 名；`deepseekApiKey` 写前被清成 `''` | 扁平 JSON（非 {v:2}） | 设备配置（参数）/密钥另存 | 低（密钥不在此） | 设备 | kernel-context 写入 **try/catch 静默吞错**（F-4） | 是 | 拆分：参数→**设备配置文件**；云端授权/数据发送选择→**治理层（当前缺，见 G-1）**；Key→safeStorage（已如此） |
| 7 | `gp:appearance` | 主题/深色/纸纹/呼吸/星环强度等外观 | 扁平 JSON | 设备视觉偏好 | 低 | 设备 | App.tsx 同步写 | 否 | **留 localStorage（纯视觉）** |
| 8 | `gp:dark` | 深色布尔冗余键（'1'/'0'，与 appearance.dark 并存） | 字符串 | 设备视觉偏好 | 低 | 设备 | 同步写 | 否 | **留 localStorage**（D1 可考虑去冗余，非必须） |
| 9 | `gp:list-expanded` | 三组卡片展开/折叠 id 列表 | JSON 数组 | 设备视觉偏好 | 低 | 设备 | NowPage 同步写 | 否 | **留 localStorage** |
| 10 | `gp:flags` | 功能开关 domainModes、fileStorage | 扁平 JSON `{flag:bool}` | 设备/功能配置（**fileStorage 是存储模式选择，非视觉**） | 低 | 设备 | flags.ts 读写均 try/catch 静默降级 | 否 | domainModes 留设备；**fileStorage 属迁移状态机，应升级为 D2 迁移台账（见 G-2）** |
| 11 | `gp:exit-choice` | 探索三出口的选择（只记录/先必要/愿探索，可改主意） | JSON map | 此前定位为"UI 偏好层、非内核" | 中 | 用户 | NowPage 同步写 | 否 | **待复签**：是交互偏好（留设备）还是用户治理选择（进文件）。初判：它记录"是否愿意被分析/探索"，接近治理，**倾向进文件治理层** |
| 12 | `gp:context-snapshot` | 此刻页"情境输入"自由文本，dialogue.ts 会读取作为对话情境 | **裸字符串**（无 {v:2} 包装） | 工作/情境草稿（**含个人内容**） | 中-高 | 用户 | NowPage 同步写、无 try/catch | 是 | 草稿级：**可短防抖但须可擦除**；进文件工作数据层，包装格式与其他对齐 |
| 13 | `gp:cloud-notice-dismissed` | 云端隐私提示是否已关闭（'1'） | 字符串 | 界面提示状态 | 低 | 设备 | ChatPanel try/catch 静默 | 否 | **留 localStorage（纯提示态）**；但"是否允许云端"本身见 G-1 |
| 14 | `gp:backup-<date>` | 应用内快照：raw/events/views/model-config/context-snapshot 五键原文，最多留 3 份、最旧先删 | JSON `{键:原始字符串}` | **备份（派生副本，非权威）** | 高（**含明文人生数据**） | 用户 | AppearancePanel.takeSnapshot 同步写 | —（自身即备份） | **D2 重做**：按 M3-PLAN §4 补 backup_id/generation/加密状态/校验和/保留期/删除凭证/恢复过滤；当前备份**不满足可遗忘要求（F-3）** |

---

## 2. 当前"只在内存、并不落盘"的候选资产（重要缺口）

| 项 | 现状 | 与 Q2 清单的关系 / 处置建议 |
|---|---|---|
| **CandidateEnvelope（候选信封）** | 在各服务生成、React 组件内存中展示；被采纳时经 `proposeChange` 成为 Proposal 落入 event-ledger（带 model_used），**未采纳即随会话消失** | 信封本体是过程态，可不长期落盘；但一旦采纳，其审计要素应随治理事件留存（见下条） |
| **AI 上下文回执 context_used（"本次用了哪些信息"）** | 仅 envelope 内、界面折叠展示；Proposal 只存 model_used，**不存 context_used，刷新后无法回溯"当时读了什么"** | Q2 点名项。**缺口 G-3**：建议采纳为 Proposal/治理事件时一并持久化精简 context_used（读了哪些类别、为何、本地/云端），否则事后无法审计 AI 依据。D1/D6 定结构 |
| **机会候选处置（忽略/收藏/了解）** | opportunity-assist 明确**仅内存态**，不写 localStorage、不做跨会话同簇抑制（按计划留 M4 正式载体） | 当前不是静态资产，D 系列无需迁移；在资产表登记"当前无落盘"，避免误删/误迁。M4 再建持久载体 |
| 整合候选 dismissed、各类面板开关 | 纯 React state | 非资产，不迁移 |
| 迁移标记/导入记录/擦除回执/临时与恢复文件 | **当前均不存在**（文件时代未开始） | 分别在 D2（迁移台账）、已用 document_imported 事件充当导入记录（**已有，落 event-ledger**）、D3b（擦除回执）、D1/D2（临时/恢复文件）建立 |

---

## 3. 写入链路与失败语义审计（UI→落盘）

### 3.1 现状链路
```
组件事件 → useKernel().kernel.*（内核在渲染进程，同步）
        → BrowserStorageAdapter：改内存 Map 后**同一调用栈内同步** localStorage.setItem
        → kernel.flush() → setVersion() 触发 React 重渲染
```
- localStorage 是**同步 API**，所以今天"函数返回 = 已写入 localStorage"，但**没有提交回执、没有 generation、没有校验和**；界面默认"调用成功=已保存"。
- 没有任何文件写入（JsonFileStorage 未接线）；主进程目前只负责密钥与网络代理。

### 3.2 失败语义问题（D1 必须解决，先记录不改）
- **F-1（核心）**：权威写入（对象/事件/确认/删除）与界面更新之间**没有"已持久化"确认**。localStorage 同步抛错（如 QuotaExceededError）时，内存态可能已改而持久化失败，界面仍显示成功——正是 M3 第一原则要消除的"同步假象"。文件时代 IPC 异步后风险更大，故 D1 必须用"主进程落盘成功回执后才标记已保存"。
- **F-2**：现有"清空成长内容/应用内快照"只备份了 5 键，**漏了 reminder-state 与 chat-threads**；清空"成长内容"也没清 reminder-state/chat-threads（范围与文案不一致）。D3b 擦除位置表要补齐。
- **F-3**：`gp:backup-*` 是**明文快照、无 backup_id/generation/校验和/保留策略/删除凭证**，且"清空成长内容"会先制造一份含明文的新备份——擦除时若不传播到备份，等于删了又能从备份复活。按 §4 备份可遗忘标准在 D2 重建。
- **F-4**：model-config、flags、cloud-notice 的写入用 try/catch **静默吞错**；视觉偏好可接受，但 D1 后凡属治理/权威数据不得静默。
- **F-5**：`gp:context-snapshot` 是裸字符串、无版本包装、无坏数据兜底；迁移时要纳入统一格式。
- **F-6**：写入无 generation/版本号，多窗口或未来主进程写入下存在旧状态覆盖新状态的可能（D1 引入 generation 解决）。

---

## 4. 两个存储适配器的语义差异（D1 必须统一，否则同一内核对两后端行为不同）

| 方法 | BrowserStorageAdapter（现用） | JsonFileStorage（主进程待用） | 差异风险 | D1 统一方向 |
|---|---|---|---|---|
| 原始形态 | 对象映射 `{id:obj}` | 数组 `obj[]` | 文件/本地互导要归一 | 迁移层负责两种形态互转，对内统一 |
| 包装键名 | `{v:2,data}` | `{version,data}` | 键名不一致 | 统一内部版本字段，读兼容两者 |
| insertObject 重复 id | Map.set **静默覆盖** | **抛错** | 同操作两后端结果不同 | 统一为"重复即抛错"（插入语义），由上层用 update |
| updateObject 不存在 | 静默 upsert | **抛错** | 同上 | 统一为"不存在即抛错" |
| deleteObjectPermanent 不存在 | 静默 | **抛错** | 同上 | 统一（建议幂等删除还是抛错，D1 定并加测试） |
| appendEvent 去重 | 按 **event.id** 静默跳过；不校验 idempotency_key | 按 **idempotency_key** 冲突**抛错**、维护索引 | 幂等语义不一致 | 统一为：event.id 去重 + idempotency_key 冲突策略明确（重试同键返回既有事件而非重复写） |
| queryObjects 排序 | **不排序**（插入序） | 按 created_at **倒序** | 同数据两后端列表顺序不同 | 排序交给上层视图，存储层统一不隐式排序（或统一排序），二选一并测试锁定 |
| 读取时旧状态归一 | 仅构造时一次 | 每次 get/query 都 normalize | 表现大体一致，成本不同 | 统一归一位置（建议入水合时一次），避免重复归一 |
| flush | 每次操作已落盘，flush 再全写 | dirty 为假则 no-op | 语义不同 | D1 主进程以队列+原子 flush 为准，回执驱动 |

---

## 5. D0 三条边界（M3-PLAN v2 要求显式记录）
1. **git worktree 不是安全沙箱**：它只隔离代码分支、便于 diff/回滚，不能阻止进程读其他目录/密钥/联网。M3 的文件存储与未来 Builder 隔离是三件事（代码隔离 / 进程文件系统隔离 / 网络凭据隔离），本里程碑不以后者冒充前者。
2. **Harness 边界保持供应商无关**：D6 只定义 AgentHarnessPort + Null/Fake 与数据边界，不出现 Pi/Hermes 专属类型或 API。
3. **备份从建立第一天起服从删除**：D2 新建的自动备份即带删除凭证与"恢复前擦除过滤/恢复后不复活验证"钩子，不再制造"无法遗忘的备份"。

---

## 6. 迁移范围复签建议（对应 R2，请确认）

### 建议进"文件"（用户人生/治理/工作数据，主进程权威写入）
- 权威层：`gp:raw-materials`、`gp:event-ledger`
- 治理层：`gp:reminder-state`、（建议）`gp:exit-choice`、新增的云端授权/数据发送选择（G-1）、采纳时留存的精简上下文回执（G-3）、D3b 擦除回执、D2 迁移台账
- 派生层：`gp:view-cache`（可删重建）
- 工作数据层：`gp:chat-threads`、`gp:context-snapshot`（统一包装格式）

### 建议拆分
- `gp:model-config`：模型名/参数 → 设备配置文件；API Key/OAuth → safeStorage（维持现状）；**云端授权/是否发送数据 → 治理层（当前没有持久化，G-1 新增）**。

### 建议留 localStorage（纯设备/视觉，导出包不含）
- `gp:appearance`、`gp:dark`、`gp:list-expanded`、`gp:cloud-notice-dismissed`、`gp:flags.domainModes`。
- `gp:flags.fileStorage` 不再是普通偏好，升级为 D2 **迁移/存储模式台账**。

### 待你拍板的开放项
- **G-1**：是否在 M3 新增并持久化"云端授权 / 本次是否进入长期记忆 / 数据发送选择"为**治理记录**（目前只有一次性界面提示，没有可回溯的授权状态）？建议：是，归 D6 边界一起落。
- **G-2**：确认 fileStorage 开关升级为带阶段的迁移台账（D2），而非布尔。
- **G-3**：AI 采纳候选时是否把精简 `context_used`（读了哪些类别/为何/本地还是云端）随治理事件持久化，便于事后审计？建议：是，D1 定字段、D6 收口。
- **G-4**：`gp:exit-choice` 进文件治理层还是留设备偏好？初判进治理层。
- **G-5**：F-2 发现的"清空/备份漏 reminder-state、chat-threads、context-snapshot"是否在 D3b 一并补齐擦除与备份范围？建议：是。

---

## 7. D0 验收自检
- [x] 枚举全部 14 个真实落盘键 + 5 类内存态/尚未存在资产，无遗漏（grep 全仓 gp:* 与 localStorage 调用点）。
- [x] 每个落盘项给出权威归属/敏感等级/设备用户归属/写入与失败语义/备份/初判分层。
- [x] 写入链路图 + 6 条失败语义问题（F-1…F-6）。
- [x] 两个适配器 9 项语义差异与统一方向。
- [x] 三条边界显式记录。
- [x] 零行为变更：本文为纯文档，不改任何源码；基线仍为 28 测试文件全绿。
- 下一步：你对第 6 节（含 G-1…G-5）复签后，进入 D1。

---

## 8. 复签定稿（2026-09-04，用户确认，作为 D1+ 的约束）

### G1 云端/数据发送授权 → 治理事件（字段 D1 定义、最迟 D2 跑通持久化，不等 D6）
- 授权/撤销本身进 **event-ledger**；"当前有效授权"只是投影视图。**默认无有效授权即不发送；低风险不自动等于授权。**
- 每条授权记录至少含：`decision`(允许/拒绝/撤销)、`purpose`(用途)、`provider/model`、`data_categories`(发送类别)、`scope`(本次/当前线程/限定时期)、`memory_policy`(临时使用/候选沉淀/允许长期保存)、`granted_at/expires_at/revoked_at`、`policy_version`、关联上下文回执 ID。
- 时间盒：**字段在 D1 定，持久化最迟 D2 打通；D6 只做 Harness 边界验收。**

### G2 fileStorage 布尔 → 可恢复迁移状态机（D2）
- 阶段：`not_started / preflight_passed / snapshot_created / copying / copied / verifying / cutover_committed / legacy_cleanup_pending / complete / rollback_pending / rolled_back / failed`。
- 台账字段：migration_id、来源/目标版本、来源/目标 generation、条目数量与校验和、当前步骤、最近成功检查点、错误信息、重试次数、开始/完成时间、旧 localStorage 是否已清理。
- 台账**独立于被迁移数据**存放（不会被迁移内容覆盖），重复执行幂等、不产生第二条迁移记录。

### G3 上下文依据：存"引用与治理元数据"，不复制敏感正文（D1 定字段、D6 收口）
- 长期保存（**仅被采纳候选**）：来源对象 ID+版本+片段定位、上下文类别、是否裁剪/脱敏、选择理由、provider/model、Prompt/候选契约版本、授权记录 ID、**内容摘要哈希**、创建时间。
- 双层保留：所有 AI 调用→**短期操作回执**（保留期用户可设）；被采纳→长期精简依据链；被拒绝→删候选正文、只留必要拒绝/抑制元数据。
- **来源被擦除后，回执不得保留足以恢复原文的内容。**"可追溯"不等于把同一敏感内容多处永久复制。

### G4 探索出口选择 → 有范围/期限的"行为决定"，非人格特征
- 进文件治理层，但必须带作用范围（当前候选/当前对话/当前事项）与有效期限。
- 只作用于这一次交互如何继续，**不得**沉淀为长期人格、兴趣、"不愿探索"或成长程度判断。

### G5 拆成两件事
- **擦除覆盖（无条件补齐）**：提醒状态、对话、情境输入，以及授权记录、上下文回执、CandidateEnvelope、迁移临时文件、恢复文件、备份、导出缓存、派生索引，全部纳入擦除覆盖分析（D3b 逐项落地/预留断言）。
- **备份范围（分类后决定，不默认全备）**：

  | 数据 | 备份策略 |
  |---|---|
  | 内核事件、承诺、行动 | 默认备份 |
  | 用户确认的重要知识与候选 | **加密**备份 |
  | 对话全文 | 用户选择是否包含 |
  | 临时上下文/操作回执 | 默认不进长期备份 |
  | 规则冷却/提醒展示态 | 通常可重建，不必备份 |
  | 主题/折叠/窗口状态 | 不备份 |
  | 迁移台账 | 保留必要恢复副本 |
  | 密钥 | **不进入**普通数据备份（只在主进程 safeStorage） |
- 恢复时**必须应用删除凭证**，旧备份不得复活已擦除内容。

### 两项改分类（覆盖第 1 节初判）
- **domainModes**：只有在"纯控制页面显示"时才算 UI 偏好；一旦它改变不同领域的 AI 行为/提示/允许能力，即归**治理/设备配置层**。D1 核实现用途后定档。
- **云端提示关闭态 `gp:cloud-notice-dismissed`**：属**设备级安全提示状态**（非纯视觉），留设备本地，但要提供重新开启与定期复核机制。
- **baseUrl**：可能暴露内网地址，虽非密钥，但**不默认进入可分享导出**。

### D1 前临时止血（已随本次落地，提交见 git）
1. hardDelete 继续 BLOCKED（本就无 UI，保持）。
2. 现有"清空成长内容"改标为**可恢复重置、非永久删除**，文案说清重置≠擦除、恢复走导出。
3. **停止在清空流程中新建 `gp:backup-*` 明文快照**（移除 takeSnapshot 自动调用）。
4. 外观面板**盘点并展示已有明文快照**（数量/日期），不自动删除，等 D3b 可验证迁移/擦除。
5. "清空本机全部本地数据"文案明确：只清本设备、删不到用户手动带走的副本、非认证级永久擦除。
