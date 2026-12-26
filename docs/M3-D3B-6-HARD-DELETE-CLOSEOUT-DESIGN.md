# M3 · D3b-6 全链封板与 hard_delete 解封复签设计

- 版本：v0.1（启动草案）
- 日期：2026-10-09
- 基线：`1453883`；D3b-4 `PASSED/FROZEN @ 0bb5ff7`；D3b-5 第一阶段 `PASSED/FROZEN @ 5be76f2`
- 状态：**§7 六项待裁决已由用户签认（2026-10-09，全部按建议签认）；D3b-6-0 已交付并停等复验；D3b-6-1～6-4 未开工，hardDelete 继续 BLOCKED**

## 0. 目标与非目标

D3b-6 不再新增擦除阶段。它完成两件事：

1. 建立 `scripts/verify-m3-d3b.cjs`，以隔离 `userData` 证明 D2→D3a→D3b 全链在正常执行、逐阶段崩溃、跨启动恢复、导出/恢复攻击与证据丢失后均不复活目标内容；
2. 在全部证明通过并复签后，仅解封 **triple_authoritative 文件端的 ErasureRequest `hard_delete=true` 协调器路径**。

以下能力不在解封范围：

- `Kernel.hardDelete()` 与 `deleteDocumentWithArtifacts(..., true)`：继续视为旧的“业务删除”API；它们会产生含完整快照的 `hard_deleted` 事件，不是隐私擦除，继续无 IPC、无 UI、不得由生产调用；
- BrowserStorage、生产 MemoryStorage、legacy/inline/shadow/activating/recovery 模式；
- time_range v1；
- 系统外手工复制、用户自行导出的文件与第三方云端副本。它们只进入边界声明，不得被回执描述为已删除。

因此，“解封 hardDelete”在本设计中统一正名为：**解封受协调器治理的 hard_delete 请求执行能力**，不复活旧内核 hardDelete 命令。

## 1. 解封前的四道门

### 1.1 平台门

仅当以下条件同时成立，执行端口才可接受 hard_delete：

- 文件端 `ledger_mode === 'triple_authoritative'`；
- activation 三证与 D3b-3 settlement 链验证通过；
- erasure bootstrap 的 live decision 为 `idle`；
- 主进程持有全部强制组的真实扫描/执行/终验适配器；
- scope 不为 `time_range`；
- 请求 availability 为 `ready`，无 scope drift、矩阵 drift、未知引用、不可归属草稿或命令键。

任一条件不满足均在写 journal 前失败，返回稳定错误码并逐文件零写入。

### 1.2 代码门

解封只允许删除 `electron/main.cjs` 对 `req.hard_delete` 的恒拒分支，并替换为专用确认票据校验。不得删除或放宽其他模式门、维护锁、能力票据、PlanBody 承诺、Receipt 终验。

生产端确认规则冻结为：

- `hard_delete=false`：`gp-erasure-confirm-v1`；
- `hard_delete=true`：必须逐字匹配 UI 根据冻结 scope 生成的短语：global 为“彻底删除全部成长数据”，其他 scope 为“彻底删除所选数据”；
- 短语只作为一次性人机确认，不进入 PlanBody、Receipt、日志或事件正文；
- renderer 传入的 `unmappedKeysPolicy` 对 hard_delete 无权放宽闭包。任何不可归属键/草稿仍阻断。

### 1.3 能力门

当前协调器在 prepare 中手写：

```text
availableGroups = {'authoritative_business_content', 'event_content'}
```

D3b-6 必须删除这类声明式自证，改为模块私有 `buildHardDeleteCapabilityReport(deps, frozenPlan)`。报告不得由 IPC 或调用者传入，只能从真实依赖、冻结定位符与严格 Schema 派生。

每组报告形状：

```text
{
  group,
  scanner_present,
  executor_present,
  verifier_present,
  plan_bound,
  evidence_code,
}
```

只有五项均为真才进入 `availableGroups`。报告只含组名与布尔/稳定码，不含对象 ID、命令键、路径或正文；完整定位仍只在密封 PlanBody/EvidenceBody。

### 1.4 验收门

以下任一项未全绿，hard_delete 恒拒分支不得移除：

- D3b-6 新全链脚本；
- D3b-1～5 全部冻结验证；
- D2/D3a 激活、三层、导出/导入、备份恢复验证；
- kernel/web tsc 与全量 vitest；
- bundle 双跑零漂移；
- Electron 真机 hard_delete 三次启动链；
- 用户最终复签。

## 2. 十三强制组的真实能力证明

`HARD_DELETE_REQUIRED_GROUPS` 保持 13 组，不因“当前数据为空”而删组。空组也必须有可枚举、可证明为空的扫描器。

