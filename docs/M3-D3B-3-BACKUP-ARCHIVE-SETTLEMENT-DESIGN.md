# M3 D3b-3 切片设计：备份批量吊销与归档事务（BACKUP / ARCHIVE SETTLEMENT）

- 状态：**v0.2.2**（未跟踪，待签认；签认前不写任何运行时代码）
- 上游权威：`docs/M3-D3B-ERASURE-COORDINATOR-DESIGN.md` v0.2.1
- 前序封板：D3b-2 `d4bc4f9`（ErasureCoordinator prepare + committing 阶段 2–5，PASSED/FROZEN）
- 生产运行时：桌面文件端 `JsonFileStorage`（仅 `triple_authoritative`）；Memory 生产恒拒（仅测试 harness）；Browser 不执行（永不 triple）
- hardDelete：继续 BLOCKED 至 D3b-6 复签

## 0. 变更索引

### 0.1 v0.1 → v0.2（已收口）
阶段 6–8 分离；PlanBody 冻结身份；备份 clone→耐久写→swap；archive-keys v2 + settlement manifest；多文件归档事务与启动恢复顺序；hard_delete/global/scope 与双过滤器；quarantine/明文真实模型。

### 0.2 v0.2 → v0.2.1（已收口）
registry 专用 txn journal（rename 后 pending commit-forward）；archive committing 仅 commit-forward 与固定切换顺序；Receipt→manifest→当前 enc/keys 权威链；不可变 manifest + current pointer hash chain；settlement 唯一身份；quarantine 前后像与阶段结果制品承诺；active record 不带凭证；明文删除纳入 stage6 受控编排。

### 0.3 v0.2.1 → v0.2.2（本轮 5 个 P0）
| P0 | v0.2.1 问题 | v0.2.2 收口 |
| --- | --- | --- |
| P0-1 | registry journal 缺旧 SHA 与请求身份 | journal 增 **source_sha256、erasure_request_id、erasure_credential_id、execution_plan_commitment、transaction_id**；恢复同时核对 journal/stage/formal/PlanBody，身份不符零修改 recovery（§3.2） |
| P0-2 | "manifest 已落、pointer 未落"失去事务身份 | 新增独立 **`archive-txn/<txid>/transaction.json`**，绑定 phase/settlement/旧新 pointer/全部 stage·formal SHA；**pointer 切换为最终提交点**，描述文件最后清理（§6.2） |
| P0-3 | 二次 settlement 缺可寻址前驱与逐跳算法 | manifest 同时存 **previous_settlement_id + previous_settlement_commitment**；冻结逐跳算法（none 原样传递、revoke_whole 终态不得再 reseed、reseed 下跳 source=上跳 new）；**哈希域=解码后 ciphertext 字节**（§6.4） |
| P0-4 | quarantine expected-after 与随机密封矛盾 | 拆两承诺：**expected_after_records_commitment**（过滤后规范明文 records，prepare）与 **quarantine_file_sha256**（执行首次密封后产生，写 stage8 result）；rename 后开封重算 records commitment 识别完成，不重新随机密封（§8.1） |
| P0-5 | 明文删除 manifest 无可实现契约 | 冻结 per-request 固定文件 **`erasure-delete-manifests/<request_id>.json`**：strict Schema、身份绑定、locator 全集+before SHA、pending/deleted/already_absent 状态、耐久更新顺序、损坏/跨请求恢复、最终 commitment 写 stage6 result（§8.2） |

---

## 1. 定位与范围边界

D3b-2 完成 prepare（PlanBody 冻结候选定位符）与 committing 阶段 2–5。D3b-3 把擦除闭包延伸到**加密备份、激活归档、隔离区**三类离线副本，并让启动核验器正式识别吊销终态。

**本片完成 committed 阶段 6–8，阶段 8 `quarantine_cleaned` 封位后停止。**

**本片做**：备份崩溃安全批量吊销（含 registry 事务 journal）；明文/临时副本删除（阶段 6 受控编排 + per-request 删除 manifest）；归档全域双 DEK 同事务吊销；归档范围开封过滤、新 DEK 重密封（commit-forward、staged 收敛）；quarantine 子集整包耐久重密封或整包物理删除；启动核验识别 revoked 与 settlement 权威链；协调器 committed 阶段 6/7/8 接线；四路径恢复不复活。

