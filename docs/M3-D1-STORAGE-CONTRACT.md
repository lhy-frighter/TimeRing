# M3 · D1 统一存储语义契约（接线前冻结）

> 对应 M3-PLAN v2 §4 适配器差异与用户复签要求：**先冻结独立存储契约，再接主进程命令管线**；不在两个现有适配器里二选一。
> 本契约是 `StorageAdapter` 之上的**统一语义**，Browser（Web/localStorage）与 File（Electron 主进程/JsonFile）两端口都必须满足；D1 起新增测试逐条锁定。
> 稳定错误码与持久化回执是"界面已更新 ≠ 已安全落盘"第一原则的落地基础。

## 1. 身份与排序
1. **稳定序列号**：每个对象与事件除 id 外，维护单调递增的 `seq`（由单写者分配），**列表排序一律按 seq 稳定排序，不依赖时间戳**（同毫秒也确定）；created_at 只作记录、不作排序依据。
2. **event id 全局唯一**；对象 id 全局唯一。id 用 UUID，不由文件路径推导（文件路径永不是永久 ID）。
3. 存储层不做隐式业务排序之外的"按 created_at 倒序"，消除 Browser/JsonFile 当前排序分叉。

## 2. 写入语义（对象）
| 情形 | 统一行为 | 错误码 |
|---|---|---|
| insert：同 id、内容**完全相同** | **幂等成功**（不新增、不报错、不产生重复事件） | — |
| insert：同 id、内容**不同** | **冲突错误，禁止静默覆盖** | `ERR_ID_CONFLICT` |
| insert：新 id | 写入，分配 seq，成功 | — |
| update：对象不存在 | 明确失败 | `ERR_NOT_FOUND` |
| update：携带的 generation/base-seq 过期 | 明确失败，不覆盖新数据 | `ERR_VERSION_CONFLICT` |
| update：当前态与入参一致 | 幂等无变化（不制造更新事件） | — |
| deletePermanent：不存在 | 幂等成功还是 NOT_FOUND——**定为幂等成功**（删除的最终态一致），但返回 `alreadyAbsent:true` 供上层记账 | — |

## 3. 写入语义（事件账本，append-only）
| 情形 | 统一行为 | 错误码 |
|---|---|---|
| 同 `idempotency_key` 重复追加 | **只产生一条事件**：返回既有事件（幂等成功），不重复 append | — |
| 无幂等键但 event.id 已存在 | 幂等返回既有事件 | — |
| 账本只追加、不改写、不物理删除正文（擦除走 D3a/D3b 双体墓碑，另立契约） | — | — |
| 事件 seq 由单写者按追加顺序分配，保证回放顺序确定 | — | — |

## 4. 并发与版本（generation）
- 主进程是**唯一写入者**，写入进入**串行队列**，严格按入队顺序处理，杜绝交错写。
- 每次成功持久化推进 **generation**（单调），随持久化回执返回；渲染端读模型携带其基线 generation，写入命令带该基线，过期即 `ERR_VERSION_CONFLICT`，由上层决定重读/合并/提示，**绝不静默覆盖**。
- Web localStorage 端没有并发进程，也要实现同一套 generation 字段与冲突判定（单进程下恒为最新），保证两端口语义一致、可测试。

## 5. 持久化回执（Durability Receipt）
每次权威写入成功必须返回：
```ts
interface DurabilityReceipt {
  ok: true;
  commit_id: string;       // 本次提交唯一标识
  generation: number;     // 提交后的最新 generation
  seq: number;            // 对象/事件的稳定序列号
  checksum: string;       // 落盘内容校验和（主进程文件端必填；localStorage 端同算法计算以便对账）
  persisted_at: string;   // ISO(结尾 Z)
  scope: 'localStorage' | 'file';
}
```
- **界面只有收到该回执才允许把对应项标记为"已保存"**；此前显示"保存中"；失败显示可重试错误，不显示已保存。
- 文件端落盘采用：写临时文件（`*.tmp`）→ 校验和核对 → 原子 rename 替换；崩溃恢复只认最后一个完整（校验和通过）版本，半截 tmp 不被读取。

## 6. 稳定错误码总表
`ERR_ID_CONFLICT` / `ERR_NOT_FOUND` / `ERR_VERSION_CONFLICT` / `ERR_INVALID_STATE`（领域状态机拒绝，如非 active 承诺不可编辑/撤回；2026-09-05 第四纵切新增）/ `ERR_CHECKSUM` / `ERR_WRITE_FAILED` / `ERR_STORAGE_CORRUPT` / `ERR_PAYLOAD_TOO_LARGE` / `ERR_UNTRUSTED_SENDER`。错误一律带 code + message，不靠异常文案判断分支。

## 7. 读取与坏数据
- 旧状态归一（normalizeLegacyObject）统一在**水合/载入时做一次**，不在每次 get 重复执行。
- 关键桶（对象/账本/治理）损坏抛 `ERR_STORAGE_CORRUPT` 并可识别、引导从备份/导出恢复；派生缓存损坏降级为空并可重建。
- 兼容读取 v1 裸格式与文件端 `{version,data}`、本地端 `{v:2,data}` 两种包装，对内统一为同一内存模型。

## 8. 擦除与删除的边界（本契约只定存储动作，擦除策略归 D3b）
- `deleteObjectPermanent` 只删对象当前态；**事件账本不被物理改写**，可擦除正文走 D3a 双体、D3b 墓碑。
- 任何删除/擦除同样走串行队列 + 回执，删除与普通写入遵守同一套 generation/幂等/校验规则。

## 9. 第一条纵向命令（D1 起手）
选择 **"追加一条治理事件"（appendGovernanceEvent）** 作为打通管线的第一条命令，因为它一次性验证：主进程单写者、串行顺序、幂等键、seq 稳定排序、临时文件+校验和+原子替换、持久化回执、杀进程重启恢复。纯 UI 偏好写入不足以证明关键数据管线，故不用它起手。

