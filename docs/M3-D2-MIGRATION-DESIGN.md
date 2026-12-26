# M3·D2 迁移与切换设计方案（候选 v0.2，未复签前不编码）

> 状态：**候选方案 v0.2**。承接 D1（领域命令管线 + ErasureRequest 语义收口，提交 3276573 为 D1 正式完成点）。
> v0.2 按复签意见修订：**把"某一次真实迁移究竟在哪一刻成为新事实"定义到无歧义**——
> 冻结会话不在运行中改模式，以 **CutoverManifest + 受控重启 + 新会话验证** 完成切换；
> 维护态提前到最终快照之前；迁移元数据与领域对象解耦；旧事件不重放重排；备份创建即具备未来可擦除性；
> 历史明文 API Key 在 D2 专项清除；未知字段/坏链不进正式投影；正式迁移不做隐式两库合并；严格状态转移表与切换准入分级。
> 本文件只做设计，不含代码；v0.2 复签后才按 D2-0…D2-6 实施。
>
> 冻结前提不变：桌面端文件为唯一事实源、主进程单写者、启动快照水合、不做长期双写、Web 独立 localStorage；
> hardDelete 在 D2/D3a/D3b 全部验收前继续 BLOCKED；第一原则"界面已更新 ≠ 数据已安全持久化"。

---

## 0. v0.1 → v0.2 差异表

| # | 主题 | v0.1 写法 | v0.2 修订 | 级别 |
|---|---|---|---|---|
| 1 | 切换时刻 | cutover 时把当前 storage session 切为 file（与"启动冻结"矛盾） | 当前会话全程 maintenance、**不开始 file 业务写**；原子写 **CutoverManifest** + fsync → **受控重启** → **新会话**校验 manifest/ledger/staging 一致后才冻结为 file；不一致进 recovery，不猜数据源 | P0 |
| 2 | 维护态时机 | copying 前才暂停 legacy 写（预检/备份/迁移可能来自三个时间点） | **两次盘点**：preflight_preview（可变估算）→ 用户确认 → maintenance → **source_frozen 冻结所有 legacy 写** → 冻结态生成最终快照/manifest/校验；backup/copy/verify 全部绑定同一 `source_snapshot_id`+manifest hash；所有窗口确认停写，不能确认则关闭或阻断；迁移期**不排队**业务写 | P0 |
| 3 | 迁移元数据 | 给每个对象补 source_schema_version/migrated_at/migration_id（污染 Schema 与指纹） | 领域对象保持纯净；独立 **MigrationProvenanceRecord** 记录来源映射与校验 | P0 |
| 4 | 旧事件 | "重放并重排稳定 seq" | 对象当前态以 raw-materials 快照为准、与事件**分别迁移分别校验**；旧事件**保留原物理顺序**，可重分配连续 target seq 但旁存 legacy_index/legacy_event_id，**不按时间戳重排、不靠事件重放覆盖当前态**；含正文旧事件：live ledger 只迁最小审计字段，旧 payload 进**加密 legacy_event_content_archive**（不参与投影），D3a 再转双体 | P0 |
| 5 | 备份可擦除 | 登记 encryption_state 字段即可 | **创建即加密**：每备份随机 DEK + 认证加密 + DEK 由 safeStorage 包装；独立 backup_id/密钥引用/格式版本/SHA-256；D3b 可**吊销备份密钥**实现不可恢复；恢复先查擦除凭证。做不到就不自动生成含敏感正文的完整备份，**不得用明文压缩包代替** | P0 |
| 6 | 历史明文 Key | model-config 迁 safeStorage，legacy 保留到 D3b | **D2 专项**：扫描历史明文 Key（不记日志）→ 迁 safeStorage 并验证可读 → 提示废止/轮换 → 用户确认后**立即只清 legacy 密钥字段**（其余仍只读保留）→ 记不含密钥的治理结果；加**自动化守卫**证明所有历史格式无明文 Key | P0 |
| 7 | unknown_fields / 坏链 | 未知字段随对象迁入；坏链对象迁入 | 未知字段只进**加密 quarantine/raw snapshot**，不进正式对象/事件/模型上下文/普通导出；broken-link 标 **integrity_pending**、进隔离投影，关系修复前 Context Compiler/AI 不可用 | P1 |
| 8 | 两库合并 | 同 ID 异内容进冲突队列由用户选 | 正式 cutover 要求**目标为空或仅含同一 migration_id 的 staging**；目标已有独立业务数据 → **target_not_empty 中止**；通用"两库合并"另立 Import/Merge 协议；同 ID 冲突仅用于同次迁移重试/恢复 | P1 |
| 9 | 状态机 | "任意状态可进 failed/rollback" | **严格转移表 + 终态**；每次转移带 expected_version；错误只存稳定 code/步骤/脱敏摘要，原值进受保护诊断区；细化为 13 段状态 | P1 |
| 10 | 切换准入 | quarantine 都可在报告后切换 | 准入分 **blocking / user-accepted / non-blocking**；密钥泄漏/主对象损坏/事件顺序不可定/目标非空/备份不可恢复=阻断；非关键 UI 配置=可跳过；单条非核心对象=展示后用户明确接受；接受隔离≠删除原数据 | P0 |
| 11 | 版本管理 | 导出 schema_version=3 兼作内部结构版本 | **导出格式版本**与**内部存储 Schema 版本**分开管理；历史兼容包不得直接当内部文件结构读取 | P1 |
| 12 | reminder-state | 默认重建，仅迁用户关闭期限（保留） | 明确先区分"可重建展示态/冷却"与"用户主动关闭决定+期限"，仅迁后者 | P1 |

