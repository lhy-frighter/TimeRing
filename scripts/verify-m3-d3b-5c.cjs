'use strict';
/**
 * M3·D3b-6-5c 专项验收：`erasure_maintenance` 立法为**非副本组**（路径 A）。
 *
 * 立法依据（用户裁决）：
 *  该组不是"一组可擦除的用户数据副本"，而是**擦除机制自身的收尾事务**——
 *  阶段 11 的 PlanBody DEK 吊销 + 双槽/journal/哨兵物理收敛本就是 journal
 *  状态机的一部分，不针对任何用户数据副本。把它当副本组要 scanner/executor/
 *  verifier 三件套，等于要求"擦除机制再擦一遍自己"，语义上不成立；旧实现因此
 *  恒判三项 false，导致该组永远缺组、hardDelete 被一个**不存在的缺口**挡住。
 *
 * 冻结点：
 *  - 非副本组封闭集合恰含 `erasure_maintenance`（不得误放宽副本组）；
 *  - 该组 scanner/executor/verifier **恒 false 且如实上报**（语义事实，不是缺口）；
 *  - 可用性走结构性判据 `isNonCopyGroupAvailable`（plan_bound 在场）；
 *  - 证据码 `non_copy_group_bound`（不是缺失码，不得归并成 not_implemented）；
 *  - 能力门 / 诊断函数 / 平台缺组清单**三处判据同口径**（不得漂移）；
 *  - 立法**只放宽判据、不放宽硬门**：判据不成立仍 ERR_ERASURE_GROUP_UNAVAILABLE。
 *
 * 五层结构（与 5b / 6-5 对齐）：
 *  R1 立法常量（封闭集合 + 判定器）
 *  R2 baseline 与证据码（三项 false 如实 + plan_bound 真 + 专属码）
 *  R3 结构性判据（plan_bound 双向 + 未知组 fail-closed）
 *  R4 能力门分流（放行 + 三处同口径 + 决定性反例）
 *  R5 平台事实（缺组清单不含该组 + hardDelete 仍 BLOCKED）
 *
 * 全部隔离 tmp / 纯 node，不触网、不起 Electron、不触生产自用库。
 */
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

const REQUIRED = B.HARD_DELETE_REQUIRED_GROUPS;
const GROUP_UNAVAILABLE = 'ERR_ERASURE_GROUP_UNAVAILABLE';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

/** 捕获稳定错误码 + 文本片段 */
function expectThrowCode(fn, code, fragment) {
  try {
    fn();
  } catch (e) {
    if (e.code !== code) throw new Error('错误码不符：' + e.code + ' ≠ ' + code + '（' + e.message + '）');
    if (fragment && String(e.message).indexOf(fragment) < 0) {
      throw new Error('错误文本不含 ' + fragment + '：' + e.message);
    }
    return e;
  }
  throw new Error('未抛错（期望 ' + code + '）');
}

/** 构造可用报告：除显式覆盖外，全部副本组四项全真 */
function fullReport(over) {
  return {
    groups: B.buildPlatformHardDeleteReport().groups.map((g) => {
      const o = over(g);
      if (o) return o;
      // 非副本组**不走"四项全真"默认分支**（复判 P0 修正）：把它改成三项 true +
      // adapters_complete 正是复判抓到的伪造形态，收紧后会被正确拒绝，
      // 导致"放行"用例全部失效。非副本组保持 platform 原样（三项 false +
      // plan_bound 真 + 专属码）。
      if (B.isHardDeleteNonCopyGroup(g.group)) return g;
      // 缓存组同理：platform 形态为混合态覆盖完成（布尔 false/false/false + 真）。
      // 用例若要构造"除目标组外全可用"，必须显式让缓存组保持可用形态，
      // 否则缺组文本会混入无关组。
      return {
        ...g,
        scanner_present: true, executor_present: true, verifier_present: true,
        plan_bound: true, evidence_code: 'adapters_complete',
      };
    }),
  };
}

const AVAIL = (report) => B.buildHardDeleteAvailableGroups({
  report,
  coverageMatrixVersion: B.EXTERNAL_RESIDUE_MATRIX_VERSION,
  externalResidue: B.buildPlatformExternalResidueDeclaration(),
});

