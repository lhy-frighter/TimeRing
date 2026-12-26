'use strict';
/**
 * P8「跨场景多视角汇总」契约专项（纯 Node，无 Electron、无网络）。
 *
 * 覆盖开工卡 P8 里**可以在离线证明**的部分：
 *   A. kernel 状态机：2–4 个场景、重复拒绝、问题必填、revision 递增、
 *      刷新不清采纳、采纳整批覆盖、未知引用/失效引用一律稳定码。
 *   B. 视角卡活体解析：证据对象被删/被归档 → invalid + 原因；判断出处全失效 →
 *      清空摘要（不搬正文）；视角本身缺运行 → unavailable_reason 三值。
 *   C. 张力：三类机械可判；只并列不排序；共享依据跨两个视角才报。
 *   D. 部分完成：某场景没跑过 → 该视角 unavailable=no_run，其余照常并列。
 *   E. 存储：信封严格（未知键拒绝、损坏 fail-closed）、一问题一场景集一份、
 *      重复创建返回既有、删除整套。
 *   F. 擦除闭包：场景被擦 → 摘视角；剩一个场景 → 整份删除；对象被擦 →
 *      清掉该条文本但保留引用；plan 在、执行缺失 → DRIFT 不猜写。
 *   G. 静态接线门：主进程命令族、渲染端白名单、页面 test-id、侧栏第 8 项、
 *      首页接线、D3b 冻结片 erasure 白名单、协调器闭包、汇总不进 kernel 对象。
 *
 * 运行：node scripts/verify-p8-scene-synthesis.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function throwsCode(name, code, fn) {
  try {
    fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 140));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}
function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const K = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const Ev = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-scene-synthesis.cjs'));
const Ys = require(path.join(ROOT, 'electron', 'lib', 'scene', 'scene-synthesis.cjs'));

const NOW = '2026-12-04T10:00:00.000Z';
const LATER = '2026-12-04T11:00:00.000Z';
const EVEN_LATER = '2026-12-04T12:00:00.000Z';

const INST_A = '11111111-1111-4111-8111-111111111111';
const INST_B = '22222222-2222-4222-8222-222222222222';
const INST_C = '33333333-3333-4333-8333-333333333333';
const OBJ_1 = '44444444-4444-4444-8444-444444444444';
const OBJ_2 = '55555555-5555-4555-8555-555555555555';
const SYN_ID = '66666666-6666-4666-8666-666666666666';

const QUESTION = '我的建模练习到底卡在哪一步';

/* ------------------------- 夹具：视角卡与活体读取 ------------------------- */

function viewOf(instanceId, overrides) {
  const o = overrides || {};
  return {
    view_id: K.deterministicUuid('synthesis-view:' + SYN_ID + ':' + instanceId),
    instance_id: instanceId,
    instance_title: o.title || ('场景 ' + instanceId.slice(0, 4)),
    run_id: o.run_id === undefined ? 'run-' + instanceId.slice(0, 4) : o.run_id,
    run_status: o.run_status === undefined ? 'completed' : o.run_status,
    started_at: '2026-12-04T09:00:00.000Z',
    finished_at: '2026-12-04T09:10:00.000Z',
    receipt_available: true,
    evidence: o.evidence || [],
    judgment: o.judgment || [],
    limitation: {
      delivered_count: 2,
      blocked_count: 0,
      filtered_out_count: 0,
      permission_denied_count: 0,
      invoked_capability_ids: [],
      error_code: null,
      note: null,
    },
    unavailable_reason: o.unavailable_reason === undefined ? null : o.unavailable_reason,
  };
}

function evidenceRef(objectId, overrides) {
  const o = overrides || {};
  return {
    object_id: objectId,
    object_type: o.object_type || 'knowledge_unit',
    title: o.title === undefined ? '先画变量关系图' : o.title,
    state: 'live',
    invalid_reason: null,
  };
}

function judgmentOf(candidateId, sourceIds, overrides) {
  const o = overrides || {};
  return {
    candidate_id: candidateId,
    statement_kind: o.statement_kind || 'inference',
    title: o.title === undefined ? '少走弯路' : o.title,
    summary_excerpt: o.summary_excerpt === undefined ? '先画关系图能少走弯路' : o.summary_excerpt,
    source_object_ids: sourceIds,
    state: 'live',
    invalid_reason: null,
    judgment_source: 'live',
  };
}

/** 内存活体表：默认全部 active。 */
function readerWith(objects) {
  return (id) => objects[id] ?? null;
}
const ALL_LIVE = {
  [OBJ_1]: { id: OBJ_1, type: 'knowledge_unit', status: 'active' },
  [OBJ_2]: { id: OBJ_2, type: 'action', status: 'active' },
};