---

## 1. 范围与非目标

**D2 解决**：把 legacy（localStorage / Web BrowserStorage）既有数据，安全、可中断、可回滚地迁到主进程文件事实源，
并以 **CutoverManifest + 受控重启** 完成唯一一次权威切换；同步建立加密备份治理、历史明文 Key 清除、幂等台账容量治理。

**D2 不做**：事件双体（D3a，只做旧正文的加密归档隔离）；真实擦除/擦除回执（D3b，hardDelete 继续 BLOCKED）；
长期双写；自动语义改写（不猜修、不把对话晋升为知识/记忆）；通用两库合并（另立协议）；任何外部项目接入。

---

## 2. 数据资产迁移矩阵（以代码真实 gp:* 键为准，D2-0 再逐项核对）

> 每项 9 列填齐；"不迁移/重建"也是结论。**领域对象本体不写任何迁移元数据**（见 §6 MigrationProvenanceRecord）。

| legacy 键 | 内容 | 权威目标（file） | 内部 schema 版本 | 敏感 | 迁移方式 | 冲突/异常 | 旧数据处置 | 验收 |
|---|---|---|---|---|---|---|---|---|
| `gp:raw-materials` | 成长对象当前态 | growth 对象；**以此快照为当前态来源** | 映射转换标 transform_version，记录进 Provenance 而非对象本体 | 可能高敏 | 冻结快照后分块→重校验→staging | 同 ID 同内容幂等；同 ID 异内容仅在同次重试内对账（§8）；坏条 quarantine | 只读保留到 D3b 验收后用户清理 | 分域计数/抽样内容/关系 |
| `gp:event-ledger` | 历史事件 | **live ledger 仅最小审计字段**；含正文/敏感 payload 进**加密 legacy_event_content_archive** | 旁存 legacy_index/legacy_event_id | 旧事件可能含正文 | 保留**原物理顺序**迁移、重分配连续 target seq；**不按时间戳重排、不重放覆盖对象** | 重复事件按 legacy_event_id 去重；顺序不可定=blocking | 只读保留 | 顺序/条数/归档可回溯 |
| `gp:storage-meta` | 旧 gen/seq | **不照搬**，file meta 由迁移结果重算；旧值仅入台账对账 | — | 否 | 只对账 | 缺失可接受 | 随 legacy 清理 | 新旧 gen/seq 对账 |
| `gp:view-cache` | 派生视图 | 无，切换后重算（D5） | — | 可能缓存正文片段 | 不迁 | 直接丢弃 | 可即删 | 重算视图与旧快照一致 |
| `gp:chat-threads` | 对话线程/消息 | conversation_thread/message/turn（workspace 域），provenance 补齐 | Provenance 记录 | 对话原文高敏 | 分块重校验→staging | 坏线程整组 quarantine 可导出 | 只读保留 | 计数/抽样正文/域隔离 |
| `gp:context-snapshot` | 单条情境串 | context_input（global_workspace，user_statement） | Provenance | 可能高敏 | 单对象受控迁移；不自动设线程 current、不自动进 AI 请求、不进长期记忆 | 空/非串忽略并记录 | 只读保留 | scope/current 语义 |
| `gp:model-config` | 模型名/参数/baseUrl/可能 Key | **三拆**：模型名与普通参数→设备配置文件；**Key/OAuth→safeStorage（D2 专项清除 legacy 明文，见 §7）**；云端授权→治理 data_consent | 分拆记录 | **Key=机密** | 分拆迁移；Key 走 safeStorage | 配置冲突以 file 为准并提示 | 清 Key 后其余只读保留 | 三处分存/导出无 Key/baseUrl 不入可分享导出/无明文 Key 守卫 |
| `gp:flags` | 开关（含 domainModes） | 影响 AI 行为/能力→治理/设备配置；纯显示→UI 偏好 | 逐项判定 | 一般否 | 逐 key 分类 | 无法识别默认关并记录 | 随分类 | 每 flag 有归属 |
| `gp:exit-choice` | 探索出口选择 | 治理 exit_choice（带 scope/有效期，行为决定非人格） | Provenance | 否 | 转治理记录 | 非法枚举忽略 | 只读保留 | 不参与人格推断 |
| `gp:cloud-notice-dismissed` | 云端提示关闭态 | **设备级安全提示状态**（非纯视觉），可重开/定期复核 | — | 否 | 迁设备状态 | — | 保留 | 不被当成云端授权 |
| `gp:appearance` `gp:dark` `gp:list-expanded` | 主题/字号/布局/折叠/排序 | **留 localStorage（纯视觉）** | — | 否 | 不迁 | — | 原地保留 | 切换后外观一致 |
| `gp:reminder-state` | 冷却/提醒展示态 + 用户主动关闭 | **先区分**：可重建展示态/冷却→重建不迁；用户主动关闭+期限→迁设备/治理状态 | 逐项 | 可能含期限 | 仅迁关闭决定 | — | 其余丢弃重建 | 提醒不丢、不复活已撤销 |
| `gp:backup-*` | 历史明文快照（止血前） | **只造册**：id/时间/覆盖 gen/大小/校验；不当权威源、不自动删；纳入 D3b 擦除传播 | 清单 | **明文** | 盘点+用户知情 | 不与正式数据合并 | D3b 受控处理 | 清单可见 |

