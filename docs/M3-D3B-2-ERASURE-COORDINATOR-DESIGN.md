# M3·D3b-2 ErasureCoordinator 协调器设计（切片级，v0.2.3）

> 状态：**v0.2.3，已签认（方案 A），可按 §9 编码**。本文件在签认前保持未跟踪（不 git add）。
> 上游权威：`docs/M3-D3B-ERASURE-COORDINATOR-DESIGN.md` v0.2.1（APPROVED/FROZEN，ab376a1）。
> 本文只细化总体设计 §6（协调器）与 §9 切片表中 **D3b-2** 一行；与总体设计冲突时以总体设计为准，
> 发现冲突走总体设计修订，不在本文私自放宽。
> 已封板前置：D3b-0（f3eff16，纯函数/Schema/HMAC/票据/闭包/恢复矩阵）、D3b-1（940d07d，
> 对象物理擦除端口 + 入向引用同事务清洗 + `erasure_references_unlinked` 完成凭证）。
>
> 版本沿革：v0.1 初稿 → v0.2 收口 7 P0（双槽/abort/stage_result/静默点/承诺分层/草稿归属/
> 执行版本）→ **v0.2.1 收口 6 个内部契约矛盾**：①GC 计数移出 stage_result、阶段 1 相位唯一化；
> ②审计事件 ID 全部 prepare 预分配；③三层承诺拆分（business/execution/body）；
> ④PREPARING 进程内门先于扫描并排空在途任务；⑤abort 中间态分类优先级先于三方一致性；
> ⑥草稿严格只读器/专用原子重写/双 mode 幂等。差异表见 §0.5。
> → **v0.2.2 极小收口 2 P0**：①初始槽 a 直接携带阶段 1 位图与结果（prepared_at），
> journal prepared 原子落位后阶段 1 才生效，不再需要第二次重密封；
> ②bootstrap 分类顺序修正：abort tuple（请求状态 CAS 是权威证据）先于缺件 preserve，
> 缺 key/缺槽在 abort tuple 下允许续完 abort，processing 同形态仍 preserve。差异表见 §0.6。
> → **v0.2.3 收口 1 个跨封板 P0（方案 A）**：PlanBody 密封按请求 `execution_version=n`，
> begin 把请求 CAS 为 n+1 但禁止二次密封，故把 PlanBody.execution_version 定义为本次执行
> 尝试的**基线版本 n**；journal 数据层新增不可变 `plan_body_baseline=n` 作为 openSlot AAD
> 版本唯一来源；prepared 下按 `body.version` 与 `request.version` 的关系拆为
> awaiting_begin / abort_tuple / preserve。差异表与版本数学见 §0.7。

---

## 0. 本片范围

### 0.1 本片做什么

D3b-2 把 D3b-0 的纯函数与 D3b-1 的存储原语接线成一个**可崩溃收敛的擦除协调器**（仅文件端、
仅 `triple_authoritative`）：

1. PlanBody 的 safeStorage 密封、A/B 双槽崩溃安全提交，与最小 erasure journal 的有序提交协议；
2. prepare 前置 PREPARING 进程内门（排空在途写/外发/备份/迁移后再冻结计划）；
3. 请求状态机推进（recorded → processing；prepared abort 回 recorded/withdrawn；
   可恢复故障 = processing + `execution_state='recovery_required'`；failed 终止语义）；
   请求带 `execution_version` 乐观版本，全部状态推进 CAS；
4. §6.3 九格恢复矩阵的启动 bootstrap（不自动续跑，显式 abort/resume），
   v0.2.x 新崩溃窗口全部映射进既有九格（只允许 sub_reason），不新增第十格；
5. 维护期**业务写 + 数据外发双封锁**（`ERR_ERASURE_IN_PROGRESS`）；
6. 不可伪造阶段身份票据接线：协调器签发前五重核对，票据绑定 execution/body 两层承诺；
7. 阶段 1–5 的编排接线：plan_committed、business_erased、events_redacted、
   commands_tombstoned、caches_and_derivatives_cleared；每阶段严格 stage_result；
8. Q9 命令键闭包与草稿闭包：v1 无法归属一律 blocking（保守全删/全墓碑留给 D3b-5 确认票据）。

### 0.2 本片不做什么（硬边界）

- **不做阶段 6–8**（backups_settled / archives_settled / quarantine_cleaned，D3b-3）；
- **不做阶段 9–11**（governance_self_cleaned / evidence_and_receipt_committed /
  journal 收敛解锁，D3b-4）；**本片终点请求停在 processing、journal=committing、
  维护锁保持，绝不签 completed、绝不生成 Receipt/EvidenceBody**；
- 不新增 renderer/preload/IPC 通道（无 `gp:data:execute-erasure`、无 `gp:data:erasure-status`
  对外通道；二次确认 UI 在 D3b-5）；协调器入口本片仅由隔离 userData 的 verify 脚本驱动；
- 不实现 Browser/Web 擦除（Web 激活与密钥方案立法前，BrowserStorage 永不 triple、永不擦除）；
- MemoryStorage 生产构造器继续恒拒 triple/擦除，仅允许测试 harness 注入；
- 不碰 D2 finalize、不碰激活协调器、不改通用 FileTransaction 白名单与 txn/ 非激活行为；
- hardDelete 全程 **BLOCKED**（D3b-6 复签是唯一合法解封路径）；
- 不做 time_range 真实执行（v1 只登记）；不做 export_generated 正名（移出 D3b）。

### 0.3 平台门

| 后端 | 本片能力 |
| --- | --- |
| JsonFileStorage（Electron 文件端，triple_authoritative） | 唯一生产实现 |
| MemoryStorage | 生产恒拒；仅测试 harness/factory 注入纯事务变换，不加生产开关 |
| BrowserStorage | 不实现：无 journal/PlanBody 密封端口、无擦除接线，静态断言兜底 |

非 triple 文件库登记请求时维持 D1 语义：`request_status=recorded` +
`execution_availability=requires_migration_and_activation`，协调器入口直接拒绝
（`ERR_ERASURE_REQUIRES_TRIPLE`），不造 legacy 第二实现。

### 0.4 v0.1 → v0.2 差异表（7 P0，保留备查）

| # | v0.1 问题 | v0.2 冻结 |
| --- | --- | --- |
| 1 | PlanBody 单槽覆盖式重密封有不可恢复窗口 | A/B 双槽，journal 原子切换为唯一提交点，非活动槽 bootstrap 幂等清理 |
| 2 | abort 崩溃窗口无分类 | journal 删除为最后解锁动作；逐窗口 sub_reason 映射九格 |
| 3 | stage_result 自由记账 | `.strict()` 判别联合，位图⇔结果互证，resume 先对账再信任 |
| 4 | 静默点未定义 | 10 点位合法 no-op 证据清单，无证据不得成功 |
| 5 | 承诺单层混淆 | 双层承诺（v0.2.1 进一步拆为三层，见 §0.5/§2.2） |
| 6 | 草稿可能靠标题猜归属 | 只承认提交键台账链，禁止读自由文本；不可归属保守处理 |
| 7 | 旧协调器无法稳定拒绝 | execution_version CAS + request↔PlanBody↔journal 三方一致 |

### 0.5 v0.2 → v0.2.1 差异表（6 P0）

| # | v0.2 矛盾 | v0.2.1 冻结 |
| --- | --- | --- |
| P0-a | `stale_slots_remaining` 随新槽在切换前冻结，旧槽删除失败再记账会触发递归双槽提交；阶段 1 结果 journal_phase 与 §3.2“补最终相位”冲突 | 该计数**移出 stage_result**：旧槽 GC 是 bootstrap 派生状态（journal 命名槽之外一律垃圾，启动幂等清，只进稳定诊断不进 PlanBody）；阶段 1 结果唯一在 prepared 落定（`journal_phase:'prepared'`），prepared→committing 仅重写 journal、**不重密封、不改结果**（§2.5/§2.6） |
| P0-b | 阶段 2/3/状态推进事件在 prepare 后随机生成 ID，动作已提交而结果未密封时崩溃，ID 永久丢失；阶段 9 只能事后扫描 | PlanBody 增 `preallocated_events`：prepare 时在门内定位既有请求治理事件 ID，并预分配全部未来审计/生命周期事件 ID（含每目标 body_redacted、阶段 2 完成事件、processing/completed/failed/abort 事件）；执行器**只消费冻结 ID**；`governance_self_cleanup_event_ids` 由计划直接派生（§2.7） |
| P0-c | L2 承诺复用 D3b-1 窄算法却被定义为整计划承诺，D3b-1 端口会按窄集合重算拒绝 | **三层承诺**（§2.2）：business_plan_commitment（D3b-1 窄算法，仅对象/候选/reminder/解除）、execution_plan_commitment（新纯函数，覆盖完整冻结计划含预分配 ID 与 business 承诺，排除 stage_results/运行计数/动态 head/时间）、plan_body_commitment（密文槽字节）；票据绑后两者，`eraseDomainObjects.req.plan_commitment` 只等于第一项 |
| P0-d | journal 落盘后才关维护锁，扫描与槽/key 写入期间已准入的写/Turn/备份/迁移仍可改 scope 或外发 | prepare 第一步安装**进程内 PREPARING 门**：dataChain 屏障 + 排空在途模型编译/备份/激活任务，门内重算 scope/head/计划；journal durable 后升级为持久维护门；prepare 失败/未写 journal 前释放临时门（§3.0） |
| P0-e | abort 状态 CAS 清空 request 承诺后，通用三方一致性先判 preserve，abort_status_done 不可达；version=0 precommit 与 version>0 abort 现场同形 | 冻结 bootstrap **分类优先级**：abort tuple（prepared + recorded/withdrawn + version≥1，或 DEK 已吊销/槽部分删除）先于三方一致性识别；version=0 的 prepared+recorded 才是 precommit；明确各现场走向（§6.2）。**【v0.2.2 注：本行“DEK 已吊销/槽部分删除即 abort tuple”的表述已被 §0.6 P0-h 取代——缺 key/缺槽本身不证明 abort，权威证据是请求状态 CAS tuple；以 §6.2 v0.2.2 六步顺序为准】** |
| P0-f | 沿用 loadDrafts/writeDrafts：读吞损坏 JSON 且顺带 TTL 清理、写无父目录 fsync；global 删后“文件不存在”与 subset 模式 recovery 规则矛盾 | 协调器新增**严格无副作用草稿读取器**（损坏即稳定错误 fail-closed，不 TTL 改写）与**专用原子重写**（tmp fsync+rename+父目录 fsync，Windows 以 rename+重试等价保证）；stage_result 增 `mode:'subset_filter'\|'global_file_delete'`，两模式幂等判定分别冻结（§4.1.2/§4.1.3） |