| 强制组 | 扫描/冻结来源 | 执行动作 | 活体终验 |
|---|---|---|---|
| authoritative_business_content | scope snapshot + 对象桶 + 入向引用规划 | 对象/候选/reminder 删除与引用清洗 | 目标不存在、冻结引用解除、业务审计凭证严格匹配 |
| workspace_content | thread/message/turn/context_input 闭包 | 与对象组同事务删除 | 无孤儿消息/轮次/情境，线程投影不可见 |
| drafts_and_temp | 严格只读 growth-drafts + 归属链 | global 整文件删除或冻结集合过滤；hard_delete 不允许 unattributed | 文件缺失或 planned 全 absent，unattributed=0 |
| event_content | 全部引用事件的三层快照与 disposition | body/link 墓碑化 | changed 双射、no-op 身份、审计全集均账实一致 |
| governance_erasable_content | request_id 精确治理事件集合 | 阶段 9 自清理 | 可擦 subject/reason 不在，最小信封/Receipt 引用仍在 |
| derived_index_and_cache | view-cache、会话/提醒派生态、固定导出临时根枚举 | 阶段 5 清空/重建/删除 | 固定根无目标哨兵，缓存重建无目标 |
| backup_and_recovery | backup registry 全部 active + 固定明文/临时/恢复定位符 | 批量吊销并挂同一 credential；删除 manifest 驱动明文删除 | registry 活体核凭证、wrapped_dek=null、恢复稳定拒绝 |
| idempotency_and_execution_ledger | 命令台账 ∪ event link 键，主键归一 | 除治理最小键外全部墓碑 | 重放 ERR_CONTENT_ERASED；墓碑无 fingerprint/receipt |
| candidate_domain | ProposalRecord.id 冻结集合 | 物理删除 | proposals 文件无冻结 ID/哨兵 |
| workspace_derived | reminder、session projection、alignment stub Schema 证明 | reminder 清理；投影重建；stub 仅在严格无内容/无目标身份时保留 | 重启投影无目标；stub 逐字段仍满足无内容不变量 |
| erasure_maintenance | PlanBody/EvidenceBody/keys/journal/converge sentinel | Receipt 后吊销 Evidence DEK；阶段 11 吊销 Plan DEK并清制品 | Plan 不可解且 journal/槽/哨兵不存在；Receipt=evidence_revoked |
| activation_archive | 双 purpose keys/enc + settlement chain | 同一 settlement 双 `revoke_whole` | 两 DEK revoked、wrapped_dek=null；开封/恢复拒绝；启动三证接受合法终态 |
| quarantine | 严格 records + attribution 标签 + frozen plan | `delete_whole`，正式文件物理删除 | absence marker 与文件缺失同时成立，无 stage/sidecar 残留 |

额外的 `external_residue` 不伪装成可删除组。D3b-6 维护一份静态资产断言：当前生产没有外部持久化连接器写入点；若未来出现，必须提升矩阵版本并把相应 adapter 纳入强制组。用户自行复制的数据继续作为边界声明。

## 3. hard_delete 专属不变量

### 3.1 计划不变量

- scope 仍受登记 cutoff 约束；hard_delete 表示对该冻结 scope 的所有系统可控副本做不可恢复处置，不得把切点后对象静默纳入；
- target kinds 必须等于当前矩阵的 `all` 展开，expanded kinds 必须通过当前安全下限 diff；历史旧矩阵请求必须撤回重登，不允许同请求“确认扩大”；
- `archive_plan` 恰好 INLINE、PROVENANCE 两项，固定顺序且均为 `revoke_whole`；
- `quarantine_plan` 必须 `group_present` 可判，非空时全部 locator 为 `delete_whole`；无法归属不是“全删即可”的授权，扫描损坏仍须 fail-closed；
- active backups 全部冻结；不得用 generation 推断某备份不含目标；
- drafts `unattributed_count=0`，命令键 blocking=0；
- EvidenceBody 只在签发 Receipt 前短暂可解，Receipt 持久化后立即吊销其 DEK。

### 3.2 完成不变量

hard_delete 的 completed 只能在全部 11 阶段封位且活体重验通过后签发。完成后必须同时成立：

- 永久 Receipt 可凭本机 HMAC 自验，稳定状态为 `evidence_revoked`；
- EvidenceBody 密文即使残留也不可解；PlanBody、journal、双槽、keys 与 converge sentinel 均已收敛；
- 备份恢复、归档开封、同命令重放均稳定拒绝；
- portable/full_audit 导出不含目标正文、哈希或关系；导入到空 triple 库不复活；
- 应用再次启动为 idle，不安装维护锁；普通写可继续；
- Receipt 不得声称系统外副本已删除。

`failed` 不签 Receipt；`recovery_required` 不解锁；不存在 `partially_completed` 成功态。

## 4. `verify-m3-d3b.cjs` 全链结构

脚本使用唯一隔离 `userData`，不得触碰生产自用库。它既是伞编排器，也是 D3b-6 独有端到端验证器。

### A. 冻结片回归

子进程运行 D3b-1、D3b-2 伞、D3b-3-3-1、3-3-2、verifiers、D3b-4、D3b-5 CJS 与 Electron E2E。每个脚本必须 exit=0；不能只匹配输出文本。

### B. 建库与丰富造数

真实走 D2 迁移与 D3a 激活 route A，创建覆盖矩阵全部位的数据：普通对象、线程/消息/轮次/情境引用链、候选、reminder、草稿链、link-only 与 present body 事件、命令台账、view-cache、active 加密备份、双 purpose 归档、quarantine（belongs/clean/opaque 对照）、alignment stub、治理请求事件。所有目标埋互异随机哨兵。

### C. 三类 scope

- single：证明精确对象闭包，幸存对象与无关引用不受影响；
- conversation_thread：证明线程本体、消息、轮次、被使用/直挂情境及有向来源闭包；共享祖先不拉入他线程兄弟；
- global soft：证明 cutoff 后新增对象不被纳入，归档按过滤重播种；
- global hard_delete：单独新库执行，证明 13 强制组全部可用与不可恢复终态。

hard_delete 不与前述 soft 请求复用已被修改的库，避免“前一请求已清空”掩盖强制组执行。

### D. 逐阶段崩溃矩阵

对阶段 1–11 至少覆盖每阶段“业务提交后、PlanBody 重密封前”的硬杀窗口；对多文件事务另外覆盖其唯一提交点前后：

- backup registry rename；
- archive enc/keys/manifest/pointer；
- quarantine sidecar/stage/formal rename；
- Receipt 落盘后 Evidence DEK 吊销前；
- converge sentinel 落盘后，双槽/journal/哨兵逐项删除失败。