每条迁入记录的来源映射统一进 **MigrationProvenanceRecord**（§6），成长/工作空间对象保持纯净、内容指纹不因迁移而变。

---

## 3. 切换的唯一定义：CutoverManifest + 受控重启（P0）

**核心矛盾修正**：storage session 在进程启动时一次性冻结，因此**绝不能在运行中的 legacy 会话里把模式改成 file**。
权威切换跨两次进程完成：

```
【当前 legacy 会话】
  maintenance_entered → source_frozen（停所有 legacy 业务写）
  → snapshot_received（冻结态最终快照 + manifest + 校验）
  → backup_verified（加密备份，§9）
  → staging（分块迁入隔离区，不对外可见）
  → verification_passed（§11 准入分级通过）
  → cutover_manifest_committed：
       · 主进程独占原子写 CutoverManifest（tmp→fsync 文件→fsync 父目录→原子 rename→再读回校验）
       · 当前会话仍保持 maintenance，不接任何 file 业务写
  → restart_required：提示并执行受控重启（或引导用户重启）

【新进程 / 新会话】
  启动引导（先于 storage session 冻结）：
    读取并验证 CutoverManifest（签名/校验和/版本）
    校验 MigrationLedger 状态 = cutover_manifest_committed
    校验 staging/final 数据校验和与 manifest 一致
    三证一致 → 物化 final、写 cutover_verified → 此后才把新会话冻结为 file
    任一不一致 → recovery（保留现场、不猜用哪个源、不进入 file 业务写）
  → legacy_retention（legacy 只读保留期）
```

