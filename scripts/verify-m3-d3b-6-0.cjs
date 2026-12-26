'use strict';
/**
 * M3·D3b-6-0 验收：hard_delete 能力报告纯函数层（设计 v0.1 §1.3 / §2 / §5 D3b-6-0）。
 *
 * 本片只做 kernel 纯函数层：把"我有哪些可控副本组"从**声明式自证**升级为
 * **逐组适配器证据报告**。硬边界（一片一验收）：
 *   - 不接生产：coordinator 仍在 prepare 里手写 availableGroups 两组（断言它没被本片改动）；
 *   - 不解封：main 的 ERR_ERASURE_HARD_DELETE_BLOCKED 恒拒分支原样在位；
 *   - 不新增 IPC/preload/renderer 写通道（erasure 桥仍只有 D3b-5 的五通道）；
 *   - 不动 HARD_DELETE_REQUIRED_GROUPS 的 13 组清单（不增不减组）。
 *
 * 覆盖（全部隔离 tmp / 纯 node，不触网、不起 Electron）：
 *  A 报告严格 Schema：未知字段/非布尔/坏证据码/未知组名一律拒绝（经 bundle 真实执行）；
 *  B 十三组完备性硬门：缺组、重复组、未知组、缺 adapter 冒充为空、缺 verifier 全部拒；
 *  C 五项自洽：宣称完整但有缺失项、或五项全真但挂缺失码 → 拒绝；
 *  D 外部残留静态声明：缺失/矩阵版本漂移拒绝；空枚举=已证明无写入点；非空不阻断但不入组；
 *  E 计划定位符绑定：数组空=已证明为空，字段缺失=未绑定；13 组都有绑定字段与阶段复核点；
 *  F 平台事实表：当前恰好缺 workspace_content 与 erasure_maintenance（可枚举，不等于"为空"）；
 *  G 生产未接线静态门：coordinator 仍手写两组、main 恒拒分支仍在、bundle 零写入；
 *  H 行尾/BOM：新增 kernel TS 文件纯 LF、无 BOM。
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

const FIXED_NOW = '2026-10-09T08:00:00.000Z';
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrowCode(fn, code, part) {
  try { fn(); } catch (e) {
    if (e.code !== code) {
      throw new Error('期望 ' + code + '，得到 ' + e.code + ': ' + e.message);
    }
    if (part && !String(e.message).includes(part)) {
      throw new Error('错误文案缺少 "' + part + '"：' + e.message);
    }
    return e;
  }
  throw new Error('应抛 ' + code + ' 但未抛');
}

const REQUIRED = B.HARD_DELETE_REQUIRED_GROUPS;
const V = B.EXTERNAL_RESIDUE_MATRIX_VERSION;
const GROUP_UNAVAILABLE = 'ERR_ERASURE_GROUP_UNAVAILABLE';

function entry(group, over) {
  const o = over || {};
  const complete = o.scanner_present !== false && o.executor_present !== false
    && o.verifier_present !== false && o.plan_bound !== false;
  return {
    group,
    scanner_present: o.scanner_present === undefined ? true : o.scanner_present,
    executor_present: o.executor_present === undefined ? true : o.executor_present,
    verifier_present: o.verifier_present === undefined ? true : o.verifier_present,
    plan_bound: o.plan_bound === undefined ? true : o.plan_bound,
    evidence_code: o.evidence_code || (complete ? 'adapters_complete' : 'scanner_missing'),
  };
}

/** 全 13 组可用报告；downgrade 把指定组降级为缺项（并钉住对应证据码）。
 *
 * D3b-6-5c：非副本组 `erasure_maintenance` **不走"四项全真 + adapters_complete"
 * 默认形态**——三项 false 是该组语义事实，挂 adapters_complete 即伪造（收紧后
 * fail-closed）。该组默认形态 = 三项 false + plan_bound 真 + 专属码（判据成立）。 */
function fullReport(downgrade) {
  const d = downgrade || {};
  return {
    groups: REQUIRED.map((g) => {
      if (B.isHardDeleteNonCopyGroup(g)) {
        // 专属码形态（判据成立）；downgrade 指定 not_implemented 时降级为不可用
        if (d[g] === 'not_implemented') {
          return entry(g, {
            scanner_present: false, executor_present: false, verifier_present: false,
            plan_bound: false, evidence_code: 'not_implemented',
          });
        }
        return {
          group: g,
          scanner_present: false, executor_present: false, verifier_present: false,
          plan_bound: true, evidence_code: 'non_copy_group_bound',
        };
      }
      const code = d[g];
      if (!code) return entry(g);
      return entry(g, {
        scanner_present: code === 'scanner_missing' ? false : true,
        executor_present: code === 'executor_missing' ? false : true,
        verifier_present: code === 'verifier_missing' ? false : true,
        plan_bound: code === 'plan_binding_missing' ? false : true,
        evidence_code: code,
      });
    }),
  };
}