**本片不做**：不密封 EvidenceBody、不签 Receipt、不置 completed、不做 subject/reason 自清理（D3b-4）；不接 UI/IPC（D3b-5）；不做 export_generated 正名；不放宽通用 FileTransaction 白名单；不动激活元组/账本身份/存储模式；不新增备份成员清单；不新增 quarantine 独立 DEK。

---

## 2. PlanBody 冻结身份扩展

prepare（门内、权威请求重读后）一次性冻结并密封；执行只消费、不重新扫描活体增减。

1. **`erasure_credential_id: UUID`（预分配、统一）**：备份与归档挂同一凭证；D3b-4 Evidence/Receipt 引用同一 ID；prepare 时生成冻结，不临时随机、不用 request_id 代替。
2. **`plaintext_temp_recovery_locators`**：`[{ kind:封闭枚举, rel:固定根白名单相对路径, before_sha256:Hex64, action:'delete' }]`；由可信扫描器枚举，无扫描器 → 该组不可用 fail-closed（禁空数组冒充）。
3. **`archive_plan`（per purpose，两 purpose 都有条目）**
   ```
   [{ purpose,
      action: 'revoke_whole'|'reseed_filtered'|'none',
      removed_event_ids: string[],
      removed_provenance_refs: number,
      old_key_id, old_ciphertext_sha256 }]
   ```
4. **唯一 settlement 身份**：`settlement_id: UUID`（预分配）与确定性 `transaction_id`；一次阶段 7 仅一个（§5.1）。
5. **`quarantine_plan`（含完整前后像，§8.1）**。
6. **阶段 6–8 严格结果结构（含制品承诺，§9.2）**。

> 执行期发现实际 registry/归档/quarantine 与冻结前像不一致（多/缺、哈希漂移）→ `ERR_ERASURE_SCOPE_DRIFT` / `ERR_ERASURE_EVIDENCE_MISMATCH`，阶段不封位、锁不解除。

---

## 3. 备份崩溃安全批量吊销

### 3.1 最保守选择（v1，承接 Q7）
- `covered_generation` 仅快照头世代、非成员证明；v1 不做 cutoff 推断。
- **计划快照中 active 备份全部吊销**（single/thread/global 同），以 PlanBody `candidate_backup_ids` 为准。
- journal prepared 后备份创建封锁（外发门 + 备份服务创建门），保证"计划快照 = 最终备份集合"。

### 3.2 registry 事务：专用 journal，clone → validate → durable commit → swap（P0-1）
**固定文件（备份目录，固定根）**
- formal：`backup-registry.json`
- stage：`backup-registry.stage`
- journal：`backup-registry.txn`，**完整身份字段**：
  ```
  { schema:'gp-backup-registry-txn-v1',
    transaction_id,
    phase:'prepared'|'committed',
    erasure_request_id,
    erasure_credential_id,
    execution_plan_commitment: Hex64,
    source_sha256: Hex64,    // 提交前 formal 旧字节 SHA
    expected_sha256: Hex64,  // 提交后 formal 新字节 SHA
    created_at }
  ```
  （registry 为 JSON，source/expected 为正式文件序列化字节 SHA。）

**提交流程**
1. 深克隆 live registry，全部改写只在克隆；
2. 整批严格校验（§3.3），序列化新内容算 expected；
3. 写 stage → fsync → 回读 stage SHA === expected；
4. 写 txn journal phase=prepared（含全部身份字段）→ fsync + fsync 目录；
5. **rename stage → formal → fsync 目录（唯一提交点）**；
6. 回读 formal 核 SHA === expected，fsync 目录；
7. journal 置 committed（或移除）→ fsync 目录；
8. 成功后才 swap live。

**崩溃/启动恢复（journal + stage + formal + PlanBody 四方核对）**
- 先核 journal 的 request_id/credential_id/execution_plan_commitment/transaction_id **与当前 PlanBody 完全一致**；任一不符（残留他请求 journal）→ **零修改 recovery + 锁**；
- journal 缺失：清孤儿 stage，formal 权威；
- journal=prepared：
  - formal SHA === expected（rename 已完成）→ **commit-forward**：补 fsync/置 committed，以 formal 采用新 live（禁用旧 live）；
  - formal SHA === journal.source_sha256 且 stage SHA === expected（rename 未发生）→ **回滚**：删 stage + journal，formal 零修改；
  - formal SHA 既非 source 也非 expected → indeterminate recovery + 锁；