**CutoverManifest**（主进程独占的**最小启动凭证**）：
- 独立于普通业务治理记录，启动阶段在加载内核/业务对象之前就能读取；
- 字段：`cutover_id / migration_id / committed_at / source_snapshot_id / source_manifest_hash /
  final_data_checksum / final_object_count / final_event_seq / backup_ref / backup_key_ref /
  schema_internal_version / state / signature_or_hmac`；
- 原子写 + fsync 文件与父目录；写一半（rename 前/后、回执前崩溃）都能在新会话据其判定重做或恢复；
- 它只回答"上次是否已 committed、final 是否可信"，不承载业务正文。

---

## 4. 两次盘点与维护态时序（P0）

杜绝"预检、备份、迁移来自三个时间点"：

1. **preflight_preview**：legacy 仍可正常写；只做**估算预览**（键、条数、体积、坏数据初筛、明文 Key 初筛），
   结果明确标注"可能变化"，用于用户决策，不用于后续任何写入。
2. 用户确认迁移 → **maintenance_entered**：向**所有窗口**广播维护通知并要求确认停写；
   无法确认/无响应的窗口：关闭其写通道或**阻断迁移**（不带着未知窗口继续）。
3. **source_frozen**：停止**全部** legacy 业务写（含后台/定时器/其他 renderer）；迁移期间**不排队业务写**，
   用户操作得到"迁移中，请稍后重试"，避免切换后重放出语义歧义。
4. 冻结态下重新生成**最终** manifest、原始快照与校验，得到 `source_snapshot_id`；
   此后 backup / copy / verify **全部绑定同一 source_snapshot_id 与 manifest hash**，任一不匹配即中止。

---

## 5. MigrationLedger：严格状态转移表（P1）

迁移台账是**治理记录**，独立文件/独立区域，**不能被它正在迁移的数据覆盖**；重复执行幂等、可中断恢复。

### 5.1 状态与允许转移（线性主链 + 显式异常）

```
not_started
→ previewed
→ awaiting_confirmation
→ maintenance_entered
→ source_frozen
→ snapshot_received
→ backup_verified
→ staging_ready
→ verification_passed
→ cutover_manifest_committed
→ restart_required
→ cutover_verified            （新会话）
→ legacy_retention
→ completed                   （终态：用户确认 legacy 清理后）
```

异常：
- 任意**非终态**在发生对应错误时可 → `failed`（带 step/code/脱敏摘要 + checkpoint）；
  `failed` 只允许 → 回到**失败前最近合法状态**续跑，或 → `rollback_required`；
- `rollback_required` → `rolled_back`（**终态**）；切换后的回退是**新的补偿事务**（§10），不改写历史 Ledger，只追加；
- `completed`、`rolled_back` 为**终态**，不可原地回到旧状态；再迁移需新建 migration_id。

### 5.2 转移规则

- 每次状态推进必须带 `expected_version`（乐观锁），版本不符拒绝；
- 非法跳转一律拒绝（不靠"任意状态可 failed"兜底）；
- 错误记录只含**稳定 code、步骤名、脱敏摘要**；文件路径、正文片段、校验失败原值进**本地受保护诊断区**，
  不进普通 Ledger/事件/日志；
- 台账字段：`migration_id / internal_schema_version / source_backend / target_backend /
  started_at·updated_at·completed_at / state / state_version / last_checkpoint /
  source_snapshot_id / source_manifest_hash / source·target generation·event_seq /
  per_key_inventory / provenance_ref / quarantine_ref / conflict_ref / backup_ref /
  retry_count / error{step,code,summary} / legacy_cleanup{state,confirmed_at,retained_until}`。

---

## 6. 迁移元数据与领域对象解耦：MigrationProvenanceRecord（P0）

**不在**成长/工作空间对象本体写 source_schema_version/migrated_at/migration_id（会污染领域 Schema、改变内容指纹）。
每条被迁记录对应一条独立 Provenance（治理域，可单独索引/擦除）：