### 0.6 v0.2.1 → v0.2.2 差异表（2 P0，极小收口）

| # | v0.2.1 矛盾 | v0.2.2 冻结 |
| --- | --- | --- |
| P0-g | §3.1 写初始 PlanBody“stage_bitmap 全 false、空 stage_results”，§2.5/§3.2 又要求 plan_committed 随槽 a 一次密封、journal prepared 后不再重密封——journal 落盘后必须二次重密封才能置阶段 1，自相矛盾 | **初始槽 a 直接携带** `stage_bitmap.plan_committed=true`（位图恰为 `10000000000`）与唯一的 `stage_results.plan_committed`，阶段 2–11 为 false/缺席；槽 a 在 journal 落位前只是未提交制品，**journal prepared 原子落位后阶段 1 才获得权威效力**；prepared→committing 只改 journal，PlanBody 永不为阶段 1 二次密封。结果字段 `completed_at` 改名 **`prepared_at`**，语义为“本次 prepare 的冻结时间”（门内密封槽 a 时取得），不是 journal rename 后重新取时（§2.3/§2.5/§3.1/§3.2） |
| P0-h | §6.2 第一优先级把“命名槽缺失、keys 缺失”一律判 preserve，导致 abort 吊销 DEK/删槽后崩溃先命中 preserve，abort_dek_revoked、abort_cleanup 实际不可达；但普通损坏也可能形成相同磁盘形态，缺件本身不能证明 abort | 分类顺序改为：**①** journal 原文 malformed 或 request 无法严格读取 → preserve；**②** journal=prepared 且请求已 recorded/withdrawn、execution_version≥1、承诺为 null → **abort tuple**（状态 CAS 是唯一权威证据），此时**允许 key/槽缺失**，只能续完 abort；**③** 非 abort tuple 下命名槽/DEK/承诺/解密任一缺损 → preserve；**④** version=0 recorded+null → precommit；**⑤** 其余跑三方一致性。同一缺 key/缺槽现场，请求仍 processing 时必须 preserve（§6.2，验收 #7/#24） |

### 0.7 v0.2.2 → v0.2.3 差异表（1 个跨封板 P0，方案 A）

**矛盾链（已逐处确认）**：初始 PlanBody 与密文 AAD 按请求 `execution_version=0` 密封；
journal prepared 落位后，begin 把请求 CAS 为 `execution_version=n+1`；v0.2.2 又禁止为此
二次密封 PlanBody；但 bootstrap 旧口径用**请求当前版本** openSlot 且强制
`body.execution_version === request.execution_version`。于是 begin CAS 之后同一槽：
AAD 期望 n 却按 n+1 解密失败、body n ≠ request n+1 三方不一致。旧夹具分别手造
「全 v0 precommit」与「全 v1 processing」，未走真实 n→n+1 连续链，故掩盖；重新 prepare 必复现。

| # | v0.2.2 矛盾 | v0.2.3 冻结（方案 A + 两项支撑） |
| --- | --- | --- |
| P0-i | PlanBody 密封版本 n 与 begin 后请求版本 n+1 不一致，却要求二者相等且禁止二次密封 | **PlanBody.execution_version 定义为本次执行尝试的「基线版本」n**，密封后恒为 n。**支撑 1**：journal 数据层新增非敏感、不可变整数 `plan_body_baseline=n`（=密封时当前请求版本），createPreparedJournal 写入，phase 翻转/槽切换均不改；bootstrap/coordinator 一律以 `journal.plan_body_baseline` 作为 openSlot 的 AAD 版本**唯一来源**，不再用 request.version，**禁止「先试 n、失败再试 n-1」双密钥试探**；rewriteJournalCAS 的 next 从 cur 原样带过 baseline（不可被 patch 修改）。**支撑 2**：prepared 下用「body 基线 ↔ request.version 关系」取代旧「v0 vs v≥1」分流（见下表） |

**prepared 关系分流（支撑 2，唯一、可验证，不需试探解密）**，journal=prepared、
status∈{recorded,withdrawn}、commitment=null，且以 journal baseline 成功打开槽：

| 关系 | 分类 | 可做动作 |
| --- | --- | --- |
| `body.execution_version === request.execution_version` | **awaiting_begin**（含首次 v0 与 re-prepare n≥1） | 物理 abort，或 reconfirm / begin |
| `body.execution_version + 1 === request.execution_version` | **abort_tuple**（begin 状态 CAS 已发生） | 仅续完 abort，禁 resume |
| 其他关系 | `recovery_required_preserve` | 不猜解、不删现场 |

**版本数学（冻结）**：

- **prepare**：n=当前 request.version；密封 body/AAD=n、keys、prepared journal（ref 槽 a、
  commitment、baseline n）；请求仍 (recorded, n, null)。
- **begin**：以 n 打开验 body.version===request.version → 请求 CAS 为
  processing(n+1, commitment=body.execution_plan_commitment)，**槽不重密封**；
  维护绑定/票据用 n+1（jfs 已支持 prepared 同相版本 n→n+1、槽与 L1 承诺不变）；
  journal durable + 排空后 gate→persistent。
- **processing/committing/committed/resume**：以 journal baseline n 打开，验
  body.version+1===request.version 且 commitment 一致；阶段 2–5 的 a↔b 重密封
  **保持 body.version=n 不变、AAD 恒 n**，journal 槽切换只改 ref/commitment。
- **abort**：committing/committed 仍 ERR_ERASURE_PHASE；prepared 按
  awaiting_begin / abort_tuple 两子因处理，物理 abort = revoke keys → 删槽 →
  **最后删 journal** → release。
- **abort 后 re-prepare（同一请求）**：请求停 recorded(n+1, null)，新基线 n′=n+1 密封、
  journal baseline n′，begin → n+2。

---

## 1. 模块布局

沿用 D3a-3-4 的分层先例：**kernel 只放纯函数、严格 Schema 与持票存储原语；
fs/safeStorage/阶段编排全部在主进程 CJS 层**。

```
electron/lib/erasure/
  erasure-bootstrap.cjs      # 启动决策：原始只读三件套+双槽+请求版本 → classifyErasureRecovery
  erasure-journal-store.cjs  # 最小 journal 严格读写/phase 翻转/承诺 CAS/fsync+目录 fsync/幂等删除
  plan-body-store.cjs        # DEK 生成、A/B 双槽 GCM 密封/解封、wrapped DEK 登记/吊销、槽位垃圾回收
  erasure-drafts.cjs         # 草稿严格只读器、专用原子重写、subset/global 两模式（无副作用 TTL）
  erasure-maintenance.cjs    # PREPARING 临时门 + 持久维护锁：在途任务排空、业务写/外发封锁清单
  erasure-coordinator.cjs    # 主编排：prepare/abort/resume、阶段执行器、票据签发与重签
```

kernel 侧（D3b-2 允许的加法改动，全部在 bundle 内、跨 Node/Web 纯 TS）：

- `erasure-journal.ts`：`plan_body_ref` 正则扩为同时接受 `erasure-plan-a.enc`/
  `erasure-plan-b.enc`（其余封装/strict 不变）；`ErasurePlanBodySchema` 增 `stage_results`
  严格结构（§2.5）、`preallocated_events`（§2.7）、`business_plan_commitment`、
  `execution_plan_commitment`；
- 新纯函数 `computeErasurePlanExecutionCommitment(plan)`（§2.2，与 D3b-1
  `computeErasurePlanCommitment` 并列、不互相替代）；
- `erasure-capability.ts`：端口枚举补 `updateErasureRequest`；票据 record 内部扩展
  `planBodyCommitment`、`executionPlanCommitment`、`executionVersion`（均不可枚举、
  不随 token 外泄）；
- `domain-erasure.ts` / 对象 Schema / 治理 Link / Registry：erasure_request 增
  `execution_version`、`execution_plan_commitment` 两字段（§3.5）；
- `json-file-storage.ts`：维护态绑定与业务写封锁（§5.2）；`redactEventTriples`、
  `markCommandErased` 增加持票校验；新增协调器内部端口 `updateErasureRequestStatus`；
- 其余纯函数（`classifyErasureRecovery`、`buildErasureScopeSnapshot`、
  `diffErasureCoverageMatrix`、`recognizeCompletedErasure`、redaction 纯变换等）一律复用，
  不在 CJS 层复制实现。恢复分类器如需输出 v0.2.x 新子因，只允许在既有九格 decision 下
  增加 `sub_reason` 字段，**不允许新增第十种 decision**。

kernel-main bundle 改后必须重建并双跑零漂移（沿用既有纪律）。

---

## 2. 持久化证据：最小 journal + 密封 PlanBody + A/B 双槽

### 2.1 文件布局（growth-data 目录，固定根文件名）

| 文件 | 内容 | 敏感性 |
| --- | --- | --- |
| `erasure-journal.json` | `{version:1,data:{phase,erasure_request_id,plan_body_ref,plan_body_commitment,plan_body_baseline,created_at,updated_at}}`（D3b-0 双 strict 信封；**v0.2.3 起 data 含不可变 `plan_body_baseline`**，§0.7） | 无目标 ID；仅请求 ID 与密文承诺/基线 |
| `erasure-plan-a.enc` / `erasure-plan-b.enc` | PlanBody 密文信封，**同一时刻只有一个是 journal 命名的活动槽**，另一个不存在或是待清理的过期槽 | 密文 |
| `erasure-keys.json` | `{version:1,data:{keys:[{key_id,erasure_request_id,alg,wrapped_dek,created_at}]}}`，严格 Schema、最多一个未收敛请求的 entry | wrapped DEK |

