'use strict';
const fs = require('fs');
const path = require('path');
/**
 * D3b-2 步骤 6：ErasureCoordinator 主编排（设计 v0.2.3 §3、§5）。
 *
 * 本片只做阶段 1（plan_committed）的 prepare / abort / reconfirm / resume：
 *   prepare   recorded(ready) → 门内冻结计划 → 槽a/keys/journal prepared → begin CAS → processing
 *   reconfirm precommit 崩溃后重放 begin CAS（不重密封槽）
 *   abort     仅 prepared：状态 CAS（若需要）→ 吊销 DEK → 删双槽 → 最后删 journal → 解锁
 *   resume    重新解封校验同一份冻结计划（阶段 2–5 执行器在步骤 7，本片只验签）
 *
 * 硬边界：不落业务桶、不迁出账本、不写激活元组、不签 completed/Receipt、不新增 IPC、
 * 不实现 Browser/Memory 生产路径；hardDelete 继续 BLOCKED。
 *
 * 所有持久化产物只经 erasure-journal-store / plan-body-store / erasure-fs 的严格序列；
 * 全部 Schema/承诺/分类复用 kernel bundle（B），CJS 不复制算法。
 *
 * v0.2.3（方案 A）：PlanBody.execution_version = 本次执行尝试的「基线版本」n，密封后恒 n；
 * openSlot 的 AAD 版本一律取 journal.plan_body_baseline，不用 request.version、不双密钥试探。
 *
 * hardening：
 *  - abort 专用恢复路径：不 openSlot 也能识别 abort tuple，允许缺 DEK/槽，幂等续做剩余清理；
 *  - prepare 入口要求 execution_availability='ready'，hard_delete 经 validateHardDeleteGroupCoverage；
 *  - 以登记 scope_snapshot 做 drift 对账、成员来自冻结快照、事件逐事件 ledger_seq<cutoff；
 *  - redaction 审计 ID 逐目标分配，按批切片；
 *  - pre-journal 清理失败保持门锁定；构造期消费 deps.gateHandle 默认句柄。
 */
const B = require('../../vendor/kernel-main.cjs');
const PBS = require('./plan-body-store.cjs');
const Journal = require('./erasure-journal-store.cjs');
const Drafts = require('./erasure-drafts.cjs');
const WorkbenchSessions = require('./erasure-workbench-sessions.cjs');
const SceneInstances = require('./erasure-scene-instances.cjs');
const CapabilityEvidence = require('./erasure-capability-evidence.cjs');
const SceneSynthesis = require('./erasure-scene-synthesis.cjs');
const Archive = require('../migration/legacy-event-archive.cjs');
const Efs = require('./erasure-fs.cjs');
const PGate = require('./persistence-gate.cjs');
const CopyGroups = require('./copy-group-settlement.cjs');
const HmacKeys = require('./hmac-key-store.cjs');
const EvidenceStore = require('./evidence-body-store.cjs');
const ReceiptStore = require('./receipt-store.cjs');
const ArchiveSettlementStore = require('../migration/archive-settlement-store.cjs');
const QuarantineSettlement = require('../migration/quarantine-settlement-store.cjs');

const HEX64_RE = /^[0-9a-f]{64}$/;
/**
 * 收敛哨兵（D3b-4 hardening P0-1）：阶段 11 封位后、开始物理清理前写入。
 *
 * 为什么需要它：收敛失败（如 journal 删除 EIO）时 PlanBody 的 DEK 已被吊销、槽可能已删，
 * 重启后**再也无法开槽复核阶段证据**。没有哨兵时现场会永久卡在 ERR_ERASURE_PLAN_SLOT_MISSING——
 * 既不能解锁，也不能续跑。哨兵把"只剩收尾"这一事实落到 journal 之外的最后一件文件上：
 * 它是 journal 之后被删的最后一件，故 journal 仍在 ⇒ 阶段已全封位 ⇒ 只需收尾。
 */
const CONVERGE_SENTINEL = 'erasure-converge.json';
const CONVERGE_SCHEMA = 'gp-erasure-converge-v1';

/** 收尾重绑的兜底授权（仅当上下文既无 body 也无哨兵身份时使用；合法 UUID 形状） */
const EMPTY_AUTHORITY = Object.freeze({
  request_processing_event_id: '00000000-0000-4000-8000-000000000000',
  abort_recorded_event_id: '00000000-0000-4000-8000-000000000000',
  abort_withdrawn_event_id: '00000000-0000-4000-8000-000000000000',
  business_audit_event_id: '00000000-0000-4000-8000-000000000000',
  request_completed_event_id: '00000000-0000-4000-8000-000000000000',
  request_failed_event_id: '00000000-0000-4000-8000-000000000000',
  governance_self_cleanup_event_ids: Object.freeze([]),
  redaction_batches: Object.freeze([]),
});
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function coordinatorError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

/* ─────────── D3b-6-1：hard_delete 能力报告（模块私有，禁止调用方传入） ─────────── */

/**
 * 存储端口真伪判定：只认"真实存在的函数"，不认字符串/常量冒充。
 * @param {*} fn 待判定成员
 */
function isPort(fn) {
  return typeof fn === 'function';
}

/**
 * 依据**真实依赖**判定单组能力（四项布尔）。
 *
 * D3b-6-1 冻结约束（用户六条 + closeout 系列）：
 *  ① 报告只能由本模块私有构造器按真实依赖生成，禁止调用方传入或预置 complete；
 *  ② 四项布尔逐项判定，**禁止由 evidence_code 反推**（那会把"一组缺两项"压成一项，
 *     备份组真实缺 executor+verifier 的教训）；
 *  ③ 缺任一项即该组不可用；缺组绝不能在创建执行现场前放行（零写入拒绝）。
 *
 * @param {string} group 强制组名
 * @param {object} deps 协调器真实依赖
 * @param {object} plan 本次冻结执行计划（buildFrozenPlan 产物）
 * @returns {{scanner:boolean, executor:boolean, verifier:boolean, plan_bound:boolean, why:string}}
 */
function probeGroupCapability(group, deps, plan) {
  const storage = deps.storage;
  // 全部依赖都必须是"真实适配器在场"才算：missing 成员一律视为不可用，
  // 不得以"没有依赖所以为空"冒充已扫描为空（D3b-6-0 S①）。
  const hasStoragePort = (name) => isPort(storage && storage[name]);

  switch (group) {
    /* ── authoritative_business_content ──
       扫描：eraseDomainObjects 的目标由 prepare 闭包规划（snapshot/入向引用/proposal/reminder）产出
              → object_ids/proposal_ids/reminder_keys 已冻结在 target_groups；
       执行：storage.eraseDomainObjects（对象物理删除 + 引用清洗同事务）；
       终验：assertBusinessResidueAbsent + B.verifyErasureBusinessCredential（活体重读副本桶）。 */
    case 'authoritative_business_content': {
      const scanner = hasStoragePort('eraseDomainObjects')
        && isPort(storage.getProposalRecords) && isPort(storage.getReminderState);
      const executor = hasStoragePort('eraseDomainObjects');
      const verifier = isPort(B.verifyErasureBusinessCredential) && isPort(B.countUnlinked);
      const planBound = B.isGroupPlanBound('authoritative_business_content', {
        target_groups: plan.target_groups,
        business_plan_commitment: plan.business_plan_commitment,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'authoritative' };
    }

    /* ── workspace_content ──
       D3b-6-5（路径 A：补独立证据源）。此前本组硬编码四项全假，而四个 kind 是
       真实对象类型（objects.ts 独立 Schema）且有独立引用语义（message.thread_id
       为 required-uuid，必须随线程删除）——它们实际由 authoritative 的
       target_groups[].object_ids 统一携带，即"对象已被擦却没有独立证据"。
       现四项从真实 deps + 冻结 PlanBody 派生：
         扫描：deps.scanWorkspaceContent（活体读四类对象 → thread/object/计数）
         执行：deps.clearWorkspaceContentKind（经 storage.eraseDomainObjects 持票端口，
               按**本组自己的**冻结 object_ids 驱动，不让邻组条目代为证明）
         终验：deps.verifyWorkspaceContentLive（活体重读：无残留 + 入向引用闭包干净）
         plan_bound = PlanBody.workspace_locator 存在且恰一条合法（四类 kinds 固定顺序
                   + 承诺由内容重算，由 kernel 谓词统一判定）
       零副作用：只判端口在场与冻结内容形状，**不得实参调用** scanner/executor/verifier
       ——能力门运行在 journal/槽/DEK/锁/请求状态全部写入之前。 */
    case 'workspace_content': {
      const scanner = typeof deps.scanWorkspaceContent === 'function';
      const executorPort = typeof deps.clearWorkspaceContentKind === 'function';
      const verifierPort = typeof deps.verifyWorkspaceContentLive === 'function';
      // plan_bound 由 kernel 谓词统一判定（谓词内已要求恰一条、四类固定顺序、
      // 承诺由内容重算）——**不在此二次修补**（与 derived_index_and_cache 同口径）。
      const planBound = B.isGroupPlanBound('workspace_content', {
        workspace_locator: plan && plan.workspace_locator,
      });
      const gaps = [];
      if (!scanner) gaps.push('scanner');
      if (!executorPort) gaps.push('executor');
      if (!verifierPort) gaps.push('verifier');
      if (!planBound) gaps.push('plan_binding');
      return {
        scanner, executor: executorPort, verifier: verifierPort, plan_bound: planBound,
        why: gaps.length > 0
          ? 'workspace_content 缺：' + gaps.join('/')
          : 'workspace_content 四项齐备（独立定位符 + 持票 executor + 活体 verifier）',
      };
    }

    /* ── drafts_and_temp ──
       扫描：erasure-drafts.readDraftsStrict + partitionLiveDrafts（只读严格；TTL 只读排除）；
             W4：workbench-sessions.readSessionsStrict + partitionLiveSessions 同口径；
       执行：阶段 2 Drafts.applySubsetFilter / applyGlobalFileDelete +
             WorkbenchSessions.applySubsetFilter / applyGlobalFileDelete；
       终验：planned_ids 全 accounted（delete/absent 覆盖，见 executeBusiness 对账）。 */
    case 'drafts_and_temp': {
      const scanner = isPort(Drafts.readDraftsStrict) && isPort(Drafts.partitionLiveDrafts)
        && isPort(WorkbenchSessions.readSessionsStrict) && isPort(WorkbenchSessions.partitionLiveSessions)
        && isPort(SceneInstances.readStoreStrict) && isPort(SceneInstances.instanceReferences);
      const executor = isPort(Drafts.applySubsetFilter) && isPort(Drafts.applyGlobalFileDelete)
        && isPort(WorkbenchSessions.applySubsetFilter) && isPort(WorkbenchSessions.applyGlobalFileDelete)
        && isPort(SceneInstances.applySubsetFilter) && isPort(SceneInstances.applyGlobalFileDelete);
      const verifier = scanner && executor; // planned_ids ↔ deleted/absent 对账在执行内完成
      const planBound = B.isGroupPlanBound('drafts_and_temp', { drafts_plan: plan.drafts_plan });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'drafts+workbench_sessions+scene_instances' };
    }

    /* ── event_content ──
       扫描：prepare 的 planEventRedaction（逐事件 disposition）；
       执行：storage.redactEventTriples（分批，批次时间冻结）；
       终验：verifyEventClosure（changed 双射/no-op 身份/审计全集账实核对）。
       注：verifyEventClosure 是 createErasureCoordinator 内闭包（读 storage），
       模块级谓词无法直接引用它；此处按"redactEventTriples 端口在场 + 该阶段已由
       verifyEventClosure 做活体终验"判定——真正执行仍走持票端口与阶段函数。 */
    case 'event_content': {
      const scanner = hasStoragePort('getEventTriples') && isPort(B.planEventRedaction);
      const executor = hasStoragePort('redactEventTriples');
      const verifier = executor; // executeEvents 收敛时 verifyEventClosure 活体终验（见 executeEvents）
      const planBound = B.isGroupPlanBound('event_content', {
        target_groups: plan.target_groups,
        redaction_batch_ids: plan.redaction_batch_ids,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'event' };
    }

    /* ── governance_erasable_content ──
       扫描：B.locateGovernanceSelfCleanup（按 request_id 精确定位，不受业务 cutoff 约束）；
       执行：storage.selfCleanErasureGovernanceEvents（subject/reason/scope_snapshot 清空 + 事件墓碑）；
       终验：执行后重读请求，subject_ref/reason/scope_snapshot 必须全 null + 冻结事件全 redacted。 */
    case 'governance_erasable_content': {
      const scanner = isPort(B.locateGovernanceSelfCleanup);
      const executor = hasStoragePort('selfCleanErasureGovernanceEvents');
      const verifier = executor; // 执行内已重读请求 + 逐条核墓碑（executeGovernanceSelfClean）
      const planBound = B.isGroupPlanBound('governance_erasable_content', {
        governance_self_cleanup_event_ids: plan.governance_self_cleanup_event_ids,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'governance' };
    }

    /* ── derived_index_and_cache ──
       D3b-6-5b（设计 v0.3）建立 view_cache 真实四要素；
       D3b-6-5b-2（v0.2 §3）完成非物化类的**逐类义务立法**：
         - materialized 类（view_cache）：locator / executor / verifier / plan binding
           全部 required（真实四要素）；
         - not_materialized 类（其余四类）：executor/verifier 义务为 **N/A 已满足**
           （由版本化 provider registry 显式声明 + 矩阵版本逐字一致 + 静态产生方门
           三证支撑），**不是"端口存在"**。
       四项布尔保持**字面事实**（v0.2 §9.2，不得把 N/A 写成端口存在）：
         scanner  = deps.listCacheLocators 在场（registry 查询 + view 真实扫描器）
         executor = deps.clearCacheKind 在场（**端口存在**；四类无端口是字面事实，
                    由证据码 mixed_materialized_and_not_materialized 表达覆盖完成）
         verifier = deps.verifyCacheKindLive 在场（同上）
         plan_bound = PlanBody.cache_locators 逐类合法（kernel 谓词统一判定）
       覆盖完成与否由 kernel `summarizeCacheGroupDuty` 从逐类义务推导，
       **不得**在此二次修补或谎报 adapters_complete。 */
    case 'derived_index_and_cache': {
      const scanner = typeof deps.listCacheLocators === 'function';
      const executorPort = typeof deps.clearCacheKind === 'function';
      const verifierPort = typeof deps.verifyCacheKindLive === 'function';
      // plan_bound 由 kernel 谓词统一判定（谓词内已按逐类义务模型要求：
      // 物化类带真实 locator、非物化类带版本化非物化声明）——不在此二次修补。
      const planBound = B.isGroupPlanBound('derived_index_and_cache', {
        cache_locators: plan && plan.cache_locators,
      });
      // 逐类义务判定（kernel 纯函数）：五类各自得出 satisfied / n_a 结论。
      // 零副作用：只判端口在场，**不得实参调用** clearCacheKind /
      // verifyCacheKindLive——能力门运行在 journal/槽/DEK/锁/请求状态全部写入之前，
      // 任何写操作都会破坏零写入契约（D3b-6-2b step6 的 assertZeroWrite 会抓到）。
      const duty = B.summarizeCacheGroupDuty(B.CACHE_LOCATOR_KIND_ORDER, {
        view_cache: {
          locator_present: planBound,
          executor_port_present: executorPort,
          verifier_port_present: verifierPort,
          plan_binding_ok: planBound,
        },
        session_projection: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: planBound },
        derived_index: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: planBound },
        export_cache: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: planBound },
        coordinator_temp: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: planBound },
      });
      // 布尔 = 字面事实（端口在场），不是义务结论
      const why = duty.coverage_complete
        ? 'derived_index_and_cache 覆盖完成（'
          + duty.evidence_code + '；view_cache 真实四要素 + '
          + B.CACHE_NOT_MATERIALIZED_KINDS.length + ' 类版本化非物化证明）'
        : 'derived_index_and_cache 未覆盖完成（' + duty.evidence_code + '）：'
          + duty.per_kind.filter((k) => !k.satisfied).map((k) => k.kind).join(',');
      return {
        scanner,
        executor: executorPort,
        verifier: verifierPort,
        plan_bound: planBound,
        coverage_complete: duty.coverage_complete,
        evidence_code: duty.evidence_code,
        per_kind: duty.per_kind,
        why,
      };
    }

    /* ── backup_and_recovery ──
       扫描：deps.listActiveBackups（生产 runtime 已注入 → scanner 在场）；
       执行：deps.backupService.batchRevokeForErasure（+ deps.deletionRunner 明文删除）；
       终验：deps.backupService.verifyErasureRevocation（活体重读 registry：status/wrapped_dek/凭证/零 active）。
       **D3b-6-1 冻结约束④**：executor 与 verifier 必须真实注入后才能升级。
       ① scanner：deps.listActiveBackups 必须**真调一次**并返回数组——只判"函数存在"
          不等于可扫描（返回非数组/抛错都算不可扫描；该调用只读无副作用）。
       ② executor：必须**同时**具备批量吊销与明文/临时/恢复文件删除器，少任一个
          目标就仍有可恢复副本，不得判可执行。
       ③ verifier：verifyErasureRevocation 必须在场，否则活体终验不成立。
       ④ plan_bound：PlanBody 必须冻结 candidate_backup_ids + erasure_credential_id
          + **plaintext_temp_recovery_locators**（D3b-6-1 closeout P0-2：D3b-3 §2 已签认
          该集合必须由可信扫描器冻结，无扫描器即备份组不可用）。三者任一缺失
          → plan_bound=false（不得把"没有扫描/冻结明文副本"宣称为备份组完整）；
          空数组合法 = 扫描器已运行并证明无副本。
       四项全真才允许该组 complete；缺任一仍保留对应 false（不并组、不代偿）。 */
    case 'backup_and_recovery': {
      // ① scanner：真调一次（prepare 只读、无副作用）
      let scanner = isPort(deps.listActiveBackups);
      if (scanner) {
        try {
          const probed = deps.listActiveBackups();
          scanner = Array.isArray(probed);
        } catch {
          scanner = false; // 扫描器抛错 = 不可扫描（绝不静默放过）
        }
      }
      const bs = deps.backupService;
      // ② executor：批量吊销 + 明文删除 runner 两者都在
      const executor = !!bs && isPort(bs.batchRevokeForErasure)
        && !!deps.deletionRunner
        && isPort(deps.deletionRunner.prepare) && isPort(deps.deletionRunner.converge);
      // ③ verifier：活体终验在场（重读 registry 核 status/wrapped_dek/凭证/零 active）
      const verifier = !!bs && isPort(bs.verifyErasureRevocation);
      // ④ plan_bound：候选备份 ID + 统一擦除凭证 + 明文副本 locator 全集
      const planBound = B.isGroupPlanBound('backup_and_recovery', {
        candidate_backup_ids: plan.candidate_backup_ids,
        erasure_credential_id: plan.erasure_credential_id,
      }) && B.isGroupPlanBound('plaintext_recovery', {
        plaintext_temp_recovery_locators: plan.plaintext_temp_recovery_locators,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'backup' };
    }

    /* ── idempotency_and_execution_ledger ──
       扫描：prepare 的 storage.getCommandIdempotencyKeys + link 引键归一分类；
       执行：storage.markCommandErased（墓碑：无 fingerprint/receipt）；
       终验：terminalVerify 内重读台账，墓碑无正文哈希、重放 ERR_CONTENT_ERASED。 */
    case 'idempotency_and_execution_ledger': {
      const scanner = isPort(storage.getCommandIdempotencyKeys)
        && isPort(storage.getCommandIdempotencyEntries);
      const executor = hasStoragePort('markCommandErased');
      const verifier = executor; // terminalVerify 核命令台账墓碑
      const planBound = B.isGroupPlanBound('idempotency_and_execution_ledger', {
        target_groups: plan.target_groups,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'ledger' };
    }

    /* ── candidate_domain ──
       扫描：prepare 的 storage.getProposalRecords() 按 proposed_object.id 命中成员；
       执行：eraseDomainObjects 内按 proposal_ids 物理删除（D3b-1 端口语义）；
       终验：assertBusinessResidueAbsent 核 proposals 桶无冻结 ID。 */
    case 'candidate_domain': {
      const scanner = isPort(storage.getProposalRecords);
      const executor = hasStoragePort('eraseDomainObjects');
      const verifier = executor;
      const planBound = B.isGroupPlanBound('candidate_domain', {
        target_groups: plan.target_groups,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'candidate' };
    }

    /* ── workspace_derived ──
       扫描：prepare 的 storage.getReminderState() 逐键比对成员身份；
       执行：eraseDomainObjects 内按 reminder_keys 清理（+ 会话投影可重建）；
       终验：assertBusinessResidueAbsent 核 reminder 桶 + 重启后投影无目标。 */
    case 'workspace_derived': {
      const scanner = isPort(storage.getReminderState);
      const executor = hasStoragePort('eraseDomainObjects');
      const verifier = executor;
      const planBound = B.isGroupPlanBound('workspace_derived', {
        target_groups: plan.target_groups,
      });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'workspace_derived' };
    }

    /* ── erasure_maintenance ──
       D3b-6-5c（路径 A：立法为非副本组，用户裁决）。
       该组不是"一组可擦除的用户数据副本"，而是**擦除机制自身的收尾事务**：
       阶段 11 的 PlanBody DEK 吊销 + 双槽/journal/哨兵物理收敛本就是 journal
       状态机的一部分，不针对任何用户数据副本。把它当副本组要 scanner/executor/
       verifier 三件套，等于要求"擦除机制再擦一遍自己"，语义上不成立——旧实现
       因此恒判三项 false，导致该组永远缺组、hardDelete 被一个不存在的缺口挡住。
       现按 kernel `isHardDeleteNonCopyGroup` / `isNonCopyGroupAvailable` 立法：
         scanner/executor/verifier 恒 false **且如实上报**（不是缺口，是该组无此语义）；
         plan_bound 走权威谓词（execution_plan_commitment 在场时为真）；
         可用性由 kernel 的非副本组判据（plan_bound）收敛，不走四布尔判据。 */
    case 'erasure_maintenance': {
      const planBound = B.isGroupPlanBound('erasure_maintenance', {
        execution_plan_commitment: plan.execution_plan_commitment,
      });
      return {
        scanner: false, executor: false, verifier: false, plan_bound: planBound,
        why: 'erasure_maintenance 为非副本组（收敛属 journal 事务收尾，非副本组擦除）；'
          + 'scanner/executor/verifier 恒 false 是语义事实，可用性按 plan_bound 判定',
      };
    }

    /* ── activation_archive ──
       扫描：prepare 的 openArchivesPlaintext（真开封读内联账本事件 ID，算出 removed_event_ids）
             + ArchiveSettlementStore.readFormalState（归档正式态是否在场）；
       执行：ArchiveSettlementStore.prepareArchiveSettlement → beginArchiveCommit → commitArchiveSettlement
             （commit-forward；由 copyGroups().settleArchives 持票调用）；
       终验：ArchiveSettlementStore.verifySettlementChainFromDisk（pointer→manifest 哈希链→keys v2→双 enc）。 */
    case 'activation_archive': {
      const scanner = isPort(ArchiveSettlementStore.readFormalState)
        && isPort(ArchiveSettlementStore.captureSettlementTerminalState);
      const executor = isPort(ArchiveSettlementStore.prepareArchiveSettlement)
        && isPort(ArchiveSettlementStore.beginArchiveCommit)
        && isPort(ArchiveSettlementStore.commitArchiveSettlement);
      const verifier = isPort(ArchiveSettlementStore.verifySettlementChainFromDisk);
      const planBound = B.isGroupPlanBound('activation_archive', { archive_plan: plan.archive_plan });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'archive' };
    }

    /* ── quarantine ──
       扫描：deps.listQuarantineLocators（生产 runtime 已注入）+ prepare 的逐记录归属判定
             （quarantineRecordAttribution / buildQuarantinePlan）；
       执行：copy-group-settlement.cleanQuarantine → createQuarantineSettlement().settle
             （stage→fsync→rename 提交点）；
       终验：createQuarantineSettlement().verifyConverged（正式文件字节 SHA + records commitment）。 */
    case 'quarantine': {
      // quarantineStore 是**对象实例**（非函数），须用"在场且为对象"判定，
      // 不能套 isPort（会把真实实例永远判假 → 该组永远缺组，见 D3b-6-1 首跑）。
      const storePresent = !!deps.quarantineStore && typeof deps.quarantineStore === 'object';
      const scanner = isPort(deps.listQuarantineLocators) && storePresent;
      const executor = scanner && isPort(QuarantineSettlement.createQuarantineSettlement);
      const verifier = executor; // verifyConverged 由同一 settlement 实例执行（copy-group-settlement 复访）
      const planBound = B.isGroupPlanBound('quarantine', { quarantine_plan: plan.quarantine_plan });
      return { scanner, executor, verifier, plan_bound: planBound, why: 'quarantine' };
    }

    default: {
      // 未知组：绝不静默忽略（D3b-6-0 B 门），直接判不可用
      return {
        scanner: false, executor: false, verifier: false, plan_bound: false,
        why: '未知强制组：' + group,
      };
    }
  }
}

/**
 * 依据**真实依赖**构造 hard_delete 能力报告（模块私有；**禁止调用方传入，禁止预置 complete**）。
 *
 * 四项布尔（scanner/executor/verifier/plan_bound）由 probeGroupCapability 逐组、逐项从真实
 * 适配器在位性与本次冻结计划定位符派生；evidence_code 由 B.baselineEvidenceCode 单向归并
 * （D3b-6-0 S⑤：方向只能是布尔→码，不得由码反推布尔）。
 *
 * **不接受任何可注入 probe**（D3b-6-1 closeout P0-1 修订）：本函数只调用模块私有的
 * 真实 probeGroupCapability。曾有一个 `deps.__probeGroupCapability` 覆盖入口，其危害是
 * 调用方返回四项全真即可让 13 组全部通过——注释所称"仍需 foreign 组真实在场"不成立，
 * 因为 external residue 声明为空时没有第二道真实依赖核验，能力门实际被单点击穿。
 * 已删除该覆盖入口；"软擦除不探测"改用 capability-only 属性 getter 抛错来验证
 * （见 verify-m3-d3b-6-1 D 段），不再需要任何注入点。
 *
 * @param {object} deps 协调器真实依赖
 * @param {object} plan buildFrozenPlan 产出的冻结计划
 * @returns {{groups: Array<{group:string, scanner_present:boolean, executor_present:boolean,
 *           verifier_present:boolean, plan_bound:boolean, evidence_code:string}>}}
 */
function buildHardDeleteCapabilityReport(deps, plan) {
  const groups = B.HARD_DELETE_REQUIRED_GROUPS.map((group) => {
    const probed = probeGroupCapability(group, deps, plan);
    if (!probed || typeof probed !== 'object') {
      // 探针返回非法形状 = 不可信 → 该组四项全假（fail-closed，绝不当成可用）
      return {
        group,
        scanner_present: false,
        executor_present: false,
        verifier_present: false,
        plan_bound: false,
        evidence_code: 'not_implemented',
      };
    }
    const baseline = {
      scanner_present: probed.scanner === true,
      executor_present: probed.executor === true,
      verifier_present: probed.verifier === true,
      plan_bound: probed.plan_bound === true,
      evidence_code: 'adapters_complete',
    };
    // D3b-6-5b-2（v0.2 §9.2）：probe 若已按逐类义务判定产出证据码
    // （derived_index_and_cache 的混合态），则**直接采用**——它的码由
    // `summarizeCacheGroupDuty` 从 registry 推导，是权威；布尔归并对它不适用
    // （布尔为字面事实 false/false/false，归并会得出 not_implemented）。
    const code = typeof probed.evidence_code === 'string'
      ? probed.evidence_code
      : B.baselineEvidenceCode(baseline, group);
    return {
      group,
      scanner_present: baseline.scanner_present,
      executor_present: baseline.executor_present,
      verifier_present: baseline.verifier_present,
      plan_bound: baseline.plan_bound,
      // 证据码：probe 显式提供（逐类义务判定）或布尔归并（其余组）。
      // **必须传 group**（复判 P0 修正）：non_copy_group_bound 只对立法认定的
      // 非副本组合法——不传 group 会把该组归并成 not_implemented（缺组码），
      // 让已立法放行的组重新挡住硬门。
      evidence_code: code,
    };
  });
  return { groups };
}

/**
 * hard_delete 能力门（prepare 内调用）：构造真实能力报告 → 收斂为 availableGroups。
 * 硬边界：**任何落盘前**执行；缺组/不完整组一律 ERR_ERASURE_GROUP_UNAVAILABLE 零写入。
 *
 * @param {object} deps 协调器真实依赖
 * @param {object} plan 冻结执行计划
 * @returns {Set<string>} 恰好等于 13 个必续组的可用集合（缺一个即已抛错）
 */
function buildHardDeleteAvailableGroups(deps, plan) {
  const report = buildHardDeleteCapabilityReport(deps, plan);
  const decl = B.buildPlatformExternalResidueDeclaration();
  const out = B.buildHardDeleteAvailableGroups({
    report,
    coverageMatrixVersion: plan.coverage.coverage_matrix_version,
    externalResidue: decl,
  });
  return out.availableGroups;
}

/**
 * 创建擦除协调器。
 * @param {object} deps
 * @param {string} deps.dataDir growth-data 根目录
 * @param {object} deps.storage 已构造的 triple_authoritative JsonFileStorage
 * @param {object} deps.gate 进程级唯一 ErasureMaintenanceGate
 * @param {object} deps.registry 能力登记处（storage 已 bindErasureCapabilityRegistry）
 * @param {object} deps.protector KeyProtector（safeStorage / test）
 * @param {() => string} deps.now ISO 时间
 * @param {() => string} deps.randomUuid UUID
 * @param {object} [deps.gateHandle] 重启后由 bootstrap 回传的 persistent 句柄（默认句柄）
 */