每个窗口均要求：重启 bootstrap 分类确定、同请求 resume 收敛、无重复审计/重复吊销/身份漂移、最终 completed 或明确 recovery_required；恢复前后目录 SHA 用来证明拒绝路径零写入。

### E. 不复活攻击

- 使用擦除前 portable/full_audit 包导入；
- 使用擦除前 active backup 恢复；
- 直接调用归档开封；
- 同 idempotency key 重放；
- 篡改 redacted→omitted、替换墓碑/审计 link、伪造 Receipt/Evidence；
- 删除 HMAC key、Evidence 密文、Plan 槽及 settlement manifest；
- 重启两次并再创建新业务对象。

预期分别为稳定拒绝或合法验证态；不得出现目标正文、关系、哈希或可解密 DEK。

### F. 字节、投影与文案

- 对 growth-data、备份、归档、quarantine、草稿、缓存、导出包递归扫描哨兵；
- Session、ObjectHistory、擦除列表/详情/Receipt UI 无目标内容；
- hard_delete UI 显示 13 强制组、边界声明、输入短语确认与 evidence_revoked；
- soft UI 禁“不可恢复/彻底删除”；
- preload/renderer 无 DEK、redact、revoke、PlanBody、能力票据原语；
- 旧 `Kernel.hardDelete` 与 document hard delete 无生产调用点、IPC、按钮或 preload 桥。

## 5. 代码切片（逐片验收）

| 切片 | 内容 | 停点 |
|---|---|---|
| D3b-6-0 | kernel 纯函数：`HardDeleteCapabilityReport` 严格 Schema、十三组完备性/重复/未知组检查；外部残留静态声明；单元负例 | 不接生产、不解封 |
| D3b-6-1 | coordinator 真实能力报告构造；把 13 组与实际 scanner/executor/verifier/PlanBody 定位符逐项绑定；缺任一组零写入拒绝 | main 仍恒拒 hard |
| D3b-6-2 | `verify-m3-d3b.cjs` B～F 全链与崩溃注入；修复其揭示的真实缺口，但不得借机扩大功能 | hard 仍恒拒 |
| D3b-6-3 | main 专用短语票据与 UI 强制组展示；移除 hard 恒拒；仅 triple 文件端可达；Electron 真机三启动链 | 等复验，不自动封板 |
| D3b-6-4 | 全量回归、AOCI 增量维护、HANDOVER 封板；用户最终复签后标 `PASSED/FROZEN` | M3 D3b 闭环 |

每一片独立提交、一片一验收。D3b-6-3 之前所有生产版本仍返回 `ERR_ERASURE_HARD_DELETE_BLOCKED`。

## 6. 最终验收矩阵

1. 旧 kernel hardDelete 生产不可达，且静态扫描证明无 IPC/preload/UI/主进程调用。
2. 仅 triple_authoritative 文件端接受 hard_delete；其余模式稳定拒绝且零写入。
3. 13 组能力报告恰好全集，未知/重复/缺组/仅有 scanner 无 verifier 均拒绝。
4. 空组必须由真实扫描器证明为空，不能以缺 adapter 冒充为空。
5. global hard 请求冻结当前矩阵 all kinds，cutoff 后数据排除；旧矩阵请求需重登。
6. 双归档 purpose 同 settlement revoke_whole；任一 DEK/密文/manifest/pointer 篡改阻断 completed。
7. 全部 active 备份吊销并挂同 credential；恢复稳定拒绝；明文定位符由 manifest 全收敛。
8. quarantine 全包删除，absence marker、正式文件缺失、stage/sidecar 无残留同时成立。
9. 命令台账除治理最小项外均墓碑；同键重放 ERR_CONTENT_ERASED。
10. 对象、workspace、候选、reminder、草稿、事件三层、治理自清理与缓存全部无目标哨兵。
11. PlanBody/EvidenceBody DEK 均吊销；Receipt 初始验证态 evidence_revoked，HMAC 缺钥为 key_unavailable。
12. 阶段 1–11 崩溃窗口逐一可续跑，未收敛保持锁，绝不签 partial。
13. completed 后两次重启均 idle，普通写可继续；任一永久 Receipt 损坏则 fail-closed。
14. 擦除前导出/备份/归档/命令重放均不能复活目标。
15. portable 导入保持 redacted，不转 omitted，不重建 event-ledger。
16. Session/ObjectHistory/UI/日志/错误消息无目标 ID 映射与正文泄漏。
17. hard_delete 短语错误、缺失、scope 不符均零写入拒绝；确认短语不落盘。
18. Browser/Memory/legacy/shadow/activating/recovery 全拒；生产 Memory 恒拒不变。
19. external_residue 仅作边界声明；Receipt 不宣称系统外副本已删除。
20. 全量 vitest、三包 tsc、全部 verify-m3、bundle 双跑、行尾/BOM、`git diff --check` 全绿。

## 7. 需要评审裁决的 6 项

| Q | 建议裁决 |
|---|---|
| Q1 解封名称 | 文档/UI 称“彻底删除（受治理擦除）”；代码继续用 `hard_delete`。旧 `Kernel.hardDelete` 永久不解封。 |
| Q2 scope | hard_delete 允许 single/thread/global，但都执行 13 组闭包；global 使用“全部成长数据”短语，其他 scope 使用“所选数据”。 |
| Q3 cutoff | hard_delete 仍严格守登记 cutoff，不吞切点后数据；若用户要包含新数据，撤回重登。 |
| Q4 external residue | 系统外副本不阻断 completed，但必须在预览与 Receipt 边界声明中明确排除；新增生产连接器前须提升矩阵。 |
| Q5 alignment stubs | v1 严格 Schema 证明只含事件对齐元数据时保留；若出现对象/正文/关系字段，能力报告立即失效并阻断。 |
| Q6 失败修复权限 | D3b-6 全链探针可修真实缺口，但每个跨冻结片修复必须独立提交并重新跑对应冻结验证；不得顺手重构。 |