## 10. 契约验收（D1 完成标准的一部分）
- 针对第 2/3/4/5/6 节每一行写单测，Browser 与 File 两端口**同一组契约测试**参数化跑通；
- 真实 Electron：追加治理事件→杀进程→重开，事件在、顺序对、只一条；制造半截 tmp 文件验证不被读取、回落到上一完整版本；
- 重复提交同幂等键只产生一条；旧 generation 写入返回 VERSION_CONFLICT；
- 写入失败路径界面停在"保存中/失败"，不出现"已保存"假象。

## 11. D1 加固补丁（第一纵切评审后定稿，优先级高于上文同名表述）
1. **幂等键必须连同命令与内容判定**：同 idempotency_key + 同领域命令名 + 同 canonical 指纹，才回第一次的**原始回执**（changed:false、沿用原 commit_id/generation/persisted_at）；同键但命令不同或内容不同，返回 **ERR_IDEMPOTENCY_CONFLICT**，不推进 generation、不产生第二条记录。幂等台账（键→{command,fingerprint,receipt}）随 storage-meta 落盘，重启可重放。指纹在**领域命令层按调用方原始输入**计算，不含主进程补的 effective_at 等易变字段。
2. **IPC 只暴露领域命令，不暴露通用 CRUD**：渲染端不能调用 insert/update/delete/appendEvent；当前白名单仅 **RecordGovernanceDecision**，后续按 CreateAction/UpdateCommitment 等逐类增加。主进程在一个提交内原子产生事件与状态变化，杜绝对象/事件半成功。
3. **校验和分级**：正式 WriteReceipt.checksum = canonical 序列化后的 **SHA-256**（前缀 sha256:，纯 TS 同步实现，三后端同构）；FNV-1a 降级为 **fast_fingerprint**（前缀 fnv1a:），只做快速变化比较，不承担完整性/迁移/防篡改；防篡改场景（账本摘要、删除凭证）后续用 HMAC-SHA-256。回执同时携带两者。
4. **治理事件结构化（判别联合，拒绝任意 JSON）**：payload 必须是 data_consent / memory_policy / exit_choice / erasure_receipt 之一，且带 governance_kind、subject_ref、scope_ref、decision、effective_at/expires_at/revoked_at、policy_version、context_receipt_ref、sensitivity；校验不过不产生事件、不推进 generation（schema/governance.ts）。
5. **落盘时序**：写 tmp→flush/close→回读校验→原子 rename→重新确认 generation，才返回回执。
6. **vendor bundle 防漂移**：electron/vendor/kernel-main.cjs 为**入库生成物**，关闭 sourcemap（不泄漏本机路径），scripts/verify-kernel-main.cjs 重建到临时文件逐字节比对须零 diff，并扫描确认未混入浏览器/内存后端、测试代码、本机绝对路径；来源指纹见 kernel-main.manifest.json。
7. **加固验收补充**：同键异内容/异命令冲突且 generation 不增、字段序不同但 canonical 相等仍幂等、重启重放回原回执、损坏关键文件 ERR_STORAGE_CORRUPT、并发 N 条严格串行 generation 恰好 +N、stale generation 拒绝、通用 CRUD 与未知命令拒绝（scripts/verify-d1-electron.cjs 全部断言）。



## 12. 第二纵切补丁（CreateAction + 多文件事务，优先级高于上文同名表述）

1. **领域命令原子提交 commitDomain**：渲染端不得逐条 insertObject/appendEvent（会造成对象/事件半成功）；一条领域命令涉及的对象、事件、meta 必须经 `commitDomain({command,idempotencyKey,fingerprint,baseGeneration,upsertObjects,appendEvents})` 在**一个事务**内提交，且**整条命令只推进一次 generation**。返回 {receipt, objects, events}，幂等命中时 objects/events 为空、receipt.existing=true 并回第一次原始回执。
2. **多文件事务（方案 A，详见 M3-D1-TRANSACTION.md）**：文件后端经 journal（prepared→committing→committed）+ 每文件 *.stage 与期望 SHA-256 收敛实现"要么都改、要么都不改"；prepared 崩溃回滚、committing 崩溃启动续完、stage/journal 损坏抛 ERR_STORAGE_CORRUPT 不猜。内存后端同步原子；浏览器 localStorage 后端在单 JS tick 内连续写多键（单线程无交错，但非断电原子，权威数据以桌面文件端为准）。
3. **canonical v1 的循环判定**：只把"当前祖先路径上的重复出现"判为循环引用并抛错；同一对象被不同分支共享（DAG，例如 created 事件 payload 内嵌该对象、同时对象又在 upsertObjects 中）是合法结构，必须可重复序列化，不得误判。
4. **擦除回执不是用户治理决定**：RecordGovernanceDecision 判别联合只含 data_consent/memory_policy/exit_choice；erasure_receipt 只能由未来主进程 EraseContent 协调器在真实擦除并验证后由系统签发（独立 ErasureReceiptSchema、actor/source=system），preload/renderer 无创建成功擦除回执的能力。
5. **敏感等级由主进程生效**：调用方只给 declared_sensitivity；主进程按数据类别计算 effective_sensitivity（只能升不能降）并记录 classification_reason。
6. **第二纵切验收**：storage-transaction.test.ts 崩溃矩阵 + 三后端 commitDomain 语义一致、receipt-canonical.test.ts（SHA 已知向量/canonical 边界/DAG/buildCreateAction）、scripts/verify-d1-createaction.cjs 端到端 8 断言全部通过，方可宣称"一条领域命令原子产生对象和事件"。
