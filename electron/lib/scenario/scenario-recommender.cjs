'use strict';

/**
 * 场景工作台 W1 · 从一句需求到可确认工作台（推荐与装配纯逻辑）。
 *
 * 职责（开工卡 m03297 下半）：
 *   - recommendForRequest：把一句需求（如「我要准备数学建模比赛」）与现有可读
 *     知识对象、已启用能力做确定性关键词匹配，给出带「为什么推荐」的少量候选；
 *   - assembleScenarioWorkbench：按用户勾选装配工作台视图（校验存在性/可用性、
 *     选定 Context Package 锚点），不落盘、不调模型；
 *   - buildScenarioRunInput：把工作台 + 主进程 Context Package 预览 + 活体投影
 *     映射为既有 M6A AgentRunStart 的 CAS 输入（四重对齐字段）。
 *
 * 边界：
 *   - 纯函数、零 fs、零网络；now 由调用方注入；
 *   - 推荐 = 最长公共子串计分（对中文/英文同样适用），同分按标题/ID 稳定排序；
 *   - 本模块不做任何「能力调用」，只产出推荐与装配视图。
 */

/** 可作为工作台材料的知识对象类型（与 GetKnowledgeWorkbenchSnapshot 口径一致）。 */
const MATERIAL_OBJECT_TYPES = ['document', 'knowledge_unit', 'knowledge_collection', 'knowledge_practice'];

/** 可作为 Context Package 锚点的对象类型（与 Broker ANCHOR_TYPES 一致）。 */
const ANCHOR_OBJECT_TYPES = ['knowledge_unit', 'knowledge_collection'];

const MAX_RECOMMENDED_MATERIALS = 5;
const MAX_RECOMMENDED_CAPABILITIES = 5;
/** 最小命中长度：需求与对象文本的公共子串至少这么长才算「相关」。 */
const MIN_MATCH_LENGTH = 2;
const REQUEST_MAX_LENGTH = 500;

/** 场景工作台固定目的：准备类需求 → 实践规划。 */
const SCENARIO_PURPOSE = 'practice_planning';

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function normalizeText(text) {
  return String(text ?? '').toLowerCase();
}

/** 最长公共子串（返回 {length, text}；空返回 {length:0, text:''}）。 */
function longestCommonSubstring(a, b) {
  if (!a || !b) return { length: 0, text: '' };
  let bestLength = 0;
  let bestEnd = 0; // 在 a 中的结束下标（不含）
  let prev = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = new Array(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j += 1) {
      if (a[i - 1] === b[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > bestLength) {
          bestLength = cur[j];
          bestEnd = i;
        }
      }
    }
    prev = cur;
  }
  return { length: bestLength, text: bestLength > 0 ? a.slice(bestEnd - bestLength, bestEnd) : '' };
}

function objectTitle(obj) {
  return String((obj && (obj.title ?? obj.name)) ?? '');
}

function objectSummary(obj) {
  return String((obj && (obj.summary ?? obj.description)) ?? '');
}

/**
 * 对象与需求文本的最长公共子串（在标题/摘要/知识正文/适用情境/实践结果中取最优）。
 * 评审 7 轮卡：知识单元的权威字段是 content（无 title/summary），必须参与匹配，
 * 否则按真实 Schema 录入的知识永远推荐不到；limitations 是「不适用」描述，故意不参与
 * （避免「不涉及数学建模」被正向命中）。
 */
function matchObject(requestNorm, obj) {
  const fields = [
    normalizeText(objectTitle(obj)),
    normalizeText(objectSummary(obj)),
    normalizeText(obj && obj.content),
    normalizeText(obj && obj.applicability),
    normalizeText(obj && obj.practice_result),
  ];
  let best = { length: 0, text: '' };
  for (const field of fields) {
    const match = longestCommonSubstring(requestNorm, field);
    if (match.length > best.length) best = match;
  }
  return best;
}

/**
 * 评审 3（W1 二轮）：首版只保留「能实际参与本次运行」的能力。
 * 场景运行读知识正文并产出候选，因此能力必须声明
 * 读 knowledge 且写 candidates（如 builtin.deterministic-filter）；
 * 只读能力（如 builtin.local-search，写范围为 none）不进入推荐与装配。
 */