建议按以上六项签认。签认前，本文件保持设计稿状态，`ERR_ERASURE_HARD_DELETE_BLOCKED` 与 main 恒拒分支不动。

## 8. 六项裁决签认与切片进度（2026-10-09 起）

**签认**：Q1–Q6 六项全部按上表建议签认（用户裁决，见本轮会话记录）。据此冻结：

- 文档/UI 称「彻底删除（受治理擦除）」，代码继续用 `hard_delete`；旧 `Kernel.hardDelete` 永久不解封。
- hard_delete 允许 `single_object` / `conversation_thread` / `global`，三者都执行 13 组闭包；global 用「彻底删除全部成长数据」、其他 scope 用「彻底删除所选数据」。
- hard_delete 严格守登记 cutoff；要包含切点后数据必须撤回重登。
- 系统外副本不阻断 `completed`，但必须在预览与 Receipt 边界声明中明确排除；新增生产连接器前须提升矩阵版本。
- alignment stub 只在严格无内容/无目标身份时保留；一旦出现对象/正文/关系字段，能力报告立即失效并阻断。
- D3b-6 全链探针可修真实缺口，但每个跨冻结片修复必须独立提交并重跑对应冻结验证；不得顺手重构。

**切片进度**：

| 切片 | 状态 | 说明 |
|---|---|---|
| D3b-6-0 | **PASSED / FROZEN @ `0e415f5`** | kernel 纯函数层 `packages/kernel/src/schema/erasure-hard-delete-capability.ts`：逐组能力报告严格 Schema、13 组完备/重复/未知硬门、外部残留静态声明、**只复用权威冻结 Schema**（closeout-3 删除三份同构副本）、平台保守下界。`scripts/verify-m3-d3b-6-0.cjs` **68** 断言 + **54** 单测。 |
| D3b-6-1 | **已交付，停等复验（封板结论见 §8.4）** | coordinator 真实能力报告接线：删除手写两组自证 → 模块私有 `probeGroupCapability` / `buildHardDeleteCapabilityReport` / `buildHardDeleteAvailableGroups` 逐组、逐项从真实 deps + 冻结 PlanBody 派生四项布尔；**仅 `hard_delete=true` 才进此门**（软擦除不探测）；缺组在 journal/槽/DEK/锁/请求状态**全部写入前**以 `ERR_ERASURE_GROUP_UNAVAILABLE` 拒绝并稳定列出缺组。`scripts/verify-m3-d3b-6-1.cjs` **42** 断言。**生产 hardDelete 仍 BLOCKED**。 |
| D3b-6-2 | 未开工（原 §4 B–F 见 §8.5 重定级） | 见 §8.5。 |
| D3b-6-2a | **已交付 `f365a77`，验收为“部分交付通过但 D3b-6-2 未完成”** | `scripts/verify-m3-d3b.cjs` 伞形有价值的子集：A 段子进程跑 14 个冻结片（只认 exit=0）、G 段 hard-delete **能力门失败**注入（零写入/稳定码/无敏感回显/承诺篡改 fail-closed）、H 段缺组拒绝后**重启分类稳定** + 二次拒绝确定性、I 段 **soft 正常链**无回归、J 段静态门。**86** 断言。**未实现**阶段级崩溃矩阵与 §4 B–F，见 §8.5。 |
| D3b-6-2b | **closeout-3 已交付（`6970d86`+；封板仍阻塞于 Electron E2E）** | `verify-m3-d3b.cjs` D 段：既有 **soft 擦除链阶段级崩溃矩阵**（4 窗口：reseal / journal CAS(committing-scoped) / converge slot delete / journal remove），每窗口 **注入→一次性失败→重启→resume→账实核验**，断言命中声明位置、稳定抛错、未谎报完成、bootstrap 分类确定、resume 收敛 completed、**身份零漂移**（id/commitment 逐字一致 + version 单调）、**无重复吊销**（逐冻结备份核本 credential **恰一次**，夹具写 2 份真实 active backup）、**无重复审计**（**先扫活体全集**再与冻结 `redaction_audit_event_ids` 精确双射 + target 双射 + **非预分配 ID 反例**）、收敛后制品清空、普通写恢复、目录 SHA 推进。A 段含 Electron E2E 槽位，**跳过即非零退出**。**封板债**：Electron E2E 宿主阻塞（复验两次 `Target crashed`），需 exit=0 方可封板。 |
| D3b-6-3 | 未开工（**前置于三组证据片，不得先做**） | 原计划"移除恒拒"必须推迟：三组能力仍缺失时开放入口只会得到必然被拒的死入口。见 §8.5 路线。 |
| D3b-6-4 | 未开工 | 全量回归、AOCI 增量维护、HANDOVER 封板、用户最终复签。 |

**D3b-6-0 揭示的关键事实（供 6-1 绑定用）**：当前平台 13 组中恰好 `workspace_content` 与 `erasure_maintenance` 无独立三件套；`derived_index_and_cache` 无 prepare 期冻结定位符；`backup_and_recovery` 的真实适配器尚未注入生产 runtime。四组必须缺组拒绝，不得并入邻组冒充齐备。另：`deps.backupService` / `deps.deletionRunner` / `deps.clearRuntimeCaches` 在生产 `erasure-runtime.cjs` 中尚未注入，`backup_and_recovery` 与 `quarantine` 的真实适配器要到 6-1 才可判 `adapters_complete`。

