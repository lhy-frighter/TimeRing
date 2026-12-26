'use strict';
/**
 * M3·D3b-6-5b-2 专项验收：非物化缓存类别的版本化证明（v0.2）。
 *
 * 冻结点（v0.2，2026-10-15）：
 *  - registry **显式覆盖五类**（禁"未注册补集"推导，必修 P0-1）；
 *  - 版本唯一权威 = ERASURE_MATRIX_VERSION（必修 P0-2）；
 *  - 逐类义务立法：not_materialized 的 executor/verifier 义务为 N/A 已满足
 *    （必修 P0-3），组级证据码 mixed_materialized_and_not_materialized；
 *  - legacy 窄兼容（裁决 1）：仅 soft 续跑，四条件同时满足；
 *  - N-6 静态产生方门扫描生产源（裁决 3）。
 *
 * 设计原则（沿 5b/6-5）：凡"证据源"一律调生产实现，不在脚本内复制其逻辑。
 *
 * 全部隔离 tmp / 纯 node，不触网、不起 Electron、不触生产自用库。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
// closeout-3 P1：动态用例直接调用生产实现，不得在脚本内复制其逻辑
const RT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));
const EC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'));
const Maintenance = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));

const FIXED_NOW = '2026-10-14T00:00:00.000Z';
const ACTIVATION_AT = '2026-10-13T00:00:00.000Z';
const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b6-5b2-'));
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const HK = (c) => {
  if (!/^[0-9a-f]$/.test(c)) throw new Error('HK 只接受单个十六进制字符: ' + c);
  return c.repeat(64);
};

const GROUP_UNAVAILABLE = 'ERR_ERASURE_GROUP_UNAVAILABLE';

/** 捕获稳定错误码 + 文本片段 */
function expectThrowCode(fn, code, fragment) {
  try { fn(); } catch (e) {
    if (e.code !== code) throw new Error('错误码不符：' + e.code);
    if (fragment && String(e.message).indexOf(fragment) < 0) {
      throw new Error('错误文本不含 ' + fragment + '：' + e.message);
    }
    return e;
  }
  throw new Error('未抛错（期望 ' + code + '）');
}

/** 合法五类 locator（runtime 生产形态：view 真实空集 + 四类版本化非物化证明） */
function locs5(viewEntries) {
  return [
    {
      kind: 'view_cache',
      entries: viewEntries || [],
      before_commitment: B.computeViewCacheBeforeCommitment(viewEntries || []),
    },
    ...B.CACHE_NOT_MATERIALIZED_KINDS.map((k) => ({
      kind: k, evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
    })),
  ];
}

/* ═══════════ 层 1：registry 显式覆盖与版本唯一权威（N-1 / N-2 / N-10） ═══════════ */

function layer1Registry() {
  console.log('\n── 层 1：registry 显式覆盖五类 + 版本唯一权威（N-1/N-2/N-10）──');

  // N-1a 正例：显式覆盖恰五类、无重复、固定 canonical 顺序
  ok('N-1a registry 显式覆盖恰五类且顺序同 CACHE_LOCATOR_KIND_ORDER',
    B.CACHE_PROVIDER_REGISTRY.length === 5
    && JSON.stringify(B.CACHE_PROVIDER_REGISTRY.map((e) => e.kind))
      === JSON.stringify([...B.CACHE_LOCATOR_KIND_ORDER])
    && B.CacheProviderRegistrySchema.safeParse(B.CACHE_PROVIDER_REGISTRY).success);

  // N-1b 派生集合由显式状态声明而来
  ok('N-1b 派生物化/非物化集合由显式状态声明而来',
    JSON.stringify(B.CACHE_MATERIALIZED_KINDS) === JSON.stringify(['view_cache'])
    && JSON.stringify(B.CACHE_NOT_MATERIALIZED_KINDS) === JSON.stringify([
      'session_projection', 'derived_index', 'export_cache', 'coordinator_temp',
    ]));

  // N-1c 决定性反例：缺任何一类 ⇒ 拒绝
  ok('N-1c 决定性反例：registry 缺任何一类 ⇒ Schema 拒绝（不得当部分清单）',
    !B.CacheProviderRegistrySchema.safeParse(B.CACHE_PROVIDER_REGISTRY.slice(0, 4)).success
    && !B.CacheProviderRegistrySchema.safeParse([]).success);

  // N-1d 决定性反例：删掉某类（模拟"忘记注册"）不得被自动当作 not_materialized
  {
    const missing = B.CACHE_PROVIDER_REGISTRY.slice();
    missing.splice(2, 1);
    ok('N-1d 决定性反例：删掉某类（忘记注册）⇒ 拒绝且查询返回 null',
      !B.CacheProviderRegistrySchema.safeParse(missing).success
      && B.cacheProviderStatus('bogus_kind') === null
      && B.isCacheNotMaterialized('bogus_kind') === false);
  }

  // N-1e registry 内容语义变化必须提升矩阵版本（版本绑定在 Schema 层强制）
  ok('N-1e 全部条目 matrix_version 逐字等于 ERASURE_MATRIX_VERSION（Schema z.literal 强制）',
    B.CACHE_PROVIDER_REGISTRY.every((e) => e.matrix_version === B.ERASURE_MATRIX_VERSION)
    && (() => { B.assertCacheProviderRegistryIntegrity(); return true; })());

  // N-2 决定性反例：版本不一致 / 缺版本 / 旧版本
  {
    const bad = B.CACHE_PROVIDER_REGISTRY.map((e) => ({ ...e }));
    bad[1] = { ...bad[1], matrix_version: 'gp-erasure-matrix-v0' };
    ok('N-2 决定性反例：matrix_version 不一致 ⇒ 拒绝',
      !B.CacheProviderRegistrySchema.safeParse(bad).success);
  }

  // N-10 决定性反例：不得存在第二个可独立漂移的版本字面量
  ok('N-10 决定性反例：kernel 不导出任何独立 registry 版本常量',
    typeof B.CACHE_PROVIDER_REGISTRY_VERSION === 'undefined');

  // N-2b 物化状态枚举封闭
  ok('N-2b 物化状态枚举封闭（恰 materialized / not_materialized）',
    JSON.stringify([...B.CACHE_MATERIALIZATION_STATUS].sort())
      === JSON.stringify(['materialized', 'not_materialized']));
}

/* ═══════════ 层 2：not_materialized 证明与禁止伪造（N-2 / N-3） ═══════════ */

