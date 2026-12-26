'use strict';

/**
 * P2-2 定向收口（第 1 项）：实例授权对「实际外发」的约束——纯读，零写入。
 *
 * 背景（真机反例）：B 实例资料与能力绑定都为空，定向运行仍送达 3 项来自 A 授权文档
 * 的知识、并接受 B 没绑定的能力 ID，终态 completed，B 的摘要仍显示资料 0 份。
 * 根因是启动只复核「实例登记的资料/能力此刻是否可用」，却从不校验
 * 「本次请求实际要送达的知识、锚点与能力是否落在这个实例的授权范围内」。
 *
 * 本模块把三件事做成可核验的判据：
 * 1. 锚点与所选对象（含**派生知识的文档出处**）必须落在实例已授权资料集合内；
 * 2. 请求的能力必须是实例已绑定能力（版本仍成立，由 precheck 负责版本判定）；
 * 3. 绑定且请求的能力若是有确定性实现的内置能力，就在这里**实际执行**并收缩外发集，
 *    产出可观察的执行证据（invoked_capability_ids）——而不是只把 ID 记进摘要。
 */

const FILTER_CAPABILITY_ID = 'builtin.deterministic-filter';

/** 实例已授权的资料来源文档 ID 集合（小写）。 */
function authorizedDocumentIds(instance) {
  const set = new Set();
  for (const auth of (instance && instance.material_authorizations) || []) {
    const id = auth && auth.document_id ? String(auth.document_id).toLowerCase() : '';
    if (id) set.add(id);
  }
  return set;
}

/** 实例已绑定的能力 ID 集合。 */
function boundCapabilityIds(instance) {
  const set = new Set();
  for (const binding of (instance && instance.capability_bindings) || []) {
    const id = binding && binding.capability_id ? String(binding.capability_id) : '';
    if (id) set.add(id);
  }
  return set;
}

/**
 * P12 / 2A：从权威存储现读来源授权视图，构造 buildSceneSourceContext 需要的 lookup。
 * - source_id 是不透明的 `ics:<16hex>`，不是 UUID 引用字段；
 * - 只从当前授权/证据对象读取，不信任实例里存的版本/范围快照；
 * - constraint_count 取 evidence.entries 里 counted 的条目数，供摘要核对。
 */
function buildSceneSourceLookup(store) {
  const all = (store && typeof store.getAllObjects === 'function') ? store.getAllObjects() : [];
  const authBySource = new Map();
  const evidenceBySource = new Map();
  for (const obj of all) {
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'source_authorization' && obj.source_id) {
      authBySource.set(String(obj.source_id), obj);
    } else if (obj.type === 'source_evidence' && obj.source_id) {
      evidenceBySource.set(String(obj.source_id), obj);
    }
  }
  return {
    getSourceAuthority(sourceId) {
      const auth = authBySource.get(String(sourceId));
      if (!auth) return null;
      const ev = evidenceBySource.get(String(sourceId)) || null;
      const entries = (ev && Array.isArray(ev.entries)) ? ev.entries : [];
      return {
        source_id: String(auth.source_id),
        content_version: String(auth.content_version ?? ''),
        scopes: Array.isArray(auth.scopes) ? auth.scopes.map(String) : [],
        consent_state: auth.consent_state === 'revoked' ? 'revoked' : 'granted',
        connection_state: auth.connection_state === 'disabled' ? 'disabled' : 'active',
        item_count: ev && typeof ev.event_count === 'number'
          ? ev.event_count
          : entries.length,
        constraint_count: entries.filter((en) => en && en.counted).length,
      };
    },
  };
}

/** 正文摘录上限：只够让用户看懂「这条认识说了什么」，不构成正文外发。 */
const MODEL_EXCERPT_LIMIT = 200;

/**
 * 从一条 model 自身的事件历史里取「曾经声明过的支持证据」并集。
 *
 * 为什么必须读事件而不是只读当前对象：擦除闭包用 `uuid-array` 语义把被擦对象从
 * `supporting_evidence_ids` 里按成员移除，**且不给幸存对象补写 updated 事件**
 * （`domain-erasure.ts` 第 ① 步直接改克隆对象，第 ⑤ 步只物化一条不带 ID 的审计事件）。
 * 于是证据被擦掉后，当前对象看起来完全干净——只剩它自己的 created/updated 快照还记得
 * 那条证据存在过。没有这个并集，「擦除后重新授权同一旧版本」就能把资格洗回来。
 *
 * created/proposed 事件 payload 是完整对象快照；updated 是 {before, after, changed_fields}。
 * 两种形状都取 supporting_evidence_ids。读不到事件账本时退化为当前集合（不假装有历史）。
 */
