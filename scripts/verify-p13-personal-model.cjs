// P13：个人记忆与画像 —— 定向契约专项（纯函数零 IO + 静态门）。
// 与真机脚本 verify-p13-personal-model-electron.cjs 互补：这里锁定契约语义
// （版本链 / 适用范围 / 6 个稳定码 / 旧档兼容），真机脚本锁定用户可见结果
// （确认与历史 / 场景带回 / 撤销与擦除 / 冷重启仍拦）。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`[PASS] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
  else { fail += 1; console.log(`[FAIL] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }
function throwsCode(fn, code) {
  try { fn(); } catch (e) { return e && e.code === code; }
  return false;
}

const MODEL_A = '11111111-1111-4111-8111-111111111111';
const MODEL_A2 = '22222222-2222-4222-8222-222222222222';
const MODEL_B = '33333333-3333-4333-8333-333333333333';
const EV_1 = '44444444-4444-4444-8444-444444444444';
const EV_2 = '55555555-5555-4555-8555-555555555555';
const AT = '2026-12-01T00:00:00.000Z';

function modelObject(over) {
  return {
    id: MODEL_A,
    type: 'model',
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: '2026-11-20T00:00:00.000Z',
    source: 'model',
    status: 'active',
    confidence: null,
    tags: [],
    dimension: '学习风格',
    content: '我在有明确交付物时更容易进入深度工作，纯阅读式学习容易分心。',
    version: 1,
    previous_version_id: null,
    model_status: 'accepted',
    scope: null,
    supporting_evidence_ids: [EV_1],
    counter_evidence_ids: [],
    ...over,
  };
}

// ── A 段：版本链与历史（成长页视图的唯一口径） ──
const v1 = modelObject({ id: MODEL_A, version: 1, model_status: 'superseded', previous_version_id: null });
const v2 = modelObject({ id: MODEL_A2, version: 2, model_status: 'accepted', previous_version_id: MODEL_A });
const otherDim = modelObject({ id: MODEL_B, dimension: '压力应对', version: 1, model_status: 'hypothesis', scope: '学业场景下' });

const chains = B.buildPersonalModelChains([v1, v2, otherDim]);
const chain = chains.find((c) => c.dimension === '学习风格');
ok('A1 同一 dimension 的多个版本被整理成一条链，current 指向未被取代的最新版',
  chains.length === 2 && chain && chain.current && chain.current.id === MODEL_A2 && chain.current.version === 2,
  JSON.stringify(chains.map((c) => ({ d: c.dimension, cur: c.current && c.current.version, n: c.versions.length }))));
ok('A2 版本按 version 降序（最新在前），旧版仍在链里可见',
  chain && chain.versions.length === 2 && chain.versions[0].version === 2 && chain.versions[1].version === 1
  && chain.versions[1].model_status === 'superseded');
const history = B.traceModelHistory(chain.current, chain.versions);
ok('A3 沿 previous_version_id 回溯出完整历史（新→旧），不跳过旧版',
  history.length === 2 && history[0].id === MODEL_A2 && history[1].id === MODEL_A);
const broken = B.traceModelHistory(
  { ...chain.current, previous_version_id: '99999999-9999-4999-8999-999999999999' },
  chain.versions,
);
ok('A4 断链时停在断点、不猜测补全（引用的旧版不在视图里就到此为止）',
  broken.length === 1 && broken[0].id === MODEL_A2);
ok('A5 旧档缺 scope 时如实返回 null（不推测填充）',
  B.personalModelEntryOf(modelObject({ scope: undefined })).scope === null);
ok('A6 非 model 对象不进入版本链视图',
  B.personalModelEntryOf({ id: EV_1, type: 'reflection' }) === null);

// ── B 段：场景 model 授权门禁（5 个硬拒码 + scope 跳过） ──
const binding = { model_id: MODEL_A2, version: 2, authorized_at: AT };
const authority = (over) => ({
  model_id: MODEL_A2,
  version: 2,
  dimension: '学习风格',
  scope: null,
  model_status: 'accepted',
  supporting_evidence_ids: [EV_1],
  counter_evidence_count: 0,
  content_digest: 'md-0123456789abcdef01234567',
  ...over,
});
const lookupOk = {
  getModel: (id) => (id === MODEL_A2 ? authority({}) : null),
  isEvidenceLive: () => true,
};
const ctx = B.buildSceneModelContext([binding], lookupOk, ['准备数学建模比赛']);
ok('B1 通过核验后产出可核对摘要（版本/范围/证据/摘要，不含正文）',
  Array.isArray(ctx) && ctx.length === 1
  && ctx[0].model_id === MODEL_A2 && ctx[0].version === 2
  && ctx[0].dimension === '学习风格' && ctx[0].content_digest === 'md-0123456789abcdef01234567'
  && Array.isArray(ctx[0].supporting_evidence_ids) && ctx[0].supporting_evidence_ids.length === 1,
  JSON.stringify(ctx));
ok('B2 摘要不含认识正文（正文绝不出现在场景上下文里）',
  !/深度工作|纯阅读式学习/.test(JSON.stringify(ctx)));
ok('B3 同一输入可重现（预览与回执能逐字比对）',
  JSON.stringify(B.buildSceneModelContext([binding], lookupOk, ['准备数学建模比赛'])) === JSON.stringify(ctx));
ok('B4 认识不存在 → ERR_SCENE_MODEL_UNAVAILABLE',
  throwsCode(() => B.buildSceneModelContext([binding], { ...lookupOk, getModel: () => null }), 'ERR_SCENE_MODEL_UNAVAILABLE'));
ok('B5 旧版已被取代 → ERR_SCENE_MODEL_SUPERSEDED',
  throwsCode(() => B.buildSceneModelContext([binding], { ...lookupOk, getModel: () => authority({ model_status: 'superseded' }) }), 'ERR_SCENE_MODEL_SUPERSEDED'));
ok('B6 当前版本与授权版本不一致 → ERR_SCENE_MODEL_VERSION_DRIFT',
  throwsCode(() => B.buildSceneModelContext([binding], { ...lookupOk, getModel: () => authority({ version: 3 }) }), 'ERR_SCENE_MODEL_VERSION_DRIFT'));
ok('B7 支持证据失效（擦除/撤销）→ ERR_SCENE_MODEL_EVIDENCE_INVALID',
  throwsCode(() => B.buildSceneModelContext([binding], { ...lookupOk, isEvidenceLive: () => false }), 'ERR_SCENE_MODEL_EVIDENCE_INVALID'));
ok('B8 请求了实例未授权的认识 → ERR_SCENE_MODEL_NOT_AUTHORIZED（跨场景不继承）',
  throwsCode(() => B.buildSceneModelContext([binding], lookupOk, [], [MODEL_B]), 'ERR_SCENE_MODEL_NOT_AUTHORIZED'));
ok('B9 适用范围与本次条件不匹配 → 跳过该条（不拒绝运行，也不进上下文）',
  B.buildSceneModelContext([binding], { ...lookupOk, getModel: () => authority({ scope: '健身训练计划' }) }, ['准备数学建模比赛']).length === 0);
ok('B10 适用范围匹配 → 该条进入上下文（词面有交集即适用）',
  B.buildSceneModelContext([binding], { ...lookupOk, getModel: () => authority({ scope: '数学建模比赛' }) }, ['准备数学建模比赛']).length === 1);
ok('B11 scope 为空视为通用，任何条件都适用',
  B.buildSceneModelContext([binding], { ...lookupOk, getModel: () => authority({ scope: null }) }, ['随便什么条件']).length === 1);
ok('B12 上下文按 model_id 排序（多条授权的稳定口径）',
  (() => {
    const b2 = { model_id: MODEL_A, version: 1, authorized_at: AT };
    const look = {
      getModel: (id) => (id === MODEL_A2 ? authority({}) : (id === MODEL_A ? authority({ model_id: MODEL_A, version: 1 }) : null)),
      isEvidenceLive: () => true,
    };
    const out = B.buildSceneModelContext([binding, b2], look, []);
    return out.length === 2 && out[0].model_id < out[1].model_id;
  })());
ok('B13 未传 requestModelIds 时不做「未授权」判定（正常启动路径不被误拒）',
  B.buildSceneModelContext([binding], lookupOk, []).length === 1);

// B14/B15：擦除闭包按成员移除会让「证据被擦掉」在 model 对象上不留痕，
// 只有与授权时冻结的证据集合比对才能发现——否则一条失去依据的认识会继续影响建议。
const boundWithEvidence = { model_id: MODEL_A2, version: 2, authorized_at: AT, evidence_ids: [EV_1, EV_2] };
const lookupShrunk = {
  getModel: () => authority({ supporting_evidence_ids: [EV_1] }), // EV_2 已被擦除闭包按成员移除
  isEvidenceLive: () => true, // 剩下的 EV_1 仍活体——逐条活体校验看不出问题
};
ok('B14 授权时依赖的一条证据已从认识里消失（擦除按成员移除）→ ERR_SCENE_MODEL_EVIDENCE_INVALID',
  throwsCode(() => B.buildSceneModelContext([boundWithEvidence], lookupShrunk, []), 'ERR_SCENE_MODEL_EVIDENCE_INVALID'));
ok('B15 授权时冻结的证据集合仍完整在场 → 正常进入上下文（不误伤）',
  (() => {
    const intact = {
      getModel: () => authority({ supporting_evidence_ids: [EV_1, EV_2] }),
      isEvidenceLive: () => true,
    };
    return B.buildSceneModelContext([boundWithEvidence], intact, []).length === 1;
  })());

// ── C 段：稳定码与旧档兼容 ──
ok('C1 稳定码集合覆盖契约 §6 六项',
  ['ERR_SCENE_MODEL_UNAVAILABLE', 'ERR_SCENE_MODEL_SUPERSEDED', 'ERR_SCENE_MODEL_VERSION_DRIFT',
    'ERR_SCENE_MODEL_EVIDENCE_INVALID', 'ERR_SCENE_MODEL_NOT_AUTHORIZED', 'ERR_SCENE_MODEL_SCOPE_MISMATCH']
    .every((c) => B.SCENE_MODEL_ERROR_CODES.includes(c)),
  JSON.stringify(B.SCENE_MODEL_ERROR_CODES));
ok('C2 SceneModelAuthorizationSchema 拒绝多余字段（strict，防夹带正文）',
  (() => {
    try { B.SceneModelAuthorizationSchema.parse({ ...binding, content: '正文' }); return false; } catch { return true; }
  })());
ok('C3 场景实例旧档缺 model_authorizations 时按空数组补齐',
  (() => {
    const parsed = B.SceneInstanceSchema.parse({
      instance_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      title: '旧档场景',
      purpose: 'knowledge_review',
      phase: 'draft',
      goal_text: '',
      material_authorizations: [],
      capability_bindings: [],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
      outcome_refs: { action_ids: [], reflection_ids: [], knowledge_ids: [] },
      last_entered_at: null,
      entry_count: 0,
      created_at: AT,
      updated_at: AT,
      revision: 1,
      change_log: [],
      closed_at: null,
      close_reason: '',
      failure_note: '',
    });
    return Array.isArray(parsed.model_authorizations) && parsed.model_authorizations.length === 0;
  })());
ok('C4 运行摘要旧档缺 model_context 时按空数组补齐',
  B.SceneRunScopeSummarySchema.parse({
    request_digest: 'd'.repeat(64),
    material_count: 0,
    selection_commitment: 's'.repeat(64),
    projection_commitment: 'p'.repeat(64),
    configured_material_count: 0,
    delivered_knowledge_count: 0,
    invoked_capability_ids: [],
    capability_ids: [],
    external_capability_evidence: [],
    source_context: [],
  }).model_context.length === 0);
ok('C5 认识授权旧档缺 evidence_ids 时按空数组补齐（升级不因缺字段全面停用）',
  B.SceneModelAuthorizationSchema.parse({ model_id: MODEL_A2, version: 2, authorized_at: AT }).evidence_ids.length === 0);

// ── E 段（v1.2）：写入口核定 + 场景本地建议 ──
// 卡 1：客户端提交的 version/evidence_ids 不作写入值，一律从权威重算。
const authorityFull = (over) => authority({
  ever_supporting_evidence_ids: [EV_1, EV_2],
  content_excerpt: '我在有明确交付物时更容易进入深度工作。',
  ...over,
});
const lookupFull = {
  getModel: (id) => (id === MODEL_A2 ? authorityFull({}) : null),
  isEvidenceLive: () => true,
};
const derived = B.deriveSceneModelAuthorization({ model_id: MODEL_A2, version: null }, lookupFull);
ok('E1 写入口核定：提交空版本/空快照时，写入值仍是权威版本与完整活体快照',
  derived.version === 2
  && JSON.stringify(derived.evidence_ids) === JSON.stringify([EV_1])
  && derived.model_id === MODEL_A2,
  JSON.stringify(derived));
ok('E2 写入口核定：调用方提交的证据 ID 一个都不保留（快照只能来自权威）',
  (() => {
    const forged = B.deriveSceneModelAuthorization(
      { model_id: MODEL_A2, version: null },
      { getModel: () => authorityFull({ supporting_evidence_ids: [EV_1] }), isEvidenceLive: () => true },
    );
    return forged.evidence_ids.length === 1 && forged.evidence_ids[0] === EV_1;
  })());
ok('E3 写入口核定：声称版本与权威不一致 → ERR_SCENE_MODEL_VERSION_DRIFT（不静默改写）',
  throwsCode(() => B.deriveSceneModelAuthorization({ model_id: MODEL_A2, version: 1 }, lookupFull), 'ERR_SCENE_MODEL_VERSION_DRIFT'));
ok('E4 写入口核定：已被取代的旧版不能授权 → ERR_SCENE_MODEL_SUPERSEDED',
  throwsCode(
    () => B.deriveSceneModelAuthorization({ model_id: MODEL_A2, version: null }, {
      getModel: () => authorityFull({ model_status: 'superseded' }), isEvidenceLive: () => true,
    }),
    'ERR_SCENE_MODEL_SUPERSEDED',
  ));
ok('E5 写入口核定：曾经声明过的证据有一条失效 → ERR_SCENE_MODEL_EVIDENCE_INVALID（擦除后重新授权洗不回资格）',
  throwsCode(
    () => B.deriveSceneModelAuthorization({ model_id: MODEL_A2, version: null }, {
      // 当前集合已被擦除闭包摘成 [EV_1]，逐条活体校验看不出问题；只有 ever 并集记得 EV_2。
      getModel: () => authorityFull({ supporting_evidence_ids: [EV_1], ever_supporting_evidence_ids: [EV_1, EV_2] }),
      isEvidenceLive: (id) => id !== EV_2,
    }),
    'ERR_SCENE_MODEL_EVIDENCE_INVALID',
  ));
ok('E6 写入口核定：ever 并集全部活体时正常返回（不误伤）',
  B.deriveSceneModelAuthorization({ model_id: MODEL_A2, version: null }, {
    getModel: () => authorityFull({ supporting_evidence_ids: [EV_1], ever_supporting_evidence_ids: [EV_1, EV_2] }),
    isEvidenceLive: () => true,
  }).evidence_ids.length === 1);
ok('E7 绑定门禁同样按 ever 并集判活体（plan 阶段与写入口同一口径）',
  throwsCode(
    () => B.buildSceneModelContext([boundWithEvidence], {
      getModel: () => authorityFull({ supporting_evidence_ids: [EV_1], ever_supporting_evidence_ids: [EV_1, EV_2] }),
      isEvidenceLive: (id) => id !== EV_2,
    }, []),
    'ERR_SCENE_MODEL_EVIDENCE_INVALID',
  ));

// 卡 2：场景本地建议。
const sugCtx = B.buildSceneModelContext([binding], lookupFull, []);
const sug = B.buildSceneModelSuggestion(sugCtx, lookupFull);
ok('E8 建议正文来自这条认识本身（不是元数据模板，也不是模型生成）',
  sug && sug.suggestion === '我在有明确交付物时更容易进入深度工作。' && sug.model_id === MODEL_A2,
  JSON.stringify(sug));
ok('E9 建议附适用理由：写明范围、为何相符、几条有效证据',
  sug && /范围是/.test(sug.applicability_reason) && /相符/.test(sug.applicability_reason)
  && /1 条有效证据/.test(sug.applicability_reason) && /v2/.test(sug.applicability_reason),
  sug && sug.applicability_reason);
ok('E10 建议带可核对的摘要与证据 ID（能对回成长页那条认识）',
  sug && sug.content_digest === 'md-0123456789abcdef01234567'
  && JSON.stringify(sug.supporting_evidence_ids) === JSON.stringify([EV_1]));
ok('E11 建议 Schema 拒绝多余字段（strict，正文不能夹带额外内容）',
  (() => {
    try { B.SceneModelSuggestionSchema.parse({ ...sug, full_content: '完整正文' }); return false; } catch { return true; }
  })());
ok('E12 没有通过核验的上下文就没有建议（未授权/不适用不会出现空壳占位）',
  B.buildSceneModelSuggestion([], lookupFull) === null);
ok('E13 认识没有正文摘录时不给建议（不拿元数据冒充建议）',
  B.buildSceneModelSuggestion(sugCtx, {
    getModel: () => authorityFull({ content_excerpt: '' }), isEvidenceLive: () => true,
  }) === null);
ok('E14 多条认识时按证据数→版本排序取一条（不是随便取）',
  (() => {
    const two = [
      { ...sugCtx[0], model_id: MODEL_A, version: 1, supporting_evidence_ids: [EV_1] },
      { ...sugCtx[0], model_id: MODEL_B, version: 3, supporting_evidence_ids: [EV_1, EV_2] },
    ];
    const picked = B.buildSceneModelSuggestion(two, {
      getModel: (id) => authorityFull({ model_id: id, content_excerpt: `正文-${id}` }),
      isEvidenceLive: () => true,
    });
    return picked && picked.model_id === MODEL_B;
  })());

// ── D 段：静态门（落点、擦除键表、页面测试点、契约文档） ──
const MAIN = read('electron/main.cjs');
const SCOPE = read('electron/lib/scene/scene-run-scope.cjs');
const ERASURE = read('electron/lib/erasure/erasure-scene-instances.cjs');
const SCENE_PAGE = read('apps/web/src/pages/SceneInstancesPage.tsx');
const GROWTH_PAGE = read('apps/web/src/pages/GrowthPage.tsx');
const PANEL = read('apps/web/src/components/PersonalModelPanel.tsx');
const CONTRACT = read('docs/PERSONAL-MODEL-CONTRACT.md');
const WEEKLY = read('packages/kernel/src/schema/domain-weekly.ts');

ok('D1 plan 阶段产出认识上下文（planRunScope 内接入，不新开旁路）',
  SCOPE.includes('buildSceneModelContext') && SCOPE.includes('sceneModelContext')
  && SCOPE.includes('buildSceneModelLookup'));
ok('D2 预览与启动两条路径都带 model_context（预览 scene_scope / 启动 scopeSummary）',
  (MAIN.match(/model_context:/g) || []).length >= 2);
ok('D3 场景创建/更新透传认识授权字段（模型授权只能经实例登记）',
  MAIN.includes('model_authorizations') && MAIN.includes('append_model_authorizations')
  && MAIN.includes('remove_model_ids'));
ok('D4 擦除冻结键表同步 model_authorizations 与 model_context',
  ERASURE.includes("'model_authorizations'") && ERASURE.includes("'model_context'"));
ok('D5 成长页挂载个人认识面板并展示版本链',
  GROWTH_PAGE.includes('PersonalModelPanel') && PANEL.includes('gp-personal-models')
  && PANEL.includes('gp-model-chain') && PANEL.includes('gp-model-history'));
ok('D6 成长页证据逐条标注活体状态（失效来源标 stale，不静默隐藏）',
  PANEL.includes('data-evidence-state') && PANEL.includes('stale'));
ok('D7 场景页提供认识授权勾选/详情/移除/预览上下文四处测试点',
  ['gp-scene-instance-models', 'gp-scene-instance-model', 'gp-scene-instance-model-bindings',
    'gp-scene-instance-edit-model', 'gp-scene-instance-model-context']
    .every((id) => SCENE_PAGE.includes(id)));
ok('D8 认识授权默认全不选（确认认识 ≠ 允许场景使用）',
  /默认全不选/.test(SCENE_PAGE) || /默认全不选/.test(CONTRACT));
ok('D9 周复盘候选支持适用范围（scope），确认后写进 model 对象',
  WEEKLY.includes('scope: z.string().trim().max(200).nullable().optional()')
  && WEEKLY.includes('scope: input.scope ?? null'));
ok('D10 契约文档覆盖三态正交 / 版本链 / 核验 / 稳定码 / 反例五节',
  CONTRACT.includes('三态正交') && CONTRACT.includes('版本链') && CONTRACT.includes('核验')
  && CONTRACT.includes('稳定码') && CONTRACT.includes('反例'));
ok('D11 写入口核定接在创建与更新两条命令上（不是只在 plan 拦）',
  MAIN.includes('deriveSceneModelAuthorizations')
  && (MAIN.match(/deriveSceneModelAuthorizations\(/g) || []).length >= 3);
ok('D12 ever 并集同时读内联事件与三层关联体（D3a 后内联为空，只读内联等于没有历史）',
  SCOPE.includes('getEventTriplesByObject') && SCOPE.includes('ever_supporting_evidence_ids'));
ok('D13 兼容封装回传建议（否则预览分支静默丢字段、界面永远拿不到）',
  /function enforceRunScope[\s\S]{0,1600}sceneModelSuggestion/.test(SCOPE));
ok('D14 场景页渲染建议块并带正文/理由/出处三处测试点',
  ['gp-scene-instance-model-suggestion', 'gp-scene-instance-model-suggestion-text',
    'gp-scene-instance-model-suggestion-why', 'gp-scene-instance-model-suggestion-source']
    .every((id) => SCENE_PAGE.includes(id)));
ok('D15 建议不进外发投影（knowledge-projection 不引用 model 正文/建议）',
  !read('electron/lib/agent/knowledge-projection.cjs').includes('model_suggestion')
  && !read('electron/lib/agent/knowledge-projection.cjs').includes('content_excerpt'));

console.log(`\n# RESULT: ${fail === 0 ? 'PASS' : 'FAIL'} passed=${pass} failed=${fail}`);
process.exitCode = fail === 0 ? 0 : 1;