/* ═══════════════════ 层 1：立法常量（封闭集合 + 判定器） ═══════════════════ */

function layer1Legislation() {
  console.log('\n── 层 1：非副本组立法常量（封闭集合 + 判定器）──');

  ok('R1-1 非副本组封闭集合恰含 erasure_maintenance',
    JSON.stringify([...B.HARD_DELETE_NON_COPY_GROUPS]) === JSON.stringify(['erasure_maintenance']),
    JSON.stringify(B.HARD_DELETE_NON_COPY_GROUPS));

  ok('R1-2 判定器对 erasure_maintenance 为真',
    B.isHardDeleteNonCopyGroup('erasure_maintenance') === true);

  // 决定性反例：副本组不得落入该集合（防误放宽——那会让真实缺口被静默放行）
  const copyGroups = REQUIRED.filter((g) => g !== 'erasure_maintenance');
  ok('R1-3 决定性反例：12 个副本组一律不落入非副本组集合（防误放宽）',
    copyGroups.every((g) => B.isHardDeleteNonCopyGroup(g) === false),
    copyGroups.filter((g) => B.isHardDeleteNonCopyGroup(g)).join(',') || 'none');

  // 未知组 fail-closed
  ok('R1-4 未知组不落入非副本组集合（fail-closed）',
    B.isHardDeleteNonCopyGroup('unknown_group') === false
    && B.isHardDeleteNonCopyGroup('') === false);

  ok('R1-5 非副本组仍在 13 必续组清单内（立法不放宽硬门）',
    REQUIRED.indexOf('erasure_maintenance') >= 0);
}

/* ═══════════════════ 层 2：baseline 与证据码 ═══════════════════ */

function layer2Baseline() {
  console.log('\n── 层 2：baseline 与证据码（三项 false 如实 + plan_bound 真 + 专属码）──');

  const b = B.HARD_DELETE_GROUP_BASELINE.erasure_maintenance;

  // 三项恒 false 是**语义事实**，如实上报，不得伪装成 true
  ok('R2-1 scanner/executor/verifier 三项恒 false（如实上报，不伪装）',
    b.scanner_present === false && b.executor_present === false && b.verifier_present === false,
    JSON.stringify(b));

  // plan_bound 走 execution_plan_commitment 谓词，为真
  ok('R2-2 plan_bound 为真（execution_plan_commitment 谓词在场）', b.plan_bound === true);

  // 证据码表达"非副本组且判据成立"，不是缺失码。
  // baselineEvidenceCode **必须传 group**（复判 P0 修正）：归并方向由组性质决定，
  // 不由布尔巧合决定——同形布尔落在副本组上必须归并成缺组码。
  ok('R2-3 证据码为 non_copy_group_bound（不是缺失码；传 group 归并）',
    B.baselineEvidenceCode(b, 'erasure_maintenance') === 'non_copy_group_bound',
    B.baselineEvidenceCode(b, 'erasure_maintenance'));

  // 决定性反例：不传 group 时旧归并方向不得产出非副本组码（防副本组冒用）
  ok('R2-4 决定性反例：布尔巧合不得让任意组冒用专属码',
    B.baselineEvidenceCode(b) !== 'non_copy_group_bound'
    && B.baselineEvidenceCode(b, 'workspace_content') !== 'non_copy_group_bound',
    B.baselineEvidenceCode(b));

  // 证据码枚举含新码且封闭
  const codes = [...B.HardDeleteGroupEvidenceCodeEnum.options].sort();
  ok('R2-5 证据码枚举含 non_copy_group_bound 且恰八项封闭（5b-2 增混合态码）',
    codes.length === 8 && codes.indexOf('non_copy_group_bound') >= 0
    && codes.indexOf('mixed_materialized_and_not_materialized') >= 0,
    codes.join(','));

  // 平台报告布尔逐字来自 baseline（不推导）
  const platform = B.buildPlatformHardDeleteReport();
  const entry = platform.groups.find((g) => g.group === 'erasure_maintenance');
  ok('R2-6 平台报告该组四项布尔逐字等于 baseline（不推导）',
    !!entry && entry.scanner_present === b.scanner_present
    && entry.executor_present === b.executor_present
    && entry.verifier_present === b.verifier_present
    && entry.plan_bound === b.plan_bound
    && entry.evidence_code === b.evidence_code,
    JSON.stringify(entry));
}