function collectEverSupportingEvidenceIds(store, modelId, currentSupport) {
  const seen = new Set(currentSupport.map(String));
  if (!store || typeof store !== 'object') return [...seen];
  // 三层权威档（D3a 之后）里内联事件账本为空：`getEventsByObject` 只筛 `this.events`，
  // 真正的快照在关联体（triple.body.payload）里。只读内联会让并集退化成当前集合，
  // 于是「擦除后重新授权同一旧版本」又能把资格洗回来——C7b 就是这么红的。
  const collectPayloads = () => {
    const payloads = [];
    if (typeof store.getEventsByObject === 'function') {
      let events = [];
      try {
        events = store.getEventsByObject(String(modelId)) || [];
      } catch {
        events = [];
      }
      for (const ev of events) {
        const payload = ev && typeof ev === 'object' ? ev.payload : null;
        if (payload && typeof payload === 'object') payloads.push(payload);
      }
    }
    if (typeof store.getEventTriplesByObject === 'function') {
      let triples = [];
      try {
        triples = store.getEventTriplesByObject(String(modelId)) || [];
      } catch {
        triples = [];
      }
      for (const triple of triples) {
        const payload = triple && triple.body ? triple.body.payload : null;
        if (payload && typeof payload === 'object') payloads.push(payload);
      }
    }
    return payloads;
  };
  // 事件账本里 model 的证据快照出现在三种位置，必须都取：
  //   1) created/confirmed：`{ object: model }` —— 快照嵌在 payload.object（周复盘晋升走这条）；
  //   2) updated：`{ before, after, changed_fields }` —— 取代旧版本时 before/after 都带证据集；
  //   3) 少数路径直接平铺 supporting_evidence_ids。
  // 只认第 3 种会让「曾经声明过的证据」退化成当前集合，擦除按成员摘除后重新授权就能把资格洗回来。
  const absorb = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const list = payload.supporting_evidence_ids;
    if (Array.isArray(list)) {
      for (const id of list) seen.add(String(id));
    }
    if (payload.object && typeof payload.object === 'object') absorb(payload.object);
    if (payload.before && typeof payload.before === 'object') absorb(payload.before);
    if (payload.after && typeof payload.after === 'object') absorb(payload.after);
  };
  for (const payload of collectPayloads()) {
    absorb(payload);
  }
  return [...seen];
}

/**
 * P13：从权威存储现读个人认识（model）视图，构造 bundle.buildSceneModelContext 需要的 lookup。
 * - 不信任实例里存的版本/范围快照，只看当前 model 对象；
 * - 被取代（superseded）的旧版本即使 id 仍存在也会被 assertSceneModelAuthorization 拒绝；
 * - content_digest 是正文的稳定摘要（sha256 前 24 位 hex），不含正文；
 * - ever_supporting_evidence_ids 见 collectEverSupportingEvidenceIds 的注释；
 * - content_excerpt 只给场景本地建议展示用，不进摘要、不落盘、不进投影；
 * - 证据活体：对象存在且未被擦除/撤销（status 非 erased/tombstone/deleted/archived）。
 */