const DECL = { connector_write_points: [], coverage_matrix_version: V };
/** 统一入口：decl 为 undefined 时用合法声明；显式传 null 表示"未提供"（必须被拒） */
const AVAIL = (report, decl) => B.buildHardDeleteAvailableGroups({
  report, coverageMatrixVersion: V, externalResidue: decl === undefined ? DECL : decl,
});

/* ───────────────────────── A. 报告严格 Schema ───────────────────────── */

function testReportSchema() {
  const alone = B.HardDeleteGroupCapabilitySchema.safeParse(entry('quarantine'));
  ok('A1 合法单组五项全真 + adapters_complete 通过', alone.success === true);

  const unknownField = B.HardDeleteGroupCapabilitySchema.safeParse({
    ...entry('quarantine'), quarantine_id: 'x',
  });
  ok('A2 未知字段（含目标身份）拒绝', unknownField.success === false);

  ok('A3 非布尔字段拒绝（字符串 "yes" 不冒充 true）',
    B.HardDeleteGroupCapabilitySchema.safeParse({ ...entry('quarantine'), scanner_present: 'yes' }).success === false);

  ok('A4 坏证据码拒绝',
    B.HardDeleteGroupCapabilitySchema.safeParse({ ...entry('quarantine'), evidence_code: 'probably_fine' }).success === false);

  ok('A5 空组名 / 超长组名拒绝',
    B.HardDeleteGroupCapabilitySchema.safeParse(entry('')).success === false
    && B.HardDeleteGroupCapabilitySchema.safeParse(entry('g'.repeat(65))).success === false);

  const codes = [...B.HardDeleteGroupEvidenceCodeEnum.options].sort();
  // D3b-6-5c：non_copy_group_bound；D3b-6-5b-2：mixed_materialized_and_not_materialized
  // （混合态覆盖完成，不得谎报 adapters_complete）。枚举由七项变八项。
  ok('A6 证据码枚举恰好八项且封闭', codes.join(',') ===
    'adapters_complete,executor_missing,mixed_materialized_and_not_materialized,non_copy_group_bound,not_implemented,plan_binding_missing,scanner_missing,verifier_missing',
  codes.join(','));

  // 整份报告：严禁把对象 ID / 命令键 / 路径塞进报告
  const withIdentity = B.HardDeleteCapabilityReportSchema.safeParse({
    groups: fullReport().groups.map((g) => ({ ...g, object_ids: ['00000000-0000-4000-8000-000000000000'] })),
  });
  ok('A7 整份报告 strict：任何附加字段（含目标身份）拒绝', withIdentity.success === false);
}

/* ───────────────────────── B. 十三组完备性硬门 ───────────────────────── */

function testCompletenessGate() {
  ok('B0 报告组序与 kernel 权威表同源同序（不得复制第二份清单）',
    JSON.stringify(B.HARD_DELETE_REPORT_GROUP_ORDER) === JSON.stringify([...REQUIRED]));

  const full = AVAIL(fullReport());
  ok('B1 13 组齐全且五项全真 → availableGroups 恰为全集',
    full.availableGroups.size === REQUIRED.length
    && REQUIRED.every((g) => full.availableGroups.has(g)),
    String(full.availableGroups.size));

  ok('B2 availableGroups 通过既有 validateHardDeleteGroupCoverage 硬门（不复制清单语义）',
    (() => {
      try {
        B.validateHardDeleteGroupCoverage({ hardDelete: true, availableGroups: full.availableGroups });
        return true;
      } catch { return false; }
    })());

  // B3 缺一组：直接复用 fullReport 后剔除末组（quarantine），
  // 避免用 entry() 把非副本组伪造成四项全真（收紧后会被先拒）。
  const twelve = { groups: fullReport().groups.filter((g) => g.group !== REQUIRED[12]) };
  expectThrowCode(() => AVAIL(twelve), GROUP_UNAVAILABLE, REQUIRED[12]);
  ok('B3 缺一组（12 组）→ 拒绝并点名缺组', true);

  const dup = { groups: [...fullReport().groups, entry(REQUIRED[0])] };
  expectThrowCode(() => AVAIL(dup), GROUP_UNAVAILABLE, '重复组');
  ok('B4 重复组 → 拒绝（不得用重复条目凑数）', true);

  const unknown = { groups: [...fullReport().groups, entry('mystery_group')] };
  expectThrowCode(() => AVAIL(unknown), GROUP_UNAVAILABLE, '未知组');
  ok('B5 未知组 → 拒绝（不得静默忽略）', true);

  const residueAsGroup = { groups: [...fullReport().groups, entry('external_residue')] };
  expectThrowCode(() => AVAIL(residueAsGroup), GROUP_UNAVAILABLE, '未知组');
  ok('B6 external_residue 冒充可删除组 → 拒绝（它只是边界声明）', true);

  const noVerifier = fullReport({ event_content: 'verifier_missing' });
  expectThrowCode(() => AVAIL(noVerifier), GROUP_UNAVAILABLE, 'event_content=verifier_missing');
  ok('B7 只有 scanner+executor 缺 verifier → 拒绝并点名', true);

  const noPlanBinding = fullReport({ backup_and_recovery: 'plan_binding_missing' });
  const e = expectThrowCode(() => AVAIL(noPlanBinding), GROUP_UNAVAILABLE, 'backup_and_recovery=plan_binding_missing');
  ok('B8 缺 adapter 冒充"该组已为空"（plan_bound=false）→ 拒绝', true);
  void e;
}