/* ═══════════════════ 层 3：结构性判据 ═══════════════════ */

function layer3Predicate() {
  console.log('\n── 层 3：结构性判据 isNonCopyGroupAvailable（plan_bound 双向）──');

  ok('R3-1 plan_bound 为真 ⇒ 可用',
    B.isNonCopyGroupAvailable({ group: 'erasure_maintenance', plan_bound: true }) === true);
  ok('R3-2 plan_bound 为假 ⇒ 不可用（立法不放宽硬门）',
    B.isNonCopyGroupAvailable({ group: 'erasure_maintenance', plan_bound: false }) === false);

  // 决定性反例：判定器只认 erasure_maintenance；其他组一律 false（不得被借用）
  ok('R3-3 决定性反例：判定器对副本组一律 false（不得被借用放行）',
    B.isNonCopyGroupAvailable({ group: 'workspace_content', plan_bound: true }) === false
    && B.isNonCopyGroupAvailable({ group: 'derived_index_and_cache', plan_bound: true }) === false
    && B.isNonCopyGroupAvailable({ group: 'backup_and_recovery', plan_bound: true }) === false);

  // 谓词与基线一致（closeout-2 #6 不变量的延续）
  const plan = { execution_plan_commitment: 'c'.repeat(64), target_groups: [] };
  ok('R3-4 谓词与基线 plan_bound 一致（承诺在场为真 / 缺席为假）',
    B.isGroupPlanBound('erasure_maintenance', plan) === true
    && B.isGroupPlanBound('erasure_maintenance', {}) === false
    && B.HARD_DELETE_GROUP_BASELINE.erasure_maintenance.plan_bound === true);

  // 三件套伪造成 true 也不改变判据（判据只看 plan_bound）
  ok('R3-5 判据只认 plan_bound（三件套伪造为 true 但承诺缺失 ⇒ 仍不可用）',
    B.isNonCopyGroupAvailable({
      group: 'erasure_maintenance', scanner_present: true,
      executor_present: true, verifier_present: true, plan_bound: false,
    }) === false);
}

/* ═══════════════════ 层 4：能力门分流 ═══════════════════ */