- 同一时刻**全库只允许一个** erasure journal；prepare 前发现任何 journal/槽/key 残留，
  先走 bootstrap 分类，绝不覆盖；
- `plan_body_ref` 取值仅二选一：`erasure-plan-a.enc`、`erasure-plan-b.enc`；
  禁 `..`、分隔符、绝对路径、动态目录；
- 三类文件都在 growth-data 根目录（与 storage-meta.json、三层桶同级）；
  **不进通用 FileTransaction 白名单**，使用 erasure 专用严格写盘序列
  （tmp + fsync + rename + 父目录 fsync），通用事务与 txn/ 非激活行为零改动。

### 2.2 三层承诺（P0-c）

| 承诺 | 算法与覆盖 | 存放位置 | 消费者 |
| --- | --- | --- | --- |
| **business_plan_commitment** | D3b-1 既有 `computeErasurePlanCommitment`：canonical({object_ids, proposal_ids, reminder_keys, unlink} 排序) 的 SHA256，64hex | PlanBody 业务组字段；阶段 2 存储请求 `req.plan_commitment` | `eraseDomainObjects` 快照闸门、`recognizeCompletedErasure` 完成凭证重放（D3b-1 已封逻辑，零改动） |
| **execution_plan_commitment** | **新纯函数** `computeErasurePlanExecutionCommitment`：canonical 覆盖 erasure_request_id、execution_version、scope_descriptor、cutoff（event_seq/generation）、coverage（target_kinds/expanded/matrix/policy 版本、hard_delete）、全部 target_groups 的定位符（对象/事件/命令键/quarantine locator）、事件与命令定位符、草稿计划（mode + planned_ids/global）、Q9 策略、批大小（200）、每批冻结 redaction_id、`preallocated_events`、business_plan_commitment（嵌套）；**排除** stage_results、运行时计数、expected_head/动态 head、created_at/updated_at 等时间字段、槽名与 body 承诺 | PlanBody 顶层；erasure_request 对象 `execution_plan_commitment` 字段；票据 L2 | 协调器 resume 校验“执行的是同一份冻结计划”；票据绑定；request↔PlanBody 三方一致 |
| **plan_body_commitment** | SHA-256(活动槽密文文件原文)，64hex；密文**意外损坏检测**，不是防篡改/真实性证明（措辞统一） | journal.plan_body_commitment | journal↔活动槽完整性；重密封旧承诺 CAS |

- 票据同时绑定 **execution_plan_commitment + plan_body_commitment**（§5.1）；
- `eraseDomainObjects` 的 `req.plan_commitment` **只能等于 business_plan_commitment**：
  协调器从冻结 PlanBody 业务组现算传入，D3b-1 端口按窄集合重算的既有逻辑不变；
- redaction 批次请求携带冻结的批次 `redaction_id` 与 erasure_request_ref，
  批次目标集合由 execution 承诺覆盖；D3a-4 快照闸门继续逐目标全量核对，票据不替代快照；
- 解封验证链：信封 Schema → AAD/GCM → `ErasurePlanBodySchema.strict()`（含位图 refine、
  stage_results、preallocated_events）→ 密文 SHA256 === journal.plan_body_commitment →
  PlanBody.execution_plan_commitment === request.execution_plan_commitment
  （三方一致，§3.5）；任一不符 fail-closed 保留现场。

### 2.3 PlanBody 密封与双槽提交

- 每次 prepare 生成独立随机 32B DEK（`crypto.randomBytes`），AES-256-GCM，12B 随机 IV；
  **同一请求的后续重密封复用同一 DEK**（DEK 只在 prepare 生成一次、abort/完成时吊销一次，
  不随阶段轮换）；
- AAD 域隔离：`gp-erasure-plan-v1` + `\0` + `erasure_request_id` + `\0` + `execution_version`；
  换请求或换执行版本复用密文，解密即失败。**【v0.2.3 §0.7：此处 execution_version 恒为
  journal.plan_body_baseline（基线 n）；begin 把请求 CAS 为 n+1 后，AAD 与槽不随之改成 n+1】**；
- 密文信封 `{alg:'gp-erasure-plan-dek-aes-256-gcm-v1', key_id, iv, tag, ct}`（外层 strict，
  未知字段拒绝）；
- DEK 经 KeyProtector 包装后登记进 erasure-keys.json：
  生产 = `createSafeStorageKeyProtector(safeStorage)`；测试 = `createTestKeyProtector(seed)`
  （alg 显式 not-for-production）；与 quarantine/backup 密封同构，复用 `key-protector.cjs`。

**首次 prepare（无 journal）**（在 §3.0 PREPARING 门内）：

1. 生成 DEK，密封 PlanBody 明文（含全部冻结定位符与预分配 ID；**初始槽 a 直接置
   `stage_bitmap.plan_committed=true`（位图恰为 `10000000000`）并携带唯一
   `stage_results.plan_committed={prepared_at, journal_phase:'prepared'}`，阶段 2–11
   为 false/缺席**）→ 写 `erasure-plan-a.enc`（tmp→fsync→rename→目录 fsync）；
   此时槽 a 只是**未提交制品**，无 journal 命名，崩溃即 orphan 垃圾；
2. 写 erasure-keys.json（含 wrapped DEK，tmp→fsync→rename→目录 fsync）；
3. 写 journal（phase=prepared，plan_body_ref=`erasure-plan-a.enc`，
   plan_body_commitment=SHA(a 槽原文)，tmp→fsync→rename→目录 fsync）；
   **journal prepared 原子落位的瞬间，槽 a 内阶段 1 才获得权威效力**，此后不为阶段 1
   做任何重密封；
4. 持票领域事务 `updateErasureRequestStatus`（expected execution_version=0）：
   request recorded→processing、0→1、写 execution_plan_commitment；
   ④前崩溃时 journal 已 prepared、请求仍 recorded(version=0)，槽 a 仍保持
   `10000000000` + 仅 plan_committed 结果的形态（矩阵
   `precommit_crash_abort_or_reconfirm`，reconfirm 不重密封槽 a）。

**阶段重密封（位图/stage_results 推进）**，活动槽 X、非活动槽 Y（a↔b 交替）：

1. 阶段动作已按 §2.6 顺序完成并账实核对；
2. 写 Y 槽新密文（新 IV，同一 DEK，tmp→fsync→rename→目录 fsync）；期间 journal 仍命名 X；
3. **唯一提交点**：原子重写 journal（plan_body_ref=Y、plan_body_commitment=SHA(Y)、
   updated_at 刷新、phase 不变；tmp→rename 原子）+ 目录 fsync；
   必须携带**旧承诺 CAS**（读出的旧 plan_body_commitment/updated_at 不符即拒绝）；
4. 尽力删除旧槽 X（rename 重试同既有纪律）。**删除结果不进 PlanBody/stage_result**
   （P0-a）：journal 不命名的槽一律是派生垃圾，由下次 bootstrap 在验证活动槽后幂等清理，
   清理动作只输出稳定诊断日志（槽名/计数，不含计划内容）。

**崩溃窗口矩阵**：

| 窗口 | 现场 | bootstrap 分类与动作 |
| --- | --- | --- |
| 步骤 1 后、2 前 | 槽 a 在、无 keys、无 journal | `orphan_plan_delete`：无 wrapped key 密文不可解；删槽，idle |
| 步骤 2 后、3 前 | 槽 a + keys 在、无 journal | `orphan_plan_delete`：吊销 key entry→删槽与 keys entry；idle |
| 步骤 3 后、4 前 | journal prepared + request recorded(version=0) | `precommit_crash_abort_or_reconfirm`（version=0 是判别关键，§6.2） |
| 重密封步骤 2 中途 | journal 命名旧槽 X 且 X 完整 | 正常 resume：Y 半成品覆盖重写，重放该阶段（动作幂等） |
| 重密封步骤 3 前后（rename 原子） | 旧 journal→X 或新 journal→Y，二者必有一个完整可验 | 两种现场都合法：命中旧 journal 则阶段结果落后一位，重放动作（零写入识别）后重新密封；命中新 journal 则继续；未被命名的槽按派生垃圾清理 |
| 重密封步骤 4 后/失败 | 新 journal + 旧槽残留 | journal 验证通过后清理非活动槽（GC 派生，不阻塞、不记账） |
| journal 在但命名槽缺失/承诺不符/解密失败（请求仍 processing） | — | `recovery_required_preserve`：不删现场、不尝试另一槽“猜测恢复”（另一槽可能更旧）；若请求已是 abort tuple（recorded/withdrawn、version≥1、承诺 null）则按 §6.2 步骤 2 续完 abort，不走本格 |
| keys 缺失但 journal 在（请求仍 processing） | — | `recovery_required_preserve`；abort tuple 下为 abort_dek_revoked，续删槽与 journal |

**禁止**单槽原地覆盖式重密封。

### 2.4 DEK 生命周期

- prepare：DEK 生成 → 双槽/keys/journal 有序落盘；
- **abort（仅 prepared）**：按 §3.4 顺序吊销与清理；
- **完成收敛（阶段 11，D3b-4）**：Receipt HMAC 持久化之后才吊销 PlanBody DEK；
  本片代码不得提前实现完成分支，顺序常量与注释按此冻结；
- 吊销 = 从 erasure-keys.json 重写移除 entry（fsync），此后密文槽即使残留也不可解密；
  物理删除称“尽力删除 + 吊销即不可恢复”，不称“安全删除文件”。

### 2.5 严格 stage_results（P0-a 修订）

PlanBody 新增 `stage_results`：以 11 个阶段名为键的严格对象，每个键缺席或为对应判别成员，
**全部成员 `.strict()`、无自由字符串字段、诊断码走封闭枚举**。位图与结果互证：

- `stage_bitmap[k] === true` ⇔ `stage_results[k]` 在场且通过形状校验；
  单独位图为 true 无结果、有结果位图 false、结果字段与阶段不符 → Schema/加载期直接拒绝；
- resume 信任某 stage_result 前，必须先用当前活体重算/识别核对（见各成员 verify 要求），
  不能凭加密体内一纸声明跳过阶段；核对失败 → execution_state=recovery_required；