function canParticipateInWorkbenchRun(cap) {
  if (!cap || typeof cap !== 'object') return false;
  const read = Array.isArray(cap.read_scopes) ? cap.read_scopes : [];
  const write = Array.isArray(cap.write_scopes) ? cap.write_scopes : [];
  return read.includes('knowledge') && write.includes('candidates');
}

/** 能力清单 → 推荐视图（匹配优先，其余已启用能力按稳定序补足）。 */
function recommendCapabilities(requestNorm, capabilities) {
  const scored = [];
  for (const cap of capabilities) {
    if (!cap || typeof cap !== 'object' || typeof cap.capability_id !== 'string') continue;
    if (!canParticipateInWorkbenchRun(cap)) continue;
    const name = String(cap.name ?? cap.capability_id);
    const hay = normalizeText(`${name} ${cap.category ?? ''}`);
    const match = longestCommonSubstring(requestNorm, hay);
    scored.push({ cap, match });
  }
  scored.sort((x, y) => {
    if (y.match.length !== x.match.length) return y.match.length - x.match.length;
    return String(x.cap.capability_id).localeCompare(String(y.cap.capability_id));
  });
  return scored.slice(0, MAX_RECOMMENDED_CAPABILITIES).map(({ cap, match }) => ({
    capability_id: String(cap.capability_id),
    name: String(cap.name ?? cap.capability_id),
    category: String(cap.category ?? ''),
    reason:
      match.length >= MIN_MATCH_LENGTH
        ? `与需求共同关键词「${match}」`
        : '当前已启用的通用能力',
  }));
}

/** 无标题对象（如只有正文的 knowledge_unit）的展示标题回退：正文首句截断。 */
function displayTitleFallback(obj) {
  const text = normalizeText(obj && (obj.content ?? obj.practice_result)).trim();
  if (!text) return '';
  const firstLine = text.split(/\n|。|；/)[0].trim();
  return firstLine.length > 24 ? `${firstLine.slice(0, 24)}…` : firstLine;
}

/** 展示标题：优先 title/name，其次正文首句回退（排序与展示共用同一口径）。 */
function effectiveTitle(obj) {
  return objectTitle(obj) || displayTitleFallback(obj);
}

/**
 * 从一句需求推荐材料与能力。
 * @param {object} args
 * @param {string} args.requestText 用户原话（如「我要准备数学建模比赛」）
 * @param {Array<{id:string,type:string,title?:string,summary?:string,content?:string,applicability?:string,practice_result?:string}>} args.objects 现有可读知识对象
 * @param {Array<{capability_id:string,name?:string,category?:string}>} args.capabilities 已启用能力清单
 * @param {() => Date} args.now 时钟注入
 */
function recommendForRequest({ requestText, objects, capabilities, now }) {
  if (typeof requestText !== 'string' || requestText.trim().length === 0) {
    throw codeError('ERR_SCENARIO_REQUEST_EMPTY', '需求文本不能为空');
  }
  if (requestText.length > REQUEST_MAX_LENGTH) {
    throw codeError('ERR_SCENARIO_REQUEST_TOO_LONG', `需求文本超过 ${REQUEST_MAX_LENGTH} 字符`);
  }
  if (!Array.isArray(objects)) throw codeError('ERR_PAYLOAD', 'objects must be an array');
  if (!Array.isArray(capabilities)) throw codeError('ERR_PAYLOAD', 'capabilities must be an array');
  if (typeof now !== 'function') throw codeError('ERR_PAYLOAD', 'now must be a function');

  const requestNorm = normalizeText(requestText);
  const scoredMaterials = [];
  for (const obj of objects) {
    if (!obj || typeof obj.id !== 'string' || !MATERIAL_OBJECT_TYPES.includes(obj.type)) continue;
    const match = matchObject(requestNorm, obj);
    if (match.length >= MIN_MATCH_LENGTH) {
      scoredMaterials.push({ obj, match: match.text });
    }
  }
  scoredMaterials.sort((x, y) => {
    if (y.match.length !== x.match.length) return y.match.length - x.match.length;
    // 同分按展示标题稳定排序（无标题的纯正文知识单元用正文首句，避免空标题插队）。
    const byTitle = effectiveTitle(x.obj).localeCompare(effectiveTitle(y.obj), 'zh-Hans-CN');
    if (byTitle !== 0) return byTitle;
    return String(x.obj.id).localeCompare(String(y.obj.id));
  });

  // 扫描面：让用户/验收方一眼看出「库里有什么、命中了多少」，
  // 区分「库里没知识」与「有知识但与需求不相关」两类空结果。
  const scan = {
    total: objects.length,
    knowledge_units: objects.filter((o) => o && o.type === 'knowledge_unit').length,
    documents: objects.filter((o) => o && o.type === 'document').length,
    collections: objects.filter((o) => o && o.type === 'knowledge_collection').length,
    practices: objects.filter((o) => o && o.type === 'knowledge_practice').length,
    matched: scoredMaterials.length,
  };

  return {
    request_text: requestText.trim(),
    scan,
    materials: scoredMaterials.slice(0, MAX_RECOMMENDED_MATERIALS).map(({ obj, match }) => ({
      object_id: String(obj.id),
      object_type: String(obj.type),
      title: effectiveTitle(obj) || String(obj.id),
      reason: `与需求共同关键词「${match}」`,
    })),
    capabilities: recommendCapabilities(requestNorm, capabilities),
    generated_at: now().toISOString(),
  };
}