function createErasureCoordinator(deps) {
  const dataDir = deps.dataDir;
  const storage = deps.storage;
  const gate = deps.gate;
  const registry = deps.registry;
  const protector = deps.protector;
  const now = deps.now;
  const randomUuid = deps.randomUuid;
  const planBodyStore = PBS.createPlanBodyStore(dataDir, protector);

  /** 构造期默认门句柄（P1）：方法显式 gateHandle 仅作可选覆盖 */
  const defaultGateHandle = deps.gateHandle || null;

  /** 同实例 prepare 后的现场（requestId -> state），重启后为空（走 rehydrate 重绑） */
  const live = new Map();

  function readRequest(requestId) {
    const req = storage.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
    if (!req) throw coordinatorError('ERR_ERASURE_REQUEST_MISSING', '擦除请求不存在：' + requestId);
    return req;
  }

  function assertNoResidue() {
    const j = Journal.readErasureJournal(dataDir);
    if (j) throw coordinatorError('ERR_ERASURE_JOURNAL_RESIDUE', 'prepare 前存在未收敛 journal，先走 bootstrap');
    const art = planBodyStore.listArtifacts();
    if (art.slot_a || art.slot_b || art.keys) {
      throw coordinatorError('ERR_ERASURE_PLAN_SLOT_RESIDUE', 'prepare 前存在槽/keys 残留，先走 bootstrap');
    }
  }

  /** 读 journal 并冻结为 prepared 形态（不 openSlot）；返回 baseline/槽/承诺 */
  function readPreparedJournal() {
    const j = Journal.readErasureJournal(dataDir);
    if (!j) throw coordinatorError('ERR_ERASURE_JOURNAL_MISSING', '无 prepared journal，无法续跑');
    if (!j.ok) throw coordinatorError('ERR_ERASURE_JOURNAL_UNREADABLE', 'journal 损坏，保留现场交恢复');
    const data = j.data;
    if (data.phase !== 'prepared') {
      throw coordinatorError('ERR_ERASURE_PHASE', '仅 prepared 可执行本操作，当前 ' + data.phase);
    }
    const baseline = data.plan_body_baseline;
    const slot = data.plan_body_ref === PBS.SLOT_A ? 'a'
      : data.plan_body_ref === PBS.SLOT_B ? 'b' : null;
    if (!slot || !Number.isInteger(baseline) || baseline < 0) {
      throw coordinatorError('ERR_ERASURE_JOURNAL_INVALID', 'journal 槽引用/基线非法');
    }
    if (!HEX64_RE.test(data.plan_body_commitment)) {
      throw coordinatorError('ERR_ERASURE_JOURNAL_INVALID', 'journal plan_body_commitment 非法');
    }
    return { data, baseline, slot, journalCommitment: data.plan_body_commitment };
  }

  /**
   * 门内冻结计划：scope/闭包/目标组/预分配 ID/三层承诺，产出可直接密封的 PlanBody。
   * @param {object} req 门内重新读取的权威请求
   * @param {object} [options]
   * @param {'blocking'|'tombstone_all_confirmed'} [options.unmappedKeysPolicy='blocking']
   *        无法归属的非治理命令键策略：blocking 阻断；tombstone_all_confirmed 经用户确认全墓碑
   */
  function buildFrozenPlan(req, options) {
    const opt = options || {};
    const unmappedKeysPolicy = opt.unmappedKeysPolicy === 'tombstone_all_confirmed'
      ? 'tombstone_all_confirmed' : 'blocking';
    const requestId = req.id;
    const n = req.execution_version;
    if (!Number.isInteger(n) || n < 0) {
      throw coordinatorError('ERR_ERASURE_PLAN_INVALID', 'prepare 基线 execution_version 必须是非负整数');
    }
    const objects = storage.getAllObjects();
    const triples = storage.getEventTriples();
    const head = storage.getLedgerHead();

    // ── P0-3：登记 scope_snapshot 是规划权威（drift 基线 + cutoff + 成员）──
    const snapshot = req.scope_snapshot;
    if (!snapshot) {
      throw coordinatorError('ERR_ERASURE_SCOPE_INVALID', '登记 scope_snapshot 缺失，无法冻结权威计划，请重新登记');
    }
    const cutEvent = snapshot.cutoff_event_seq;
    const cutGen = snapshot.cutoff_generation;
    if (!Number.isInteger(cutEvent) || !Number.isInteger(cutGen) || cutEvent < 0 || cutGen < 0) {
      throw coordinatorError('ERR_ERASURE_SCOPE_INVALID', 'scope_snapshot cutoff 非法');
    }

    // 重算当前 scope 快照（同一 scope、同一 cutoff 口径），与登记快照 drift 对账
    const currentSnap = B.buildErasureScopeSnapshot({
      scopeKind: req.scope_kind, subjectRef: req.subject_ref, objects, head,
      cutoffs: { cutoff_event_seq: cutEvent, cutoff_generation: cutGen },
    });
    if (!currentSnap) throw coordinatorError('ERR_ERASURE_SCOPE_INVALID', '当前 scope 快照为空');
    const objectLastEventSeq = computeObjectLastEventSeq(triples, snapshot.scope_object_ids);
    const drift = B.detectErasureScopeDrift({
      snapshot,
      current: {
        scope_object_ids: currentSnap.scope_object_ids,
        thread_message_counts: currentSnap.thread_message_counts,
        object_last_event_seq: objectLastEventSeq,
      },
    });
    B.assertErasureScopePlanReady(drift); // drift/证据缺失 → ERR_ERASURE_SCOPE_DRIFT

    // 成员集合来自冻结快照（不重新活体扫描）；P0-3：conversation_thread 闭包必须
    // 包含线程本体（线程+消息+轮次+情境），不得删子对象却留空线程。
    // M4 Step 4A 擦除收口（卡面第二部分）：登记原始成员命名为 registeredScopeObjectIds，
    // 级联后的唯一执行集合命名为 eraseMemberIds——两者不得混用。
    const registeredScopeObjectIds = snapshot.scope_object_ids.filter((id) => objects.some((x) => x.id === id));
    if (req.scope_kind === 'single_object' && registeredScopeObjectIds.length !== 1) {
      throw coordinatorError('ERR_ERASURE_SCOPE_INVALID', 'single_object 冻结成员异常，请重新登记');
    }
    const deletedIds = new Set(registeredScopeObjectIds);

    // M4 步 4A：知识枝条级联（卡片 3.3）。擦 document/action/reflection/knowledge_unit 时，
    // 依赖它的 knowledge_unit / knowledge_practice 必须一并纳入擦除成员集——
    // 知识候选/单元不得残留已擦来源的 excerpt 与 source digest。此步在闭包计算前完成，
    // 级联对象随后走同一套入向引用闭包与 sealing；执行阶段以本计划成员集为准，不再二次扩散。
    {
      const cascadeExtra = B.expandKnowledgeErasureCascade(objects, deletedIds);
      for (const extraId of cascadeExtra) deletedIds.add(extraId);
    }
    // 级联后的完整擦除成员集（含知识枝条衍生物）；后续计划体/成员定位符/引用扫描一律用它。
    const eraseMemberIds = [...deletedIds].sort();

    // 入向引用闭包（穷尽注册表；未登记类型直接抛错；blocking 六类不允许放行）
    const closure = B.computeInboundReferenceClosure({ objects, deletedIds });
    if (closure.blocking && closure.blocking.length > 0) {
      throw coordinatorError('ERR_ERASURE_BLOCKING',
        '存在 ' + closure.blocking.length + ' 项无法安全解除的入向引用，阻断 prepare');
    }
    const unlink = closure.unlink || [];
    // 闭包 unlink（{object_id,type,field,container,remove_ids?}）→ 计划体判别联合
    const planUnlink = unlink.map((u) => (u.container === 'array'
      ? {
          object_id: u.object_id, field: u.field, action: 'remove_array_members',
          container: 'array', remove_ids: u.remove_ids,
        }
      : { object_id: u.object_id, field: u.field, action: 'set_null' }));

    // M4 Step 4A 复核 P0-3：未晋升知识候选的「事件身份」也必须进入 redaction。
    // pending/rejected/deferred 候选不是对象，其 proposed 事件 link.object_id 是
    // 候选 id（candidate identity），不会命中 eraseMemberIds；若只在记录层删除，
    // 事件三层仍会保留 candidate identity 与幂等键。因此在事件扫描前先冻结这些身份。
    const knowledgeProposalIdentityIds = (() => {
      const ms = new Set(eraseMemberIds);
      const ids = [];
      try {
        for (const r of storage.getProposalRecords()) {
          if (!r || typeof r !== 'object') continue;
          const po = r.proposed_object && typeof r.proposed_object === 'object' ? r.proposed_object : null;
          const poId = po && typeof po.id === 'string' ? po.id : null;
          const hitsMember = !!poId && ms.has(poId);
          let hitsSource = false;
          if (r.object_type === 'knowledge_unit' && po) {
            const srcIds = Array.isArray(po.source_document_ids) ? po.source_document_ids : [];
            const locs = Array.isArray(po.source_locations) ? po.source_locations : [];
            const locIds = locs.map((l) => (l && typeof l === 'object' ? l.source_document_id : null));
            hitsSource = [...srcIds, ...locIds].some((id) => typeof id === 'string' && ms.has(id));
          }
          if (hitsMember || hitsSource) {
            if (typeof r.id === 'string') ids.push(r.id);
            if (poId) ids.push(poId);
          }
        }
      } catch (e) {
        console.error('[erasure] 知识候选身份枚举失败（原文不下发）:', e && e.message);
      }
      return ids;
    })();
    const eventTargetIds = [...eraseMemberIds, ...knowledgeProposalIdentityIds];

    // 引用目标对象的既有三层事件（其内容体在阶段 3 被 redact）；逐事件排他 cutoff
    const referencing = triples.filter((t) => {
      if (t.envelope.ledger_seq >= cutEvent) return false; // 仅 ledger_seq < cutoff
      const link = t.link;
      if (!link) return false;
      if (link.object_id && deletedIds.has(link.object_id)) return true;
      if (link.object_id && knowledgeProposalIdentityIds.indexOf(link.object_id) >= 0) return true;
      return eventTargetIds.some((id) => JSON.stringify(link).indexOf(id) >= 0);
    });
    const presentRefIds = [...new Set(referencing.map((t) => t.envelope.event_id))];
    // hardening-6 P0-1：prepare 不再扫描历史 body_redacted 审计。erasure_request_ref
    // 相等只是审计的自我归属声明，不能证明 target_link_id 属于本 scope（可在登记请求前
    // 预植同 request_id 审计）。事件 scope 只采信 present link；先前尝试已 redact 的目标
    // 由崩溃恢复读取既有密封 PlanBody（其 g1 在事件尚 present 时已绑定 scope↔event_id），
    // 不在重新 prepare 时扫描历史审计。
    const refEventIds = [...presentRefIds];
    // 阶段3目标 = 全部引用事件（含 link-only / already_redacted / target_omitted no-op）；
    // 在冻结快照上由 kernel 规划器统一定性，执行时再活体复核 disposition。
    const redactionClassify = B.planEventRedaction({
      triples,
      scope: { kind: 'events', event_ids: refEventIds },
      redaction_id: randomUuid(),
    });
    const redactEventIds = redactionClassify.targets.map((t) => t.event_id);
    const changedClassify = redactionClassify.targets.filter(
      (t) => t.disposition === 'redact_body_and_link' || t.disposition === 'redact_link_only',
    );
    // hardening-6：g1 中 changed 目标 event_id（保持 g1 顺序），逐一对齐 changed 审计 ID
    const changedEventIds = changedClassify.map((t) => t.event_id);
    // hardening-8：g1 逐目标 disposition（与 event_ids 1:1），冻结 no-op 身份
    const dispositionByEvent = new Map(
      redactionClassify.targets.map((t) => [t.event_id, t.disposition]),
    );

    // ── P0-1：一次性冻结阶段 2–后续所需的全部定位符（不再写死为空）──
    // 成员集用级联后的完整擦除集合（含知识枝条衍生物），不是未扩的冻结快照 ids。
    const memberSet = new Set(eraseMemberIds);

    // 候选记录（P0-1）：D3b-1 eraseDomainObjects 按 ProposalRecord 自身 id 删除，
    // 故冻结记录自身 id；归属条件为 proposed_object.id 命中成员，候选记录不得残留。
    // P0-4（M4 Step 4A）：未晋升的知识候选（pending/rejected/deferred）不是对象，
    // 其 proposed_object.id 是确定性候选 id，永远不会命中成员集；但它仍持有来源
    // 正文、excerpt、source digest 与 source_document_ids/source_locations。
    // 因此按「候选的来源文档命中成员集」补充归属，避免擦 document 后残留未晋升候选。
    const proposalIds = storage.getProposalRecords()
      .filter((r) => {
        if (r.proposed_object && typeof r.proposed_object.id === 'string'
          && memberSet.has(r.proposed_object.id)) return true;
        if (r.object_type === 'knowledge_unit' && r.proposed_object
          && typeof r.proposed_object === 'object') {
          const po = r.proposed_object;
          const srcIds = Array.isArray(po.source_document_ids) ? po.source_document_ids : [];
          const locs = Array.isArray(po.source_locations) ? po.source_locations : [];
          const locIds = locs.map((l) => (l && typeof l === 'object' ? l.source_document_id : null));
          return [...srcIds, ...locIds].some((id) => typeof id === 'string' && memberSet.has(id));
        }
        return false;
      })
      .map((r) => r.id);

    // 提醒台账：条目引用任一成员的 reminder key（逐条核对，不整库误纳）
    const reminderState = storage.getReminderState();
    const reminderKeys = Object.keys(reminderState).filter((rk) => {
      const entry = reminderState[rk];
      return eraseMemberIds.some((id) => JSON.stringify(entry).indexOf(id) >= 0);
    });

    // 命令键闭包（Q9）：全量键名 + scope 键（成员事件 link 上的幂等键）
    // + 治理键（governance link 上的幂等键，如 RegisterErasure），无法归属按策略处理。
    // 命令键权威 = 命令台账（CommitState.idem）；entries 只取台账键，
    // 这样“只存在于台账、无事件/link”的键也会进入分类（closeout-3 P0-A）
    const ledgerKeys = storage.getCommandIdempotencyKeys();
    // P0-2：命令幂等台账键集合，用于发现“link 引用但台账缺键”。
    // 顺序擦除修正：先前擦除已墓碑化的键（CommitState.idemErased）仍是“已知命令键”
    //（那是擦除的合法终态，不是清单漂移）；解析 link 引用必须用 活跃∪已墓碑 合并视图，
    // 否则第二次范围擦除会把上一次擦除墓碑掉的键误判为 missing_idempotency_key 而
    // 永久 fail-closed（kernel getCommandIdempotencyEntries 同源合并视图）。
    // entries 分类仍只用活跃台账键（已墓碑键不重复墓碑）。
    let ledgerKeySet;
    try {
      ledgerKeySet = new Set(
        (storage.getCommandIdempotencyEntries() || []).map((e) => e.key),
      );
    } catch (_err) {
      ledgerKeySet = new Set(ledgerKeys);
    }
    const scopeCommandKeys = new Set();
    const governanceKeys = new Set();
    const referencedKeys = new Set();
    for (const t of triples) {
      const link = t.link;
      if (!link || typeof link.idempotency_key !== 'string') continue;
      const linkKey = link.idempotency_key;
      referencedKeys.add(linkKey);
      // 事件 link 存带后缀键而台账只存主键：统一用 kernel 归一函数求主键
      //（合法后缀 token=整数|对象类型|封闭阶段词；known:foreign 等非法段 → null）。
      const primary = B.resolveCommandPrimaryKey(linkKey, ledgerKeySet);
      if (link.link_kind === 'governance') {
        governanceKeys.add(linkKey);
        if (primary) governanceKeys.add(primary); // 治理命令主键同族保留（永久保留立法）
      }
      if (link.object_id && (memberSet.has(link.object_id)
        || knowledgeProposalIdentityIds.indexOf(link.object_id) >= 0)) {
        scopeCommandKeys.add(linkKey);
        if (primary) scopeCommandKeys.add(primary); // 归属 scope 的命令按主键墓碑化
      }
    }
    // 事件关联体引用、但无法归一到任何台账主键（自身也不在台账）→ missing_idempotency_key，
    // 进入 blocking（不受 unmappedKeysPolicy 影响，fail-closed）。可归一到主键的拆分后缀
    // 键（cmdKey:0 / cmdKey:cancel:goal / turn-uuid:complete:0）不算缺失。
    const referencedMissingKeys = [...referencedKeys].filter(
      (k) => B.resolveCommandPrimaryKey(k, ledgerKeySet) === null,
    );
    // 命令键全集 = 台账键 ∪ 关联体引用键，供草稿 supersedes 断链判定
    const knownCommandKeys = new Set([...ledgerKeySet, ...referencedKeys]);
    const kernelPolicy = unmappedKeysPolicy === 'tombstone_all_confirmed'
      ? 'conservative_tombstone_all_nongovernance' : 'blocking';
    const classifiedCommandKeys = B.classifyCommandKeys({
      entries: ledgerKeys.map((k) => ({ key: k, command: '' })),
      governanceKeys,
      scopeCommandKeys,
      referencedMissingKeys,
      policy: kernelPolicy,
    });
    B.assertNoBlockingCommandKeys(classifiedCommandKeys); // 无法归属且 blocking → 阻断 prepare
    const tombstoneCommandKeys = classifiedCommandKeys.tombstone || [];

    // 草稿（P0-3）：严格只读 + TTL 只读排除（不重写/不删除过期条目）；归属只凭
    // 提交幂等键台账链（submission_idempotency_key / supersedes_submission_key），
    // 全程禁止读/匹配 title 自由文本。
    const draftsRead = Drafts.readDraftsStrict(dataDir);
    const draftsPartition = draftsRead.present
      ? Drafts.partitionLiveDrafts(draftsRead.drafts, now())
      : { live: [], expired: [] };
    const liveDrafts = draftsPartition.live;
    let draftsPlan;
    if (req.scope_kind === 'global') {
      // global_file_delete：记全量 live 快照 ID（账实/阶段9 派生，不用于删除判定）
      draftsPlan = {
        mode: 'global_file_delete',
        file_present_at_plan: draftsRead.present,
        planned_ids: liveDrafts.map((d) => d.draft_id),
        unattributed_count: 0,
      };
    } else {
      // subset_filter：多跳 submission→supersedes 键链归属（断链=unattributed，
      // 循环/重复=fail-closed），复用 kernel 纯函数
      const subsetAttribution = B.resolveSubsetDraftAttribution({
        liveDrafts, scopeCommandKeys, knownCommandKeys,
      });
      const plannedDraftIds = subsetAttribution.planned_ids;
      const unattributedCount = subsetAttribution.unattributed_count;
      // hard_delete 下无法证明归属的草稿 → blocking（普通子集可继续，7 天 TTL 兜底）
      if (req.hard_delete && unattributedCount > 0) {
        throw coordinatorError(
          'ERR_ERASURE_UNMAPPABLE_DRAFTS',
          'hard_delete 下存在 ' + unattributedCount + ' 条无法证明归属的草稿，阻断 prepare',
        );
      }
      draftsPlan = {
        mode: 'subset_filter',
        file_present_at_plan: draftsRead.present,
        planned_ids: plannedDraftIds,
        unattributed_count: unattributedCount,
      };
    }

    // W4：临时工作台会话（drafts_and_temp 组新增 kind workbench_session）。
    // 与草稿同口径：每次业务擦除都规划（组内卫生闭包）；严格只读。
    // W4 收口 4：归属与规划覆盖**全部在盘会话（含 TTL 过期未删的）**——过期会话
    // 仍持有用户内容引用，只扫 live 会漏出磁盘残留；subset 归属只凭会话记录内的
    // 结构化引用（saved_action_id / reflection_ids / keep_plan / archived_refs /
    // selected_*_ids / confirmed_snapshot 知识与锚点）与级联成员集求交，禁止读/匹配
    // title 自由文本——与会话无关的擦除交集为空，计划 planned_ids 为空 = 执行侧零动作。
    let workbenchPlan = null;
    {
      const sessionsRead = WorkbenchSessions.readSessionsStrict(dataDir);
      const allSessions = sessionsRead.sessions;
      if (req.scope_kind === 'global') {
        // global_file_delete：记全量 live 快照 ID（账实/对账用，不用于删除判定）
        workbenchPlan = {
          mode: 'global_file_delete',
          file_present_at_plan: sessionsRead.present,
          planned_ids: allSessions.map((s) => s.session_id),
          unattributed_count: 0,
        };
      } else {
        const eraseMemberSet = new Set(
          (Array.isArray(eraseMemberIds) ? eraseMemberIds : []).map((v) => String(v).toLowerCase()),
        );
        const plannedSessionIds = [];
        for (const s of allSessions) {
          const refs = WorkbenchSessions.sessionReferences(s);
          if (refs.some((ref) => eraseMemberSet.has(String(ref).toLowerCase()))) {
            plannedSessionIds.push(s.session_id);
          }
        }
        workbenchPlan = {
          mode: 'subset_filter',
          file_present_at_plan: sessionsRead.present,
          planned_ids: plannedSessionIds,
          // 结构化引用归属：引用了被擦成员的会话必然可定位，不存在无法归属的会话
          unattributed_count: 0,
        };
      }
    }
    // workbench_plan 挂在 drafts_plan 内（ErasureDraftsPlanSchema 的 optional 成员），
    // 不新增 PlanBody 顶层键；旧计划体可缺席（optional），缺席 = 旧版计划，执行侧零动作。
    draftsPlan.workbench_plan = workbenchPlan;

    // P2-2：长期场景实例与运行摘要（drafts_and_temp 组新增 kind scene_instance）。
    // 实例是长期对象、无 TTL——subset 归属覆盖**全部在盘实例**（不存在过期分区），
    // 归属只凭结构化引用（资料 document_id 与成果三类 ID），禁止读/匹配 title 与目标文本。
    // global → global_file_delete（记全量快照 ID）；删实例连带删其运行摘要。
    let sceneInstancePlan = null;
    {
      const storeRead = SceneInstances.readStoreStrict(dataDir);
      const allInstances = storeRead.instances;
      if (req.scope_kind === 'global') {
        sceneInstancePlan = {
          mode: 'global_file_delete',
          file_present_at_plan: storeRead.present,
          planned_ids: allInstances.map((item) => item.instance_id),
          unattributed_count: 0,
        };
      } else {
        const eraseMemberSet = new Set(
          (Array.isArray(eraseMemberIds) ? eraseMemberIds : []).map((v) => String(v).toLowerCase()),
        );
        const plannedInstanceIds = [];
        for (const item of allInstances) {
          const refs = SceneInstances.instanceReferences(item);
          if (refs.some((ref) => eraseMemberSet.has(String(ref).toLowerCase()))) {
            plannedInstanceIds.push(item.instance_id);
          }
        }
        sceneInstancePlan = {
          mode: 'subset_filter',
          file_present_at_plan: storeRead.present,
          planned_ids: plannedInstanceIds,
          unattributed_count: 0,
        };
      }
    }
    draftsPlan.scene_instance_plan = sceneInstancePlan;

    // P5：能力证据集（drafts_and_temp 组新增 kind capability_evidence_set）。
    // 证据集无 TTL（用户自己的判断不是临时物）。
    // 两件事分开：
    //  - planned_ids（删集合）：只按 goal_id 归属——擦目标才连证据集一起删；
    //  - detach_practice_ids（摘引用）：被擦的 knowledge_practice → 条目 practice_id 置空，
    //    集合与其它条目留着（与 knowledge_collection.member_unit_ids 同一语义）。
    //    早先把 practice_id 也算归属，导致「擦一条实践整份证据集消失」。
    // global → global_file_delete（记全量快照 ID）；集合数上限 50，单套条目 100。
    let capabilityEvidencePlan = null;
    {
      const setsRead = CapabilityEvidence.readSetsStrict(dataDir);
      const allSets = setsRead.sets;
      if (req.scope_kind === 'global') {
        capabilityEvidencePlan = {
          mode: 'global_file_delete',
          file_present_at_plan: setsRead.present,
          planned_ids: allSets.map((s) => s.set_id),
          unattributed_count: 0,
          detach_practice_ids: [],
        };
      } else {
        const eraseMemberSet = new Set(
          (Array.isArray(eraseMemberIds) ? eraseMemberIds : []).map((v) => String(v).toLowerCase()),
        );
        const plannedSetIds = [];
        for (const s of allSets) {
          const refs = CapabilityEvidence.setReferences(s);
          if (refs.some((ref) => eraseMemberSet.has(String(ref).toLowerCase()))) {
            plannedSetIds.push(s.set_id);
          }
        }
        // 待摘引用：集合里所有 practice_id ∩ 本次擦除成员（只摘不删）。
        // 集合本身若已在 planned_ids 里，摘引用对它无意义，一并跳过。
        const plannedSetIdSet = new Set(plannedSetIds);
        const detachPracticeIds = [];
        for (const s of allSets) {
          if (plannedSetIdSet.has(s.set_id)) continue;
          for (const it of s.items || []) {
            if (!it || !it.practice_id) continue;
            if (eraseMemberSet.has(String(it.practice_id).toLowerCase())) {
              detachPracticeIds.push(String(it.practice_id));
            }
          }
        }
        capabilityEvidencePlan = {
          mode: 'subset_filter',
          file_present_at_plan: setsRead.present,
          planned_ids: plannedSetIds,
          unattributed_count: 0,
          detach_practice_ids: [...new Set(detachPracticeIds)],
        };
      }
    }
    draftsPlan.capability_evidence_plan = capabilityEvidencePlan;

    // P8：跨场景多视角汇总（drafts_and_temp 组新增 kind scene_synthesis）。
    // 汇总无 TTL（用户问过的问题不是临时物）。三类动作分开，不混：
    //  - planned_ids（整份删除）：**只有** instance_ids 归属——场景被擦后剩余不足 2 个视角，
    //    这份「多视角汇总」不再成立，留着会让用户以为还有别的视角可看；
    //  - dropped_instance_ids（摘视角）：场景被擦但汇总仍 ≥2 视角 → 摘掉对应视角卡与 ID；
    //  - scrub_object_ids（清文本）：被擦对象出现在 evidence/judgment 里 → 清 title 与
    //    summary_excerpt。**不能让被擦内容的文本在本文件里存活**；引用留着，读取时判 invalid。
    // 三者都只凭结构化 ID 求交，禁止读 question_text / title / summary_excerpt 自由文本。
    let sceneSynthesisPlan = null;
    {
      const synthRead = SceneSynthesis.readSynthesesStrict(dataDir);
      const allSyntheses = synthRead.syntheses;
      if (req.scope_kind === 'global') {
        sceneSynthesisPlan = {
          mode: 'global_file_delete',
          file_present_at_plan: synthRead.present,
          planned_ids: allSyntheses.map((s) => s.synthesis_id),
          unattributed_count: 0,
          dropped_instance_ids: [],
          scrub_object_ids: [],
        };
      } else {
        const eraseMemberSet = new Set(
          (Array.isArray(eraseMemberIds) ? eraseMemberIds : []).map((v) => String(v).toLowerCase()),
        );
        const plannedSynthesisIds = [];
        const droppedInstanceIds = new Set();
        const scrubObjectIds = new Set();
        for (const s of allSyntheses) {
          const instanceIds = Array.isArray(s.instance_ids) ? s.instance_ids : [];
          const keptInstanceIds = instanceIds.filter(
            (id) => !eraseMemberSet.has(String(id).toLowerCase()),
          );
          if (keptInstanceIds.length !== instanceIds.length) {
            for (const id of instanceIds) {
              if (eraseMemberSet.has(String(id).toLowerCase())) droppedInstanceIds.add(String(id));
            }
            if (keptInstanceIds.length < 2) {
              plannedSynthesisIds.push(s.synthesis_id);
              continue;
            }
          }
          // 被擦对象若出现在视角卡里，需要清文本（即使整份汇总要删，也一并记下，
          // 删除路径本来就不留任何内容，多记不产生副作用）。
          for (const view of s.views || []) {
            for (const ref of view.evidence || []) {
              if (ref && eraseMemberSet.has(String(ref.object_id).toLowerCase())) {
                scrubObjectIds.add(String(ref.object_id));
              }
            }
            for (const item of view.judgment || []) {
              for (const id of item.source_object_ids || []) {
                if (eraseMemberSet.has(String(id).toLowerCase())) scrubObjectIds.add(String(id));
              }
            }
          }
        }
        sceneSynthesisPlan = {
          mode: 'subset_filter',
          file_present_at_plan: synthRead.present,
          planned_ids: plannedSynthesisIds,
          unattributed_count: 0,
          dropped_instance_ids: [...droppedInstanceIds],
          scrub_object_ids: [...scrubObjectIds],
        };
      }
    }
    draftsPlan.scene_synthesis_plan = sceneSynthesisPlan;

    // 备份：必须由可信来源（deps.listActiveBackups）枚举 active 备份；
    // 无来源 = 备份组不可扫描，fail-closed 阻断（不能以空数组冒充已扫描）。
    if (typeof deps.listActiveBackups !== 'function') {
      throw coordinatorError(
        'ERR_ERASURE_BLOCKING',
        '缺少 active 备份枚举来源，备份副本组不可扫描，阻断 prepare',
      );
    }
    const activeBackups = (() => {
      try {
        return deps.listActiveBackups();
      } catch (e) {
        // D3b-6-1 closeout P1：scanner 异常必须归一化为稳定码。
        // 裸调用会让原始 IO 错误（可能含路径/底层细节/目标 ID）原样冒出，
        // 既破坏 hard-delete 缺组的稳定失败契约，也可能把敏感现场带进错误文本。
        // 原文只进本地日志，对外只给脱敏稳定码。
        console.error('[erasure] active 备份扫描失败（原文不下发）:', e && e.message);
        throw coordinatorError('ERR_ERASURE_BLOCKING', 'active 备份扫描失败，备份副本组不可扫描');
      }
    })();
    if (!Array.isArray(activeBackups)) {
      throw coordinatorError('ERR_ERASURE_BLOCKING', 'active 备份枚举结果非法');
    }
    const candidateBackupIds = B.selectBackupsForRevocation(activeBackups);

    // 明文/临时/恢复副本 locator 冻结（D3b-3 §2 签认、D3b-6-1 closeout P0-2 落地）：
    // 必须由可信扫描器（deps.listPlaintextRecoveryLocators）真实枚举；**无扫描器 →
    // 备份副本组不可扫描，fail-closed 阻断**（禁空数组冒充）。空数组只在扫描器真跑过
    // 且证明无副本时才合法。纳入 execution 承诺（ExecutionPlan 新字段）。
    if (typeof deps.listPlaintextRecoveryLocators !== 'function') {
      throw coordinatorError(
        'ERR_ERASURE_BLOCKING',
        '缺少明文/临时/恢复副本枚举来源，备份副本组不可扫描，阻断 prepare',
      );
    }
    const plaintextLocators = (() => {
      try {
        return deps.listPlaintextRecoveryLocators();
      } catch (e) {
        console.error('[erasure] 明文副本扫描失败（原文不下发）:', e && e.message);
        throw coordinatorError('ERR_ERASURE_BLOCKING', '明文副本扫描失败，备份副本组不可扫描');
      }
    })();
    const plaintextParsed = B.ErasurePlaintextLocatorsSchema.safeParse(plaintextLocators);
    if (!plaintextParsed.success) {
      throw coordinatorError('ERR_ERASURE_BLOCKING', '明文副本 locator 集合非法（kind/rel/before_sha256/action 不合契约）');
    }

    // D3b-6-5b：缓存定位符五类完整清单由可信扫描器冻结。
    // 无扫描器 → 缓存组不可扫描，fail-closed 阻断（禁"部分清单"冒充完整盘点）。
    // 注意：这是**新 prepare 的必备步骤**——因此"字段缺席"只可能来自 legacy-soft
    // 历史计划（v0.3 §7），由 prepare 入口的 legacy 分支识别，不得走本路径。
    let cacheLocators = null;
    try {
      if (typeof deps.listCacheLocators !== 'function') {
        throw coordinatorError('ERR_ERASURE_BLOCKING', '缺少缓存定位符枚举来源，缓存组不可扫描，阻断 prepare');
      }
      cacheLocators = deps.listCacheLocators();
    } catch (e) {
      if (e && e.code === 'ERR_ERASURE_BLOCKING') throw e;
      console.error('[erasure] 缓存定位符扫描失败（原文不下发）:', e && e.message);
      throw coordinatorError('ERR_ERASURE_BLOCKING', '缓存定位符扫描失败，缓存组不可扫描');
    }
    const cacheParsed = B.ErasureCacheLocatorsSchema.safeParse(cacheLocators);
    if (!cacheParsed.success) {
      throw coordinatorError('ERR_ERASURE_BLOCKING', '缓存定位符清单非法（必须恰含五类、无重复、固定 canonical 顺序）');
    }

    // D3b-6-5：workspace_content 独立定位符由可信扫描器冻结。
    // 无扫描器 → 该组不可扫描，fail-closed 阻断（与缓存组同口径：
    // 不得以"没有扫描器"冒充"已扫描为空"）。
    //
    // 为什么必须独立冻结（本组此前四项恒假的真实原因）：四个 kind 是真实对象类型
    // 且有独立引用语义（message.thread_id 为 required-uuid，必须随线程删除），
    // 却一直由 authoritative 的 target_groups[].object_ids 统一携带——即"对象已被擦，
    // 但没有独立证据证明"。本定位符把本组覆盖的线程/对象/计数显式冻结，
    // 使 plan_bound 由**本组自己的**证据证明，不冒用邻组条目。
    let workspaceScan = null;
    try {
      if (typeof deps.scanWorkspaceContent !== 'function') {
        throw coordinatorError('ERR_ERASURE_BLOCKING', '缺少工作空间内容扫描来源，workspace_content 组不可扫描，阻断 prepare');
      }
      // P0-2（复判）：scanner 必须按**本次 scope 的权威成员集**过滤，不得扫全库。
      // 范围外 workspace 对象（如另一条对话线程）若被冻结进本组，将来接入 executor
      // 又会因不属于 authoritative_object_ids 而被拒——形成"能扫描不能执行"的半死状态。
      // 卡面第二部分：workspace scanner 必须按**级联后的执行成员集**扫描，
      // 否则知识枝条衍生物（unit/practice）不会进入 workspace locator。
      workspaceScan = deps.scanWorkspaceContent({ scopeObjectIds: eraseMemberIds });
    } catch (e) {
      if (e && e.code === 'ERR_ERASURE_BLOCKING') throw e;
      console.error('[erasure] 工作空间内容扫描失败（原文不下发）:', e && e.message);
      throw coordinatorError('ERR_ERASURE_BLOCKING', '工作空间内容扫描失败，workspace_content 组不可扫描');
    }
    // 承诺由内容重算（Schema 层会再核一次；此处显式算出让错误信息可读）
    const workspaceCommitment = B.computeWorkspaceBeforeCommitment({
      kinds: B.WORKSPACE_CONTENT_KINDS,
      thread_ids: workspaceScan.thread_ids,
      object_ids: workspaceScan.object_ids,
      thread_message_counts: workspaceScan.thread_message_counts,
      unlink_instructions: [],
    });
    const workspaceParsed = B.ErasureWorkspaceLocatorsSchema.safeParse([{
      kinds: B.WORKSPACE_CONTENT_KINDS,
      thread_ids: workspaceScan.thread_ids,
      object_ids: workspaceScan.object_ids,
      thread_message_counts: workspaceScan.thread_message_counts,
      unlink_instructions: [],
      before_commitment: workspaceCommitment,
    }]);
    if (!workspaceParsed.success) {
      throw coordinatorError('ERR_ERASURE_BLOCKING', 'workspace 定位符非法（必须恰一条、四类 kinds 固定顺序、承诺由内容重算）');
    }

    // 归档：按 dataDir 中实际存在的归档密文冻结 purpose（不存在即确为空）
    const archivePurposes = [];
    if (fs.existsSync(path.join(dataDir, Archive.INLINE_ARCHIVE_FILE))) {
      archivePurposes.push('gp-legacy-inline-archive');
    }
    if (fs.existsSync(path.join(dataDir, Archive.PROVENANCE_ARCHIVE_FILE))) {
      archivePurposes.push('gp-migration-provenance');
    }
    // D3b-4 P0-3 根治：归档计划必须冻结**旧前像 + 本次要移除的事件集合**。
    // 只冻前像、把 action 一律写成 none，等于"归档原文可恢复却声称完成"——那是撒谎。
    // 归档过滤器（D3b-3 applyFilters）按**迁移后事件 id** 匹配，因此 prepare 必须真开封
    // 读出内联账本的事件 id 集合，与本次 scope 的事件 id 求交集，把交集冻结成
    // removed_event_ids；交集为空即 action='none'，此时"untouched"是**已证明**的结论，
    // 而不是"没检查"。交集非空即 reseed_filtered，阶段 7 真删真重播种。
    //
    // D3b-6-2f 修复（裁决选项 1）：`revoke_whole` 表示**整包密码学吊销**，与逐事件
    // 过滤是两种互斥语义，不得混进同一个 action。hard_delete=true 时
    // `removed_event_ids`/`removed_provenance_refs` **从构造上就不产生**——
    // 不是"先统一计算再清空"（那仍会让交集结果短暂存在于中间变量、可能被诊断或
    // 未来逻辑误消费）。hard 分支在此处短路，soft 逻辑完全不变。
    const archivePlan = [];
    let archiveActivationId = null;
    let archivePlain = null;
    const isHardDelete = req.hard_delete === true;
    if (!isHardDelete && archivePurposes.length > 0) {
      archiveActivationId = readArchiveActivationId(dataDir, archivePurposes);
      archivePlain = openArchivesPlaintext(dataDir, archiveActivationId);
    }
    // scope 目标事件 id：auth 组（随对象擦除）+ event 组（redaction 目标）。
    // **仅 soft 路径计算**——hard 的 revoke_whole 不需要逐事件清单。
    const scopeEventIds = new Set();
    if (!isHardDelete) {
      for (const eid of redactEventIds) scopeEventIds.add(eid);
      for (const eid of refEventIds) scopeEventIds.add(eid);
    }
    const inlineIds = new Set(
      archivePlain ? archivePlain.inlineIds : [],
    );
    const removedEventIds = [...scopeEventIds].filter((id) => inlineIds.has(id)).sort();
    const removedProvenanceRefs = archivePlain
      ? archivePlain.provenanceTargetIds.filter((id) => removedEventIds.includes(id)).length
      : 0;
    for (const purpose of archivePurposes) {
      const encFile = purpose === 'gp-legacy-inline-archive'
        ? Archive.INLINE_ARCHIVE_FILE
        : Archive.PROVENANCE_ARCHIVE_FILE;
      const encPath = path.join(dataDir, encFile);
      let enc;
      try {
        enc = JSON.parse(fs.readFileSync(encPath, 'utf8'));
      } catch (e) {
        throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', '归档密文不可解析：' + encFile);
      }
      if (!enc || typeof enc.key_id !== 'string' || typeof enc.ciphertext !== 'string') {
        throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', '归档密文信封缺 key_id/ciphertext：' + encFile);
      }
      const isInline = purpose === 'gp-legacy-inline-archive';
      let action;
      if (isHardDelete) {
        // revoke_whole：整包密码学吊销。逐事件过滤清单**不产生**——
        // hard 的 executor 只依赖 purpose/前像/凭证/settlement 身份。
        action = 'revoke_whole';
        archivePlan.push({
          purpose,
          action,
          removed_event_ids: [],
          removed_provenance_refs: 0,
          old_key_id: enc.key_id,
          old_ciphertext_sha256: Efs.sha256Bytes(Buffer.from(enc.ciphertext, 'base64')),
        });
        continue;
      }
      const mine = isInline ? removedEventIds.length : 0;
      const provRefs = isInline ? 0 : removedProvenanceRefs;
      if (mine > 0 || provRefs > 0) action = 'reseed_filtered';
      else action = 'none';
      archivePlan.push({
        purpose,
        action,
        removed_event_ids: isInline ? removedEventIds : [],
        removed_provenance_refs: provRefs,
        old_key_id: enc.key_id,
        old_ciphertext_sha256: Efs.sha256Bytes(Buffer.from(enc.ciphertext, 'base64')),
      });
    }
    void archiveActivationId;
    if (req.hard_delete && archivePurposes.length !== 2) {
      throw coordinatorError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        'hard_delete 要求归档组双 purpose 均可扫描，实际 ' + archivePurposes.length + ' 个',
      );
    }

    // quarantine（P0-4）：必须由可信扫描器（deps.listQuarantineLocators）真实枚举；
    // 无扫描器 = quarantine 副本组不可扫描，fail-closed，禁止以空数组冒充“已扫描为空”。
    if (typeof deps.listQuarantineLocators !== 'function') {
      throw coordinatorError(
        'ERR_ERASURE_BLOCKING',
        '缺少 quarantine 可信扫描来源，quarantine 副本组不可扫描，阻断 prepare',
      );
    }
    const quarantineLocators = deps.listQuarantineLocators();
    if (
      !Array.isArray(quarantineLocators)
      || quarantineLocators.some(
        (q) => !q || typeof q.kind !== 'string' || typeof q.ref !== 'string'
          || q.kind.length === 0 || q.ref.length === 0,
      )
    ) {
      throw coordinatorError('ERR_ERASURE_BLOCKING', 'quarantine 扫描结果非法，阻断 prepare');
    }

    // quarantine 冻结计划（D3b-3 §8.1 / D3b-4 hardening P0-2、hardening-2 P1-1）：
    // 阶段 8 必须消费**前像 + 逐 record 处置 + 双承诺**，不允许"执行期现算"。
    //
    // 归属算法（hardening-2 P1-1：上一版"任何非空隔离区一律阻断"使子集路径在生产
    // 永远不可达，等于把 reseal_filtered 实现成了死代码）：
    //  1) hard_delete → 全部记录 delete_whole（整包删除，不可删一半）；
    //  2) 普通删除 → **逐记录判定归属**：记录正文（payload 的规范投影，含嵌套文本）
    //     命中本次 scope 的任一成员 ID（对象 id / 事件 id / 命令键）→ delete_record；
    //     正文里没有 → retain（这条记录不含本次目标，可原样留存）；
    //  3) 无法判定（payload 缺失/非结构化，扫不出稳定文本）→ 该记录 unattributable，
    //     **只阻断这一条**，并在错误里点名它的 quarantine_id；其余记录照常冻结。
    //     判据是"正文里有没有目标身份"，不是"这条记录看起来像不像"——猜着删比留着更危险。
    const quarantineStore = deps.quarantineStore;
    const quarantineFile = quarantineStore ? quarantineStore.file : null;
    const quarantinePresent = !!(quarantineFile && fs.existsSync(quarantineFile));
    let quarantinePlan;
    if (!quarantineStore && quarantineLocators.length > 0) {
      throw coordinatorError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        '隔离区有冻结 locator 但未接线扫描器/密封适配，无法开封核对：阻断 prepare',
      );
    }
    if (quarantinePresent && !quarantineStore) {
      throw coordinatorError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        '隔离区文件存在但未接线：无法按前像承诺结算，阻断 prepare',
      );
    }
    let quarantineRecords = [];
    if (quarantinePresent) {
      const raw = JSON.parse(fs.readFileSync(quarantineFile, 'utf8'));
      quarantineRecords = quarantineStore.open(raw.sealed);
      if (!Array.isArray(quarantineRecords)) {
        throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', '隔离区解封结果非法，阻断 prepare');
      }
    }
    // 本次范围的成员身份集合——归属判定的唯一依据。
    // 只收 UUID：命令键是自由文本（可能只有 8 字符），拿它做 token 匹配等于按内容猜。
    const UUID_RE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    const scopeIdentities = new Set([
      ...eraseMemberIds, ...refEventIds, ...redactEventIds,
    ].filter((id) => typeof id === 'string' && UUID_RE_ID.test(id)));
    const unattributable = [];
    const quarantineClassify = (record) => {
      if (req.hard_delete) return { disposition: 'delete_whole' };
      const verdict = quarantineRecordAttribution(record, scopeIdentities);
      if (verdict === 'belongs') return { disposition: 'delete_record', recordId: record.quarantine_id };
      if (verdict === 'clean') return { disposition: 'retain' };
      unattributable.push(record.quarantine_id);
      return { disposition: 'retain' };
    };
    void unattributable;
    if (!req.hard_delete && unattributable.length === 0 && quarantineRecords.length > 0) {
      // 先跑一遍分类以收集 unattributable（在 buildQuarantinePlan 之前）
      for (const r of quarantineRecords) quarantineClassify(r);
      if (unattributable.length > 0) {
        throw coordinatorError(
          'ERR_ERASURE_GROUP_UNAVAILABLE',
          `隔离记录 ${unattributable.join(',')} 无法判定是否含本次目标（正文不可扫描）：`
            + '不得猜着删，请人工处置后重试',
        );
      }
    }
    quarantinePlan = B.buildQuarantinePlan({
      groupPresent: quarantinePresent,
      beforeFileSha256: quarantinePresent ? Efs.sha256File(quarantineFile) : '0'.repeat(64),
      liveRecords: quarantineRecords,
      locators: quarantineRecords.map((r) => ({ kind: 'quarantine_record', ref: r.quarantine_id })),
      classify: (l) => {
        if (req.hard_delete) return { disposition: 'delete_whole' };
        const rec = quarantineRecords.find((r) => r.quarantine_id === l.ref);
        return rec ? quarantineClassify(rec) : { disposition: 'retain' };
      },
      requestId,
      sha256: (t) => Efs.sha256Bytes(Buffer.from(t, 'utf8')),
    });
    void unattributable;

    // 业务计划承诺（D3b-1 窄算法）：候选/提醒定位符已真实冻结
    const businessCommitment = B.computeErasurePlanCommitment({
      object_ids: eraseMemberIds,
      proposal_ids: proposalIds,
      reminder_keys: reminderKeys,
      unlink,
    });

    // ── redaction 审计 ID 仅逐 changed 目标分配；按目标在 g1 中的批次位置分组切片 ──
    const redactCount = redactEventIds.length;
    const batchCount = redactCount === 0 ? 0 : Math.ceil(redactCount / B.ERASURE_REDACTION_BATCH_SIZE);
    const redactionBatchIds = [];
    for (let i = 0; i < batchCount; i += 1) redactionBatchIds.push(randomUuid());
    const auditIdByEvent = new Map();
    for (const t of changedClassify) auditIdByEvent.set(t.event_id, randomUuid());
    const redactionBatchChangedCounts = [];
    const perBatchAuditIds = [];
    for (let i = 0; i < batchCount; i += 1) {
      const lo = i * B.ERASURE_REDACTION_BATCH_SIZE;
      const slice = redactEventIds.slice(lo, lo + B.ERASURE_REDACTION_BATCH_SIZE);
      const ids = slice.filter((e) => auditIdByEvent.has(e)).map((e) => auditIdByEvent.get(e));
      redactionBatchChangedCounts.push(ids.length);
      perBatchAuditIds.push(ids);
    }
    const perTargetAuditIds = changedClassify.map((t) => auditIdByEvent.get(t.event_id));

    // D3b-4：统一凭证 ID 在 prepare 门内冻结一次（副本组结算与 Evidence/Receipt 共用）
    const credentialId = randomUuid();


    const preallocated = {
      existing_request_governance_event_ids: B.locateGovernanceSelfCleanup(triples, requestId),
      request_processing_event_id: randomUuid(),
      request_completed_event_id: randomUuid(),
      request_failed_event_id: randomUuid(),
      abort_recorded_event_id: randomUuid(),
      abort_withdrawn_event_id: randomUuid(),
      business_audit_event_id: randomUuid(),
      redaction_audit_event_ids: perTargetAuditIds,
    };

    // D3b-4：治理自清理切片 = prepare 门内已存在的本请求治理事件
    //  + **预分配的 request_processing_event_id**。
    // 后者是必须的：begin_processing 治理事件在 journal prepared 之后才落盘，它的关联体
    // 同样携带 subject_ref；若不预先冻结，阶段 9 执行时它已经存在却不在授权切片内——
    // 那条事件就会成为唯一漏网的身份载体（收口事件 completed/failed 不入列：它们在
    // 阶段 9 之后才产生，且关联体 subject_ref 已按 D3b-4 立法为 null）。
    const selfCleanEventIds = preallocated.existing_request_governance_event_ids.includes(
      preallocated.request_processing_event_id,
    )
      ? preallocated.existing_request_governance_event_ids.slice()
      : [...preallocated.existing_request_governance_event_ids, preallocated.request_processing_event_id];

    const scopeDescriptor = req.scope_kind === 'conversation_thread'
      ? { scope_kind: req.scope_kind, thread_id: (req.subject_ref || '').split(':')[1] }
      : { scope_kind: req.scope_kind, subject_ref: req.subject_ref };

    const g1EventIds = [...new Set(redactEventIds)];
    const targetDispositions = g1EventIds.map((eid) => {
      const d = dispositionByEvent.get(eid);
      if (!d) throw coordinatorError('ERR_EVENT_CORRUPT', 'g1 目标缺少冻结 disposition');
      return d;
    });
    // 16 键严格执行计划
    const plan = {
      erasure_request_id: requestId,
      execution_version: n,
      // D3b-4 §2.1：统一 erasure_credential_id —— 备份 registry、归档结算、证据体、
      // 回执四处共用同一凭证身份，跨组串用即 ERR_ERASURE_CREDENTIAL
      erasure_credential_id: credentialId,
      scope_descriptor: scopeDescriptor,
      cutoff: { event_seq: cutEvent, generation: cutGen },
      coverage: {
        target_kinds: req.target_kinds,
        expanded_target_kinds: req.expanded_target_kinds,
        coverage_matrix_version: req.coverage_matrix_version,
        target_policy_version: req.target_policy_version,
        hard_delete: !!req.hard_delete,
      },
      target_groups: [
        {
          group: 'authoritative_business_content',
          kinds: ['growth_object', 'content_body'],
          object_ids: eraseMemberIds,
          expected_count: eraseMemberIds.length,
          event_ids: refEventIds,
          command_keys: tombstoneCommandKeys,
          draft_ids: draftsPlan.planned_ids,
          unlink_instructions: planUnlink,
          proposal_ids: proposalIds,
          reminder_keys: reminderKeys,
        },
        {
          group: 'event_content',
          kinds: ['event_content_bodies', 'event_derived_payloads'],
          object_ids: [],
          expected_count: redactEventIds.length,
          event_ids: g1EventIds,
          command_keys: [],
          draft_ids: [],
          unlink_instructions: [],
          proposal_ids: [],
          reminder_keys: [],
        },
      ],
      candidate_backup_ids: candidateBackupIds,
      // D3b-6-1 closeout P0-2：明文/临时/恢复副本 locator 全集由可信扫描器冻结，
      // 纳入 execution 承诺。空数组 = 扫描器已运行并证明无副本（不是"没有扫描"）。
      plaintext_temp_recovery_locators: plaintextParsed.data,
      // D3b-6-5b：缓存定位符五类完整清单由可信扫描器冻结，纳入 execution 承诺。
      // 新 prepare **始终写入完整五类**（Schema 层强制），因此"字段缺席"只代表 legacy-soft
      // 历史计划；hard-delete 字段缺席一律拒绝（见 prepare 入口的 legacy 分支）。
      cache_locators: cacheParsed.data,
      // D3b-6-5：workspace_content 独立定位符（恰一条）纳入 execution 承诺。
      // 新 prepare **始终写入**（Schema 层强制恰一条），因此"字段缺席"只代表
      // legacy-soft 历史计划；hard-delete 字段缺席一律拒绝。
      workspace_locator: workspaceParsed.data,
      archive_purposes: archivePurposes,
      archive_plan: archivePlan,
      quarantine_locators: quarantineLocators,
      quarantine_plan: quarantinePlan,
      governance_self_cleanup_event_ids: selfCleanEventIds,
      preallocated_events: preallocated,
      drafts_plan: draftsPlan,
      unmapped_keys_policy: unmappedKeysPolicy,
      redaction_batch_size: B.ERASURE_REDACTION_BATCH_SIZE,
      redaction_batch_ids: redactionBatchIds,
      redaction_batch_changed_counts: redactionBatchChangedCounts,
      redaction_changed_event_ids: changedEventIds,
      redaction_target_dispositions: targetDispositions,
      business_plan_commitment: businessCommitment,
    };

    // ── P0-2：hard_delete 闭包门（D3b-6-1：逐组真实适配器证据，取消声明式自证）──
    // 上一版这里手写 `new Set(['authoritative_business_content','event_content'])`，
    // 那是**声明式自证**：它断言"我只有这两组可用"，却从不证明那两组真有
    // scanner/executor/verifier，也不证明其余 11 组确实不存在（设计稿 §1.3）。
    // 现在改为模块私有构造器 buildHardDeleteCapabilityReport(deps, plan)：
    //  - 只从真实依赖与本次冻结计划派生，禁止调用方传入或预置 complete；
    //  - 五项布尔逐项判定（D3b-6-0 S②：不得由 evidence_code 反推布尔）；
    //  - 缺任一组即在任何落盘前 fail-closed（含 journal/槽/DEK 零写入）。
    //
    // 裁决口径①（D3b-6-1）：**只有 hard_delete=true 才构造并执行强制闭包能力门**。
    // 接线初版无条件构造并把门对所有请求生效，导致 D3b-4 的软擦除 happy path
    // 撞上"6 个必续组不完整"——那是接线位置错误（软擦除本就不要求全 13 组），
    // 已修正：软擦除完全不进此门，其自身资格由 execution_availability/drift/
    // blocking/unmapped 等既有 fail-closed 检查负责。
    // 执行承诺必须在能力门**之前**算出（复判 P0 修正）：erasure_maintenance 的
    // plan_bound 谓词读 `plan.execution_plan_commitment`——若在门后才附加该字段，
    // 谓词恒 false，已立法放行的非副本组会以 not_implemented 重新挡住硬门
    // （伞形 G5 实测复现）。承诺计算是纯函数，前移无副作用。
    const executionCommitment = B.computeErasurePlanExecutionCommitment(plan);
    // D3b-6-4：字段分类完整性守卫（fail-closed）。
    // 白名单投影能防「随机产物污染预览」，但防不住「新增删除范围字段忘了进白名单」
    // 这种静默漏绑——新字段只进 execution 承诺、不进预览承诺，用户预览时看不见、
    // 确认后却真删了。此处逐字段核对：计划实际出现的每个键都必须已在
    // ERASURE_PLAN_FIELD_CLASSIFICATION 裁决归属，且 preview 集合与白名单逐项一致。
    B.assertPreviewFieldClassificationComplete(plan);
    if (plan.coverage.hard_delete) {
      // 门内用的 plan 携带执行承诺（与 body 同源同值），谓词据此判定 plan_bound
      const planWithCommitment = Object.assign({}, plan, {
        execution_plan_commitment: executionCommitment,
      });
      const availableGroups = buildHardDeleteAvailableGroups(deps, planWithCommitment);
      // 显式 hardDelete: true（D3b-6-1 裁决：不用计算属性/别名常量绕过静态正则；
      // 静态门的合法演进方式是更新门本身，而不是让生产代码迁就过期正则）。
      // 字段名对齐 kernel 权威签名 validateHardDeleteGroupCoverage({hardDelete, availableGroups})。
      B.validateHardDeleteGroupCoverage({ availableGroups, hardDelete: true });
    }


    const preparedAt = now();
    const body = Object.assign({}, plan, {
      schema: 'gp-erasure-plan-v1',
      execution_plan_commitment: executionCommitment,
      expected_head: { generation: head.generation, next_event_seq: head.next_event_seq },
      stage_bitmap: B.createInitialStageBitmap(),
      stage_results: B.createInitialStageResults(preparedAt),
      hmac: { key_id: null, alg: null },
      created_at: preparedAt,
      updated_at: preparedAt,
    });
    B.ErasurePlanBodySchema.parse(body); // 提前 fail-closed（位图/refine/承诺）

    const authority = {
      request_processing_event_id: preallocated.request_processing_event_id,
      abort_recorded_event_id: preallocated.abort_recorded_event_id,
      abort_withdrawn_event_id: preallocated.abort_withdrawn_event_id,
      business_audit_event_id: preallocated.business_audit_event_id,
      request_completed_event_id: preallocated.request_completed_event_id,
      request_failed_event_id: preallocated.request_failed_event_id,
      governance_self_cleanup_event_ids: selfCleanEventIds,
      redaction_batches: redactionBatchIds.map((id, i) => ({
        redaction_id: id,
        audit_event_ids: perBatchAuditIds[i],
      })),
    };

    return {
      plan,
      body,
      n,
      businessCommitment,
      executionCommitment,
      // D3b-6-3：preview 承诺（只覆盖源事实，排除本次生成的执行身份）。
      // 与 executionCommitment 分工：预览确认绑 preview（对同现场稳定），
      // prepare/恢复/篡改检测仍绑 execution（完整覆盖含生成身份的计划）。
      previewCommitment: B.computeErasurePreviewCommitment(plan),
      authority,
      redactCount,
    };
  }

  /**
   * 单条隔离记录的归属判定（hardening-4 P0-3：密封期可信标签为唯一依据）。
   *
   * 两轮教训：全文子串匹配是 fail-open（自由文本/短键误命中）；纯结构化等值匹配仍是
   * fail-open（对象键不扫描、base64/编码正文被判 clean）。根本问题是：**事后扫描永远
   * 无法自证没有漏**。唯一可信的时机是密封时刻——迁移代码隔离片段时能完整看到原文。
   * 因此归属只认密封期写入的 attribution 标签：
   *  - status='ids_extracted'：标签由密封期完整扫描产生，embedded_ids 与本次 scope
   *    成员（UUID）求交——命中 → belongs；不相交 → clean（这是**已证明**的结论）；
   *  - status='opaque' / 'empty' 之外的缺失或未知形态：无标签 = 无法自证 → unknown（阻断）；
   *  - status='empty'：payload 本就为空 → clean；
   *  - 标签判 clean 之后仍做一道**等值复核**（payload 任意叶子字符串/对象键与目标
   *    UUID 逐字相等 → belongs）：标签防"漏扫"，等值防"标签被篡改/写错"，双保险。
   *  - 任何子串命中（值或键）→ unknown（可能是引用/举例），不据此删除。
   */
  function quarantineRecordAttribution(record, scopeIdentities) {
    if (!record || typeof record !== 'object') return 'unknown';
    const tag = record.attribution;
    if (!tag || typeof tag !== 'object'
      || !['ids_extracted', 'opaque', 'empty'].includes(tag.status)
      || !Array.isArray(tag.embedded_ids)) {
      return 'unknown'; // 无可信标签 = 无法自证（含旧格式记录）
    }
    if (tag.status === 'opaque') return 'unknown';
    if (tag.status === 'empty') return 'clean';
    const embedded = new Set(tag.embedded_ids);
    for (const id of scopeIdentities) {
      if (embedded.has(id)) return 'belongs';
    }
    // 等值复核（值与对象键）：标签说不相交，但正文里逐字出现了目标身份 → 标签不可信
    const payload = record.payload;
    let exactHit = false;
    let substringHit = false;
    const visit = (node, key, depth) => {
      if (depth > 12) { substringHit = true; return; }
      if (typeof node === 'string') {
        if (scopeIdentities.has(node)) { exactHit = true; return; }
        for (const id of scopeIdentities) {
          if (node.indexOf(id) >= 0) { substringHit = true; return; }
        }
        return;
      }
      if (node === null || typeof node === 'number' || typeof node === 'boolean') return;
      if (Array.isArray(node)) { for (const it of node) visit(it, key, depth + 1); return; }
      if (typeof node === 'object') {
        for (const k of Object.keys(node)) {
          if (scopeIdentities.has(k)) { exactHit = true; return; }
          visit(node[k], k, depth + 1);
        }
        return;
      }
      substringHit = true;
    };
    if (payload !== null && payload !== undefined) visit(payload, null, 0);
    if (typeof record.note === 'string' && scopeIdentities.has(record.note)) exactHit = true;
    if (exactHit) return 'belongs';
    if (substringHit) return 'unknown'; // 标签与正文矛盾：无法判定
    return 'clean';
  }

  /** 从 archive-keys.json 任一 active 条目取 activation_id（开封 AAD 必需） */
  function readArchiveActivationId(dataDir, purposes) {
    const keysPath = path.join(dataDir, Archive.ARCHIVE_KEYS_FILE);
    if (!fs.existsSync(keysPath)) return null; // 归档组不存在：bundle 携带 null，终验按 absent 核文件事实
    let doc;
    try {
      doc = JSON.parse(fs.readFileSync(keysPath, 'utf8'));
    } catch (e) {
      throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', 'archive-keys.json 不可读：' + e.message);
    }
    const entries = (doc && Array.isArray(doc.entries)) ? doc.entries : [];
    for (const purpose of purposes) {
      const hit = entries.find((e) => e && e.purpose === purpose && (!e.status || e.status === 'active'));
      if (hit && typeof hit.activation_id === 'string') return hit.activation_id;
    }
    return null; // 无 active 条目：视同组不存在，由终验的文件事实门判定
  }

  /**
   * 可信开封归档两个 purpose，只取"过滤判定所需"的最小信息：
   * 内联账本的事件 id 集合 + 溯源条目的 target_event_id 列表。
   * 任一解密失败 = 归档组不可扫描 → 阻断 prepare（不得按"看不见就没有"处理）。
   */
  function openArchivesPlaintext(dataDir, activationId) {
    // D3b-6-2f closeout：可注入探针（仅测试用）。缺省 null ⇒ 生产路径逐字不变。
    // 用途：证明 hard_delete=true 时本函数**根本不被调用**（revoke_whole 不解密归档），
    // 以及 soft 路径确实调用它（对照组）。
    if (deps.__openArchivesPlaintextProbe) {
      deps.__openArchivesPlaintextProbe({ dataDir, activationId });
    }
    let inlineEnc;
    let provenanceEnc;
    let keysDoc;
    try {
      inlineEnc = JSON.parse(fs.readFileSync(path.join(dataDir, Archive.INLINE_ARCHIVE_FILE), 'utf8'));
      provenanceEnc = JSON.parse(fs.readFileSync(path.join(dataDir, Archive.PROVENANCE_ARCHIVE_FILE), 'utf8'));
      keysDoc = JSON.parse(fs.readFileSync(path.join(dataDir, Archive.ARCHIVE_KEYS_FILE), 'utf8'));
    } catch (e) {
      throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', '归档文件不可读：' + e.message);
    }
    let opened;
    try {
      opened = Archive.openArchiveBundle(protector, {
        activationId, inlineEnc, provenanceEnc, keysDoc,
      });
    } catch (e) {
      throw coordinatorError(
        'ERR_ERASURE_GROUP_UNAVAILABLE',
        '归档不可开封（副本组不可扫描，阻断 prepare）：' + e.message,
      );
    }
    let inlineIds = [];
    try {
      const doc = JSON.parse(String(opened.inlineLedger));
      inlineIds = (Array.isArray(doc.data) ? doc.data : []).map((row) => row.id).filter((x) => typeof x === 'string');
    } catch (e) {
      throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', '内联归档正文解析失败：' + e.message);
    }
    let provenanceTargetIds = [];
    try {
      const doc = JSON.parse(String(opened.provenance));
      provenanceTargetIds = (Array.isArray(doc.entries) ? doc.entries : [])
        .map((en) => en.target_event_id)
        .filter((x) => typeof x === 'string');
    } catch (e) {
      throw coordinatorError('ERR_ERASURE_GROUP_UNAVAILABLE', '溯源归档正文解析失败：' + e.message);
    }
    return { inlineIds, provenanceTargetIds };
  }

  /** scope 内每个成员当前可见的最大 present-link 事件 seq（drift 证据） */
  function computeObjectLastEventSeq(triples, memberIds) {
    const members = new Set(memberIds);
    const out = {};
    for (const t of triples) {
      const link = t.link;
      if (!link || link.link_status === 'redacted') continue;
      const oid = link.object_id;
      if (typeof oid !== 'string' || !members.has(oid)) continue;
      const seq = t.envelope.ledger_seq;
      if (typeof out[oid] !== 'number' || seq > out[oid]) out[oid] = seq;
    }
    return out;
  }

  /** 按名称唯一取 target group（hardening-7：执行器不再按位置读取，缺组/多组 fail-closed） */
  function findTargetGroup(groups, name) {
    const matches = groups.filter((g) => g.group === name);
    if (matches.length !== 1) {
      throw coordinatorError('ERR_EVENT_CORRUPT', `target group ${name} 必须恰好一个，拒绝执行`);
    }
    return matches[0];
  }

  /** 从 preallocated 重建冻结事件授权声明（redaction 审计 ID 按批切片） */
  function authorityFromBody(body) {
    const p = body.preallocated_events;
    return {
      request_processing_event_id: p.request_processing_event_id,
      abort_recorded_event_id: p.abort_recorded_event_id,
      abort_withdrawn_event_id: p.abort_withdrawn_event_id,
      business_audit_event_id: p.business_audit_event_id,
      request_completed_event_id: p.request_completed_event_id,
      request_failed_event_id: p.request_failed_event_id,
      governance_self_cleanup_event_ids: body.governance_self_cleanup_event_ids,
      redaction_batches: body.redaction_batch_ids.map((id, i) => {
        const counts = body.redaction_batch_changed_counts || [];
        const cnt = counts[i] || 0;
        const start = counts.slice(0, i).reduce((a, b) => a + b, 0);
        return { redaction_id: id, audit_event_ids: p.redaction_audit_event_ids.slice(start, start + cnt) };
      }),
    };
  }

  /**
   * 重启/续跑现场重建：读 journal → 以 baseline 开槽 → 判定关系 → 必要时重绑维护态。
   * 仅用于需要解密的 reconfirm(awaiting_begin) / resume(ready_processing)；
   * abort 走 classifyAbort 专用路径（缺 DEK/槽也可续）。
   * @returns {{req,body,opened,baseline,slot,commitment,lease,relationship}}
   */
  function rehydrate(requestId, gateHandle) {
    const { baseline, slot, journalCommitment } = readPreparedJournal();
    const req = readRequest(requestId);
    const opened = planBodyStore.openSlot({
      slot, requestId, executionVersion: baseline, commitment: journalCommitment,
    });
    const body = opened.body;
    if (body.erasure_request_id !== requestId) {
      throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', 'PlanBody 不属于该请求');
    }

    const status = req.request_status;
    const version = req.execution_version;
    const commitment = req.execution_plan_commitment;
    let relationship;
    if ((status === 'recorded' || status === 'withdrawn') && commitment === null) {
      if (version === baseline) relationship = 'awaiting_begin';
      else if (version === baseline + 1) relationship = 'abort_tuple';
      else throw coordinatorError('ERR_ERASURE_BASELINE_MISMATCH', 'request 版本与基线关系矛盾，保留现场');
    } else if (status === 'processing' && version === baseline + 1
      && commitment === body.execution_plan_commitment) {
      relationship = 'ready_processing';
    } else {
      throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', 'request↔PlanBody 三方不一致，保留现场');
    }

    // 重绑维护态（重启后 storage 未绑定）；同实例已绑定则复用 live lease
    let lease;
    const existing = live.get(requestId);
    if (existing) {
      lease = existing.lease;
    } else {
      const authority = authorityFromBody(body);
      lease = storage.bindErasureMaintenance(registry, {
        requestId,
        phase: 'prepared',
        currentStage: 'plan_committed',
        planBodyCommitment: journalCommitment,
        activeSlot: slot,
        executionPlanCommitment: body.execution_plan_commitment,
        executionVersion: version,
        authority,
      });
      live.set(requestId, { lease, slot, commitment: journalCommitment, body, baseline });
    }
    return { req, body, opened, baseline, slot, commitment: journalCommitment, lease, relationship };
  }

  function issuePreparedToken(req, body, slot, planBodyCommitment, version, ports) {
    return registry.issue({
      requestId: req.id,
      phase: 'prepared',
      ports,
      now,
      planBodyCommitment,
      activeSlot: slot,
      executionPlanCommitment: body.execution_plan_commitment,
      executionVersion: version,
    });
  }

  /** begin CAS：recorded(基线 n) → processing(n+1)，槽不重密封；同相推进维护版本 */
  function performBegin(ctx) {
    const { req, body, slot, commitment, lease, baseline } = ctx;
    const authority = authorityFromBody(body);
    const token = issuePreparedToken(req, body, slot, commitment, baseline, ['updateErasureRequest']);
    storage.updateErasureRequestStatus({
      erasure_request_id: req.id,
      expected_execution_version: baseline,
      transition: {
        kind: 'begin_processing',
        execution_plan_commitment: body.execution_plan_commitment,
      },
      audit_event_id: body.preallocated_events.request_processing_event_id,
      now: now(),
      randomUuid,
    }, token);
    // prepared 同相仅版本推进（槽与 L1 承诺不变）
    storage.advanceErasureMaintenance(lease, {
      requestId: req.id,
      phase: 'prepared',
      currentStage: 'plan_committed',
      planBodyCommitment: commitment,
      activeSlot: slot,
      executionPlanCommitment: body.execution_plan_commitment,
      executionVersion: baseline,
      authority,
    }, { executionVersion: baseline + 1 });
  }

  function releaseGate(handle, requestId) {
    const snap = gate.snapshot();
    if (snap.state === 'idle') return;
    let h = handle;
    if (!h) {
      const ex = live.get(requestId);
      h = ex && ex.gateHandle;
    }
    if (!h) throw coordinatorError('ERR_ERASURE_GATE_HANDLE', '缺少可释放的维护门句柄');
    gate.release(h);
  }

  /**
   * prepare：recorded(ready) → 门内冻结 → 槽a/keys/journal → begin → processing → 持久门。
   */
  async function prepare(requestId, options) {
    // P0-2 gate-first：仅凭 request ID 安装 PREPARING 门（即刻封锁新任务/数据外发），
    // 再排空在途；任何请求字段都在门内排空后重新读取，避免使用门外旧副本。
    const prepHandle = gate.beginPreparing(requestId);
    let journalWritten = false;
    try {
      const drain = await gate.waitForDrain(prepHandle, { timeoutMs: 30000 });
      if (!drain.drained) {
        throw coordinatorError('ERR_ERASURE_DRAIN_TIMEOUT', '在途任务排空超时');
      }
      // 门内重新读取权威请求并校验（门外读取的旧对象一律作废）
      const req = readRequest(requestId);
      if (req.request_status !== 'recorded') {
        throw coordinatorError('ERR_ERASURE_PHASE', 'prepare 仅接受 recorded 请求，当前 ' + req.request_status);
      }
      // 入口资格——仅 execution_availability='ready'
      if (req.execution_availability !== 'ready') {
        throw coordinatorError(
          'ERR_ERASURE_NOT_READY',
          '协调器仅接受 execution_availability=ready 的请求，当前 ' + req.execution_availability,
        );
      }
      if (req.scope_kind === 'time_range') {
        throw coordinatorError('ERR_ERASURE_TIME_RANGE', 'time_range v1 只登记不执行');
      }
      assertNoResidue();

      const frozen = buildFrozenPlan(req, options);
      const { body, n, executionCommitment, authority, previewCommitment } = frozen;

      // D3b-6-3：确认绑定必须核验**本次实际要执行的那份计划**（裁决第 3 点）。
      // 位置刻意选在 buildFrozenPlan 之后、任何落盘之前：此处拿到的 previewCommitment
      // 就是从即将持久化的同一份计划（同一成员集/定位符/前像/处置动作）投影出来的，
      // 不存在"用一份计划验证、再独立构造另一份去执行"的脱节。
      // 不匹配 ⇒ PREVIEW_STALE，请求与业务现场不变，不留下任何维护制品
      // （槽/DEK/journal 都还未创建），本次临时门由下方 finally 释放。
      if (options && typeof options.expectedPreviewCommitment === 'string') {
        if (previewCommitment !== options.expectedPreviewCommitment) {
          throw coordinatorError(
            'ERR_ERASURE_PREVIEW_STALE',
            '预览已过期（请求或数据已变化），请刷新预览后重新确认',
          );
        }
      } else if (req.hard_delete === true && options && options.requirePreviewCommitment === true) {
        // hard 新开 prepare 必须带预览承诺（缺失视为无效确认，不默认放行）
        throw coordinatorError(
          'ERR_ERASURE_PREVIEW_INVALID',
          '确认缺少有效预览引用，请重新预览',
        );
      }

      // 有序提交：槽 a（未提交制品）→ keys → journal prepared
      const dek = planBodyStore.generateDek();
      const keyId = randomUuid();
      const sealed = planBodyStore.sealToSlot({
        slot: 'a', body, dek, keyId, requestId, executionVersion: n,
      });
      planBodyStore.registerKeyEntry({ requestId, dek, keyId, createdAt: now() });
      Journal.createPreparedJournal(dataDir, {
        requestId, commitment: sealed.commitment, baseline: n,
        createdAt: now(), updatedAt: now(),
      });
      journalWritten = true;

      // journal prepared 后绑定维护态（版本 n），再 begin CAS 推进到 n+1
      const lease = storage.bindErasureMaintenance(registry, {
        requestId,
        phase: 'prepared',
        currentStage: 'plan_committed',
        planBodyCommitment: sealed.commitment,
        activeSlot: 'a',
        executionPlanCommitment: executionCommitment,
        executionVersion: n,
        authority,
      });
      live.set(requestId, { lease, slot: 'a', commitment: sealed.commitment, body, baseline: n });

      const token = issuePreparedToken(req, body, 'a', sealed.commitment, n, ['updateErasureRequest']);
      storage.updateErasureRequestStatus({
        erasure_request_id: requestId,
        expected_execution_version: n,
        transition: {
          kind: 'begin_processing',
          execution_plan_commitment: body.execution_plan_commitment,
        },
        audit_event_id: body.preallocated_events.request_processing_event_id,
        now: now(),
        randomUuid,
      }, token);
      storage.advanceErasureMaintenance(lease, {
        requestId,
        phase: 'prepared',
        currentStage: 'plan_committed',
        planBodyCommitment: sealed.commitment,
        activeSlot: 'a',
        executionPlanCommitment: executionCommitment,
        executionVersion: n,
        authority,
      }, { executionVersion: n + 1 });

      const persistentHandle = gate.upgradeToPersistent(prepHandle);
      live.get(requestId).gateHandle = persistentHandle;

      return {
        phase: 'prepared',
        request_status: 'processing',
        execution_version: n + 1,
        active_slot: 'a',
        redact_count: frozen.redactCount,
        plan_body_commitment: sealed.commitment,
      };
    } catch (e) {
      if (!journalWritten) {
        // P0-5：pre-journal 清理。全部成功且确认无残留才释放门；任一失败门保持锁定。
        let cleanupOk = true;
        try { planBodyStore.revokeKeyEntry(requestId); } catch { cleanupOk = false; }
        try { planBodyStore.deleteSlot('a'); } catch { cleanupOk = false; }
        const art = planBodyStore.listArtifacts();
        const residue = art.slot_a || art.slot_b || art.keys;
        let gateReleased = false;
        if (cleanupOk && !residue) {
          try {
            if (gate.snapshot().state === 'preparing') gate.release(prepHandle);
            gateReleased = true;
          } catch { gateReleased = false; }
        }
        if (!gateReleased) {
          // 清理不完整或门未释放：保持门锁定，返回 recovery（不被原始业务异常掩盖）
          throw coordinatorError(
            'ERR_ERASURE_RECOVERY_REQUIRED',
            'prepare 失败后的 pre-journal 清理不完整（cleanup=' + cleanupOk + ', residue=' + !!residue
              + '），维护门保持锁定，请走恢复协调器',
          );
        }
      }
      throw e;
    }
  }

  /**
   * reconfirm：precommit 崩溃（awaiting_begin）后重放 begin CAS，不重密封槽。
   */
  async function reconfirm(requestId, gateHandle) {
    const ctx = rehydrate(requestId, gateHandle);
    if (ctx.relationship !== 'awaiting_begin') {
      throw coordinatorError('ERR_ERASURE_PHASE', 'reconfirm 仅适用于 awaiting_begin，当前 ' + ctx.relationship);
    }
    performBegin(ctx);
    const ex = live.get(requestId);
    if (gate.snapshot().state !== 'persistent') {
      ex.gateHandle = gate.adoptPersistent(requestId);
    }
    return { phase: 'prepared', request_status: 'processing', execution_version: ctx.baseline + 1 };
  }

  /**
   * resume：重新解封校验同一份冻结计划（ready_processing）。阶段 2–5 执行在步骤 7。
   */
  async function resume(requestId, gateHandle) {
    const ctx = rehydrate(requestId, gateHandle);
    if (ctx.relationship !== 'ready_processing') {
      throw coordinatorError('ERR_ERASURE_PHASE', 'resume 仅适用于 processing 现场，当前 ' + ctx.relationship);
    }
    return {
      phase: 'prepared',
      stage: 'plan_committed',
      request_status: 'processing',
      execution_version: ctx.req.execution_version,
    };
  }

  /**
   * abort 关系分类（不 openSlot、不解密）：据 journal baseline 与请求 status/version/承诺。
   * @returns {'need_status_cas'|'abort_tuple'|'awaiting_begin'}
   */
  function classifyAbort(req, baseline) {
    const status = req.request_status;
    const version = req.execution_version;
    const commitment = req.execution_plan_commitment;
    if (status === 'processing') {
      if (version !== baseline + 1) {
        throw coordinatorError('ERR_ERASURE_BASELINE_MISMATCH', 'processing 版本与基线关系矛盾，保留现场');
      }
      return 'need_status_cas'; // DEK 仍在，需 openSlot 取预分配 ID 后状态 CAS
    }
    if ((status === 'recorded' || status === 'withdrawn') && commitment === null) {
      if (version === baseline) return 'awaiting_begin';
      if (version === baseline + 1) return 'abort_tuple';
      throw coordinatorError('ERR_ERASURE_BASELINE_MISMATCH', 'request 版本与基线关系矛盾，保留现场');
    }
    throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', 'abort：request 状态/承诺与 prepared journal 不一致，保留现场');
  }

  /**
   * abort（仅 prepared）：状态 CAS（processing 时）→ 吊销 DEK → 删双槽 → 最后删 journal → 解锁。
   * 专用恢复路径：abort_tuple 下 DEK 已吊销/槽已删除也能幂等续完，禁止解密/resume。
   * @param {string} requestId
   * @param {'recorded'|'withdrawn'} target 去向（API 必填，无默认）
   * @param {object} [gateHandleArg] 显式门句柄（覆盖构造期默认句柄）
   */
  async function abort(requestId, target, gateHandleArg) {
    if (target !== 'recorded' && target !== 'withdrawn') {
      throw coordinatorError('ERR_ERASURE_TARGET_INVALID', 'abort 必须指定 recorded / withdrawn');
    }
    const { baseline, slot, journalCommitment } = readPreparedJournal();
    const req = readRequest(requestId);
    const kind = classifyAbort(req, baseline);

    if (kind === 'need_status_cas') {
      // begin 已发生、请求仍 processing：DEK 可用，openSlot 取预分配 ID 后状态 CAS
      const opened = planBodyStore.openSlot({
        slot, requestId, executionVersion: baseline, commitment: journalCommitment,
      });
      const body = opened.body;
      if (body.erasure_request_id !== requestId) {
        throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', 'PlanBody 不属于该请求');
      }
      if (req.execution_plan_commitment !== body.execution_plan_commitment) {
        throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', 'processing 承诺与 PlanBody 不一致，保留现场');
      }
      const auditEventId = target === 'recorded'
        ? body.preallocated_events.abort_recorded_event_id
        : body.preallocated_events.abort_withdrawn_event_id;
      const token = issuePreparedToken(req, body, slot, journalCommitment, req.execution_version, ['updateErasureRequest']);
      storage.updateErasureRequestStatus({
        erasure_request_id: requestId,
        expected_execution_version: req.execution_version,
        transition: {
          kind: target === 'recorded' ? 'abort_to_recorded' : 'abort_to_withdrawn',
        },
        audit_event_id: auditEventId,
        now: now(),
        randomUuid,
      }, token);
    } else if (kind === 'abort_tuple') {
      // P0-4：状态 CAS 已冻结终态（请求已 recorded/withdrawn），续跑 target 必须与
      // 当前请求状态严格相等；调用方不得谎报终态（两个方向都校验）。
      if (target !== req.request_status) {
        throw coordinatorError(
          'ERR_ERASURE_PHASE',
          'abort_tuple 终态已冻结为 ' + req.request_status + '，不能改报 ' + target,
        );
      }
    } else {
      // awaiting_begin：请求尚未 begin，仅支持 recorded（本就 recorded，无需状态 CAS）
      if (target === 'withdrawn') {
        throw coordinatorError('ERR_ERASURE_PHASE', '请求尚未 begin，不支持 withdrawn 去向');
      }
    }

    // 物理清理（幂等，容忍缺 DEK/槽）：吊销 DEK → 删双槽 → 最后删 journal
    planBodyStore.revokeKeyEntry(requestId);
    planBodyStore.deleteSlot('a');
    planBodyStore.deleteSlot('b');
    Journal.removeErasureJournal(dataDir);

    // 维护绑定仅同实例存在；重启路径 storage 未绑定（无需 unbind）
    const ex = live.get(requestId);
    const effectiveHandle = gateHandleArg
      ?? defaultGateHandle
      ?? (ex && ex.gateHandle);
    if (ex && ex.lease) storage.unbindErasureMaintenance(ex.lease);
    live.delete(requestId);
    releaseGate(effectiveHandle, requestId);

    return { request_status: target, journal_deleted: true, gate: 'idle' };
  }

  // ───────────────────────── 步骤 7：阶段 2–5 执行器（只消费冻结 ID） ─────────────────────────

  const COMMITTING_STAGES = B.ERASURE_STAGE_BY_PHASE.committing;
  const COMMITTED_STAGES = B.ERASURE_STAGE_BY_PHASE.committed;

  /** 据位图推导给定 phase 内“正在做”的阶段（首个位图为 false 的阶段；全封位返回 null） */
  function currentStageInPhase(stages, body) {
    for (const st of stages) {
      if (body.stage_bitmap[st] !== true) return st;
    }
    return null;
  }

  /** 兼容旧调用点：committing 内当前阶段 */
  function currentCommittingStage(body) {
    return currentStageInPhase(COMMITTING_STAGES, body);
  }

  function existsJournalFile() {
    return fs.existsSync(path.join(dataDir, Journal.JOURNAL_FILE));
  }

  /** 双槽是否确已不在场（不看删除调用的返回值） */
  function planBodyDeletedNow() {
    return [PBS.SLOT_A, PBS.SLOT_B].every((f) => !fs.existsSync(path.join(dataDir, f)));
  }

  function existsConvergeSentinelFile() {
    return fs.existsSync(path.join(dataDir, CONVERGE_SENTINEL));
  }

  /** 收敛缺件门：双槽 / journal / 哨兵 三者必须全部不在场 */
  function convergenceArtifactsGone() {
    return planBodyDeletedNow() && !existsJournalFile() && !existsConvergeSentinelFile();
  }

  /**
   * 物理收尾（幂等、可重入）：删双槽 → 删 journal → 删哨兵。
   * 每一步都以"文件确已不存在"为准；返回 journal 是否确已删除。
   */
  function finishPhysicalConvergence(ctx, slot) {
    void slot;
    for (const f of [PBS.SLOT_A, PBS.SLOT_B]) {
      try { planBodyStore.deleteSlot(f === PBS.SLOT_A ? 'a' : 'b'); } catch { /* 下面按缺件核验 */ }
    }
    // 顺序纪律：**双槽确已消失才删 journal**。journal 是重启续跑的唯一锚点，
    // 若槽删不掉却先把 journal 删了，现场就变成"无锚点的残留密文"——既不能续跑也不能解锁。
    if (!planBodyDeletedNow()) return false;
    try { Journal.removeErasureJournal(dataDir); } catch { /* 下面按缺件核验 */ }
    if (existsJournalFile()) return false;
    // 哨兵删除失败**不得**当"残留无害"：它是权威恢复制品，还带着请求身份、
    // 两类承诺与六枚治理事件 ID。删不掉就不许报收敛成功、不许解锁——下次
    // 重启会看到 journal 已无、哨兵仍在的组合，bootstrap 需按残留清理处理。
    try {
      // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子删入口（erasure_artifacts 组）
      PGate.getDefaultPersistenceGate().removeAtomic(
      PGate.getTarget('erasure_artifacts'), path.join(dataDir, CONVERGE_SENTINEL),
      );
    } catch { /* 下面按缺件核验 */ }
    return !existsConvergeSentinelFile();
  }

  /** 写收敛哨兵（阶段全封位、DEK 将被吊销之后仍需续跑的最后凭据） */
  function writeConvergeSentinel(requestId, ctx, stamp) {
    const body = ctx.body;
    // hardening P0-2：`cache_terminal` 为 null 表示五类终态不完整（阶段 5 未封位，
    // 或某真实类缺终态承诺）。此时**必须 fail-closed**——写出 `cache_terminal: null`
    // 的哨兵，`readConvergeSentinel` 会拒绝它自己，等于现场永久无法收敛。
    const cacheTerminal = cacheTerminalFromPlanBody(body);
    if (!cacheTerminal) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '缓存终态承诺不完整，拒绝写收敛哨兵（否则哨兵读不回来，现场永久卡死）',
      );
    }
    // hardening P0-1（复判）：**写盘前**必须过权威 Schema，不能只在读取端验证。
    // 否则"写得出、读不回"的哨兵一旦落盘，重启即拒，legacy 现场永久无法收敛。
    // 解析失败不得写入（fail-closed），也不得回退成空数组绕过。
    const terminalCheck = B.ErasureCacheTerminalSchema.safeParse(cacheTerminal);
    if (!terminalCheck.success) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '缓存终态承诺未通过权威 Schema，拒绝写哨兵（fail-closed）：'
        + String(terminalCheck.error && terminalCheck.error.message).slice(0, 120),
      );
    }
    const p = body.preallocated_events;
    const bundle = copyGroupBundleFromPlanBody(body);
    // 归档段的 pointer/keys 承诺用**当前活体**值封进哨兵：收尾重启时据此复验，
    // 不依赖已被吊销的 PlanBody。
    try {
      const snap = ArchiveSettlementStore.captureSettlementTerminalState({
        dir: dataDir,
        activationId: bundle.activation_id,
        receiptArchive: bundle.receipt_archive,
      });
      if (snap) {
        bundle.archives.settlement_id = snap.settlement_id;
        bundle.archives.pointer_commitment = snap.pointer_commitment;
        bundle.archives.keys_sha256 = snap.keys_sha256;
        bundle.archives.anchor_source = snap.anchor_source;
      } else if (archiveFilesAbsent(dataDir)) {
        bundle.archives = { archive_group: 'absent' };
      } else {
        // 链验不出来但文件还在：这是"无法判定"，不是"不存在"。
        // 谎称 absent 会让收尾重启把损坏的归档当成本来就没有 —— 那正是本轮 P0-1 的形态。
        bundle.archives = { archive_group: 'unverifiable', error: 'chain_verification_failed_at_seal' };
      }
    } catch (e) {
      bundle.archives = { archive_group: 'unverifiable', error: String(e.message).slice(0, 120) };
    }
    // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（erasure_artifacts 组）
    PGate.getDefaultPersistenceGate().writeAtomic(
      PGate.getTarget('erasure_artifacts'),
      path.join(dataDir, CONVERGE_SENTINEL),
      JSON.stringify({
        schema: CONVERGE_SCHEMA,
        erasure_request_id: requestId,
        plan_body_commitment: ctx.commitment,
        execution_plan_commitment: body.execution_plan_commitment,
        execution_version_at_seal: ctx.version,
        receipt_ref: readRequest(requestId).receipt_ref || null,
        request_processing_event_id: p.request_processing_event_id,
        abort_recorded_event_id: p.abort_recorded_event_id,
        abort_withdrawn_event_id: p.abort_withdrawn_event_id,
        business_audit_event_id: p.business_audit_event_id,
        request_completed_event_id: p.request_completed_event_id,
        request_failed_event_id: p.request_failed_event_id,
      copy_groups: bundle,
      // D3b-6-5b hardening P0-2：缓存组**终态承诺**。收尾重启时 PlanBody 可能已
      // 不可开封（双槽已删），哨兵必须自带缓存终态，否则无法重验缓存现场。
      // `null` = 阶段 5 未封位或五类终态不完整：此时**不得写哨兵**——
      // 写出一个自己读不回来的哨兵会让 legacy-soft 现场永久无法收敛。
      cache_terminal: cacheTerminal,
      // D3b-6-5 P0-1：workspace_content 组终态承诺。收尾重启时 PlanBody 可能已
      // 不可开封，哨兵必须自带本组终态，否则无法重验 workspace 现场。
      // 无 workspace_locator 的 legacy 计划写 `[]`（无终态可核）。
      workspace_terminal: Array.isArray(body.workspace_locator)
        ? [body.workspace_locator[0]] : [],
      sealed_at: stamp,
    }, null, 2));
  }

  /**
   * 读取并**严格校验**哨兵（hardening-2 P0-1）。
   *
   * 哨兵不是普通临时文件：它带着 request 身份、两类承诺、请求版本、Receipt 引用与
   * 六枚治理事件 ID，而且在 PlanBody 已不可开封时**取代**阶段证据。上一版只核
   * `schema + request_id`，等于任何人都能写一个同名文件把协调器带进"只剩收尾"的
   * 路径——那会绕过完整终验。现在按固定字段集逐字校验，多一个键即拒。
   */
  const CONVERGE_REQUIRED_KEYS = [
    'schema', 'erasure_request_id', 'plan_body_commitment', 'execution_plan_commitment',
    'execution_version_at_seal', 'receipt_ref', 'request_processing_event_id',
    'abort_recorded_event_id', 'abort_withdrawn_event_id', 'business_audit_event_id',
    'request_completed_event_id', 'request_failed_event_id', 'sealed_at',
    'copy_groups', 'cache_terminal', 'workspace_terminal',
  ];
  // 无可选字段：哨兵的版本绑定依赖一个立法事实——set_recovery/clear_recovery
  // 不改变 execution_version（D3b-2 状态机：recovery 子态只改 execution_state），
  // complete_with_receipt/fail_terminal 的 +1 发生在哨兵写入之前（阶段 10 封位、
  // 阶段 11 才建哨兵）。因此"请求版本"与"哨兵封印版本"之间不存在两次独立写盘的
  // 崩溃窗：哨兵写失败只会留下"请求版本 == 封印版本"的现场，严格相等门不会死锁。
  // 注：D3b-6-5 起 workspace_terminal 为必填（legacy 计划写空数组）——
  // 不留可选键，避免"新计划缺该键"被当成合法 legacy 现场放过。
  const CONVERGE_OPTIONAL_KEYS = [];
  const CONVERGE_UUID_KEYS = [
    'erasure_request_id', 'request_processing_event_id', 'abort_recorded_event_id',
    'abort_withdrawn_event_id', 'business_audit_event_id', 'request_completed_event_id',
    'request_failed_event_id',
  ];

  function readConvergeSentinel(dir, expect) {
    const file = path.join(dir, CONVERGE_SENTINEL);
    if (!fs.existsSync(file)) return null;
    let d;
    try {
      d = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛哨兵 JSON 损坏，fail-closed');
    }
    if (!d || typeof d !== 'object' || Array.isArray(d)) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛哨兵不是对象，fail-closed');
    }
    const keys = Object.keys(d).sort();
    const want = CONVERGE_REQUIRED_KEYS.slice().sort();
    const unknownKeys = keys.filter((k) => !want.includes(k));
    if (keys.length !== want.length || unknownKeys.length > 0) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '收敛哨兵字段集不符（缺/多字段即拒）：' + keys.join(','),
      );
    }
    if (!HEX64_RE.test(String(d.plan_body_commitment)) || !HEX64_RE.test(String(d.execution_plan_commitment))) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛哨兵承诺字段不是 64hex');
    }
    if (!Number.isInteger(d.execution_version_at_seal) || d.execution_version_at_seal < 0) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛哨兵 execution_version_at_seal 非法');
    }
    if (!d.copy_groups || typeof d.copy_groups !== 'object' || Array.isArray(d.copy_groups)) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '收敛哨兵缺 copy_groups 终态承诺：收尾重启将无法重验副本组',
      );
    }
    // D3b-6-5b hardening P0-2（复验）：缓存终态承诺必须在场且**权威严格**——
    // 旧实现只查 `Array.isArray`，`cache_terminal: []` 合法通过，收尾重验遍历空数组
    // 即**完全跳过**缓存活体核验（fail-open）。
    // 现要求：恰含五类、固定 canonical 顺序、view_cache 携带固定 after commitment、
    // 四类 gap 与冻结计划逐项一致。
    const cacheTerminalError = validateCacheTerminal(d.cache_terminal);
    if (cacheTerminalError) {
      throw coordinatorError('ERR_ERASURE_RECOVERY',
        '收敛哨兵 cache_terminal 终态承诺非法：' + cacheTerminalError);
    }
    // D3b-6-5 P0-1：workspace 终态承诺必须在场。空数组 = legacy 计划（无本组定位符，
    // 无终态可核）；非空必须恰一条且过权威 Schema，否则收尾重验无从比对。
    if (!Array.isArray(d.workspace_terminal)) {
      throw coordinatorError('ERR_ERASURE_RECOVERY',
        '收敛哨兵缺 workspace_terminal 终态承诺：收尾重启将无法重验 workspace 现场');
    }
    if (d.workspace_terminal.length > 0) {
      // M4 最终复验 §3：恢复读取路径容忍旧四类 locator（升级为五类后再校验）。
      const wsNormalized = B.normalizePersistedWorkspaceLocators(d.workspace_terminal);
      const wsCheck = B.ErasureWorkspaceLocatorsSchema.safeParse(wsNormalized);
      if (!wsCheck.success) {
        throw coordinatorError('ERR_ERASURE_RECOVERY',
          '收敛哨兵 workspace_terminal 终态承诺非法：'
          + String(wsCheck.error && wsCheck.error.message).slice(0, 120));
      }
    }
    // 与现场逐字绑定：journal 的承诺、请求身份、请求版本、Receipt 引用
    if (expect) {
      if (expect.planBodyCommitment && d.plan_body_commitment !== expect.planBodyCommitment) {
        throw coordinatorError(
          'ERR_ERASURE_RECOVERY',
          '收敛哨兵 plan_body_commitment 与 journal 不符（跨请求/跨执行混用）',
        );
      }
      if (expect.requestId && d.erasure_request_id !== expect.requestId) {
        throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛哨兵请求身份与 journal 不符');
      }
    }
    return d;
  }

  /** 哨兵与当前请求/回执的一致性（收尾恢复时调用） */
  function assertSentinelMatchesLive(sentinel) {
    const req = readRequest(sentinel.erasure_request_id);
    if (!req) throw coordinatorError('ERR_ERASURE_RECOVERY', '哨兵指向的擦除请求不存在');
    if (req.execution_plan_commitment !== sentinel.execution_plan_commitment) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '哨兵 execution 承诺与请求不符');
    }
    // 版本绑定逐字相等。其安全性依赖立法事实：任何会改变请求版本的转移（终态 +1）
    // 都发生在哨兵诞生之前；哨兵诞生后只有版本中立的 recovery 子态切换（D3b-2 状态机）。
    // 因此哨兵写失败/崩溃不会造成"请求新版本 + 哨兵旧版本"的死锁现场——这正是
    // 不引入 pending 双态协议的原因：为一个不存在的窗口加状态机只会制造新窗口。
    if (req.execution_version !== sentinel.execution_version_at_seal) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        `哨兵封印版本(${sentinel.execution_version_at_seal}) 与请求版本(${req.execution_version}) 不符`,
      );
    }
    if (req.request_status !== 'completed') {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        `哨兵存在但请求未 completed（当前 ${req.request_status}）：不得按收尾路径解锁`,
      );
    }
    return req;
  }

  function slotFileName(slot) {
    return slot === 'a' ? PBS.SLOT_A : PBS.SLOT_B;
  }
  function otherSlotName(slot) {
    return slot === 'a' ? 'b' : 'a';
  }

  /**
   * 加载阶段执行现场：读 journal → 以 baseline 开槽（取 DEK）→ 读请求 → 推导阶段 → 必要时重绑维护。
   */
  function loadExecution(requestId) {
    const j = Journal.readErasureJournal(dataDir);
    if (!j) throw coordinatorError('ERR_ERASURE_JOURNAL_MISSING', '无 journal，无法执行阶段');
    if (!j.ok) throw coordinatorError('ERR_ERASURE_JOURNAL_UNREADABLE', 'journal 损坏，保留现场');
    const data = j.data;
    const phase = data.phase;
    if (phase !== 'prepared' && phase !== 'committing' && phase !== 'committed') {
      throw coordinatorError('ERR_ERASURE_JOURNAL_INVALID', 'journal phase 非法：' + String(phase));
    }
    const baseline = data.plan_body_baseline;
    const slot = data.plan_body_ref === PBS.SLOT_A ? 'a'
      : data.plan_body_ref === PBS.SLOT_B ? 'b' : null;
    if (!slot) throw coordinatorError('ERR_ERASURE_JOURNAL_INVALID', 'journal 槽引用非法');
    const commitment = data.plan_body_commitment;
    // 收敛恢复（D3b-4 hardening P0-1 续跑）：committed 且 11 个阶段位图全封位时，
    // PlanBody 可能已被吊销 DEK 并删槽（上次收敛清理只做了一半）。此时**不再要求开槽**——
    // 现场已经无可复核的阶段证据，剩下的是纯收尾：重验回执 + 删除残留 + 解锁。
    // 只要位图未全封位，缺槽仍然是硬错误（不得跳过未完成的阶段）。
    let opened;
    let body;
    try {
      opened = planBodyStore.openSlot({ slot, requestId, executionVersion: baseline, commitment });
      body = opened.body;
    } catch (e) {
      // 开槽失败：只有"committed + 收敛哨兵在场"才允许降级为纯收尾，
      // 其余缺槽一律硬错误（绝不用"打不开"当"已完成"）。
      if (phase !== 'committed') throw e;
      const sentinel = readConvergeSentinel(dataDir, { requestId, planBodyCommitment: commitment });
      if (!sentinel || sentinel.erasure_request_id !== requestId) throw e;
      const reqConv = assertSentinelMatchesLive(sentinel);
      // 收尾期仍需绑定（持票 + 收敛解锁都要求同租约）；绑定身份取哨兵背书的承诺
      const leaseConv = storage.bindErasureMaintenance(registry, {
        requestId,
        phase: 'committed',
        currentStage: 'journal_committed',
        planBodyCommitment: commitment,
        activeSlot: slot,
        executionPlanCommitment: sentinel.execution_plan_commitment || commitment,
        executionVersion: reqConv.execution_version,
        authority: {
          request_processing_event_id: sentinel.request_processing_event_id || '',
          abort_recorded_event_id: sentinel.abort_recorded_event_id || '',
          abort_withdrawn_event_id: sentinel.abort_withdrawn_event_id || '',
          business_audit_event_id: sentinel.business_audit_event_id || '',
          request_completed_event_id: sentinel.request_completed_event_id || '',
          request_failed_event_id: sentinel.request_failed_event_id || '',
          governance_self_cleanup_event_ids: [],
          redaction_batches: [],
        },
      });
      return {
        requestId, req: reqConv, body: null, opened: null, baseline, slot, commitment,
        journalUpdatedAt: data.updated_at, lease: leaseConv, phase, currentStage: 'journal_committed',
        version: reqConv.execution_version,
        convergenceOnly: true,
        sentinel,
        executionPlanCommitment: sentinel.execution_plan_commitment || commitment,
        authority: {
          request_processing_event_id: sentinel.request_processing_event_id,
          abort_recorded_event_id: sentinel.abort_recorded_event_id,
          abort_withdrawn_event_id: sentinel.abort_withdrawn_event_id,
          business_audit_event_id: sentinel.business_audit_event_id,
          request_completed_event_id: sentinel.request_completed_event_id,
          request_failed_event_id: sentinel.request_failed_event_id,
          governance_self_cleanup_event_ids: [],
          redaction_batches: [],
        },
      };
    }
    if (body.erasure_request_id !== requestId) {
      throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', 'PlanBody 不属于该请求');
    }
    const req = readRequest(requestId);
    if (req.execution_plan_commitment !== body.execution_plan_commitment) {
      throw coordinatorError('ERR_ERASURE_PLAN_CONFLICT', '请求承诺与 PlanBody 不一致，保留现场');
    }
    let currentStage;
    if (phase === 'prepared') currentStage = 'plan_committed';
    else if (phase === 'committing') currentStage = currentCommittingStage(body);
    else {
      currentStage = currentStageInPhase(COMMITTED_STAGES, body);
      if (!currentStage) {
        // committed 全封位：journal 阶段已走完，剩余动作是一次性收敛（重验 → DEK 吊销 →
        // 物理删除 → 解锁）。收敛可重入，故给出稳定终态标识而非报错。
        currentStage = 'journal_committed';
      }
    }
    const version = req.execution_version;
    let lease;
    const ex = live.get(requestId);
    if (ex && ex.lease) {
      lease = ex.lease;
    } else {
      const authority = authorityFromBody(body);
      lease = storage.bindErasureMaintenance(registry, {
        requestId, phase, currentStage,
        planBodyCommitment: commitment, activeSlot: slot,
        executionPlanCommitment: body.execution_plan_commitment,
        executionVersion: version, authority,
      });
      live.set(requestId, { lease, slot, commitment, body, baseline });
    }
    return {
      requestId, req, body, opened, baseline, slot, commitment,
      journalUpdatedAt: data.updated_at, lease, phase, currentStage, version,
      executionPlanCommitment: body.execution_plan_commitment,
      authority: authorityFromBody(body),
    };
  }

  function issueStageToken(ctx, port) {
    const { requestId, body, slot, commitment, phase, version } = ctx;
    // convergenceOnly 现场没有 PlanBody（已被吊销），执行承诺取 ctx 上的背书值
    const executionCommitment = (body && body.execution_plan_commitment)
      || ctx.executionPlanCommitment
      || commitment;
    return registry.issue({
      requestId, phase, ports: [port], now,
      planBodyCommitment: commitment, activeSlot: slot,
      executionPlanCommitment: executionCommitment,
      executionVersion: version,
    });
  }

  /**
   * 阶段封位重密封：新位图/结果 → kernel 校验 → 写另一槽 → CAS journal 切槽 → 尽力删旧槽。
   */
  function resealStage(ctx, completedStage, result) {
    const { requestId, body, baseline, slot, commitment, journalUpdatedAt } = ctx;
    const stamp = now();
    const newBody = Object.assign({}, body, {
      stage_bitmap: Object.assign({}, body.stage_bitmap, { [completedStage]: true }),
      stage_results: Object.assign({}, body.stage_results, { [completedStage]: result }),
      updated_at: stamp,
    });
    B.ErasurePlanBodySchema.parse(newBody);
    const toSlot = otherSlotName(slot);
    const sealed = planBodyStore.reseal({
      fromSlot: slot, toSlot, body: newBody,
      dek: ctx.opened.dek, keyId: ctx.opened.keyId,
      requestId, executionVersion: baseline,
    });
    Journal.rewriteJournalCAS(dataDir, {
      expected: { phase: ctx.phase, plan_body_commitment: commitment, updated_at: journalUpdatedAt },
      patch: {
        plan_body_ref: slotFileName(toSlot),
        plan_body_commitment: sealed.commitment,
        updated_at: stamp,
      },
    });
    try { planBodyStore.deleteSlot(slot); } catch { /* bootstrap 幂等清理 */ }
    return { slot: toSlot, commitment: sealed.commitment, body: newBody };
  }

  function refreshLive(requestId, fields) {
    const prev = live.get(requestId) || {};
    live.set(requestId, Object.assign({ lease: prev.lease, gateHandle: prev.gateHandle }, fields));
  }

  /** 正常 committing 阶段 +1（伴随重密封切槽） */
  function advanceBindingStage(ctx, fromStage, toStage, resealed) {
    const { requestId, body, slot, commitment, version, lease } = ctx;
    const authority = authorityFromBody(body);
    storage.advanceErasureMaintenance(lease, {
      requestId, phase: 'committing', currentStage: fromStage,
      planBodyCommitment: commitment, activeSlot: slot,
      executionPlanCommitment: body.execution_plan_commitment,
      executionVersion: version, authority,
    }, {
      currentStage: toStage,
      activeSlot: resealed.slot,
      planBodyCommitment: resealed.commitment,
    });
    refreshLive(requestId, {
      slot: resealed.slot, commitment: resealed.commitment,
      body: resealed.body, baseline: ctx.baseline,
    });
  }

  /** 终点：最后一个 committing 阶段（caches）封位，同 stage 切槽、phase 仍 committing */
  function sealFinalCommittingStage(ctx, resealed) {
    const { requestId, body, slot, commitment, version, lease } = ctx;
    const authority = authorityFromBody(body);
    storage.advanceErasureMaintenance(lease, {
      requestId, phase: 'committing', currentStage: 'caches_and_derivatives_cleared',
      planBodyCommitment: commitment, activeSlot: slot,
      executionPlanCommitment: body.execution_plan_commitment,
      executionVersion: version, authority,
    }, {
      activeSlot: resealed.slot,
      planBodyCommitment: resealed.commitment,
    });
    refreshLive(requestId, {
      slot: resealed.slot, commitment: resealed.commitment,
      body: resealed.body, baseline: ctx.baseline,
    });
  }

  /** 已完成批次识别：目标全部已 redacted 且审计信封在场 → 零写入跳过，重建批次结果 */
  function recognizeCompletedBatch(ctx, batchTargetIds, auditSlice, i, batchId, batchChangedIds, batchDispositions) {
    const triples = storage.getEventTriples();
    const byId = new Map(triples.map((t) => [t.envelope.event_id, t]));
    const presentIds = new Set(triples.map((t) => t.envelope.event_id));
    const omittedIds = new Set();
    const nothingIds = new Set();
    const redactedIds = new Set();
    const liveCategory = new Map();
    for (const eid of batchTargetIds) {
      const t = byId.get(eid);
      const bs = t && t.body ? t.body.body_status : null;
      const ls = t && t.link ? t.link.link_status : null;
      let cat;
      if (bs === 'omitted_by_export') { cat = 'omitted'; omittedIds.add(eid); }
      else if (bs === 'redacted' || ls === 'redacted') { cat = 'redacted'; redactedIds.add(eid); }
      else if (t && !t.envelope.has_content_body && !t.envelope.has_link_body) { cat = 'nothing'; nothingIds.add(eid); }
      else if (!t) { cat = 'missing'; }
      else { cat = 'present'; }
      liveCategory.set(eid, cat);
    }
    // hardening-7 P0-B：冻结 changed 目标（本批 redaction_changed_event_ids 切片）必须全部已 redacted；
    // 任一仍是 present/omitted/nothing → 批次未完成（返回 null 走执行）。
    const changedSet = new Set(batchChangedIds);
    for (const cid of batchChangedIds) {
      if (!redactedIds.has(cid)) return null;
    }
    // hardening-8 P0：no-op 目标身份逐一对冻结 disposition 核对（omitted 被篡改成 redacted
    // 墓碑即 ERR_EVENT_CORRUPT），不得靠数量减法归入 already。
    const dispByIdx = new Map();
    batchTargetIds.forEach((eid, k) => dispByIdx.set(eid, batchDispositions[k]));
    for (const eid of batchTargetIds) {
      if (changedSet.has(eid)) continue;
      const fd = dispByIdx.get(eid);
      const live = liveCategory.get(eid);
      if (fd === 'target_omitted') {
        if (live !== 'omitted') {
          throw coordinatorError('ERR_EVENT_CORRUPT', '冻结 omitted no-op 被篡改（须仍为 omitted_by_export），拒绝封位');
        }
      } else if (fd === 'already_redacted') {
        if (live !== 'redacted') {
          throw coordinatorError('ERR_EVENT_CORRUPT', '冻结 already_redacted 目标态异常，拒绝封位');
        }
      } else if (fd === 'nothing_to_redact') {
        if (live !== 'nothing') {
          throw coordinatorError('ERR_EVENT_CORRUPT', '冻结 nothing_to_redact 目标态异常，拒绝封位');
        }
      } else {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'no-op 目标存在非法冻结 disposition，拒绝封位');
      }
    }
    if (auditSlice.length > 0 && !auditSlice.every((a) => presentIds.has(a))) return null;
    // hardening-5 P0-3：审计全集核对——实际存在的本批审计（同 request + 同 redaction_id）
    // 必须与冻结 auditSlice 集合精确相等；出现不在切片的额外审计（或缺失）即 fail-closed。
    const actualAuditIds = [];
    for (const t of triples) {
      const l = t.link;
      if (l && l.link_status === 'present' && l.link_kind === 'redaction'
        && l.erasure_request_ref === ctx.requestId && l.redaction_id === batchId) {
        actualAuditIds.push(t.envelope.event_id);
      }
    }
    const expectedAuditSet = new Set(auditSlice);
    if (actualAuditIds.length !== auditSlice.length
      || actualAuditIds.some((a) => !expectedAuditSet.has(a))) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计全集与冻结切片不一致（额外/缺失审计），拒绝封位');
    }
    if (auditSlice.length !== batchChangedIds.length) {
      throw coordinatorError('ERR_EVENT_CORRUPT', '审计切片长度与冻结 changed 目标数不符，拒绝封位');
    }
    // 账实核对：审计关联体绑定的 request / redaction_id / target 必须与冻结批次一致；
    // 任一被替换即损坏，抛错拒绝封位（零写入），不得回落到重新 redact。
    const batchSet = new Set(batchTargetIds);
    for (const aid of auditSlice) {
      const at = byId.get(aid);
      const lnk = at && at.link;
      if (!lnk || lnk.link_kind !== 'redaction') {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计关联体缺失或类型错误，拒绝封位');
      }
      if (lnk.erasure_request_ref !== ctx.requestId) {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计关联体 request 被替换，拒绝封位');
      }
      if (lnk.redaction_id !== batchId) {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计关联体批次 ID 被替换，拒绝封位');
      }
      if (lnk.target_link_id !== null && lnk.target_link_id !== undefined) {
        if (!batchSet.has(lnk.target_link_id)) {
          throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计 target 越出本批，拒绝封位');
        }
        const tt = byId.get(lnk.target_link_id);
        const linkRedacted = tt && (!tt.envelope.has_link_body || (tt.link && tt.link.link_status === 'redacted'));
        if (!linkRedacted) {
          throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计 target 关联体现未 redacted，拒绝封位');
        }
      }
      if (lnk.target_body_id !== null && lnk.target_body_id !== undefined) {
        let owner = null;
        for (const bid of batchTargetIds) {
          const bt = byId.get(bid);
          if (bt && bt.body && bt.body.body_id === lnk.target_body_id) { owner = bt; break; }
        }
        if (!owner) {
          throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计 target 内容体不属本批，拒绝封位');
        }
        if (owner.body.body_status !== 'redacted') {
          throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计 target 内容体未 redacted，拒绝封位');
        }
      }
    }
    // 双射核对：每条审计唯一指向本批一个已 redacted 的 changed 目标（不重复、不越批、
    // 不跨目标拼接内容体）；omitted/nothing/already_redacted 等 no-op 目标合法地不被审计覆盖。
    const linkToAudit = new Map();
    for (const aid of auditSlice) {
      const at2 = byId.get(aid);
      const l2 = at2 && at2.link;
      const tl = l2 && l2.target_link_id;
      if (tl === null || tl === undefined) {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计缺少 target_link，拒绝封位');
      }
      if (!changedSet.has(tl)) {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计指向非冻结 changed 目标（no-op/越批），拒绝封位');
      }
      if (linkToAudit.has(tl)) {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计重复指向同一目标，拒绝封位');
      }
      linkToAudit.set(tl, aid);
      const sameTarget = byId.get(tl);
      const tb = l2.target_body_id;
      const expectedBodyId = sameTarget.body ? sameTarget.body.body_id : null;
      if (tb === null || tb === undefined) {
        if (expectedBodyId !== null) {
          throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计遗漏目标内容体，拒绝封位');
        }
      } else if (tb !== expectedBodyId) {
        throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 审计跨目标拼接内容体，拒绝封位');
      }
    }
    // hardening-7：审计覆盖目标集合必须与冻结 changed 集合精确相等（双射，无遗漏/多余）。
    const changedCount = batchChangedIds.length;
    if (linkToAudit.size !== changedCount
      || batchChangedIds.some((c) => !linkToAudit.has(c))) {
      throw coordinatorError('ERR_EVENT_CORRUPT', '审计未对冻结 changed 目标集合精确双射（遗漏/多余），拒绝封位');
    }
    // hardening-8：四类计数以冻结 disposition 为权威派生，并与活体分类核对一致。
    const alreadyCount = batchTargetIds.filter((eid) => dispByIdx.get(eid) === 'already_redacted').length;
    const omittedCount = batchTargetIds.filter((eid) => dispByIdx.get(eid) === 'target_omitted').length;
    const nothingCount = batchTargetIds.filter((eid) => dispByIdx.get(eid) === 'nothing_to_redact').length;
    if (omittedIds.size !== omittedCount || nothingIds.size !== nothingCount
      || redactedIds.size !== changedCount + alreadyCount) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 批次账实分类与冻结 disposition 不符，拒绝封位');
    }
    if (changedCount + alreadyCount + omittedCount + nothingCount !== batchTargetIds.length) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'redaction 批次 disposition 分类不闭合，拒绝封位');
    }
    return {
      batch_index: i,
      redaction_id: batchId,
      audit_event_ids: auditSlice.filter((a) => presentIds.has(a)),
      changed: changedCount,
      already_redacted: alreadyCount,
      target_omitted: omittedCount,
      nothing: nothingCount,
      head_after: {
        generation: storage.getGeneration(),
        next_event_seq: storage.getLedgerHead().next_event_seq,
      },
    };
  }

  /**
   * business 账实核对：审计在场时，候选记录 / reminder / 入向引用必须确已清空。
   * 任一残留即损坏（不能只凭审计信封与对象消失判完成），抛错拒绝封位。
   * 必须在草稿文件处理之前调用（保证损坏时草稿零变化）。
   */
  function assertBusinessResidueAbsent(objectIds, frozenProposalIds, frozenReminderKeys) {
    const memberSet = new Set(objectIds);
    // 冻结清单要求删除的 proposal/reminder 必须整体消失：记录/键仍在即账实不符，
    // 即便内容已被改得不再引用目标（“假残留”）。
    const recordsFrozen = storage.getProposalRecords();
    if ((frozenProposalIds || []).some((pid) => recordsFrozen.some((r) => r.id === pid))) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'business 冻结候选记录应删未删（内容已脱离目标），拒绝封位');
    }
    const rstateFrozen = storage.getReminderState();
    if ((frozenReminderKeys || []).some((rk) => Object.prototype.hasOwnProperty.call(rstateFrozen, rk))) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'business 冻结 reminder 应删未删（内容已脱离目标），拒绝封位');
    }
    const proposalResidue = storage.getProposalRecords()
      .some((r) => r.proposed_object && memberSet.has(r.proposed_object.id));
    if (proposalResidue) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'business 审计在场但候选记录残留，拒绝封位');
    }
    const reminderState = storage.getReminderState();
    const reminderResidue = Object.keys(reminderState)
      .some((rk) => objectIds.some((id) => JSON.stringify(reminderState[rk]).indexOf(id) >= 0));
    if (reminderResidue) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'business 审计在场但 reminder 残留，拒绝封位');
    }
    const objectsNow = storage.getAllObjects();
    const reClosure = B.computeInboundReferenceClosure({ objects: objectsNow, deletedIds: memberSet });
    if ((reClosure.unlink && reClosure.unlink.length > 0)
      || (reClosure.blocking && reClosure.blocking.length > 0)) {
      throw coordinatorError('ERR_EVENT_CORRUPT', 'business 审计在场但入向引用残留，拒绝封位');
    }
  }

  /** 阶段 2：business_erased（对象/候选/提醒 + 入向引用 + 草稿闭包） */
  function executeBusiness(ctx) {
    const { requestId, body } = ctx;
    if (ctx.phase === 'prepared') {
      const stamp = now();
      Journal.rewriteJournalCAS(dataDir, {
        expected: { phase: 'prepared', plan_body_commitment: ctx.commitment, updated_at: ctx.journalUpdatedAt },
        patch: { phase: 'committing', updated_at: stamp },
      });
      const authority = authorityFromBody(body);
      storage.advanceErasureMaintenance(ctx.lease, {
        requestId, phase: 'prepared', currentStage: 'plan_committed',
        planBodyCommitment: ctx.commitment, activeSlot: ctx.slot,
        executionPlanCommitment: body.execution_plan_commitment,
        executionVersion: ctx.version, authority,
      }, { phase: 'committing', currentStage: 'business_erased' });
      ctx.phase = 'committing';
      ctx.currentStage = 'business_erased';
      ctx.journalUpdatedAt = stamp;
    }

    const g0 = findTargetGroup(body.target_groups, 'authoritative_business_content');
    const objectIds = g0.object_ids;
    const memberSet = new Set(objectIds);
    const objects = storage.getAllObjects();

    // ── 重放识别（动作已提交、重密封未完成）：business 审计信封在场且目标对象全部消失。
    // 命中即零写入（不再重算闭包/不调 eraseDomainObjects，避免对已空现场重算出不同承诺），
    // 用冻结 target group 重建结果后补密封。
    const businessAuditIdEarly = body.preallocated_events.business_audit_event_id;
    const triplesEarly = storage.getEventTriples();
    const businessAuditEnv = triplesEarly.find(
      (t) => t.envelope.event_id === businessAuditIdEarly,
    );
    const allObjectsGone = !objects.some((o) => memberSet.has(o.id));
    if (businessAuditEnv && allObjectsGone) {
      // 完成凭证核对：同 ID 下事件类型/request/承诺/计数任一错误即拒绝（先于一切处理）
      B.verifyErasureBusinessCredential({
        triple: businessAuditEnv,
        erasure_request_id: requestId,
        plan_commitment: body.business_plan_commitment,
        unlinked_reference_count: B.countUnlinked(g0.unlink_instructions),
      });
      // 账实核对先于草稿处理：残留即拒绝，草稿文件零变化
      assertBusinessResidueAbsent(objectIds, g0.proposal_ids, g0.reminder_keys);
      const auditSeq = businessAuditEnv.envelope.ledger_seq;
      const curHead = {
        generation: storage.getGeneration(),
        next_event_seq: storage.getLedgerHead().next_event_seq,
      };
      const draftsPlanR = body.drafts_plan;
      let dDel = [];
      let dAbsent = [];
      if (draftsPlanR.mode === 'subset_filter') {
        const dr = Drafts.applySubsetFilter(dataDir, draftsPlanR.planned_ids);
        dDel = dr.deleted_ids;
        dAbsent = dr.already_absent_ids;
        const accounted = new Set([...dDel, ...dAbsent]);
        if (draftsPlanR.planned_ids.some((id) => !accounted.has(id))) {
          throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT', '重放草稿闭包未收敛，进入 recovery');
        }
      } else {
        Drafts.applyGlobalFileDelete(dataDir);
        dDel = draftsPlanR.planned_ids;
      }
      // W4：临时工作台会话闭包（计划内嵌于 drafts_plan.workbench_plan；
      // 缺席/null = 不在范围，零动作）。同 drafts 口径对账，未收敛进 recovery。
      const workbenchPlanR = draftsPlanR && draftsPlanR.workbench_plan ? draftsPlanR.workbench_plan : null;
      let wDel = [];
      let wAbsent = [];
      if (workbenchPlanR) {
        if (workbenchPlanR.mode === 'subset_filter') {
          const wr = WorkbenchSessions.applySubsetFilter(dataDir, workbenchPlanR.planned_ids);
          wDel = wr.deleted_ids;
          wAbsent = wr.already_absent_ids;
          const wAccounted = new Set([...wDel, ...wAbsent]);
          if (workbenchPlanR.planned_ids.some((id) => !wAccounted.has(id))) {
            throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT', '重放工作台会话闭包未收敛，进入 recovery');
          }
        } else {
          WorkbenchSessions.applyGlobalFileDelete(dataDir);
          wDel = workbenchPlanR.planned_ids;
        }
      }
      // P2-2：长期场景实例闭包（计划内嵌于 drafts_plan.scene_instance_plan；
      // 缺席/null = 不在范围，零动作）。删实例连带删其运行摘要。
      const scenePlanR = draftsPlanR && draftsPlanR.scene_instance_plan
        ? draftsPlanR.scene_instance_plan
        : null;
      let sDel = [];
      let sAbsent = [];
      let sSummaryDel = [];
      if (scenePlanR) {
        if (scenePlanR.mode === 'subset_filter') {
          const sr = SceneInstances.applySubsetFilter(dataDir, scenePlanR.planned_ids);
          sDel = sr.deleted_ids;
          sAbsent = sr.already_absent_ids;
          sSummaryDel = sr.deleted_summary_ids;
          const sAccounted = new Set([...sDel, ...sAbsent]);
          if (scenePlanR.planned_ids.some((id) => !sAccounted.has(id))) {
            throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT', '重放场景实例闭包未收敛，进入 recovery');
          }
        } else {
          // global：删除前先取摘要快照，回执如实记下连带删除的运行历史条数。
          const before = SceneInstances.readStoreStrict(dataDir);
          sSummaryDel = before.run_summaries.map((item) => item.summary_id);
          SceneInstances.applyGlobalFileDelete(dataDir);
          sDel = scenePlanR.planned_ids;
        }
      }
      // P5：能力证据集闭包（计划内嵌于 drafts_plan.capability_evidence_plan；
      // 缺席/null = 不在范围，零动作）。同 drafts 口径对账，未收敛进 recovery。
      const evidencePlanR = draftsPlanR && draftsPlanR.capability_evidence_plan
        ? draftsPlanR.capability_evidence_plan
        : null;
      let eDel = [];
      let eAbsent = [];
      let eDetached = { changed_sets: 0, detached_items: 0 };
      if (evidencePlanR) {
        if (evidencePlanR.mode === 'subset_filter') {
          const er = CapabilityEvidence.applySubsetFilter(dataDir, evidencePlanR.planned_ids);
          eDel = er.deleted_ids;
          eAbsent = er.already_absent_ids;
          const eAccounted = new Set([...eDel, ...eAbsent]);
          if (evidencePlanR.planned_ids.some((id) => !eAccounted.has(id))) {
            throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT', '重放证据集闭包未收敛，进入 recovery');
          }
          eDetached = CapabilityEvidence.detachRemovedPractices(
            dataDir,
            evidencePlanR.detach_practice_ids || [],
          );
        } else {
          CapabilityEvidence.applyGlobalFileDelete(dataDir);
          eDel = evidencePlanR.planned_ids;
        }
      }
      // P8：跨场景多视角汇总闭包（同 drafts 口径对账，未收敛进 recovery）。
      // 顺序要紧：先清文本（scrub）再删整份/摘视角——反过来会让「已删汇总里的文本」
      // 少一条清除记录，虽然文件已经没了，但回执要如实反映做过什么。
      const synthesisPlanR = draftsPlanR && draftsPlanR.scene_synthesis_plan
        ? draftsPlanR.scene_synthesis_plan
        : null;
      let yDel = [];
      let yAbsent = [];
      let yScrubbed = { changed_syntheses: 0, scrubbed_refs: 0 };
      let yDropped = { dropped_syntheses: 0, dropped_views: 0 };
      if (synthesisPlanR) {
        if (synthesisPlanR.mode === 'subset_filter') {
          yScrubbed = SceneSynthesis.scrubErasedObjects(
            dataDir,
            synthesisPlanR.scrub_object_ids || [],
          );
          const yr = SceneSynthesis.applySubsetFilter(dataDir, synthesisPlanR.planned_ids);
          yDel = yr.deleted_ids;
          yAbsent = yr.already_absent_ids;
          const yAccounted = new Set([...yDel, ...yAbsent]);
          if (synthesisPlanR.planned_ids.some((id) => !yAccounted.has(id))) {
            throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT', '重放汇总闭包未收敛，进入 recovery');
          }
          yDropped = SceneSynthesis.dropErasedInstances(
            dataDir,
            synthesisPlanR.dropped_instance_ids || [],
          );
        } else {
          SceneSynthesis.applyGlobalFileDelete(dataDir);
          yDel = synthesisPlanR.planned_ids;
        }
      }
      const replayResult = {
        completed_at: now(),
        audit_event_id: businessAuditIdEarly,
        audit_event_seq: auditSeq,
        objects_removed: objectIds.length,
        proposals_removed: g0.proposal_ids.length,
        reminders_removed: g0.reminder_keys.length,
        unlinked_reference_count: B.countUnlinked(g0.unlink_instructions),
        replayed: true,
        drafts: {
          mode: draftsPlanR.mode,
          file_present_at_plan: !!draftsPlanR.file_present_at_plan,
          planned_ids: draftsPlanR.planned_ids,
          deleted_ids: dDel,
          already_absent_ids: dAbsent,
          unattributed_left: draftsPlanR.unattributed_count,
        },
        workbench_sessions: workbenchPlanR ? {
          mode: workbenchPlanR.mode,
          file_present_at_plan: !!workbenchPlanR.file_present_at_plan,
          planned_ids: workbenchPlanR.planned_ids,
          deleted_ids: wDel,
          already_absent_ids: wAbsent,
          unattributed_left: workbenchPlanR.unattributed_count,
        } : null,
        scene_instances: scenePlanR ? {
          mode: scenePlanR.mode,
          file_present_at_plan: !!scenePlanR.file_present_at_plan,
          planned_ids: scenePlanR.planned_ids,
          deleted_ids: sDel,
          already_absent_ids: sAbsent,
          unattributed_left: scenePlanR.unattributed_count,
          deleted_summary_ids: sSummaryDel,
        } : null,
        capability_evidence: evidencePlanR ? {
          mode: evidencePlanR.mode,
          file_present_at_plan: !!evidencePlanR.file_present_at_plan,
          planned_ids: evidencePlanR.planned_ids,
          deleted_ids: eDel,
          already_absent_ids: eAbsent,
          unattributed_left: evidencePlanR.unattributed_count,
          detached_item_count: eDetached.detached_items,
        } : null,
        scene_synthesis: synthesisPlanR ? {
          mode: synthesisPlanR.mode,
          file_present_at_plan: !!synthesisPlanR.file_present_at_plan,
          planned_ids: synthesisPlanR.planned_ids,
          deleted_ids: yDel,
          already_absent_ids: yAbsent,
          unattributed_left: synthesisPlanR.unattributed_count,
          dropped_view_count: yDropped.dropped_views,
          scrubbed_ref_count: yScrubbed.scrubbed_refs,
        } : null,
        head_before: { generation: curHead.generation - 1, next_event_seq: auditSeq },
        head_after: curHead,
      };
      const resealedR = resealStage(ctx, 'business_erased', replayResult);
      advanceBindingStage(ctx, 'business_erased', 'events_redacted', resealedR);
      return { stage: 'business_erased', result: replayResult };
    }

    const closure = B.computeInboundReferenceClosure({ objects, deletedIds: memberSet });
    if (closure.blocking && closure.blocking.length > 0) {
      throw coordinatorError('ERR_ERASURE_BLOCKING',
        '存在 ' + closure.blocking.length + ' 项无法安全解除的入向引用，阶段阻断');
    }
    const unlink = closure.unlink || [];
    const unlinkedCount = B.countUnlinked(unlink);

    // 候选删除集合**必须用冻结计划里的 g0.proposal_ids**，不得在此重算：
    // prepare 侧（见本文件 proposalIds 的 knowledge 候选来源归属）会把未晋升的
    // knowledge_unit 候选一并冻结进计划；这里若按 memberSet 重算，pending/rejected
    // 候选会被漏掉，导致 plan_commitment 与重算结果不一致（ERR_ERASURE_PLAN_CONFLICT）。
    const proposalIds = g0.proposal_ids;
    // 提醒键同理：用冻结计划里的 g0.reminder_keys，不在执行期重算（避免同源漂移）。
    const reminderKeys = g0.reminder_keys;

    const businessAuditId = body.preallocated_events.business_audit_event_id;
    // 批次时间冻结：审计草稿 occurred_at 与 eraseDomainObjects 的 req.now 必须严格恒等
    //（storage 逐字比较，两次 now() 跨毫秒即 ERR_EVENT_CORRUPT，与 redaction 批次同一纪律）。
    const businessBatchNow = now();
    const auditTriple = B.buildErasureReferencesAuditDraft({
      erasure_request_id: requestId,
      unlinked_reference_count: unlinkedCount,
      plan_commitment: body.business_plan_commitment,
      now: businessBatchNow, randomUuid, credential_alg_version: 'none',
      event_id: businessAuditId,
    });

    const eraseReq = {
      erasure_request_id: requestId,
      object_ids: objectIds,
      proposal_ids: proposalIds,
      unlink,
      reminder_keys: reminderKeys,
      audit_triple: auditTriple,
      plan_commitment: body.business_plan_commitment,
      expected: {
        generation: storage.getGeneration(),
        next_event_seq: storage.getLedgerHead().next_event_seq,
      },
      now: businessBatchNow,
      frozen_audit_event_id: businessAuditId,
    };
    const token = issueStageToken(ctx, 'eraseDomainObjects');
    const receipt = storage.eraseDomainObjects(eraseReq, token);
    // 账实核对先于草稿处理：存储虽原子删除，仍显式核对业务桶确已清空（含冻结 proposal/reminder）
    assertBusinessResidueAbsent(objectIds, g0.proposal_ids, g0.reminder_keys);

    // ── D3b-6-5 P0-1（复判修正）：workspace_content 核验型 executor 必须在**真实执行链**
    //    被调用，而不是只在能力门做 typeof 检查。此前该组端口从未被消费——
    //    报告把 executor/verifier 标真，协调器却一次都没调用，正是声明式自证。
    //    物理擦除已由上方的 eraseDomainObjects 完成（按对象 ID、不区分 type）；
    //    本端口核 frozen 集合确实被同一次擦除覆盖，并回报 verified_empty。
    const wsLocatorArr = Array.isArray(body.workspace_locator) ? body.workspace_locator : null;
    let wsEvidence = null;
    if (wsLocatorArr && wsLocatorArr.length === 1) {
      const wsToken = issueStageToken(ctx, 'eraseDomainObjects');
      const wsReceipt = deps.clearWorkspaceContentKind(
        Object.assign({}, wsLocatorArr[0], { authoritative_object_ids: objectIds }),
        { requestId, executionVersion: ctx.version, token: wsToken, now: businessBatchNow },
      );
      if (!wsReceipt || wsReceipt.verified_empty !== true) {
        throw coordinatorError('ERR_ERASURE_BLOCKING',
          'workspace_content 组核验未通过（' + (wsReceipt && wsReceipt.reason ? wsReceipt.reason : 'unknown') + '），拒绝封位');
      }
      wsEvidence = {
        thread_count: wsLocatorArr[0].thread_ids.length,
        object_count: wsLocatorArr[0].object_ids.length,
        verified_empty: true,
      };
    }

    const draftsPlan = body.drafts_plan;
    let draftDeleted = [];
    let draftAbsent = [];
    if (draftsPlan.mode === 'subset_filter') {
      const r = Drafts.applySubsetFilter(dataDir, draftsPlan.planned_ids);
      draftDeleted = r.deleted_ids;
      draftAbsent = r.already_absent_ids;
      const accounted = new Set([...draftDeleted, ...draftAbsent]);
      const missing = draftsPlan.planned_ids.filter((id) => !accounted.has(id));
      if (missing.length > 0) {
        throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT',
          '草稿闭包存在 ' + missing.length + ' 项未收敛，进入 recovery');
      }
    } else {
      Drafts.applyGlobalFileDelete(dataDir);
      draftDeleted = draftsPlan.planned_ids;
    }

    // W4：临时工作台会话闭包（计划内嵌于 drafts_plan.workbench_plan；
    // 缺席/null = 不在范围，零动作）。同 drafts 口径对账，未收敛进 recovery。
    const workbenchPlan = draftsPlan && draftsPlan.workbench_plan ? draftsPlan.workbench_plan : null;
    let wbDeleted = [];
    let wbAbsent = [];
    if (workbenchPlan) {
      if (workbenchPlan.mode === 'subset_filter') {
        const wr = WorkbenchSessions.applySubsetFilter(dataDir, workbenchPlan.planned_ids);
        wbDeleted = wr.deleted_ids;
        wbAbsent = wr.already_absent_ids;
        const wbAccounted = new Set([...wbDeleted, ...wbAbsent]);
        const wbMissing = workbenchPlan.planned_ids.filter((id) => !wbAccounted.has(id));
        if (wbMissing.length > 0) {
          throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT',
            '工作台会话闭包存在 ' + wbMissing.length + ' 项未收敛，进入 recovery');
        }
      } else {
        WorkbenchSessions.applyGlobalFileDelete(dataDir);
        wbDeleted = workbenchPlan.planned_ids;
      }
    }

    // P2-2：长期场景实例闭包（计划内嵌于 drafts_plan.scene_instance_plan；
    // 缺席/null = 不在范围，零动作）。同 drafts 口径对账，未收敛进 recovery。
    const scenePlan = draftsPlan && draftsPlan.scene_instance_plan ? draftsPlan.scene_instance_plan : null;
    let scDeleted = [];
    let scAbsent = [];
    let scSummaryDeleted = [];
    if (scenePlan) {
      if (scenePlan.mode === 'subset_filter') {
        const sr = SceneInstances.applySubsetFilter(dataDir, scenePlan.planned_ids);
        scDeleted = sr.deleted_ids;
        scAbsent = sr.already_absent_ids;
        scSummaryDeleted = sr.deleted_summary_ids;
        const scAccounted = new Set([...scDeleted, ...scAbsent]);
        const scMissing = scenePlan.planned_ids.filter((id) => !scAccounted.has(id));
        if (scMissing.length > 0) {
          throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT',
            '场景实例闭包存在 ' + scMissing.length + ' 项未收敛，进入 recovery');
        }
      } else {
        // global：删除前先取摘要快照，回执如实记下连带删除的运行历史条数。
        const before = SceneInstances.readStoreStrict(dataDir);
        scSummaryDeleted = before.run_summaries.map((item) => item.summary_id);
        SceneInstances.applyGlobalFileDelete(dataDir);
        scDeleted = scenePlan.planned_ids;
      }
    }

    // P5：能力证据集闭包（计划内嵌于 drafts_plan.capability_evidence_plan；
    // 缺席/null = 不在范围，零动作）。同 drafts 口径对账，未收敛进 recovery。
    // 注意 subset 的两件事是分开的：
    //  - 删集合：只当目标（goal）本身被擦（planned_ids 只由 goal_id 归属推出）；
    //  - 摘引用：被擦的实践记录 → 对应条目 practice_id 置空，集合与其它条目留着。
    const evidencePlan = draftsPlan && draftsPlan.capability_evidence_plan
      ? draftsPlan.capability_evidence_plan
      : null;
    let evDeleted = [];
    let evAbsent = [];
    let evDetached = { changed_sets: 0, detached_items: 0 };
    if (evidencePlan) {
      if (evidencePlan.mode === 'subset_filter') {
        const er = CapabilityEvidence.applySubsetFilter(dataDir, evidencePlan.planned_ids);
        evDeleted = er.deleted_ids;
        evAbsent = er.already_absent_ids;
        const evAccounted = new Set([...evDeleted, ...evAbsent]);
        const evMissing = evidencePlan.planned_ids.filter((id) => !evAccounted.has(id));
        if (evMissing.length > 0) {
          throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT',
            '证据集闭包存在 ' + evMissing.length + ' 项未收敛，进入 recovery');
        }
        evDetached = CapabilityEvidence.detachRemovedPractices(
          dataDir,
          evidencePlan.detach_practice_ids || [],
        );
      } else {
        CapabilityEvidence.applyGlobalFileDelete(dataDir);
        evDeleted = evidencePlan.planned_ids;
      }
    }

    // P8：跨场景多视角汇总闭包（同 drafts 口径对账，未收敛进 recovery）。
    const synthesisPlan = draftsPlan && draftsPlan.scene_synthesis_plan
      ? draftsPlan.scene_synthesis_plan
      : null;
    let synDeleted = [];
    let synAbsent = [];
    let synScrubbed = { changed_syntheses: 0, scrubbed_refs: 0 };
    let synDropped = { dropped_syntheses: 0, dropped_views: 0 };
    if (synthesisPlan) {
      if (synthesisPlan.mode === 'subset_filter') {
        synScrubbed = SceneSynthesis.scrubErasedObjects(
          dataDir,
          synthesisPlan.scrub_object_ids || [],
        );
        const sr = SceneSynthesis.applySubsetFilter(dataDir, synthesisPlan.planned_ids);
        synDeleted = sr.deleted_ids;
        synAbsent = sr.already_absent_ids;
        const synAccounted = new Set([...synDeleted, ...synAbsent]);
        const synMissing = synthesisPlan.planned_ids.filter((id) => !synAccounted.has(id));
        if (synMissing.length > 0) {
          throw coordinatorError('ERR_ERASURE_DRAFTS_DRIFT',
            '汇总闭包存在 ' + synMissing.length + ' 项未收敛，进入 recovery');
        }
        synDropped = SceneSynthesis.dropErasedInstances(
          dataDir,
          synthesisPlan.dropped_instance_ids || [],
        );
      } else {
        SceneSynthesis.applyGlobalFileDelete(dataDir);
        synDeleted = synthesisPlan.planned_ids;
      }
    }

    const result = {
      completed_at: now(),
      audit_event_id: receipt.audit_event_id,
      audit_event_seq: receipt.audit_event_seq,
      objects_removed: receipt.deleted_object_ids.length,
      proposals_removed: receipt.deleted_proposal_ids.length,
      reminders_removed: receipt.removed_reminder_keys.length,
      unlinked_reference_count: receipt.unlinked_reference_count,
      replayed: !!receipt.replayed,
      drafts: {
        mode: draftsPlan.mode,
        file_present_at_plan: !!draftsPlan.file_present_at_plan,
        planned_ids: draftsPlan.planned_ids,
        deleted_ids: draftDeleted,
        already_absent_ids: draftAbsent,
        unattributed_left: draftsPlan.unattributed_count,
      },
      workbench_sessions: workbenchPlan ? {
        mode: workbenchPlan.mode,
        file_present_at_plan: !!workbenchPlan.file_present_at_plan,
        planned_ids: workbenchPlan.planned_ids,
        deleted_ids: wbDeleted,
        already_absent_ids: wbAbsent,
        unattributed_left: workbenchPlan.unattributed_count,
      } : null,
      scene_instances: scenePlan ? {
        mode: scenePlan.mode,
        file_present_at_plan: !!scenePlan.file_present_at_plan,
        planned_ids: scenePlan.planned_ids,
        deleted_ids: scDeleted,
        already_absent_ids: scAbsent,
        unattributed_left: scenePlan.unattributed_count,
        deleted_summary_ids: scSummaryDeleted,
      } : null,
      capability_evidence: evidencePlan ? {
        mode: evidencePlan.mode,
        file_present_at_plan: !!evidencePlan.file_present_at_plan,
        planned_ids: evidencePlan.planned_ids,
        deleted_ids: evDeleted,
        already_absent_ids: evAbsent,
        unattributed_left: evidencePlan.unattributed_count,
        detached_item_count: evDetached.detached_items,
      } : null,
      scene_synthesis: synthesisPlan ? {
        mode: synthesisPlan.mode,
        file_present_at_plan: !!synthesisPlan.file_present_at_plan,
        planned_ids: synthesisPlan.planned_ids,
        deleted_ids: synDeleted,
        already_absent_ids: synAbsent,
        unattributed_left: synthesisPlan.unattributed_count,
        dropped_view_count: synDropped.dropped_views,
        scrubbed_ref_count: synScrubbed.scrubbed_refs,
      } : null,
      head_before: receipt.head_before,
      head_after: receipt.head_after,
      // D3b-6-5：workspace_content 组独立核验证据（不替代 authoritative 结果，
      // 是本组自己的封位凭证）
      workspace_content: wsEvidence,
    };
    const resealed = resealStage(ctx, 'business_erased', result);
    advanceBindingStage(ctx, 'business_erased', 'events_redacted', resealed);
    return { stage: 'business_erased', result };
  }

  /** 阶段 3：events_redacted（按 200/批，冻结 redaction_id/审计切片） */
  function executeEvents(ctx) {
    const { requestId, body } = ctx;
    const g1 = findTargetGroup(body.target_groups, 'event_content');
    const redactEventIds = g1.event_ids;
    const authority = authorityFromBody(body);

    let head = {
      generation: storage.getGeneration(),
      next_event_seq: storage.getLedgerHead().next_event_seq,
    };
    const batchResults = [];
    const batchCount = body.redaction_batch_ids.length;
    for (let i = 0; i < batchCount; i += 1) {
      const batchId = body.redaction_batch_ids[i];
      const start = i * B.ERASURE_REDACTION_BATCH_SIZE;
      const batchTargetIds = redactEventIds.slice(start, start + B.ERASURE_REDACTION_BATCH_SIZE);
      const auditSlice = authority.redaction_batches[i].audit_event_ids;
      // hardening-7：本批冻结 changed 目标切片（g1 该批区间内的 redaction_changed_event_ids）。
      const batchChangedIds = body.redaction_changed_event_ids.filter((e) => {
        const idx = redactEventIds.indexOf(e);
        return idx >= start && idx < start + B.ERASURE_REDACTION_BATCH_SIZE;
      });
      // hardening-8：本批逐目标 disposition 切片（与 batchTargetIds 1:1）
      const batchDispositions = body.redaction_target_dispositions.slice(
        start, start + B.ERASURE_REDACTION_BATCH_SIZE,
      );

      const recognized = recognizeCompletedBatch(ctx, batchTargetIds, auditSlice, i, batchId, batchChangedIds, batchDispositions);
      if (recognized) {
        batchResults.push(recognized);
        head = recognized.head_after;
        continue;
      }

      const triplesNow = storage.getEventTriples();
      const plan = B.planEventRedaction({
        triples: triplesNow,
        scope: { kind: 'events', event_ids: batchTargetIds },
        redaction_id: batchId,
      });
      // E2E 缺口修正（批次时间冻结）：redaction 校验要求墓碑 redacted_at/审计 occurred_at
      // 与 redReq.now 严格恒等（redaction-transaction 逐字比较）——生产 now() 每次调用
      // 返回不同毫秒，同批次内两次取值必炸（verify 夹具恒定时间从未暴露）。批次内取一次。
      const batchNow = now();
      const changes = B.buildRedactionChanges(plan, triplesNow, {
        now: batchNow, randomUuid, erasure_request_ref: requestId,
        credential_alg_version: 'none', audit_event_ids: auditSlice,
      });
      const redReq = {
        redaction_id: batchId,
        targets: plan.targets,
        replacements: changes.replacements,
        audit_triples: changes.audit_triples,
        expected: head,
        now: batchNow,
        erasure_request_ref: requestId,
        execution_plan_commitment: body.execution_plan_commitment,
        frozen_audit_event_ids: auditSlice,
      };
      const token = issueStageToken(ctx, 'redactEventTriples');
      const receipt = storage.redactEventTriples(redReq, token);
      const br = {
        batch_index: i,
        redaction_id: batchId,
        audit_event_ids: receipt.audit_event_ids,
        changed: receipt.redacted_event_ids.length,
        already_redacted: receipt.already_redacted.length,
        target_omitted: receipt.target_omitted.length,
        nothing: receipt.nothing_to_redact.length,
        head_after: receipt.head_after,
      };
      batchResults.push(br);
      head = receipt.head_after;
    }

    const result = { completed_at: now(), batches: batchResults, cursor_done: true };
    const resealed = resealStage(ctx, 'events_redacted', result);
    advanceBindingStage(ctx, 'events_redacted', 'commands_tombstoned', resealed);
    return { stage: 'events_redacted', result };
  }

  /** 阶段 4：commands_tombstoned（可归属键墓碑；不可归属 prepare 已 blocking） */
  function executeCommands(ctx) {
    const { requestId, body } = ctx;
    const g0 = findTargetGroup(body.target_groups, 'authoritative_business_content');
    const keys = g0.command_keys;
    const commandByKey = new Map(
      storage.getCommandIdempotencyEntries().map((e) => [e.key, e.command]),
    );
    let tombstoned = 0;
    let alreadyErased = 0;
    for (const key of keys) {
      const command = commandByKey.get(key);
      if (command === undefined) {
        throw coordinatorError('ERR_NOT_FOUND', '命令键不在台账/墓碑，清单漂移，进入 recovery');
      }
      const token = issueStageToken(ctx, 'markCommandErased');
      const r = storage.markCommandErased(key, command, token);
      if (r.outcome === 'already_erased') alreadyErased += 1;
      else tombstoned += 1;
    }
    const result = {
      completed_at: now(),
      tombstoned_count: tombstoned,
      already_erased_count: alreadyErased,
      unmapped_blocked: false,
    };
    const resealed = resealStage(ctx, 'commands_tombstoned', result);
    advanceBindingStage(ctx, 'commands_tombstoned', 'caches_and_derivatives_cleared', resealed);
    return { stage: 'commands_tombstoned', result };
  }

  /**
   * 阶段 5：caches_and_derivatives_cleared（封闭枚举核对，终点）。
   *
   * D3b-6-5b（v0.3 §4/§7）：
   *  - **新计划**（PlanBody 含 `cache_locators`）：逐类调用 `deps.clearCacheKind(kind, locator)`，
   *    通过条件是 `verified_empty === true`（活体重读确认为空），**不要求 `changed === true`**
   *    ——`clearCachesAndDerivatives` 对已空 view cache 返回 `changed=false, cleared:[]`，
   *    且 redaction 阶段本身也可能先清空它，否则崩溃 resume 后的幂等重放会被误阻断。
   *    `cleared` 数组逐元素来自真实执行回执，禁止从任何声明式清单合并。
   *  - **legacy-soft 计划**（字段缺席 + `hard_delete=false`）：只读识别，继续走
   *    `storage.clearCachesAndDerivatives` + `deps.legacyClearRuntimeCaches` 旧路径；
   *    **hard-delete 字段缺席一律拒绝**（在 prepare 入口已拦，不会到这里）。
   *  - 阶段封位时对每个有定位符的类调用 `deps.verifyCacheKindLive` 活体重读。
   */
  function executeCaches(ctx) {
    const { requestId, version } = ctx;
    const token = issueStageToken(ctx, 'clearCachesAndDerivatives');
    const body = ctx.body;
    const cacheLocators = body && Array.isArray(body.cache_locators) ? body.cache_locators : null;
    const cleared = [];
    const perKindEvidence = {};

    if (cacheLocators) {
      // ── 新计划：逐类端口 ──
      if (typeof deps.clearCacheKind !== 'function') {
        throw coordinatorError('ERR_ERASURE_BLOCKING', '缺缓存 executor（clearCacheKind），阻断阶段 5');
      }
      for (const loc of cacheLocators) {
        const kind = loc && loc.kind;
        if (!kind) {
          throw coordinatorError('ERR_ERASURE_BLOCKING', '缓存定位符缺 kind，阻断阶段 5');
        }
        // 未实现四类（evidence_gap 占位）：无 executor，**不得伪造"已清空"**。
        // 但它们同样不得阻断 soft 计划的阶段 5——soft 计划的新 prepare 也写完整五类，
        // 而四类本就没有可清的生产副本。故此处**只记 gap 事实**并继续；
        // hard_delete 的能力门会因 executor/verifier 对这四类缺席而拒绝（见
        // probeGroupCapability 的 derived_index_and_cache 分支）。
        // hardening P0-5：gap 分支**不得含 `verified_empty`**——那会把"无证据源"
        // 伪装成"已核空"。
        if (loc.evidence_gap) {
          perKindEvidence[kind] = {
            changed: false,
            evidence_gap: loc.evidence_gap,
          };
          continue;
        }
        let receipt;
        try {
          // hardening P0-3：票据随调用传入，executor 经存储持票端口执行。
          // 时间由协调器**单次冻结**注入（避免 executor 内再次 `new Date()` 产生
          // 生产与恒定测试时钟的差异）。
          receipt = deps.clearCacheKind(kind, loc, {
            requestId, executionVersion: version, token, now: now(),
          });
        } catch (e) {
          if (e && e.code) throw e;
          console.error('[erasure] 缓存清理失败（原文不下发）:', e && e.message);
          throw coordinatorError('ERR_ERASURE_BLOCKING', '缓存清理失败（' + kind + '）');
        }
        // hardening P0-3（复判）：阶段封位时**三方锁定同一终态承诺**。
        // 旧实现 executor 可返回 `after_commitment: null`（Schema 允许 nullable），
        // verifier 只核 `ok=true`，于是"阶段 5 已封位但无法生成合法 cache_terminal"
        // 的半提交现场可存在。现真实类必须满足：
        //   ① executor 回报的 after_commitment 恰为固定空态承诺；
        //   ② 活体 verifier 回报**同一**承诺；
        //   ③ 二者逐字一致后，才允许写 evidence 并封位。
        const EMPTY_COMMITMENT = B.VIEW_CACHE_EMPTY_COMMITMENT;
        if (receipt.after_commitment !== EMPTY_COMMITMENT) {
          throw coordinatorError('ERR_ERASURE_BLOCKING',
            '缓存 executor 未回报固定空态承诺（' + kind + '），拒绝封位');
        }
        // 阶段封位：活体 verifier 重读真实现场（不得只信 executor 回执）
        let verifiedLive = null;
        if (typeof deps.verifyCacheKindLive === 'function') {
          const v = deps.verifyCacheKindLive(kind);
          if (!v || v.ok !== true) {
            throw coordinatorError('ERR_ERASURE_BLOCKING',
              '缓存活体核验未通过（' + kind + (v && v.reason ? ':' + v.reason : '') + '），拒绝封位');
          }
          verifiedLive = v;
        } else {
          throw coordinatorError('ERR_ERASURE_BLOCKING', '缺缓存活体 verifier（verifyCacheKindLive），阻断阶段 5');
        }
        // ③ verifier 必须回报**同一**终态承诺，否则视为核验不成立
        if (verifiedLive.after_commitment !== EMPTY_COMMITMENT) {
          throw coordinatorError('ERR_ERASURE_BLOCKING',
            '缓存活体 verifier 未回报同一终态承诺（' + kind + '），拒绝封位');
        }
        cleared.push(kind);
        perKindEvidence[kind] = {
          changed: receipt.changed === true,
          verified_empty: true,
          after_commitment: EMPTY_COMMITMENT,
        };
      }
    } else {
      // ── legacy-soft 计划：旧路径（只读识别）──
      const receipt = storage.clearCachesAndDerivatives({
        erasure_request_id: requestId,
        expected_execution_version: version,
        now: now(),
      }, token);
      for (const k of receipt.cleared || []) cleared.push(k);
      if (typeof deps.legacyClearRuntimeCaches === 'function') {
        const extra = deps.legacyClearRuntimeCaches() || [];
        for (const k of extra) if (!cleared.includes(k)) cleared.push(k);
      }
      // hardening P0-1（复判）：legacy 可调用**旧清理动作**，但 `legacyClearRuntimeCaches`
      // 的返回值是**字符串类别列表**，不是活体证据。旧实现把它并入 `cleared`
      // 后写 `verified_empty:true, after_commitment:VIEW_CACHE_EMPTY_COMMITMENT` ——
      // 那四类根本没有 scanner/verifier，却获得了"已核空"证据，正是本片要消灭的
      // 声明式自证。现语义：legacy 路径下**只有 view_cache 可活体核验**（它有真实
      // 现场与 verifier），四类一律如实记 gap，不得从字符串列表升级为 verified。
      const EMPTY_COMMITMENT = B.VIEW_CACHE_EMPTY_COMMITMENT;
      if (typeof deps.verifyCacheKindLive !== 'function') {
        throw coordinatorError('ERR_ERASURE_BLOCKING', '缺缓存活体 verifier（verifyCacheKindLive），阻断阶段 5');
      }
      const viewAlive = deps.verifyCacheKindLive('view_cache');
      const viewVerified = !!viewAlive && viewAlive.ok === true
        && viewAlive.after_commitment === EMPTY_COMMITMENT;
      if (!viewVerified) {
        throw coordinatorError('ERR_ERASURE_BLOCKING',
          'legacy 路径缓存活体核验未通过（view_cache:' + (viewAlive && viewAlive.reason) + '），拒绝封位');
      }
      // `cleared` 只收端口真实清理结果 + legacy 尝试过的类别名（**非证据**）
      for (const kind of B.CACHE_LOCATOR_KIND_ORDER) {
        perKindEvidence[kind] = kind === 'view_cache'
          ? { changed: cleared.includes(kind), verified_empty: true, after_commitment: EMPTY_COMMITMENT }
          : { changed: false, evidence_gap: B.CACHE_GAP_LEGACY_NO_LOCATOR };
      }
      // `cleared` 数组只保留 view（四类不是"已清理"事实，只是"尝试过"）
      cleared.length = 0;
      cleared.push('view_cache');
    }

    // per_kind_evidence 只记录执行结果，**绝不参与** prepare 的 plan_bound。
    // hardening P0（复判第四批）：封位前用**变体感知**权威入口自检，防止把
    // "view_cache 被写成 gap"/"变体 gap 不符"这类非法态封进 journal。
    //
    // D3b-6-5b-2（v0.2 §9.1）：三值变体裁决——由**唯一裁决点**（本函数）按冻结
    // 计划形态判定 variant：
    //  - `new`：字段在场且四类为 not_materialized（新计划，hard-delete 能力证明）；
    //  - `legacy_old_gap`：字段在场但四类恰为旧 no_production_provider
    //    （**仅** hard_delete=false 窄兼容续跑）；
    //  - `legacy_absent`：字段缺席（legacy-soft）。
    const cacheVariant = (() => {
      if (!Array.isArray(body.cache_locators)) return 'legacy_absent';
      const gaps4 = body.cache_locators
        .filter((l) => l && l.evidence_gap)
        .map((l) => l.evidence_gap);
      const allOld = gaps4.length === B.CACHE_LOCATOR_GAP_KINDS.length
        && gaps4.every((g) => g === 'no_production_provider');
      if (allOld) {
        // legacy 旧声明：仅 soft 可续跑；hard-delete 一律 fail-closed
        // （裁决 1：旧 hard-delete 现场不得借窄兼容复活）
        if (body.coverage && body.coverage.hard_delete) {
          throw coordinatorError('ERR_ERASURE_BLOCKING',
            'legacy 旧声明（no_production_provider）不得参与 hard-delete，拒绝续跑');
        }
        return 'legacy_old_gap';
      }
      return 'new';
    })();
    const result = { completed_at: now(), cleared, per_kind_evidence: perKindEvidence };
    const selfCheck = B.cachesClearedResultForPlan({
      variant: cacheVariant,
    }).safeParse(result);
    if (!selfCheck.success) {
      throw coordinatorError('ERR_ERASURE_BLOCKING',
        '阶段 5 逐类证据未通过权威 Schema（'
        + String(selfCheck.error && selfCheck.error.message).slice(0, 140) + '），拒绝封位');
    }
    const resealed = resealStage(ctx, 'caches_and_derivatives_cleared', result);
    sealFinalCommittingStage(ctx, resealed);
    return { stage: 'caches_and_derivatives_cleared', result };
  }

  // ───────────────────── D3b-4 §6.5 阶段 6–11：committed 收口 ─────────────────────

  /**
   * 副本组结算器（惰性构造：归档/隔离区模块只在 committed 阶段才需要）
   */
  function copyGroups() {
    if (!deps.__copyGroups) {
      deps.__copyGroups = CopyGroups.createCopyGroupSettlement({
        dataDir,
        protector,
        registry,
        backupService: deps.backupService,
        deletionRunner: deps.deletionRunner,
        quarantineStore: deps.quarantineStore,
      });
    }
    return deps.__copyGroups;
  }

  /**
   * 回执 HMAC 密钥仓：**必须**在用户配置目录（deps.configDir），绝不能落在 growth-data。
   * 理由：HMAC 密钥是机器级凭证，不是用户数据——放进数据目录会跟着备份/迁移/擦除走，
   * 密钥一旦随擦除消失，历史回执将永久无法验签（宁可 key_unavailable，也不能被擦掉）。
   * 缺配置目录 = 无法安全落钥匙 → 收口阶段 fail-closed，不降级、不写进数据目录。
   */
  function hmacKeyStore() {
    if (!deps.configDir) {
      throw coordinatorError(
        'ERR_HMAC_KEY_UNAVAILABLE',
        '缺少用户配置目录（deps.configDir）：拒绝把回执 HMAC 密钥写进 growth-data',
      );
    }
    return HmacKeys.createHmacKeyStore({ configDir: deps.configDir, protector });
  }

  /** 阶段 11 重验既有 Receipt 时必须只读取密钥：缺失 = key_unavailable，不得新建 */
  function hmacKeyStoreForVerify() {
    return hmacKeyStore();
  }

  /**
   * 副本组**活体**账实重验（hardening-3 P0-2）。
   *
   * 两次调用时机都必须跑：签票前（阶段 10）与收敛解锁前（阶段 11，含 convergenceOnly
   * 重启路径）。上一版只在阶段 10 跑，收尾重启因 PlanBody 已吊销而整段跳过——
   * 于是"首次终验通过 → 清理失败 → 破坏正式副本 → 重启"这条链畅通无阻。
   *
   * 判据全部下沉到 D3b-3 已冻结的模块级验证器，本文件不再手写第二份比对：
   *  - 备份：backupService.verifyErasureRevocation（status + wrapped_dek 清空 +
   *    related_erasure_credentials 含本次 credential + 全库无 active）；
   *  - 归档：ArchiveSettlementStore.verifySettlementChainFromDisk（pointer → 全部
   *    manifest 哈希链 → keys v2 current 状态/key_id/activation → 两份 enc 解码 SHA），
   *    起点是 ActivationReceipt.archive，缺起点即无法证明"没被绕过"；
   *  - 隔离：quarantine settlement verifyConverged（正式文件字节 SHA === 终态 SHA
   *    且 records commitment === expected_after；whole_delete/absent 核文件确已不存在）。
   *
   * @param {object} bundle 证据包：正常路径取自 PlanBody，收尾路径取自哨兵
   *   {execution_plan_commitment, activation_id, receipt_archive, backups, archives, quarantine}
   */
  function verifyCopyGroupsLive(bundle) {
    const problems = [];
    const backupExpectation = bundle.backups;   // {credential_id, backup_ids}
    const archiveExpectation = bundle.archives; // {archive_group, per_purpose[], quarantine...}
    const quarantineExpectation = bundle.quarantine; // plan + expected file sha

    // ── 备份 ──
    if (backupExpectation) {
      if (deps.backupService && typeof deps.backupService.verifyErasureRevocation === 'function') {
        const r = deps.backupService.verifyErasureRevocation({
          requestId: bundle.request_id,
          credentialId: backupExpectation.credential_id,
          backupIds: backupExpectation.backup_ids || [],
          executionPlanCommitment: bundle.execution_plan_commitment,
        });
        if (!r.ok) problems.push('backup_revocation:' + r.problems.slice(0, 3).join(','));
      } else if ((backupExpectation.backup_ids || []).length > 0) {
        problems.push('backup_service_missing_but_candidates_frozen');
      }
    }

    // ── 归档（权威链）──
    if (archiveExpectation && archiveExpectation.archive_group === 'settled') {
      if (!bundle.activation_id || !bundle.receipt_archive) {
        problems.push('archive_verification_prerequisites_missing');
      } else {
        const chain = ArchiveSettlementStore.verifySettlementChainFromDisk({
          dir: dataDir,
          activationId: bundle.activation_id,
          receiptArchive: bundle.receipt_archive,
        });
        if (!chain.ok) {
          problems.push('archive_chain:' + chain.mismatch
            + (chain.reason ? '(' + String(chain.reason).slice(0, 60) + ')' : ''));
        } else {
          if (archiveExpectation.settlement_id
            && chain.pointer.current_settlement_id !== archiveExpectation.settlement_id) {
            problems.push('archive_pointer_not_current');
          }
          if (archiveExpectation.pointer_commitment
            && chain.pointer.current_commitment !== archiveExpectation.pointer_commitment) {
            problems.push('archive_pointer_commitment_mismatch');
          }
          if (archiveExpectation.keys_sha256 && chain.keysSha256 !== archiveExpectation.keys_sha256) {
            problems.push('archive_keys_sha_mismatch');
          }
          for (const p of archiveExpectation.per_purpose || []) {
            if (p.kind === 'revoke_whole') {
              // revoke_whole：密文**逐字节不动**（不重新密封、不重播种），
              // 故 enc 必须仍等于冻结旧前像；new_ciphertext_sha256 为 null
              // （manifest 对 revoke 不产生新密文承诺），不得拿 null 与现场比。
              const frozenOld = archiveExpectation.old_enc_ciphertext_sha256
                && archiveExpectation.old_enc_ciphertext_sha256[p.purpose];
              if (frozenOld && chain.encCiphertextSha[p.purpose] !== frozenOld) {
                problems.push('archive_enc_drifted_on_revoke:' + p.purpose);
              }
              if (chain.keysCurrent[p.purpose]
                && chain.keysCurrent[p.purpose].status !== 'key_revoked') {
                problems.push('archive_key_not_revoked:' + p.purpose);
              }
            } else if (p.kind === 'reseed_filtered') {
              if (chain.encCiphertextSha[p.purpose] !== p.new_ciphertext_sha256) {
                problems.push('archive_enc_not_settled:' + p.purpose);
              }
              if (p.new_key_id && chain.keysCurrent[p.purpose]
                && chain.keysCurrent[p.purpose].key_id !== p.new_key_id) {
                problems.push('archive_keys_key_mismatch:' + p.purpose);
              }
            } else if (archiveExpectation.old_enc_ciphertext_sha256
              && archiveExpectation.old_enc_ciphertext_sha256[p.purpose]
              && chain.encCiphertextSha[p.purpose] !== archiveExpectation.old_enc_ciphertext_sha256[p.purpose]) {
              // none：正式态必须仍是冻结前像
              problems.push('archive_untouched_but_drifted:' + p.purpose);
            }
          }
        }
      }
    } else if (archiveExpectation && archiveExpectation.archive_group === 'absent') {
      // "组不存在"必须由**文件事实**证明，而不是"读不出来"：三类归档文件任一在盘即矛盾。
      // 上一版把 readFormalState 抛错当作 absent，于是"归档密文被改成损坏 JSON"
      // 会被解释成"归档组不存在"而放行。
      const archiveFiles = [
        Archive.ARCHIVE_KEYS_FILE,
        Archive.INLINE_ARCHIVE_FILE,
        Archive.PROVENANCE_ARCHIVE_FILE,
      ];
      const present = archiveFiles.filter((f) => fs.existsSync(path.join(dataDir, f)));
      if (present.length > 0) {
        problems.push('archive_absent_but_present:' + present.join(','));
      }
    } else if (archiveExpectation && archiveExpectation.archive_group === 'unverifiable') {
      // 封印时就没能验出链（capture 失败）：绝不退化成 absent，一律硬失败
      problems.push('archive_state_unverifiable:' + String(archiveExpectation.error || '').slice(0, 60));
    }

    // ── 隔离 ──
    if (quarantineExpectation && quarantineExpectation.plan) {
      if (!deps.quarantineStore) {
        problems.push('quarantine_store_missing');
      } else {
        const store = quarantineSettlement();
        const r = store.verifyConverged({
          plan: quarantineExpectation.plan,
          requestId: bundle.request_id,
          executionPlanCommitment: bundle.execution_plan_commitment,
          expectedFileSha256: quarantineExpectation.expected_file_sha256 || null,
        });
        if (!r.ok) problems.push('quarantine_converge:' + r.reason);
      }
    } else {
      problems.push('quarantine_plan_missing');
    }

    if (problems.length > 0) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '副本组活体账实不符 ' + problems.length + ' 项：' + problems.slice(0, 3).join('; '),
      );
    }
    return true;
  }

  /**
   * D3b-6-5b hardening P0-2：从 PlanBody 抽**缓存终态承诺**（阶段 11 写哨兵用）。
   *
   * 旧实现（两处缺陷）：
   *  ① 只存 `{kind, evidence_gap}`——那只是类别清单，**不是终态承诺**，收尾重验无法
   *     核对"终态是否就是封位时那个终态"；
   *  ② `cache_locators` 缺失（legacy-soft）时返回 `[]`——而权威 Schema 明确拒绝空数组，
   *     于是正常执行能写出**自己读不回来**的哨兵，阶段 11 清理失败后重启即永久卡死。
   *
   * 现统一**从阶段 5 的 `per_kind_evidence` 构造**（该字段对新旧计划都已封位，
   * 且键集恒为五类），不依赖 `cache_locators`：
   *  - 真实类（`verified_empty:true`）：携带封位时的终态承诺；
   *  - gap 类：只记 `evidence_gap`，`after_commitment` 为 null（无证据源，不伪造承诺）。
   */
  function cacheTerminalFromPlanBody(body) {
    const stage = body.stage_results.caches_and_derivatives_cleared || {};
    const perKind = stage.per_kind_evidence || {};
    // 阶段 5 未封位或键集不是五类时，拒绝写哨兵（不产出不合法终态）
    if (Object.keys(perKind).length !== B.CACHE_LOCATOR_KIND_ORDER.length) return null;
    const out = [];
    for (const kind of B.CACHE_LOCATOR_KIND_ORDER) {
      const ev = perKind[kind];
      if (!ev || typeof ev !== 'object') return null;
      const isGap = typeof ev.evidence_gap === 'string' && ev.evidence_gap.length > 0;
      if (isGap) {
        out.push({ kind, evidence_gap: ev.evidence_gap, after_commitment: null });
      } else if (ev.verified_empty === true && typeof ev.after_commitment === 'string') {
        out.push({ kind, evidence_gap: null, after_commitment: ev.after_commitment });
      } else {
        return null; // 真实类缺终态承诺 → 不写哨兵（fail-closed）
      }
    }
    return out;
  }

  /**
   * D3b-6-5b hardening P0-2：**权威严格校验**哨兵 `cache_terminal`。
   * Schema 单一来源在 kernel `erasure-closure.ts`（`ErasureCacheTerminalSchema`），
   * 此处只负责把校验失败翻译成恢复期错误码。
   * 要求：恰含五类、固定 canonical 顺序、view_cache 携带固定 after commitment、
   * 四类 gap 与冻结计划逐项一致。**空数组、缺项、多项、未知 kind 一律拒绝。**
   */
  function validateCacheTerminal(ct) {
    const parsed = B.ErasureCacheTerminalSchema.safeParse(ct);
    if (!parsed.success) {
      const first = parsed.error && parsed.error.issues && parsed.error.issues[0];
      return first ? first.message : 'schema 校验失败';
    }
    return null;
  }

  /** 从 PlanBody 抽证据包（阶段 10 终验用） */
  function copyGroupBundleFromPlanBody(body) {
    const archives = body.stage_results.archives_settled;
    const qres = body.stage_results.quarantine_cleaned;
    return {
      request_id: body.erasure_request_id,
      execution_plan_commitment: body.execution_plan_commitment,
      // D3b-6-2f：hard 的 revoke_whole 会把双 purpose 全部吊销，吊销后 keys 中
      // 不再有 active 条目，readArchiveActivationId 会返回 null——那会让终验
      // 误报 prerequisites_missing。activation_id 是**永久事实**（激活时写入
      // gp-activation-receipt.json），故此处回退到激活回执读取。
      activation_id: readArchiveActivationId(dataDir, ['gp-legacy-inline-archive'])
        || readActivationReceiptActivationId(dataDir),
      receipt_archive: readActivationReceiptArchive(dataDir),
      backups: {
        credential_id: body.erasure_credential_id,
        backup_ids: (body.stage_results.backups_settled || {}).revoked_backup_ids || [],
      },
      archives: {
        archive_group: archives.archive_group,
        settlement_id: archives.settlement_id,
        pointer_commitment: null,
        keys_sha256: null,
        per_purpose: archives.per_purpose || [],
        old_enc_ciphertext_sha256: (body.archive_plan || []).reduce((acc, e) => {
          acc[e.purpose] = e.old_ciphertext_sha256;
          return acc;
        }, {}),
      },
      quarantine: {
        plan: body.quarantine_plan,
        expected_file_sha256: qres && qres.quarantine_after && qres.quarantine_after.kind === 'file'
          ? qres.quarantine_after.quarantine_file_sha256
          : null,
      },
    };
  }

  /** 三类归档文件是否确已全部不在盘（"组不存在"的唯一合法证明） */
  function archiveFilesAbsent(dir) {
    return [
      Archive.ARCHIVE_KEYS_FILE,
      Archive.INLINE_ARCHIVE_FILE,
      Archive.PROVENANCE_ARCHIVE_FILE,
    ].every((f) => !fs.existsSync(path.join(dir, f)));
  }

  /** 读 ActivationReceipt 的 archive 段（归档链起点；读不到即无法验链） */
  function readActivationReceiptArchive(dir) {
    const cand = [
      path.join(dir, 'gp-activation-receipt.json'),
      path.join(dir, 'activation-receipt.json'),
    ];
    for (const f of cand) {
      if (!fs.existsSync(f)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
        // 信封形态：{schema, receipt:{...archive}}；也兼容裸 receipt
        const doc = (raw && raw.receipt) ? raw.receipt : (raw && raw.data ? raw.data : raw);
        if (doc && doc.archive) return doc.archive;
      } catch { /* 继续找下一个候选 */ }
    }
    return null;
  }

  /** 激活身份（永久事实）：从激活回执读 activation_id。
   *
   * D3b-6-2f：hard 的 revoke_whole 吊销双 purpose 后，archive-keys.json 不再有
   * active 条目，readArchiveActivationId 恒返回 null。activation_id 在激活时
   * 一次性写入回执且永不改变，是终验核对 keys/enc 归属的唯一可靠来源。
   */
  function readActivationReceiptActivationId(dir) {
    const cand = [
      path.join(dir, 'gp-activation-receipt.json'),
      path.join(dir, 'activation-receipt.json'),
    ];
    for (const f of cand) {
      if (!fs.existsSync(f)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(f, 'utf8'));
        const doc = (raw && raw.receipt) ? raw.receipt : (raw && raw.data ? raw.data : raw);
        if (doc && typeof doc.activation_id === 'string' && doc.activation_id.length > 0) {
          return doc.activation_id;
        }
      } catch { /* 继续找下一个候选 */ }
    }
    return null;
  }

  /** committed 内阶段推进（切槽 + L1 换承诺；executionVersion 由存储端校验 +1 仅配终态） */
  function advanceCommittedStage(ctx, fromStage, toStage, resealed, opts) {
    const { requestId, body, slot, commitment, lease } = ctx;
    // 旧值 CAS 用绑定当前版本（fromVersion），新值用 ctx.version：
    // 阶段 10 的终态转移会把请求版本 +1，此后推进必须带新版本（旧值已不是绑定值）
    const fromVersion = (opts && opts.fromVersion) || ctx.version;
    storage.advanceErasureMaintenance(lease, {
      requestId, phase: 'committed', currentStage: fromStage,
      planBodyCommitment: commitment, activeSlot: slot,
      executionPlanCommitment: body.execution_plan_commitment,
      executionVersion: fromVersion, authority: authorityFromBody(body),
    }, {
      currentStage: toStage,
      activeSlot: resealed.slot,
      planBodyCommitment: resealed.commitment,
      executionVersion: ctx.version,
    });
    refreshLive(requestId, {
      slot: resealed.slot, commitment: resealed.commitment,
      body: resealed.body, baseline: ctx.baseline,
    });
  }

  /** committing → committed 翻转：只改 journal phase，槽/L1/版本全不变，落在 backups_settled */
  function enterCommittedPhase(ctx) {
    const stamp = now();
    const { requestId, body, slot, commitment, version, lease } = ctx;
    Journal.rewriteJournalCAS(dataDir, {
      expected: { phase: 'committing', plan_body_commitment: commitment, updated_at: ctx.journalUpdatedAt },
      patch: { phase: 'committed', updated_at: stamp },
    });
    storage.advanceErasureMaintenance(lease, {
      requestId, phase: 'committing', currentStage: 'caches_and_derivatives_cleared',
      planBodyCommitment: commitment, activeSlot: slot,
      executionPlanCommitment: body.execution_plan_commitment,
      executionVersion: version, authority: authorityFromBody(body),
    }, {
      phase: 'committed', currentStage: 'backups_settled',
    });
    ctx.phase = 'committed';
    ctx.currentStage = 'backups_settled';
    ctx.journalUpdatedAt = stamp;
    refreshLive(requestId, { phase: 'committed' });
  }

  /** 阶段 6：backups_settled（批量吊销 + 明文临时文件删除） */
  function executeBackups(ctx) {
    const out = copyGroups().settleBackups({
      token: issueStageToken(ctx, 'batchRevokeBackups'),
      ctx, body: ctx.body, at: now(),
    });
    const result = Object.assign({ completed_at: now() }, out);
    const resealed = resealStage(ctx, 'backups_settled', result);
    advanceCommittedStage(ctx, 'backups_settled', 'archives_settled', resealed);
    return { stage: 'backups_settled', result };
  }

  /** 阶段 7：archives_settled（归档双 purpose 结算：prepare→begin→commit-forward） */
  function executeArchives(ctx) {
    const out = copyGroups().settleArchives({
      token: issueStageToken(ctx, 'settleLegacyArchives'),
      ctx, body: ctx.body, at: now(),
    });
    // archive_group 必须显式带回（absent = 组从未建立；settled = 双 purpose 已结算）
    const result = Object.assign({ completed_at: now(), archive_group: 'settled' }, out);
    const resealed = resealStage(ctx, 'archives_settled', result);
    advanceCommittedStage(ctx, 'archives_settled', 'quarantine_cleaned', resealed);
    return { stage: 'archives_settled', result };
  }

  /** 回执 legacy_archive_status：按实际处置如实映射（absent → 两项 untouched） */
  function archiveStatusPair(archives) {
    if (!archives || archives.archive_group === 'absent') {
      return { inline: 'untouched', provenance: 'untouched' };
    }
    const map = (p) => (p.kind === 'revoke_whole' ? 'revoked'
      : (p.kind === 'reseed_filtered' ? 'reseeded' : 'untouched'));
    return {
      inline: map(archives.per_purpose[0]),
      provenance: map(archives.per_purpose[1]),
    };
  }

  /** 隔离区耐久事务（与阶段 8 用同一实例） */
  function quarantineSettlement() {
    return copyGroups().quarantineSettlement();
  }

  /** 归档组判别：计划里冻结了 purpose 才是 settled，否则证明该组从未建立 */
  function archiveGroupState(body) {
    const plan = Array.isArray(body.archive_plan) ? body.archive_plan : [];
    return plan.length === 0 ? 'absent' : 'settled';
  }

  /** 阶段 8：quarantine_cleaned（hard_delete 整包删除 / 普通按冻结 locator 过滤重密封） */
  function executeQuarantine(ctx) {
    const out = copyGroups().cleanQuarantine({
      token: issueStageToken(ctx, 'cleanQuarantine'),
      ctx, body: ctx.body, at: now(),
    });
    const result = Object.assign({ completed_at: now() }, out);
    const resealed = resealStage(ctx, 'quarantine_cleaned', result);
    advanceCommittedStage(ctx, 'quarantine_cleaned', 'governance_self_cleaned', resealed);
    return { stage: 'quarantine_cleaned', result };
  }

  /**
   * 阶段 9：governance_self_cleaned。
   * 重放识别：请求对象 subject_ref/reason/scope_snapshot 已为 null 且全部冻结治理事件
   * 已是 redacted 墓碑 → 零写入跳过，用冻结切片重建结果后补密封。
   */
  function executeGovernanceSelfClean(ctx) {
    const { requestId, body, version } = ctx;
    const frozen = body.governance_self_cleanup_event_ids;
    const req = readRequest(requestId);
    const stateCleared = req.subject_ref === null && req.reason === null && req.scope_snapshot === null;
    const triples = storage.getEventTriples();
    // P0-4 hardening：缺件/残缺**不得**当作已擦除。每个冻结 ID 必须三件齐全——
    // 信封在场、关联体在场且是合法 redacted 墓碑（骨架字段完整）。
    const allRedacted = frozen.every((eid) => {
      const t = triples.find((x) => x.envelope.event_id === eid);
      if (!t || !t.link) return false;
      if (t.link.link_status !== 'redacted') return false;
      const tomb = t.link;
      return typeof tomb.event_id === 'string' && tomb.event_id === eid
        && typeof tomb.redacted_at === 'string' && tomb.redacted_at.length > 0
        && typeof tomb.tombstone_token === 'string' && tomb.tombstone_token.length > 0;
    });
    if (stateCleared && allRedacted && body.stage_bitmap.governance_self_cleaned !== true) {
      const result = {
        completed_at: now(),
        redacted_event_ids: [],
        request_state_cleared: true,
      };
      const resealed = resealStage(ctx, 'governance_self_cleaned', result);
      advanceCommittedStage(ctx, 'governance_self_cleaned', 'evidence_and_receipt_committed', resealed);
      return { stage: 'governance_self_cleaned', result, replayed: true };
    }
    const token = issueStageToken(ctx, 'selfCleanGovernanceEvents');
    const receipt = storage.selfCleanErasureGovernanceEvents({
      erasure_request_id: requestId,
      expected_execution_version: version,
      frozen_event_ids: frozen,
      now: now(),
    }, token);
    const after = readRequest(requestId);
    if (after.subject_ref !== null || after.reason !== null || after.scope_snapshot !== null) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '治理自清理后请求可擦字段仍在场，拒绝封位');
    }
    const result = {
      completed_at: now(),
      redacted_event_ids: receipt.redacted_event_ids,
      request_state_cleared: receipt.request_state_cleared,
    };
    const resealed = resealStage(ctx, 'governance_self_cleaned', result);
    advanceCommittedStage(ctx, 'governance_self_cleaned', 'evidence_and_receipt_committed', resealed);
    return { stage: 'governance_self_cleaned', result };
  }

  /** 构造证据体（目标身份 ↔ 擦除动作的唯一枚举处；只从冻结计划与已封位阶段结果派生） */
  function buildEvidenceBody(ctx) {
    const { body } = ctx;
    const authGroup = findTargetGroup(body.target_groups, 'authoritative_business_content');
    const eventGroup = findTargetGroup(body.target_groups, 'event_content');
    const dispositions = new Map();
    for (const d of body.redaction_target_dispositions || []) {
      if (d && d.event_id) dispositions.set(d.event_id, d.disposition);
    }
    // 目标逐条以**事件**为锚（kernel EvidenceTargetSchema 要求 event_id）：对象本体不进
    // 证据体逐条枚举，其数量进 planning_counts——证据体是密封可擦的，逐条列对象等于
    // 把身份清单延长一份寿命；而事件侧已经足够复核"擦了哪些内容"。
    const targets = [];
    for (const eid of authGroup.event_ids || []) {
      targets.push({ event_id: eid, disposition: 'erased_with_object' });
    }
    for (const eid of eventGroup.event_ids) {
      targets.push({ event_id: eid, disposition: dispositions.get(eid) || 'redacted' });
    }
    const unlinked = (authGroup.unlink_instructions || []).map((u) => ({
      object_id: u.object_id,
      field: u.field,
      action: u.action,
    }));
    const backupsResult = body.stage_results.backups_settled;
    const archivesResult = body.stage_results.archives_settled;
    const credentialId = body.erasure_credential_id;
    return {
      schema: 'gp-erasure-evidence-v1',
      erasure_request_id: body.erasure_request_id,
      scope_descriptor: body.scope_descriptor,
      targets,
      unlinked_references: unlinked,
      revoked_backups: ((backupsResult && backupsResult.revoked_backup_ids) || []).map((b) => ({
        backup_id: b,
        credential_id: credentialId,
      })),
      // P0-3 hardening：action 必须如实——'none' 记 untouched，绝不冒充 revoked
      // （冒充会与 Receipt 的 legacy_archive_status 形成互相矛盾的治理证据）。
      archive_entries: ((archivesResult && archivesResult.per_purpose) || []).map((p) => ({
        purpose: p.purpose,
        key_id: p.new_key_id || p.old_key_id,
        action: p.kind === 'reseed_filtered' ? 'reseeded'
          : (p.kind === 'revoke_whole' ? 'revoked' : 'untouched'),
      })),
      planning_counts: {
        target_objects: authGroup.object_ids.length,
        target_events: eventGroup.event_ids.length,
        inbound_references: unlinked.length,
        command_keys: authGroup.command_keys.length,
        backups: (backupsResult && backupsResult.revoked_count) || 0,
        archive_purposes: body.archive_purposes.length,
      },
    };
  }

  /**
   * 事件三层闭包核验（P0-5 hardening）：**按冻结 disposition 逐层**判定，不使用 OR 条件。
   * 冻结类别 → 现场必须满足的终态：
   *  - redact_body_and_link：body_status=redacted **且** link_status=redacted；
   *  - redact_link_only：link_status=redacted（body 可缺席或已 omitted）；
   *  - target_omitted：body_status 仍为 omitted_by_export（不得被偷换成 redacted 墓碑）；
   *  - already_redacted / nothing_to_redact：必须保持该冻结类别对应的现场状态。
   * 任一事件缺失（信封/关联体不在场）按 ERR_ERASURE_RECOVERY 处理——"找不到"绝不等于"擦干净了"。
   */
  function verifyEventClosure(body) {
    const eventGroup = findTargetGroup(body.target_groups, 'event_content');
    const triples = storage.getEventTriples();
    const byId = new Map(triples.map((t) => [t.envelope.event_id, t]));
    // 冻结 disposition 是与 event_ids **按位置 1:1 对齐**的枚举数组（不是对象数组）：
    // 长度必须相等，逐位取用；错位即计划损坏。
    const dispositions = body.redaction_target_dispositions || [];
    if (dispositions.length !== eventGroup.event_ids.length) {
      throw coordinatorError(
        'ERR_ERASURE_PLAN_CONFLICT',
        `冻结 disposition 长度(${dispositions.length}) 与事件目标数(${eventGroup.event_ids.length}) 不一致`,
      );
    }
    const problems = [];
    for (let idx = 0; idx < eventGroup.event_ids.length; idx += 1) {
      const eid = eventGroup.event_ids[idx];
      const frozen = dispositions[idx];
      const t = byId.get(eid);
      if (!t || !t.link) {
        problems.push(eid + ':missing-triple');
        continue;
      }
      const bs = t.body ? t.body.body_status : null;
      const ls = t.link.link_status;
      const bodyGone = bs === 'redacted' || bs === 'omitted_by_export' || bs === null;
      if (frozen === 'redact_body_and_link') {
        if (bs !== 'redacted' || ls !== 'redacted') {
          problems.push(`${eid}:expect_body+link_redacted(got ${bs}/${ls})`);
        }
      } else if (frozen === 'redact_link_only') {
        if (ls !== 'redacted') problems.push(`${eid}:expect_link_redacted(got ${ls})`);
      } else if (frozen === 'target_omitted') {
        if (bs !== 'omitted_by_export') problems.push(`${eid}:expect_omitted(got ${bs})`);
      } else if (frozen === 'already_redacted') {
        if (!(bs === 'redacted' || ls === 'redacted')) {
          problems.push(`${eid}:expect_already_redacted(got ${bs}/${ls})`);
        }
      } else if (frozen === 'nothing_to_redact') {
        // 该事件本就无内容体（linkless 审计信封等）：body 不在场是预期终态
        if (!bodyGone) problems.push(`${eid}:expect_no_body(got ${bs})`);
      } else {
        problems.push(eid + ':unknown-disposition');
      }
    }
    if (problems.length > 0) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '终验失败：事件三层闭包不符 ' + problems.length + ' 条：' + problems.slice(0, 3).join('; '),
      );
    }
    return true;
  }

  /** 终验：应擦尽（对象/事件/命令/缓存）+ 副本组已结算（备份 active_remaining=0） */
  function terminalVerify(ctx) {
    const { body } = ctx;
    const authGroup = findTargetGroup(body.target_groups, 'authoritative_business_content');
    const eventGroup = findTargetGroup(body.target_groups, 'event_content');
    const objects = storage.getAllObjects();
    const alive = authGroup.object_ids.filter((id) => objects.some((o) => o.id === id));
    if (alive.length > 0) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：业务对象仍在场 ' + alive.length + ' 个');
    }
    verifyEventClosure(body);
    // 命令键终验按"墓碑化"判据：墓碑是设计内的最小无语义残留（保留了"曾执行过"，
    // 不保留载荷）。因此终验核的是**账实闭合**——冻结键数 = 已封位的墓碑/已擦数，
    // 且每个冻结键都仍在台账里可查（缺一个即台账漂移，说明墓碑被外部抹掉）。
    const cmdStage = body.stage_results.commands_tombstoned;
    if (!cmdStage) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：commands_tombstoned 未封位');
    }
    const sealedCount = (cmdStage.tombstoned_count || 0) + (cmdStage.already_erased_count || 0);
    if (sealedCount !== authGroup.command_keys.length) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        `终验失败：命令键账实不符（冻结 ${authGroup.command_keys.length} / 已墓碑 ${sealedCount}）`,
      );
    }
    const cmdKeys = new Set(storage.getCommandIdempotencyEntries().map((e) => e.key));
    const missing = authGroup.command_keys.filter((k) => !cmdKeys.has(k));
    if (missing.length > 0) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：命令键台账缺 ' + missing.length + ' 条');
    }
    const backups = body.stage_results.backups_settled;
    if (!backups || backups.active_remaining !== 0) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：备份组未收敛（active_remaining≠0）');
    }
    if (!body.stage_results.governance_self_cleaned) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：治理自清理未封位');
    }
    // D3b-6-5b hardening P0-5：**终验必须重读缓存现场**（与阶段 5 封位那次是两次
    // 独立活体核验）。阶段 5 与终验之间存在若干阶段与崩溃恢复窗口，只验一次不足以
    // 证明缓存仍为空；这里对五类逐一处理。
    //
    // hardening P0-2（复判）：**"evidence 缺失"与"显式 gap"必须分开**。
    // 旧实现 `if (!ev || typeof ev.evidence_gap === 'string') continue` 把两种
    // 完全不同的现场合并：显式 gap 可跳过（合理），但 `!ev`（缺该类）也跳过 ——
    // 旧阶段结果/损坏结果少一类时，终验**完全不核该类就签 completed**。
    // 现在 `!ev` 一律 fail-closed；且阶段 5 结果先过权威 Schema，键集恒为五类。
    const cacheStage = body.stage_results.caches_and_derivatives_cleared;
    if (!cacheStage) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：caches_and_derivatives_cleared 未封位');
    }
    // 先对阶段 5 结果做权威解析（**按计划变体**绑定 gap；见 cachesClearedResultForPlan）。
    // D3b-6-5b-2（v0.2 §9.1）：三值变体——判定逻辑与阶段 5 封位处**逐字同源**
    // （字段缺席 → legacy_absent；四类旧声明 + soft → legacy_old_gap；其余 → new）。
    // hard-delete 终验现场若发现 legacy 旧声明 ⇒ fail-closed（不得借窄兼容复活）。
    const cacheVariantForVerify = (() => {
      if (!Array.isArray(body.cache_locators)) return 'legacy_absent';
      const gaps4 = body.cache_locators
        .filter((l) => l && l.evidence_gap)
        .map((l) => l.evidence_gap);
      const allOld = gaps4.length === B.CACHE_LOCATOR_GAP_KINDS.length
        && gaps4.every((g) => g === 'no_production_provider');
      if (allOld && body.coverage && body.coverage.hard_delete) {
        throw coordinatorError('ERR_ERASURE_RECOVERY',
          '终验失败：legacy 旧声明（no_production_provider）不得参与 hard-delete');
      }
      return allOld ? 'legacy_old_gap' : 'new';
    })();
    const stageParsed = B.cachesClearedResultForPlan({
      variant: cacheVariantForVerify,
    }).safeParse(cacheStage);
    if (!stageParsed.success) {
      throw coordinatorError('ERR_ERASURE_RECOVERY',
        '终验失败：阶段 5 缓存结果未通过权威 Schema（'
        + String(stageParsed.error && stageParsed.error.message).slice(0, 120) + '）');
    }
    const perKind = stageParsed.data.per_kind_evidence || {};
    const GAP_KINDS = B.CACHE_LOCATOR_GAP_KINDS || [];
    const isGapKind = (k) => GAP_KINDS.indexOf(k) >= 0;
    if (typeof deps.verifyCacheKindLive !== 'function') {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：缺缓存活体验证器');
    }
    // hardening P0（复判第四批）：**只能按类别白名单跳过，不能凭任意 evidence_gap 跳过**。
    // 旧实现 `if (typeof ev.evidence_gap === 'string') continue` 对任何类别都放行——
    // 若 `view_cache` 被写成 gap，终验会**跳过唯一真实缓存副本**并可能先签 completed，
    // 之后写 sentinel 才失败，留下"请求已 completed、收敛无法继续"的半提交现场。
    // 现白名单恰为四类 gap kind（`CACHE_LOCATOR_GAP_KINDS`），view_cache 永不跳过。
    // D3b-6-5b-2：四类的 gap 值经三值变体裁决（新计划 = not_materialized 版本化
    // 非物化证明；legacy = 旧值/缺席），但**白名单按 kind 判定**——四类本就无
    // 生产现场可验，与值无关；view_cache 永不跳过的纪律不变。
    for (const kind of B.CACHE_LOCATOR_KIND_ORDER) {
      const ev = perKind[kind];
      if (!ev || typeof ev !== 'object') {
        throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：缓存类别 ' + kind + ' 缺 evidence，拒绝签 completed');
      }
      if (isGapKind(kind)) {
        // 白名单内的四类 gap：允许跳过（无现场可验）；但必须确为 gap 形态
        if (typeof ev.evidence_gap !== 'string') {
          throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：缓存类别 ' + kind + ' 应为 gap 形态');
        }
        continue;
      }
      // view_cache（唯一真实类）：**不得跳过**，必须活体重读并锁定终态承诺
      if (typeof ev.evidence_gap === 'string') {
        throw coordinatorError('ERR_ERASURE_RECOVERY',
          '终验失败：view_cache 不得作为 gap 跳过（唯一真实缓存副本必须活体重验）');
      }
      if (ev.verified_empty !== true || typeof ev.after_commitment !== 'string') {
        throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：缓存类别 ' + kind + ' 缺活体证据');
      }
      // P0-3 三方锁定之二：终验活体重读必须回报**封位时同一**终态承诺
      const v = deps.verifyCacheKindLive(kind);
      if (!v || v.ok !== true) {
        throw coordinatorError('ERR_ERASURE_RECOVERY',
          '终验失败：缓存类别 ' + kind + ' 现场非空（'
          + (v && v.reason ? v.reason : 'unknown') + '）');
      }
      if (v.after_commitment !== ev.after_commitment) {
        throw coordinatorError('ERR_ERASURE_RECOVERY',
          '终验失败：缓存类别 ' + kind + ' 终态承诺与阶段 5 封位不符');
      }
    }
    // D3b-6-5 P0-1（复判修正）：workspace_content 组**第二次活体核验**。
    // 阶段 2 封位那次核验之后还有 redaction/tombstone/缓存/备份/治理等多个阶段与
    // 崩溃恢复窗口，只验一次不足以证明 workspace 现场仍为空。此处必须活体重读。
    // 与缓存组同构：verifier 缺席即 fail-closed（不得因"没有验证器"就当通过）。
    const wsLocArr = Array.isArray(body.workspace_locator) ? body.workspace_locator : null;
    if (wsLocArr && wsLocArr.length === 1) {
      if (typeof deps.verifyWorkspaceContentLive !== 'function') {
        throw coordinatorError('ERR_ERASURE_RECOVERY', '终验失败：缺 workspace 活体验证器');
      }
      const wsV = deps.verifyWorkspaceContentLive(wsLocArr[0]);
      if (!wsV || wsV.ok !== true) {
        throw coordinatorError('ERR_ERASURE_RECOVERY',
          '终验失败：workspace_content 组现场非空（'
          + (wsV && wsV.reason ? wsV.reason : 'unknown') + '），拒绝签 completed');
      }
    }
    // 归档组：任一 purpose 仍是 none（既未吊销也未按 scope 过滤重播种）即不得签 completed
    // ——归档原文仍可由原 DEK 恢复，"完成了"就是撒谎。按范围过滤重播种尚未立法时，
    // 这条会让带归档的普通删除停在 recovery_required 而不是发假回执（设计 §6.5-10）。
    // 归档组：kind='none' 只有在**冻结计划已证明该 purpose 不含任何目标**时才合法
    // （prepare 冻结的 removed_event_ids/removed_provenance_refs 全为空）。
    // 反过来——冻结计划里有移除项，却报成 none —— 就是把"没擦"记成"擦过了"。
    const archives = body.stage_results.archives_settled;
    if (archives && archives.archive_group !== 'absent') {
      const planByPurpose = new Map((body.archive_plan || []).map((e) => [e.purpose, e]));
      const bad = [];
      for (const p of archives.per_purpose || []) {
        const entry = planByPurpose.get(p.purpose);
        if (!entry) { bad.push(p.purpose + ':no-frozen-entry'); continue; }
        if (p.kind === 'none') {
          if (entry.action !== 'none'
            || (entry.removed_event_ids || []).length > 0
            || entry.removed_provenance_refs > 0) {
            bad.push(p.purpose + ':none-with-frozen-removals');
          }
        } else if (p.kind === 'reseed_filtered') {
          if (entry.action !== 'reseed_filtered' || p.removed_count <= 0) {
            bad.push(p.purpose + ':reseed-without-removals');
          }
        } else if (p.kind === 'revoke_whole') {
          if (entry.action !== 'revoke_whole') bad.push(p.purpose + ':revoked-without-revoke-plan');
        }
      }
      if (bad.length > 0) {
        throw coordinatorError(
          'ERR_ERASURE_RECOVERY',
          '终验失败：归档处置与冻结计划不符（' + bad.join(';') + '），不得签 completed',
        );
      }
    }
    // hardening-3 P0-2：阶段结果自洽 ≠ 副本已消失。签票前必须活体重读三个副本组
    //（判据下沉到 D3b-3 模块级验证器）。
    verifyCopyGroupsLive(copyGroupBundleFromPlanBody(body));
    return true;
  }

  /**
   * D3b-6-2g closeout（P0 复判）+ D3b-6-2i（D3-A 崩溃窗）：
   * Evidence 无法/仍可打开时的合法幂等采用判据。
   *
   * 绝不把"Receipt 文件在场"当作稳定终态。必须逐条通过以下九项，任一项不过即
   * 进入 recovery_required（抛 ERR_ERASURE_RECOVERY，不签发、不封位、不解锁）：
   *  ① Receipt 严格 Schema；
   *  ② erasure_request_id 绑定当前请求；
   *  ③ receipt_ref（回执文件名 = 回执自身 id）自洽；
   *  ④ erasure credential 与冻结计划一致（evidence_ref 同一身份）；
   *  ⑤ 计划绑定：cutoff 双切点 + scope_kind + head_at_execution 与冻结 PlanBody 逐项一致；
   *  ⑥ 回执 hard_delete 与本次计划一致（soft verified 不得冒充 hard evidence_revoked）；
   *  ⑦ HMAC 经权威链核验；
   *  ⑧ evidence 状态与**调用方声明的期望终态**一致；
   *  ⑨ Evidence DEK/密文现场与该状态相容。
   *
   * @param {object} input
   * @param {'evidence_revoked'|'verified'|'any'} input.expectedEvidenceState
   *   `evidence_revoked`：调用方已确认 DEK 已吊销（sealed===null / 'revoked' 场景）；
   *   `verified`：DEK 尚未吊销、Evidence 仍可开封，且回执自验应为 verified；
   *   `any`：Evidence **仍可开封**（evidenceBody!==null）场景——调用方要的只是
   *          "不重复签发"，DEK 状态由后续 revokeEvidence 收敛，故不在此处卡死。
   * @returns {object|null} 通过则返回该回执，否则抛错
   */
  function adoptableExistingReceipt(input) {
    const { requestId, body, hmacKey, evidenceStore, expectedEvidenceState } = input;
    const expectState = expectedEvidenceState || 'evidence_revoked';
    const ids = (() => {
      try { return ReceiptStore.listReceiptIds(dataDir); } catch { return []; }
    })();
    // 只考虑**绑定本请求**的回执；他人回执一律不采用（也不删）。
    // P0：损坏的回执**不得静默跳过**——跳过会让"存在但不可读"退化成"不存在"，
    // 从而重新签发第二份。凡本请求回执目录中任何一份解析失败，一律 fail-closed。
    const mine = [];
    for (const id of ids) {
      let r = null;
      try {
        r = ReceiptStore.readReceipt(dataDir, id);
      } catch (e) {
        throw coordinatorError(
          'ERR_ERASURE_RECOVERY',
          '回执目录含不可解析文件（' + id + '）：治理事实不可信，拒绝采用与重新签发',
        );
      }
      if (!r) continue;
      if (r.erasure_request_id !== requestId) {
        // P0：回执的 request_id 不指向本请求，但**evidence_ref 指向本请求** ⇒
        // 这是本请求回执被替换/篡改的现场（他人回执覆盖了治理事实），
        // 不得当作"本请求尚无回执"而重新签发。
        const expectedRef = evidenceStore.evidenceFileName(requestId);
        if (r.evidence_ref === expectedRef) {
          throw coordinatorError(
            'ERR_ERASURE_RECOVERY',
            '回执 ' + id + ' 的 evidence_ref 指向本请求但 request_id 不符：治理事实被篡改，拒绝重新签发',
          );
        }
        continue;
      }
      mine.push({ id, receipt: r });
    }
    if (mine.length === 0) return null;
    // 同一请求出现多份 = 治理事实被破坏，绝不挑选
    if (mine.length > 1) {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '同一请求存在 ' + mine.length + ' 份回执：治理事实不唯一，拒绝采用',
      );
    }
    const { id, receipt } = mine[0];
    const fail = (why) => {
      throw coordinatorError(
        'ERR_ERASURE_RECOVERY',
        '既有回执不可采用（' + why + '）：拒绝重新签发与封位',
      );
    };
    // ① 严格 Schema（readReceipt 已 parse，但再显式核一次，防止将来放宽）
    if (!B.ErasureCompletionReceiptSchema.safeParse(receipt).success) fail('schema');
    // ② request_id
    if (receipt.erasure_request_id !== requestId) fail('request_id');
    // ③ receipt_ref 自洽：文件名 = 回执 id
    if (receipt.id !== id) fail('receipt_ref');
    // ④ credential 身份：回执 credential 必须与冻结计划同一 erasure_credential_id
    //    （Receipt 不存明文 credential_id，改核 evidence_ref 与本次请求一致）
    const expectedEvidenceRef = evidenceStore.evidenceFileName(requestId);
    if (receipt.evidence_ref !== expectedEvidenceRef) fail('credential/evidence_ref');
    // ⑤ 计划绑定：Receipt 不存 plan_commitment，改核其**计划投影**与冻结 PlanBody 逐项一致
    //    （cutoff 双切点 + 执行头 + scope_kind）。任一漂移即视为计划不符。
    if (receipt.cutoff_event_seq !== body.cutoff.event_seq
      || receipt.cutoff_generation !== body.cutoff.generation) {
      fail('plan_cutoff');
    }
    if (receipt.scope_kind !== body.scope_descriptor.scope_kind) fail('plan_scope_kind');
    const head = body.expected_head || {};
    if (receipt.head_at_execution
      && (receipt.head_at_execution.generation !== head.generation
        || receipt.head_at_execution.next_event_seq !== head.next_event_seq)) {
      fail('plan_head');
    }
    // ⑥ hard/soft 语义一致：本次是 hard，回执也必须是 hard
    if (!!receipt.hard_delete !== !!body.coverage.hard_delete) fail('hard_delete_mismatch');
    // ⑦ HMAC：走权威链。evidenceBody 传 null ⇒ 回执凭自身承诺自验（DEK 状态在 ⑧⑨ 判）。
    const verified = B.verifyErasureReceipt({
      receipt, hmacKey, evidenceBody: null,
    });
    if (!verified.ok) fail('hmac_or_commitment:' + String(verified.reason || ''));
    // ⑧ evidence 状态与调用方声明的期望终态一致：
    //    · 'evidence_revoked'（DEK 已吊销场景）：回执自验 state 必须是 evidence_revoked；
    //    · 'verified'（DEK 尚未吊销、Evidence 仍可开封场景）：回执 state 必须是 verified；
    //    · 'any'（仍可开封但只求不重复签发）：state 由权威链给出，不在此卡死。
    if (expectState === 'evidence_revoked' && verified.state !== 'evidence_revoked') {
      fail('evidence_state:' + String(verified.state));
    }
    if (expectState === 'verified' && verified.state !== 'verified') {
      fail('evidence_state:' + String(verified.state));
    }
    // ⑨ Evidence DEK/密文现场与该状态相容：
    //    · evidence_revoked：DEK 必须已不在（吊销态），密文可残留或已删；
    //    · verified：DEK 必须仍在（可开封），密文必须在场；
    //    · any：不判 DEK 现场（调用方随后自行吊销），但仍拒绝"回执说的与现场相反"。
    if (expectState !== 'any') {
      const stillOpenable = evidenceStore.openEvidence(requestId);
      if (expectState === 'evidence_revoked') {
        if (stillOpenable !== null && stillOpenable !== 'revoked') {
          fail('evidence_dek_still_active');
        }
      } else if (expectState === 'verified') {
        if (stillOpenable === null) fail('evidence_dek_missing_but_state_verified');
        if (stillOpenable === 'revoked') fail('evidence_state_verified_but_dek_revoked');
      }
    }
    return receipt;
  }

  /**
   * 阶段 10：evidence_and_receipt_committed。
   * 顺序不可调换（设计 §6.5-10 / IssueErasureReceipt 注释）：
   * 终验 → 密封证据体 → HMAC 签发回执 → 回执永久落盘 → hard_delete 立即吊销证据 DEK
   * → 回执自验（初始稳定态 evidence_revoked）→ 请求 completed → 封位。
   */
  function executeEvidenceAndReceipt(ctx) {
    const { requestId, body } = ctx;
    terminalVerify(ctx);
    const evidenceStore = EvidenceStore.createEvidenceBodyStore({ dataDir, protector, now });
    const evidence = buildEvidenceBody(ctx);

    // 重放识别：证据体已密封（不可重复密封）→ 走开箱 + 回执重建路径
    const sealed = evidenceStore.openEvidence(requestId);
    let sealedRef;
    let evidenceBody = evidence;
    if (sealed === null) {
      // D3b-6-2g closeout（P0 复判）：Evidence **无法打开**（既无 DEK entry、密文也可能
      // 已被尽力删除）时，绝不重新签发。只有一份经**完整密码学核验**、绑定当前请求与
      // 计划、且终态明确为 evidence_revoked 的既有 Receipt 才允许幂等采用。
      // 判据不是"文件存在"——损坏 JSON / 他人回执 / 计划漂移 / HMAC 错 / soft 冒充
      // / 预植同名文件 / DEK 未合法吊销 全部必须拒绝并进入 recovery_required。
      const adopt = adoptableExistingReceipt({
        requestId, body, hmacKey: hmacKeyStore().loadOrCreate().key,
        evidenceStore, protector,
      });
      if (adopt) {
        sealedRef = { evidence_ref: evidenceStore.evidenceFileName(requestId), existing: true };
        evidenceBody = null;
      } else {
        sealedRef = evidenceStore.sealEvidence({ requestId, evidence });
      }
    } else if (sealed === 'revoked') {
      // hard_delete 已吊销 DEK：证据密文不可开封，回执只凭自身承诺自验（稳定终态）
      sealedRef = { evidence_ref: evidenceStore.evidenceFileName(requestId), existing: true };
      evidenceBody = null;
    } else {
      sealedRef = { evidence_ref: evidenceStore.evidenceFileName(requestId), existing: true };
      evidenceBody = sealed;
    }

    const hmacStore = hmacKeyStore();
    const { key, keyRecord } = hmacStore.loadOrCreate();
    const backups = body.stage_results.backups_settled;
    const archives = body.stage_results.archives_settled;
    const quarantine = body.stage_results.quarantine_cleaned;

    let receiptRef = null;
    let receiptId = null;
    let hmacKeyId = keyRecord.key_id;
    if (evidenceBody !== null) {
      // D3b-6-2i（D3-A 崩溃窗实证）：Evidence 仍可开封时（reseal 前崩溃后 resume），
      // 若无条件 issueErasureReceipt + writeReceipt，由于回执 id 是随机 UUID
      // （issueErasureReceipt L303），每次都产生**新文件名**，绕过 writeReceipt 的
      // 同名内容保护 ⇒ 崩溃后 resume 产生第二份永久 Receipt（D3-A2 实测 2 份）。
      // 正确行为：签发前先查本请求是否已有合法回执；有则经 adoptableExistingReceipt
      // 核验后采用（evidenceBody 可开封时同样适用），无则签发一次。
      // 此处 expectedEvidenceState='any'：调用方只求"不重复签发"，DEK 状态随后
      // 由下方 revokeEvidence 收敛，不在采用判据里卡死。
      const existing = adoptableExistingReceipt({
        requestId, body, hmacKey: key, evidenceStore, protector,
        expectedEvidenceState: 'any',
      });
      if (existing) {
        receiptRef = existing.id;
        receiptId = existing.id;
        evidenceBody = null; // 采用既有回执 ⇒ 不重新签发，evidence 状态按 revoked 走
      } else {
        const issued = B.issueErasureReceipt({
          erasure_request_id: requestId,
          scope_kind: body.scope_descriptor.scope_kind,
          scopeDescriptor: body.scope_descriptor,
          cutoff_event_seq: body.cutoff.event_seq,
          cutoff_generation: body.cutoff.generation,
          head_at_execution: body.expected_head,
          hard_delete: !!body.coverage.hard_delete,
          groups: buildGroupOutcomes(ctx),
          evidence_ref: sealedRef.evidence_ref,
          evidence: evidenceBody,
          legacy_archive_status: archiveStatusPair(archives),
          backup_status: {
            active_remaining: backups.active_remaining,
            revoked_count: backups.revoked_count,
            plaintext_deleted_count: backups.plaintext_deleted_count,
          },
          key,
          keyRecord,
          now,
        });
        const written = ReceiptStore.writeReceipt(dataDir, issued.receipt);
        receiptRef = written.receipt_id;
        receiptId = written.receipt_id;
      }
    } else {
      // Evidence 不可开封：只允许采用经完整核验的本请求 hard 回执。
      // 判据与 sealed===null 分支**共用同一函数**，避免两处判据分叉。
      const adopt = adoptableExistingReceipt({
        requestId, body, hmacKey: key, evidenceStore, protector,
      });
      if (!adopt) {
        throw coordinatorError(
          'ERR_ERASURE_RECOVERY',
          '证据 DEK 已吊销但无可采用的合法回执：稳定态被破坏，拒绝收口',
        );
      }
      receiptRef = adopt.id;
      receiptId = adopt.id;
    }

    // hard_delete：回执已永久落盘 → 立即吊销证据 DEK（尽力物理删除密文残件）
    let evidenceDekRevoked = false;
    if (body.coverage.hard_delete) {
      evidenceStore.revokeEvidence(requestId);
      evidenceDekRevoked = true;
    }

    // 回执自验：HMAC + scope/evidence 承诺（hard_delete 期望稳定态 evidence_revoked）
    const storedReceipt = ReceiptStore.readReceipt(dataDir, receiptRef);
    const verified = B.verifyErasureReceipt({
      receipt: storedReceipt,
      hmacKey: key,
      evidenceBody: body.coverage.hard_delete ? 'revoked' : evidenceBody,
    });
    if (!verified.ok) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '回执自验失败：' + verified.reason);
    }

    // 请求收口（终态 +1 版本；治理关联体 subject_ref 已由自清理抹除）
    const versionBeforeClose = ctx.version;
    const req = readRequest(requestId);
    if (req.request_status !== 'completed') {
      const token = issueStageToken(ctx, 'updateErasureRequest');
      storage.updateErasureRequestStatus({
        erasure_request_id: requestId,
        expected_execution_version: ctx.version,
        transition: {
          kind: 'complete_with_receipt',
          receipt_ref: receiptRef,
          evidence_ref: sealedRef.evidence_ref,
        },
        audit_event_id: body.preallocated_events.request_completed_event_id,
        now: now(),
        randomUuid,
      }, token);
      ctx.version = readRequest(requestId).execution_version;
    }

    const result = {
      completed_at: now(),
      receipt_id: receiptId,
      receipt_ref: receiptRef,
      evidence_ref: sealedRef.evidence_ref,
      evidence_dek_revoked: evidenceDekRevoked,
      hmac_key_id: hmacKeyId,
    };
    const resealed = resealStage(ctx, 'evidence_and_receipt_committed', result);
    advanceCommittedStage(ctx, 'evidence_and_receipt_committed', 'journal_committed', resealed, {
      fromVersion: versionBeforeClose,
    });
    return { stage: 'evidence_and_receipt_committed', result };
  }

  /** 回执 groups 字段：逐目标组给结论（枚举 + 计数，不出现任何目标身份） */
  function buildGroupOutcomes(ctx) {
    const { body } = ctx;
    const authGroup = findTargetGroup(body.target_groups, 'authoritative_business_content');
    const eventGroup = findTargetGroup(body.target_groups, 'event_content');
    const archives = body.stage_results.archives_settled;
    const archiveKind = archives.archive_group === 'absent'
      ? 'out_of_scope_by_kinds'
      : (archives.per_purpose.every((p) => p.kind === 'revoke_whole')
        ? 'revoked'
        : (archives.per_purpose.some((p) => p.kind === 'reseed_filtered') ? 'reseeded' : 'cleaned'));
    return [
      {
        group: 'authoritative_business_content',
        kind: 'growth_object+content_body',
        result: authGroup.object_ids.length === 0 ? 'already_empty' : 'cleaned',
        counts: {
          objects: authGroup.object_ids.length,
          references: (authGroup.unlink_instructions || []).length,
        },
      },
      {
        group: 'event_content',
        kind: 'event_content_bodies+event_derived_payloads',
        result: eventGroup.event_ids.length === 0 ? 'already_empty' : 'cleaned',
        counts: { bodies: eventGroup.event_ids.length },
      },
      {
        group: 'command_idempotency',
        kind: 'command_keys',
        // 命令墓碑是"曾执行过"的最小无语义残留：保留墓碑、抹掉载荷
        result: authGroup.command_keys.length === 0 ? 'already_empty' : 'retained_minimal',
        counts: { commands: authGroup.command_keys.length },
        retained_reason: authGroup.command_keys.length === 0 ? undefined : 'minimal_command_tombstone',
      },
      {
        group: 'copies',
        kind: 'backups+archives+quarantine',
        result: archiveKind,
        counts: {
          backups: body.stage_results.backups_settled.revoked_count,
          archives: (archives && archives.per_purpose ? archives.per_purpose.length : 0),
        },
      },
    ];
  }

  /**
   * 阶段 11：journal_committed —— 收敛。
   * 重验（应擦尽 + 凭证可验 + 四路径不复活）→ 吊销 PlanBody DEK → 尽力物理删除密文
   * → 删除 journal → 收敛解锁（completed+recovery_required 一律保持维护锁）。
   * 收敛可重入：任何一步失败都不解锁，下次 runNextStage 从同一位置续跑。
   */
  function executeJournalCommitted(ctx) {
    const { requestId, body } = ctx;
    // 1) 重验。convergenceOnly（重启后续跑，PlanBody 已被吊销）不再有阶段证据，
    //    但**副本活体终验不能省**：哨兵携带三组终态承诺，恢复后据此重新核 backup/archive/
    //    quarantine 的正式态。上一版在这里整段跳过，"首次终验通过 → 清理失败 → 破坏正式
    //    副本 → 重启"畅通无阻。
    if (!ctx.convergenceOnly) {
      terminalVerify(ctx);
    } else if (ctx.sentinel) {
      verifyCopyGroupsLive(ctx.sentinel.copy_groups);
      // D3b-6-5b hardening P0-2：收尾重启时 PlanBody 可能已不可开封，缓存终态
      // 只能来自哨兵承诺——必须重读现场并**比对终态 commitment**，
      // 不得只看 `ok=true`（那无法证明"终态就是封位时那个终态"）。
      if (typeof deps.verifyCacheKindLive !== 'function') {
        throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛重验：缺缓存活体验证器');
      }
      for (const entry of ctx.sentinel.cache_terminal) {
        if (entry.evidence_gap) continue; // gap 类无现场可验（已由 Schema 保证形状）
        const v = deps.verifyCacheKindLive(entry.kind);
        if (!v || v.ok !== true) {
          throw coordinatorError('ERR_ERASURE_RECOVERY',
            '收敛重验：缓存类别 ' + entry.kind + ' 现场非空（'
            + (v && v.reason ? v.reason : 'unknown') + '）');
        }
        // 终态承诺比对：verifier 必须回报与哨兵一致的 after commitment
        if (typeof v.after_commitment === 'string'
          && v.after_commitment !== entry.after_commitment) {
          throw coordinatorError('ERR_ERASURE_RECOVERY',
            '收敛重验：缓存类别 ' + entry.kind + ' 终态承诺与哨兵不符');
        }
        if (typeof v.after_commitment !== 'string'
          && entry.after_commitment !== null) {
          throw coordinatorError('ERR_ERASURE_RECOVERY',
            '收敛重验：缓存类别 ' + entry.kind + ' 未能回报终态承诺，无法与哨兵比对');
        }
      }
      // D3b-6-5 P0-1（复判修正）：重启收敛路径也必须活体重验 workspace 现场。
      // 与缓存组同构：PlanBody 已不可开封时，终态只能来自哨兵承诺——重读现场并核对。
      if (typeof deps.verifyWorkspaceContentLive !== 'function') {
        throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛重验：缺 workspace 活体验证器');
      }
      const wsSentinel = Array.isArray(ctx.sentinel.workspace_terminal)
        ? ctx.sentinel.workspace_terminal : [];
      for (const entry of wsSentinel) {
        const v = deps.verifyWorkspaceContentLive(entry);
        if (!v || v.ok !== true) {
          throw coordinatorError('ERR_ERASURE_RECOVERY',
            '收敛重验：workspace 现场非空（'
            + (v && v.reason ? v.reason : 'unknown') + '），拒绝解锁');
        }
      }
    }
    const hmacStore = hmacKeyStoreForVerify();
    const { key } = hmacStore.loadExisting();
    const req = readRequest(requestId);
    const receiptId = req.receipt_ref;
    if (!receiptId) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛重验：请求无 receipt_ref，completed 不可信');
    }
    const stored = ReceiptStore.readReceipt(dataDir, receiptId);
    if (!stored) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛重验：回执文件缺失，completed 不可信');
    }
    const evidenceStore = EvidenceStore.createEvidenceBodyStore({ dataDir, protector, now });
    const opened = evidenceStore.openEvidence(requestId);
    const verified = B.verifyErasureReceipt({
      receipt: stored,
      hmacKey: key,
      evidenceBody: opened === null ? null : opened,
    });
    if (!verified.ok) {
      throw coordinatorError('ERR_ERASURE_RECOVERY', '收敛重验：回执不可验（' + verified.reason + '）');
    }
    // 2) 封位阶段结果（收敛诊断先记账，再物理清理）
    if (ctx.convergenceOnly) {
      // 阶段位图早已全封位：只剩物理收尾，不重密封、不重签阶段
      finishPhysicalConvergence(ctx);
      if (!convergenceArtifactsGone()) {
        const stuck = [];
        if (fs.existsSync(path.join(dataDir, Journal.JOURNAL_FILE))) stuck.push('erasure-journal.json');
        if (existsConvergeSentinelFile()) stuck.push(CONVERGE_SENTINEL);
        for (const f of [PBS.SLOT_A, PBS.SLOT_B]) {
          if (fs.existsSync(path.join(dataDir, f))) stuck.push(f);
        }
        markRecoveryRequired(ctx, 'convergence_cleanup_incomplete:' + stuck.join('+'));
        return {
          stage: 'journal_committed', done: false, recovery_required: true,
          reason: '收敛清理未完成（仍在场：' + stuck.join('、') + '），维护锁保持',
          result: {
            completed_at: now(), reverify_passed: true, plan_body_dek_revoked: true,
            journal_deleted: !fs.existsSync(path.join(dataDir, Journal.JOURNAL_FILE)),
            plan_body_deleted: planBodyDeletedNow(),
            sentinel_deleted: !existsConvergeSentinelFile(),
            maintenance_released: false,
          },
        };
      }
      // 之前标过 recovery_required 的：收尾成功即清标记，再解锁
      const reqBefore = readRequest(requestId);
      if (reqBefore.execution_state === 'recovery_required') clearRecovery(ctx);
      storage.releaseConvergedErasureMaintenance(ctx.lease, { converged_at: now() });
      live.delete(requestId);
      releaseGate(defaultGateHandle, requestId);
      return {
        stage: 'journal_committed',
        result: {
          completed_at: now(),
          reverify_passed: true,
          plan_body_dek_revoked: true,
          journal_deleted: true,
          plan_body_deleted: true,
          sentinel_deleted: true,
          maintenance_released: true,
        },
        done: true,
        request_status: readRequest(requestId).request_status,
      };
    }
    const result = {
      completed_at: now(),
      reverify_passed: true,
      plan_body_dek_revoked: false,
      journal_deleted: false,
      plan_body_deleted: false,
      maintenance_released: false,
    };
    const resealed = resealStage(ctx, 'journal_committed', result);
    advanceCommittedStage(ctx, 'journal_committed', 'journal_committed', resealed);
    ctx.slot = resealed.slot;
    ctx.commitment = resealed.commitment;
    ctx.body = resealed.body;

    // 3) 物理收敛：哨兵 → DEK 吊销 → 双槽删除 → journal → 哨兵
    //    哨兵先写：它是"只剩收尾"的唯一凭据，必须早于任何破坏性动作；
    //    哨兵最后删：journal 删成功后才失去意义（删失败则保留以便重启续跑）。
    writeConvergeSentinel(requestId, ctx, now());
    planBodyStore.revokeKeyEntry(requestId);

    // 3b) **缺件核验**（D3b-4 hardening P0-1）：删除调用返回什么都不算证据，
    //     只有"双槽与 journal 在文件系统上确已不存在"才算收敛完成。
    //     任一件仍在 → 不解锁、不报 done，把请求标 recovery_required 并保持维护锁，
    //     下次 runNextStage 从同一位置续跑（收敛可重入）。
    const journalDeleted = finishPhysicalConvergence(ctx, resealed.slot);
    const planBodyDeleted = planBodyDeletedNow();
    const sentinelDeleted = !existsConvergeSentinelFile();
    if (!journalDeleted || !planBodyDeleted || !sentinelDeleted) {
      const stuck = [];
      if (!journalDeleted) stuck.push('erasure-journal.json');
      if (!sentinelDeleted) stuck.push(CONVERGE_SENTINEL);
      for (const f of [PBS.SLOT_A, PBS.SLOT_B]) {
        if (fs.existsSync(path.join(dataDir, f))) stuck.push(f);
      }
      markRecoveryRequired(ctx, 'convergence_cleanup_incomplete:' + stuck.join('+'));
      return {
        stage: 'journal_committed',
        result: {
          completed_at: now(),
          reverify_passed: true,
          plan_body_dek_revoked: true,
          journal_deleted: journalDeleted,
          plan_body_deleted: planBodyDeleted,
          sentinel_deleted: sentinelDeleted,
          maintenance_released: false,
        },
        done: false,
        recovery_required: true,
        reason: '收敛清理未完成（仍在场：' + stuck.join('、') + '），维护锁保持',
      };
    }

    // 4) 解锁（存储端三条硬门：committed/journal_committed + 请求终态 + 非 recovery）
    storage.releaseConvergedErasureMaintenance(ctx.lease, { converged_at: now() });
    const ex = live.get(requestId);
    const handle = (ex && ex.gateHandle) || defaultGateHandle;
    live.delete(requestId);
    releaseGate(handle, requestId);
    return {
      stage: 'journal_committed',
      result: {
        completed_at: now(),
        reverify_passed: true,
        plan_body_dek_revoked: true,
        journal_deleted: true,
        plan_body_deleted: true,
        sentinel_deleted: true,
        maintenance_released: true,
      },
      done: true,
    };
  }

  /** 清 recovery_required（收敛成功后；同样伴随版本 +1，需同步绑定 L2） */
  function clearRecovery(ctx) {
    const versionBefore = ctx.version;
    const token = issueStageToken(ctx, 'updateErasureRequest');
    storage.updateErasureRequestStatus({
      erasure_request_id: ctx.requestId,
      expected_execution_version: ctx.version,
      transition: { kind: 'clear_recovery' },
      audit_event_id: null,
      now: now(),
      randomUuid,
    }, token);
    ctx.version = readRequest(ctx.requestId).execution_version;
    storage.advanceErasureMaintenance(ctx.lease, {
      requestId: ctx.requestId, phase: 'committed', currentStage: ctx.currentStage,
      planBodyCommitment: ctx.commitment, activeSlot: ctx.slot,
      executionPlanCommitment: ctx.executionPlanCommitment || ctx.commitment || '',
      executionVersion: versionBefore,
      authority: ctx.authority,
    }, { executionVersion: ctx.version });
  }

  /**
   * 标 recovery_required（committed 期合法转移：无治理事件、仅版本 +1）。
   * 用于"动作已提交但收敛未完成"的现场——请求保持 completed/与现场一致，
   * 维护锁不解除，等待续跑；**绝不**把已有 Receipt 改成 failed。
   */
  function markRecoveryRequired(ctx, note) {
    const req = readRequest(ctx.requestId);
    if (req.execution_state === 'recovery_required') return;
    const versionBefore = ctx.version;
    // 刻意不写哨兵：set_recovery 版本中立（立法事实见 CONVERGE_OPTIONAL_KEYS 处注释），
    // 哨兵封印版本保持有效；在这里改写哨兵反而会制造跨文件崩溃窗。
    const token = issueStageToken(ctx, 'updateErasureRequest');
    storage.updateErasureRequestStatus({
      erasure_request_id: ctx.requestId,
      expected_execution_version: ctx.version,
      transition: { kind: 'set_recovery' },
      audit_event_id: null,
      now: now(),
      randomUuid,
    }, token);
    ctx.version = readRequest(ctx.requestId).execution_version;
    // 绑定 L2 必须跟上请求版本，否则下一次持票调用会与请求脱节
    storage.advanceErasureMaintenance(ctx.lease, {
      requestId: ctx.requestId, phase: 'committed', currentStage: ctx.currentStage,
      planBodyCommitment: ctx.commitment, activeSlot: ctx.slot,
      executionPlanCommitment: (ctx.executionPlanCommitment
        || (ctx.body && ctx.body.execution_plan_commitment)
        || ctx.commitment) || '',
      executionVersion: versionBefore,
      authority: ctx.authority || (ctx.body ? authorityFromBody(ctx.body) : EMPTY_AUTHORITY),
    }, { executionVersion: ctx.version });
    void note;
  }

  /**
   * 执行下一阶段（按当前 phase/位图自动判别）。每阶段"重放识别 → 动作 → 账实核对 → 重密封"。
   * @returns {{stage:string, result:object, done?:boolean}}
   */
  function runNextStage(requestId) {
    const ctx = loadExecution(requestId);
    if (ctx.phase === 'prepared') return executeBusiness(ctx);
    if (ctx.phase === 'committing') {
      // caches 封位后位图已无待办阶段 → journal 翻 committed 并立即进入副本组第一阶段
      if (ctx.currentStage === null) {
        enterCommittedPhase(ctx);
        return executeBackups(ctx);
      }
      switch (ctx.currentStage) {
        case 'business_erased': return executeBusiness(ctx);
        case 'events_redacted': return executeEvents(ctx);
        case 'commands_tombstoned': return executeCommands(ctx);
        case 'caches_and_derivatives_cleared': return executeCaches(ctx);
        default:
          throw coordinatorError('ERR_ERASURE_PHASE', '无可执行的下一阶段：' + ctx.currentStage);
      }
    }
    switch (ctx.currentStage) {
      case 'backups_settled': return executeBackups(ctx);
      case 'archives_settled': return executeArchives(ctx);
      case 'quarantine_cleaned': return executeQuarantine(ctx);
      case 'governance_self_cleaned': return executeGovernanceSelfClean(ctx);
      case 'evidence_and_receipt_committed': return executeEvidenceAndReceipt(ctx);
      case 'journal_committed': return executeJournalCommitted(ctx);
      default:
        throw coordinatorError('ERR_ERASURE_PHASE', '无可执行的下一阶段：' + ctx.currentStage);
    }
  }

  /**
   * D3b-6-3：只读执行预览（零写入、不触维护门）。
   * 复用 buildFrozenPlan（同一冻结/漂移判据——预览与 prepare 看到同一计划）派生：
   *  - identity：预览引用绑定身份（request/execution_version/scope/hard_delete/
   *    矩阵版本/**preview_commitment**）；
   *  - capability：hard 时附 13 组真实能力报告 + 平台外部残留在界声明（软擦除为 null）。
   *
   * **previewRef 绑定的是 preview_commitment，不是 execution_plan_commitment**
   * （D3b-6-3 P0 修复）：buildFrozenPlan 会在构造计划时生成随机执行身份
   * （erasure_credential_id / redaction_batch_ids / preallocated_events /
   * governance_self_cleanup_event_ids），这些进入 execution 承诺 ⇒ 同一现场两次
   * 预览得到不同承诺 ⇒ execute 重算必然不匹配 ⇒ 产品确认链恒 PREVIEW_STALE。
   * preview 承诺只覆盖源事实（见 kernel computeErasurePreviewCommitment 的逐项分类），
   * 因此对同一现场稳定；execution 承诺仍完整覆盖含生成身份的计划，二者分工不变。
   *
   * 本函数**只读**：不创建 journal / 槽 / DEK / HMAC key，不改业务文件，不形成
   * 持久冻结现场——预览是"看一眼将要做什么"，冻结发生在 prepare。
   */
  function previewExecution(requestId, options) {
    const req = readRequest(requestId);
    if (req.request_status !== 'recorded' && req.request_status !== 'withdrawn') {
      // processing/终态：预览仅对可新开执行的请求有意义；恢复语义走 status/execute 分流
      throw coordinatorError(
        'ERR_ERASURE_PHASE',
        '预览仅对 recorded/withdrawn 请求可用，当前 ' + req.request_status,
      );
    }
    const frozen = buildFrozenPlan(req, options);
    const { body, executionCommitment, previewCommitment } = frozen;
    const identity = {
      request_id: req.id,
      execution_version: req.execution_version,
      scope_kind: req.scope_kind,
      hard_delete: req.hard_delete === true,
      matrix_version: body.coverage.coverage_matrix_version,
      preview_commitment: previewCommitment,
    };
    let capability = null;
    if (body.coverage.hard_delete) {
      const planWithCommitment = Object.assign({}, body, {
        execution_plan_commitment: executionCommitment,
      });
      const decl = B.buildPlatformExternalResidueDeclaration();
      capability = {
        groups: buildHardDeleteCapabilityReport(deps, planWithCommitment).groups,
        external_residue: decl,
      };
    }
    return { identity, capability };
  }

  return Object.freeze({
    prepare,
    abort,
    reconfirm,
    resume,
    runNextStage,
    previewExecution,
  });
}

module.exports = {
  createErasureCoordinator,
};