- stage_results 只随 PlanBody 重密封更新，无别的写入路径；
- **stage_result 不承载任何只能在 journal 切换后才得知的派生状态**：旧槽 GC 结果、
  进程内诊断、时间测量一律不入 PlanBody。

成员形状（本片落地 1–5，6–11 成员在 D3b-3/4 立法时以设计修订加入，
**本片 Schema 中 6–11 键只允许缺席**）：

```
plan_committed: { prepared_at: ISO; journal_phase: 'prepared' }
business_erased: {
  completed_at: ISO;
  audit_event_id: UUID;            // = preallocated_events.business_audit_event_id
  audit_event_seq: int >= 0;
  objects_removed: int >= 0;
  proposals_removed: int >= 0;
  reminders_removed: int >= 0;
  unlinked_reference_count: int >= 0;
  replayed: boolean;               // 本次收敛是否为重放零写入
  drafts: { mode: 'subset_filter' | 'global_file_delete';
            file_present_at_plan: boolean;
            planned_ids: string[1..120];          // global 记 plan 时全量快照 ID
            deleted_ids: string[]; already_absent_ids: string[];
            unattributed_left: int };
  head_before: { generation: int; next_event_seq: int };
  head_after:  { generation: int; next_event_seq: int };
}
events_redacted: {
  completed_at: ISO;
  batches: { batch_index: int >= 0; redaction_id: string;   // 冻结于 PlanBody
             audit_event_ids: UUID[];                        // = 预分配切片，逐目标对齐
             changed: int >= 0; already_redacted: int >= 0;
             target_omitted: int >= 0; nothing: int >= 0;
             head_after: { generation: int; next_event_seq: int } }[];
  cursor_done: true;               // 冻结计划全部批次完成才允许出现该结果成员
}
commands_tombstoned: {
  completed_at: ISO;
  tombstoned_count: int >= 0;
  already_erased_count: int >= 0;
  unmapped_blocked: false;         // true 时阶段不得完成、不允许写结果成员
}
caches_and_derivatives_cleared: {
  completed_at: ISO;
  cleared: ('view_cache'|'session_projection'|'derived_index'|'export_cache'|
            'coordinator_temp')[];   // 封闭枚举，去重
}
```

- 阶段 1 结果在密封槽 a 时即写入（`prepared_at` = 门内冻结计划的时间，**不是 journal
  rename 后重新取得的时间**），journal prepared 原子落位后获得权威效力；初始槽 a 位图恰为
  `10000000000`、stage_results 仅含 plan_committed；`journal_phase` 恒为 `'prepared'`；
  prepared→committing 翻转**只重写 journal**（phase/updated_at，plan_body_commitment
  不变，无需重密封），不回改本结果（P0-a/P0-g）；
- 计数以 PlanBody 冻结的 expected_count 为账实基准：实际计数与计划不相容 → recovery，
  不允许“多了算赚、少了算完”；
- 不记录命令键原文、正文、reason、草稿标题；ID 类仅记 draft_id/UUID（密文保护中）。

### 2.6 阶段动作与位图的先后（冻结）

每个阶段严格按序：**重放识别（按冻结事件 ID/定位符）→ 执行动作（动作自身存储事务
fsync 完成）→ 账实核对 → 双槽重密封置位**。崩溃在“动作已提交、重密封未完成”之间：
resume 重放该阶段，动作必须被幂等识别为已完成、零写入收敛后补密封；
**严禁先置位再做动作**。

journal phase 翻转独立于位图：在**阶段 2 第一个破坏性存储事务之前**完成
prepared→committing 的 journal 重写（承诺 CAS、不重密封），此后禁 abort。

### 2.7 预分配事件身份（P0-b）

PlanBody 新增 `preallocated_events`（strict），prepare 时在 PREPARING 门内一次性冻结：

```
preallocated_events: {
  // 既有（prepare 时在门内按 erasure_request.id 精确定位，找不到即 drift/损坏 → 中止 prepare）
  existing_request_governance_event_ids: UUID[];   // 登记 created 事件等请求自身治理事件
  // 未来生命周期事件（协调器只消费，不再 randomUUID）
  request_processing_event_id: UUID;               // 有序提交④ recorded→processing
  request_completed_event_id: UUID;                // D3b-4 消费
  request_failed_event_id: UUID;                   // 终止诊断（若发生）
  abort_recorded_event_id: UUID;                   // abort→recorded 路径消费
  abort_withdrawn_event_id: UUID;                  // abort→withdrawn 路径消费
  // 阶段审计事件
  business_audit_event_id: UUID;                   // 阶段 2 唯一 erasure_references_unlinked
  redaction_audit_event_ids: UUID[];               // 与冻结 redaction 目标定位符逐一对齐
}
```

规则：

- 阶段执行器创建事件时**只能使用冻结 ID**：阶段 2 恰好一条
  erasure_references_unlinked（count=0 也一条，D3b-1 已封）；阶段 3 每个被 changed 擦除的
  目标对应一条 body_redacted 审计事件，ID 按冻结顺序对齐（already_redacted/omitted/nothing
  目标不产生事件，对应 ID 不消费，结果批次按实际消费 ID 记账）；
- 重放识别因此确定性：resume 直接按冻结 ID 查事件是否已存在（辅以
  recognizeCompletedErasure / redaction no-op 闸门），不依赖“动作后随机生成、
  再密封进 PlanBody”的脆弱顺序；动作已提交而重密封未完成的崩溃窗口由此闭合；
- `governance_self_cleanup_event_ids`（D3b-0 Schema 既有字段）prepare 时直接由计划派生并
  冻结：`existing_request_governance_event_ids ∪ {request_processing_event_id,
  request_completed_event_id, business_audit_event_id}`（阶段 9 精确自清理集合，
  D3b-4 只消费、不扫描）；abort/failed 路径不进入阶段 9，对应预分配 ID 永不物化；
- 预分配 ID 全部纳入 execution_plan_commitment（§2.2），任何 ID 被换即承诺不符。

---

## 3. 有序提交协议、执行版本与状态机

### 3.0 PREPARING 进程内门（P0-d）

维护锁不能等 journal 落盘才生效。prepare 严格顺序：

1. **安装进程内 PREPARING 门**（erasure-maintenance，内存态，与 dataChain 同进程）：
   即刻拒绝新的业务写、草稿写、导出/备份/激活/重置入口与模型外发（同稳定码
   `ERR_ERASURE_IN_PROGRESS`，可带 request_id）；
2. **排空在途任务（barrier）**：
   - prepare 作为 dataChain 串行队列任务入队，屏障等待此前已准入的领域写全部完成；
   - 在途登记表（model/Context Compiler 编译、EncryptedBackupService 备份、
     D2/激活协调器任务）归零：各子系统在任务开始/结束登记，prepare 等待归零（有界超时，
     超时则稳定失败并释放门，不强行取消）；
   - 排空期间到达的新任务一律被门拒绝；
3. 门内**重算并冻结**：ledger head、scope 快照（与登记快照 drift 比对）、覆盖矩阵、
   全部目标定位符、草稿计划、预分配事件 ID、三层承诺；
4. 有序提交（§2.3）：槽 a → keys → journal prepared → 状态 CAS；
5. **journal durable 后**，PREPARING 门升级为**持久维护门**（journal 即重启后证据，
   bootstrap 在 storage 构造前装门）；
6. 步骤 3–4 任一失败（drift、零工作、组缺失、IO 失败且未写 journal）：释放 PREPARING 门，
   回到无锁 recorded；已写槽/keys 但未写 journal 的现场由下次启动 orphan 清理
   （同进程 prepare 失败也立即走等价 orphan 清理后再释放）。

### 3.1 prepare（recorded → processing）

入口仅接受 `request_status=recorded` 且 `execution_availability='ready'` 的请求
（time_range/非 ready 在登记侧已挡住）。在 §3.0 门内：

- ledger_mode=triple_authoritative（文件端）；全库无 journal/槽/key 残留；
- 重算 scope 快照并与登记时 `scope_snapshot` 比对，切点后 scope 内任何新增或更新 →
  `ERR_ERASURE_SCOPE_DRIFT`，只能撤回重新登记（新请求、新 cutoff），
  不在同一请求内扩大计划、不重算 cutoff；
- 覆盖矩阵安全下限核对：hard_delete 缺任一必填组 → `ERR_ERASURE_GROUP_UNAVAILABLE`
  （本片 hardDelete 入口 BLOCKED，此分支只留断言）；
- **零工作计划拒绝（静默点 §4.6）**：`eraseRequestHasWork` 为假 → 稳定码拒绝，
  不产生 journal、不进 processing；
- 冻结 PlanBody：全部目标定位符、Q9 键归属与不可归属计数、草稿归属（§4.1.2）、
  引用解除指令（数组键显式冻结“此处为空”，`remove_array_members` 必带非空 remove_ids）、
  expected_head（仅并发控制，不进 execution 承诺）、各组 expected_count、
  **初始位图 `plan_committed=true`（`10000000000`）+ 唯一 plan_committed 结果
  （prepared_at），阶段 2–11 为 false/缺席**、preallocated_events、business/execution 承诺；
- 有序提交（§2.3 步骤 1–4）。槽 a 在 journal 落位前只是未提交制品；journal prepared 原子
  落盘后阶段 1 生效、维护锁立即生效（重启亦生效，§6），全程不为阶段 1 二次重密封。

### 3.2 phase 翻转与阶段执行

- 阶段 1（plan_committed）随初始槽 a 一次密封、journal prepared 落位即生效，prepare 之后
  不再回改（§2.3/§2.5）；
- 阶段 2 首个破坏性事务前：journal prepared→committing（**仅 journal 重写**：
  phase/updated_at，承诺 CAS，不重密封 PlanBody、不改阶段 1 结果），此后禁止 abort；
- 阶段 2–5 按 §4 执行，每阶段遵守 §2.6，事件只消费预分配 ID；
- 本片终点：位图前 5 位 true、stage_results 1–5 在场、journal=committing、
  请求 processing、**execution_state 保持 null**（不新增等待枚举）、维护锁保持，
  等待 D3b-3 续跑；任何代码路径不得在阶段 6–11 未完成时置 completed。