function buildSceneModelLookup(store) {
  const crypto = require('node:crypto');
  const all = (store && typeof store.getAllObjects === 'function') ? store.getAllObjects() : [];
  const modelById = new Map();
  for (const obj of all) {
    if (obj && typeof obj === 'object' && obj.type === 'model' && obj.id) {
      modelById.set(String(obj.id), obj);
    }
  }
  const liveStatus = (obj) => !!obj
    && !['erased', 'tombstone', 'deleted', 'archived'].includes(String(obj.status || ''));
  return {
    getModel(modelId) {
      const obj = modelById.get(String(modelId)) || null;
      if (!obj) return null;
      const support = Array.isArray(obj.supporting_evidence_ids) ? obj.supporting_evidence_ids.map(String) : [];
      const counter = Array.isArray(obj.counter_evidence_ids) ? obj.counter_evidence_ids.length : 0;
      const content = String(obj.content ?? '');
      const digest = crypto.createHash('sha256').update(content).digest('hex').slice(0, 24);
      const excerpt = content.length > MODEL_EXCERPT_LIMIT
        ? content.slice(0, MODEL_EXCERPT_LIMIT) + '…'
        : content;
      return {
        model_id: String(obj.id),
        version: Number(obj.version || 1),
        dimension: String(obj.dimension || ''),
        scope: obj.scope === null || obj.scope === undefined ? null : String(obj.scope),
        model_status: ['hypothesis', 'accepted', 'challenged', 'superseded'].includes(obj.model_status)
          ? obj.model_status
          : 'hypothesis',
        supporting_evidence_ids: support,
        ever_supporting_evidence_ids: collectEverSupportingEvidenceIds(store, obj.id, support),
        counter_evidence_count: counter,
        content_digest: 'md-' + digest,
        content_excerpt: excerpt,
      };
    },
    isEvidenceLive(objectId) {
      const obj = (store && typeof store.getObject === 'function') ? (store.getObject(String(objectId)) ?? null) : null;
      return liveStatus(obj);
    },
  };
}

/**
 * 本次运行的适用条件文本：所选对象的标题与正文 + 锚点标题；供 model.scope 词面匹配。
 *
 * 为什么不能只读 title：知识单元的权威字段是 content（没有 title），
 * 只读 title 会让「数学建模类任务」这类 scope 在所有运行里都匹配不到，
 * 认识被静默跳过——用户会以为授权没生效，而界面又看不出原因。
 */
function collectModelApplicability(store, selectedIds, anchor) {
  const texts = [];
  const anchorTitle = anchor && typeof anchor.title === 'string' ? anchor.title : '';
  if (anchorTitle) texts.push(anchorTitle);
  for (const id of (Array.isArray(selectedIds) ? selectedIds : []).map(String)) {
    const obj = (store && typeof store.getObject === 'function') ? (store.getObject(id) ?? null) : null;
    if (!obj) continue;
    if (typeof obj.title === 'string' && obj.title) texts.push(obj.title);
    if (typeof obj.content === 'string' && obj.content) texts.push(obj.content);
    if (typeof obj.summary === 'string' && obj.summary) texts.push(obj.summary);
  }
  return texts;
}

/**
 * 取一个对象的文档出处集合（递归到资料层）。
 * - document：自身；
 * - knowledge_unit：source_document_ids（派生知识的出处——卡第 1 项明确要求纳入校验）；
 * - knowledge_collection：成员知识单元的出处并集；
 * - knowledge_practice：其知识单元的出处；
 * - 其余（note/action/...）：空集（无法证明出处 → 视为越权，由调用方拒绝）。
 * 返回 { docs:Set<string>, resolvable:boolean }。
 */
function collectObjectProvenance(store, objectId, seen) {
  const docs = new Set();
  const visited = seen || new Set();
  const id = String(objectId || '');
  if (!id || visited.has(id)) return { docs, resolvable: false };
  visited.add(id);
  const obj = store.getObject(id) ?? null;
  if (!obj || obj.status === 'archived' || obj.status === 'erased') {
    return { docs, resolvable: false };
  }
  if (obj.type === 'document') {
    docs.add(id.toLowerCase());
    return { docs, resolvable: true };
  }
  if (obj.type === 'knowledge_unit') {
    const sources = Array.isArray(obj.source_document_ids) ? obj.source_document_ids : [];
    for (const sourceId of sources) {
      const key = String(sourceId || '').toLowerCase();
      if (key) docs.add(key);
    }
    return { docs, resolvable: docs.size > 0 };
  }
  if (obj.type === 'knowledge_collection') {
    const members = Array.isArray(obj.member_unit_ids) ? obj.member_unit_ids : [];
    let resolvable = members.length > 0;
    for (const memberId of members) {
      const nested = collectObjectProvenance(store, memberId, visited);
      if (!nested.resolvable) resolvable = false;
      for (const docId of nested.docs) docs.add(docId);
    }
    return { docs, resolvable: resolvable && docs.size > 0 };
  }
  if (obj.type === 'knowledge_practice') {
    const unitId = obj.knowledge_unit_id ? String(obj.knowledge_unit_id) : '';
    if (!unitId) return { docs, resolvable: false };
    return collectObjectProvenance(store, unitId, visited);
  }
  return { docs, resolvable: false };
}