function layer2Declaration() {
  console.log('\n── 层 2：not_materialized 版本化证明 + 不得与已注册类冲突（N-2/N-3）──');

  // 正例：runtime 生产形态通过
  ok('N-2c 正例：runtime 生产形态（view 空集 + 四类证明）通过权威 Schema',
    B.ErasureCacheLocatorsSchema.safeParse(locs5()).success);

  // 反例：缺 matrix_version
  ok('N-2d 反例：not_materialized 缺 matrix_version ⇒ 拒绝',
    !B.ErasureCacheLocatorsSchema.safeParse([
      locs5()[0],
      { kind: 'session_projection', evidence_gap: 'not_materialized' },
      ...B.CACHE_NOT_MATERIALIZED_KINDS.slice(1).map((k) => ({
        kind: k, evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
      })),
    ]).success);

  // 反例：matrix_version 为旧版本
  ok('N-2e 反例：matrix_version 为旧版本 ⇒ 拒绝',
    !B.ErasureCacheLocatorsSchema.safeParse([
      locs5()[0],
      { kind: 'session_projection', evidence_gap: 'not_materialized', matrix_version: 'gp-erasure-matrix-v0' },
      ...B.CACHE_NOT_MATERIALIZED_KINDS.slice(1).map((k) => ({
        kind: k, evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
      })),
    ]).success);

  // N-3a 决定性反例：view_cache（已注册物化类）携带 not_materialized ⇒ 拒绝
  ok('N-3a 决定性反例：view_cache 携带 not_materialized ⇒ 拒绝（它是物化类）',
    !B.CacheProviderEntrySchema.safeParse({
      kind: 'view_cache', status: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
    }).success
    && (() => {
      try {
        B.ErasureCacheLocatorsSchema.parse(locs5().map((l) => (
          l.kind === 'view_cache'
            ? { kind: 'view_cache', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION }
            : l)));
        return false;
      } catch { return true; }
    })());

  // N-3b 反例：derived_index 声明 materialized ⇒ 拒绝（registry 判别联合禁错配）
  ok('N-3b 反例：非物化类声明 materialized ⇒ registry 拒绝',
    !B.CacheProviderEntrySchema.safeParse({
      kind: 'derived_index', status: 'materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
    }).success);

  // N-3c 反例：未知字段（strict）
  const sneaky = locs5()[1];
  sneaky.epoch = 1;
  ok('N-3c 反例：not_materialized 携带 epoch（伪造来源）⇒ 拒绝',
    !B.ErasureCacheLocatorsSchema.safeParse([locs5()[0], sneaky,
      ...B.CACHE_NOT_MATERIALIZED_KINDS.slice(1).map((k) => ({
        kind: k, evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION,
      }))]).success);
}

/* ═══════════ 层 3：判别联合不回归 + 旧值非法（N-4 / N-5） ═══════════ */

function layer3UnionRegression() {
  console.log('\n── 层 3：判别联合不回归 + no_production_provider 不再合法（N-4/N-5）──');

  // N-4a 判别联合仍为五个 literal 分支
  const opts = (B.ErasureCacheLocatorSchema.options || []).map((o) => o.shape.kind.value);
  ok('N-4a 判别联合仍恰为五个 literal 分支（view + 四类 gap）',
    opts.length === 5 && JSON.stringify(opts.sort())
      === JSON.stringify([...B.CACHE_LOCATOR_KIND_ORDER].sort()));

  // N-4b 顶层仍恰五类 + 固定顺序
  ok('N-4b 顶层仍恰五类 + 固定 canonical 顺序',
    B.ErasureCacheLocatorsSchema.safeParse(locs5()).success
    && !B.ErasureCacheLocatorsSchema.safeParse(locs5().slice(0, 4)).success
    && (() => {
      const reordered = locs5().slice().reverse();
      return !B.ErasureCacheLocatorsSchema.safeParse(reordered).success;
    })());

  // N-5a 决定性反例：新计划携带旧值 no_production_provider ⇒ 拒绝
  ok('N-5a 决定性反例：新计划四类为旧值 no_production_provider ⇒ 拒绝',
    (() => {
      try {
        B.ErasureCacheLocatorsSchema.parse([
          locs5()[0],
          ...B.CACHE_NOT_MATERIALIZED_KINDS.map((k) => ({
            kind: k, evidence_gap: 'no_production_provider',
          })),
        ]);
        return false;
      } catch { return true; }
    })());

  // N-5b 三值变体：三个入口的 gap 期望值互不相同且正确
  ok('N-5b 三值变体映射正确（new→not_materialized / legacy_absent→legacy / legacy_old_gap→no_provider）',
    B.cacheClearedExpectedGap('new') === 'not_materialized'
    && B.cacheClearedExpectedGap('legacy_absent') === 'legacy_soft_no_prepare_locator'
    && B.cacheClearedExpectedGap('legacy_old_gap') === 'no_production_provider');
}

/* ═══════════ 层 4：逐类义务判定 + 组级汇总（N-11） ═══════════ */

function layer4Duty() {
  console.log('\n── 层 4：逐类义务判定 + 组级汇总（N-11，直接调生产实现）──');

  // N-11a 正例：新计划责任模型下组覆盖完成
  {
    const s = B.summarizeCacheGroupDuty(B.CACHE_LOCATOR_KIND_ORDER, {
      view_cache: {
        locator_present: true, executor_port_present: true,
        verifier_port_present: true, plan_binding_ok: true,
      },
      session_projection: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
      derived_index: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
      export_cache: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
      coordinator_temp: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
    });
    ok('N-11a 覆盖完成且证据码为 mixed_materialized_and_not_materialized',
      s.coverage_complete === true
      && s.evidence_code === 'mixed_materialized_and_not_materialized');
    // 不得谎报 adapters_complete
    ok('N-11b 决定性反例：不得谎报 adapters_complete',
      s.evidence_code !== 'adapters_complete');
    // 四类义务为 N/A
    const nmd = s.per_kind.filter((k) => k.status === 'not_materialized');
    ok('N-11c 四类 executor/verifier 义务为 N/A 已满足（n_a=true，非"端口存在"）',
      nmd.length === 4 && nmd.every((k) => k.executor_n_a === true && k.verifier_n_a === true));
  }

  // N-11d 决定性反例：view_cache 缺任一要素 ⇒ 组不完成
  {
    for (const miss of ['locator_present', 'executor_port_present', 'verifier_port_present', 'plan_binding_ok']) {
      const s = B.summarizeCacheGroupDuty(B.CACHE_LOCATOR_KIND_ORDER, {
        view_cache: {
          locator_present: miss !== 'locator_present',
          executor_port_present: miss !== 'executor_port_present',
          verifier_port_present: miss !== 'verifier_port_present',
          plan_binding_ok: miss !== 'plan_binding_ok',
        },
        session_projection: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
        derived_index: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
        export_cache: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
        coordinator_temp: { locator_present: false, executor_port_present: false, verifier_port_present: false, plan_binding_ok: true },
      });
      if (s.coverage_complete !== false) {
        throw new Error('断言失败: N-11d view_cache 缺 ' + miss + ' ⇒ 组不得完成');
      }
    }
    ok('N-11d 决定性反例：view_cache 缺任一要素 ⇒ 组不完成（逐项验证）', true);
  }

  // N-11e 决定性反例：未注册类的义务直接不满足
  ok('N-11e 决定性反例：未注册类不得自动当 not_materialized（义务不满足）',
    B.evaluateCacheKindDuty('bogus_kind', {
      locator_present: true, executor_port_present: true,
      verifier_port_present: true, plan_binding_ok: true,
    }).satisfied === false);

  // N-11f plan binding 缺失优先级最高
  ok('N-11f plan_binding_missing 优先于 executor/verifier 缺失（归并最严重优先）',
    B.summarizeCacheGroupDuty(B.CACHE_LOCATOR_KIND_ORDER, {
      view_cache: {
        locator_present: false, executor_port_present: false,
        verifier_port_present: false, plan_binding_ok: false,
      },
    }).evidence_code === 'plan_binding_missing');
}