- journal=committed：formal SHA === expected 则采用清 journal；不符 recovery。

> 口径：rename 前失败 = 磁盘/live 均不变；rename 后失败 = 明确 pending，只能 commit-forward，绝不用旧 live。

### 3.3 registry / record 严格 Schema（active/revoked 判别联合）
- BackupRecord 字段对齐真实代码：`backup_id`、`format_version`（=`gp-encrypted-backup-v1`）、`reason`、`created_at`、`migration_id`、`source_snapshot_id`、`covered_generation`、`content_sha256`、`content_bytes`、`dek_wrap_alg`、`wrapped_dek`、`status`、`revoked_at`、`retention`、`related_erasure_credentials`、`file`。
- **active 分支**：wrapped_dek 非空、revoked_at=null、**related_erasure_credentials 必须为空数组**；
- **revoked 分支**：wrapped_dek=null、status=key_revoked、revoked_at 合法 ISO、related_erasure_credentials 含本次 erasure_credential_id；
- registry 外层 `{schema, protector_alg, backups:{...}}` `.strict()`；外层键 === backup_id；固定根安全文件名 `<uuid>.gpbackup`；未知字段拒绝。

### 3.4 `batchRevokeForErasure(backupIds, credentialId, at)`
- 在克隆上对全部目标一次性：wrapped_dek=null、status=key_revoked、revoked_at=at、挂同一 credentialId（去重）；
- 全部定位改写 + 整批校验通过后，经 §3.2 事务单次耐久提交，成功 swap；
- 禁止循环旧 revokeBackupKey + attachErasureCredential（旧接口保留，D3b 主链不调用，静态门断言）。

**幂等续跑分类（每目标）**
- 已吊销挂同一凭证 → 本批完成（不写）；
- 已吊销无该凭证/挂他凭证 → ERR_ERASURE_CREDENTIAL；
- 仍 active → 纳入改写；
- record 缺失 → ERR_BACKUP_NOT_FOUND。
- 全完成 → 零写入、head 不推进；部分 active → 仅子集单次提交。

### 3.5 restore 自描述拒绝与主错误优先级
1. record related_erasure_credentials 非空 → **ERR_ERASURE_CREDENTIAL（主错误，最高）**；
2. 否则 status=key_revoked/无 wrapped_dek → ERR_BACKUP_KEY_REVOKED；
3. file 缺失 → ERR_BACKUP_FILE_MISSING；DEK 解包 → ERR_DEK_UNWRAP_FAILED；解密 → ERR_BACKUP_DECRYPT_FAILED；校验和 → ERR_BACKUP_CONTENT_MISMATCH。
- 正常吊销记录同时具凭证与 DEK 吊销，稳定只回 ERR_ERASURE_CREDENTIAL；调用者传入 erasedBackupIds 作额外对账（冲突 fail-closed），非唯一来源。
- 所有 revoked_at/事务时间由协调器注入，底层不取时钟；createBackup 同时受持久 erasure 门约束。

---

## 4. archive-keys v2 权威模型

### 4.1 archive-keys.json v2
```
{
  version: 2,
  current: {
    'gp-legacy-inline-archive': { key_id, status:'active'|'key_revoked', activation_id },
    'gp-migration-provenance' : { key_id, status:'active'|'key_revoked', activation_id },
  },
  entries: [
    { key_id, purpose, activation_id, alg, kek_ref,
      wrapped_dek: string|null,
      status:'active'|'key_revoked',
      created_at, revoked_at: string|null,
      settlement_id: string|null,
      related_erasure_credentials: string[] }, ...
  ],
}
```
**不变量（kernel 纯校验）**
- 每 purpose 恰一个 current 指针；current.key_id 在 entries 中存在且该 entry status 与指针一致；
- 每 purpose 至多一个 active entry；其余历史 entry 必须 revoked（wrapped_dek=null、revoked_at 合法、settlement_id 可解析）；
- 同 purpose 两个 active、current 指向缺失 entry 均拒绝。

### 4.2 v1 共存与一次性升级
- 激活后、首次 settlement 前：keys 仍 v1（两 active），verifyActivationTriple 按 v1 校验；
- 首次 settlement 提交时同事务升级 keys v2（原两 active 原样迁入设 current，再叠加吊销/重密封）；
- 是否存在未收敛 archive 事务（§6）决定加载器走 v2 收敛还是 v1 正常路径；
- ActivationReceipt 激活时 archive（旧 key_id/哈希）不回写；v2/settlement 为激活之后独立层。