/* ============================ A. kernel 状态机 ============================ */
{
  const built = K.buildSceneSynthesis({
    synthesis_id: SYN_ID,
    question_text: QUESTION,
    question_id: null,
    instance_ids: [INST_A, INST_B],
    created_at: NOW,
  });
  ok('A1 新建：revision=1、无视角、未采纳', built.revision === 1 && built.views.length === 0 && built.adopted_refs.length === 0);
  ok('A2 新建：问题与场景原样保存',
    built.question_text === QUESTION && built.instance_ids.length === 2 && built.instance_ids[0] === INST_A);
  ok('A3 新建：question_id 可为空（不强迫先有问题枝条）', built.question_id === null);

  throwsCode('A4 只有一个场景 → 拒绝（没有可比的第二方）', 'ERR_SYNTHESIS_VIEW_COUNT', () =>
    K.buildSceneSynthesis({
      synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
      instance_ids: [INST_A], created_at: NOW,
    }));
  throwsCode('A5 五个场景 → 拒绝（并列看不清楚）', 'ERR_SYNTHESIS_VIEW_COUNT', () =>
    K.buildSceneSynthesis({
      synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
      instance_ids: [INST_A, INST_B, INST_C, '77777777-7777-4777-8777-777777777777', '88888888-8888-4888-8888-888888888888'],
      created_at: NOW,
    }));
  throwsCode('A6 同一场景选两次 → 拒绝', 'ERR_SYNTHESIS_INSTANCE_DUPLICATE', () =>
    K.buildSceneSynthesis({
      synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
      instance_ids: [INST_A, INST_A], created_at: NOW,
    }));
  throwsCode('A7 问题为空 → 拒绝（汇总围绕一句话）', 'ERR_SYNTHESIS_INPUT_INVALID', () =>
    K.buildSceneSynthesis({
      synthesis_id: SYN_ID, question_text: '   ', question_id: null,
      instance_ids: [INST_A, INST_B], created_at: NOW,
    }));

  // 刷新：顺序跟 instance_ids 走，缺的补 no_run，不清采纳
  // 视角只认当前绑定：先给两个场景各绑一次运行，刷新才有内容可留。
  const boundA = K.applySynthesisRunBinding(built, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-' + INST_A.slice(0, 4), bound_at: LATER },
      { instance_id: INST_B, run_id: 'run-' + INST_B.slice(0, 4), bound_at: LATER },
    ],
    now: LATER,
    base_revision: built.revision,
  });
  const withViews = K.applySynthesisRefresh(boundA, {
    views: [viewOf(INST_B, { evidence: [evidenceRef(OBJ_1)] }), viewOf(INST_A)],
    now: LATER,
    base_revision: boundA.revision,
  });
  // 先绑定再刷新，所以版本链是 1（建）→2（绑定）→3（刷新）
  ok('A8 刷新：revision 递增', boundA.revision === built.revision + 1 && withViews.revision === boundA.revision + 1);
  ok('A9 刷新：视角顺序与 instance_ids 一致（不按传入顺序）',
    withViews.views[0].instance_id === INST_A && withViews.views[1].instance_id === INST_B);
  ok('A10 刷新：refreshed_at 用传入时刻', withViews.refreshed_at === LATER);

  const missingView = K.applySynthesisRefresh(withViews, {
    views: [viewOf(INST_A)],
    now: EVEN_LATER,
    base_revision: withViews.revision,
  });
  ok('A11 刷新：缺的视角补 no_run（部分完成如实呈现）',
    missingView.views.length === 2
    && missingView.views[1].instance_id === INST_B
    && missingView.views[1].unavailable_reason === 'no_run');

  const adopted = K.applySynthesisAdoption(withViews, {
    adopted_refs: [{ view_id: withViews.views[1].view_id, kind: 'evidence', ref_id: OBJ_1 }],
    adoption_note: '先按 B 的顺序试一次',
    now: EVEN_LATER,
    base_revision: withViews.revision,
  });
  ok('A12 采纳：记录 view/kind/ref 三键', adopted.adopted_refs.length === 1 && adopted.adopted_refs[0].ref_id === OBJ_1);
  ok('A13 采纳：备注原样保存', adopted.adoption_note === '先按 B 的顺序试一次');
  ok('A14 采纳：revision 递增', adopted.revision === withViews.revision + 1);

  const refreshedAfterAdopt = K.applySynthesisRefresh(adopted, {
    views: [viewOf(INST_A), viewOf(INST_B, { evidence: [evidenceRef(OBJ_1)] })],
    now: '2026-12-04T13:00:00.000Z',
    base_revision: adopted.revision,
  });
  ok('A15 刷新不清采纳（采纳是用户判断，不随运行变化）',
    refreshedAfterAdopt.adopted_refs.length === 1 && refreshedAfterAdopt.adoption_note === '先按 B 的顺序试一次');

  const readopted = K.applySynthesisAdoption(refreshedAfterAdopt, {
    adopted_refs: [],
    adoption_note: null,
    now: '2026-12-04T14:00:00.000Z',
    base_revision: refreshedAfterAdopt.revision,
  });
  ok('A16 采纳整批覆盖（传空即清空）', readopted.adopted_refs.length === 0 && readopted.adoption_note === '');

  throwsCode('A17 采纳不在任何视角里的引用 → 拒绝', 'ERR_SYNTHESIS_REF_NOT_IN_VIEW', () =>
    K.applySynthesisAdoption(withViews, {
      adopted_refs: [{ view_id: withViews.views[0].view_id, kind: 'evidence', ref_id: '99999999-9999-4999-8999-999999999999' }],
      adoption_note: null, now: LATER, base_revision: withViews.revision,
    }));
  throwsCode('A18 采纳指向不存在视角 → 拒绝', 'ERR_SYNTHESIS_REF_NOT_IN_VIEW', () =>
    K.applySynthesisAdoption(withViews, {
      adopted_refs: [{ view_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', kind: 'evidence', ref_id: OBJ_1 }],
      adoption_note: null, now: LATER, base_revision: withViews.revision,
    }));
  throwsCode('A19 采纳失效条目 → 拒绝（只能采纳活体）', 'ERR_SYNTHESIS_REF_UNAVAILABLE', () => {
    const dead = K.applySynthesisRefresh(withViews, {
      views: [
        viewOf(INST_A, { evidence: [{ ...evidenceRef(OBJ_1), state: 'invalid', invalid_reason: 'object_removed' }] }),
        viewOf(INST_B),
      ],
      now: LATER,
      base_revision: withViews.revision,
    });
    return K.applySynthesisAdoption(dead, {
      adopted_refs: [{ view_id: dead.views[0].view_id, kind: 'evidence', ref_id: OBJ_1 }],
      adoption_note: null, now: EVEN_LATER, base_revision: dead.revision,
    });
  });
}

/* ============================ B. 视角卡活体解析 ============================ */
{
  const base = viewOf(INST_A, {
    evidence: [evidenceRef(OBJ_1), evidenceRef(OBJ_2, { object_type: 'action', title: '完成建模练习' })],
    judgment: [judgmentOf('cand-1', [OBJ_1])],
  });

  const allLive = K.resolveSynthesisViewState(base, readerWith(ALL_LIVE));
  ok('B1 全部活体：证据与判断都 live',
    allLive.evidence.every((e) => e.state === 'live')
    && allLive.judgment[0].state === 'live'
    && allLive.judgment[0].summary_excerpt === '先画关系图能少走弯路');

  const oneRemoved = K.resolveSynthesisViewState(base, readerWith({ [OBJ_2]: ALL_LIVE[OBJ_2] }));
  ok('B2 证据对象被删 → invalid + object_removed（引用保留，位置不变）',
    oneRemoved.evidence.length === 2
    && oneRemoved.evidence[0].state === 'invalid'
    && oneRemoved.evidence[0].invalid_reason === 'object_removed'
    && oneRemoved.evidence[0].object_id === OBJ_1);

  const oneArchived = K.resolveSynthesisViewState(base, readerWith({
    [OBJ_1]: { id: OBJ_1, type: 'knowledge_unit', status: 'archived' },
    [OBJ_2]: ALL_LIVE[OBJ_2],
  }));
  ok('B3 证据对象被归档 → invalid + object_inactive',
    oneArchived.evidence[0].invalid_reason === 'object_inactive');

  const judgmentDead = K.resolveSynthesisViewState(base, readerWith({ [OBJ_2]: ALL_LIVE[OBJ_2] }));
  ok('B4 判断出处全部失效 → invalid + 清空摘要（不搬正文）',
    judgmentDead.judgment[0].state === 'invalid'
    && judgmentDead.judgment[0].invalid_reason === 'sources_removed'
    && judgmentDead.judgment[0].summary_excerpt === '');

  const twoSources = viewOf(INST_A, {
    judgment: [judgmentOf('cand-2', [OBJ_1, OBJ_2])],
  });
  const halfDead = K.resolveSynthesisViewState(twoSources, readerWith({ [OBJ_2]: ALL_LIVE[OBJ_2] }));
  ok('B5 判断出处还剩一条活体 → 仍算 live（不因部分失效就抹掉判断）',
    halfDead.judgment[0].state === 'live' && halfDead.judgment[0].summary_excerpt.length > 0);

  const noSource = viewOf(INST_A, { judgment: [judgmentOf('cand-3', [])] });
  const unsourced = K.resolveSynthesisViewState(noSource, readerWith(ALL_LIVE));
  ok('B6 判断没有出处 → invalid + sources_removed（不可追溯即失效）',
    unsourced.judgment[0].state === 'invalid'
    && unsourced.judgment[0].invalid_reason === 'sources_removed');
}

/* ============================== C. 张力三类 ============================== */
{
  const shared = K.detectSynthesisTensions([
    viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)] }),
    viewOf(INST_B, { evidence: [evidenceRef(OBJ_1)] }),
  ]);
  ok('C1 两个视角引用同一份材料 → shared_evidence',
    shared.length === 1 && shared[0].kind === 'shared_evidence'
    && shared[0].object_ids.length === 1 && shared[0].view_ids.length === 2);
  ok('C2 张力说明只含计数不含正文',
    shared[0].summary.includes('1') && !shared[0].summary.includes('先画变量关系图'));

  const notShared = K.detectSynthesisTensions([
    viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)] }),
    viewOf(INST_B, { evidence: [evidenceRef(OBJ_2, { object_type: 'action' })] }),
  ]);
  ok('C3 各引各的 → 不报共享依据（不硬凑关系）', notShared.length === 0);

  const conflicting = K.detectSynthesisTensions([
    viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)] }),
    viewOf(INST_B, { evidence: [{ ...evidenceRef(OBJ_1), state: 'invalid', invalid_reason: 'object_inactive' }] }),
  ]);
  ok('C4 同一材料一边 live 一边 invalid → conflicting_status',
    conflicting.some((t) => t.kind === 'conflicting_status'));

  const divergent = K.detectSynthesisTensions([
    viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-a', [OBJ_1], { summary_excerpt: '先画图再检验' })] }),
    viewOf(INST_B, { evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-b', [OBJ_1], { summary_excerpt: '直接上手更快' })] }),
  ]);
  ok('C5 同出处不同说法 → divergent_judgment',
    divergent.some((t) => t.kind === 'divergent_judgment'));

  const sameJudgment = K.detectSynthesisTensions([
    viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-a', [OBJ_1])] }),
    viewOf(INST_B, { evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-b', [OBJ_1])] }),
  ]);
  ok('C6 同出处同说法 → 不报分歧（只有真不同才报）',
    !sameJudgment.some((t) => t.kind === 'divergent_judgment'));

  const skippedUnavailable = K.detectSynthesisTensions([
    viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)] }),
    viewOf(INST_B, { evidence: [evidenceRef(OBJ_1)], unavailable_reason: 'no_run', run_id: null, run_status: null }),
  ]);
  ok('C7 没跑过的视角不参与张力（不拿空视角凑关系）', skippedUnavailable.length === 0);
}