/* ───────────────────────── C. 五项自洽门 ───────────────────────── */

function testSelfConsistency() {
  // 五项全真却挂 scanner_missing
  const liar = {
    groups: REQUIRED.map((g) => (g === REQUIRED[0]
      ? entry(g, { evidence_code: 'scanner_missing' })
      : entry(g))),
  };
  expectThrowCode(() => AVAIL(liar), GROUP_UNAVAILABLE, '自相矛盾');
  ok('C1 五项全真但证据码挂缺失码 → 拒绝（自相矛盾）', true);

  // 布尔缺项却宣称 adapters_complete
  const liar2 = {
    groups: REQUIRED.map((g) => (g === REQUIRED[1]
      ? { ...entry(g, { verifier_present: false }), evidence_code: 'adapters_complete' }
      : entry(g))),
  };
  expectThrowCode(() => AVAIL(liar2), GROUP_UNAVAILABLE, '自相矛盾');
  ok('C2 有缺失项但证据码写 adapters_complete → 拒绝（自相矛盾）', true);
}

/* ───────────────────────── D. 外部残留静态声明（Q4） ───────────────────────── */

function testExternalResidue() {
  expectThrowCode(() => AVAIL(fullReport(), null), GROUP_UNAVAILABLE, '外部残留声明缺失或非法');
  ok('D1 声明缺失 → 拒绝（不得以未提供当作无残留）', true);

  expectThrowCode(() => B.buildHardDeleteAvailableGroups({
    report: fullReport(),
    coverageMatrixVersion: 'gp-erasure-coverage-v2',
    externalResidue: { connector_write_points: [], coverage_matrix_version: V },
  }), GROUP_UNAVAILABLE, '矩阵版本与本次请求不一致');
  ok('D2 矩阵版本漂移 → 拒绝（防新增连接器绕过矩阵提升）', true);

  const proven = AVAIL(fullReport());
  ok('D3 空枚举 = 静态证明无写入点', proven.externalResidueProvenAbsent === true);

  const withConnectorRejected = expectThrowCode(() => AVAIL(fullReport(), {
    connector_write_points: ['connector:cloud-sync'], coverage_matrix_version: V,
  }), GROUP_UNAVAILABLE, '生产无外部持久化写入点');
  ok('D4 v1 非空连接器 → 拒绝（新增连接器须先提升矩阵，P0-3）',
    withConnectorRejected.message.indexOf('须先提升覆盖矩阵版本') >= 0);

  ok('D5 声明严格 Schema：未知字段 / 超长条目拒绝',
    B.ExternalResidueDeclarationSchema.safeParse({ ...DECL, note: 'extra' }).success === false
    && B.ExternalResidueDeclarationSchema.safeParse({
      connector_write_points: ['x'.repeat(129)], coverage_matrix_version: V,
    }).success === false);
}

/* ───────────────── E. 计划定位符绑定（逐组严格判定） ───────────────── */