### 3.3 请求状态机

```
recorded ──prepare──▶ processing ──D3b-4 全组收敛+Receipt──▶ completed
   │                     │  ▲
   │ abort(prepared)     │  └── resume/repair（可恢复故障不离开 processing）
   ▼                     ▼
withdrawn/recorded   execution_state='recovery_required'（processing 子态，不是新 status）
                     │
                     └── 确认无法继续且未签 Receipt → failed（终止，不可 resume）
```

- 可恢复执行故障（IO 冲突、阶段账实不符、drift、Q9/草稿 blocking、组未收敛、
  三方承诺不一致）：请求保持 processing + execution_state='recovery_required'，
  维护锁不解除，只允许显式 resume/repair；启动不自动续跑；
- failed 仅用于确认无法继续且未签 Receipt 的终止诊断，不可回退、不可 resume
  （`terminal_failed_no_resume`，保留现场）；
- committed 后重验失败（D3b-4）：recovery_required，已有 Receipt 不得静默改 failed；
- partially_completed 永不签发；
- 所有请求写操作走 `updateErasureRequestStatus` 持票端口 + expected 版本 CAS，
  陈旧写入 `ERR_VERSION_CONFLICT`。状态推进事件只消费 preallocated_events 中对应 ID。

### 3.4 abort（仅 prepared）精确顺序与恢复

适用：journal=prepared（矩阵 `precommit_crash_abort_or_reconfirm`、`abort_or_resume`）。
journal=committing/committed 调 abort → `ERR_ERASURE_PHASE` 稳定拒绝。

参数化去向 `target: 'recorded' | 'withdrawn'`（API 必填，无默认；D3b-5 接 UI）。
**journal 删除是最后解锁动作**，顺序：

1. 读 journal 与请求，校验 phase=prepared、三方绑定、expected execution_version；
2. **状态 CAS**（消费 abort_recorded/abort_withdrawn 预分配事件 ID）：
   processing→recorded/withdrawn、withdrawn 时写 withdrawn_at；
   **execution_plan_commitment 置 null，version 不变**；
3. **吊销 DEK**：重写 erasure-keys.json 移除 entry（tmp→fsync→rename→目录 fsync）；
4. **删除两个密文槽**（存在即删，尽力 + rename 重试；DEK 已吊销，残留不可解）；
5. **删除 journal**（unlink + 目录 fsync）→ 维护锁解除。

崩溃窗口与续收敛（映射进既有九格，sub_reason 区分，**分类先于通用三方一致性**，§6.2）：

| 崩溃点 | 现场 | sub_reason / 分类 | 续动作 |
| --- | --- | --- | --- |
| prepare ④前 | journal prepared + recorded + **version=0** + commitment null | `precommit_crash_abort_or_reconfirm` | abort（从步骤 2，version=0 身份）或 reconfirm（重放④，0→1） |
| 2 后、3 前 | journal prepared + recorded/withdrawn + **version≥1** + commitment null，DEK 在 | `abort_or_resume/abort_status_done` | 只续 3→5（状态权威，禁止 resume） |
| 3 后、4/5 前 | journal 在但 DEK 已吊销（密文不可解） | `abort_or_resume/abort_dek_revoked` | 删槽→删 journal，禁止 resume |
| 4 后、5 前 | journal 在、槽部分残留、DEK 吊销、请求终态 | `abort_or_resume/abort_cleanup` | 幂等删残留→删 journal |
| 5 完成 | 无 journal、请求 recorded/withdrawn、version≥1、commitment null | idle（无锁；该 version 标记一次历史尝试） | 重新 prepare 时 version 再 +1 |
| 任一步发现 phase=committing | — | `resume_or_repair_only`，abort 拒绝 | — |

续完 abort 与 resume 的判别权威：**请求状态 CAS 留下的 tuple（status=recorded/withdrawn、
version≥1、承诺置 null）**——DEK 缺失或槽部分删除只是该 tuple 下的预期续收敛现场，
**不能单凭磁盘缺件反推 abort**（请求仍 processing 的同形态必须 preserve，§6.2 步骤 3）。
命中 abort tuple 后 journal 只能走向删除，任何情况下不得重新密封/重新执行计划。

### 3.5 请求执行版本与三方一致性

erasure_request 对象新增（对象体与治理 Link 同步、Registry 登记）：

- `execution_version: int`（登记=0，非负单调）；
- `execution_plan_commitment: string(64hex) | null`（登记=null；v0.2 旧名
  execution_plan_instruction_commitment 废弃，编码前无历史数据）。

冻结转移：

| 转移 | execution_version | commitment |
| --- | --- | --- |
| 登记（D1） | 0 | null |
| prepare 提交（→processing） | 0 → 1（**PlanBody/AAD 恒为密封时基线 0，不随请求变 1**，§0.7） | 写本次 execution_plan_commitment |
| abort 回 recorded/withdrawn | 不变（≥1） | 置 null |
| abort 后重新 prepare | n → n+1（每次 prepare +1；新 PlanBody 基线=n，journal baseline=n，begin 后请求 n+1） | 写新承诺 |
| 阶段执行/重密封 | **不变** | 不变（阶段权威在 PlanBody/journal） |
| resume | 不变；票据必须携带当前版本 | 不变 |
| completed（D3b-4）/failed | 终态转移 +1，此后冻结 | 终值保留/按 D3b-4 |

三方一致校验（bootstrap 与每次票据签发），**但按 §6.2 优先级，先判 abort/precommit
tuple，再跑通用一致性**：
`request.execution_plan_commitment === PlanBody.execution_plan_commitment`
且 `journal.erasure_request_id === request.id` 且 journal 活动槽 body 承诺校验通过；
任一不符 → `recovery_required_preserve`。旧协调器持旧版本/旧承诺票据写状态或重放阶段
→ `ERR_VERSION_CONFLICT` / `ERR_ERASURE_PLAN_CONFLICT`，从机制上排除“两个协调器双写”
与“旧计划新执行”。

---

## 4. 阶段 2–5 执行器接线

### 4.1 阶段 2 business_erased

#### 4.1.1 对象侧

持票调用 D3b-1 端口 `eraseDomainObjects(req, token)`（port=`eraseDomainObjects`，
phase=`committing`），**req.plan_commitment = business_plan_commitment**（§2.2）。
对象/候选/reminder 物理删除、入向引用同事务清洗、至多一条
`erasure_references_unlinked` 三层审计事件（事件 ID 取
`preallocated_events.business_audit_event_id`，存储侧需支持调用方传入事件 ID 的冻结构造，
作为 D3b-2 kernel 小改列入实施）；成功重放/异计划冲突/部分缺失/count=0 凭证
语义全部沿用 D3b-1 封板结论。完成核对：`recognizeCompletedErasure` 命中（或本次 changed
成功）且回执计数与 PlanBody expected_count 相容，才允许写 business_erased 结果并重密封。

#### 4.1.2 growth-drafts.json 草稿闭包（封板卡边界③，P0-f）

草稿文件在主进程侧（`app.getPath('userData')/growth-drafts.json`），**裸 JSON 数组**
（无版本信封），字段：draft_id/title/due_date/status/submission_idempotency_key/
submission_fingerprint/supersedes_submission_key/created_at/updated_at/expires_at；
默认不进普通备份。

**协调器不得沿用现有 `loadDrafts()`/`writeDrafts()`**：前者吞掉损坏 JSON 并在读取时顺带
TTL 重写（有副作用、会掩盖损坏），后者无父目录 fsync。新增 `electron/lib/erasure/
erasure-drafts.cjs`：

- **严格只读器 `readDraftsStrict()`**：文件不存在 → `{present:false, drafts:[]}`；
  读/解析失败、非数组、条目缺 draft_id 等形状错误 → 稳定错误（ERR_STORAGE_CORRUPT 族），
  **fail-closed 中止 prepare/阶段，不自动重写、不“修复”、不 TTL 清理**；
  TTL 判断只在规划时只读排除过期条目（过期条目不进 planned 计数，也不触发协调器删除）；
- **专用原子重写 `rewriteDraftsStrict(list)`**：同目录 tmp → 写完整数组并 fsync →
  renameWithRetry → **父目录 fsync**（POSIX 打开目录 fd fsync；Windows 平台无法打开目录
  fd，沿用仓库既有 rename + EPERM/EBUSY/EACCES 有限重试作为等价耐久约定，代码注释写明
  平台差异，不伪装已 fsync 目录）；严格序列化、无副作用读取配套；
- 维护期 gp:drafts:* IPC 已封锁，协调器持票直接走上述专用函数。

**归属证据规则（冻结，禁止内容猜测）**：

1. 唯一合法归属证据是**提交幂等键台账链**：草稿的 submission_idempotency_key
   （以及 supersedes_submission_key 链）能在治理/幂等台账中关联到目标 scope
   （事件/对象/线程成员快照）；协调器只按键链关联，**禁止读取/匹配 title 等自由文本**；
2. single_object：键链命中标对象 lineage 的草稿 → planned_ids；
   conversation_thread：键链命中线程快照内成员（Turn/Message/直挂/受控闭包情境，
   与 D3b-0 线程快照同口径）的草稿 → planned_ids；
   global：走 global_file_delete 模式；time_range：v1 不执行；
3. **无法证明归属的草稿**：不删、不读内容，计入 `unattributed_left`；
   普通子集擦除可继续（草稿有 7 天 TTL，到期自然清除，不宣称已擦）；
   **hard_delete=true 且存在不可归属草稿** → `ERR_ERASURE_UNMAPPABLE_DRAFTS`
   blocking（与 Q9 同策略），保守全删需 D3b-5 用户明确确认票据，本片不实现。

#### 4.1.3 草稿双模式幂等（P0-f）

stage_result.drafts.mode 二选一，幂等判定分别冻结：