/* ============================ D. 部分完成 ============================ */
{
  const built = K.buildSceneSynthesis({
    synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
    instance_ids: [INST_A, INST_B, INST_C], created_at: NOW,
  });
  // 有运行的场景要先绑定，否则内容会被判 run_unbound（规则：视角只认当前绑定）
  const partialBound = K.applySynthesisRunBinding(built, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-' + INST_A.slice(0, 4), bound_at: LATER },
      { instance_id: INST_C, run_id: 'run-' + INST_C.slice(0, 4), bound_at: LATER },
    ],
    now: LATER,
    base_revision: built.revision,
  });
  const partial = K.applySynthesisRefresh(partialBound, {
    views: [
      viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)] }),
      viewOf(INST_C, { evidence: [evidenceRef(OBJ_2, { object_type: 'action' })], unavailable_reason: null }),
    ],
    now: LATER,
    base_revision: partialBound.revision,
  });
  ok('D1 三个场景里一个没跑 → 仍能存下（部分完成）',
    partial.views.length === 3 && partial.revision === partialBound.revision + 1);
  ok('D2 没跑的视角标 no_run 且证据为空',
    partial.views[1].instance_id === INST_B
    && partial.views[1].unavailable_reason === 'no_run'
    && partial.views[1].evidence.length === 0);
  ok('D3 有运行的视角照常带证据',
    partial.views[0].evidence.length === 1 && partial.views[2].evidence.length === 1);
}