### 8.1 D3b-6-0 复验打回与 closeout（2026-10-09）

首版 41 断言全过，但复验查出 **3 个 P0**——关键是它们都被测试固化成了正例，所以"测试全绿"没能拦住。已全部修复并新增反例：

| # | 问题 | 修复 |
|---|---|---|
| P0-1 | **通用字段存在不能证明具体组已绑定**：`target_groups: []` 会让 workspace_content / candidate_domain / idempotency / workspace_derived 四组同时判 `plan_bound`；`stage_results: {}` 也会让 cache/maintenance 判真。 | `isGroupPlanBound` 改为逐组、逐结构判定（`GROUP_PLAN_PREDICATES`）：核具体 group 名与对应字段（candidate→`proposal_ids`、ledger→`command_keys`、derived→`reminder_keys`）；没有独立冻结定位符的组恒判未绑定。`stage_results` **退出 prepare 期证据面**（它是动态执行结果）。 |
| P0-2 | **平台事实表提前宣称缺失依赖完整**：注释已承认 backupService/deletionRunner/clearRuntimeCaches 未注入，静态表却把 backup_and_recovery / quarantine / derived_index_and_cache 标 `adapters_complete`。 | 平台基线改为**保守下界**：只有"scanner/executor/verifier 真实存在 + 有 prepare 期冻结定位符 + 生产 runtime 已注入"三条同时成立才 complete。故 `backup_and_recovery`→`scanner_missing`、`derived_index_and_cache`→`plan_binding_missing`、`workspace_content`/`erasure_maintenance`→`not_implemented`。布尔由显式缺项表 `HARD_DELETE_EVIDENCE_MISSING_ITEMS` 派生，不用布尔堆叠。 |
| P0-3 | **v1 出现连接器写入点仍被放行**：误读 Q4 为"不阻断 completed"，导致 `coverage-v1` 下 `connector_write_points` 非空仍返回完整 availableGroups。 | 签认口径是"当前 v1 **静态证明无**外部持久化写入点；未来新增生产连接器必须先提升矩阵并纳入治理"。故 v1 非空一律 `ERR_ERASURE_GROUP_UNAVAILABLE`，错误文案明示"须先提升覆盖矩阵版本并把相应 adapter 纳入强制组"；未来版本须显式立法新分支。 |

新增反例（评审要求逐条落实，见 `verify-m3-d3b-6-0.cjs` E1–E4 / F2–F4 / D4 与单测同名用例）：
- `target_groups=[]` 不证明 workspace/candidate/ledger/derived；
- 只有 authoritative/event target group 不证明 workspace；
- `stage_results={}` 不证明 cache/maintenance（该字段已退出证据面）；
- 缺 backup/quarantine/cache 运行时依赖的平台报告不得标 complete；
- v1 非空 connector 写入点拒绝。

**closeout 后状态**：verify **49/49**、单测 **39**、全量 vitest **1269**、kernel/web 双 tsc=0、bundle 重建零 diff `a06ac1ddc5f51ffe`、7 个冻结 d3b 脚本全绿。`main` 恒拒与 hardDelete BLOCKED 保持不动。

### 8.2 D3b-6-0 closeout-2（复验再打回 2 个 P0；仍未接生产、未解封）

closeout 后复验（专项 49/49、bundle 零漂移通过）以最小运行探针查出 **2 个 P0**：

| # | 问题 | 探针发现 | 修复 |
|---|---|---|---|
| P0-1 | **组谓词接受伪造定位符形状**：只检查键非 null，没有严格解析类型与闭合。 | `proposal_ids='forged'`、`command_keys=7`、`reminder_keys={}` 分别让 candidate/ledger/workspace_derived 返回 **true**；`archive_plan=[]` 返回 true；quarantine 的 `locators='x'`/`records_commitment=0` 返回 true。 | 复用冻结 Schema 严格解析：`StrictTargetGroupEntrySchema`（与真实 `ErasurePlanTargetGroupSchema` 同构：同必填键集 + `.strict()` + 逐元素类型，含 `unlink_instructions` 判别联合）、`StrictDraftsPlanShape`；archive 走 `ErasureArchivePlanSchema`，quarantine 走 `ErasureQuarantinePlanSchema`；drafts/governance/redaction/backup 数组逐元素严格。 |
| P0-1b | `archive_plan=[]` 对 hard_delete 竟判绑定。 | 空数组被当"已冻结" | hard_delete 必须**双 purpose 且全部 `revoke_whole`**；`[]`、单 purpose、`reseed_filtered`、`none` 均未绑定。 |
| P0-2 | **备份组基线把真实缺项写反了**。 | 生产 runtime **已注入** `listActiveBackups`（scanner 在场），但 coordinator 未收 `backupService`/`deletionRunner`（executor 假），活体终验 `verifyErasureRevocation` 不成立（verifier 假）；旧报告输出 scanner=false/executor=true/verifier=true。 | 平台基线从"单一 evidence_code → 全局缺项表推导"改为**逐组显式四项布尔** `HARD_DELETE_GROUP_BASELINE`，`buildPlatformHardDeleteReport` 逐字读取；`evidence_code` 由 `baselineEvidenceCode` 按"最严重优先"归并（verifier>executor>plan_bound → `verifier_missing`），**归并单向**——不得由单码反推布尔（那正是此前的错误路径）。 |