- **`subset_filter`**（single_object / conversation_thread）：
  plan 时 `file_present_at_plan` 必须为 true 且 planned_ids 可空；
  执行用 rewriteDraftsStrict 过滤删除；成功判定
  `deleted_ids + already_absent_ids = planned_ids`（首次执行 deleted，重放 absent）；
  plan 时文件在、执行时文件不存在且 planned_ids 非空 → 外部并发异常，recovery_required；
  planned_ids 为空而文件缺失：仅当 plan 时 file_present_at_plan=false 才合法
  （结果 file_present:false、空集 no-op 入账）；
- **`global_file_delete`**（global scope）：
  plan 时记录全量快照 ID 到 planned_ids（用于账实与 stage 9 派生，不用于删除判定）；
  执行 unlink 整个文件（尽力 + rename 重试约定）；
  **幂等成功判定 = 文件不存在**（首次删除成功或重放时已不存在都算成功，
  不再要求“plan 时存在”）；文件存在但内容与快照无关的变化（维护期理论上不可能）→
  recovery；global 模式不产生“文件缺失即 recovery”。

### 4.2 阶段 3 events_redacted

- 持票分批调用 `redactEventTriples(req, token)`（port=`redactEventTriples`）；
  每批 targets 由 PlanBody 冻结的 event_ids/link 定位符按 200/批切片，**不重新扫描事件流**；
  请求携带 erasure_request_ref=请求 ID、execution_plan_commitment（票据 L2 核对）与
  **本批冻结 redaction_id**；每目标审计事件 ID 取
  `preallocated_events.redaction_audit_event_ids` 的对齐切片（kernel redaction 原语需支持
  调用方冻结事件 ID/redaction_id，列入本片 kernel 小改；D3a-4 自身随机生成路径仅保留给
  非协调器旧调用方，行为不变）；
- `credential_alg_version` 本片一律落 `'none'`（本机三域 HMAC 与 EvidenceBody 统一在
  D3b-4 签发，本片不引入 HMAC 密钥持久化新文件）；
- changed/already_redacted/target_omitted/nothing 每批计数必须与冻结计划相容；
  target_omitted（portable 省略体）显式计数、合法跳过，**永不转 redacted**；
- 批次游标与每批 head_after、实际消费的 audit_event_ids 进 stage_results；
  崩溃后从首个无结果批次续跑，已完成批次靠 redaction no-op + 冻结事件 ID 幂等识别；
- 批次 expected head 取上一批回执 head_after 串行推进；基线断裂 ERR_VERSION_CONFLICT
  → recovery。

### 4.3 阶段 4 commands_tombstoned（Q9）

- **可归属键**：幂等台账中与目标 scope 有确定归属的键，逐键持票
  `markCommandErased(key, command, token)`（port=`markCommandErased`）；
  同键同命令重试复用原墓碑（tombstone_token/erased_at 不漂移，D3a-4-3 已封），
  计 already_erased_count；同键异命令/台账命令不符 → ERR_IDEMPOTENCY_CONFLICT；
- **无法归属键**：v1 唯一策略 **blocking**——阶段 4 不得完成，
  请求 processing + recovery_required，稳定码 `ERR_ERASURE_UNMAPPABLE_KEYS`，
  只回传计数与脱敏分类，**错误文本绝不回显原始键**；
  `tombstone_all_confirmed` 策略字段保留但必须持 D3b-5 用户确认票据，本片无票据来源，
  出现即拒绝；
- 缺键（台账中键已不存在且无墓碑）：D3a-4-3 语义 ERR_NOT_FOUND，不制造幽灵墓碑；
  协调器按清单漂移处理 → recovery，不算完成。

### 4.4 阶段 5 caches_and_derivatives_cleared

- 持票端口 `clearCachesAndDerivatives`：storage view-cache 显式核对清空
  （D3b-1 changed 事务已同事务清的部分在阶段 2 已生效，本阶段核对为空并以 cleared 枚举
  入账，不重复计费）；
- 主进程侧：gp:data:session 内存投影缓存、派生索引、导出缓存、协调器临时文件逐项清，
  cleared 数组取封闭枚举；持有目标正文的内存态必须释放；
- 纯缓存动作不产生业务事件、不推进 generation/seq；重放幂等（已清空为合法 no-op，
  以“枚举项全部核对为空”为证）。

### 4.5 封板卡边界①：阶段 2 位 durable 先于阶段 9 擦凭证

D3b-1 的 erasure_references_unlinked **link** 承载 business_plan_commitment 与重放识别，
是阶段 2 完成凭证；阶段 9（D3b-4）治理自清理要 redact 该关联体。冻结：

- 阶段 9 redact 指令与目标集合在 prepare 即由 `governance_self_cleanup_event_ids` 冻结
  （§2.7），D3b-4 执行前必须断言 stage_bitmap.business_erased===true 且对应重密封已
  fsync durable、stage_results.business_erased 与活体一致；
- 业务擦除位未 durable 时，任何路径不得 redact 该 link（否则崩溃后凭证永久丢失）；
- 本片不实现阶段 9，也不得出现能绕过该顺序的接口。

### 4.6 静默点清单（无证据不得成功）

| 点位 | 合法 no-op 的条件 | 否则 |
| --- | --- | --- |
| prepare 时零工作 | **不合法**：稳定码拒绝，不建 journal、不进 processing | — |
| 阶段 2 对象目标全部缺失 | 仅当 recognizeCompletedErasure 命中完成凭证（按冻结 business_audit_event_id 重放）；count=0 计划也必须物化恰好一条审计事件 | 无凭证全缺失 → ERR_NOT_FOUND；部分缺失其余仍在 → 不得判完成，recovery |
| 草稿文件不存在（subset_filter） | planned_ids 为空且 plan 时 file_present_at_plan=false，结果 mode+file_present 入账 | planned 非空而执行时缺失 → recovery；读取形状损坏 → fail-closed 不重写 |
| 草稿文件不存在（global_file_delete） | **即合法成功**：幂等判定=文件不存在（§4.1.3） | — |
| 草稿 ID 已不在文件 | already_absent_ids 入账，deleted+absent=planned | 对账不符 → recovery |
| 阶段 3 目标已 redacted/omitted | already_redacted/target_omitted 显式计数入账；未消费的预分配审计 ID 不物化 | 计数与计划不相容 → recovery；omitted 不得当 redacted |
| 阶段 4 键已有墓碑 | already_erased_count 入账，墓碑身份不漂移 | 键与墓碑双无 → ERR_NOT_FOUND/清单漂移 |
| 阶段 5 缓存已空 | cleared 枚举逐项核对为空入账 | 枚举外缓存位置不得静默忽略，发现新位置先扩枚举（设计修订） |
| journal/密文/keys/草稿解析失败 | **永不静默删除/忽略/改写**：journal 族 preserve 挂锁；草稿族中止阶段 | — |
| 密文槽删除失败/旧槽残留 | DEK 吊销为硬保证；旧槽是 bootstrap 派生 GC，不进 stage_result，不阻塞解锁 | journal 未删前 abort 不算完成 |
| 任一阶段动作抛错 | 该位置位失败、execution_state=recovery_required，禁止跳过阶段 | — |

---

## 5. 维护锁与分层票据

### 5.1 票据签发与承诺分层

协调器签发任何票据前完成**五重核对**，缺一不签：

1. journal 严格 Schema 解析成功，phase 与申请阶段一致，活动槽
   plan_body_commitment 与文件字节一致；
2. 活动槽解密成功（AAD 含 request_id+execution_version、GCM、strict Schema、
   位图⇔stage_results、preallocated_events 形状），execution_plan_commitment 在场；
3. erasure_request 对象存在、id 一致、status/execution_version 与申请阶段相容，
   request.execution_plan_commitment === PlanBody 顶层承诺（abort tuple 按 §6.2 先行）；
4. phase 匹配（prepared 只签 abort/reconfirm/journal 相关最小端口；
   committing 签当前阶段端口）；
5. port 在阶段允许清单（§5.3）。

票据 record（WeakMap，不可序列化、toJSON={}、freeze，不进文件/日志/IPC/preload/renderer）
绑定分层字段：

| 层 | 字段 | 谁核对 |
| --- | --- | --- |
| L0 身份 | requestId、phase、port、issuedAt、引用相等 | registry（D3b-0 既有） |
| L1 密文层 | planBodyCommitment（活动槽字节承诺）、activeSlot（a\|b） | 协调器重密封/恢复路径；journal 写入端口 CAS 旧承诺 |
| L2 执行层 | executionPlanCommitment（完整冻结计划承诺）、executionVersion | 存储端口按请求核对；状态端口核对 expected 版本；redaction 批次核对冻结 redaction_id |

业务子计划承诺（business_plan_commitment）由协调器从冻结 PlanBody 现算放进具体存储请求，
不经票据 L2 传递；D3b-1 端口按既有窄算法独立重算（§2.2）。

重启 WeakMap 清空：必须先经 §6 bootstrap（含 abort tuple 优先级）验证，再按当前阶段重签，
不存在持久化票据。

### 5.2 kernel 存储侧封锁与端口核对

storage 绑定维护态（扩展 D3b-1 `bindErasureCapabilityRegistry` 为
`bindErasureMaintenance(registry, {requestId, phase, planBodyCommitment,
executionPlanCommitment, executionVersion})`）后：

- **全部普通业务写端口**维护期拒绝（`ERR_ERASURE_IN_PROGRESS`，可带 request_id、
  不带任何计划内容）：commitDomain（含三层原生领域事务）、appendTriplesNative、
  setReminderState、无票 markCommandErased、gcIdempotency、clear/reset 系列、
  普通 flush 派生写、import 材料化、激活/回滚入口；
- 持票端口按下表核对，伪造/跨阶段/错端口/错承诺/旧版本/已吊销 →
  `ERR_ERASURE_CAPABILITY`；
- ledger_mode 全程保持 triple_authoritative，擦除 journal 与激活 journal 互不改写；
- 读端口不封锁（外发封锁在主进程层 §5.4）；
- `redactEventTriples`、`markCommandErased` 增加可选 token 形参：维护态绑定后
  无票/错票一律拒绝；非维护态行为与 D3a-4 封板契约完全一致（旧夹具不破坏）。

端口承诺核对细则：

- `eraseDomainObjects`：req.plan_commitment 必须等于 business_plan_commitment
  （D3b-1 快照闸门继续生效）；票据 L2 另核 execution 承诺绑定；