/* ============================== E. 存储 ============================== */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-store-'));
  try {
    ok('E1 文件不存在时 present=false（不自动建空文件）',
      Ev.readSynthesesStrict(dir).present === false && !fs.existsSync(Ev.synthesesPath(dir)));

    const created = Ys.createSynthesis(dir, {
      synthesisId: SYN_ID, questionText: QUESTION, questionId: null,
      instanceIds: [INST_A, INST_B], now: NOW,
    });
    ok('E2 创建落盘', created.existing === false && fs.existsSync(Ev.synthesesPath(dir)));

    const again = Ys.createSynthesis(dir, {
      synthesisId: SYN_ID, questionText: QUESTION, questionId: null,
      instanceIds: [INST_A, INST_B], now: LATER,
    });
    ok('E3 同一份再创建 → 返回既有（不重复写）', again.existing === true && again.synthesis.revision === 1);

    // 视角只认当前绑定：先给两个场景各绑一次运行，列表投影才计为「可用视角」
    const boundStore = Ys.bindRuns(dir, {
      synthesisId: SYN_ID,
      baseRevision: created.synthesis.revision,
      bindings: [
        { instance_id: INST_A, run_id: 'run-' + INST_A.slice(0, 4) },
        { instance_id: INST_B, run_id: 'run-' + INST_B.slice(0, 4) },
      ],
      now: LATER,
    });
    const refreshed = Ys.refreshSynthesis(dir, {
      synthesisId: SYN_ID,
      views: [viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)] }), viewOf(INST_B)],
      now: LATER,
      baseRevision: boundStore.revision,
    });
    ok('E4 刷新落盘且 revision 递增',
      boundStore.revision === 2 && refreshed.revision === 3
      && Ys.getSynthesis(dir, SYN_ID).revision === 3);

    throwsCode('E5 刷新不存在的汇总 → 稳定码', 'ERR_SYNTHESIS_NOT_FOUND', () =>
      Ys.refreshSynthesis(dir, {
        synthesisId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        views: [viewOf(INST_A), viewOf(INST_B)],
        now: LATER,
      }));

    const list = Ys.listSyntheses(dir).map((s) => Ys.listView(s));
    ok('E6 列表投影不含视角正文（列表只给计数与时间）',
      list.length === 1 && list[0].synthesis_id === SYN_ID && list[0].view_count === 2
      && list[0].instance_count === 2 && list[0].views === undefined);

    const validCopy = JSON.parse(JSON.stringify(Ys.getSynthesis(dir, SYN_ID)));

    // 损坏 → fail-closed，不猜写
    fs.writeFileSync(Ev.synthesesPath(dir), '{ not json', 'utf8');
    throwsCode('E7 文件损坏 → ERR_STORAGE_CORRUPT（不静默修复）', 'ERR_STORAGE_CORRUPT', () =>
      Ev.readSynthesesStrict(dir));

    // 未知键 → 拒绝
    fs.writeFileSync(Ev.synthesesPath(dir), JSON.stringify({
      schema_version: 1,
      syntheses: [{ ...validCopy, bogus_key: 1 }],
    }), 'utf8');
    throwsCode('E8 未知键 → 拒绝（信封严格）', 'ERR_STORAGE_CORRUPT', () =>
      Ev.readSynthesesStrict(dir));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ============================ F. 擦除闭包 ============================ */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-erase-'));
  try {
    Ys.createSynthesis(dir, {
      synthesisId: SYN_ID, questionText: QUESTION, questionId: null,
      instanceIds: [INST_A, INST_B, INST_C], now: NOW,
    });
    // 视角只认当前绑定：三个场景各绑一次运行，刷新才有内容可留
    const boundF = Ys.bindRuns(dir, {
      synthesisId: SYN_ID,
      baseRevision: 1,
      bindings: [
        { instance_id: INST_A, run_id: 'run-' + INST_A.slice(0, 4) },
        { instance_id: INST_B, run_id: 'run-' + INST_B.slice(0, 4) },
        { instance_id: INST_C, run_id: 'run-' + INST_C.slice(0, 4) },
      ],
      now: LATER,
    });
    const withViews = Ys.refreshSynthesis(dir, {
      synthesisId: SYN_ID,
      views: [
        viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-1', [OBJ_1])] }),
        viewOf(INST_B, { evidence: [evidenceRef(OBJ_1), evidenceRef(OBJ_2, { object_type: 'action' })] }),
        viewOf(INST_C, { evidence: [evidenceRef(OBJ_2, { object_type: 'action' })] }),
      ],
      now: LATER,
      baseRevision: boundF.revision,
    });
    Ys.adoptRefs(dir, {
      synthesisId: SYN_ID,
      adoptedRefs: [
        { view_id: withViews.views[0].view_id, kind: 'evidence', ref_id: OBJ_1 },
        { view_id: withViews.views[1].view_id, kind: 'evidence', ref_id: OBJ_2 },
      ],
      adoptionNote: '两条都想试',
      now: EVEN_LATER,
      baseRevision: withViews.revision,
    });

    ok('F1 归属只按结构化引用（场景 ID），不看自由文本',
      JSON.stringify(Ev.synthesisReferences(Ys.getSynthesis(dir, SYN_ID)))
        === JSON.stringify([INST_A, INST_B, INST_C]));

    const snapshot = Ev.snapshotSynthesisIds(dir);
    ok('F2 快照无 TTL（长期记录，不会自己过期）',
      snapshot.file_present === true && snapshot.live_ids.length === 1 && snapshot.expired_count === 0);

    // 场景 B 被擦 → 摘视角与 instance_ids，采纳里指向 B 的条目一并去掉
    const dropped = Ev.dropErasedInstances(dir, [INST_B]);
    const afterDrop = Ys.getSynthesis(dir, SYN_ID);
    ok('F3 场景被擦 → 摘掉该视角', dropped.dropped_views === 1 && afterDrop.views.length === 2);
    ok('F4 场景被擦 → instance_ids 同步收缩',
      afterDrop.instance_ids.length === 2 && !afterDrop.instance_ids.includes(INST_B));
    ok('F5 指向被摘视角的采纳条目一并去掉（不留悬挂引用）',
      afterDrop.adopted_refs.length === 1 && afterDrop.adopted_refs[0].ref_id === OBJ_1);
    ok('F6 剩下的视角与采纳都还在（不是整份清空）',
      afterDrop.views.some((v) => v.instance_id === INST_A)
      && afterDrop.adopted_refs[0].view_id === afterDrop.views.find((v) => v.instance_id === INST_A).view_id);

    // 再擦一个 → 剩一个场景，多视角汇总不成立，整份删除
    const droppedAgain = Ev.dropErasedInstances(dir, [INST_A]);
    ok('F7 剩一个场景 → 整份删除（多视角不成立）',
      droppedAgain.dropped_syntheses === 1 && Ys.getSynthesis(dir, SYN_ID) === null);

    // 对象被擦 → 清文本留引用
    Ys.createSynthesis(dir, {
      synthesisId: SYN_ID, questionText: QUESTION, questionId: null,
      instanceIds: [INST_A, INST_B], now: NOW,
    });
    const boundF2 = Ys.bindRuns(dir, {
      synthesisId: SYN_ID,
      baseRevision: 1,
      bindings: [
        { instance_id: INST_A, run_id: 'run-' + INST_A.slice(0, 4) },
        { instance_id: INST_B, run_id: 'run-' + INST_B.slice(0, 4) },
      ],
      now: LATER,
    });
    Ys.refreshSynthesis(dir, {
      synthesisId: SYN_ID,
      views: [
        viewOf(INST_A, { evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-1', [OBJ_1])] }),
        viewOf(INST_B, { evidence: [evidenceRef(OBJ_2, { object_type: 'action' })] }),
      ],
      now: LATER,
      baseRevision: boundF2.revision,
    });
    const scrubbed = Ev.scrubErasedObjects(dir, [OBJ_1]);
    const afterScrub = Ys.getSynthesis(dir, SYN_ID);
    ok('F8 被擦对象出现在证据里 → 清标题留引用',
      scrubbed.scrubbed_refs >= 1
      && afterScrub.views[0].evidence[0].object_id === OBJ_1
      && afterScrub.views[0].evidence[0].title === '');
    ok('F9 被擦对象是判断出处 → 清摘要（正文不在本文件里存活）',
      afterScrub.views[0].judgment[0].summary_excerpt === '');
    ok('F10 擦除后读取时判 invalid + 只说原因',
      K.resolveSynthesisViewState(afterScrub.views[0], readerWith({ [OBJ_2]: ALL_LIVE[OBJ_2] }))
        .evidence[0].invalid_reason === 'object_removed');

    // 子集过滤：plan 在、执行缺失 → DRIFT
    const planIds = Ev.snapshotSynthesisIds(dir).live_ids;
    const filtered = Ev.applySubsetFilter(dir, [SYN_ID]);
    ok('F11 子集过滤：删掉命中项', filtered.deleted_ids.length === 1 && Ys.getSynthesis(dir, SYN_ID) === null);
    ok('F12 子集过滤幂等：再删同一项计入 already_absent',
      Ev.applySubsetFilter(dir, [SYN_ID]).already_absent_ids.length === 1);
    ok('F13 文件还在但 id 已不在 → already_absent（不是 DRIFT）',
      Ev.applySubsetFilter(dir, ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb']).already_absent_ids.length === 1);

    // plan 时文件在、执行时文件没了，且计划非空 → DRIFT，不猜写
    fs.rmSync(Ev.synthesesPath(dir), { force: true });
    throwsCode('F14 plan 在、文件却没了且计划非空 → DRIFT（不猜写）', 'ERR_ERASURE_DRAFTS_DRIFT', () =>
      Ev.applySubsetFilter(dir, [SYN_ID]));
    ok('F15 文件不在但计划为空 → 幂等成功（不因缺文件报错）',
      Ev.applySubsetFilter(dir, []).file_present === false);

    // 全局删除
    Ys.createSynthesis(dir, {
      synthesisId: SYN_ID, questionText: QUESTION, questionId: null,
      instanceIds: [INST_A, INST_B], now: NOW,
    });
    const globalDeleted = Ev.applyGlobalFileDelete(dir);
    ok('F16 全局删除：整文件移除', globalDeleted.file_present_before === true && !fs.existsSync(Ev.synthesesPath(dir)));
    ok('F17 全局删除幂等', Ev.applyGlobalFileDelete(dir).file_present_before === false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/* ==================== H. 运行绑定 / 版本冲突 / 快照保留 ==================== */
{
  const base = K.buildSceneSynthesis({
    synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
    instance_ids: [INST_A, INST_B], created_at: NOW,
  });

  // 规则 3：没指定运行 → run_unbound（跑过但没选定 ≠ 一次都没跑）
  const unbound = K.applySynthesisRefresh(base, {
    views: [
      viewOf(INST_A, { run_id: null, evidence: [evidenceRef(OBJ_1)] }),
      viewOf(INST_B, { run_id: null }),
    ],
    now: LATER,
    base_revision: base.revision,
  });
  ok('H1 没指定运行 → run_unbound（不是 no_run）',
    unbound.views[0].unavailable_reason === 'run_unbound'
    && unbound.views[1].unavailable_reason === 'run_unbound');
  ok('H1b 没绑定就没有内容（入参带的证据不落盘，读取口径一致）',
    unbound.views[0].evidence.length === 0 && unbound.views[0].run_id === null);

  // 刷新也必须带版本——复验退回第一项
  throwsCode('H1c 刷新不带 base_revision → ERR_SYNTHESIS_REVISION_CONFLICT', 'ERR_SYNTHESIS_REVISION_CONFLICT', () =>
    K.applySynthesisRefresh(base, {
      views: [viewOf(INST_A, { run_id: null }), viewOf(INST_B, { run_id: null })],
      now: LATER,
    }));
  throwsCode('H1d 刷新用过期 base_revision → ERR_SYNTHESIS_REVISION_CONFLICT', 'ERR_SYNTHESIS_REVISION_CONFLICT', () =>
    K.applySynthesisRefresh(unbound, {
      views: [viewOf(INST_A, { run_id: null }), viewOf(INST_B, { run_id: null })],
      now: LATER,
      base_revision: base.revision,
    }));
  ok('H1e 刷新被拒后原对象一字不动', base.revision === 1 && base.views.length === 0);

  // 绑定：整批覆盖、revision 递增、落 run_bindings
  const bound = K.applySynthesisRunBinding(base, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-a-1', bound_at: LATER },
      { instance_id: INST_B, run_id: 'run-b-1', bound_at: LATER },
    ],
    now: LATER,
    base_revision: base.revision,
  });
  ok('H2 绑定运行：落 run_bindings 且 revision 递增',
    bound.run_bindings.length === 2 && bound.run_bindings[0].run_id === 'run-a-1'
    && bound.revision === base.revision + 1);
  ok('H3 boundRunId 按场景取（没绑的返 null）',
    K.boundRunId(bound, INST_A) === 'run-a-1'
    && K.boundRunId(bound, INST_B) === 'run-b-1'
    && K.boundRunId(bound, INST_C) === null);

  // 旧版本提交必须被拒——复验退回第二条
  throwsCode('H4 绑定用过期版本 → ERR_SYNTHESIS_REVISION_CONFLICT', 'ERR_SYNTHESIS_REVISION_CONFLICT', () =>
    K.applySynthesisRunBinding(bound, {
      bindings: [{ instance_id: INST_B, run_id: 'run-b-1', bound_at: LATER }],
      now: LATER,
      base_revision: base.revision,
    }));
  throwsCode('H5 采纳用过期版本 → ERR_SYNTHESIS_REVISION_CONFLICT', 'ERR_SYNTHESIS_REVISION_CONFLICT', () =>
    K.applySynthesisAdoption(bound, {
      adopted_refs: [], adoption_note: null, now: LATER, base_revision: base.revision,
    }));
  throwsCode('H6 采纳不带版本 → ERR_SYNTHESIS_REVISION_CONFLICT', 'ERR_SYNTHESIS_REVISION_CONFLICT', () =>
    K.applySynthesisAdoption(bound, { adopted_refs: [], adoption_note: null, now: LATER }));
  ok('H7 过期提交不改动原对象（拒绝是硬失败，不是静默跳过）',
    bound.run_bindings.length === 2 && bound.revision === base.revision + 1);

  // 规则 1：同一次运行重建不出候选时保住已落盘快照——复验退回第一条
  const withSnapshot = K.applySynthesisRefresh(bound, {
    views: [
      viewOf(INST_A, { run_id: 'run-a-1', evidence: [evidenceRef(OBJ_1)], judgment: [judgmentOf('cand-1', [OBJ_1])] }),
      viewOf(INST_B, { run_id: 'run-b-1', evidence: [evidenceRef(OBJ_2, { object_type: 'action' })] }),
    ],
    now: LATER,
    base_revision: bound.revision,
  });
  const rebuiltEmpty = K.applySynthesisRefresh(withSnapshot, {
    views: [
      viewOf(INST_A, { run_id: 'run-a-1' }),
      viewOf(INST_B, { run_id: 'run-b-1' }),
    ],
    now: EVEN_LATER,
    base_revision: withSnapshot.revision,
  });
  ok('H8 冷重启后同一次运行重建为空 → 保住已落盘快照（证据与判断都在）',
    rebuiltEmpty.views[0].evidence.length === 1
    && rebuiltEmpty.views[0].judgment.length === 1
    && rebuiltEmpty.views[1].evidence.length === 1);
  ok('H9 保住快照后 revision 仍递增（不是原地不动）',
    rebuiltEmpty.revision === withSnapshot.revision + 1);

  // 换绑之后旧视角必须立即停止参与——复验退回第二项
  const swapped = K.applySynthesisRunBinding(withSnapshot, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-a-1', bound_at: LATER },
      { instance_id: INST_B, run_id: 'run-b-2', bound_at: LATER },
    ],
    now: EVEN_LATER,
    base_revision: withSnapshot.revision,
  });
  const swappedViews = K.applyBindingToViews(swapped);
  ok('H10 换绑后旧视角立即 run_unbound（不等下一次刷新）',
    swappedViews[1].unavailable_reason === 'run_unbound'
    && swappedViews[1].evidence.length === 0
    && swappedViews[1].judgment.length === 0);
  ok('H10b 换绑不影响没动的那个视角（A 仍是 run-a-1 且有证据）',
    swappedViews[0].run_id === 'run-a-1' && swappedViews[0].evidence.length === 1);
  throwsCode('H10c 换绑后采纳旧视角的判断 → ERR_SYNTHESIS_REF_UNAVAILABLE', 'ERR_SYNTHESIS_REF_UNAVAILABLE', () =>
    K.applySynthesisAdoption(swapped, {
      adopted_refs: [{ view_id: swapped.views[1].view_id, kind: 'evidence', ref_id: OBJ_2 }],
      adoption_note: null, now: LATER, base_revision: swapped.revision,
    }));

  // 解绑：只留 A，B 的绑定被移除
  const unboundB = K.applySynthesisRunBinding(withSnapshot, {
    bindings: [{ instance_id: INST_A, run_id: 'run-a-1', bound_at: LATER }],
    now: EVEN_LATER,
    base_revision: withSnapshot.revision,
  });
  const unboundViews = K.applyBindingToViews(unboundB);
  ok('H11 解绑后旧视角立即 run_unbound（读取时就停用）',
    unboundViews[1].unavailable_reason === 'run_unbound'
    && unboundViews[1].run_id === null
    && unboundViews[1].evidence.length === 0);
  throwsCode('H11b 解绑后采纳旧视角的条目 → ERR_SYNTHESIS_REF_UNAVAILABLE', 'ERR_SYNTHESIS_REF_UNAVAILABLE', () =>
    K.applySynthesisAdoption(unboundB, {
      adopted_refs: [{ view_id: unboundB.views[1].view_id, kind: 'evidence', ref_id: OBJ_2 }],
      adoption_note: null, now: LATER, base_revision: unboundB.revision,
    }));
  ok('H11c 解绑不删盘上快照（重新绑回还能读回）',
    unboundB.views[1].evidence.length === 1);
  const rebound = K.applySynthesisRunBinding(unboundB, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-a-1', bound_at: LATER },
      { instance_id: INST_B, run_id: 'run-b-1', bound_at: LATER },
    ],
    now: LATER,
    base_revision: unboundB.revision,
  });
  const reboundViews = K.applyBindingToViews(rebound);
  ok('H11d 重新绑回同一次运行 → 快照正常读回（正例）',
    reboundViews[1].unavailable_reason === null
    && reboundViews[1].run_id === 'run-b-1'
    && reboundViews[1].evidence.length === 1);

  // 解绑后直接刷新：写入的视角也必须停用，不能「刷新写进去、读取又清掉」
  const refreshedAfterUnbind = K.applySynthesisRefresh(unboundB, {
    views: [
      viewOf(INST_A, { run_id: 'run-a-1', evidence: [evidenceRef(OBJ_1)] }),
      viewOf(INST_B, { run_id: 'run-b-1', evidence: [evidenceRef(OBJ_2, { object_type: 'action' })] }),
    ],
    now: LATER,
    base_revision: unboundB.revision,
  });
  ok('H12 解绑后刷新：未绑定的场景读取投影仍是 run_unbound 且不带内容',
    K.applyBindingToViews(refreshedAfterUnbind)[1].unavailable_reason === 'run_unbound'
    && K.applyBindingToViews(refreshedAfterUnbind)[1].run_id === null
    && K.applyBindingToViews(refreshedAfterUnbind)[1].evidence.length === 0);
  ok('H12a 解绑后刷新：盘上快照留着（重绑正例的前提，读取口径负责停用）',
    refreshedAfterUnbind.views[1].evidence.length === 1);
  ok('H12b 解绑后刷新：绑定仍在的场景照常保留内容',
    refreshedAfterUnbind.views[0].run_id === 'run-a-1'
    && refreshedAfterUnbind.views[0].evidence.length === 1);

  // 调用方没给这个场景的视角 → no_run，不猜
  const dropped = K.applySynthesisRefresh(withSnapshot, {
    views: [viewOf(INST_A, { run_id: 'run-a-1', evidence: [evidenceRef(OBJ_1)] })],
    now: EVEN_LATER,
    base_revision: withSnapshot.revision,
  });
  ok('H13 缺视角 → no_run（不沿用上一次快照，也不假装跑过）',
    dropped.views[1].unavailable_reason === 'no_run' && dropped.views[1].evidence.length === 0);

  // 绑定不在汇总里的场景 → 拒
  throwsCode('H13b 给不在汇总里的场景绑运行 → 拒', 'ERR_SYNTHESIS_REF_NOT_IN_VIEW', () =>
    K.applySynthesisRunBinding(base, {
      bindings: [{ instance_id: INST_C, run_id: 'run-c-1', bound_at: LATER }],
      now: LATER,
      base_revision: base.revision,
    }));
  throwsCode('H13c 同一场景绑两次 → 拒', 'ERR_SYNTHESIS_INPUT_INVALID', () =>
    K.applySynthesisRunBinding(base, {
      bindings: [
        { instance_id: INST_A, run_id: 'run-a-1', bound_at: LATER },
        { instance_id: INST_A, run_id: 'run-a-2', bound_at: LATER },
      ],
      now: LATER,
      base_revision: base.revision,
    }));
  ok('H14 run_unbound 有中文文案（界面不显示裸码）',
    K.SYNTHESIS_UNAVAILABLE_LABEL.run_unbound.includes('指定'));
}