closeout-2 反例（`verify-m3-d3b-6-0.cjs` E11–E20 / F2–F6 + 单测同名用例）：
- 五类伪造形状（`proposal_ids='forged'` / `command_keys:7` / `reminder_keys:{}` / `locators:'x'`+`records_commitment:0` / target_groups 条目含未知字段）全部未绑定；
- `archive_plan=[]` 未绑定；合法值必须双 purpose 双 `revoke_whole`；
- quarantine 完整严格计划才绑定（`group_present=true` 时前像 SHA 非零、双承诺、合法 disposition）；
- 备份组基线四布尔：scanner 真、executor 假、verifier 假、plan_bound 真；
- `not_implemented` 组 `plan_bound` 与 `isGroupPlanBound` 实际结果一致（workspace=false / maintenance=承诺在场时 true）。

**closeout-2 中修掉的两处自身缺陷**：①`StrictTargetGroupEntrySchema` 初版漏掉 `unlink_instructions`（真实条目的必填键），`.strict()` 把所有合法条目判非法；②基线 `evidence_code` 字面量与归并函数不一致（`executor_missing` vs `verifier_missing`），已统一为"归并函数产出、基线不存字面码"。

### 8.3 D3b-6-0 closeout-3（复验查出同构副本漂移，合法 PlanBody 被判非法）

closeout-2 后复验（两项 P0 已正确反转、61/61 PASS、bundle `bcef3e463e068071` 零漂移）再查出 **1 个新 P0**：声称"复用冻结 Schema"，实际仍是本地复制副本，且**已经漂移**。

| 漂移点 | 权威 Schema（`erasure-journal.ts`） | 本地副本（错误） | 后果 |
|---|---|---|---|
| `set_null` | `container: z.literal('single').optional()`（**允许 `container:'single'`**） | 无该字段，且 `.strict()` | 正常入向引用清洗被判非法 |
| `drafts_plan` | 必填 `file_present_at_plan` | 缺该键 | 真实草稿计划被 `.strict()` 拒 |

决定性探针（本地副本期间实跑）：`realDraftsPlan=false`、`realSetNull=false`——hard_delete 会在**实际可执行**时错误报 `plan_binding_missing`。这是三轮 P0 里后果最重的一处：它把能力门从"过严只是多拒"变成"正常计划被拒"。

**修复（按 closeout-3 最小要求）**：
1. 从 `erasure-journal.ts` 导出 `ErasurePlanTargetGroupSchema` 与 `ErasureUnlinkInstructionSchema`；`ErasureDraftsPlanSchema` 本已导出；
2. 删除本模块三份本地复制 Schema（`StrictUnlinkInstructionSchema` / `StrictTargetGroupEntrySchema` / `StrictDraftsPlanShape`），一律直接复用权威 Schema；
3. 新增合法正例：`file_present_at_plan=true/false` 的真实 drafts plan 均可绑定；`set_null` 携带与不携带 `container:'single'` 均可绑定；`remove_array_members` 判别支可绑定；非法 `container:'array'` 仍拒；
4. 保留五类伪造负例，复用权威 Schema 后仍全部 false；
5. 增加**反漂移静态守卫**：`HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS` 列出禁止在本模块本地声明的权威 Schema 名（`ErasurePlanTargetGroup` / `ErasureDraftsPlan` / `ErasureUnlinkInstruction` / `ErasureQuarantinePlan` / `ErasureArchivePlan`）+ `HARD_DELETE_LOCAL_SCHEMA_ALLOWLIST`（本模块自有 API Schema 白名单）；verify E24/E25 扫描源码执行该守卫，单测同名用例反向校验。

**教训（同构副本 = 必然漂移的重复定义）**："同构"只是我的主观断言，没有任何机制保证它跟上权威变更。两轮 P0 分别命中了我的副本少了权威字段、漏了权威必填键——方向一致：副本总是滞后于权威。正确做法只有一种：import 权威 Schema，本地零复制。

**closeout-3 后状态**：verify **66/66**（61→66）、单测 **54**（51→54）、全量 vitest **1284**（1281 基线净增 3）、kernel/web 双 tsc=0、kernel bundle 重建零 diff `e0a69f668ebad7e3`、verify-kernel-main 两条 PASS、7 个冻结 d3b 脚本全绿、`git diff --check` 干净。复验决定性探针 `realDraftsPlan=true`、`realSetNull=true`，五类伪造仍为 false。`main` 恒拒与 hardDelete BLOCKED 保持正确。**完成本轮后再次申请 D3b-6-0 封板。**

### 8.4 D3b-6-1 交付与封板结论（用户裁决：选择甲）

**裁决（2026-10-09）**：D3b-6-1 只完成"真实能力报告接线 + 缺组零写入拒绝"，**不在本片扩建三组证据，也不让 hardDelete 生产可达**。三组证据另起后续片设计；不得在 6-1 临时并组、借动态 stage result 冒充冻结定位符，或升 PlanBody 版本。

**交付内容**：

1. **删除声明式自证**：`erasure-coordinator.cjs` 原第 649 行 `new Set(['authoritative_business_content','event_content'])` 已删除。
2. **模块私有能力构造器**（全部在 coordinator 内，`module.exports` 仍只有 `createErasureCoordinator`）：
   - `isPort(fn)`：只认真实函数，不认字符串/常量冒充；
   - `probeGroupCapability(group, deps, plan)`：逐组、逐项从**真实依赖**与**冻结 PlanBody 定位符**派生 `scanner/executor/verifier/plan_bound` 四项布尔；
   - `buildHardDeleteCapabilityReport(deps, plan)`：13 组遍历，`evidence_code` 由 `B.baselineEvidenceCode` **单向归并**（布尔→码），不得由码反推；
   - `buildHardDeleteAvailableGroups(deps, plan)`：收斂为 availableGroups（含平台外部残留在界声明）。