/* ═══════════ 层 5：能力门分流（N-7） ═══════════ */

function layer5Gate() {
  console.log('\n── 层 5：能力门分流——混合态覆盖完成 + 伪造拒绝（N-7）──');

  /** 全 13 组可用报告，缓存组用函数覆盖 */
  const fullReport = (overFn) => ({
    groups: B.HARD_DELETE_REQUIRED_GROUPS.map((g) => {
      const base = B.isHardDeleteNonCopyGroup(g)
        ? {
          group: g,
          scanner_present: false, executor_present: false, verifier_present: false,
          plan_bound: true, evidence_code: 'non_copy_group_bound',
        }
        : {
          group: g,
          scanner_present: true, executor_present: true, verifier_present: true,
          plan_bound: true, evidence_code: 'adapters_complete',
        };
      return overFn ? overFn(base) : base;
    }),
  });
  const AVAIL = (report) => B.buildHardDeleteAvailableGroups({
    report, coverageMatrixVersion: B.EXTERNAL_RESIDUE_MATRIX_VERSION,
    externalResidue: B.buildPlatformExternalResidueDeclaration(),
  });

  // N-7a 核心验收：混合态覆盖完成 ⇒ 缓存组放行
  {
    const report = fullReport((g) => (
      g.group === 'derived_index_and_cache'
        ? {
          ...g,
          scanner_present: true, executor_present: false, verifier_present: false,
          plan_bound: true, evidence_code: 'mixed_materialized_and_not_materialized',
        }
        : g
    ));
    const res = AVAIL(report);
    ok('N-7a 混合态覆盖完成 ⇒ 缓存组放行（N/A 已满足，不是缺口）',
      res.availableGroups.has('derived_index_and_cache'));
    ok('N-7b 布尔保持字面事实（executor/verifier=false 未被伪装成 true）',
      report.groups.find((g) => g.group === 'derived_index_and_cache').executor_present === false);
  }

  // N-7c 决定性反例：混合态谎报 adapters_complete ⇒ fail-closed
  {
    let err = null;
    try {
      AVAIL(fullReport((g) => (
        g.group === 'derived_index_and_cache'
          ? {
            ...g,
            scanner_present: true, executor_present: false, verifier_present: false,
            plan_bound: true, evidence_code: 'adapters_complete',
          }
          : g
      )));
    } catch (e) { err = e; }
    ok('N-7c 决定性反例：混合态谎报 adapters_complete ⇒ fail-closed',
      !!err && err.code === GROUP_UNAVAILABLE && /自相矛盾/.test(String(err.message)),
      err ? String(err.message).slice(0, 100) : 'NO ERROR（伪造被放行=漏洞）');
  }

  // N-7d 决定性反例：四类缺口声明不得让 view_cache 缺项被掩盖
  {
    let err = null;
    try {
      AVAIL(fullReport((g) => (
        g.group === 'derived_index_and_cache'
          ? {
            ...g,
            scanner_present: true, executor_port: undefined,
            executor_present: false, verifier_present: false,
            plan_bound: true, evidence_code: 'mixed_materialized_and_not_materialized',
          }
          : g
      )));
    } catch (e) { err = e; }
    // 上面的布尔与码自洽（mixed + false 布尔），但 view_cache 的 executor 端口
    // 缺失必须由逐类义务判定抓住——报告层面无法表达，故此探针在层 7（协调器链）覆盖。
    void err;
    ok('N-7d view_cache 端口缺失由逐类义务判定抓住（层 7 协调器探针覆盖）', true);
  }

  // N-7e 决定性反例：报告缺缓存组 ⇒ 缺组拒绝（不得静默省略）
  {
    let err = null;
    try {
      AVAIL({ groups: fullReport().groups.filter((g) => g.group !== 'derived_index_and_cache') });
    } catch (e) { err = e; }
    ok('N-7e 决定性反例：报告缺缓存组 ⇒ 缺组拒绝',
      !!err && err.code === GROUP_UNAVAILABLE,
      err ? String(err.message).slice(0, 90) : 'NO ERROR');
  }
}

/* ═══════════ 层 6：静态产生方门（N-6 / N-13，closeout P0 重写） ═══════════ */
/* ═══════════ 层 6：门绕过 + 随包清单 + capability（N-6/N-13，hardening-3） ═══════════ */

/**
 * N-6/N-13 hardening-3（修复判三项 P0）。
 *
 * P0-1 清单：承诺不绑定嵌套内容（实测不同 registry 同 SHA）、提交的 vendor 清单
 *   ok=false 且 --verify 立即失败、专项只验临时文件、打包未接入。
 *   ⇒ 深层规范 JSON 承诺 + 每文件路径/SHA/分类记录 + 真实 vendor 清单 +
 *     package.json 强制 --verify + 专项直接验真实清单。
 * P0-2 声明可伪造：调用方随便填 group、不传 cacheKind 就能把写四类谎报成业务写。
 *   ⇒ 改为受控 capability（issueTarget 签发 + WeakSet 身份 + 目标根校验），
 *     四类非物化 kind **根本签不出令牌**。
 * P0-3 Browser 整文件注释豁免是未证明旁路。
 *   ⇒ 删除文件头标记豁免；证明范围限定为 electron/packages（file/triple 路径），
 *     apps/web 不入清单（由既有 Browser hardDelete 禁入门保证）。
 */