function testPlanBinding() {
  const authEntry = (over) => Object.assign({
    group: 'authoritative_business_content', kinds: ['growth_object'],
    object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
    draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
  }, over);
  const eventEntry = () => ({
    group: 'event_content', kinds: ['event_content_bodies'], object_ids: [],
    expected_count: 0, event_ids: [], command_keys: [], draft_ids: [],
    unlink_instructions: [], proposal_ids: [], reminder_keys: [],
  });

  // P0-1 反例①：空总数组不得同时证明四个组为空
  const emptyGroups = { target_groups: [], business_plan_commitment: 'c'.repeat(64) };
  ok('E1 target_groups=[] 不证明 workspace/candidate/ledger/derived',
    B.isGroupPlanBound('workspace_content', emptyGroups) === false
    && B.isGroupPlanBound('candidate_domain', emptyGroups) === false
    && B.isGroupPlanBound('idempotency_and_execution_ledger', emptyGroups) === false
    && B.isGroupPlanBound('workspace_derived', emptyGroups) === false);

  // P0-1 反例②：只有 authoritative/event 条目不证明 workspace
  const twoGroups = {
    target_groups: [authEntry(), eventEntry()],
    business_plan_commitment: 'c'.repeat(64),
    redaction_batch_ids: [],
  };
  ok('E2 只有 authoritative/event 条目不证明 workspace',
    B.isGroupPlanBound('authoritative_business_content', twoGroups) === true
    && B.isGroupPlanBound('event_content', twoGroups) === true
    && B.isGroupPlanBound('workspace_content', twoGroups) === false);

  // P0-1 反例③：stage_results 已退出 prepare 期证据；本层无该字段
  const noStageResults = { target_groups: [], execution_plan_commitment: 'c'.repeat(64) };
  ok('E3 stage_results={} 不证明 cache/maintenance（该字段已退出证据面）',
    B.isGroupPlanBound('derived_index_and_cache', noStageResults) === false
    && !('stage_results' in noStageResults));

  // 三组各核 authoritative 条目自己的键：缺键 ⇒ 整条非法 ⇒ 三组同时未绑定；
  // 键齐全（值为空数组）⇒ 三组都判"已证明为空"。
  const authNoProposal = {
    group: 'authoritative_business_content', kinds: ['growth_object'],
    object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
    draft_ids: [], unlink_instructions: [], reminder_keys: [], // 无 proposal_ids 键
  };
  const noProposal = {
    target_groups: [authNoProposal], business_plan_commitment: 'c'.repeat(64),
  };
  ok('E4 authoritative 条目缺键 → 整条非法，三组同时未绑定',
    B.isGroupPlanBound('candidate_domain', noProposal) === false
    && B.isGroupPlanBound('idempotency_and_execution_ledger', noProposal) === false
    && B.isGroupPlanBound('workspace_derived', noProposal) === false);
  ok('E4b 键齐全但值为空数组 ⇒ 三组判"已证明为空"',
    B.isGroupPlanBound('candidate_domain', {
      target_groups: [authEntry({ proposal_ids: [] })], business_plan_commitment: 'c'.repeat(64),
    }) === true
    && B.isGroupPlanBound('idempotency_and_execution_ledger', {
      target_groups: [authEntry({ command_keys: [] })], business_plan_commitment: 'c'.repeat(64),
    }) === true
    && B.isGroupPlanBound('workspace_derived', {
      target_groups: [authEntry({ reminder_keys: [] })], business_plan_commitment: 'c'.repeat(64),
    }) === true);

  // 数组为空 = 已绑定且已证明为空（键在场，scanner 跑过）
  ok('E5 数组为空 = 已绑定且已证明为空',
    B.isGroupPlanBound('backup_and_recovery', {
      candidate_backup_ids: [], erasure_credential_id: 'cred-1',
    }) === true);
  ok('E6 字段缺失 = 未绑定',
    B.isGroupPlanBound('backup_and_recovery', {
      erasure_credential_id: 'cred-1', // 缺 candidate_backup_ids
    }) === false);

  ok('E7 空字符串承诺 = 未绑定（不得用空串冒充承诺）',
    B.isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry()], business_plan_commitment: '',
    }) === false);

  // quarantine 的完整严格判定（前后像 + 双承诺 + disposition）见 E18——那里的夹具
  // 已覆盖"完整计划绑定 / 缺承诺不绑定 / 坏 disposition 不绑定"三类，此处不再重复。

  const stages = new Set([
    'business_erased', 'events_redacted', 'commands_tombstoned',
    'caches_and_derivatives_cleared', 'backups_settled', 'archives_settled',
    'quarantine_cleaned', 'governance_self_cleaned',
    'evidence_and_receipt_committed', 'journal_committed',
  ]);
  ok('E9 13 组都有合法阶段复核点',
    REQUIRED.every((g) => stages.has(B.HARD_DELETE_GROUP_CHECK_STAGE[g])));

  // 文档索引表仍在：13 组都有条目（只为"某组本应看哪个字段"可查，不是判定实现）
  ok('E10 文档索引表覆盖 13 组',
    JSON.stringify(Object.keys(B.HARD_DELETE_GROUP_PLAN_FIELDS).sort())
    === JSON.stringify([...REQUIRED].sort()));
}

/* ───── E2. 定位符严格解析：伪造形状反例（closeout-2） ───── */

