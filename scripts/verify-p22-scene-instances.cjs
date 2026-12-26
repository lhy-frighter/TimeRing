'use strict';
/**
 * P2-2「长期场景实例与运行观察面」契约专项（纯 Node，无 Electron）。
 *
 * 覆盖开工卡 P3/P6 与 P11/P12 接缝的存储与治理面：
 *   A. 应用侧实例存储（electron/lib/scene/scene-instances.cjs）：
 *      幂等创建 / 乐观并发 / 追忆去重（含同批去重）/ 相位机 / 进入计数 /
 *      暂停拒绝进入 / 重开不自动授权 / 关闭收敛与幂等 / 缺失。
 *   B. 运行摘要（同档）：开始幂等 / 结算幂等与冲突 / 迟到结果拒 /
 *      冷重启 interrupted / 每实例保留上限 / 范围摘要只存摘要与计数。
 *   C. 擦除闭包（electron/lib/erasure/erasure-scene-instances.cjs）：
 *      严格读 / 损坏 fail-closed / 旧档 run_summaries 归一 / 引用收集 /
 *      子集过滤连带删摘要 / DRIFT / 全局删除幂等。
 *   D. kernel vendor 接线：常量、Schema、ErasureDraftsPlanSchema.scene_instance_plan
 *      与 BusinessErasedResultSchema.scene_instances 的 optional 兼容（旧计划体仍解析）。
 *   E. 静态接线门：命令白名单、main.cjs 分发与归属台账/运行前复核/冷重启扫描、
 *      协调器 scene_instance_plan、UI 挂点与路由、写点清单、kernel 打包源清单。
 *
 * 运行：node scripts/verify-p22-scene-instances.cjs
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
async function throwsCode(name, code, fn) {
  try {
    await fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 120));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}
function throwsCodeSync(name, code, fn) {
  try {
    fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 120));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p22-contract-'));
const dataDir = path.join(tmp, 'growth-data');
fs.mkdirSync(dataDir, { recursive: true });

const K = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const Si = require(path.join(ROOT, 'electron', 'lib', 'scene', 'scene-instances.cjs'));
const SE = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-scene-instances.cjs'));

const NOW = '2026-11-25T10:00:00.000Z';
const LATER = '2026-11-25T11:00:00.000Z';
const DIGEST = 'sha256:' + 'a'.repeat(64);
const IID_A = 'aaaaaaaa-1111-4aaa-8aaa-aaaaaaaaaaaa';
const IID_B = 'bbbbbbbb-2222-4bbb-8bbb-bbbbbbbbbbbb';
const IID_C = 'cccccccc-3333-4ccc-8ccc-cccccccccccc';
const IID_MISSING = 'dddddddd-4444-4ddd-8ddd-dddddddddddd';
const DOC_A = '11111111-aaaa-4111-8111-111111111111';
const DOC_B = '22222222-aaaa-4222-8222-222222222222';
const ACT_A = '33333333-aaaa-4333-8333-333333333333';
const SUM_A = '44444444-aaaa-4444-8444-444444444444';
const SUM_B = '55555555-aaaa-4555-8555-555555555555';
const KU_A = '66666666-aaaa-4666-8666-666666666666';
const KU_B = '77777777-aaaa-4777-8777-777777777777';

function createInput(overrides) {
  return {
    instance_id: IID_A,
    title: '数学建模备赛',
    purpose: 'knowledge_review',
    goal_text: '每周复盘一次建模练习',
    material_authorizations: [
      { document_id: DOC_A, authorized_at: NOW, source_digest: DIGEST },
    ],
    capability_bindings: [
      { capability_id: 'builtin.deterministic-filter', capability_version: '1.0.0', bound_at: NOW },
    ],
    cadence: { enabled: true, kind: 'weekly', weekday: 3 },
    created_at: NOW,
    ...overrides,
  };
}

function scopeSummary(overrides) {
  return {
    request_digest: 'sha256:' + 'b'.repeat(64),
    capability_ids: ['builtin.deterministic-filter'],
    material_count: 1,
    selection_commitment: null,
    projection_commitment: null,
    ...overrides,
  };
}

async function main() {
  console.log('\n── P2-2 长期场景实例契约专项（存储 + 运行摘要 + 擦除闭包 + vendor + 静态接线）──');

  /* ══ A. 应用侧实例存储 ══ */
  const created = await Si.createInstance(dataDir, createInput());
  ok('A1 创建实例：draft 相位、revision=1、entry_count=0、change_log seq=1',
    created.instance.phase === 'draft' && created.instance.revision === 1
    && created.instance.entry_count === 0 && created.instance.change_log.length === 1
    && created.instance.change_log[0].intent === 'create',
    'phase=' + created.instance.phase);
  ok('A1b 创建实例：目标/资料授权/能力版本引用/周期随实例保存',
    created.instance.goal_text === '每周复盘一次建模练习'
    && created.instance.material_authorizations[0].document_id === DOC_A
    && created.instance.capability_bindings[0].capability_version === '1.0.0'
    && created.instance.cadence.enabled === true && created.instance.cadence.weekday === 3);
  ok('A1c 实例无 TTL：记录里不存在 expires_at 键（长期对象）',
    !Object.prototype.hasOwnProperty.call(created.instance, 'expires_at'));

  const replay = await Si.createInstance(dataDir, createInput());
  ok('A2 同 instance_id 重放幂等（existing:true，revision 不变）',
    replay.existing === true && replay.instance.instance_id === IID_A && replay.instance.revision === 1);

  const createdB = await Si.createInstance(dataDir, createInput({
    instance_id: IID_B, title: '世界信号观察', purpose: 'world_exploration',
    goal_text: '每周看一次外部信号', material_authorizations: [], capability_bindings: [],
    cadence: { enabled: false, kind: 'manual', weekday: null },
  }));
  ok('A2b 不同 instance_id 各自成实例（同窗口可并存不同目标/资料/能力配置）',
    createdB.existing === false && createdB.instance.instance_id === IID_B
    && createdB.instance.material_authorizations.length === 0);

  const upd = await Si.updateInstance(dataDir, {
    instance_id: IID_A, base_revision: 1,
    title: '数学建模备赛（第 2 版）',
    append_material_authorizations: [
      { document_id: DOC_B, authorized_at: LATER, source_digest: null },
      { document_id: DOC_B, authorized_at: LATER, source_digest: null },
    ],
    append_capability_bindings: [
      { capability_id: 'builtin.local-search', capability_version: '1.0.0', bound_at: LATER },
    ],
    detail: '补充资料与能力', at: LATER,
  });
  ok('A3 更新：revision=2、资料追忆同批去重（DOC_B 只入一次）、能力追加',
    upd.changed === true && upd.instance.revision === 2
    && upd.instance.material_authorizations.length === 2
    && upd.instance.capability_bindings.length === 2
    && upd.instance.change_log.length === 2 && upd.instance.change_log[1].seq === 2,
    'mats=' + upd.instance.material_authorizations.length);

  const updAgain = await Si.updateInstance(dataDir, {
    instance_id: IID_A, base_revision: 2,
    append_material_authorizations: [{ document_id: DOC_A, authorized_at: LATER, source_digest: DIGEST }],
    detail: '重复授权同一资料', at: LATER,
  });
  ok('A3b 重复授权同一资料不新增（按 document_id 去重）',
    updAgain.instance.material_authorizations.length === 2);

  const noop = await Si.updateInstance(dataDir, {
    instance_id: IID_A, base_revision: updAgain.instance.revision, detail: '', at: LATER,
  });
  ok('A4 空更新不 bump revision（changed:false）',
    noop.changed === false && noop.instance.revision === updAgain.instance.revision);

  await throwsCode('A4b 旧 base_revision 更新 → ERR_SCENE_INSTANCE_REVISION_CONFLICT',
    'ERR_SCENE_INSTANCE_REVISION_CONFLICT',
    () => Si.updateInstance(dataDir, { instance_id: IID_A, base_revision: 1, detail: '', at: LATER }));

  const entered = await Si.enterInstance(dataDir, {
    instance_id: IID_A, base_revision: updAgain.instance.revision, at: LATER,
  });
  ok('A5 进入：draft→active、entry_count=1、last_entered_at 落盘',
    entered.instance.phase === 'active' && entered.instance.entry_count === 1
    && entered.instance.last_entered_at === LATER);
  const entered2 = await Si.enterInstance(dataDir, {
    instance_id: IID_A, base_revision: entered.instance.revision, at: LATER,
  });
  ok('A5b 再次进入：entry_count=2（进入次数可观测）',
    entered2.instance.entry_count === 2 && entered2.instance.phase === 'active');

  const paused = await Si.pauseInstance(dataDir, {
    instance_id: IID_A, base_revision: entered2.instance.revision, reason: '本周先停', at: LATER,
  });
  ok('A6 暂停：active→paused、failure_note 不参与（change_log 留 pause）',
    paused.instance.phase === 'paused'
    && paused.instance.change_log[paused.instance.change_log.length - 1].intent === 'pause');
  await throwsCode('A6b 暂停中进入 → ERR_SCENE_INSTANCE_PHASE（暂停须先重开）',
    'ERR_SCENE_INSTANCE_PHASE',
    () => Si.enterInstance(dataDir, { instance_id: IID_A, base_revision: paused.instance.revision, at: LATER }));

  const resumed = await Si.resumeInstance(dataDir, {
    instance_id: IID_A, base_revision: paused.instance.revision, at: LATER,
  });
  ok('A7 重开：paused→active，entry_count 不变（重开不自动恢复运行授权）',
    resumed.instance.phase === 'active' && resumed.instance.entry_count === 2);

  const closedB = await Si.closeInstance(dataDir, {
    instance_id: IID_B, base_revision: createdB.instance.revision, reason: '不再观察', at: LATER,
  });
  ok('A8 关闭：closed、目标与资料授权收敛为空、能力版本与成果引用保留为历史',
    closedB.instance.phase === 'closed' && closedB.instance.goal_text === ''
    && closedB.instance.material_authorizations.length === 0
    && Array.isArray(closedB.instance.capability_bindings));
  const closedB2 = await Si.closeInstance(dataDir, {
    instance_id: IID_B, base_revision: closedB.instance.revision, reason: '再关', at: LATER,
  });
  ok('A8b 重复关闭幂等（existing:true，revision 不变）',
    closedB2.existing === true && closedB2.instance.revision === closedB.instance.revision);
  await throwsCode('A8c 已关闭实例变更 → ERR_SCENE_INSTANCE_CLOSED', 'ERR_SCENE_INSTANCE_CLOSED',
    () => Si.updateInstance(dataDir, { instance_id: IID_B, base_revision: closedB.instance.revision, title: 'x', at: LATER }));
  await throwsCode('A8d 已关闭实例进入 → ERR_SCENE_INSTANCE_CLOSED', 'ERR_SCENE_INSTANCE_CLOSED',
    () => Si.enterInstance(dataDir, { instance_id: IID_B, base_revision: closedB.instance.revision, at: LATER }));

  ok('A9 读取缺失实例 → null（main.cjs Get 分支映射 ERR_SCENE_INSTANCE_NOT_FOUND）',
    Si.getInstance(dataDir, IID_MISSING) === null);
  await throwsCode('A9b 未知键输入 → ERR_PAYLOAD（strict schema）', 'ERR_PAYLOAD',
    () => Si.createInstance(dataDir, createInput({ instance_id: IID_C, hack: 1 })));
  const listed = Si.listInstances(dataDir);
  ok('A9c 列表按 updated_at 倒序、全部在盘实例可见（无 TTL 过滤）',
    listed.length === 2 && listed[0].instance_id === IID_A, 'n=' + listed.length);

  /* ══ B. 运行摘要（同档） ══ */
  const startA = await Si.startRunSummary(dataDir, {
    summary_id: SUM_A, instance_id: IID_A, run_id: 'run-p22-a', run_kind: 'agent_run',
    started_at: LATER, scope_summary: scopeSummary(),
  });
  ok('B1 摘要开始：status=running、ended_at=null、receipt_available=false',
    startA.existing === false && startA.summary.status === 'running'
    && startA.summary.ended_at === null && startA.summary.receipt_available === false);
  const startA2 = await Si.startRunSummary(dataDir, {
    summary_id: SUM_A, instance_id: IID_A, run_id: 'run-p22-a', run_kind: 'agent_run',
    started_at: LATER, scope_summary: scopeSummary(),
  });
  ok('B1b 同 summary_id 重放幂等（existing:true）', startA2.existing === true);
  await throwsCode('B1c 摘要挂不存在的实例 → ERR_SCENE_INSTANCE_NOT_FOUND', 'ERR_SCENE_INSTANCE_NOT_FOUND',
    () => Si.startRunSummary(dataDir, {
      summary_id: SUM_B, instance_id: IID_MISSING, run_id: 'run-x', run_kind: 'agent_run',
      started_at: LATER, scope_summary: scopeSummary(),
    }));

  const finished = await Si.finishRunSummary(dataDir, {
    summary_id: SUM_A, status: 'cancelled', ended_at: LATER, steps: 3,
    receipt_available: true, receipt_id: 'run-p22-a', error_code: null, note: '用户取消',
  });
  ok('B2 结算：cancelled、steps/回执可查标志/说明落盘',
    finished.existing === false && finished.summary.status === 'cancelled'
    && finished.summary.steps === 3 && finished.summary.receipt_available === true
    && finished.summary.note === '用户取消');
  const finished2 = await Si.finishRunSummary(dataDir, {
    summary_id: SUM_A, status: 'cancelled', ended_at: LATER, steps: 3,
    receipt_available: true, receipt_id: 'run-p22-a', error_code: null, note: '用户取消',
  });
  ok('B2b 同终态重放幂等（existing:true）', finished2.existing === true);
  await throwsCode('B2c 已结算为 cancelled 后迟到 completed → ERR_SCENE_RUN_ALREADY_SETTLED',
    'ERR_SCENE_RUN_ALREADY_SETTLED',
    () => Si.finishRunSummary(dataDir, {
      summary_id: SUM_A, status: 'completed', ended_at: LATER, steps: 3,
      receipt_available: true, receipt_id: 'run-p22-a', error_code: null, note: null,
    }));
  await throwsCode('B2d 结算入参非终态 → ERR_SCENE_RUN_STATUS_INVALID', 'ERR_SCENE_RUN_STATUS_INVALID',
    () => Si.finishRunSummary(dataDir, { summary_id: SUM_A, status: 'running', ended_at: LATER }));
  await throwsCode('B2e 结算不存在的摘要 → ERR_SCENE_RUN_SUMMARY_NOT_FOUND',
    'ERR_SCENE_RUN_SUMMARY_NOT_FOUND',
    () => Si.finishRunSummary(dataDir, { summary_id: SUM_B, status: 'failed', ended_at: LATER }));

  const startC = await Si.startRunSummary(dataDir, {
    summary_id: SUM_B, instance_id: IID_A, run_id: 'run-p22-b', run_kind: 'scene_run',
    started_at: NOW, scope_summary: scopeSummary({ material_count: 0, capability_ids: [] }),
  });
  ok('B3 第二个摘要（同一实例可多次运行，run_kind 区分）',
    startC.existing === false && startC.summary.run_kind === 'scene_run');
  const interrupted = Si.interruptStaleRuns(dataDir, { at: LATER });
  ok('B4 冷重启扫描：仍 running 的摘要记 interrupted（已结算的不动）',
    interrupted.changed === true && interrupted.interrupted.length === 1
    && interrupted.interrupted[0].summary_id === SUM_B
    && interrupted.interrupted[0].status === 'interrupted'
    && /异常退出/.test(interrupted.interrupted[0].note || ''),
    'interrupted=' + interrupted.interrupted.length);
  const interruptedAgain = Si.interruptStaleRuns(dataDir, { at: LATER });
  ok('B4b 扫描幂等（无 running 时 changed:false）',
    interruptedAgain.changed === false && interruptedAgain.interrupted.length === 0);
  const rowsA = Si.listRunSummaries(dataDir, { instanceId: IID_A });
  ok('B5 按实例查历史：按 started_at 倒序、含取消与中断两条',
    rowsA.length === 2 && rowsA[0].summary_id === SUM_A
    && rowsA.some((r) => r.status === 'cancelled') && rowsA.some((r) => r.status === 'interrupted'));
  ok('B5b 范围摘要只存摘要值与计数（无正文/模型提示/密钥字段），且配置数/实际送达/实际调用分开',
    // P11 起多出 external_capability_evidence（外部能力执行证据），
    // P12 起加 source_context（来源授权摘要），P13 起加 model_context（个人认识授权摘要）；
    // 同样是「摘要与计数」，不含正文。
    Object.keys(rowsA[0].scope_summary).sort().join(',')
      === 'capability_ids,configured_material_count,delivered_knowledge_count,external_capability_evidence,invoked_capability_ids,material_count,model_context,projection_commitment,request_digest,selection_commitment,source_context'
    && !/request_text|prompt|api_key/.test(JSON.stringify(rowsA[0].scope_summary)));
  ok('B5b2 外部能力证据默认为空数组（没有外部能力的运行不留空壳对象）',
    Array.isArray(rowsA[0].scope_summary.external_capability_evidence)
    && rowsA[0].scope_summary.external_capability_evidence.length === 0,
    rowsA[0].scope_summary.external_capability_evidence);
  ok('B5b3 来源上下文默认为空数组（没有来源授权的运行不留空壳对象）',
    Array.isArray(rowsA[0].scope_summary.source_context)
    && rowsA[0].scope_summary.source_context.length === 0,
    rowsA[0].scope_summary.source_context);
  ok('B5b4 认识上下文默认为空数组（没有个人认识授权的运行不留空壳对象）',
    Array.isArray(rowsA[0].scope_summary.model_context)
    && rowsA[0].scope_summary.model_context.length === 0,
    rowsA[0].scope_summary.model_context);
  ok('B5c 读取单条摘要', Si.getRunSummary(dataDir, SUM_A).run_id === 'run-p22-a');
  ok('B5d 摘要不存在 → null', Si.getRunSummary(dataDir, '66666666-aaaa-4666-8666-666666666666') === null);

  // 旧档兼容：追加一份旧格式摘要（scope_summary 只有旧 5 键、无 receipt_view），严格读回后应就地补齐三键与 receipt_view=null。
  const legacySummaryId = '88888888-aaaa-4888-8888-888888888888';
  const legacyFile = path.join(dataDir, 'scene-instances.json');
  const legacyEnvelope = JSON.parse(fs.readFileSync(legacyFile, 'utf8'));
  const legacyBackup = JSON.parse(JSON.stringify(legacyEnvelope.run_summaries));
  legacyEnvelope.run_summaries = [...legacyEnvelope.run_summaries, {
    summary_id: legacySummaryId,
    instance_id: IID_A, run_id: 'run-legacy', run_kind: 'scene_run', status: 'completed',
    started_at: NOW, ended_at: LATER, steps: 1,
    scope_summary: {
      request_digest: null, capability_ids: [], material_count: 2,
      selection_commitment: null, projection_commitment: null,
    },
    receipt_available: false, receipt_id: null, error_code: null, note: null,
  }];
  fs.writeFileSync(legacyFile, JSON.stringify(legacyEnvelope, null, 2), 'utf8');
  const legacyRow = SE.readStoreStrict(dataDir).run_summaries.find((r) => r.summary_id === legacySummaryId);
  ok('B5b2 旧档范围摘要（只有 5 个旧键）读取时就地补齐三键与 receipt_view=null，不报损坏',
    !!legacyRow && legacyRow.scope_summary.configured_material_count === 2
    && legacyRow.scope_summary.delivered_knowledge_count === 2
    && Array.isArray(legacyRow.scope_summary.invoked_capability_ids)
    && legacyRow.scope_summary.invoked_capability_ids.length === 0
    && Array.isArray(legacyRow.scope_summary.external_capability_evidence)
    && legacyRow.scope_summary.external_capability_evidence.length === 0
    && Array.isArray(legacyRow.scope_summary.source_context)
    && legacyRow.scope_summary.source_context.length === 0
    && Array.isArray(legacyRow.scope_summary.model_context)
    && legacyRow.scope_summary.model_context.length === 0
    && legacyRow.receipt_view === null);
  // 还原，避免污染后续断言（B6 之后还有 C/D/E 段读取同一份文件）
  legacyEnvelope.run_summaries = legacyBackup;
  fs.writeFileSync(legacyFile, JSON.stringify(legacyEnvelope, null, 2), 'utf8');

  // 保留上限：注入 205 条 running 摘要后写入，裁剪到 200
  const many = [];
  for (let i = 0; i < 205; i++) {
    const sec = String(i).padStart(2, '0');
    many.push({
      summary_id: '7777' + sec + '00-aaaa-4777-8777-7777777777' + sec,
      instance_id: IID_C, run_id: 'run-many-' + i, run_kind: 'agent_run', status: 'completed',
      started_at: '2026-11-25T00:00:' + sec + '.000Z', ended_at: '2026-11-25T00:01:' + sec + '.000Z',
      steps: 0, scope_summary: scopeSummary(), receipt_available: false, receipt_id: null,
      error_code: null, note: null,
    });
  }
  const keptIds = K.selectRetainedRunSummaries(many, IID_C);
  ok('B6 每实例保留上限 200：按 started_at 保留最新 N 条（淘汰最旧）',
    K.SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX === 200 && keptIds.length === 200
    && !keptIds.includes(many[0].summary_id) && keptIds.includes(many[204].summary_id));

  /* ══ C. 擦除闭包 ══ */
  const missing = SE.readStoreStrict(path.join(tmp, 'no-such-dir'));
  ok('C1 文件不存在 → present:false（首启零噪声）',
    missing.present === false && missing.instances.length === 0 && missing.run_summaries.length === 0);
  const corruptDir = path.join(tmp, 'corrupt');
  fs.mkdirSync(corruptDir, { recursive: true });
  fs.writeFileSync(path.join(corruptDir, 'scene-instances.json'), '{oops', 'utf8');
  throwsCodeSync('C2 文件损坏 → ERR_STORAGE_CORRUPT（fail-closed，不静默修复）', 'ERR_STORAGE_CORRUPT',
    () => SE.readStoreStrict(corruptDir));
  const unknownKeyDir = path.join(tmp, 'unknown-key');
  fs.mkdirSync(unknownKeyDir, { recursive: true });
  const storedNow = SE.readStoreStrict(dataDir);
  fs.writeFileSync(path.join(unknownKeyDir, 'scene-instances.json'), JSON.stringify({
    schema_version: 1, instances: [{ ...storedNow.instances[0], extra_field: 1 }], run_summaries: [],
  }), 'utf8');
  throwsCodeSync('C2b 实例含未知键 → ERR_STORAGE_CORRUPT（字段集合严格）', 'ERR_STORAGE_CORRUPT',
    () => SE.readStoreStrict(unknownKeyDir));

  const legacyDir = path.join(tmp, 'legacy');
  fs.mkdirSync(legacyDir, { recursive: true });
  fs.writeFileSync(path.join(legacyDir, 'scene-instances.json'), JSON.stringify({
    schema_version: 1, instances: [storedNow.instances[0]],
  }), 'utf8');
  const legacy = SE.readStoreStrict(legacyDir);
  ok('C3 旧档兼容：v1 早期草稿缺 run_summaries → 读时归一为空数组（其余仍严格）',
    legacy.present === true && legacy.instances.length === 1 && legacy.run_summaries.length === 0);

  const refs = new Set(SE.instanceReferences({
    material_authorizations: [{ document_id: DOC_A }, { document_id: DOC_B }],
    outcome_refs: { action_ids: [ACT_A], reflection_ids: [], knowledge_ids: [] },
    capability_bindings: [{ capability_id: 'builtin.local-search' }],
  }));
  ok('C4 引用收集：资料授权与成果引用入集（能力 ID 不参与对象归属）',
    refs.has(DOC_A) && refs.has(DOC_B) && refs.has(ACT_A) && !refs.has('builtin.local-search'),
    'refs=' + refs.size);

  const subsetDir = path.join(tmp, 'subset');
  fs.mkdirSync(subsetDir, { recursive: true });
  const snapshot = SE.readStoreStrict(dataDir);
  fs.writeFileSync(path.join(subsetDir, 'scene-instances.json'), JSON.stringify({
    schema_version: 1, instances: snapshot.instances, run_summaries: snapshot.run_summaries,
  }), 'utf8');
  const before = SE.readStoreStrict(subsetDir);
  const del = SE.applySubsetFilter(subsetDir, [IID_A]);
  const afterDel = SE.readStoreStrict(subsetDir);
  ok('C5 子集过滤：planned 实例恰被删除，其余保留',
    del.deleted_ids.length === 1 && del.deleted_ids[0] === IID_A
    && del.already_absent_ids.length === 0
    && afterDel.instances.length === before.instances.length - 1
    && !afterDel.instances.some((i) => i.instance_id === IID_A));
  ok('C5b 连带删除：被删实例的运行摘要一并收敛（不留孤儿）',
    del.deleted_summary_ids.length === 2
    && !afterDel.run_summaries.some((r) => r.instance_id === IID_A)
    && afterDel.run_summaries.length === before.run_summaries.length - 2,
    'deleted_summaries=' + del.deleted_summary_ids.length);
  const del2 = SE.applySubsetFilter(subsetDir, [IID_A]);
  ok('C5c 重复执行幂等：已不在盘的计入 already_absent',
    del2.deleted_ids.length === 0 && del2.already_absent_ids.length === 1);

  const driftDir = path.join(tmp, 'drift');
  fs.mkdirSync(driftDir, { recursive: true });
  throwsCodeSync('C6 plan 时有文件、执行时缺且 planned 非空 → ERR_ERASURE_DRAFTS_DRIFT',
    'ERR_ERASURE_DRAFTS_DRIFT', () => SE.applySubsetFilter(driftDir, [IID_A]));
  const driftOk = SE.applySubsetFilter(driftDir, []);
  ok('C6b 文件缺失但 planned 为空 → 零动作幂等', driftOk.file_present === false && driftOk.deleted_ids.length === 0);

  const globDir = path.join(tmp, 'global');
  fs.mkdirSync(globDir, { recursive: true });
  fs.writeFileSync(path.join(globDir, 'scene-instances.json'), JSON.stringify({
    schema_version: 1, instances: snapshot.instances, run_summaries: snapshot.run_summaries,
  }), 'utf8');
  SE.applyGlobalFileDelete(globDir);
  ok('C7 全局删除：文件移除', !fs.existsSync(path.join(globDir, 'scene-instances.json')));
  SE.applyGlobalFileDelete(globDir);
  ok('C7b 全局删除幂等（文件已不在）', true);

  /* ══ D. kernel vendor 接线 ══ */
  ok('D1 相位常量 = draft/active/paused/closed', K.SCENE_INSTANCE_PHASES.join(',') === 'draft,active,paused,closed');
  ok('D1b 运行状态常量含 interrupted（冷重启未结算语义）',
    K.SCENE_RUN_STATUSES.includes('interrupted') && K.SCENE_RUN_STATUSES.includes('running'));
  ok('D1c 上限常量：实例 200 / 摘要总 2000 / 每实例 200',
    K.SCENE_INSTANCES_MAX === 200 && K.SCENE_RUN_SUMMARIES_MAX === 2000
    && K.SCENE_RUN_SUMMARIES_PER_INSTANCE_MAX === 200);
  const parsedInstance = K.SceneInstanceSchema.safeParse(SE.readStoreStrict(dataDir).instances[0]);
  ok('D2 vendor SceneInstanceSchema 解析真实在盘实例', parsedInstance.success,
    parsedInstance.success ? '' : JSON.stringify(parsedInstance.error.issues).slice(0, 160));
  const parsedEnvelope = K.SceneStoreFileEnvelopeSchema.safeParse({
    schema_version: 1, instances: SE.readStoreStrict(dataDir).instances,
    run_summaries: SE.readStoreStrict(dataDir).run_summaries,
  });
  ok('D2b 信封 Schema：instances + run_summaries 同档可解析',
    parsedEnvelope.success, parsedEnvelope.success ? '' : JSON.stringify(parsedEnvelope.error.issues).slice(0, 160));
  const planNew = K.ErasureDraftsPlanSchema.safeParse({
    mode: 'subset_filter', file_present_at_plan: true, planned_ids: [IID_A], unattributed_count: 0,
    scene_instance_plan: {
      mode: 'subset_filter', file_present_at_plan: true, planned_ids: [IID_A], unattributed_count: 0,
    },
  });
  const planOld = K.ErasureDraftsPlanSchema.safeParse({
    mode: 'subset_filter', file_present_at_plan: true, planned_ids: [IID_A], unattributed_count: 0,
  });
  ok('D3 ErasureDraftsPlanSchema：新计划体（含 scene_instance_plan）与旧计划体（缺席）均合法',
    planNew.success && planOld.success,
    (planNew.success ? '' : 'new:' + JSON.stringify(planNew.error.issues).slice(0, 120))
    + (planOld.success ? '' : ' old:' + JSON.stringify(planOld.error.issues).slice(0, 120)));
  // business_erased.scene_instances：在场时按冻结计划对账，缺席 = 不在范围（旧回执兼容）。
  const businessErased = K.ErasureStageResultsSchema.shape.business_erased.unwrap();
  const sceneResultSchema = businessErased.shape.scene_instances;
  const resultNew = sceneResultSchema.safeParse({
    mode: 'subset_filter', file_present_at_plan: true, planned_ids: [IID_A],
    deleted_ids: [IID_A], already_absent_ids: [], unattributed_left: 0,
    deleted_summary_ids: [SUM_A],
  });
  const resultOld = sceneResultSchema.safeParse(undefined);
  ok('D3b business_erased.scene_instances：结果字段可解析且缺席合法（旧回执仍解析）',
    resultNew.success && resultOld.success && sceneResultSchema.isOptional(),
    resultNew.success ? '' : JSON.stringify(resultNew.error.issues).slice(0, 160));
  ok('D4 擦除矩阵 drafts_and_temp 含 scene_instance（文件内声明）',
    /scene_instance/.test(fs.readFileSync(path.join(ROOT, 'packages/kernel/src/schema/domain-erasure.ts'), 'utf8'))
    && K.ERASURE_TARGET_GROUPS.drafts_and_temp.kinds.includes('scene_instance'),
    K.ERASURE_TARGET_GROUPS.drafts_and_temp.kinds.join(','));

  /* ══ E. 静态接线门 ══ */
  const dc = fs.readFileSync(path.join(ROOT, 'electron/lib/domain-commands.cjs'), 'utf8');
  const instanceCommands = ['Create', 'Update', 'Enter', 'Pause', 'Resume', 'Close', 'List', 'Get'];
  ok('E1 命令白名单登记 8 个 SceneInstance* + SceneRunSummaryList + SceneCapabilityCatalog',
    instanceCommands.every((k) => dc.includes(`'SceneInstance${k}'`))
    && dc.includes("'SceneRunSummaryList'") && dc.includes("'SceneCapabilityCatalog'"));

  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron/main.cjs'), 'utf8');
  ok('E2 main.cjs 分发 8 个实例命令（单一写者队列内）',
    instanceCommands.every((k) => mainSrc.includes(`'SceneInstance${k}'`)));
  ok('E3 main.cjs 实例存储走 growth-data 目录 + scene-instances.cjs',
    mainSrc.includes('scene-instances.cjs') && mainSrc.includes('interruptStaleRuns'));
  ok('E4 main.cjs 运行归属台账：bind/get/release + 终态补结算暂存',
    mainSrc.includes('bindRunToSceneInstance') && mainSrc.includes('getRunSceneBinding')
    && mainSrc.includes('releaseRunSceneBinding') && mainSrc.includes('scenePendingTerminals'));
  ok('E5 main.cjs 运行前复核：能力已登记/未停用/版本未漂移 + 资料来源可读',
    mainSrc.includes('precheckSceneInstanceScope')
    && mainSrc.includes('ERR_SCENE_CAPABILITY_UNAVAILABLE')
    && mainSrc.includes('ERR_SCENE_CAPABILITY_DISABLED')
    && mainSrc.includes('ERR_SCENE_CAPABILITY_VERSION_DRIFT')
    && mainSrc.includes('assertKnowledgeSourceLive'));
  ok('E6 main.cjs AgentRunStart 携带 scene_instance_id 三码校验（NOT_FOUND/CLOSED/PHASE）',
    mainSrc.includes('ERR_SCENE_INSTANCE_NOT_FOUND')
    && mainSrc.includes('ERR_SCENE_INSTANCE_CLOSED')
    && mainSrc.includes('ERR_SCENE_INSTANCE_PHASE')
    && mainSrc.includes('scene_instance_id'));
  ok('E7 Broker 终态回调：onRunFinished 在 finally 内吞异常（观测面不影响终态）',
    (() => {
      const broker = fs.readFileSync(path.join(ROOT, 'electron/lib/agent/agent-run-broker.cjs'), 'utf8');
      return broker.includes('onRunFinished') && /try\s*\{\s*onRunFinished\(record\)/.test(broker);
    })());

  const coord = fs.readFileSync(path.join(ROOT, 'electron/lib/erasure/erasure-coordinator.cjs'), 'utf8');
  ok('E8 擦除协调器：scene_instance_plan 规划 + 子集/全局执行 + DRIFT 收敛 + 摘要级结果',
    coord.includes('scene_instance_plan') && coord.includes('erasure-scene-instances.cjs')
    && coord.includes('applySubsetFilter') && coord.includes('applyGlobalFileDelete')
    && coord.includes('deleted_summary_ids') && coord.includes('ERR_ERASURE_DRAFTS_DRIFT'));

  // 能力目录与复核同一份装配，且运行自身能力不可绑定（P11 接缝 + 推荐池口径一致）。
  const catalogModule = require(path.join(ROOT, 'electron/lib/scene/scene-capability-registry.cjs'));
  const catalogRows = catalogModule.listSceneCapabilities();
  const catalogIds = catalogRows.map((row) => row.capability_id);
  ok('E8b 能力目录与复核共用同一装配：目录可读且版本为字符串',
    catalogRows.length >= 7
    && catalogRows.every((row) => typeof row.capability_id === 'string' && typeof row.version === 'string'
      && row.status === 'active'),
    'n=' + catalogRows.length);
  ok('E8c 目录不含运行自身能力（pi-deliberation 不是可绑定能力，由 Broker 无条件预检）',
    !catalogIds.some((id) => /deliberation/.test(id)),
    catalogIds.join(','));
  ok('E8d main.cjs 的场景能力装配已下沉到独立模块（复核与目录不再各写一份）',
    mainSrc.includes('scene-capability-registry.cjs')
    && !mainSrc.includes('PI_DELIBERATION_CAPABILITY_MANIFEST'));

  const page = fs.readFileSync(path.join(ROOT, 'apps/web/src/pages/SceneInstancesPage.tsx'), 'utf8');
  const brokerSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/agent/agent-run-broker.cjs'), 'utf8');
  const dataCommandSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/data-command.ts'), 'utf8');
  const domainCommandsSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/domain-commands.cjs'), 'utf8');
  const sceneInstancesSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/lib/scene-instances.ts'), 'utf8');
  const bindingsSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/scene/scene-run-bindings.cjs'), 'utf8');
  ok('E9 场景页：实例列表/详情/进入/暂停/重开/关闭/真运行/历史挂点齐备',
    page.includes('gp-scene-instances') && page.includes('gp-scene-instance-list')
    && page.includes('gp-scene-instance-detail') && page.includes('gp-scene-instance-enter')
    && page.includes('gp-scene-instance-pause') && page.includes('gp-scene-instance-resume')
    && page.includes('gp-scene-instance-close') && page.includes('gp-scene-instance-start')
    && page.includes('gp-scene-instance-runs'));
  ok('E9b 场景页：运行归属随启动下发（scene_instance_id）+ 范围复核失败即中止',
    page.includes('scene_instance_id') && page.includes('本次未调用模型'));
  ok('E9c 场景页仍嵌 M4E 原型（既有场景脚本入口不断）',
    page.includes('ScenePrototypePage'));
  const appSrc = fs.readFileSync(path.join(ROOT, 'apps/web/src/App.tsx'), 'utf8');
  ok('E10 App 路由挂长期场景页（scenes 页 = 实例面，原型在其内可达）',
    appSrc.includes('SceneInstancesPage'));
  const sidebar = fs.readFileSync(path.join(ROOT, 'apps/web/src/components/Sidebar.tsx'), 'utf8');
  ok('E10b 工作空间子导航保留长期场景入口',
    sidebar.includes('data-page="scenes"') && sidebar.includes('长期场景'));

  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'electron/vendor/erasure-persistence-manifest.json'), 'utf8'));
  const manifestPaths = new Set((manifest.files || []).map((f) => f.path));
  const violationCount = Array.isArray(manifest.violations) ? manifest.violations.length : manifest.violations;
  ok('E11 写点清单已含实例存储与擦除闭包模块（violations=0）',
    manifestPaths.has('electron/lib/scene/scene-instances.cjs')
    && manifestPaths.has('electron/lib/erasure/erasure-scene-instances.cjs')
    && violationCount === 0,
    'files=' + manifest.files.length + ' violations=' + violationCount);
  const bkm = fs.readFileSync(path.join(ROOT, 'scripts/build-kernel-main.cjs'), 'utf8');
  ok('E12 kernel 打包源清单含 scene-instance.ts（vendor 可复现）',
    bkm.includes('packages/kernel/src/schema/scene-instance.ts'));
  const kme = fs.readFileSync(path.join(ROOT, 'scripts/kernel-main-entry.ts'), 'utf8');
  ok('E12b kernel-main-entry 导出实例契约（构造/状态机/摘要/信封）',
    kme.includes('buildSceneInstanceCreate') && kme.includes('applySceneInstanceEnter')
    && kme.includes('SceneStoreFileEnvelopeSchema') && kme.includes('applySceneRunSummaryInterrupt')
    && kme.includes('selectRetainedRunSummaries')
    && kme.includes('SceneRunReceiptViewSchema') && kme.includes('applySceneRunSummaryScope'));

  /* ── F 段：定向收口三项（授权约束真实执行 / 归属·取消·关闭 / 回执与编辑）── */
  const scopeSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/scene/scene-run-scope.cjs'), 'utf8');
  ok('F1 范围约束模块：能力绑定、锚点、出处（派生知识来源文档）三项校验齐备',
    scopeSrc.includes('boundCapabilityIds') && scopeSrc.includes('authorizedDocumentIds')
    && scopeSrc.includes('collectObjectProvenance') && scopeSrc.includes('enforceRunScope')
    && scopeSrc.includes('ERR_SCENE_SCOPE_VIOLATION'));
  ok('F1b 出处校验覆盖派生知识（知识单元/集合/实践都追到来源文档）',
    scopeSrc.includes("'knowledge_unit'") && scopeSrc.includes("'knowledge_collection'")
    && scopeSrc.includes("'knowledge_practice'") && scopeSrc.includes('source_document_ids'));
  ok('F1c 绑定的确定性过滤能力真执行（实际调用可观测，不是只记配置）',
    scopeSrc.includes('applyDeterministicFilter') && scopeSrc.includes('invokedCapabilityIds'));
  ok('F2 AgentRunStart 在启动前执行范围约束（失败直接返回，不创建运行）',
    /enforceRunScope\s*\(/.test(mainSrc)
    && /if \(!sceneScopeResult\.ok\) \{[\s\S]{0,200}?return \{ ok: false, code: sceneScopeResult\.code/.test(mainSrc));
  ok('F2b 摘要按实际送达与宿主执行证据生成（配置数/送达/请求/实际调用分开）',
    mainSrc.includes('configured_material_count') && mainSrc.includes('delivered_knowledge_count')
    && mainSrc.includes('invoked_capability_ids') && mainSrc.includes('delivered_ids'));
  ok('F3 运行状态与取消核验实例归属（错实例读不到也取消不了）',
    mainSrc.includes('getRunSceneBinding') && bindingsSrc.includes('ERR_SCENE_RUN_MISMATCH')
    && /resolveSceneOwnershipForRun\(\{[\s\S]{0,300}?action: 'read'/.test(mainSrc)
    && /resolveSceneOwnershipForRun\(\{[\s\S]{0,300}?action: 'cancel'/.test(mainSrc));
  ok('F3b 关闭与启动不交错：有活动运行即拒关闭',
    mainSrc.includes('ERR_SCENE_INSTANCE_RUNNING') && mainSrc.includes('listRunningSummaries'));
  ok('F4 回执视图落盘且可单条读回（脱敏，不含正文/提示/密钥）',
    mainSrc.includes('receiptViewOf') && mainSrc.includes('SceneRunSummaryGet')
    && !/receiptViewOf[\s\S]{0,600}?request_text/.test(mainSrc));
  ok('F4b 回执视图字段与 kernel 契约一致（context/steps/candidates/permissions）',
    mainSrc.includes('temp_dir_cleaned') && mainSrc.includes('selection_commitment')
    && mainSrc.includes('engine_verified'));
  ok('F5 已保存实例可编辑：移除资料/移除能力/重绑版本三条通路都在',
    mainSrc.includes('remove_material_document_ids') && mainSrc.includes('remove_capability_ids')
    && mainSrc.includes('rebind_capability_versions')
    && page.includes('gp-scene-instance-edit-apply'));
  ok('F5b 场景页：回执详情可打开、中断如实显示、取消区分已请求',
    page.includes('gp-scene-instance-run-open') && page.includes('gp-scene-instance-run-receipt')
    && page.includes('gp-scene-instance-run-receipt-missing')
    && page.includes('gp-scene-instance-cancel-requested'));
  ok('F5c 场景页：运行状态与取消都带实例身份（主进程据此核验归属）',
    /agentRunRunStatus\([^)]*instance_id/.test(page) && /agentRunCancel\([^)]*instance_id/.test(page));

  /* ── G 段：二次收口（归属覆盖缺省与终态 / 预览·启动·回执共用过滤后集合）── */
  ok('G1 结算不释放归属：终态仍保留可核验条目（release 只留作显式清理）',
    /markRunSceneBindingTerminal\(record\.runId\)/.test(mainSrc)
    && /function markRunSceneBindingTerminal/.test(mainSrc)
    && /finally \{[\s\S]{0,300}?markRunSceneBindingTerminal/.test(mainSrc));
  ok('G2 归属台账有上限且只淘汰已终态条目（不丢活跃归属）',
    mainSrc.includes('SCENE_RUN_BINDINGS_MAX') && mainSrc.includes('scene-run-bindings.cjs')
    && bindingsSrc.includes('terminal: false')
    && /if \(value && value\.terminal\) entries\.delete\(key\)/.test(bindingsSrc));
  ok('G3 读取状态必须声明实例身份（缺省即拒，不再空串放行）',
    bindingsSrc.includes('if (!claimed) return mismatch();')
    && /resolveSceneOwnershipForRun\(\{[\s\S]{0,300}?action: 'read'/.test(mainSrc));
  ok('G4 取消省略运行 ID 时先解析默认运行再按该运行归属核验',
    mainSrc.includes('getWindowRunId') && /explicitRunId \|\| broker\.getWindowRunId\(webContentsId\)/.test(mainSrc));
  ok('G5 Broker 暴露 getWindowRunId（取消省略 run_id 的解析入口）',
    brokerSrc.includes('function getWindowRunId') && /return \{[\s\S]{0,400}?getWindowRunId/.test(brokerSrc));
  ok('G6 预览按实例授权与绑定能力过滤后再签发承诺（scene_scope 随预览返回）',
    mainSrc.includes('previewSceneInstanceId') && mainSrc.includes('scene_scope')
    && /effective_selected_ids/.test(mainSrc)
    && /compileContextPackagePreview\([\s\S]{0,200}?effectiveSelectedIds/.test(mainSrc));
  ok('G7 场景页预览带实例身份与请求能力，启动使用过滤后的实际送达集合',
    page.includes('scene_instance_id: selected.instance_id')
    && page.includes('capability_ids: capabilityIds')
    && page.includes('effective_selected_ids'));
  ok('G8 预览接口类型暴露 scene_scope（命令层与页面同源）',
    dataCommandSrc.includes('SceneRunScopePreviewView') && dataCommandSrc.includes('scene_scope')
    && dataCommandSrc.includes('scene_instance_id?: string | null'));

  /* ── H 段：三次收口（归属寿命与运行记录一致 / 桌面先看范围再确认）── */
  ok('H1 归属随运行记录保存（寿命与「还能不能读到这条运行」一致）',
    brokerSrc.includes('sceneOwnership') && /runRecord = \{[\s\S]{0,3000}?sceneOwnership/.test(brokerSrc)
    && /options\.sceneOwnership[\s\S]{0,400}?instance_id/.test(brokerSrc));
  ok('H2 getRunState 回传场景归属（台账淘汰后仍能定位权威实例）',
    /function getRunState[\s\S]{0,1200}?scene_ownership/.test(brokerSrc));
  ok('H3 归属判定优先用运行记录、台账兜底，两源冲突即拒',
    bindingsSrc.includes('const authoritative = brokerInstance || ledgerInstance')
    && /ledgerInstance && brokerInstance && ledgerInstance !== brokerInstance/.test(bindingsSrc)
    && bindingsSrc.includes('sceneOwned: false'));
  ok('H4 读取与取消共用同一判定入口（不再各写一遍判据）',
    /function resolveSceneOwnershipForRun/.test(mainSrc)
    && /resolveSceneOwnershipForRun\(\{[\s\S]{0,300}?action: 'read'/.test(mainSrc)
    && /resolveSceneOwnershipForRun\(\{[\s\S]{0,300}?action: 'cancel'/.test(mainSrc));
  // 回归教训：归属取证函数在模块顶层，若它依赖命令分支里的局部 `require`，
  // 运行时就是 ReferenceError → 被 catch 吞掉 → 取证恒失败 → 台账淘汰后放行。
  // 因此这里断言「取证函数自己解析 Broker」，而不是继承分支内的变量。
  const ownershipFnBody = (() => {
    const start = mainSrc.indexOf('function resolveSceneOwnershipForRun');
    if (start < 0) return '';
    const end = mainSrc.indexOf('\n}', start);
    return end < 0 ? mainSrc.slice(start, start + 1600) : mainSrc.slice(start, end);
  })();
  ok('H4b 归属取证函数自带 Broker 解析（不依赖命令分支内的局部 require）',
    /require\('\.\/lib\/agent\/agent-run-runtime\.cjs'\)/.test(ownershipFnBody)
    && /getRunState\(/.test(ownershipFnBody)
    && !/catch \{[\s\S]{0,120}?brokerOwnership = null;/.test(ownershipFnBody.replace(/\n\s*\/\/[^\n]*/g, '')));
  ok('H5 启动前把归属交给 Broker（不是启动后再补登记）',
    /broker\.startRun\([\s\S]{0,400}?sceneOwnership: sceneInstance/.test(mainSrc));
  // 预览处理函数体（handlePreviewScope → handleConfirmStart 之间）不得出现 agentRunStart：预览只读，绝不建运行。
  const previewBody = page.slice(page.indexOf('async function handlePreviewScope()'), page.indexOf('async function handleConfirmStart'));
  ok('H6 桌面两阶段：先「查看实际范围」再「确认启动」（预览不建运行）',
    page.includes('gp-scene-instance-preview') && page.includes('handlePreviewScope')
    && page.includes('handleConfirmStart') && page.includes('gp-scene-instance-scope-preview')
    && previewBody.length > 0 && !previewBody.includes('agentRunStart('));
  ok('H7 预览面板展示保留/剔除与原因，锚点被剔除时可改选',
    page.includes('gp-scene-instance-scope-filtered') && page.includes('unresolved_placeholder')
    && page.includes('gp-scene-instance-anchor')
    && page.includes('gp-scene-instance-scope-anchor-filtered'));
  ok('H8 确认启动时重算并比对：范围变了就要求重新确认（不沿用旧承诺）',
    page.includes('samePreview(') && /范围在你查看之后发生了变化/.test(page)
    && /setScopePreview\(fresh\)/.test(page));
  ok('H9 剔除明细按对象与原因展示（不是只给数量）',
    dataCommandSrc.includes('SceneRunScopeFilteredOutView')
    && /filtered_out: SceneRunScopeFilteredOutView\[\]/.test(dataCommandSrc));

  /* ── H 段运行时：归属台账淘汰与判定（纯内存，直接跑真模块）── */
  const RB = require(path.join(ROOT, 'electron/lib/scene/scene-run-bindings.cjs'));
  const ledger = RB.createSceneRunBindings({ max: 2 });
  const RUN_1 = 'run-1-1111';
  const RUN_2 = 'run-2-2222';
  const RUN_3 = 'run-3-3333';
  ledger.bind({ runId: RUN_1, windowId: 7, instanceId: IID_A, summaryId: SUM_A });
  ledger.bind({ runId: RUN_2, windowId: 7, instanceId: IID_B, summaryId: SUM_B });
  ledger.bind({ runId: RUN_3, windowId: 7, instanceId: IID_C, summaryId: SUM_A });
  ok('H10 台账上限只淘汰已终态条目：活跃归属一个都不丢（允许暂时超过上限）',
    ledger.size() === 3
    && ledger.get(RUN_1) !== null && ledger.get(RUN_2) !== null && ledger.get(RUN_3) !== null,
    'size=' + ledger.size());
  ledger.markTerminal(RUN_1);
  ledger.bind({ runId: 'run-4-4444', windowId: 7, instanceId: IID_A, summaryId: SUM_A });
  ok('H11 有终态条目时按插入顺序淘汰最旧的终态条目（活跃条目留下）',
    ledger.get(RUN_1) === null && ledger.get(RUN_2) !== null
    && ledger.get(RUN_3) !== null && ledger.get('run-4-4444') !== null,
    'size=' + ledger.size());
  ok('H12 终态条目被淘汰后，运行记录里的归属仍能证实（broker 侧取证优先）',
    ledger.get(RUN_1) === null
    && RB.resolveSceneRunOwnership({
      ledgerBinding: null,
      brokerOwnership: { instance_id: IID_A, summary_id: SUM_A, window_id: 7 },
      windowId: 7,
      claimedInstanceId: IID_A,
      action: 'read',
    }).ok === true);
  ok('H13 台账被淘汰后，别的实例与未声明实例仍读不到（归属判定不依赖台账）',
    RB.resolveSceneRunOwnership({
      ledgerBinding: null,
      brokerOwnership: { instance_id: IID_A, summary_id: SUM_A, window_id: 7 },
      windowId: 7,
      claimedInstanceId: IID_B,
      action: 'read',
    }).code === 'ERR_SCENE_RUN_MISMATCH'
    && RB.resolveSceneRunOwnership({
      ledgerBinding: null,
      brokerOwnership: { instance_id: IID_A, summary_id: SUM_A, window_id: 7 },
      windowId: 7,
      claimedInstanceId: '',
      action: 'read',
    }).code === 'ERR_SCENE_RUN_MISMATCH'
    && RB.resolveSceneRunOwnership({
      ledgerBinding: null,
      brokerOwnership: { instance_id: IID_A, summary_id: SUM_A, window_id: 7 },
      windowId: 7,
      claimedInstanceId: IID_A,
      action: 'cancel',
    }).ok === true);
  ok('H14 台账与运行记录冲突、或窗口不符时一律拒绝',
    RB.resolveSceneRunOwnership({
      ledgerBinding: { instance_id: IID_A, window_id: 7 },
      brokerOwnership: { instance_id: IID_B, summary_id: SUM_B, window_id: 7 },
      windowId: 7,
      claimedInstanceId: IID_A,
      action: 'read',
    }).code === 'ERR_SCENE_RUN_MISMATCH'
    && RB.resolveSceneRunOwnership({
      ledgerBinding: { instance_id: IID_A, window_id: 9 },
      brokerOwnership: null,
      windowId: 7,
      claimedInstanceId: IID_A,
      action: 'read',
    }).code === 'ERR_SCENE_RUN_MISMATCH');
  ok('H15 无场景归属的运行按原合同放行（普通思辨 / W4 工作台不受影响）',
    RB.resolveSceneRunOwnership({
      ledgerBinding: null,
      brokerOwnership: null,
      windowId: 7,
      claimedInstanceId: '',
      action: 'cancel',
    }).ok === true);

  /* ── I 段：四次收口（预览依据绑定实例 / 配置修订 / 窗口会话 / 实际送达范围）── */
  const PL = require(path.join(ROOT, 'electron/lib/scene/scene-preview-ledger.cjs'));
  const previewSrc = fs.readFileSync(path.join(ROOT, 'electron/lib/scene/scene-preview-ledger.cjs'), 'utf8');
  const WIN_A = 11;
  const WIN_B = 12;
  const SESS_A = 'sess-a';
  const baseFacts = (over) => ({
    instance_id: IID_A,
    instance_revision: 2,
    window_id: WIN_A,
    session_id: SESS_A,
    purpose: 'knowledge_review',
    anchor_type: 'knowledge_unit',
    anchor_id: KU_A,
    selected_ids: [KU_A, KU_B],
    capability_ids: ['builtin.deterministic-filter'],
    selection_commitment: 'sha256:' + 'a'.repeat(64),
    projection_commitment: 'sha256:' + 'b'.repeat(64),
    generation: 7,
    delivered_ids: [KU_A, KU_B],
    ...(over || {}),
  });
  const pvLedger = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  const issued = pvLedger.issue(baseFacts());
  ok('I1 签发预览依据返回 scp- 前缀 id、过期时刻与事实快照',
    typeof issued.preview_id === 'string' && issued.preview_id.startsWith('scp-')
    && typeof issued.expires_at === 'string' && issued.facts.instance_id === IID_A,
    issued.preview_id);
  ok('I2 依据 id 是事实的确定性哈希（同事实同 id，换事实换 id）',
    pvLedger.issue(baseFacts({ instance_id: IID_B })).preview_id !== issued.preview_id);
  ok('I3 凭同一份事实消费成功，并标记已消费',
    pvLedger.consume(issued.preview_id, baseFacts()).preview_id === issued.preview_id);
  await throwsCode('I4 同一张依据第二次消费被拒（一次预览只能授权一次启动）',
    'ERR_SCENE_PREVIEW_CONSUMED', async () => pvLedger.consume(issued.preview_id, baseFacts()));

  const l2 = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  const i2 = l2.issue(baseFacts());
  await throwsCode('I5 缺少依据 id 时拒绝（场景运行必须先看范围）',
    'ERR_SCENE_PREVIEW_REQUIRED', async () => l2.consume('', baseFacts()));
  await throwsCode('I6 实例不符被拒（别的实例的预览不能启动本实例）',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l2.consume(i2.preview_id, baseFacts({ instance_id: IID_B })));
  ok('I7 实例不符时文案点明「另一个场景实例」',
    (() => { try { l2.consume(i2.preview_id, baseFacts({ instance_id: IID_B })); } catch (e) { return /另一个场景实例/.test(e.message); } return false; })());
  await throwsCode('I8 配置修订不符被拒（改过配置就不能用旧预览）',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l2.consume(i2.preview_id, baseFacts({ instance_revision: 3 })));
  await throwsCode('I9 窗口或会话不符被拒（另一窗口不能拿这张预览）',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l2.consume(i2.preview_id, baseFacts({ window_id: WIN_B })));
  await throwsCode('I10 实际送达集合变化被拒',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l2.consume(i2.preview_id, baseFacts({ selected_ids: [KU_A] })));
  await throwsCode('I11 请求能力变化被拒',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l2.consume(i2.preview_id, baseFacts({ capability_ids: [] })));
  ok('I12 不符的误试没有烧掉有效预览（原依据仍可正常消费）',
    l2.consume(i2.preview_id, baseFacts()).preview_id === i2.preview_id);

  const l3 = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  const i3 = l3.issue(baseFacts());
  l3.discard(i3.preview_id);
  await throwsCode('I13 已作废的依据不能授权启动',
    'ERR_SCENE_PREVIEW_DISCARDED', async () => l3.consume(i3.preview_id, baseFacts()));

  const l4 = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  const i4a = l4.issue(baseFacts());
  const i4b = l4.issue(baseFacts());
  ok('I14 同窗口同实例重新预览会作废上一张（签发新 id）',
    i4a.preview_id !== i4b.preview_id);
  await throwsCode('I15 被替换的旧依据不能授权启动',
    'ERR_SCENE_PREVIEW_DISCARDED', async () => l4.consume(i4a.preview_id, baseFacts()));

  let clock = new Date(NOW).getTime();
  const l5 = PL.createScenePreviewLedger({ ttlMs: 1000, now: () => new Date(clock) });
  const i5 = l5.issue(baseFacts());
  clock += 2000;
  await throwsCode('I16 过期依据不能授权启动（短期依据，过期即失效）',
    'ERR_SCENE_PREVIEW_REQUIRED', async () => l5.consume(i5.preview_id, baseFacts()));

  ok('I17 main.cjs 预览端签发依据（scene_preview 随预览返回，绑定实例修订与窗口会话）',
    /scene_preview:\s*previewSceneInstanceId/.test(mainSrc)
    && /scenePreviewLedger\.issue\(/.test(mainSrc)
    && /instance_revision:\s*previewInstance\.revision/.test(mainSrc)
    && /session_id:\s*previewSessionId/.test(mainSrc));
  ok('I18 main.cjs 启动端在 broker.startRun 之前核验依据（缺依据直接拒）',
    /ERR_SCENE_PREVIEW_REQUIRED/.test(mainSrc)
    && /scenePreviewLedger\.consume\(/.test(mainSrc)
    && mainSrc.indexOf('scenePreviewLedger.consume(') < mainSrc.indexOf('broker.startRun('));
  ok('I19 预览端与启动端的会话取值都在函数体内 require（模块作用域没有该绑定）',
    /const \{ getTrustedSessionId \} = require\('\.\/lib\/agent\/agent-run-runtime\.cjs'\);[\s\S]{0,200}?previewSessionId = getTrustedSessionId\(previewWindowId\)/.test(mainSrc));
  ok('I20 场景页把依据 id 随确认启动下发，且预览函数自身不启动运行',
    /scene_preview_id:\s*fresh\.previewId/.test(page)
    && /previewId:\s*scenePreview\.preview_id/.test(page));
  ok('I21 命令层类型暴露 scene_preview（页面读得到 preview_id/expires_at）',
    dataCommandSrc.includes('ScenePreviewReceiptView')
    && dataCommandSrc.includes('scene_preview?: ScenePreviewReceiptView | null')
    && dataCommandSrc.includes('scene_preview_id?: string | null'));
  ok('I22 依据事实覆盖实例/修订/窗口/会话/范围/能力/承诺/代次（缺一不可）',
    ['instance_id', 'instance_revision', 'window_id', 'session_id', 'selected_ids',
      'capability_ids', 'selection_commitment', 'projection_commitment', 'generation', 'delivered_ids']
      .every((k) => previewSrc.includes(k + ':')));

  /* ── J 段：五次收口（退出预览即作废依据，归属由主进程核验）── */
  const l6 = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  const i6 = l6.issue(baseFacts());
  const discarded6 = l6.discardOwned(i6.preview_id, { windowId: WIN_A, sessionId: SESS_A });
  ok('J1 退出预览由主进程按窗口 + 会话核验归属后作废该依据',
    discarded6.preview_id === i6.preview_id && discarded6.discarded === true
    && discarded6.facts.instance_id === IID_A);
  await throwsCode('J2 退出之后再提交原依据不能启动（退出即作废，不靠后续签发间接失效）',
    'ERR_SCENE_PREVIEW_DISCARDED', async () => l6.consume(i6.preview_id, baseFacts()));
  ok('J3 作废是显式标记：台账里这条仍是作废态（不是删除后按「不存在」放行）',
    l6.findEntry(i6.preview_id) !== null && l6.findEntry(i6.preview_id).discarded === true);

  const l7 = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  const i7 = l7.issue(baseFacts());
  await throwsCode('J4 另一个窗口不能作废别人的预览（归属不符即拒）',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l7.discardOwned(i7.preview_id, { windowId: WIN_B, sessionId: SESS_A }));
  await throwsCode('J5 同窗口但会话不符也不能作废',
    'ERR_SCENE_PREVIEW_MISMATCH', async () => l7.discardOwned(i7.preview_id, { windowId: WIN_A, sessionId: 'sess-b' }));
  ok('J6 被拒的作废没有动过有效依据（本窗口仍可正常消费它）',
    l7.consume(i7.preview_id, baseFacts()).preview_id === i7.preview_id);

  const l8 = PL.createScenePreviewLedger({ now: () => new Date(NOW) });
  await throwsCode('J7 作废不存在的依据被拒（不静默成功）',
    'ERR_SCENE_PREVIEW_REQUIRED', async () => l8.discardOwned('scp-does-not-exist', { windowId: WIN_A, sessionId: SESS_A }));

  ok('J8 main.cjs 有 ScenePreviewDiscard 命令并在函数体内 require 会话取值',
    mainSrc.includes("cmd.command === 'ScenePreviewDiscard'")
    && /const \{ getTrustedSessionId: getSessionForPreview \} = require\('\.\/lib\/agent\/agent-run-runtime\.cjs'\);/.test(mainSrc)
    && /scenePreviewLedger\.discardOwned\(previewId/.test(mainSrc));
  ok('J9 ScenePreviewDiscard 已在领域命令白名单内（渲染端可下发）',
    domainCommandsSrc.includes("'ScenePreviewDiscard'"));
  ok('J10 场景页「退出（不启动）」走主进程作废，而不是只关面板',
    /void handleDiscardPreview\(\)/.test(page)
    && /discardScenePreview\(snapshot\.previewId\)/.test(page));
  ok('J11 前端命令包装把 preview_id 下发（页面不自己拼命令体）',
    sceneInstancesSrc.includes('export async function discardScenePreview')
    && /sceneInstanceCommand\('ScenePreviewDiscard', \{ preview_id: previewId \}\)/.test(sceneInstancesSrc));


  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('\nVERIFY_P22_SCENE_INSTANCES_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_P22_SCENE_INSTANCES_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