- `redactEventTriples`：请求携带 erasure_request_ref、execution_plan_commitment、
  冻结 redaction_id 与预分配事件 ID；存储断言与票据一致；批次目标仍由 D3a-4 快照闸门
  全量核对，票据不替代快照；
- `markCommandErased`：核对票据 L0+L2（request/port/版本/execution 承诺），
  键清单正确性由协调器按冻结计划负责；
- `updateErasureRequest`：必须携带 expected execution_version、目标状态转移与
  预分配事件 ID，存储按 §3.5 转移表校验合法性（非法跳转直接拒绝）；
- `writeErasureJournal`（journal-store 内部能力）：phase 翻转/重密封必须携带
  旧 plan_body_commitment CAS。

### 5.3 阶段 → 端口允许清单

| phase / 阶段 | 允许端口 |
| --- | --- |
| prepared | `writeErasureJournal`、`updateErasureRequest`（仅 →processing 与 abort 去向）、`blockBusinessWritesAndEgress` |
| committing·阶段 2 | `eraseDomainObjects`、`updateErasureRequest`、`writeErasureJournal`、`clearCachesAndDerivatives`（草稿动作由主进程 erasure-drafts 持票直接执行，不经 storage 端口） |
| committing·阶段 3 | `redactEventTriples`、`updateErasureRequest`、`writeErasureJournal` |
| committing·阶段 4 | `markCommandErased`、`updateErasureRequest`、`writeErasureJournal` |
| committing·阶段 5 | `clearCachesAndDerivatives`、`updateErasureRequest`、`writeErasureJournal` |
| committed（D3b-4） | 备份/归档/quarantine/治理自清理/Receipt 端口，本片一律不签 |

events 票据不能写对象、erase 票据不能 redact 事件：存储端按 port 硬隔离。

### 5.4 主进程外发双封锁与 PREPARING 门

新增 `assertErasureIdle()`，与 `assertBusinessStorageAllowed()` 串联（任一不放行即拒绝）。
PREPARING 临时门与持久维护门期间（含 prepared），以下入口全部
`ERR_ERASURE_IN_PROGRESS`：

- gp:data:command 全部领域写（含新 RequestErasure 登记）；
- gp:drafts:save / gp:drafts:delete（协调器阶段 2 走 erasure-drafts 专用函数，不走 IPC）；
- gp:data:export-portable；迁移恢复导出/legacy archive 导出；
- D2 cutover / EncryptedBackupService 备份创建、激活协调器、重置/回滚入口；
- 模型发送/Context Compiler：conversation-runner/model-gateway 链路维护期拒绝
  新的上下文编译与外发（只读历史会话不阻断）；在途任务在 prepare 屏障期排空（§3.0）；
- 任何清空/工厂重置/forceReset 入口。

只读入口（session/state/object-history）保持可用，为 D3b-5 维护态展示留路；
本片不新增对外 erasure-status IPC，状态查询仅协调器/verify 内部函数。

---

## 6. 启动恢复 bootstrap

### 6.1 时机与只读方式

- `erasureBootstrap(gateDir)` 在构造 JsonFileStorage 之前运行，与 activation bootstrap
  同层；activation 未收敛时先按 activation recovery 处理，不进入擦除恢复；
- 全程原始只读：严格读 journal（`parseErasureJournalEvidence(file)`）、探测 a/b 槽与
  keys 是否存在并核承诺（解封只在需要 resume 决策时做，bootstrap 分类本身只读哈希/信封）、
  从对象桶原始只读 erasure_request 的 status/execution_state/execution_version/
  execution_plan_commitment（离线读取，不经业务 adapter）；
- Receipt 在场证据（D3b-4）本片恒 absent，对应分支保留但夹具不可达 completed；
- journal 验证通过后，先做派生 GC：删除未被 journal 命名的槽文件（幂等、只记稳定诊断）。

### 6.2 决策优先级与九格映射（P0-e）

**先按下列顺序识别，再决定是否跑通用三方一致性检查**；v0.2.x 新窗口只增 sub_reason，
不新增 decision。**缺 key/缺槽本身不证明 abort，也不先于 abort tuple 判 preserve——
请求状态 CAS 留下的 abort tuple 才是授权继续清理的唯一权威证据**（P0-h）：

1. **journal 原文不可用或请求不可严格读取**：journal 无包装/错版本/未知字段/空 ID/坏 phase
   等 malformed，或 erasure_request 对象缺失/无法严格解析 → `recovery_required_preserve`；
2. **abort tuple 识别（先于缺件 preserve 与三方一致性）**：journal=prepared 且
   请求 status∈{recorded,withdrawn}、execution_version≥1、execution_plan_commitment=null
   → `abort_or_resume`，sub_reason 按续收敛现场取 abort_status_done（DEK/槽尚在）/
   abort_dek_revoked（keys 中 DEK entry 已缺失）/ abort_cleanup（密文槽被部分或全部删除）；
   **此时允许 key/槽缺失**：这些正是 abort 步骤 3–4 的预期中间态，只允许幂等续完 abort、
   禁止 resume、跳过三方一致性（承诺暂时不对称是 abort 协议的预期中间态）。
   **【v0.2.3 §0.7：openSlot 的 AAD 版本一律取 `journal.plan_body_baseline`（不用 request.version）；
   本步与步骤 4 的「v0 vs v≥1」判别统一改为关系分流——`body.version+1===request.version`
   为 abort_tuple，`body.version===request.version` 为 awaiting_begin，其他关系 preserve】**；
3. **非 abort tuple 的缺件**：请求仍 processing（或不满足步骤 2）时，命名槽缺失、
   keys/DEK 缺失、密文承诺不符、GCM/AAD 解密失败 → `recovery_required_preserve`
   （普通损坏可形成相同磁盘形态，缺件不得冒充 abort；不猜另一槽、不删现场）；
4. **precommit tuple**：journal=prepared + status=recorded + execution_version=0 +
   commitment=null（槽/key 完整可验）→ `precommit_crash_abort_or_reconfirm`；
5. 无 journal：槽/keys 残留 → `orphan_plan_delete`（吊销→清理→idle）；
   无槽无 keys → idle（含 abort 第 5 步完成：status recorded/withdrawn、version≥1、
   commitment null 的历史尝试现场，重新 prepare 时 version +1）；
   无 journal + processing 且无上述证据 → `recovery_required_fail_closed`；
6. 其余现场跑**通用三方一致性**，通过后按下表：

| decision | 现场 | 启动行为 |
| --- | --- | --- |
| abort_or_resume | journal prepared + processing（正常子因） | 挂锁；可 abort/resume |
| resume_or_repair_only | journal committing/committed + processing | 挂锁，只能 resume/repair，abort 稳定拒绝 |
| committed_reverify_or_recovery | D3b-4 现场，本片不可达 | 保留分支 |
| terminal_failed_no_resume | request failed | 挂锁保留现场，不自动清理 |
| recovery_required_preserve | 三方承诺不一致、位图⇔结果不符、预分配 ID 与活体冲突等 | 保留现场不删文件，普通业务拒绝 |

- 普通启动**不得**看到 journal 就自动续跑；abort/resume 都是显式入口
  （本片=verify/内部 API，D3b-5=用户确认 UI）；
- resume：解封并校验 PlanBody（含 AAD 版本绑定、预分配 ID）→ 三方一致 → 重签票据 →
  从首个“位图 false 或 stage_result 与活体不符”的阶段重放（按冻结事件 ID 识别）；
  **只执行冻结计划**：不重新扫描成员、不接受新定位符、不扩大 cutoff、不换 DEK、
  不重新生成事件 ID；
- resume 发现当前状态与 expected_count/游标不相容 → recovery_required，不做猜测修复。

### 6.3 scope drift

- 切点后 scope 内结构变化（被擦线程新消息、single object 被重建）：
  prepared 窗口只允许 abort 后重新登记；committing 之后 → recovery_required 挂锁，
  不自动继续/回滚；
- cutoff 后与 scope 无关数据天然在范围外，不构成 drift。

---

## 7. v0.2.2 裁决落定（原 v0.1 Q1–Q10 + v0.2.x 新增项）

| # | 议题 | 裁决 |
| --- | --- | --- |
| Q1 | 协调器落点 | 主进程 CJS（electron/lib/erasure/，含 erasure-drafts），kernel 只放纯函数与持票原语 |
| Q2 | PlanBody 密钥载体 | 独立随机 DEK + wrapped key 登记（可吊销），A/B 双槽提交 |
| Q3 | 草稿/缓存阶段归属 | 目标草稿归阶段 2（边界③，双模式）；view-cache/派生/会话投影归阶段 5；均入严格 stage_result |
| Q4 | 两端口加 token 签名 | 可选 token 形参 + 维护态强制；非维护态 D3a-4 行为不变 |
| Q5 | Q9 无法归属键 | v1 默认 blocking；保守全墓碑需 D3b-5 确认票据，本片出现即拒 |
| Q6 | credential_alg_version | 阶段 2/3 落 'none'，HMAC/EvidenceBody 统一 D3b-4 |
| Q7 | journal/槽/keys 事务归属 | 不进通用 FileTransaction；erasure 专用严格写盘序列 + journal 承诺 CAS |
| Q8 | redaction 批大小 | 200/批，redaction_id 冻结于 PlanBody，游标与每批 head 入 stage_results |
| Q9 | 暂停态枚举 | 不新增；journal.phase + 位图 + stage_results 为阶段权威，终点 execution_state=null |
| Q10 | abort 去向 | API 必填 recorded/withdrawn，无默认；verify 双路径覆盖 |
| N1 | 草稿不可归属 | 普通子集保留计数（TTL 兜底）；hard_delete 下 ERR_ERASURE_UNMAPPABLE_DRAFTS blocking |
| N2 | 承诺分层 | business / execution / body 三层；票据绑 execution+body，D3b-1 请求只带 business |
| N3 | 事件身份 | 全部审计/生命周期事件 ID prepare 预分配并纳入 execution 承诺，执行器只消费 |
| N4 | prepare 关闸时机 | 先装 PREPARING 门、排空在途任务再扫描；journal durable 后升级持久门 |
| N5 | 草稿文件契约 | 协调器专用严格只读器 + 父目录 fsync 原子重写；subset/global 双 mode 幂等 |
| N6 | 旧槽 GC | bootstrap 派生垃圾回收，不进 PlanBody、不触发额外重密封 |
| N7 | 阶段 1 落定时机 | 初始槽 a 直接携带位图 `10000000000` 与 plan_committed 结果（prepared_at）；journal prepared 原子落位即生效，无第二次密封 |
| N8 | abort 缺件分类 | abort tuple（请求状态 CAS）先于缺件 preserve；tuple 下缺 key/缺槽续完 abort，processing 同形态 preserve |