---

## 5. 不可变 ArchiveSettlementManifest + current pointer

### 5.1 唯一 settlement 身份
- **一次阶段 7 仅一个 settlement_id、一个 transaction_id**；
- manifest.actions **恰好对应 PlanBody.archive_plan 中所有 action≠none 的 purpose**，按 ARCHIVE_PURPOSES 固定顺序，无缺失/重复/额外；
- 每 purpose old/new key、旧新哈希、removed commitment 逐项对应；
- hard_delete 双吊销（两个 revoke_whole）必须属于同一 settlement。

### 5.2 不可变清单、指针与事务描述文件
- **不可变**：`archive-settlements/<settlement_id>.json`（永不改写）；
- **固定 current pointer**：`archive-settlement-current.json`
  ```
  { schema:'gp-archive-settlement-current-v1',
    current_settlement_id: UUID,
    current_commitment: Hex64,
    previous_settlement_id: UUID | null,
    previous_settlement_commitment: Hex64 | null,
    updated_at }
  ```
- **事务描述文件**：`archive-txn/<transaction_id>/transaction.json`（§6.2），在 pointer 成功切换并 fsync 后才随 txn 目录最后清理；
- 工作 stage：`archive-txn/<transaction_id>/`（`<purpose>.enc.stage`、`archive-keys.stage`、`settlement.stage`、`transaction.json`）。

### 5.3 manifest 主体（含可寻址前驱）
```
{
  schema:'gp-archive-settlement-manifest-v1',
  settlement_id: UUID,
  previous_settlement_id: UUID | null,
  previous_settlement_commitment: Hex64 | null,
  activation_id, erasure_request_id, erasure_credential_id,
  execution_plan_commitment: Hex64,
  source_cas: {
    archive_keys_sha256: Hex64,
    enc_ciphertext_sha256: { [purpose]: Hex64 },
  },
  actions: [{
    purpose,
    kind:'revoke_whole'|'reseed_filtered',
    old_key_id,
    new_key_id: string|null,
    old_ciphertext_sha256,
    new_ciphertext_sha256: string|null,
    removed_event_ids_commitment: Hex64,
    removed_count: NonNegInt,
  }],
  transaction_id,
  phase:'prepared'|'committing'|'committed',
  created_at, updated_at,
}
```
- 锚定：journal 期由 PlanBody + manifest（settlement_id 双向一致）；D3b-4 后由永久 ErasureReceipt 非内容 commitment 锚定；
- manifest 与 PlanBody 的 credential_id、execution_plan_commitment、old/new key/哈希逐项一致，否则 fail-closed；
- 时间全部协调器注入；禁止"结构自洽但无权威承诺"的新密文。

---

## 6. 多文件归档事务：commit-forward、描述文件与逐跳权威链

### 6.1 固定布局与白名单
- txn 目录 `archive-txn/<transaction_id>/`，固定名 `<purpose>.enc.stage`、`archive-keys.stage`、`settlement.stage`、`transaction.json`；
- 白名单封闭；路径逃逸、未知文件、写删交集拒绝；transaction_id 确定性派生（崩溃可复现）。

### 6.2 状态机、事务描述文件与最终提交点（P0-2）
`transaction.json`（随事务存活，绑定全部身份与 SHA）：
```
{ schema:'gp-archive-txn-v1',
  transaction_id,
  phase:'prepared'|'committing'|'committed',
  settlement_id,
  erasure_request_id, erasure_credential_id, execution_plan_commitment,
  old_pointer: { current_settlement_id, current_commitment } | null,
  new_pointer: { current_settlement_id, current_commitment,
                 previous_settlement_id, previous_settlement_commitment },
  stage_sha: { [stage_name]: Hex64 },
  formal_sha: { enc_ciphertext:{[purpose]:Hex64}, archive_keys:Hex64 },
  created_at, updated_at }
```
- **prepared（可撤销）**：开封 → 过滤 → 新 DEK/IV 写 stage → 全部 stage fsync + 回读；撤销先撤标记再清 stage；
- **pre-commit guard（进入 committing 前）**：重核 source_cas 与新产物旧状态；通过才翻转 committing；
- **committing/committed：仅 commit-forward，禁止 phase 回退**；固定切换顺序：
  1. reseed purpose：rename `<purpose>.enc.stage` → 正式 `<purpose>.enc`（revoke_whole purpose 不动 enc）；
  2. rename `archive-keys.stage` → 正式 `archive-keys.json`（v2）；
  3. 物化不可变 `archive-settlements/<id>.json`（committed）；
  4. **更新 current pointer（最终提交点）→ fsync**；
  5. pointer 成功后清理 txn 目录（transaction.json 最后）。