function layer4Gate() {
  console.log('\n── 层 4：能力门分流（放行 + 三处同口径 + 决定性反例）──');

  // ① 除 backup_and_recovery（真实缺组锚点）外全齐 ⇒ 非副本组与缓存组均被放行、
  //    错误文本里只剩真实缺组
  {
    const err = expectThrowCode(
      () => AVAIL(fullReport((g) => (
        g.group === 'backup_and_recovery'
          ? { ...g, scanner_present: true, executor_present: true, verifier_present: false, plan_bound: true, evidence_code: 'verifier_missing' }
          : null
      ))),
      GROUP_UNAVAILABLE, 'backup_and_recovery',
    );
    ok('R4-1 erasure_maintenance 与缓存组均被放行（错误文本里只剩真实缺组）',
      String(err.message).indexOf('erasure_maintenance') < 0
      && String(err.message).indexOf('derived_index_and_cache') < 0, String(err.message).slice(0, 100));
  }

  // ② 决定性反例：plan_bound 为假 ⇒ 该组仍被拒（立法不放宽硬门）
  {
    const err = expectThrowCode(
      () => AVAIL(fullReport((g) => (
        g.group === 'erasure_maintenance'
          ? { ...g, plan_bound: false, evidence_code: 'not_implemented' }
          : g.group === 'backup_and_recovery'
            ? { ...g, scanner_present: true, executor_present: true, verifier_present: false, plan_bound: true, evidence_code: 'verifier_missing' }
            : null
      ))),
      GROUP_UNAVAILABLE, 'erasure_maintenance',
    );
    ok('R4-2 决定性反例：plan_bound 为假 ⇒ 该组仍被拒（不放宽硬门）',
      String(err.message).indexOf('erasure_maintenance') >= 0, String(err.message).slice(0, 100));
  }

  // ③ 决定性反例：判据成立却挂缺失码 ⇒ 自相矛盾拒绝
  {
    expectThrowCode(
      () => AVAIL(fullReport((g) => (
        g.group === 'erasure_maintenance'
          ? { ...g, evidence_code: 'plan_binding_missing' }
          : g.group === 'backup_and_recovery'
            ? { ...g, scanner_present: true, executor_present: true, verifier_present: false, plan_bound: true, evidence_code: 'verifier_missing' }
            : null
      ))),
      GROUP_UNAVAILABLE, '自相矛盾',
    );
    ok('R4-3 决定性反例：判据成立却挂缺失码 ⇒ 自相矛盾拒绝', true);
  }

  // ④ 决定性反例：判据不成立却挂 non_copy_group_bound ⇒ 自相矛盾拒绝
  {
    expectThrowCode(
      () => AVAIL(fullReport((g) => (
        g.group === 'erasure_maintenance'
          ? { ...g, plan_bound: false, evidence_code: 'non_copy_group_bound' }
          : g.group === 'backup_and_recovery'
            ? { ...g, scanner_present: true, executor_present: true, verifier_present: false, plan_bound: true, evidence_code: 'verifier_missing' }
            : null
      ))),
      GROUP_UNAVAILABLE, '自相矛盾',
    );
    ok('R4-4 决定性反例：判据不成立却挂 non_copy_group_bound ⇒ 自相矛盾拒绝', true);
  }

  // ⑤ 全齐报告（含该组）⇒ availableGroups 恰为 13 组
  {
    const res = AVAIL(fullReport(() => null));
    ok('R4-5 全齐报告 ⇒ availableGroups 恰为 13 组全集',
      res.availableGroups.size === REQUIRED.length,
      String(res.availableGroups.size));
  }

  // ⑥ 三处判据同口径：能力门 / 诊断函数 / 平台缺组清单
  {
    const platform = B.buildPlatformHardDeleteReport();
    const gaps = B.collectHardDeleteCapabilityGaps(platform);
    // 诊断函数的 availableGroups 必须与平台缺组清单互补
    const diagAvailable = new Set(gaps.availableGroups);
    const staticUnavailable = new Set(B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS);
    const consistent = REQUIRED.every((g) => diagAvailable.has(g) === !staticUnavailable.has(g));
    ok('R4-6 三处判据同口径：诊断可用集与平台缺组清单互补',
      consistent,
      'diag=' + gaps.availableGroups.join(',') + ' static_unavail=' + [...staticUnavailable].join(','));
    ok('R4-7 三处判据同口径：诊断函数不含 erasure_maintenance 于 unavailable',
      typeof gaps.unavailable.erasure_maintenance === 'undefined',
      JSON.stringify(gaps.unavailable));
  }

  // ⑦ 决定性反例：缺整组报告 ⇒ 仍拒（该组不得被静默省略）
  {
    const report = fullReport(() => null);
    report.groups = report.groups.filter((g) => g.group !== 'erasure_maintenance');
    expectThrowCode(() => AVAIL(report), GROUP_UNAVAILABLE, '缺组');
    ok('R4-8 决定性反例：报告缺该组 ⇒ 缺组拒绝（不得静默省略）', true);
  }
}

/* ═══════════════════ 层 5：平台事实 ═══════════════════ */