```
provenance_id
migration_id
source_key            // 来自哪个 legacy 键
source_record_id      // 旧 ID
target_record_id      // 新 ID（稳定 ID 迁移时通常相同）
source_schema_version // 旧结构版本
transform_version     // 应用的转换器版本
source_checksum       // 规范化后旧内容校验（不复制正文）
result                // migrated | quarantined | skipped | conflict
migrated_at
note?                 // 仅脱敏说明
```

- 正式对象保持其领域 Schema 纯净；来源问题查 Provenance，而不是给对象加迁移字段；
- Provenance 也不复制正文，只存校验与映射；它本身纳入 D3b 擦除覆盖分析。

---

## 7. 历史明文 API Key 专项处理（P0，D2 内完成，不拖到 D3b）

`gp:model-config` 等历史位置可能存有明文 Key，不能让明文密钥在 localStorage 留到 D3b：

1. **扫描**：D2-0 起对所有历史格式/历史字段位置做明文 Key 扫描；扫描结果**不写日志/事件/普通备份**，只记布尔与位置类别；
2. **迁出**：发现 Key → 写入 **safeStorage** 并回读验证可用；
3. **轮换提示**：提示该 Key 曾以明文存在，建议废止/轮换（用户可稍后操作，给出入口）；
4. **清除 legacy**：用户确认后**立即只清除 legacy 中的密钥字段**（其余 legacy 数据继续只读保留）；
5. **治理结果**：记录一条不含密钥内容的治理结果（发现/迁出/已清/是否已轮换的状态）；
6. **自动化守卫**：加永久断言，证明**所有历史格式都不存在明文 Key**；若 M0.5 已完成迁出，也必须由该守卫证明，
   不允许停留在"可能有、以后处理"。

---

## 8. localStorage → 主进程可信传输 & 禁止隐式两库合并

主进程不能直接读 renderer localStorage，renderer 提交一律不可信：

```
1. renderer 只读盘点（preflight_preview：键名/大小/条数/粗校验，正文不进日志）
2. 迁移预览 + §11 准入预估 → 用户确认
3. source_frozen 后，主进程发一次性 migration_session token（绑定会话/有效期/状态）
4. renderer 分块提交 {token, key, chunk_index, chunk_total, items[], checksum}
5. 主进程校验 token/状态/分块顺序与完整性 → 逐条 schema 重校验、敏感等级重算（只升不降）
   → 已知字段映射进 staging；未知字段进加密 quarantine（§12）；写 Provenance
6. 块齐 → verifying → 准入分级（§11）→ 才允许 cutover
```

**目标非空守卫（P1，不做隐式合并）**：
- 正式 userData 的 file 目标必须满足"**空，或仅含同一 migration_id 的 staging**"；
- 若目标已存在**独立业务数据** → 停止并置 `target_not_empty`，**不自动合并、不提供逐条覆盖审计历史的入口**；
- "合并两份真实数据库"属于未来独立的 **Import/Merge 协议**，不在本次 legacy cutover；
- 同 ID 冲突队列只服务于**同一次迁移的重试/异常恢复**（同一 source_snapshot_id），不是通用合并器。

---

## 9. 备份治理：创建即具备未来可擦除性（P0）

`backup_verified` 之前必须完成迁移前备份，且**不允许明文落盘**：

- 每份备份生成**随机 DEK**，内容用**认证加密**（AEAD）；DEK 由系统 **safeStorage 包装**后保存密钥引用；
- 备份元数据：`backup_id / created_at / reason='pre-migration' / covered_generation /
  source_snapshot_id / format_version / content_sha256 / dek_ref / encryption_state / retention /
  related_erasure_credentials`；
- **未来擦除接口在 D2 就留好**：D3b 可通过删除/吊销该备份 DEK 使其不可恢复；恢复时先检查擦除凭证，
  已擦内容不得从备份复活；
- 备份覆盖完整资产但**绝不含明文 Key**（Key 只在 safeStorage）；
- **红线**：若 D2 无法实现上述加密 + 密钥吊销，则**停在设计阶段**，不得自动生成含敏感正文的完整备份，
  更不能用普通明文压缩包代替（可改为只导出用户主动、知情的加密导出）。
- 历史 `gp:backup-*` 明文快照：只造册、不自动删、纳入 D3b（矩阵已列）。