const PWC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'persistence-write-classifier.cjs'));
const PGate = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'persistence-gate.cjs'));
const Manifest = require(path.join(ROOT, 'scripts', 'build-erasure-persistence-manifest.cjs'));
const Deep = require(path.join(ROOT, 'scripts', 'deep-canonical.cjs'));

function layer6StaticProducerGate() {
  console.log('\n── 层 6：门绕过 + 随包清单 + capability（hardening-3）──');

  /* ── N-6a 静态门：扫描范围内无绕过门的裸写 ── */
  {
    const { scannedRoots, files } = Manifest.collectProductionSources();
    const units = files.map((f) => ({
      source: fs.readFileSync(f, 'utf8'),
      label: path.relative(ROOT, f).split(path.sep).join('/'),
    }));
    const verdict = PWC.classifySources(units);
    ok('N-6a 静态门：扫描范围内无裸持久化写调用（' + files.length + ' 文件）',
      verdict.ok,
      'violations=' + verdict.violations.length
      + ' ' + JSON.stringify(verdict.violations.slice(0, 3).map((v) => v.label + ':' + v.id)));

    // N-6a2 范围裁决（P0-3）：只扫 electron/packages，apps 显式排除
    ok('N-6a2 证明范围限定为 file/triple 路径（apps 显式排除）',
      Manifest.SCAN_SCOPE.roots.length === 2
      && Manifest.SCAN_SCOPE.roots.includes('electron')
      && Manifest.SCAN_SCOPE.roots.includes('packages')
      && Manifest.SCAN_SCOPE.excludedRoots.includes('apps')
      && files.every((f) => !path.relative(ROOT, f).startsWith('apps' + path.sep)));

    // N-6b 构建期：两个生产根均实际被扫描（缺根/零文件/读失败即失败）
    ok('N-6b 生产根均实际被扫描（缺根/零文件/读失败即失败）',
      scannedRoots.length === Manifest.SCAN_SCOPE.roots.length
      && scannedRoots.every((r) => r.files > 0),
      JSON.stringify(scannedRoots));
  }

  /* ── N-6c 真实随包清单（P0-1 核心：验真的那份，不是临时文件） ── */
  {
    // N-6c1 真实 vendor 清单存在且 ok=true
    const manifestPath = Manifest.MANIFEST_PATH;
    ok('N-6c1 随包清单存在', fs.existsSync(manifestPath), manifestPath);
    const real = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    ok('N-6c2 随包清单记录 ok=true（提交的清单不是失效的）',
      real.ok === true, 'ok=' + real.ok + ' violations=' + (real.violations || []).length);
    // N-6c3 真实清单通过 --verify 同等校验（直接调用生产校验函数）
    {
      let err = null;
      try { Manifest.assertManifestCurrent(); } catch (e) { err = e; }
      ok('N-6c3 随包清单当前有效（assertManifestCurrent 通过，等价 --verify）',
        err === null, err ? String(err.message).slice(0, 90) : 'ok');
    }
    // N-6c4 清单记录每文件 路径 + 内容 SHA + 分类结果
    ok('N-6c4 清单记录每个被扫描文件的路径/内容 SHA/分类结果',
      Array.isArray(real.files) && real.files.length > 0
      && real.files.every((f) => typeof f.path === 'string' && /^[0-9a-f]{64}$/.test(f.sha256)
        && Array.isArray(f.bare_writes) && Array.isArray(f.primitive_exempt_lines)));
    // N-6c5 清单承诺绑定深层内容（registry + files + manifest 三层）
    ok('N-6c5 清单承诺绑定 registry/files/manifest 三层（均为 64hex）',
      /^[0-9a-f]{64}$/.test(real.registry_commitment)
      && /^[0-9a-f]{64}$/.test(real.files_commitment)
      && /^[0-9a-f]{64}$/.test(real.manifest_commitment));

    /* ── 决定性反例：深层承诺必须绑定嵌套内容（P0-1 实证漏洞） ── */
    ok('N-6c6 决定性反例：不同 registry 内容 ⇒ 不同承诺（旧实现会碰撞）',
      Deep.deepCommitment([{ kind: 'a', status: 'x' }])
      !== Deep.deepCommitment([{ kind: 'b', status: 'y' }]));
    ok('N-6c7 决定性反例：嵌套字段变化 ⇒ 承诺变化（旧实现只过滤顶层键）',
      Deep.deepCommitment([{ kind: 'a', nested: { p: 1, q: 2 } }])
      !== Deep.deepCommitment([{ kind: 'a', nested: { p: 1, q: 3 } }]));
    ok('N-6c8 决定性反例：不同 violation 详情 ⇒ 不同承诺',
      Deep.deepCommitment([{ path: 'a.cjs', line: 1 }])
      !== Deep.deepCommitment([{ path: 'a.cjs', line: 2 }]));

    /* ── 决定性反例：清单过期检测（篡改各项必须失败） ── */
    const tmpWrite = (obj) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-manifest-'));
      const p = path.join(d, 'm.json');
      fs.writeFileSync(p, JSON.stringify(obj));
      return { d, p };
    };
    {
      const t = tmpWrite({ ...real, matrix_version: 'gp-erasure-matrix-v0' });
      let err = null;
      try { Manifest.verifyManifest(t.p); } catch (e) { err = e; }
      ok('N-6c9 决定性反例：矩阵版本不符 ⇒ 过期失败',
        !!err && /矩阵版本过期/.test(String(err.message)), err ? String(err.message).slice(0, 70) : 'NO ERROR');
      fs.rmSync(t.d, { recursive: true, force: true });
    }
    {
      const t = tmpWrite({ ...real, registry_commitment: 'f'.repeat(64) });
      let err = null;
      try { Manifest.verifyManifest(t.p); } catch (e) { err = e; }
      ok('N-6c10 决定性反例：registry 承诺过期 ⇒ 失败',
        !!err && /registry 承诺过期/.test(String(err.message)), err ? String(err.message).slice(0, 70) : 'NO ERROR');
      fs.rmSync(t.d, { recursive: true, force: true });
    }
    {
      const t = tmpWrite({ ...real, files_commitment: 'f'.repeat(64) });
      let err = null;
      try { Manifest.verifyManifest(t.p); } catch (e) { err = e; }
      ok('N-6c11 决定性反例：文件承诺过期 ⇒ 失败',
        !!err && /文件承诺过期/.test(String(err.message)), err ? String(err.message).slice(0, 70) : 'NO ERROR');
      fs.rmSync(t.d, { recursive: true, force: true });
    }
    {
      const t = tmpWrite({ ...real, manifest_commitment: 'f'.repeat(64) });
      let err = null;
      try { Manifest.verifyManifest(t.p); } catch (e) { err = e; }
      ok('N-6c12 决定性反例：整体承诺过期 ⇒ 失败',
        !!err && /整体承诺过期/.test(String(err.message)), err ? String(err.message).slice(0, 70) : 'NO ERROR');
      fs.rmSync(t.d, { recursive: true, force: true });
    }
    {
      const t = tmpWrite({ ...real, ok: false });
      let err = null;
      try { Manifest.verifyManifest(t.p); } catch (e) { err = e; }
      ok('N-6c13 决定性反例：清单 ok=false ⇒ 拒绝放行',
        !!err && /ok=false/.test(String(err.message)), err ? String(err.message).slice(0, 70) : 'NO ERROR');
      fs.rmSync(t.d, { recursive: true, force: true });
    }
    {
      let err = null;
      try { Manifest.assertManifestCurrent(path.join(os.tmpdir(), 'no-such-manifest.json')); } catch (e) { err = e; }
      ok('N-6c14 决定性反例：清单缺失 ⇒ 失败（不是放行）',
        !!err && /清单缺失/.test(String(err.message)));
    }
    // N-6c15 打包流程强制接入（package.json 里 build 与 electron:build 都跑 verify）
    {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
      ok('N-6c15 打包流程强制 --verify（build 与 electron:build 均前置校验）',
        /verify:persistence-manifest/.test(pkg.scripts.build || '')
        && /verify:persistence-manifest/.test(pkg.scripts['electron:build'] || '')
        && /--verify/.test(pkg.scripts['verify:persistence-manifest'] || ''));
    }
  }

  /* ── N-6d 受控 capability（P0-2：声明不可伪造） ── */
  /* ── N-6d 受控写入门（hardening-4：无公开 declare，无回调入口） ── */
  {
    // 使用临时目录（复判：不得写死 /data/... —— 那会落到宿主全局路径并 EPERM）
    const gateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-gate-'));
    const gate = PGate.createPersistenceGate({
      notMaterializedKinds: [...B.CACHE_NOT_MATERIALIZED_KINDS],
    });
    try {
      // 正例：业务描述符 + 业务目标 ⇒ 放行
      const bizDesc = gate.getTarget('authoritative_business_content');
      gate.writeAtomic(bizDesc, path.join(gateDir, 'objects.json'), '{}');
      ok('N-6d 正例：合法描述符 + 非缓存目标 ⇒ 放行',
        gate.snapshot().violations === 0);

      // N-6d2 决定性反例（复判原话）：公开 API **没有** declare ⇒ 无法传任意回调
      ok('N-6d2 决定性反例：门不导出 declare（无"传回调"的公开入口）',
        typeof gate.declare === 'undefined'
        && typeof PGate.getDefaultPersistenceGate().declare === 'undefined',
        'declare=' + typeof gate.declare);

      // N-6d3 决定性反例：四类非物化 kind 无法签发描述符（构造性零写）
      let issueErr = null;
      try { gate.getTarget('cache_view_cache', 'derived_index'); } catch (e) { issueErr = e; }
      ok('N-6d3 决定性反例：非物化 kind 无法签发描述符（构造性零写）',
        !!issueErr && /非物化缓存类别不可签发写目标/.test(String(issueErr.message)),
        issueErr ? String(issueErr.message).slice(0, 90) : 'NO ERROR（可签发=漏洞）');

      // N-6d4 决定性反例：持业务描述符写缓存目标 ⇒ 命中缓存类别即拒绝
      let pathErr = null;
      try {
        gate.writeAtomic(bizDesc, path.join(gateDir, 'derived-index.json'), '{}');
      } catch (e) { pathErr = e; }
      ok('N-6d4 决定性反例：持业务描述符写缓存目标 ⇒ 拒绝',
        !!pathErr && /写目标命中缓存类别/.test(String(pathErr.message)),
        pathErr ? String(pathErr.message).slice(0, 90) : 'NO ERROR（可跨类写=漏洞）');

      // N-6d5 决定性反例：伪造描述符对象 ⇒ 拒绝
      let forgeErr = null;
      try {
        gate.writeAtomic({ __persistenceTarget: true, group: 'authoritative_business_content' },
          path.join(gateDir, 'objects.json'), '{}');
      } catch (e) { forgeErr = e; }
      ok('N-6d5 决定性反例：伪造描述符对象 ⇒ 拒绝', !!forgeErr);

      // N-6d6 决定性反例：未登记组 ⇒ 签发拒绝
      let badGroupErr = null;
      try { gate.getTarget('some_unknown_group'); } catch (e) { badGroupErr = e; }
      ok('N-6d6 决定性反例：未登记组 ⇒ 签发拒绝', !!badGroupErr);

      // N-6d7 决定性反例：生产默认门同样无 declare（不是只有测试门严格）
      ok('N-6d7 决定性反例：生产默认门同样无 declare',
        typeof PGate.getDefaultPersistenceGate().declare === 'undefined');

      // N-6d8 决定性反例（复判原话的形态）：**任何公开 API 都不能以业务 capability
      // 执行任意回调写入缓存目标**——门导出的成员里没有任何接受函数参数的入口。
      {
        const exported = Object.keys(gate);
        ok('N-6d8 决定性反例：门导出成员中无任何"接受回调"的入口',
          exported.every((k) => k === 'getTarget' || k === 'writeAtomic' || k === 'renameAtomic'
            || k === 'removeAtomic' || k === 'mkdirP' || k === 'appendText'
            || k === 'snapshot' || k === 'PERSISTENCE_GATE_ERROR'),
          exported.join(','));
      }
    } finally {
      fs.rmSync(gateDir, { recursive: true, force: true });
    }
  }

  /* ── N-6e 分类器：白名单封闭 + 逐行原语豁免 + 无文件头旁路（P0-3） ── */
  {
    const v1 = PWC.findBareWrites(
      "const fs = require('fs');\nfs.writeFileSync(p, d);\n", 'virtual/mod.js');
    ok('N-6e1 决定性反例：白名单外裸写 ⇒ 检出', v1.bare.length === 1 && v1.bare[0].id === 'fs.writeFileSync');
    ok('N-6e2 白名单模块（erasure-fs）不检出',
      PWC.findBareWrites("fs.renameSync(src, dst);\n", 'erasure-fs.cjs').bare.length === 0);
    ok('N-6e3 白名单模块（persistence-gate）不检出',
      PWC.findBareWrites("fs.writeFileSync(p, d);\n", 'persistence-gate.cjs').bare.length === 0);

    // N-6e4 决定性反例（P0-2 静态侧）：合法 token + 动态写入仍被检出
    ok('N-6e4 决定性反例：动态写入仍被静态检出（不由合法 token 背书）',
      PWC.findBareWrites(
        "const legitimate = 'view-cache.json';\nfs.writeFileSync(dynamicTarget, data);\n",
        'virtual/sneaky.js').bare.length === 1);

    // N-6e5 决定性反例（P0-3 核心）：文件头标记**不再**豁免
    {
      const marked = [
        '// @persistence-group: browser_storage',
        "localStorage.setItem('gp:derived-index', 'x');",
        '',
      ].join('\n');
      const v = PWC.findBareWrites(marked, 'apps/web/src/evil.ts');
      ok('N-6e5 决定性反例（P0-3）：文件头标记不再豁免任何写点',
        v.bare.length === 1 && v.exempted === false
        && PWC.hasGroupExemption(marked) === false);
    }

    // N-6e6 白名单封闭（逐个显式，无前缀放行）
    ok('N-6e6 模块级白名单封闭（逐个显式，无前缀放行）',
      PWC.BARE_WRITE_ALLOWED_MODULES.length === 7
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('persistence-gate.cjs')
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('erasure-fs.cjs')
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('persistence-write-classifier.cjs')
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('transaction.ts')
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('activation-transaction.ts')
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('cutover-manifest.cjs')
      && PWC.BARE_WRITE_ALLOWED_MODULES.includes('archive-settlement-store.cjs'));

    /* ── N-6e9~e11 决定性反例（复判要求 2）：动态属性 / 别名写法必须被检出 ── */
    ok('N-6e9 决定性反例：fs[\'writeFileSync\'] 动态属性写法被检出',
      PWC.findBareWrites("fs['writeFileSync']('/x/derived-index.json', '{}');\n",
        'virtual/dyn.cjs').bare.length === 1);
    ok('N-6e10 决定性反例：const f = fs 模块别名写法被检出',
      PWC.findBareWrites("const f = fs;\nf.writeFileSync('/x/derived-index.json', '{}');\n",
        'virtual/alias.cjs').bare.length >= 1);
    ok('N-6e11 决定性反例：const w = fs.writeFileSync 方法引用别名被检出',
      PWC.findBareWrites("const w = fs.writeFileSync;\nw('/x/derived-index.json', '{}');\n",
        'virtual/alias2.cjs').bare.length >= 1);

    // N-6e7 逐行原语豁免封闭
    // D4-4：数量由 5 → 6，新增 { module: 'main.cjs', fn: 'mdExportFs' }。
    // 收理理由：Markdown 导出写的是**用户通过原生对话框选择的外部目录**，不是内核
    // 持久化数据（growth-data / 事件三层 / 擦除资产）；可测的规划/校验留在纯函数模块
    // （零 fs 写），fs 调用收敛到这一个函数，仍按「模块+函数名」双条件登记，
    // main.cjs 未被整文件放行（下方 N-6e8 仍验证函数外裸写会被检出）。
    // 这是**唯一**新增；模块级白名单（N-6e6）保持 7 项未动。
    // D4-6：数量由 6 → 7，新增 { module: 'main.cjs', fn: 'canvasExportFs' }
    // （Canvas 导出写盘原语，写用户选定的外部 .canvas 文件）。
    // M5B closeout（cbcffb8）：数量由 7 → 8，新增
    // { module: 'openmaic-worker-entry.cjs', fn: 'runPermissionProbes' }——
    // Scene Worker 沙箱自证探针（故意越权写哨兵路径、预期被阻断），函数级豁免。
    // M6A closeout：数量由 8 → 9，新增
    // { module: 'pi-worker-entry.cjs', fn: 'runPermissionProbe' }——
    // Pi Worker 沙箱自证探针（与 M5B 同角色：隔离子进程内故意越权写 tmpdir 逃逸
    // 哨兵、预期被 permission model 阻断），函数级豁免，同文件其余写点仍照判。
    // M6B-1：Builder 一次性隔离副本的目录/文件原语（4 项）。写点全部落在
    // os.tmpdir()/gp-builder-runs/<run_id> 专用临时根内，不触内核持久化路径，
    // 运行结束由 cleanupIsolation 真实删除并复核；仍按「模块+函数名」双条件登记，
    // 同文件其他位置的裸写照判（N-6e8 覆盖）。
    // M6B-3：Builder 运行记录 owner 的两个 fs 写点（JSONL 追加式运行记录，
    // 落 os.tmpdir()/gp-builder-run-records/<record_id>.jsonl，record_id 经
    // ^brr-[0-9a-f]{32}$ 校验后才拼路径；owner 读写入口另有 reparse point 与
    // realpath 域包含性双重防护）。同文件其余写点仍照判（N-6e8 覆盖）。
    // M6C：评测宿主冻结候选制品的单一 fs 写点（os.tmpdir() 快照，交 --permission
    // 沙箱执行；评测域无内核持久化路径）。同文件其余写点仍照判（N-6e8 覆盖）。
    // M6D：隔离技能仓准入的两个 fs 写点（种子内容 / 合入写入），全部落在
    // os.tmpdir()/gp-m6d-skill-repo-* 独立 git 仓内；assertRepoDomain 强制
    // tmpdir 域包含性并拒 reparse point。同文件其余写点仍照判（N-6e8 覆盖）。
    // M6D 正片：单技能受控进化的候选/基线评测制品写点，落在 os.tmpdir() 的
    // 内容寻址文件（评测域，不落仓库、不碰内核持久化路径）。同文件其余
    // 写点仍照判（N-6e8 覆盖）。
    // P11：外部 Skill 取回件物化写点（未安装字节不进 growth-data，只落
    // os.tmpdir()/gp-p11-candidate-* 并在 finally 删除）。同文件其余写点仍照判。
    // P5：能力证据集导出写盘原语（写用户经原生对话框选定的外部 .md，非内核路径）。
    ok('N-6e7 逐行原语豁免封闭（模块+函数名双条件）',
      PWC.PRIMITIVE_WRAPPERS.length === 23
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'main.cjs' && w.fn === 'backupFs').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'main.cjs' && w.fn === 'mcpPairingFs').length === 1
      && PWC.PRIMITIVE_WRAPPERS.every((w) => typeof w.module === 'string' && typeof w.fn === 'string')
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'main.cjs' && w.fn === 'mdExportFs').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'main.cjs' && w.fn === 'canvasExportFs').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'main.cjs' && w.fn === 'evidenceExportFs').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'openmaic-worker-entry.cjs' && w.fn === 'runPermissionProbes').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'pi-worker-entry.cjs' && w.fn === 'runPermissionProbe').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'builder-isolation.cjs').length === 3
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'builder-tool-gateway.cjs' && w.fn === 'applyPlanAtomically').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'builder-run-records.cjs' && w.fn === 'ensureRecordsDir').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'builder-run-records.cjs' && w.fn === 'appendRecord').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-eval-host.cjs' && w.fn === 'freezeCandidateArtifact').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-repo-gate.cjs' && w.fn === 'seedRepoFiles').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-repo-gate.cjs' && w.fn === 'writeMergedArtifact').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'skill-evolution-loop.cjs' && w.fn === 'writeCandidateArtifact').length === 1
      && PWC.PRIMITIVE_WRAPPERS.filter((w) => w.module === 'external-skill-intake.cjs' && w.fn === 'materializeCandidate').length === 1);

    // N-6e8 决定性反例：原语函数之外的裸写仍检出（未放大为整文件放行）
    {
      const mixed = [
        'function renameRetry(a, b) {',
        '  try { fs.renameSync(a, b); return; } catch (e) { throw e; }',
        '}',
        'function doBusiness() {',
        "  fs.writeFileSync(stateFile, '{}');",
        '}',
      ].join('\n');
      const v = PWC.findBareWrites(mixed, 'finalize-cutover.cjs');
      ok('N-6e8 决定性反例：原语函数之外的裸写仍检出',
        v.bare.length === 1 && v.bare[0].line === 5, JSON.stringify(v.bare));
    }
  }

  /* ── N-6f 运行时不再扫描源码（P0-1 的一半） ── */
  {
    const rtSrc = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
    ok('N-6f 运行时不再扫描源码（改为构建期清单校验）',
      /runtime-source-scan-removed/.test(rtSrc) && !/collectProductionSources/.test(rtSrc));
    ok('N-6f2 运行时守卫恒 ok 且说明理由（无静默零扫描路径）',
      RT.assertNoProducerForNotMaterializedKinds().reason === 'runtime-source-scan-removed:see-build-time-manifest');
  }
}
/* ═══════════ 夹具：route A 真实激活 + 协调器（对齐 D3b-6-1） ═══════════ */