v0.2.2 无未决产品问题；如评审否决三层承诺或预分配方案，升 v0.3 再编码。

---

## 8. 验收矩阵（D3b-2 封板条件，verify-m3-d3b-2.cjs）

隔离 userData/tmp，B 路由激活的 triple 库驱动；逐文件 SHA-256 快照（禁用“文件大小相同”）。

| # | 验收项 |
| --- | --- |
| 1 | prepare 有序提交：PREPARING 门先于扫描；排空 dataChain/在途模型/备份任务后才重算 scope/head；门内到达的写/外发/备份/草稿 IPC 全拒；**初始槽 a 解密后位图恰为 `10000000000`、stage_results 仅含 plan_committed（prepared_at）**；槽 a/keys/journal 形状、AAD（含 execution_version）、strict Schema、三层承诺一致；请求 0→1 版本 CAS |
| 2 | PREPARING 门释放：drift/零工作/组缺失/步骤 1–2 IO 失败后无锁恢复，已写孤槽/孤 key 被同进程等价清理；journal 成功后临时门升级持久门（重启仍在） |
| 3 | prepare 崩溃窗口：孤槽无 key、槽+key 无 journal → orphan 吊销清理幂等；journal+④前 → version=0 precommit 矩阵正确，**且槽 a 解密后仍为位图 `10000000000` + 仅 plan_committed 结果（journal 落位后、请求 CAS 前崩溃不改变 PlanBody 形态，reconfirm 不重密封）** |
| 4 | **双槽重密封**：写 Y 后/切换 journal 前、切换后/删 X 前各注入崩溃；两现场 resume 均收敛、动作零写入重放、journal 命名槽完整；**旧槽残留由 bootstrap GC 清理且不产生第二次重密封、stage_result 中无 GC 字段** |
| 5 | journal 承诺 CAS：旧承诺/updated_at 不匹配拒绝零写入；不存在原地覆盖活动槽的代码路径（静态） |
| 6 | journal 在但命名槽缺失/承诺不符/GCM 失败/AAD 版本不符/keys 缺失 → preserve，绝不猜另一槽 |
| 7 | abort 全窗口（§3.4 五行）逐点崩溃注入：version=0 precommit 与 version≥1 abort_status_done/dek_revoked/cleanup 分类正确且**先于缺件 preserve 与三方一致性**；**状态 CAS 后分别在 DEK 吊销后、删除一个槽后、双槽全删后重启，均进入 abort cleanup 续完（非 preserve）**；**同一缺 key/缺槽现场若请求仍 processing，必须 preserve**（缺件不能冒充 abort）；续完 abort 幂等；DEK 吊销后 resume 被拒；journal 删除后 idle 且重新 prepare version 正确 +1 |
| 8 | committing 后 abort 稳定拒绝（ERR_ERASURE_PHASE） |
| 9 | 三方一致性：篡改 request 承诺、PlanBody execution 承诺、journal request_id、预分配 ID 任一 → preserve；旧版本/旧承诺票据 → ERR_VERSION_CONFLICT/ERR_ERASURE_PLAN_CONFLICT |
| 10 | **三层承诺隔离**：eraseDomainObjects 请求携带 execution 承诺冒充 business 承诺被 D3b-1 重算拒绝；business 承诺与 execution 承诺分别篡改均被对应层捕获；execution 承诺 canonical 输入不含 stage_results/计数/head/时间（快照变异测试） |
| 11 | **预分配事件 ID**：阶段 2/3 与状态推进事件 ID 全部等于 PlanBody 冻结值；“动作已提交、重密封前崩溃”resume 后不产生第二条事件、ID 不漂移；governance_self_cleanup_event_ids 与冻结派生集合逐字节一致 |
| 12 | 阶段 2 成功链 + 重启 resume：对象/候选/reminder/引用 + 恰好一条审计事件（count=0 同样一条）；recognize 零写入收敛、head 不二次推进 |
| 13 | 位图 true 但 stage_result 缺失/变形、result 与活体不符 → recovery；未知字段/错误计数/游标未完成置位/batches 断号 Schema 拒绝；6–11 键本片只能缺席；**初始槽 a 位图恰为 `10000000000` 且仅 plan_committed 结果存在（prepared_at，非 completed_at）**；阶段 1 结果 journal_phase 恒 prepared 且不被 committing 翻转改写 |
| 14 | 阶段 3 分批：冻结 redaction_id、逐目标预分配审计 ID；changed/already_redacted/target_omitted/nothing 计数相容；游标崩溃续跑；omitted 永不转 redacted；基线断裂 → recovery |
| 15 | 阶段 4：可归属键墓碑与重放不漂移；同键异命令冲突；缺键双无 → recovery；无法归属键 blocking 且错误文本无原始键；无确认票据 tombstone_all 被拒 |
| 16 | **草稿契约**：严格只读器对损坏 JSON/非数组/缺字段 fail-closed 且不重写文件（逐字节快照）；专用重写含 tmp fsync/rename（Windows 重试约定有注释与测试替身覆盖 POSIX 目录 fsync）；读取器无 TTL 副作用 |
| 17 | **草稿归属与双模式**：键链命中删除且 deleted+absent=planned；无键链保留计 unattributed_left、全程不读 title；hard_delete+不可归属 → blocking；subset 模式 plan 在执行缺文件 recovery、planned 空+plan 时即缺文件合法；global 模式文件缺失即幂等成功、重放零写入 |
| 18 | 阶段 5：封闭枚举逐项清/核对为空；枚举外缓存位置不得静默通过（静态核对清除点清单） |
| 19 | 静默点矩阵（§4.6）逐行夹具：零工作 prepare 拒；部分缺失无凭证不判完成；journal/草稿损坏不被静默处理；槽残留走 GC 不阻塞 |
| 20 | 终点冻结：位图恰为前 5 阶 true 单调前缀、results 1–5 在场；6–11 无法置位；processing、execution_state=null；无 Receipt/EvidenceBody/备份/归档写动 |
| 21 | 维护锁矩阵：PREPARING/prepared/committing 下 gp:data:command、gp:drafts:*、export-portable、备份/激活/重置、模型发送全部 ERR_ERASURE_IN_PROGRESS；在途任务排空夹具（备份/模型编译进行中 prepare 等待/超时释放）；只读入口可用 |
| 22 | 票据矩阵：五重核对缺一拒签；副本/跨 request/跨 phase/跨 port/错 L1/错 L2/旧版本全部 ERR_ERASURE_CAPABILITY；JSON 序列化 {} 且不入日志/IPC |
| 23 | 跨端口硬隔离：events 票据写对象、erase 票据 redact 事件、prepared 票据调 committing 端口均拒绝 |
| 24 | 恢复分类夹具：§6.2 优先级逐格——journal malformed/请求不可读恒 preserve；**abort tuple 下缺 DEK/缺单槽/缺双槽均续完 abort，而 processing 的同磁盘形态恒 preserve**；version=0/≥1 区分、idle 历史尝试现场；malformed journal 五连 preserve |
| 25 | scope drift：prepared 只允许 abort 重登；committing 后 drift 挂锁；cutoff 不重算、global 同守 cutoff |
| 26 | 哨兵：目标正文、reason、草稿标题、目标 ID 集合、命令键原文不出现在 journal、keys、状态查询、日志；密文槽为密文，明文只在协调器进程内；预分配之外无随机事件 ID |
| 27 | 平台门：Memory 生产构造器恒拒（harness 跑纯变换）；BrowserStorage 无 journal/槽/擦除接线（静态+行为双断言） |
| 28 | 静态门：main/preload 无 execute-erasure/erasure-status IPC；hardDelete 无可达入口；通用 FileTransaction 白名单与 txn/ 非激活行为零 diff；无双槽之外的 PlanBody 写路径；协调器不引用 loadDrafts/writeDrafts |
| 29 | 每个恢复/拒绝夹具前后逐文件 SHA-256 快照，正式业务桶零意外写入 |
| 30 | 全量 vitest、双 tsc=0、全部既有非 Electron M3 verify TOTAL_FAIL=0、kernel-main bundle 重建双跑零漂移 |
| 31 | 改动源码纯 LF/无 BOM、无整文件行尾翻转、git diff --check 干净、单独提交 |

## 9. 实施顺序建议（签认后参考）

1. kernel Schema 加法：journal 双槽 ref、PlanBody stage_results/preallocated_events/
   双承诺字段、请求 execution_version+execution_plan_commitment 与 Registry/Link 同步；
   新纯函数 computeErasurePlanExecutionCommitment；契约测试；
2. kernel：票据分层 record、维护态绑定与封锁、三端口持票改造、状态转移表、
   redaction/审计原语支持冻结事件 ID 与 redaction_id（旧调用方默认随机路径不变）；
3. CJS：plan-body-store（DEK/A-B 双槽/吊销/派生 GC）、journal-store（承诺 CAS）、
   erasure-drafts（严格只读器/原子重写/双模式）；
4. CJS：maintenance（PREPARING 门 + 在途登记表 + 屏障排空）；
5. CJS：bootstrap（§6.2 优先级、九格+sub_reason、三方一致、槽 GC）；
6. CJS：coordinator prepare/abort/resume + 阶段 1（预分配 ID 全量冻结）；
7. 阶段 2–5 执行器（只消费冻结 ID）与严格 stage_results；
8. verify-m3-d3b-2.cjs 全矩阵；全量回归、bundle、HANDOVER、单独提交停验。

每一步都不签 completed、不接 UI、不解封 hardDelete。