- "manifest 已落、pointer 未落"崩溃：transaction.json 仍在 → 据其**只补 pointer**（新 manifest 不是孤儿，不扫描猜解）；
- 任一步无法继续 → recovery_required + 锁，resume commit-forward。

### 6.3 崩溃窗口与 staged 复用
- 各崩溃点续跑复用同一 staged DEK/IV/密文，不重随机；
- enc 已切 keys 未切、keys 后 manifest 未落、manifest 后 pointer 未落，均由 transaction.json 定位并 commit-forward 收敛。

### 6.4 启动恢复顺序与逐跳权威链（P0-3）
启动时在 **verifyActivationTriple 之前**：
1. 扫描 `archive-txn/`，若有 transaction.json：全量只读解析 → 按 §6.2 commit-forward 收敛（含补 pointer）；
2. 收敛后从 **current pointer 出发，沿 `previous_settlement_id` 回溯**（可直接寻址，不扫目录）到首个（previous=null，锚定 Receipt），再正向逐跳核验。

**哈希域（统一）**：归档 ciphertext 哈希一律为 **base64 解码后的 GCM ciphertext 字节 SHA-256**（与 ActivationReceipt.archive、verifyArchiveIntegrity 一致），**不是整个 .enc 文件字节哈希**；IV/tag/alg/key_id 为独立字段。

**逐跳状态向量（per purpose：{key_id, ciphertext_sha256, status}）**
- 跳 0（激活）：取 Receipt.archive.<purpose>（key_id/sha，active）；
- 每跳（按链序的 settlement）：
  - action=**none**：该 purpose 状态**原样传递**；
  - action=**revoke_whole**：enc 未动（sha 不变），status → key_revoked；**终态：后续 settlement 不得再对该 purpose reseed**（出现即拒绝）；
  - action=**reseed_filtered**：该跳 **source（old key_id/old sha）必须等于上一跳状态**，然后状态 → new key_id/new sha/active；
- 终态计算结果必须 === 当前 keys.current 指针 + 当前 enc 解码 ciphertext 字节 SHA；
- 混合 active/revoked 仅当 committed manifest actions 精确授权才合法；
- 任一环不符（链断裂、source≠上跳 new、对已 revoked purpose reseed、pointer/manifest/current 不一致）→ recovery_required + 锁。

---

## 7. hard_delete / global / scope 区分与双过滤器

### 7.1 整 purpose 吊销条件
- **hard_delete=true**：两 purpose 全部 revoke_whole（同事务、同 settlement）；
- **global/普通 scope**：仅当证明某 purpose 全部内容在 scope 才 revoke_whole；否则 reseed_filtered；
- global 遵守 cutoff、类别可能子集：不擦 cutoff 后数据、未选类别、非本请求治理历史；
- 无法证明成员资格、结构未知 → blocking。

### 7.2 两个严格过滤器
- **inline archive**：按冻结 removed_event_ids + cutoff 过滤，新 DEK 重密封；
- **provenance**：按 target_event_id 与 inline 结果同步删映射；
- 未知结构、重复映射、成员不可证、两过滤器结果不一致 → blocking、零落位。

### 7.3 全域双 DEK 同事务吊销（hard_delete）
- keys v2 两 entry 同时 key_revoked、wrapped_dek=null、挂同一 erasure_credential_id、revoked_at=at；两 enc 保留；
- 全有或全无、同 settlement；单 entry 半成品 commit-forward 收敛双吊销，否则 recovery。

### 7.4 吊销不可开封
- revoked purpose 经 openOne/openArchiveBundle/迁移恢复导出全部稳定失败（永久关闭）；
- reseed purpose 恢复导出只得过滤后内容；旧 DEK 解不开旧密文。

---

## 8. quarantine 与明文删除的真实模型