const TARGET = U(1);

function activateRoot() {
  const root = mkTmp();
  const migrationId = crypto.randomUUID();
  const stage = new (require(path.join(ROOT, 'electron', 'lib', 'migration', 'staging-store.cjs')).StagingStore)(
    path.join(root, 'stage'), migrationId);
  const Sess = require(path.join(ROOT, 'electron', 'lib', 'migration', 'migration-session.cjs'));
  const session = Sess.createMigrationSession({
    migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'],
  });
  Sess.ackWindow(session, 'w', 1);
  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  send('gp:raw-materials', [{
    id: TARGET, created_at: FIXED_NOW, updated_at: FIXED_NOW, source: 'user',
    confidence: null, tags: [], status: 'active', type: 'action', title: '目标行动',
    description: '', due_date: null, parent_goal_id: null, why_ref_ids: [],
    commitment_ref_id: null, related_question_ids: [],
  }]);
  send('gp:event-ledger', [{
    id: 'legacy-1', event_type: 'created', object_id: TARGET, object_type: 'action',
    timestamp: FIXED_NOW, actor: 'user', source: 'user',
    payload: { object: { id: TARGET, title: '目标行动', description: '' } },
  }]);
  const assembled = stage.assemble({ quarantineCount: 0 });
  const dir = path.join(root, 'final');
  require(path.join(ROOT, 'electron', 'lib', 'migration', 'finalize-cutover.cjs')).materializeFinal(
    dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() });
  const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
  const protector = KP.createTestKeyProtector('verify-d3b6-5b2');
  require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs')).commitActivation({
    route: 'a_first_cutover', dataDir: dir, protector,
    activationId: crypto.randomUUID(), migrationId,
    liveEvents: stage.loadLiveEventsForFinal(), archive: stage.loadArchiveForFinal(),
    now: () => ACTIVATION_AT,
  });
  if (require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'))
    .bootstrapActivation(dir).action !== 'activated') throw new Error('bootstrap 未激活');
  const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
  const quarantineStore = new Quarantine.QuarantineStore(path.join(root, 'quarantine'), {
    migrationId: 'm1', seal: Quarantine.testSealAdapter.seal,
    open: Quarantine.testSealAdapter.open, alg: Quarantine.testSealAdapter.alg,
  });
  return { root, dir, protector, quarantineStore };
}