/**
 * 执行确定性过滤（与工作台 ScenarioConfirmRun 同一实现、同一口径）。
 * 返回 { capability_id, kept_ids, filtered_out }。
 */
function applyBoundFilter(bundle, store, knowledgeIds) {
  const { applyDeterministicFilter } = require('../scenario/scenario-recommender.cjs');
  const entries = knowledgeIds.map((id) => {
    const obj = store.getObject(id) ?? null;
    return {
      object_id: String(id),
      title: obj && typeof obj.title === 'string' ? obj.title : '',
      content: obj && typeof obj.content === 'string' ? obj.content : '',
    };
  });
  void bundle;
  return applyDeterministicFilter({ knowledgeEntries: entries });
}

/**
 * P11：外部 Skill 能力的**真执行**分支。
 *
 * 与内置 `deterministic-filter` 的差别必须说清楚，否则会误读成「外部能力也收缩外发集」：
 * - 内置过滤器是**选择型**能力（决定哪些对象进入本次运行），所以它能收缩 selectedIds；
 * - 外部停用词表能力是**变换型**能力（transform），它不改变「发给模型哪些对象」，
 *   只对已授权内容做一次确定性切分，产出可核验的候选结果。
 * 因此这里**不收缩** selectedIds，而是产出 `invoked` 证据：能力 ID、版本、
 * 制品摘要、实际剔除的令牌与保留文本的摘要。摘要而不是原文——回执与摘要文件
 * 不该因为一次运行就把知识正文复制到别处。
 *
 * 失败语义：
 * - 记录说 installed 但字节读不出来 → `ERR_SCENE_CAPABILITY_UNAVAILABLE`（不是静默跳过，
 *   静默跳过会让「能力在场」变成一句无法证伪的话）；
 * - 绑定版本与记录版本不一致 → `ERR_SCENE_CAPABILITY_VERSION_DRIFT`（与 precheck 同码，
 *   双保险：precheck 在启动前判，这里在执行时再判一次）。
 *
 * @returns {{ok:true, invoked:Array<object>} | {ok:false, code:string, message:string}}
 */
function applyExternalCapabilities({ growthDataDir, store, instance, capabilityIds, selectedIds }) {
  const requested = (Array.isArray(capabilityIds) ? capabilityIds : []).map(String).filter((id) => id.startsWith('external.'));
  if (requested.length === 0) return { ok: true, invoked: [] };
  if (!growthDataDir) {
    return {
      ok: false,
      code: 'ERR_SCENE_CAPABILITY_UNAVAILABLE',
      message: '外部能力需要场景存储目录，本次运行没有提供，拒绝启动',
    };
  }
  const runner = require('../external-skill/external-skill-runner.cjs');
  const bindings = new Map();
  for (const binding of (instance && instance.capability_bindings) || []) {
    if (binding && binding.capability_id) bindings.set(String(binding.capability_id), String(binding.capability_version ?? ''));
  }
  const invoked = [];
  for (const capabilityId of requested) {
    // 只对**已经通过授权与出处校验**的对象做变换：先过 3 项判据，再动内容。
    const texts = [];
    for (const objectId of (Array.isArray(selectedIds) ? selectedIds : []).map(String)) {
      const obj = store.getObject(objectId) ?? null;
      if (!obj) continue;
      if (typeof obj.content === 'string' && obj.content) texts.push(obj.content);
      if (typeof obj.title === 'string' && obj.title) texts.push(obj.title);
    }
    // 执行走共享 runner（与 W4 确认分支同一份实现）——版本核验与证据结构只写一次。
    const result = runner.runExternalCapability({
      growthDataDir,
      capabilityId,
      texts,
      boundVersion: bindings.get(capabilityId) ?? '',
    });
    if (!result.ok) {
      // 场景侧把「制品不可用」与「版本漂移」映射回场景稳定码，语义与 precheck 一致。
      const code =
        result.code === 'ERR_EXTERNAL_SKILL_VERSION_DRIFT'
          ? 'ERR_SCENE_CAPABILITY_VERSION_DRIFT'
          : 'ERR_SCENE_CAPABILITY_UNAVAILABLE';
      return {
        ok: false,
        code,
        message: result.message + (code === 'ERR_SCENE_CAPABILITY_UNAVAILABLE' ? '，拒绝启动' : '，拒绝启动（请重新绑定或回滚）'),
      };
    }
    invoked.push(result.evidence);
  }
  return { ok: true, invoked };
}