/**
 * 按用户勾选装配工作台视图（只读；不落盘、不调模型）。
 * @param {object} args
 * @param {string} args.requestText
 * @param {string[]} args.selectedMaterialIds 用户勾选的材料对象 id
 * @param {string[]} args.selectedCapabilityIds 用户勾选的能力 id
 * @param {string} [args.anchorId] 显式锚点（缺省取第一个勾选的知识单元/集合）
 * @param {Array} args.objects 现有可读知识对象（全量，供存在性核验）
 * @param {Array} args.capabilities 已启用能力清单
 * @param {() => Date} args.now
 */
function assembleScenarioWorkbench({
  requestText,
  selectedMaterialIds,
  selectedCapabilityIds,
  anchorId,
  objects,
  capabilities,
  now,
}) {
  if (typeof requestText !== 'string' || requestText.trim().length === 0) {
    throw codeError('ERR_SCENARIO_REQUEST_EMPTY', '需求文本不能为空');
  }
  if (!Array.isArray(selectedMaterialIds)) throw codeError('ERR_PAYLOAD', 'selected_material_ids must be an array');
  if (!Array.isArray(selectedCapabilityIds)) throw codeError('ERR_PAYLOAD', 'selected_capability_ids must be an array');
  if (!Array.isArray(objects)) throw codeError('ERR_PAYLOAD', 'objects must be an array');
  if (!Array.isArray(capabilities)) throw codeError('ERR_PAYLOAD', 'capabilities must be an array');
  if (typeof now !== 'function') throw codeError('ERR_PAYLOAD', 'now must be a function');

  const objectById = new Map();
  for (const obj of objects) {
    if (obj && typeof obj.id === 'string' && MATERIAL_OBJECT_TYPES.includes(obj.type)) {
      objectById.set(obj.id, obj);
    }
  }
  const capabilityById = new Map();
  for (const cap of capabilities) {
    if (cap && typeof cap.capability_id === 'string') capabilityById.set(cap.capability_id, cap);
  }

  const materials = [];
  for (const rawId of selectedMaterialIds) {
    if (typeof rawId !== 'string') throw codeError('ERR_PAYLOAD', 'material id must be a string');
    const obj = objectById.get(rawId);
    if (!obj) throw codeError('ERR_SCENARIO_MATERIAL_UNKNOWN', `材料不存在或不可读: ${rawId}`);
    if (obj.status === 'disabled') throw codeError('ERR_SCENARIO_MATERIAL_DISABLED', `材料已停用: ${rawId}`);
    materials.push({
      object_id: String(obj.id),
      object_type: String(obj.type),
      title: effectiveTitle(obj) || String(obj.id),
    });
  }

  const chosenCapabilities = [];
  for (const rawId of selectedCapabilityIds) {
    if (typeof rawId !== 'string') throw codeError('ERR_PAYLOAD', 'capability id must be a string');
    const cap = capabilityById.get(rawId);
    if (!cap) throw codeError('ERR_SCENARIO_CAPABILITY_UNKNOWN', `能力未登记: ${rawId}`);
    if (cap.status === 'disabled') throw codeError('ERR_SCENARIO_CAPABILITY_DISABLED', `能力已停用: ${rawId}`);
    if (!canParticipateInWorkbenchRun(cap)) {
      throw codeError('ERR_SCENARIO_CAPABILITY_NOT_APPLICABLE', `能力不适用于本工作台运行: ${rawId}`);
    }
    chosenCapabilities.push({
      capability_id: String(cap.capability_id),
      name: String(cap.name ?? cap.capability_id),
      category: String(cap.category ?? ''),
    });
  }

  // 锚点：显式指定优先；否则取第一个勾选的知识单元/集合；否则无法编译 Context Package。
  let anchor = null;
  if (typeof anchorId === 'string' && anchorId.length > 0) {
    const obj = objectById.get(anchorId);
    if (!obj || !ANCHOR_OBJECT_TYPES.includes(obj.type)) {
      throw codeError('ERR_SCENARIO_ANCHOR_INVALID', '锚点必须是知识单元或知识集合');
    }
    anchor = { type: String(obj.type), id: String(obj.id), title: objectTitle(obj) || String(obj.id) };
  } else {
    for (const mat of materials) {
      if (ANCHOR_OBJECT_TYPES.includes(mat.object_type)) {
        anchor = { type: mat.object_type, id: mat.object_id, title: mat.title };
        break;
      }
    }
  }
  if (!anchor) {
    throw codeError('ERR_SCENARIO_ANCHOR_UNAVAILABLE', '没有可作为 Context Package 锚点的知识单元或集合');
  }

  return {
    request_text: requestText.trim(),
    purpose: SCENARIO_PURPOSE,
    anchor,
    materials,
    capabilities: chosenCapabilities,
    expected_output: 'action_step_draft',
    generated_at: now().toISOString(),
  };
}