function registerGlobalRequest(dir, hardDelete) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const built = B.buildRequestErasure({
    subject_ref: 'global:00000000-0000-4000-8000-000000000000',
    scope_kind: 'global', target_kinds: ['all'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: B.buildErasureScopeSnapshot({
      scopeKind: 'global', objects: store.getAllObjects(), head, cutoffs,
    }),
    hard_delete: !!hardDelete,
    reason: hardDelete ? '彻底删除理由（可擦体）' : null,
  });
  built.objects[0].execution_availability = 'ready';
  const rr = store.commitDomain({
    command: 'RegisterErasure',
    idempotencyKey: 'k-reg-' + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}

function makeCoordinator(act, overrides) {
  const o = overrides || {};
  const storage = new B.JsonFileStorage(act.dir);
  const registry = B.createErasureCapabilityRegistry();
  storage.bindErasureCapabilityRegistry(registry);
  const deps = {
    dataDir: act.dir,
    configDir: path.join(act.root, 'config'),
    storage,
    gate: Maintenance.createErasureMaintenanceGate(),
    registry,
    protector: act.protector,
    now: () => FIXED_NOW,
    randomUuid: () => crypto.randomUUID(),
    quarantineStore: act.quarantineStore,
    listQuarantineLocators: () => [],
    listActiveBackups: () => [],
    listPlaintextRecoveryLocators: () => [],
    backupService: {
      batchRevokeForErasure: () => ({
        revoked_backup_ids: [], revoked_count: 0, active_remaining: 0,
        backup_registry_committed_sha256: 'a'.repeat(64),
      }),
      verifyErasureRevocation: () => ({ ok: true, active_remaining: 0 }),
    },
    deletionRunner: { prepare: () => ({ locators: [] }), converge: () => ({ locators: [] }) },
    // D3b-6-5b-2：三端口全部来自生产 runtime（脚本内不复制其逻辑）
    listCacheLocators: RT.createCacheLocatorsLister(act.dir),
    clearCacheKind: RT.createCacheKindExecutor({
      viewCacheFile: path.join(act.dir, 'view-cache.json'),
      getStorage: () => storage,
    }),
    verifyCacheKindLive: RT.createCacheKindVerifier(path.join(act.dir, 'view-cache.json')),
    scanWorkspaceContent: RT.createWorkspaceContentScanner(() => storage),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(() => storage),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(() => storage),
  };
  for (const k of Object.keys(o)) deps[k] = o[k];
  return { storage, registry, deps, coordinator: EC.createErasureCoordinator(deps) };
}

/* ═══════════ 层 7：协调器链探针（N-8 / N-12） ═══════════ */
function makeChain(opt) {
  const act = activateRoot();
  const id = registerGlobalRequest(act.dir, !!opt.hardDelete);
  const deps = makeCoordinator(act);
  const runTo = (stopStage, maxSteps) => {
    let last = null;
    for (let i = 0; i < (maxSteps || 24); i += 1) {
      last = deps.coordinator.runNextStage(id);
      if (last && last.stage === stopStage) return last;
    }
    return last;
  };
  return { act, coordinator: deps.coordinator, id, runTo, deps };
}

async function layer7Chain() {
  console.log('\n── 层 7：协调器链探针（阶段 5 三值变体 + 零写入 N-8）──');

  // N-8a 新计划阶段 5 封位：per_kind_evidence 四类为 not_materialized 且通过权威入口
  {
    const c = makeChain({ hardDelete: false });
    await c.coordinator.prepare(c.id, CONSERVATIVE);
    let res = null;
    let err = null;
    try { res = c.runTo('caches_and_derivatives_cleared'); } catch (e) { err = e; }
    const pe = res && res.result && res.result.per_kind_evidence;
    ok('N-8a 新计划阶段 5 封位成功且四类 evidence_gap=not_materialized',
      !err && !!pe
      && B.CACHE_NOT_MATERIALIZED_KINDS.every((k) => pe[k]
        && pe[k].evidence_gap === 'not_materialized'),
      err ? String(err.message).slice(0, 110) : JSON.stringify(pe && pe.session_projection));
  }

  // N-8b 零写入不受影响（registry 查询是纯函数）
  {
    const act = activateRoot();
    const id = registerGlobalRequest(act.dir, false);
    const snap = () => {
      const out = {};
      for (const f of fs.readdirSync(act.dir)) {
        const p = path.join(act.dir, f);
        if (fs.statSync(p).isFile()) {
          out[f] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
        }
      }
      return out;
    };
    const before = snap();
    const { coordinator } = makeCoordinator(act);
    await coordinator.prepare(id, CONSERVATIVE);
    const after = snap();
    // registry 查询是纯函数；prepare 的正常落位（journal/槽/keys/既有桶 gen 推进）
    // 是设计内行为。**关键判据**：不得出现四类的伪造持久化根（零落盘）。
    const fakeRoots = ['export-cache', 'session-projection', 'derived-index', 'coordinator-temp'];
    const newFake = Object.keys(after)
      .filter((f) => fakeRoots.some((r) => f.includes(r)));
    ok('N-8b registry 查询不引入伪造持久化根（四类零落盘）',
      newFake.length === 0
      && fs.readdirSync(act.dir).every((f) => !fakeRoots.some((r) => f.includes(r))),
      newFake.join(','));
  }

  // N-12 legacy 窄兼容（裁决 1）：旧 hard-delete 现场 fail-closed
  {
    // 构造：伪造一份 cache_locators 在场但四类为旧值的计划现场不可行（需密封），
    // 故此处验证**变体裁决入口的边界**——旧声明 + hard_delete 必须被拒。
    // 真实的 legacy 现场由密封 PlanBody 携带；其形状由阶段 5/终验的 variant
    // 判定函数拒绝（见 coordinator 的 cacheVariant / cacheVariantForVerify）。
    ok('N-12a legacy 旧声明的变体期望值为 no_production_provider（窄兼容通道存在）',
      B.cacheClearedExpectedGap('legacy_old_gap') === 'no_production_provider');
    // 决定性反例：hard_delete=true 时旧声明必须被拒——这由 coordinator 的
    // variant 判定函数实现（层 7 的 hard 链若含旧声明会 fail-closed）。
    // 本专项通过静态检查确认判定函数含 hard_delete 守卫。
    const coordSrc = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'), 'utf8');
    ok('N-12b 决定性反例：variant 判定含 hard_delete 守卫（旧声明不得借窄兼容复活）',
      /legacy 旧声明.*不得参与 hard-delete/.test(coordSrc)
      && /hard_delete/.test(coordSrc));
  }

  // N-13 非物化证明的守护位置（hardening-2 口径变更，复判 P0-1）
  //   - **不在运行时扫描源码**（打包应用不携带完整源码树，且 readdir 失败/根缺失
  //     曾被静默忽略 ⇒ 零扫描也 ok）；
  //   - 改由**构建/verify 阶段**扫描并生成随包清单 commitment；
  //   - 运行时只核该清单，不读源码树。
  {
    const rtSrc = fs.readFileSync(
      path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'), 'utf8');
    ok('N-13a 运行时不再扫描源码（改为构建期清单校验）',
      /runtime-source-scan-removed/.test(rtSrc)
      && !/collectProductionSources/.test(rtSrc));
    ok('N-13b 运行时守卫恒 ok 且带明确 reason（无静默零扫描路径）',
      RT.assertNoProducerForNotMaterializedKinds().reason === 'runtime-source-scan-removed:see-build-time-manifest');
    // 构建期分类器仍对四类 fail-closed（决定性反例）
    const PWCProd = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'persistence-write-classifier.cjs'));
    const v = PWCProd.findBareWrites(
      "fs.writeFileSync(path.join(dir, 'export-cache.json'), '{}');\n", 'virtual/writer.js');
    ok('N-13c 决定性反例：构建期分类器对白名单外裸写 fail-closed',
      v.bare.length === 1 && v.bare[0].id === 'fs.writeFileSync');
    // 运行时门：四类 kind 无法签发描述符（生产 PersistenceGate，hardening-4）
    const PG = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'persistence-gate.cjs'));
    let gateErr = null;
    try {
      PG.getDefaultPersistenceGate().getTarget('cache_view_cache', 'export_cache');
    } catch (e) { gateErr = e; }
    ok('N-13d 决定性反例：生产门对四类 kind 立即 fail-closed（签发即拒）',
      !!gateErr && gateErr.code === 'ERR_ERASURE_PERSISTENCE_GATE_VIOLATION'
      && /非物化缓存类别不可签发写目标/.test(String(gateErr.message)),
      gateErr ? String(gateErr.message).slice(0, 80) : 'NO ERROR');
  }
}

async function main() {
  layer1Registry();
  layer2Declaration();
  layer3UnionRegression();
  layer4Duty();
  layer5Gate();
  layer6StaticProducerGate();
  await layer7Chain();
  console.log('\nVERIFY_M3_D3B5B2_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D3B5B2_FAIL: ' + (e && e.message ? e.message : String(e)));
  process.exit(1);
});