/**
 * 运行前授权约束（卡第 1 项核心判据）——**纯判定，不执行外部能力**。
 *
 * 第四轮收口：此前 plan 与外部能力执行合一，启动分支在核验预览依据之前就
 * 调用了 runner。真机反例：退出预览后提交原依据，主进程正确返回
 * ERR_SCENE_PREVIEW_DISCARDED、运行数未增，但 runner 已被多调用一次。
 * 现在 planRunScope 只产出 externalPlan（要执行什么），真执行必须由调用方
 * 在所有门禁（含预览依据 consume）通过之后显式调用 executeRunScopePlan。
 *
 * @returns {{ok:true, effectiveSelectedIds:string[], invokedCapabilityIds:string[], filter:object|null, externalPlan:object}
 *          | {ok:false, code:string, message:string}}
 */
function planRunScope({ bundle, store, instance, anchor, selectedIds, capabilityIds, growthDataDir }) {
  const authorizedDocs = authorizedDocumentIds(instance);
  const boundCaps = boundCapabilityIds(instance);
  const requestedCaps = Array.isArray(capabilityIds) ? capabilityIds.map(String) : [];

  // 1. 能力必须是实例已绑定的（版本成立性由 precheck 判定）。
  for (const capabilityId of requestedCaps) {
    if (!boundCaps.has(capabilityId)) {
      return {
        ok: false,
        code: 'ERR_SCENE_SCOPE_VIOLATION',
        message: `能力「${capabilityId}」不在这个场景的绑定范围内，拒绝启动（请先在场景里绑定该能力）`,
      };
    }
  }

  // 2. 锚点必须落在外发集内，且其出处必须在授权资料内。
  const anchorId = anchor && anchor.id ? String(anchor.id) : '';
  const selected = Array.isArray(selectedIds) ? selectedIds.map(String) : [];
  if (!anchorId) {
    return { ok: false, code: 'ERR_SCENE_SCOPE_VIOLATION', message: '本次运行缺少锚点，拒绝启动' };
  }
  if (!selected.includes(anchorId)) {
    return {
      ok: false,
      code: 'ERR_SCENE_SCOPE_VIOLATION',
      message: '锚点不在本次外发集合内，拒绝启动',
    };
  }

  // 3. 每个外发对象（含派生知识的文档出处）必须落在授权资料集合内。
  for (const objectId of selected) {
    const provenance = collectObjectProvenance(store, objectId);
    if (!provenance.resolvable) {
      return {
        ok: false,
        code: 'ERR_SCENE_SCOPE_VIOLATION',
        message: `对象「${objectId}」无法证明其资料出处（或已失效），拒绝启动`,
      };
    }
    for (const docId of provenance.docs) {
      if (!authorizedDocs.has(docId)) {
        return {
          ok: false,
          code: 'ERR_SCENE_SCOPE_VIOLATION',
          message: `对象「${objectId}」的出处资料「${docId}」不在这个场景的授权范围内，拒绝启动（请先在场景里授权该资料）`,
        };
      }
    }
  }

  // 4. 绑定且请求的确定性能力**实际执行**：收缩外发集并留下执行证据。
  let effectiveSelectedIds = selected;
  let invokedCapabilityIds = [];
  let filter = null;
  if (requestedCaps.includes(FILTER_CAPABILITY_ID)) {
    const result = applyBoundFilter(bundle, store, effectiveSelectedIds);
    invokedCapabilityIds = [result.capability_id];
    filter = { kept_ids: result.kept_ids, filtered_out: result.filtered_out };
    effectiveSelectedIds = result.kept_ids;
    if (effectiveSelectedIds.length === 0) {
      return {
        ok: false,
        code: 'ERR_SCENE_SCOPE_VIOLATION',
        message: '本次外发内容全部被绑定能力过滤（内容为空或含未完成标记），拒绝启动',
      };
    }
    if (!effectiveSelectedIds.includes(anchorId)) {
      return {
        ok: false,
        code: 'ERR_SCENE_SCOPE_VIOLATION',
        message: '锚点被绑定能力过滤掉了，拒绝启动（请改选锚点）',
      };
    }
  }

  // 5. P12 / 2A：来源授权复核（纯判定，零 IO 写）。场景绑定的每条来源授权，
  // 从权威存储现读当前状态重验：撤销/停用/版本漂移/scope 越界即稳定码拒绝，
  // 未绑定的来源不能跨场景继承。通过则产出可核对摘要（不含正文），供预览与回执逐字比对。
  // 旧场景没有 source_authorizations → 空集，行为与以前一致。
  let sceneSourceContext = [];
  const sourceBindings = (instance && Array.isArray(instance.source_authorizations))
    ? instance.source_authorizations
    : [];
  if (sourceBindings.length > 0) {
    if (!bundle || typeof bundle.buildSceneSourceContext !== 'function') {
      return {
        ok: false,
        code: 'ERR_SCENE_SOURCE_UNAVAILABLE',
        message: '来源上下文契约不可用，拒绝启动',
      };
    }
    try {
      const lookup = buildSceneSourceLookup(store);
      sceneSourceContext = bundle.buildSceneSourceContext(sourceBindings, lookup);
    } catch (srcErr) {
      return {
        ok: false,
        code: (srcErr && srcErr.code) || 'ERR_SCENE_SOURCE_UNAVAILABLE',
        message: (srcErr && srcErr.message) || '场景来源授权此刻不可用，拒绝启动',
      };
    }
  }

  // 5b. P13：个人认识（model）授权复核（纯判定，零 IO 写）。场景绑定的每条 model
  // 授权，从权威存储现读当前版本/状态/证据重验：被取代/版本漂移/证据失效/未绑定
  // 一律稳定码拒绝；scope 与本次适用条件不匹配则跳过（不拒绝运行）。产出不含正文的
  // 摘要，供预览与回执逐字比对。旧场景无 model_authorizations → 空集，行为不变。
  let sceneModelContext = [];
  // P13 收口卡 2：一条给用户看的本地建议（由已授权且适用的认识直接推导）。
  // 刻意只出现在预览分支的返回体里：不落盘、不进投影、不进回执，也不进外发集合。
  let sceneModelSuggestion = null;
  const modelBindings = (instance && Array.isArray(instance.model_authorizations))
    ? instance.model_authorizations
    : [];
  if (modelBindings.length > 0) {
    if (!bundle || typeof bundle.buildSceneModelContext !== 'function') {
      return {
        ok: false,
        code: 'ERR_SCENE_MODEL_UNAVAILABLE',
        message: '个人认识上下文契约不可用，拒绝启动',
      };
    }
    try {
      const lookup = buildSceneModelLookup(store);
      const applicability = collectModelApplicability(store, effectiveSelectedIds, anchor);
      sceneModelContext = bundle.buildSceneModelContext(modelBindings, lookup, applicability);
      if (typeof bundle.buildSceneModelSuggestion === 'function') {
        sceneModelSuggestion = bundle.buildSceneModelSuggestion(sceneModelContext, lookup);
      }
    } catch (modelErr) {
      return {
        ok: false,
        code: (modelErr && modelErr.code) || 'ERR_SCENE_MODEL_UNAVAILABLE',
        message: (modelErr && modelErr.message) || '场景个人认识授权此刻不可用，拒绝启动',
      };
    }
  }

  // 6. P11 第四轮收口：外部能力只**编排**，不在此执行。
  // externalPlan 记录「要执行什么」，真执行延迟到 executeRunScopePlan——
  // 这样启动分支可以先完成预览依据 consume，门禁通过后才动外部能力，
  // 作废/缺失/过期的依据会在任何调用之前被拒绝（零调用）。
  const externalRequested = requestedCaps.filter((id) => id.startsWith('external.'));
  const externalPlan = {
    growthDataDir: growthDataDir || '',
    capabilityIds: externalRequested,
    selectedIds: effectiveSelectedIds,
    bindings: (() => {
      const map = {};
      for (const binding of (instance && instance.capability_bindings) || []) {
        if (binding && binding.capability_id && String(binding.capability_id).startsWith('external.')) {
          map[String(binding.capability_id)] = String(binding.capability_version ?? '');
        }
      }
      return map;
    })(),
  };
  const externalIds = externalRequested;

  return {
    ok: true,
    effectiveSelectedIds,
    invokedCapabilityIds: invokedCapabilityIds.concat(externalIds),
    filter,
    externalPlan,
    sceneSourceContext,
    sceneModelContext,
    sceneModelSuggestion,
  };
}