function testLocatorStrictness() {
  const authEntry = (over) => Object.assign({
    group: 'authoritative_business_content', kinds: ['growth_object'],
    object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
    draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
  }, over);
  const COMMIT = 'c'.repeat(64);
  const HK = 'a'.repeat(64);

  // 复验探针五类伪造：伪形状一律不得判为绑定
  ok('E11 proposal_ids="forged" 不绑定 candidate',
    B.isGroupPlanBound('candidate_domain', {
      target_groups: [authEntry({ proposal_ids: 'forged' })], business_plan_commitment: COMMIT,
    }) === false);
  ok('E12 command_keys=7 不绑定 ledger',
    B.isGroupPlanBound('idempotency_and_execution_ledger', {
      target_groups: [authEntry({ command_keys: 7 })], business_plan_commitment: COMMIT,
    }) === false);
  ok('E13 reminder_keys={} 不绑定 workspace_derived',
    B.isGroupPlanBound('workspace_derived', {
      target_groups: [authEntry({ reminder_keys: {} })], business_plan_commitment: COMMIT,
    }) === false);
  ok('E14 quarantine 伪形状（locators="x"、records_commitment=0）不绑定',
    B.isGroupPlanBound('quarantine', {
      quarantine_plan: { locators: 'x', records_commitment: 0 },
    }) === false);
  ok('E15 target_groups 条目含未知字段 → 严格拒绝',
    B.isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({ sneaky: 'x' })], business_plan_commitment: COMMIT,
    }) === false);

  // archive_plan：hard_delete 必须双 purpose 双 revoke_whole；[] 不绑定
  const archEntry = (purpose) => ({
    purpose, action: 'revoke_whole', removed_event_ids: [], removed_provenance_refs: 0,
    old_key_id: 'k', old_ciphertext_sha256: HK,
  });
  ok('E16 archive_plan=[] 对 hard_delete 未绑定（空≠已绑定）',
    B.isGroupPlanBound('activation_archive', { archive_plan: [] }) === false);
  ok('E17 archive_plan 双 purpose 双 revoke_whole 才绑定',
    B.isGroupPlanBound('activation_archive', {
      archive_plan: [archEntry('gp-legacy-inline-archive'), archEntry('gp-migration-provenance')],
    }) === true
    && B.isGroupPlanBound('activation_archive', {
      archive_plan: [archEntry('gp-legacy-inline-archive'), {
        purpose: 'gp-migration-provenance', action: 'reseed_filtered', removed_event_ids: [],
        removed_provenance_refs: 0, old_key_id: 'k', old_ciphertext_sha256: HK,
      }],
    }) === false
    && B.isGroupPlanBound('activation_archive', {
      archive_plan: [archEntry('gp-legacy-inline-archive')],
    }) === false);

  // quarantine 完整严格计划：前后像 + 双承诺 + disposition
  const qFull = {
    group_present: true, quarantine_before_file_sha256: HK, record_total: 1,
    record_count_after: 0, records_commitment: HK, expected_after_records_commitment: 'd'.repeat(64),
    locators: [{ kind: 'quarantine_record', ref: 'r1', disposition: 'delete_whole' }],
    whole_delete: true, absence_marker: 'b'.repeat(64),
  };
  ok('E18 quarantine 完整严格计划绑定，缺键/坏 disposition 不绑定',
    B.isGroupPlanBound('quarantine', { quarantine_plan: qFull }) === true
    && B.isGroupPlanBound('quarantine', {
      quarantine_plan: Object.fromEntries(Object.entries(qFull).filter(([k]) => k !== 'records_commitment')),
    }) === false
    && B.isGroupPlanBound('quarantine', {
      quarantine_plan: Object.fromEntries(Object.entries(qFull).map(([k, v]) => (k === 'locators'
        ? [k, [{ kind: 'quarantine_record', ref: 'r1', disposition: 'destroy' }]]
        : [k, v]))),
    }) === false);

  // drafts_plan / governance 数组同样严格（合法形状必须带必填 file_present_at_plan）
  ok('E19 drafts_plan 伪形状不绑定、真实形状可绑定（closeout-3）',
    B.isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', planned_ids: [], unattributed_count: 0 }, // 缺 file_present_at_plan
    }) === false
    && B.isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', file_present_at_plan: true, planned_ids: ['not-a-uuid'], unattributed_count: 0 },
    }) === false
    && B.isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', file_present_at_plan: true, planned_ids: [], unattributed_count: 0 },
    }) === true
    && B.isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'global_file_delete', file_present_at_plan: false, planned_ids: [], unattributed_count: 0 },
    }) === true);
  ok('E20 governance 自清理 ID 被换成对象/字符串不绑定',
    B.isGroupPlanBound('governance_erasable_content', { governance_self_cleanup_event_ids: {} }) === false
    && B.isGroupPlanBound('governance_erasable_content', { governance_self_cleanup_event_ids: 'e1' }) === false
    && B.isGroupPlanBound('governance_erasable_content', { governance_self_cleanup_event_ids: [] }) === true);
}

/* ───── E21. 合法正例：真实 PlanBody 定位符不得被判非法（closeout-3） ───── */