/* ====== I. 按 run_id 归档快照：冷重启后换绑往返保住旧运行（第四轮收口） ====== */
{
  const base = K.buildSceneSynthesis({
    synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
    instance_ids: [INST_A, INST_B], created_at: NOW,
  });
  const bindR1 = K.applySynthesisRunBinding(base, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-a-1', bound_at: LATER },
      { instance_id: INST_B, run_id: 'run-b-1', bound_at: LATER },
    ],
    now: LATER, base_revision: base.revision,
  });
  // B 的第一次运行：2 条证据 + 1 条判断
  const r1 = K.applySynthesisRefresh(bindR1, {
    views: [
      viewOf(INST_A, { run_id: 'run-a-1', evidence: [evidenceRef(OBJ_1)] }),
      viewOf(INST_B, {
        run_id: 'run-b-1',
        evidence: [evidenceRef(OBJ_1, { object_type: 'knowledge_unit' }), evidenceRef(OBJ_2, { object_type: 'action' })],
        judgment: [judgmentOf('cand-b-1', [OBJ_1, OBJ_2])],
      }),
    ],
    now: LATER, base_revision: bindR1.revision,
  });
  ok('I1 建快照：B 的 run-b-1 有 2 证据 1 判断',
    r1.views[1].evidence.length === 2 && r1.views[1].judgment.length === 1);
  // 采纳 B 的那条判断
  const adopted = K.applySynthesisAdoption(r1, {
    adopted_refs: [{ view_id: r1.views[1].view_id, kind: 'judgment', ref_id: 'cand-b-1' }],
    adoption_note: '采纳首轮判断', now: LATER, base_revision: r1.revision,
  });
  ok('I2 采纳 B 判断 → live',
    K.resolveAdoptedRefs(adopted).some((x) => x.ref_id === 'cand-b-1' && x.state === 'live'));

  // 换绑到 run-b-2
  const swapR2 = K.applySynthesisRunBinding(adopted, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-a-1', bound_at: EVEN_LATER },
      { instance_id: INST_B, run_id: 'run-b-2', bound_at: EVEN_LATER },
    ],
    now: EVEN_LATER, base_revision: adopted.revision,
  });
  // 冷重启后入参重建不出内容（Broker 内存已空）：A/B 都给空视角
  const r2Empty = K.applySynthesisRefresh(swapR2, {
    views: [viewOf(INST_A, { run_id: 'run-a-1' }), viewOf(INST_B, { run_id: 'run-b-2' })],
    now: EVEN_LATER, base_revision: swapR2.revision,
  });
  ok('I3 换绑刷新：当前 run-b-2 无内容（如实呈现，不偷偷沿用旧快照）',
    r2Empty.views[1].evidence.length === 0 && r2Empty.views[1].judgment.length === 0);
  const archivedHit = r2Empty.snapshot_archive.find(
    (a) => a.instance_id === INST_B && a.run_id === 'run-b-1',
  );
  ok('I4 旧 run-b-1 的快照按 {instance_id,run_id} 归档（没被空内容覆盖掉）',
    !!archivedHit && archivedHit.view.evidence.length === 2 && archivedHit.view.judgment.length === 1);
  ok('I5 归档条目带固定键（instance_id/run_id/view/archived_at）',
    archivedHit && ['instance_id', 'run_id', 'view', 'archived_at'].every((k) => k in archivedHit));
  ok('I6 采纳按当前绑定停用（换绑后旧判断失效，但记录还在）',
    K.resolveAdoptedRefs(r2Empty).some((x) => x.ref_id === 'cand-b-1' && x.state === 'invalid'));

  // 绑回 run-b-1，再次以空入参刷新（冷重启后的往返路径）
  const rebindR1 = K.applySynthesisRunBinding(r2Empty, {
    bindings: [
      { instance_id: INST_A, run_id: 'run-a-1', bound_at: EVEN_LATER },
      { instance_id: INST_B, run_id: 'run-b-1', bound_at: EVEN_LATER },
    ],
    now: EVEN_LATER, base_revision: r2Empty.revision,
  });
  const restored = K.applySynthesisRefresh(rebindR1, {
    views: [viewOf(INST_A, { run_id: 'run-a-1' }), viewOf(INST_B, { run_id: 'run-b-1' })],
    now: EVEN_LATER, base_revision: rebindR1.revision,
  });
  ok('I7 绑回 run-b-1 后从归档恢复：2 证据 1 判断都回来了',
    restored.views[1].evidence.length === 2 && restored.views[1].judgment.length === 1);
  ok('I8 恢复的 view_id 不变（采纳引用仍对得上）',
    restored.views[1].view_id === r1.views[1].view_id);
  ok('I9 恢复后采纳判断重新 live（状态按当前绑定恢复）',
    K.resolveAdoptedRefs(restored).some((x) => x.ref_id === 'cand-b-1' && x.state === 'live'));
  ok('I10 归档仍在（往返不是一次性耗尽，重复绑回仍可恢复）',
    restored.snapshot_archive.some((a) => a.instance_id === INST_B && a.run_id === 'run-b-1'));
  ok('I11 每次刷新 revision 都递增（归档恢复不是原地复活）',
    restored.revision === rebindR1.revision + 1 && rebindR1.revision === r2Empty.revision + 1);
}