---

## 10. Rollback 的真实含义（补偿事务，不承诺无损降级）

以 cutover_manifest_committed / 受控重启为界：

- **committed 之前**（staging/verifying/restart_required 但新会话尚未 verified）：放弃 staging 与 manifest，
  回到 legacy——权威源从未改变，当前 maintenance 会话解除维护即可；记 rolled_back。
- **cutover_verified 之后**：
  - 尚未产生新 file 业务数据：经用户确认，可用 pre-migration 加密备份回到 legacy 状态（追加补偿记录）；
  - **已产生新 file 数据**：不能切回旧 localStorage（会丢新数据）。只能：①优先从文件备份恢复 file；
    或 ②先导出新增 file 数据再人工决策；③明确提示**数据分叉**，不提供/不宣称"一键无损降级"。
- 任何回滚都是**新的补偿事务**，只追加、不改写 MigrationLedger 与既有事件历史。

---

## 11. 切换准入分级（cutover admission）

verification_passed 不是"跑过就行"，按后果分三级：

| 级别 | 情形 | 能否 cutover |
|---|---|---|
| **blocking（阻断）** | 明文 Key 未清；主对象整体损坏；事件顺序无法确定；目标非空（target_not_empty）；加密备份不可恢复/校验失败；CutoverManifest 三证不一致 | **否**，必须修复或回滚 |
| **user-accepted（用户明确接受）** | 单条非核心对象损坏/隔离；个别 broken-link；可解释的少量条数差异 | 展示清单与影响，用户**逐项或整体明确接受**后才放行；接受隔离**不等于删除**原始片段（仍在受保护区） |
| **non-blocking（可跳过）** | 非关键旧 UI 配置损坏、纯派生缓存缺失（可重建） | 记录后可跳过 |

迁移报告必须按 blocking / user-accepted / non-blocking 分组输出，并给出每一项的处置与位置。

---

## 12. 坏数据、未知字段与隔离区

- **已知字段**经映射转换器进入正式对象；**未知字段只进加密 quarantine / raw snapshot**，
  不进正式对象、事件、模型上下文与普通导出；用户可查看，未来由**明确版本的转换器**决定是否纳入。
- **broken-link**（如 action 指向缺失 commitment）：可迁入但标 `integrity_pending`、进**隔离投影**，
  关系修复前**不得被 Context Compiler / AI 使用**，也不进普通成长投影；不自动造关联、不自动删。
- 其余：非法枚举隔离、重复事件去重、部分 JSON 损坏（能解析的迁、损坏片段隔离）、超大内容单独处理。
- Quarantine 与正式数据物理分离，本地用户可见、可导出、可手动纳入或丢弃；真实报告隔离数与清单。

---

## 13. 幂等台账清理器（Idempotency Ledger GC）

- 不保存原始敏感 payload，只存 command、canonical 指纹、scope/target、WriteReceipt 引用；
- 限制键长度/格式；按类型设保留期：草稿类短期可过期，治理/迁移/擦除类长期保留；
- 清理游标持久化、崩溃可恢复、总量上限与异常增长告警；
- **迁移进行中相关记录豁免清理**，不破坏可重试事务；
- 与 ErasureRequest 联动：含正文指纹的普通记录 D3b 必擦，仅留不可恢复内容的最小 tombstone
  （对齐 IDEMPOTENCY_LEDGER_RETENTION）。

---

## 14. 版本管理：导出格式版本 ≠ 内部存储 Schema 版本（P1）

- **内部存储 Schema 版本**（internal_schema_version）：描述文件事实源内部结构，迁移/启动引导据此校验；
- **导出格式版本**（export schema_version，当前 3：growth/workspace/governance 三分区）：描述导出包；
  importer 兼容 v1(raw_materials)/v2/v3，但**历史兼容包必须经转换器进入当前内部结构，不得直接当内部文件读取**；
- CutoverManifest、MigrationLedger、Provenance 记录的都是内部版本；转换器版本 transform_version 独立留痕。

---

## 15. 切换验收矩阵（证据以文件/崩溃演练为主，截图只验界面）