/**
 * 真执行 planRunScope 产出的外部能力编排。
 *
 * 只在**所有启动门禁都通过之后**调用：预览依据 consume 成功、投影 CAS 成立、
 * broker.startRun 之前。它返回与其他路径完全相同的九字段证据。
 *
 * @param {{plan:object, store:object}} input
 * @returns {{ok:true, invoked:Array<object>} | {ok:false, code:string, message:string}}
 */
function executeRunScopePlan({ plan, store }) {
  const capabilityIds = (plan && Array.isArray(plan.capabilityIds) ? plan.capabilityIds : []).map(String);
  if (capabilityIds.length === 0) return { ok: true, invoked: [] };
  const growthDataDir = plan && plan.growthDataDir ? String(plan.growthDataDir) : '';
  if (!growthDataDir) {
    return {
      ok: false,
      code: 'ERR_SCENE_CAPABILITY_UNAVAILABLE',
      message: '外部能力需要场景存储目录，本次运行没有提供，拒绝启动',
    };
  }
  const runner = require('../external-skill/external-skill-runner.cjs');
  const bindings = (plan && plan.bindings && typeof plan.bindings === 'object') ? plan.bindings : {};
  const selectedIds = (plan && Array.isArray(plan.selectedIds) ? plan.selectedIds : []).map(String);
  // 只对 plan 已通过出处校验的对象取正文/标题；外部能力是变换型，不收缩外发集。
  const texts = [];
  for (const objectId of selectedIds) {
    const obj = (store && typeof store.getObject === 'function') ? (store.getObject(objectId) ?? null) : null;
    if (!obj) continue;
    if (typeof obj.content === 'string' && obj.content) texts.push(obj.content);
    if (typeof obj.title === 'string' && obj.title) texts.push(obj.title);
  }
  const invoked = [];
  for (const capabilityId of capabilityIds) {
    const result = runner.runExternalCapability({
      growthDataDir,
      capabilityId,
      texts,
      boundVersion: bindings[capabilityId] ?? '',
    });
    if (!result.ok) {
      const code =
        result.code === 'ERR_EXTERNAL_SKILL_VERSION_DRIFT'
          ? 'ERR_SCENE_CAPABILITY_VERSION_DRIFT'
          : 'ERR_SCENE_CAPABILITY_UNAVAILABLE';
      return {
        ok: false,
        code,
        message: result.message + (code === 'ERR_SCENE_CAPABILITY_UNAVAILABLE' ? '，拒绝启动' : '，拒绝启动（请重新绑定或回滚）'),
      };
    }
    invoked.push(result.evidence);
  }
  return { ok: true, invoked };
}