function layer5Platform() {
  console.log('\n── 层 5：平台事实（缺组清单不含该组 + hardDelete 仍 BLOCKED）──');

  ok('R5-1 平台缺组清单不含 erasure_maintenance（不再被不存在的缺口挡住）',
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('erasure_maintenance') < 0,
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));

  // 该组确实从缺组清单移除，且不是靠"清单被清空"——仍有真实缺组
  ok('R5-2 缺组清单仍非空（移除该组不是因为清单被清空）',
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.length > 0,
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));

  ok('R5-3 缓存组混合态覆盖完成（D3b-6-5b-2 立法后亦退出缺组清单）',
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.indexOf('derived_index_and_cache') < 0);

  // 决定性反例：hardDelete 仍被真实缺口挡住（backup_and_recovery，BLOCKED 未被解除）
  {
    const err = expectThrowCode(
      () => AVAIL(B.buildPlatformHardDeleteReport()),
      GROUP_UNAVAILABLE,
    );
    ok('R5-4 决定性反例：平台报告仍不能通过能力门（hardDelete 仍 BLOCKED）',
      /必续组适配器不完整/.test(String(err.message)), String(err.message).slice(0, 100));
    ok('R5-5 决定性反例：拒绝原因不含 erasure_maintenance / derived_index_and_cache',
      String(err.message).indexOf('erasure_maintenance') < 0
      && String(err.message).indexOf('derived_index_and_cache') < 0, String(err.message).slice(0, 100));
  }

  // 口径固化：静态基线缺组恰为 backup_and_recovery（缓存组已放行）
  ok('R5-6 静态基线缺组恰为 backup_and_recovery',
    JSON.stringify([...B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS].sort())
    === JSON.stringify(['backup_and_recovery']),
    B.PLATFORM_UNAVAILABLE_HARD_DELETE_GROUPS.join(','));

  // 外部残留静态声明仍是硬门的一部分（本片未触碰）
  ok('R5-7 外部残留声明仍是硬门（本片未放宽 Q4）',
    B.buildPlatformExternalResidueDeclaration().connector_write_points.length === 0);

  // 层 6（复判 P0 修正固化）：非副本组**只认专属码**，伪造 adapters_complete 必须 fail-closed
  console.log('\n── 层 6：伪造报告反例（三项 false + adapters_complete 必须 fail-closed）──');
  {
    // 复判给出的决定性探针：三项 false + plan_bound=true + adapters_complete。
    // 该码的冻结定义是"三件套与计划绑定齐备"，与三项 false 自相矛盾。
    const forged = fullReport((g) => (
      g.group === 'erasure_maintenance'
        ? {
          ...g,
          scanner_present: false, executor_present: false, verifier_present: false,
          plan_bound: true, evidence_code: 'adapters_complete',
        }
        : null
    ));
    let err = null;
    try { AVAIL(forged); } catch (e) { err = e; }
    ok('R6-1 决定性反例：三项 false + adapters_complete ⇒ fail-closed（不得放行）',
      !!err && err.code === GROUP_UNAVAILABLE
      && /自相矛盾/.test(String(err.message)),
      err ? String(err.message).slice(0, 110) : 'NO ERROR（伪造被放行=漏洞）');
    ok('R6-2 拒绝文本点名应为 non_copy_group_bound',
      !!err && /non_copy_group_bound/.test(String(err.message)),
      err ? String(err.message).slice(0, 110) : '');
    // 诊断函数同口径：伪造组必须落到 unavailable
    const gaps = B.collectHardDeleteCapabilityGaps(forged);
    ok('R6-3 诊断函数同口径：伪造组落到 unavailable（不得进 availableGroups）',
      typeof gaps.unavailable.erasure_maintenance === 'string'
      && gaps.availableGroups.indexOf('erasure_maintenance') < 0,
      JSON.stringify({ u: gaps.unavailable.erasure_maintenance, a: gaps.availableGroups.length }));
    // 立法只放宽判据，不改码的含义：专属码是唯一合法声明。
    // 挂专属码 + 判据成立 ⇒ 该组被放行（D3b-6-5b-2 后缓存组也放行 ⇒ 全 13 组可用，
    // 不再抛错——那是立法生效的正确结果，而非"专属码无关紧要"）。
    const res4 = AVAIL(fullReport((g) => (
      g.group === 'derived_index_and_cache' ? g
        : g.group === 'erasure_maintenance'
          ? { ...g, evidence_code: 'non_copy_group_bound' } : null
    )));
    ok('R6-4 专属码是判据成立时的唯一合法声明（该组被放行，全 13 组可用）',
      res4.availableGroups.has('erasure_maintenance')
      && res4.availableGroups.size === B.HARD_DELETE_REQUIRED_GROUPS.length);
  }
}

function main() {
  layer1Legislation();
  layer2Baseline();
  layer3Predicate();
  layer4Gate();
  layer5Platform();
  console.log('\nVERIFY_M3_D3B6_5C_PASS (' + pass + ' assertions)');
}

main();