function testLegalPositives() {
  const UID = '11111111-1111-4111-8111-111111111111';
  const COMMIT = 'c'.repeat(64);
  const authEntry = (over) => Object.assign({
    group: 'authoritative_business_content', kinds: ['growth_object'],
    object_ids: [], expected_count: 0, event_ids: [], command_keys: [],
    draft_ids: [], unlink_instructions: [], proposal_ids: [], reminder_keys: [],
  }, over);

  // 复验决定性探针①：真实 drafts_plan 含必填 file_present_at_plan，两值均可绑定
  ok('E21 真实 drafts_plan（file_present_at_plan=true/false）均可绑定',
    B.isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'subset_filter', file_present_at_plan: true, planned_ids: [], unattributed_count: 0 },
    }) === true
    && B.isGroupPlanBound('drafts_and_temp', {
      drafts_plan: { mode: 'global_file_delete', file_present_at_plan: false, planned_ids: [], unattributed_count: 0 },
    }) === true);

  // 复验决定性探针②：set_null 携带合法可选 container:'single' 与不携带都可绑定
  ok('E22 set_null 携带 container:"single" 与不携带都可绑定',
    B.isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{ object_id: UID, field: 'parent_goal_id', action: 'set_null', container: 'single' }],
      })], business_plan_commitment: COMMIT,
    }) === true
    && B.isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{ object_id: UID, field: 'parent_goal_id', action: 'set_null' }],
      })], business_plan_commitment: COMMIT,
    }) === true);

  // remove_array_members 判别支（权威形状）同样可用；非法 container 仍拒
  ok('E23 remove_array_members 可绑定，非法 container 拒绝',
    B.isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{
          object_id: UID, field: 'why_ref_ids', action: 'remove_array_members',
          container: 'array', remove_ids: [UID],
        }],
      })], business_plan_commitment: COMMIT,
    }) === true
    && B.isGroupPlanBound('authoritative_business_content', {
      target_groups: [authEntry({
        unlink_instructions: [{ object_id: UID, field: 'parent_goal_id', action: 'set_null', container: 'array' }],
      })], business_plan_commitment: COMMIT,
    }) === false);

  // 反漂移静态守卫：本模块源码不得再本地声明任何权威冻结 Schema（复验建议 #5）
  const src = fs.readFileSync(
    path.join(ROOT, 'packages', 'kernel', 'src', 'schema', 'erasure-hard-delete-capability.ts'), 'utf8',
  );
  let guardOk = true;
  for (const banned of B.HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS) {
    const declRe = new RegExp(`^\\s*(?:export\\s+)?const\\s+${banned}\\w*\\s*=`, 'm');
    if (declRe.test(src)) guardOk = false;
    const strictRe = new RegExp(`^\\s*(?:export\\s+)?const\\s+Strict\\w*${banned.replace(/^Erasure/, '')}\\w*\\s*=`, 'm');
    if (strictRe.test(src)) guardOk = false;
  }
  for (const allowed of B.HARD_DELETE_LOCAL_SCHEMA_ALLOWLIST) {
    if (!src.includes(`const ${allowed} =`)) guardOk = false;
  }
  ok('E24 反漂移守卫：本模块未本地声明权威冻结 Schema，自有白名单 Schema 在场', guardOk,
  B.HARD_DELETE_FORBIDDEN_LOCAL_SCHEMAS.join(','));

  // 并确认确实复用了权威 Schema（import 在场）
  ok('E25 本模块直接 import 权威 ErasurePlanTargetGroupSchema / ErasureDraftsPlanSchema',
    src.includes('ErasurePlanTargetGroupSchema')
    && src.includes('ErasureDraftsPlanSchema')
    && /ErasurePlanTargetGroupSchema\.safeParse/.test(src)
    && /ErasureDraftsPlanSchema\.safeParse/.test(src));
}

/* ───────────────────────── F. 平台事实表 ───────────────────────── */