/**
 * 兼容封装：plan + execute（供不需要门禁拆分的调用点/旧专项使用）。
 * 注意：启动主路径**不要**用它——必须先 consume 预览依据再 execute。
 */
function enforceRunScope({ bundle, store, instance, anchor, selectedIds, capabilityIds, growthDataDir }) {
  const plan = planRunScope({ bundle, store, instance, anchor, selectedIds, capabilityIds, growthDataDir });
  if (!plan.ok) return plan;
  const executed = executeRunScopePlan({ plan: plan.externalPlan, store });
  if (!executed.ok) return executed;
  return {
    ok: true,
    effectiveSelectedIds: plan.effectiveSelectedIds,
    invokedCapabilityIds: plan.invokedCapabilityIds,
    filter: plan.filter,
    external: executed.invoked,
    sceneSourceContext: plan.sceneSourceContext || [],
    sceneModelContext: plan.sceneModelContext || [],
    // P13 收口卡 2：预览分支走的就是这个封装，建议必须一并带出——
    // 漏掉它会让界面永远拿不到建议（plan 里有、封装吞掉，表现为「静默没有」）。
    sceneModelSuggestion: plan.sceneModelSuggestion || null,
  };
}

module.exports = {
  FILTER_CAPABILITY_ID,
  authorizedDocumentIds,
  boundCapabilityIds,
  buildSceneSourceLookup,
  buildSceneModelLookup,
  collectObjectProvenance,
  applyExternalCapabilities,
  planRunScope,
  executeRunScopePlan,
  enforceRunScope,
};