3. **仅 `hard_delete=true` 才进此门**：接线初版无条件构造，导致 D3b-4 软擦除 happy path 撞上"6 个必续组不完整"。按裁决口径①修正为条件门——软擦除完全不进此门，其资格由既有 `execution_availability`/drift/blocking/unmapped 等 fail-closed 检查负责。
4. **backup 组四项独立负例**（口径③）：scanner 真的调用一次（非数组/抛错都算不可扫描）；executor 要求批量吊销与明文删除器**同时**在场；verifier 要求活体 `verifyErasureRevocation`；plan_bound 冻结 candidate IDs + credential。四项全真才升级（G0 证明可升级，G1/G2/G3/G4 证明缺项各自 false）。
5. **三组继续如实缺组**：`workspace_content`（无独立三件套/无独立定位符）、`derived_index_and_cache`（有 scanner/executor/verifier 但无 prepare 期冻结定位符）、`erasure_maintenance`（无可绑定组级适配器）。专项 H 段用"其它 10 组全被赋满"的探针证明三组仍按各自真实缺口形状阻断，**不被邻组或阶段结果代偿**。
6. **测试注入点 `deps.__probeGroupCapability`**：仅用于两类决定性测试——"soft delete 根本不探测"（D 段）与"hard delete 必然探测"（E 段），并静态锁定生产 runtime 不得设置该字段（I3）。

**回归决定性测试**：
- **D3b-4 回归一度失败**，根因是接线位置错误（无条件构造门）→ 已修生产代码，d3b-4 恢复 **92/92**；
- **D3b-2 step3 静态门**（`D4 coordinator 不得出现 hardDelete 字面量`）因新代码 `hardDelete: true` 触发。按裁决要求**修门而非改生产代码**：合法更新该时点断言——允许 capability/coverage 数据出现 `hard_delete`，继续禁止 hardDelete 执行方法/端口；并新增 `D4b` 反向锁定"hard_delete 必须经过能力门"。已在脚本注明这是 D3b-6 的合法语义演进，不是放宽执行边界；
- 另修掉两处本片自身缺陷：`buildHardDeleteCapabilityReport` 初版误用 `probe.scanner`（函数对象）而非 `probed.scanner`；quarantine 探针对**对象实例** `deps.quarantineStore` 误用 `isPort`（函数判据）导致该组永远缺组。

**D3b-6-1 封板结论**：

> 真实能力报告已接入，hard-delete 缺组拒绝可信且零写入；生产 hardDelete 仍 BLOCKED，等待后续三组证据片完成。

**验证数字**：`verify-m3-d3b-6-1.cjs` **42/42**（A 真实 probe 缺组三组/B 错误无定位符泄漏/C 零写入四件/D soft 不探测/E hard 必探测/F 伪造报告无效/G backup 四项独立/H 三组不代偿/I 生产静态门/J 行尾 BOM）；全量 vitest **1284**；kernel/web 双 tsc=0；bundle 重建零 diff `d7c6b8f2373ac25e`；9 个冻结脚本全绿（含 d3b-6-0 68）。

**遗留待办（后续片，不在 6-1）**：`deps.listActiveBackups` 抛错时 `buildFrozenPlan` 第 687 行裸调用不包装稳定错误码（G1c 已如实固定为断言）；`plaintext_temp_recovery_locators` 的 prepare 期冻结（当前不在 PlanBody schema，故 backup 的 plan_bound 只认两个真实键）。

### 8.5 D3b-6-2 复验打回与设计增量重定级（2026-10-09）

复验确认 `f365a77` 的 A/G/H/I/J 有价值（尤其缺组拒绝零写入、重启稳定、两次 soft 收敛），但三项未满足当前口径：

| # | 问题 | 定性 |
|---|---|---|
| P0 | 缺少阶段 1–11、业务提交后重密封前、多文件提交点、Receipt/Evidence DEK、收敛删除窗口的故障注入。G 段均在 journal/槽/DEK 生成前触发普通异常，**不能证明 durable commit 后的重启续跑** | 功能缺口 |
| P0 | 设计 §4 仍冻结 B 建库/C 三类 scope/D 崩溃矩阵/E 不复活攻击/F 递归哨兵与 UI 边界；本次以 A/G/H/I/J 标注"已交付"属**未签认的范围替换** | 流程/纪律问题 |
| P1 | A 段明确包含"D3b-5 CJS **与 Electron E2E**"，当前只跑 verify-m3-d3b-5.cjs，未覆盖真实主进程/safeStorage/跨启动/UI 生命周期 | 覆盖缺口 |

**裁决（接受复判建议）**：

1. `f365a77` 定级为 **D3b-6-2a：伞形回归、能力门失败注入、重启稳定、soft 正常链**。它是有效子集，但不是 §4 意义上 D3b-6-2 的完成态。
2. **D3b-6-2 的剩余范围**（本设计增量新增，须随后续片一并签认）：
   - **D3b-6-2b**：既有 **soft 擦除链阶段级崩溃矩阵**——对阶段 1–11 覆盖"业务提交后、PlanBody 重密封前"硬杀窗口；对多文件事务额外覆盖唯一提交点前后：backup registry rename、archive enc/keys/manifest/pointer、quarantine sidecar/stage/formal rename、Receipt 落盘后 Evidence DEK 吊销前、converge sentinel 落盘后双槽/journal/哨兵逐项删除失败。每个窗口执行 **注入→重启→resume→账实核验**，要求 bootstrap 分类确定、同请求 resume 收敛、无重复审计/重复吊销/身份漂移、最终 completed 或明确 recovery_required；恢复前后以目录 SHA 证明拒绝路径零写入。
   - **D3b-6-2c**：A 段补入 `verify-m3-d3b-5-electron.cjs`（Electron E2E），使伞形覆盖真实主进程/safeStorage/跨启动/UI 生命周期。