function testPlatformFacts() {
  const platform = B.buildPlatformHardDeleteReport();
  const baseline = B.HARD_DELETE_GROUP_BASELINE;
  // D3b-6-5c：非副本组走结构性判据；D3b-6-5b-2：副本组按**覆盖完成的证据码**判定
  // （混合态布尔为 false 但覆盖完成，用布尔会把已立法的合法态误判为缺组）。
  const unavailable = [...REQUIRED].filter((g) => {
    const b = baseline[g];
    if (B.isHardDeleteNonCopyGroup(g)) {
      return !B.isNonCopyGroupAvailable({ group: g, plan_bound: b.plan_bound });
    }
    const code = B.baselineEvidenceCode(b, g);
    return B.HARD_DELETE_COVERAGE_COMPLETE_CODES.indexOf(code) < 0;
  });
  ok('F1 平台报告覆盖 13 组且缺组可枚举（按组性质分流判定）',
    platform.groups.length === REQUIRED.length
    && JSON.stringify(B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS) === JSON.stringify(unavailable),
  unavailable.join(','));
  // 决定性反例：erasure_maintenance 是非副本组，判据成立 ⇒ 不在缺组清单
  ok('F1b 非副本组 erasure_maintenance 不在缺组清单（不再被不存在的缺口挡住）',
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('erasure_maintenance') < 0,
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));

  // P0-2 closeout-2：平台基线四项布尔逐字来自逐组显式事实，不是单码推导
  ok('F2 平台报告布尔逐字等于 HARD_DELETE_GROUP_BASELINE（不推导）',
    platform.groups.every((g) => {
      const b = baseline[g.group];
      return g.scanner_present === b.scanner_present && g.executor_present === b.executor_present
        && g.verifier_present === b.verifier_present && g.plan_bound === b.plan_bound
        && g.evidence_code === b.evidence_code;
    }));

  // 备份组基线锁定：生产 runtime 已注入 listActiveBackups ⇒ scanner 真；
  // coordinator 未收到 backupService/deletionRunner ⇒ executor 假；
  // 活体终验 verifyErasureRevocation 不成立 ⇒ verifier 假。
  const backup = platform.groups.find((g) => g.group === 'backup_and_recovery');
  ok('F3 备份组基线四布尔正确（scanner 真、executor 假、verifier 假、plan_bound 真）',
    backup.scanner_present === true && backup.executor_present === false
    && backup.verifier_present === false && backup.plan_bound === true,
  JSON.stringify(backup));

  // 单一码只能归并、不能反向推导（一组可同时缺多项）
  ok('F4 备份组归并出 verifier_missing 但缺项全貌仍由四布尔承载',
    B.baselineEvidenceCode(baseline.backup_and_recovery) === 'verifier_missing'
    && baseline.backup_and_recovery.executor_present === false);

  // 缓存组（D3b-6-5b-2 v0.2 语义演进）：scanner/executor/verifier 布尔保持**字面事实**
  // （端口存在与否），plan_bound 为真（五类逐类有合法冻结证据），证据码为混合态覆盖完成。
  const cache = platform.groups.find((g) => g.group === 'derived_index_and_cache');
  ok('F5 缓存组布尔字面事实（scanner 真、executor/verifier 假）+ plan_bound 真 + 混合态覆盖完成',
    cache.scanner_present === true && cache.executor_present === false
    && cache.verifier_present === false && cache.plan_bound === true
    && cache.evidence_code === 'mixed_materialized_and_not_materialized',
  JSON.stringify(cache));

  // closeout-2 #6：not_implemented 组 plan_bound 与谓词实际结果一致。
  // D3b-6-5 语义演进：`workspace_content` 已补独立定位符（workspace_locator），
  // 基线 plan_bound 为 true（该组的 plan binding 机制在场，与 drafts_and_temp 等
  // 同类组同口径）；谓词在**定位符缺席**时仍返回 false（不得凭空绑定）。
  // 不变量改为"基线为真 ⇒ 谓词在合法定位符在场时必须为真"（双向一致）。
  const planCommit = { target_groups: [], execution_plan_commitment: 'c'.repeat(64) };
  // kinds 必须从单一事实源派生（M4 最终收口 §2：workspace_content 已演进为五类），
  // 否则冻结夹具会在常量扩容后因 Schema .length 门失效。
  const wsLocatorKinds = [...B.WORKSPACE_CONTENT_KINDS];
  const wsLocatorValid = [{
    kinds: wsLocatorKinds,
    thread_ids: [], object_ids: [], thread_message_counts: {}, unlink_instructions: [],
    before_commitment: B.computeWorkspaceBeforeCommitment({
      kinds: wsLocatorKinds,
      thread_ids: [], object_ids: [], thread_message_counts: {}, unlink_instructions: [],
    }),
  }];
  ok('F6 not_implemented 组的 plan_bound 与谓词一致（含 workspace_content 演进后双向核对）',
    baseline.erasure_maintenance.plan_bound === B.isGroupPlanBound('erasure_maintenance', planCommit)
    // workspace_content：基线为真（机制在场）；谓词在定位符缺席时为假、在场时为真
    && baseline.workspace_content.plan_bound === true
    && B.isGroupPlanBound('workspace_content', planCommit) === false
    && B.isGroupPlanBound('workspace_content', { workspace_locator: wsLocatorValid }) === true);

  // 平台报告本身绝不能通过能力门——这正是 hard_delete 仍 BLOCKED 的机器理由
  expectThrowCode(() => AVAIL(platform), GROUP_UNAVAILABLE, 'backup_and_recovery=verifier_missing');
  ok('F7 平台报告不能通过能力门（hard_delete 仍不可达）', true);

  const gaps = B.collectHardDeleteCapabilityGaps(platform);
  ok('F8 诊断函数可枚举缺口但不放行',
    gaps.missingGroups.length === 0
    && gaps.duplicateGroups.length === 0
    && gaps.unknownGroups.length === 0
    && gaps.availableGroups.length === REQUIRED.length - unavailable.length
    && Object.keys(gaps.unavailable).length === unavailable.length);

  ok('F9 诊断对形状非法报告返回"全缺"而不是抛错',
    B.collectHardDeleteCapabilityGaps({ groups: [{ group: 'x' }] }).missingGroups.length === REQUIRED.length);
}

/* ───────────────────── G. 生产未接线静态门（本片硬边界） ───────────────────── */