### 8.1 quarantine（无独立 DEK；双承诺，P0-4）
PlanBody `quarantine_plan` 冻结：
- `quarantine_before_file_sha256`（开封前文件 SHA，仅前像）、`record_total`、**完整 records commitment**（全部记录规范化明文哈希）；
- per-locator disposition：retain/delete_record/delete_whole；
- **`expected_after_records_commitment`**：prepare 按过滤后规范化**明文 records** 计算（密封含随机性，故不预算最终文件 SHA）；
- delete_whole：全部记录均在范围证明 + absence marker。

执行（子集）：
1. 严格开封 → 按冻结 locator 过滤；
2. 密封输出写固定 stage `quarantine.stage` → fsync/回读；
3. rename stage → 正式 quarantine.json（提交点）→ fsync 目录；
4. **开封正式文件并重算 records commitment，须 === expected_after_records_commitment**，据此识别完成；
5. **`quarantine_file_sha256`（实际密封文件，执行期产生）写入 stage8 result**；
- 崩溃恢复：rename 前 stage 可重建（不影响正式）；**rename 后只能开封正式文件按 records commitment 采用，不得重新随机密封/重命名导致身份漂移**；rename 后回读/fsync 失败按 pending commit-forward；
- 整包/hard_delete：**物理删除 quarantine.json**（幂等），不谎称密钥吊销；独立 DEK 格式后置；
- 关联不可确定且非 hard_delete → ERR_ERASURE_GROUP_UNAVAILABLE；quarantine 独占阶段 8。

### 8.2 明文删除：per-request 删除 manifest（P0-5）
固定文件 **`erasure-delete-manifests/<request_id>.json`**，strict Schema：
```
{ schema:'gp-erasure-delete-manifest-v1',
  erasure_request_id,
  erasure_credential_id,
  execution_plan_commitment: Hex64,
  locators: [{ kind, rel, before_sha256: Hex64,
               state:'pending'|'deleted'|'already_absent' }],
  phase:'prepared'|'committed',
  created_at, updated_at }
```
- 由阶段 6 `batchRevokeBackups` 受控编排（持 stage6 票据）；locator 全集与 §2 冻结一致、固定根白名单；
- **耐久更新顺序**：每推进一项状态，写 manifest stage → fsync → rename → fsync 目录；逐文件幂等删除；
- 收敛判据：全部 locators ∈ {deleted, already_absent} → manifest 置 committed，**最终 manifest commitment 写入 stage6 result**；多文件部分删除不称单次原子；
- 恢复：manifest 损坏/未知条目/跨请求残留（request/credential 与 PlanBody 不符）→ recovery fail-closed；resume 据 pending 状态续删；
- 生命周期：manifest **per-request 保留**（治理制品，仅路径/哈希、无目标正文），stage6 result 引用其 commitment；D3b-4 决定是否纳入 Evidence；
- 平台边界：桌面不删 Browser localStorage gp:backup-*（Web 永不执行 D3b），桌面标 N/A。

---

## 9. 协调器 committed 接线、票据与阶段结果

### 9.1 逐阶段端口（不退回 phase 粗粒度）
- 阶段 6 `backups_settled`：`batchRevokeBackups`（含**明文删除 + 删除 manifest** 编排）、`writeErasureJournal`；
- 阶段 7 `archives_settled`：`settleLegacyArchives`、`writeErasureJournal`；
- 阶段 8 `quarantine_cleaned`：`cleanQuarantine`、`writeErasureJournal`。
- committed 票据不可序列化、不可伪造；存储端同时核对票据身份、journal request_id、phase=committed、currentStage、端口在该 stage 清单；
- 跨阶段挪用、伪造/错误 MAC、无票、重启后旧票拒绝；committed 不能 abort（仅 resume/repair）。

### 9.2 阶段 6–8 严格 result（含可核验制品承诺）
- **stage6**：`{ backup_registry_committed_sha256, revoked_backup_ids, revoked_count, credential_id, delete_manifest_commitment, plaintext_deleted_count, active_remaining }`；
- **stage7**：`{ settlement_id, settlement_manifest_sha256, per_purpose:[{purpose, kind, old_key_id, new_key_id, new_ciphertext_sha256, removed_count}], double_revoked }`；
- **stage8**：`{ records_removed, whole_deleted, resealed, quarantine_file_sha256 | quarantine_absence_marker, remaining_count }`。
- 键集合冻结；执行填值后随 PlanBody 重密封（双槽、承诺沿用 D3b-2）；D3b-4 凭制品承诺核对。