/**
 * 把工作台 + 主进程 Context Package 预览 + 活体投影映射为 M6A AgentRunStart 输入。
 * 字段与 Broker startRun 的四重 CAS 一一对齐（selection/generation/delivered/projection）。
 *
 * @param {object} workbench assembleScenarioWorkbench 的返回
 * @param {object} contextPreview GetKnowledgeContextPackagePreview 的返回
 *   （{generation, context_package:{selection_commitment, selected_items,...}, agent_projection:{projection_commitment, requested_ids,...}}）
 */
function buildScenarioRunInput({ workbench, contextPreview }) {
  if (!workbench || typeof workbench !== 'object') throw codeError('ERR_PAYLOAD', 'workbench required');
  if (!contextPreview || typeof contextPreview !== 'object') throw codeError('ERR_PAYLOAD', 'contextPreview required');
  const pkg = contextPreview.context_package;
  const projection = contextPreview.agent_projection;
  if (!pkg || typeof pkg.selection_commitment !== 'string') {
    throw codeError('ERR_PAYLOAD', 'context_package.selection_commitment required');
  }
  if (!projection || !Array.isArray(projection.requested_ids)) {
    throw codeError('ERR_PAYLOAD', 'agent_projection.requested_ids required');
  }
  return {
    purpose: workbench.purpose,
    anchor: { type: workbench.anchor.type, id: workbench.anchor.id },
    selected_ids: (pkg.selected_items ?? []).map((item) => item.object_id),
    expected_commitment: pkg.selection_commitment,
    expected_generation: contextPreview.generation,
    expected_delivered_ids: projection.requested_ids,
    expected_projection_commitment: projection.projection_commitment,
  };
}

/* ── 三轮/四轮收口：能力实际参与 + 主进程可核验的运行确认 ─────────────── */

const crypto = require('node:crypto');

/** 确认单有效期（与 Broker 票据同量级）。 */
const CONFIRMATION_TTL_MS = 10 * 60 * 1000;
/** 首版唯一可实际参与运行的能力（读 knowledge、写 candidates）。 */
const FILTER_CAPABILITY_ID = 'builtin.deterministic-filter';
/** 确定性过滤规则：正文为空/过短或含未完成占位符的知识正文不进入模型输入。 */
const FILTER_PLACEHOLDER_PATTERN = /(todo|tbd|fixme|待补|待定|占位|placeholder)/i;