function testNoProductionWiring() {
  const coordSrc = fs.readFileSync(
    path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'), 'utf8',
  );
  // D3b-6-1 起：声明式自证已被真实能力报告替换。原 G1/G2 是 D3b-6-0 的
  // "未接生产"边界门，随协机器接线必须同步反转（时点型静态门的演进纪律），
  // 并替换为更强的新断言：coordinator 必须走模块私有构造器 + 13 组门。
  ok('G1 coordinator 声明式自证已移除（D3b-6-1 接线后反转）',
    !coordSrc.includes("new Set(['authoritative_business_content', 'event_content'])"));
  ok('G2 coordinator 引用模块私有能力构造器',
    coordSrc.includes('buildHardDeleteAvailableGroups(')
    && coordSrc.includes('probeGroupCapability(')
    && coordSrc.includes('buildHardDeleteCapabilityReport('));
  // 不得退回"调用方传入 availableGroups"的形态（禁止外部预置覆盖门）
  ok('G2b availableGroups 不得由 deps/opt 传入（禁止外部预置）',
    !coordSrc.includes('deps.availableGroups') && !coordSrc.includes('opt.availableGroups'));
  // 构造器必须是模块私有：不得从 module.exports 暴露给 IPC/调用方
  ok('G2c 能力构造器不外泄（module.exports 只有 createErasureCoordinator）',
    /module\.exports\s*=/.test(coordSrc)
    && !/buildHardDeleteCapabilityReport,?\s*}\s*$/m.test(coordSrc.split('module.exports')[1] || ''));

  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  // D3b-6-3 演进：恒拒分支已被生产判定链替换（短语+预览绑定+一次性授权）
  ok('G3 main hard 执行必经确认门（D3b-6-3 判定链在场，恒拒分支退场）',
    mainSrc.includes('ErasureConfirmation.verifyHardDeletePhrase')
    && mainSrc.includes('hardDeleteAuthLedger.consume')
    && !mainSrc.includes('D3b-6 复签前不可执行彻底删除'));
  ok('G4 ERR_ERASURE_HARD_DELETE_BLOCKED 保留为历史稳定码映射',
    mainSrc.includes('ERR_ERASURE_HARD_DELETE_BLOCKED')
    && !mainSrc.includes('rt.HARD_DELETE_BLOCKED_CODE'));

  const rtSrc = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
  ok('G5 runtime 仍导出 HARD_DELETE_BLOCKED_CODE（历史常量；main 已不消费）',
    rtSrc.includes('const HARD_DELETE_BLOCKED_CODE')
    && !mainSrc.includes('rt.HARD_DELETE_BLOCKED_CODE'));

  // 不新增 IPC/preload 写通道：仍只有 D3b-5 的五通道，withdraw 死通道不得复活
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
  ok('G6 preload 无新增擦除写通道（仍五方法、无 withdraw）',
    preloadSrc.includes('executeErasure')
    && !preloadSrc.includes('erasureWithdraw')
    && !preloadSrc.includes('hardDelete'));

  // 新函数只在 kernel/bundle，不进 renderer 可触面
  const panelSrc = fs.readFileSync(
    path.join(ROOT, 'apps', 'web', 'src', 'components', 'ErasurePanel.tsx'), 'utf8',
  );
  // D3b-6-3 演进：UI 展示 13 组覆盖——evidence code 作为诊断值展示是批准口径
  // （"技术 evidence code 留诊断"），但不得 import/内联能力计算原语
  ok('G7 UI 只展示视图投影与诊断码（不内联能力计算原语）',
    !panelSrc.includes('buildHardDeleteAvailableGroups')
    && !panelSrc.includes('probeGroupCapability')
    && !panelSrc.includes('plan_binding_missing'));
}

/* ───────────────────────── H. 行尾 / BOM ───────────────────────── */

const NEW_FILES = [
  'packages/kernel/src/schema/erasure-hard-delete-capability.ts',
  'packages/kernel/src/__tests__/d3b6-hard-delete-capability.test.ts',
];
function testLineEndings() {
  for (const rel of NEW_FILES) {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
    let hasCr = false;
    for (let i = 0; i < buf.length; i += 1) {
      if (buf[i] === 0x0d) { hasCr = true; break; }
    }
    let utf8Fatal = true;
    try { new TextDecoder('utf8', { fatal: true }).decode(buf); } catch { utf8Fatal = false; }
    ok('H ' + rel + ' 纯 LF、无 BOM、严格 UTF-8',
      !hasBom && !hasCr && utf8Fatal,
      JSON.stringify({ bom: hasBom, crlf: hasCr, utf8: utf8Fatal, bytes: buf.length }));
  }
}

function main() {
  console.log('· D3b-6-0 基线：必续组 ' + REQUIRED.length + ' 个，矩阵版本 ' + V
    + '，平台缺组 ' + B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));
  testReportSchema();
  testCompletenessGate();
  testSelfConsistency();
  testExternalResidue();
  testPlanBinding();
  testLocatorStrictness();
  testLegalPositives();
  testPlatformFacts();
  testNoProductionWiring();
  testLineEndings();
  console.log('\nVERIFY_M3_D3B6_0_PASS (' + pass + ' assertions)');
}

main();