### 9.3 committed 切换精确顺序
1. 阶段 5 PlanBody 已封位；
2. journal CAS committing → committed；
3. 维护绑定跨 phase CAS（phase=committed、currentStage=backups_settled）；
4. 签阶段 6 票据；
5. 阶段 6→7→8 相邻推进（旧 stage/承诺 CAS、A/B 槽切换）；跨级/回退/原槽重用拒绝。
- 重启凭 journal + PlanBody（+ transaction.json/current pointer/manifest/删除 manifest）重分类重签票；
- 阶段 8 封位即停：请求仍 processing，锁/外发封锁继续，不进入 D3b-4。

---

## 10. 失败语义与崩溃恢复矩阵

- **v1 不签 partially_completed**：任一已选可控组仍可能恢复目标 → 请求保持 **processing + execution_state=recovery_required + 全局维护锁**，只能 resume（registry/archive 为 commit-forward）；确认无法收敛才 failed；不解锁、不开放外发。
- 系统外手动副本属能力边界声明，不是 partial。
- 关键崩溃窗口（同实例 + 重启双视角）：
  1. registry：rename 前（零修改回滚）/ rename 后 journal 未清（commit-forward 采用新 live）；
  2. 归档全域：keys v2 构造后/落盘前后 → 无双吊销外稳态；
  3. 归档范围：enc 切后 keys 未切、keys 后 manifest 未落、manifest 后 pointer 未落 → transaction.json 定位 commit-forward；旧 DEK 必吊销；
  4. quarantine/明文：密封 rename 前后、整包删除、删除 manifest 各点 → 按 records commitment/manifest 状态续跑；
  5. 阶段位推进但 PlanBody 重密封前崩溃 → resume 不重复吊销/删除、身份不漂移。

---

## 11. 切片步骤（一片一验收）

| 步骤 | 内容 | 边界 |
| --- | --- | --- |
| 3-3-0 | kernel 纯函数/Schema：keys v2、不可变 manifest + pointer + transaction.json Schema、previous id 链、per-purpose revoked、备份 registry active/revoked 联合与 txn journal 分类、删除 manifest Schema、stage6–8 result | 零 IO |
| 3-3-1 | 备份：registry txn journal 耐久事务、batchRevokeForErasure、删除 manifest 驱动的明文删除、创建门、restore 自描述与错误优先级 | 备份模块 |
| 3-3-2 | 归档：全域双 DEK 同事务吊销；范围 reseed（commit-forward、staged 收敛、旧 DEK 同事务吊销）；keys v1→v2；不可变 manifest/pointer + transaction.json | 归档模块 |
| 3-3-3 | quarantine：开封过滤整包耐久重密封 / 整包物理删除（双承诺） | quarantine |
| 3-3-4 | 启动：archive txn commit-forward（置于 activation 三证之前）+ 逐跳权威链 + revoked 接线 | 启动路径 |
| 3-3-5 | 协调器：committed 切换、阶段 6/7/8 执行器、committed 票据与相邻推进 | 协调器 |
| 3-3-6 | verify-m3-d3b-3.cjs 全矩阵 + 四路径不复活 + 全量回归/bundle/tsc + HANDOVER + 单独提交停验 | 封板提交 |

---

## 12. 验收矩阵（硬测试，隔离 tmp，verify 驱动）