1. 分域条数对账（成长/工作空间/治理），差异全部归入 blocking/user-accepted/non-blocking；
2. 内容与关系抽样逐条比对，broken-link 全部 integrity_pending 且不被 AI 读取；
3. 事件：原物理顺序保留、legacy_index/legacy_event_id 旁存、live 无正文、正文在加密归档；
4. 对话/情境：计数、scope/current、provenance；
5. 草稿在维护态不丢不半条；
6. 模型配置三拆 + **历史明文 Key 清零守卫** + 导出无 Key + baseUrl 不入可分享导出；
7. **跨重启切换**：committed 后当前会话仍 maintenance、不接 file 写；新会话三证一致才进 file；
8. 崩溃注入：source_frozen 后、staging 中、manifest rename 前/后、重启前/后、新会话校验失败 → 续跑/recovery 行为确定；
9. file 模式不写业务 localStorage（哨兵键：不读不写不删）；
10. legacy 在只读保留期内原样存在、未被提前删除；
11. 全程唯一权威源，无双事实；
12. 坏数据/旧版本/部分损坏夹具：quarantine 与分级正确；
13. 目标非空 → target_not_empty 中止（不合并）；
14. 加密备份：可恢复、校验通过、**吊销 DEK 后不可恢复**、恢复路径带擦除凭证检查；
15. 回滚三情形（committed 前 / verified 后无新数据 / verified 后有新数据分叉）；
16. 泄漏扫描：日志/事件/回执/错误/诊断区之外无正文、无 Key、无完整 prompt。
截图仅用于：迁移预览、维护态、准入分级与冲突选择、quarantine、重启提示、回滚提示。

---

## 16. 修订后纵切顺序（复签后执行，每片独立验收、不合 master）

- **D2-0 真实资产审计 + 历史 Key 扫描 + 目标为空守卫**（只读）：核对补全 §2 矩阵；明文 Key 扫描与清零守卫雏形；确认正式 userData 目标为空判定。
- **D2-1 MigrationLedger + CutoverManifest + 严格状态转移**：状态机/expected_version/终态/幂等重入/中断恢复单测；Manifest 原子写+fsync+回读。
- **D2-2 维护态 + source freeze + 可信分块传输 + staging/quarantine**：多窗口停写确认、两次盘点、token 分块、未知字段隔离、Provenance。
- **D2-3 加密备份 + 恢复演练 + 备份密钥吊销接口（未来擦除）**：随机 DEK/AEAD/safeStorage 包装/SHA-256/恢复校验。
- **D2-4 验证准入 + 原子提交 CutoverManifest + 强制重启**：准入分级、三证生成、当前会话保持 maintenance、受控重启。
- **D2-5 新会话 cutover 验证 + legacy 只读保留 + 补偿式回滚**：启动引导三证校验、recovery、分叉提示。
- **D2-6 幂等台账 GC + 全矩阵总演练**：清理器、§15 全项、真机隔离 userData 走查。
- 全部通过并经一段真实自用只读保留期后，用户二次确认才清理 legacy，随后进入 D3a。

---

## 17. 对 v0.1 §11 六项决策的最终答复（更新）

1. **短暂只读维护态**：有条件确认——**提前到最终快照之前（source_frozen）**，并以**受控重启 + 新会话验证**完成切换，当前会话不在线改模式。
2. **view-cache 重建**：确认；**reminder-state**：先区分可重建展示态/冷却（重建）与用户主动关闭决定+期限（迁移）。
3. **模型配置三拆**：确认，且**历史明文 Key 必须在 D2 专项迁出→验证→提示轮换→清除 legacy 密钥字段→守卫证明清零**。
4. **同 ID 异内容**：修改——正式 cutover 默认**目标为空**；目标已有独立数据即 target_not_empty 中止；通用合并另立 Import/Merge 协议；冲突队列仅用于同次迁移重试/恢复。
5. **legacy 保留期**：确认保留到 D3b 验收；只能在切换验证与恢复演练完成后由**用户明确、二次确认**清理（破坏性操作）。
6. **v1/v2/v3 兼容**：确认，但**导出格式版本与内部存储 Schema 版本分开**；历史包经转换器进入当前内部结构，不直接当内部文件读取。