/* ====== J. 擦除闭包对归档快照的处理（第四轮收口：归档不能复活被擦内容） ====== */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-archive-erase-'));
  try {
    // 造一份带归档的记录：先建 → 绑 run1 → 刷新带内容 → 换绑 run2 → 刷新空（触发 run1 归档）
    // 三场景：擦掉 B 后还剩 A、C 两个，汇总存活，才能验证归档条目被单独摘除
    Ys.createSynthesis(dir, {
      synthesisId: SYN_ID, questionText: QUESTION, questionId: null,
      instanceIds: [INST_A, INST_B, INST_C], now: NOW,
    });
    const boundJ = Ys.bindRuns(dir, {
      synthesisId: SYN_ID, baseRevision: 1,
      bindings: [
        { instance_id: INST_A, run_id: 'run-a-1' },
        { instance_id: INST_B, run_id: 'run-b-1' },
        { instance_id: INST_C, run_id: 'run-c-1' },
      ], now: LATER,
    });
    const withContent = Ys.refreshSynthesis(dir, {
      synthesisId: SYN_ID,
      views: [
        viewOf(INST_A, { run_id: 'run-a-1', evidence: [evidenceRef(OBJ_1)] }),
        viewOf(INST_B, {
          run_id: 'run-b-1',
          evidence: [evidenceRef(OBJ_2, { object_type: 'action' })],
          judgment: [judgmentOf('cand-j1', [OBJ_2])],
        }),
        viewOf(INST_C, { run_id: 'run-c-1', evidence: [evidenceRef(OBJ_2, { object_type: 'action' })] }),
      ], now: LATER, baseRevision: boundJ.revision,
    });
    const swapJ = Ys.bindRuns(dir, {
      synthesisId: SYN_ID, baseRevision: withContent.revision,
      bindings: [
        { instance_id: INST_A, run_id: 'run-a-1' },
        { instance_id: INST_B, run_id: 'run-b-2' },
        { instance_id: INST_C, run_id: 'run-c-1' },
      ], now: EVEN_LATER,
    });
    const withArchive = Ys.refreshSynthesis(dir, {
      synthesisId: SYN_ID,
      views: [
        viewOf(INST_A, { run_id: 'run-a-1' }),
        viewOf(INST_B, { run_id: 'run-b-2' }),
        viewOf(INST_C, { run_id: 'run-c-1' }),
      ], now: EVEN_LATER, baseRevision: swapJ.revision,
    });
    ok('J1 refresh 落盘带 snapshot_archive（run-b-1 已归档）',
      withArchive.snapshot_archive.some((a) => a.instance_id === INST_B && a.run_id === 'run-b-1'));

    // 校验器接受归档条目
    const stored = Ev.readSynthesesStrict(dir);
    ok('J2 严格校验接受带归档的新档',
      stored.present === true && Ev.validateEnvelope({ schema_version: 1, syntheses: stored.syntheses }) === null);

    // 对象被擦 → 归档里的文本也要清掉（不能靠归档复活原文）
    const scrubbedJ = Ev.scrubErasedObjects(dir, [OBJ_2]);
    const afterScrubJ = Ys.getSynthesis(dir, SYN_ID);
    const archJ = afterScrubJ.snapshot_archive.find((a) => a.instance_id === INST_B && a.run_id === 'run-b-1');
    ok('J3 被擦对象在归档里 → 归档证据标题清空、判断摘要清空',
      scrubbedJ.scrubbed_refs >= 2
      && archJ.view.evidence.every((e) => e.object_id !== OBJ_2 || e.title === '')
      && archJ.view.judgment.every((j) => j.summary_excerpt === ''));
    ok('J4 归档引用还在（只清文本，用户仍看得出原本有条目）',
      archJ.view.evidence.length === 1 && archJ.view.judgment.length === 1);

    // 场景被擦 → 归档里该场景的条目一并摘除
    const droppedJ = Ev.dropErasedInstances(dir, [INST_B]);
    const afterDropJ = Ys.getSynthesis(dir, SYN_ID);
    ok('J5 场景被擦 → 归档里属于该场景的条目摘除（不能凭空复活已删场景）',
      droppedJ.dropped_views >= 1 && !afterDropJ.snapshot_archive.some((a) => a.instance_id === INST_B));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  // 旧档兼容：没有 snapshot_archive 字段的记录读时补默认，校验接受
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-legacy-'));
  try {
    const legacy = {
      schema_version: 1,
      syntheses: [{
        synthesis_id: SYN_ID, question_text: QUESTION, question_id: null,
        instance_ids: [INST_A, INST_B], run_bindings: [], views: [],
        adopted_refs: [], adoption_note: '', revision: 1,
        refreshed_at: NOW, created_at: NOW, updated_at: NOW,
      }],
    };
    fs.writeFileSync(Ev.synthesesPath(legacyDir), JSON.stringify(legacy), 'utf8');
    const readLegacy = Ev.readSynthesesStrict(legacyDir);
    // 擦除闭包必须字节保真读：旧档缺 snapshot_archive 时原样返回 undefined，
    // 不能读时补 default（否则擦除 plan 承诺与 apply 回读字节不一致，门无法释放）。
    // 兼容由 validateSynthesis 接受旧键集 + kernel 业务侧 (s.snapshot_archive || []) 承担。
    ok('J6 旧档无 snapshot_archive → 保真读原样返回、校验接受、业务侧按空处理，fail-closed 不误拒',
      readLegacy.present === true && readLegacy.syntheses[0].snapshot_archive === undefined
      && Ev.validateEnvelope(legacy) === null
      && Array.isArray(readLegacy.syntheses[0].snapshot_archive || []));
    ok('J6b 保真读不改写磁盘字节（擦除承诺与回读一致的前提）',
      fs.readFileSync(Ev.synthesesPath(legacyDir), 'utf8') === JSON.stringify(legacy));
    ok('J7 归档键表与上限导出（供冻结专项核对）',
      Array.isArray(Ev.ARCHIVE_ENTRY_KEYS) && Ev.ARCHIVE_ENTRY_KEYS.length === 4 && Ev.MAX_ARCHIVE === 20);
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
}

/* ============================ G. 静态接线门 ============================ */
{
  const mainSrc = readSrc('electron/main.cjs');
  const domainSrc = readSrc('electron/lib/domain-commands.cjs');
  const pageSrc = readSrc('apps/web/src/pages/SceneSynthesisPage.tsx');
  const libSrc = readSrc('apps/web/src/lib/scene-synthesis.ts');
  const sidebarSrc = readSrc('apps/web/src/components/Sidebar.tsx');
  const appSrc = readSrc('apps/web/src/App.tsx');
  const coordinatorSrc = readSrc('electron/lib/erasure/erasure-coordinator.cjs');
  const step5Src = readSrc('scripts/verify-m3-d3b-2-step5.cjs');

  const commands = [
    'SceneSynthesisList', 'SceneSynthesisGet', 'SceneSynthesisCreate',
    'SceneSynthesisRefresh', 'SceneSynthesisAdopt', 'SceneSynthesisDelete',
  ];
  ok('G1 主进程登记六条汇总命令', commands.every((c) => mainSrc.includes("'" + c + "'")));
  ok('G2 渲染端白名单含六条', commands.every((c) => domainSrc.includes("'" + c + "'")));
  ok('G3 创建前核实例在场（缺失当场拒）',
    mainSrc.includes('ERR_SYNTHESIS_INSTANCE_MISSING') && mainSrc.includes('Si.getInstance(dir, iid)'));
  ok('G4 采纳前按当前活体重算一次（界面可能停在旧状态）',
    mainSrc.indexOf('Ys.resolveSynthesis(found, readObject, readInstance)')
      < mainSrc.indexOf('Ys.adoptRefs(dir,'));
  ok('G5 候选只在 Broker 内存里、冷重启即空（不编内容）',
    mainSrc.includes('broker._test.runs') && mainSrc.includes('宁可显示'));
  ok('G6 页面 test-id 前缀统一 gp-syn-',
    pageSrc.includes('gp-syn-page') && pageSrc.includes('gp-syn-view')
    && pageSrc.includes('gp-syn-adopted-item') && pageSrc.includes('gp-syn-tension'));
  ok('G7 页面把张力说明接到 summary（与 kernel 字段一致，不是 note）',
    pageSrc.includes('{t.summary &&') && libSrc.includes('summary: string;'));
  ok('G8 页面声明「只并列，不排序」', pageSrc.includes('只并列，不排序'));
  ok('G9 工作空间子导航保留「跨场景汇总」入口',
    sidebarSrc.includes('data-page="synthesis"') && sidebarSrc.includes('跨场景汇总'));
  ok('G10 首页文案与页面渲染已接线',
    appSrc.includes("'synthesis'") && appSrc.includes('SceneSynthesisPage')
    && appSrc.includes("page === 'synthesis'"));
  ok('G11 D3b 冻结片 erasure 白名单含新模块', step5Src.includes('erasure-scene-synthesis.cjs'));
  ok('G12 协调器接了汇总闭包',
    coordinatorSrc.includes('erasure-scene-synthesis.cjs')
    && coordinatorSrc.includes('scene_synthesis_plan')
    && coordinatorSrc.includes('scene_synthesis:'));
  ok('G13 汇总不进 kernel 正式对象（不写领域命令）',
    !domainSrc.includes("'RecordSceneSynthesis'") && !mainSrc.includes("commitDomain('SceneSynthesis"));
  ok('G14 失效条目留在原位、只说原因（不悄悄删）',
    pageSrc.includes('invalidLabel') && pageSrc.includes('已失效'));
  ok('G15 采纳不复制正文（只记 view/kind/ref）',
    libSrc.includes('kind:') && libSrc.includes('ref_id') && !pageSrc.includes('adopted_refs.push({') );
  ok('G16 第七条命令「指定运行」主进程与白名单都登记',
    mainSrc.includes("'SceneSynthesisBindRuns'") && domainSrc.includes("'SceneSynthesisBindRuns'"));
  ok('G17 绑定前核运行确实属于该场景且已完成',
    mainSrc.includes('ERR_SYNTHESIS_RUN_NOT_FOUND')
    && mainSrc.includes('ERR_SYNTHESIS_RUN_NOT_COMPLETED')
    && mainSrc.includes("hit.status !== 'completed'"));
  ok('G18 刷新与采纳都带上界面手上的版本号（过期提交被拒）',
    mainSrc.includes('baseRevision: input.base_revision')
    && pageSrc.includes('baseRevision: detail.synthesis.revision')
    && pageSrc.includes('baseRevision: bound.synthesis.revision'));
  ok('G19 视角只认用户指定的运行（不自动挑最近一次）',
    mainSrc.includes('boundRunId(found, iid)')
    && mainSrc.includes("'run_unbound'")
    && mainSrc.includes('const done = boundRunId ? completed.find'));
  ok('G20 页面有运行选择器（gp-syn-run-select）',
    pageSrc.includes('gp-syn-run-picker') && pageSrc.includes('gp-syn-run-select')
    && libSrc.includes('bindSynthesisRuns'));
  ok('G21 run_unbound 有独立文案（与 no_run 分开）',
    libSrc.includes("run_unbound: '这个场景跑过，但还没指定用哪一次运行'"));

}

/* ------------------------------- 收尾 ------------------------------- */
console.log('\n# RESULT: PASS passed=' + pass + ' failed=0');