1. **registry journal 身份**：journal 含 source/expected SHA、request/credential/execution commitment/txid；残留他请求 journal（身份与 PlanBody 不符）→ 零修改 recovery。
2. **registry rename 前失败**：stage/journal 已写、rename 未发生（含 fsync/IO EIO）→ formal/live 逐字节不变，重启回滚清理。
3. **registry rename 后 pending**：formal SHA=expected、journal 未清 → 同实例/重启 commit-forward 采用新 live（禁旧 live）；formal SHA 非 source 非 expected → recovery+锁。
4. **批量吊销单次提交**：N active 落盘后全 revoked、wrapped_dek=null、挂同一凭证；幂等：全完成零写入、部分 active 仅子集、他凭证 ERR_ERASURE_CREDENTIAL、缺 record ERR_BACKUP_NOT_FOUND。
5. **清单漂移**：实际 active 与 candidate ids 多/缺 → ERR_ERASURE_SCOPE_DRIFT，逐字节不变。
6. **restore**：record 自带凭证（不传 erasedBackupIds）→ ERR_ERASURE_CREDENTIAL；仅 DEK 吊销 → ERR_BACKUP_KEY_REVOKED；并存稳定只回主错误。
7. **active 不带凭证**：active record 出现非空 related_erasure_credentials → Schema 拒绝。
8. **全域双吊销**：两 entry 同时 revoked、enc 保留、同 settlement；单 entry 半成品 commit-forward 收敛，否则 recovery。
9. **archive 事务描述文件**：manifest 已落、pointer 未落时崩溃 → transaction.json 在，重启只补 pointer 并最后清 txn；新 manifest 不被当孤儿、不扫描猜解；描述文件提前缺失 → recovery。
10. **reseed commit-forward**：committing 后回退请求拒绝（ERR_ERASURE_PHASE）；enc 已切 keys 未切、keys 后 manifest 未落 → 按 transaction.json 补完；复用同一 DEK/IV；旧 DEK 必吊销。
11. **固定切换顺序**：enc → keys v2 → manifest → pointer（最终提交点）；pointer 未写前不形成 committed 稳态。
12. **哈希域**：断言所有归档哈希取自解码后 ciphertext 字节（构造整文件字节哈希不匹配被拒），与 Receipt 算法一致。
13. **逐跳-none/终态**：none purpose key/hash 原样传递；revoke_whole 后后续 settlement 对该 purpose reseed → 拒绝。
14. **逐跳-reseed 衔接**：reseed 下跳 source 必须等于上跳 new（构造 source≠prev new → recovery）；终态 === keys.current + 当前 enc 哈希。
15. **可寻址前驱/链断裂**：pointer 沿 previous_settlement_id 回溯；previous id 缺失/错配、commitment 不符、链断裂 → recovery。
16. **唯一 settlement 身份**：actions 恰对应非 none purpose、固定顺序、无缺/重/额外；hard_delete 双吊销同 settlement。
17. **双过滤器/范围**：inline event IDs+cutoff、provenance target_event_id 同步；未知/重复/不可证/不一致 blocking；hard_delete/global/scope 整吊销条件正确，global 守 cutoff。
18. **quarantine 双承诺**：records commitment 与 expected_after_records_commitment 核对；rename 后开封按 records commitment 采用，不重新随机密封；执行前增删替换记录 → 拒绝；quarantine_file_sha256 仅入 stage8 result。
19. **quarantine 执行**：子集整包耐久重密封匹配 after records commitment；整包物理删除（无伪 DEK 吊销）；关联不可确定非 hard_delete → ERR_ERASURE_GROUP_UNAVAILABLE。
20. **删除 manifest 契约**：仅 stage6 票据经 batchRevokeBackups 操作；locator 全集+before SHA、状态 pending/deleted/already_absent、耐久更新；损坏/未知/跨请求残留 recovery；全收敛后 commitment 写 stage6 result；manifest per-request 保留。
21. **明文删除受控/平台边界**：无票/他阶段/裸 CJS 删除拒绝；部分删除续跑；动态/逃逸路径拒绝；桌面不删 Browser gp:backup-*（N/A）。
22. **committed 票据/失败语义**：跨阶段端口、伪造/无票/旧票、committed abort 全拒绝；未收敛 → processing+recovery_required+锁，无 partially_completed/解锁/外发。
23. **四路径不复活**：portable/full_audit/备份恢复/归档恢复对在范围目标不复活（字节哨兵 + 投影断言）。
24. **静态/回归/零写入口径**：不循环旧两次接口、不写 Evidence/Receipt/completed、无新增 IPC/preload/renderer；全量 vitest、kernel/web 双 tsc、既有 verify-m3 全绿；bundle 双跑零漂移；行尾纪律不变（新增源/脚本纯 LF，无整文件翻转）；拒绝类以逐文件 SHA-256 + 文件名快照（禁"文件大小相同"）；HANDOVER fatal UTF-8、无 BOM。

---

## 13. 不做什么（显式）

- 不密封 EvidenceBody、不签 Receipt、不置 completed、不做 subject/reason 自清理（D3b-4）；
- 不接 UI/IPC/可信发送者（D3b-5）；
- 不做 export_generated 正名；
- 不实现备份成员清单/按 cutoff 收窄、不做备份密文过滤恢复；
- 不新增 quarantine 独立 DEK（整包物理删除实现）；
- 不放宽通用 FileTransaction、不动 txn 白名单；
- hardDelete 继续 BLOCKED 至 D3b-6。