function canonicalJsonFor(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJsonFor).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonFor(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * deterministic-filter 的实际处理（评审 4 轮卡第 3 项：能力要产生可观察结果）。
 * 对本次将外发的知识正文做确定性体检：
 *   - 正文为空或长度 < 8 → 过滤（reason='empty_or_too_short'）；
 *   - 正文含 TODO/TBD/待补/待定/占位 等未完成标记 → 过滤（reason='unresolved_placeholder'）。
 * 返回 { capability_id, kept_ids, filtered_out }，由工作台展示、主进程据此收缩外发范围。
 */
function applyDeterministicFilter({ knowledgeEntries }) {
  const entries = Array.isArray(knowledgeEntries) ? knowledgeEntries : [];
  const keptIds = [];
  const filteredOut = [];
  for (const entry of entries) {
    const objectId = String((entry && entry.object_id) ?? '');
    const title = String((entry && entry.title) ?? '');
    const content = String((entry && entry.content) ?? '');
    if (!objectId) continue;
    if (content.trim().length < 8) {
      filteredOut.push({ object_id: objectId, title, reason: 'empty_or_too_short' });
      continue;
    }
    if (FILTER_PLACEHOLDER_PATTERN.test(content)) {
      filteredOut.push({ object_id: objectId, title, reason: 'unresolved_placeholder' });
      continue;
    }
    keptIds.push(objectId);
  }
  return { capability_id: FILTER_CAPABILITY_ID, kept_ids: keptIds, filtered_out: filteredOut };
}

/**
 * 主进程签发的运行确认单（评审 4 轮卡第 1 项：确认快照由主进程签发并核验，
 * 不再只存在前端 useRef）。facts 冻结；confirmation_id 由全部事实确定性派生。
 * 评审 5 轮卡第 1 项：事实完整绑定本次运行——需求、能力、最终知识集、最终锚点、
 * 发起窗口（webContentsId）、受信会话（主进程按窗口签发）与最终投影承诺。
 */
function normalizeExternalCapabilityIdentity(list) {
  return [...(Array.isArray(list) ? list : [])]
    .filter((x) => x && typeof x === 'object' && x.capability_id)
    .map((x) => ({
      capability_id: String(x.capability_id),
      capability_version: String(x.capability_version ?? ''),
      artifact_sha256: String(x.artifact_sha256 ?? ''),
    }))
    .sort((a, b) => a.capability_id.localeCompare(b.capability_id));
}

function createScenarioConfirmation({ requestText, capabilityIds, knowledgeIds, anchor, windowId, sessionId, workbenchSessionId, projectionCommitment, modelRouteCommitment, externalCapabilityIdentity, now }) {
  const facts = Object.freeze({
    request_text: String(requestText ?? ''),
    capability_ids: Object.freeze([...(capabilityIds ?? [])].map(String)),
    knowledge_ids: Object.freeze([...(knowledgeIds ?? [])].map(String)),
    // P11 第四轮收口（卡 1）：确认单绑定外部能力的**身份三元组**（ID + 版本 + 制品摘要）。
    // 签发时取自本次真实执行的证据；启动时主进程重读安装权威再比对。停用/更新/回滚
    // 都会让身份改变 → 旧确认单失效，零启动、零 Skill 调用。
    external_capability_identity: Object.freeze(
      normalizeExternalCapabilityIdentity(externalCapabilityIdentity).map((x) => Object.freeze(x)),
    ),
    anchor: Object.freeze({ type: String((anchor && anchor.type) ?? ''), id: String((anchor && anchor.id) ?? '') }),
    window_id: Number.isFinite(windowId) ? Number(windowId) : -1,
    session_id: String(sessionId ?? ''),
    // W4 补验 1（四轮卡）：确认单签发时就把「这次运行属于哪个工作台会话」签进事实。
    // 运行归属从此是确认单的一部分——启动必须复核、放弃只认这条绑定，
    // 不再靠需求文本比对（同窗口同需求文本的另一个会话会漏判）。
    workbench_session_id: String(workbenchSessionId ?? ''),
    projection_commitment: String(projectionCommitment ?? ''),
    // W1 最后一轮收口：确认单绑定「主进程实际解析出的模型路由」承诺——
    // 确认后凭据/供应商/端点变化 → 启动与实际发送前核验失败，provider 调用为零。
    model_route_commitment: String(modelRouteCommitment ?? ''),
  });
  const issuedAt = now().toISOString();
  const confirmationId = `scf-${sha256Hex(canonicalJsonFor({ ...facts, issued_at: issuedAt })).slice(0, 32)}`;
  return Object.freeze({
    confirmation_id: confirmationId,
    issued_at: issuedAt,
    expires_at: new Date(now().getTime() + CONFIRMATION_TTL_MS).toISOString(),
    facts,
  });
}

/**
 * 启动前核验确认单（AgentRunStart 正式入口）：形状 → 有效期 → 事实逐项一致
 * （含锚点、发起窗口、受信会话与最终投影承诺）。任一不符即抛稳定码；
 * 调用方（main.cjs）据此外发为零。
 */
function verifyScenarioConfirmation({ confirmation, requestText, capabilityIds, knowledgeIds, anchor, windowId, sessionId, workbenchSessionId, projectionCommitment, modelRouteCommitment, externalCapabilityIdentity, now }) {
  if (!confirmation || typeof confirmation !== 'object' || typeof confirmation.confirmation_id !== 'string'
    || !confirmation.confirmation_id.startsWith('scf-') || !confirmation.facts) {
    throw codeError('ERR_SCENARIO_CONFIRMATION_INVALID', 'scenario confirmation malformed');
  }
  if (now().getTime() > Date.parse(confirmation.expires_at)) {
    throw codeError('ERR_SCENARIO_CONFIRMATION_EXPIRED', 'scenario confirmation expired');
  }
  const facts = confirmation.facts;
  const sameText = facts.request_text === String(requestText ?? '');
  const sameCaps = JSON.stringify(facts.capability_ids) === JSON.stringify([...(capabilityIds ?? [])].map(String));
  const sameKnowledge = JSON.stringify(facts.knowledge_ids) === JSON.stringify([...(knowledgeIds ?? [])].map(String));
  const sameAnchor = facts.anchor.type === String((anchor && anchor.type) ?? '') && facts.anchor.id === String((anchor && anchor.id) ?? '');
  const sameWindow = facts.window_id === (Number.isFinite(windowId) ? Number(windowId) : -1);
  const sameSession = facts.session_id === String(sessionId ?? '');
  // W4 补验 1（四轮卡）：运行归属是确认单事实之一——启动时传入的工作台会话
  // 必须与签发时签入的那个一致；改绑（拿 B 的会话去启动 A 的确认单）直接失败。
  const sameWorkbenchSession = String(facts.workbench_session_id ?? '') === String(workbenchSessionId ?? '');
  const sameProjection = facts.projection_commitment === String(projectionCommitment ?? '');
  const sameModelRoute = facts.model_route_commitment === String(modelRouteCommitment ?? '');
  // P11 第四轮收口（卡 1）：外部能力身份三元组必须与签发时一致。
  // 注意：传入的 externalCapabilityIdentity 是**启动时重读安装权威**得到的当前身份，
  // 而不是调用方自报——调用方无法伪造停用/回滚后的身份。
  const sameExternalIdentity = JSON.stringify(facts.external_capability_identity ?? [])
    === JSON.stringify(normalizeExternalCapabilityIdentity(externalCapabilityIdentity));
  if (!sameText || !sameCaps || !sameKnowledge || !sameAnchor || !sameWindow || !sameSession || !sameWorkbenchSession || !sameProjection || !sameModelRoute || !sameExternalIdentity) {
    throw codeError('ERR_SCENARIO_CONFIRMATION_MISMATCH', 'scenario confirmation does not match this run');
  }
  return true;
}

module.exports = {
  MATERIAL_OBJECT_TYPES,
  ANCHOR_OBJECT_TYPES,
  SCENARIO_PURPOSE,
  MAX_RECOMMENDED_MATERIALS,
  MAX_RECOMMENDED_CAPABILITIES,
  recommendForRequest,
  canParticipateInWorkbenchRun,
  assembleScenarioWorkbench,
  buildScenarioRunInput,
  applyDeterministicFilter,
  createScenarioConfirmation,
  verifyScenarioConfirmation,
  canonicalJsonFor,
  sha256Hex,
  CONFIRMATION_TTL_MS,
  FILTER_CAPABILITY_ID,
};