3. **三组证据片另立**（本设计增量明确安排，因三组缺失使原 §4 的 hard_delete B–F 客观不可执行）：

   | 片 | 目标组 | 内容 | 停点 |
   |---|---|---|---|
   | D3b-6-5 | `workspace_content` | 立法独立 prepare 期定位符 + scanner/executor/verifier 三件套（当前对象删除并入 authoritative 组 kinds，无独立证据） | 不并入邻组 |
   | D3b-6-5b | `derived_index_and_cache` | 为缓存/派生态设计 prepare 期冻结机制（当前 `stage_results` 是动态结果，不可作冻结证据） | 不借 stage_results |
   | D3b-6-5c | `erasure_maintenance` | 组级适配器与定位符（当前收敛属 journal 事务收尾，无可绑定组证据） | 不泛化 journal 事务 |

4. **路线修正**：三组全部齐备并各自冻结验证通过后，才执行原 §4 的 **hard_delete B–F 全链**（建库造数、三类 scope 含 hard_delete、崩溃矩阵、不复活攻击、递归哨兵与 UI 边界）；**在此之前不进入"移除恒拒"**——否则 UI/main 会开放一个仍必然被三组能力门拒绝的死入口（复判明确点出，接受）。

5. **D3b-6-2 的准确结论**：**部分交付通过，但 D3b-6-2 未完成；hardDelete 继续 BLOCKED。**

### 8.6 D3b-6-2b closeout（复验打回 3 P0 + 2 收紧项）

复验确认重定级方向正确，`reseal_after_business` 与 `converge_slot_delete` 有效，但另两个窗口未命中声明位置、Electron E2E 未通过。

| # | 问题 | 修复 |
|---|---|---|
| P0 | `journal_cas` 注入无条件替换 `rewriteJournalCAS`，第一次调用实际是 `executeBusiness` 开头的 **prepared→committing 相位翻转**（业务删除与 reseal 均未发生） | 改为按调用参数限定 `expected.phase === 'committing'`；并新增**窗口位置断言**：`target_gone=true`、`note_alive=true`（NOTE 在 single_object 范围外应幸存）、`both_slots=true`（reseal 已切槽但 journal 未跟上） |
| P0 | `journal_remove` 场景同时注入首个 `deleteSlot` 与 `removeErasureJournal`，必先在 deleteSlot 抛错，journal remove **永不可达**——实为 `converge_slot_delete` 的重复覆盖 | 移除 deleteSlot 注入，仅注入 `removeErasureJournal`；新增窗口位置断言：`slot_a=false slot_b=false journal=true`（双槽真实删除成功、仅 journal 移除失败） |
| P0 | `SKIP_ELECTRON_E2E=1` 时调用 `ok(..., true)`，**计入 PASS 且整片 exit=0** | 跳过改为打印 `[INCOMPLETE]` 并**在收尾抛错 → 非零退出**，不进入 PASS 计数；封板必须取得一次真实 Electron E2E exit=0 |
| 收紧 | "无身份漂移"只查 `completed + receipt_ref 是字符串` | 改为逐项比对：`id` 与 `execution_plan_commitment` **逐字一致**；`execution_version` **单调不倒退**（阶段推进本就伴随 +1）；`receipt_ref` 从 null 到签发合法、既存在则不得改变。并新增**无重复吊销**（registry key_revoked 计数不减）与**无重复审计**（`body_redacted` 计数不减） |
| 收紧 | 注释宣称覆盖 `evidenceBodyStore.revokeEvidence`（Receipt 落盘后、DEK 吊销前）但无对应注入分支 | **删除该声明**，并在注释中显式列出"未实现窗口"：Receipt/Evidence DEK 窗口、archive enc/keys/manifest/pointer、quarantine sidecar/stage/formal rename 的多文件提交点前后——留待后续片，注释不得扩大覆盖面 |

**closeout 后实测（4 个窗口全部命中声明位置）**：

```
D[reseal_after_business]：注入窗口稳定抛错  EIO:injected: reseal
D[reseal_after_business]：身份零漂移  crash{id=a9200ac4,commit=0a312dc2,v=1,rr=null} final{id=a9200ac4,commit=0a312dc2,v=2,rr=e615d3cb}
D[journal_cas_after_reseal]：注入窗口稳定抛错  EIO:injected: journal CAS after reseal (committing)
D[journal_cas_after_reseal]：窗口位置正确  target_gone=true note_alive=true both_slots=true
D[journal_remove_after_converge]：窗口位置正确  slot_a=false slot_b=false journal=true
```

**Electron E2E 状态（未通过，如实记录）**：本机 `verify-m3-d3b-5-electron.cjs` 报 `Process failed to launch!`（Playwright/Electron 启动器故障，与 D3b-5 封板时记录的宿主故障同族）。已确认无残留 Electron 进程后重试仍失败。**不伪造通过**：`runElectronE2E` 在跳过时以非零退出收尾，缺口对本片可见且不可忽略。

**封板状态**：D3b-6-2b **代码与断言已就绪（138 断言，含 14 个冻结片子进程全绿），但 Electron E2E 未取得 exit=0 → 暂不封板**。需在可启动 Electron 的宿主重跑 `scripts/verify-m3-d3b-5-electron.cjs` 取得 exit=0 后方可封板。
