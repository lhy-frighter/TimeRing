/**
 * 成长合伙人 — Electron 主进程
 *
 * 开发模式：加载 Vite dev server (http://localhost:5173)
 * 生产模式：加载 apps/web/dist/index.html
 *
 * 数据存储：renderer 进程使用 localStorage（Electron 自动持久化到 userData）
 * 密钥存储（M0.5）：API Key 只存主进程 safeStorage 加密文件；
 *   渲染进程经白名单 IPC 请求调用，永远读不到明文。
 */
const { app, BrowserWindow, shell, Menu, ipcMain, safeStorage, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const Gate = require('./lib/erasure/persistence-gate.cjs');
const { createImportPreviewStore } = require('./lib/transfer/import-preview-store.cjs');
const { toImportErrorEnvelope } = require('./lib/transfer/import-error-messages.cjs');
const os = require('os');
const { resolveStorageSession } = require('./lib/storage-session.cjs');
// D2·M1：档案迁移编排器（八通道 + 启动期 cutover 探测）。模块本身不碰 Electron。
const migrationOrchestrator = require('./lib/migration/migration-orchestrator.cjs');
// D2·M1：迁移维护门（维护态期间业务写一律拒绝，设计 §0.5 第 5 条）
const migrationSession = require('./lib/migration/migration-session.cjs');
const { RENDERER_DOMAIN_COMMANDS: DOMAIN_COMMANDS, isInternalOnlyDomainCommand } = require('./lib/domain-commands.cjs');
// S4：对话附件落库计划（纯函数，离线可校验；主进程只做门控与 commitDomain）
const { buildAttachPlan, normalizeAttachFormat, normalizeAttachFileName, isValidAttachScope } = require('./lib/attach-plan.cjs');
const ModelGateway = require('./lib/model-gateway.cjs');
const { createConversationRunner } = require('./lib/conversation-runner.cjs');
// D3b-5：生产擦除运行时接线 + IPC（只读投影/受限写通道；不暴露底层原语）
const ErasureRuntime = require('./lib/erasure/erasure-runtime.cjs');
const ErasureJournal = require('./lib/erasure/erasure-journal-store.cjs');
const ErasureBackground = require('./lib/erasure/erasure-background.cjs');
// D3b-6-3：hard 确认（短语/预览绑定/一次性授权）——主进程独占，短语原文不进日志/回执
const ErasureConfirmation = require('./lib/erasure/erasure-confirmation.cjs');

// ─── 场景工作台 W1：Agent 运行的模型桥工厂（经授权的真实 ModelGateway 路径）───
// Broker 只拿到 invokeModel 适配器；API key/endpoint 留在主进程（ModelGateway 统一路由）。
// 未配置凭据/端点不可用 → 回退确定性双（工作台仍可运行，真实模型路径待配置后自动启用）。
function parseAgentCandidateToolCall(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) return null;
  let parsed;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return null;
  }
  const cand = parsed && typeof parsed === 'object' ? (parsed.candidate || parsed) : null;
  if (!cand || typeof cand !== 'object') return null;
  if (cand.candidate_type !== 'action_step_draft' && cand.candidate_type !== 'deliberation_note') return null;
  if (typeof cand.title !== 'string' || !cand.title.trim() || typeof cand.summary !== 'string' || !cand.summary.trim()) return null;
  const sourceIds = Array.isArray(cand.source_object_ids)
    ? cand.source_object_ids.filter((id) => typeof id === 'string' && id).slice(0, 20)
    : [];
  const kind = cand.statement_kind === 'fact' ? 'fact' : cand.statement_kind === 'inference' ? 'inference' : 'suggestion';
  return [{
    type: 'toolCall',
    id: `gw_${crypto.randomUUID()}`,
    name: 'emit_candidate',
    arguments: {
      candidate_type: cand.candidate_type,
      title: cand.title.trim().slice(0, 200),
      summary: cand.summary.trim().slice(0, 4000),
      statement_kind: kind,
      source_object_ids: sourceIds,
    },
  }];
}

// ── W1 最后一轮收口：主进程实际模型路由解析与逐次外发核验 ──
// 预览、确认单与模型桥三方共用同一份「主进程实际路由」事实：
//   1) ScenarioConfirmRun 解析路由并在回执中展示（供应商/模型/端点/本地），
//      同时把路由承诺签进确认单 facts；
//   2) AgentRunStart 消费确认单时按当时路由复核（变化 → MISMATCH，外发为零），
//      并把 {confirmation_id, model_route_commitment} 随运行下发给模型桥；
//   3) 桥在每一次真实外发前重新解析路由并比对承诺——运行期间凭据/供应商/端点
//      被改动 → 稳定码失败，provider 网络调用为零。
function resolveAgentModelRoute() {
  try {
    const cfg = ModelGateway.resolveProvider({}, readKeyStore(), isAllowedEndpoint);
    if (!cfg || cfg.kind !== 'openai-compatible' || typeof cfg.endpoint !== 'string' || !cfg.endpoint) {
      return { ok: false, fallback: 'deterministic_gateway_double', reason: (cfg && cfg.reason) || 'ERR_NO_MODEL_CONFIG' };
    }
    return { ok: true, provider: String(cfg.provider ?? ''), model: String(cfg.model ?? ''), endpoint: String(cfg.endpoint), local: !!cfg.local };
  } catch (err) {
    return { ok: false, fallback: 'deterministic_gateway_double', reason: (err && err.code) || 'ERR_NO_MODEL_CONFIG' };
  }
}
function routeCommitmentOf(route) {
  const { canonicalJsonFor, sha256Hex } = require('./lib/scenario/scenario-recommender.cjs');
  return sha256Hex(canonicalJsonFor(route));
}

let agentModelBridgeFactory = null;
function createAgentModelBridgeFactory() {
  if (agentModelBridgeFactory) return agentModelBridgeFactory;
  // 每个运行独立建桥：闭包持有 run_id 与该运行的发送授权（来自已消费确认单），
  // 供 invokeModel 在每次真实外发前核验。
  agentModelBridgeFactory = ({ runId, request }) => {
    const { createDeterministicModelBridge, createGatewayModelBridge } = require('./lib/agent/pi-model-bridge.cjs');
    const base = {
      contextPackage: request.context_package,
      projection: request.projection,
      maxRounds: request.limits.max_model_rounds,
      taskDirective: request.task_directive,
    };
    // 评审 4 轮卡第 1 项：真实模型只服务「已确认的场景工作台运行」——
    // 即 task_directive.expected_output==='action_step_draft' 且随请求携带
    // scenario_authorization（AgentRunStart 消费确认单后注入）的运行。
    // 旧「受控思辨」入口没有 task_directive，永远走确定性双。
    const scenarioAuthorization = request.scenario_authorization ?? null;
    const isConfirmedScenarioRun = !!(
      request.task_directive
      && request.task_directive.expected_output === 'action_step_draft'
      && scenarioAuthorization
      && typeof scenarioAuthorization.model_route_commitment === 'string'
      && scenarioAuthorization.model_route_commitment
    );
    if (!isConfirmedScenarioRun) {
      return createDeterministicModelBridge(base);
    }
    // W1 最后一轮收口：真实桥只在实际路由可用时启用——无凭据/端点不可用 →
    // 确定性回退（与票据 model_route 同一判定口径），运行照常产出可编辑草稿；
    // 路由承诺仍随确认单核验（每次真实外发前再查一次）。
    const authorizedRoute = resolveAgentModelRoute();
    if (!authorizedRoute.ok) {
      return createDeterministicModelBridge(base);
    }
    const expectedRouteCommitment = scenarioAuthorization.model_route_commitment;
    return createGatewayModelBridge({
      invokeModel: async ({ messages, signal }) => {
        // 实际发送前核验（每次外发都查）：主进程最新解析出的路由必须仍与
        // 确认单承诺一致；凭据/供应商/端点在运行期间被改动 → 稳定码失败，
        // provider 网络调用为零。
        const fresh = resolveAgentModelRoute();
        const freshCommitment = routeCommitmentOf(fresh);
        if (freshCommitment !== expectedRouteCommitment) {
          throw Object.assign(new Error('model route drifted from the authorized scenario confirmation'), {
            code: 'ERR_AGENT_SEND_NOT_AUTHORIZED',
          });
        }
        // 评审 3 轮卡：真实外发必须先过既有主进程治理授权门（provider/送达内容/敏感级别）。
        // 无授权或授权被撤销（D3a 事件三层投影 fail-closed）→ 稳定码失败，provider 网络调用为零。
        const consent = authorizeConversationSend({
          provider: fresh.provider,
          isLocal: !!fresh.local,
          contextSensitive: true,
        });
        if (!consent || consent.ok !== true) {
          throw new Error((consent && consent.code) || 'ERR_CONSENT_REQUIRED');
        }
        const payload = (Array.isArray(messages) ? messages : []).map((m) => ({
          role: m && m.role === 'assistant' ? 'assistant' : m && m.role === 'system' ? 'system' : 'user',
          content: typeof (m && m.text) === 'string' ? m.text : '',
        }));
        // 按当前凭据实际调用（与核验用的同一份路由解析口径）。
        const callCfg = ModelGateway.resolveProvider({}, readKeyStore(), isAllowedEndpoint);
        if (!callCfg || callCfg.kind !== 'openai-compatible') {
          throw Object.assign(new Error('model gateway unavailable at send time'), { code: 'ERR_AGENT_SEND_NOT_AUTHORIZED' });
        }
        if (!callCfg.local && callCfg.encryptedKey) {
          callCfg.apiKey = safeStorage.decryptString(Buffer.from(callCfg.encryptedKey, 'base64'));
          delete callCfg.encryptedKey;
        }
        const out = await ModelGateway.runStream(callCfg, payload, { signal });
        return { text: out && typeof out.text === 'string' ? out.text : '' };
      },
      adaptResponse: ({ text }) => parseAgentCandidateToolCall(text),
    });
  };
  return agentModelBridgeFactory;
}

// ── 场景工作台 W1 · 运行确认单台账（主进程签发与核验，评审 4 轮卡第 1 项）──
// 确认单只存在于主进程内存（单次有效、10 分钟过期）；renderer 只能持 id 引用。
// AgentRunStart 对 expected_output==='action_step_draft' 的运行强制核验并消费；
// 旧「受控思辨」入口没有 task_directive，不经过此台账（保持确定性双原路由）。
// ── 场景工作台 W4 补验：运行 ↔ 工作台会话 绑定台账（主进程权威）──
// 同一窗口可以并存多个需求文本完全相同的会话（同文不同 session_id），因此
// 「放弃时按 request_text 比对」不足以判定运行归属。AgentRunStart 若携带
// workbench_session_id，主进程在此登记 run_id → 会话实例的绑定；放弃（以及
// 任何按 run_id 终止的路径）先核对该绑定，错绑一律拒绝，绝不误杀别的会话的运行。
// 台账仅存在于主进程内存（运行本身就是内存态），窗口关闭/进程退出即失效。
const workbenchRunBindings = new Map();
function bindRunToWorkbenchSession({ runId, windowId, workbenchSessionId }) {
  if (!runId || !workbenchSessionId) return null;
  const binding = {
    run_id: String(runId),
    window_id: Number(windowId),
    workbench_session_id: String(workbenchSessionId),
  };
  workbenchRunBindings.set(binding.run_id, binding);
  return binding;
}
function getRunWorkbenchBinding(runId) {
  if (!runId) return null;
  return workbenchRunBindings.get(String(runId)) || null;
}
function releaseRunWorkbenchBinding(runId) {
  if (runId) workbenchRunBindings.delete(String(runId));
}

/**
 * P11 第四轮收口（卡 1）：从**安装权威**重读当前外部能力的身份三元组。
 * 顶层辅助函数必须自带 require——本文件无 'use strict'，命令分支里的局部 require
 * 在模块作用域拿不到（同类缺陷已在本片踩过四次）。
 * 停用 / 更新 / 回滚都会让读出的身份与确认单签发时不同（或缺项）→ 启动 MISMATCH。
 */
function readCurrentExternalCapabilityIdentity(growthDataDir, capabilityIds) {
  const ids = (Array.isArray(capabilityIds) ? capabilityIds : []).map(String)
    .filter((id) => id.startsWith('external.'));
  if (ids.length === 0) return [];
  const catalog = require('./lib/external-skill/external-capability-catalog.cjs');
  const out = [];
  for (const id of ids) {
    const artifact = catalog.readCapabilityArtifact(String(growthDataDir || ''), id);
    if (!artifact) continue; // 停用/未装/字节损坏 → 身份缺项，比对必然失败
    out.push({
      capability_id: id,
      capability_version: String(artifact.record.skill_version),
      artifact_sha256: String(artifact.sha256),
    });
  }
  return out;
}

/**
 * P13 收口（卡 1）：场景写入口对 model 授权做**权威核定**，不信任渲染端提交的快照。
 *
 * 首片的写入口把 `version` 与 `evidence_ids` 原样透传保存，于是客户端可以提交空证据
 * 快照：一条实际有 2 条证据的认识被存成 0 条，plan 阶段「冻结集合 ⊆ 当前集合」的比对
 * 因空集整体跳过，擦掉其中一条证据后这条认识仍能被纳入新预览。
 *
 * 现在的口径：调用方只决定「要授权哪一条认识」（model_id，可带它以为的 version 用于
 * 冲突提示）；版本、授权时刻、证据快照全部由主进程从权威档案重算。任何一条曾经声明过
 * 的支持证据此刻不活体 → 拒绝建立授权（擦除后重新授权同一旧版本也不会恢复资格）。
 *
 * 顶层辅助函数自带 require（本文件无 'use strict'，同类缺陷已踩四次）。
 */
function deriveSceneModelAuthorizations(claimedList) {
  const list = Array.isArray(claimedList) ? claimedList : [];
  if (list.length === 0) return [];
  const bundle = require('./vendor/kernel-main.cjs');
  const scope = require('./lib/scene/scene-run-scope.cjs');
  if (typeof bundle.deriveSceneModelAuthorization !== 'function') {
    throw Object.assign(new Error('个人认识授权核定契约不可用'), { code: 'ERR_SCENE_MODEL_UNAVAILABLE' });
  }
  const store = getDataStorage();
  const lookup = scope.buildSceneModelLookup(store);
  const nowIso = new Date().toISOString();
  const out = [];
  const seen = new Set();
  for (const claimed of list) {
    if (!claimed || typeof claimed !== 'object') continue;
    const modelId = typeof claimed.model_id === 'string' ? claimed.model_id.trim() : '';
    if (!modelId) {
      throw Object.assign(new Error('缺少 model_id'), { code: 'ERR_PAYLOAD' });
    }
    if (seen.has(modelId)) continue;
    const derived = bundle.deriveSceneModelAuthorization(
      {
        model_id: modelId,
        version: claimed.version === undefined || claimed.version === null ? null : Number(claimed.version),
      },
      lookup,
    );
    seen.add(modelId);
    out.push({
      model_id: derived.model_id,
      version: derived.version,
      authorized_at: nowIso,
      evidence_ids: derived.evidence_ids,
    });
  }
  return out;
}

const scenarioConfirmationLedger = new Map();function issueScenarioConfirmation(confirmation) {
  scenarioConfirmationLedger.set(confirmation.confirmation_id, confirmation);
  return confirmation;
}
/**
 * P11 第四轮收口（卡 2）：W4 路径在确认单消费成功之后才真执行外部能力。
 * 与场景路径共用同一个 runner——同一个能力在两条产品路径上必须有同一份实现与同一套证据。
 * 关键顺序：确认单消费（卡 1 已比对当前身份）在前，runner 调用在后——
 * 停用/更新/回滚让旧确认单失效时，这里根本不会被调用（零调用）。
 * 顶层辅助函数自带 require（本文件无 'use strict'，同类缺陷已踩四次）。
 */
function executeW4ExternalCapabilities(growthDataDir, capabilityIds, knowledgeIds) {
  const ids = (Array.isArray(capabilityIds) ? capabilityIds : []).map(String)
    .filter((id) => id.startsWith('external.'));
  if (ids.length === 0) return [];
  const runner = require('./lib/external-skill/external-skill-runner.cjs');
  const store = getDataStorage();
  const texts = [];
  for (const id of (Array.isArray(knowledgeIds) ? knowledgeIds : []).map(String)) {
    const obj = store.getObject(id) ?? null;
    if (!obj) continue;
    if (typeof obj.content === 'string' && obj.content) texts.push(obj.content);
    if (typeof obj.title === 'string' && obj.title) texts.push(obj.title);
  }
  const evidence = [];
  for (const capabilityId of ids) {
    const ran = runner.runExternalCapability({
      growthDataDir: String(growthDataDir || ''),
      capabilityId,
      texts,
    });
    if (!ran.ok) {
      throw Object.assign(new Error(ran.message), { code: ran.code });
    }
    evidence.push(ran.evidence);
  }
  return evidence;
}

/**
 * P4/P10：从一条 question 自身的事件历史里取「曾经记进过枝条的引用」并集（按首次出现顺序）。
 *
 * 为什么必须读事件而不是只读当前字段：撤销/擦除走 `erasure-closure.ts` 的 `uuid-array`
 * 语义——把被擦对象**按成员从 answer_ref_ids 里摘掉**，而且**不给问题补写 updated 事件**
 * （`domain-erasure.ts` 第 ① 步直接改克隆对象，第 ⑤ 步只物化一条不带 ID 的审计事件）。
 * 摘完之后当前字段看起来完全干净，用户会以为「这里本来就少一行」。P13 在 model 的
 * supporting_evidence_ids 上踩过同一类，这里照同一取证路径来。
 *
 * 事件账本里 question 的引用快照出现在三种位置，都要读：
 *   1) created：`{ object: question }`（对象快照嵌在 payload.object）；
 *   2) updated：`{ before, after, changed_fields }`（每次挂引用都会留一条）；
 *   3) 少数路径直接平铺 answer_ref_ids。
 * D3a 之后内联事件账本为空，真正的快照在三层关联体 `getEventTriplesByObject().body.payload`。
 */
function collectEverQuestionRefIds(store, questionId) {
  const ordered = [];
  const seen = new Set();
  const push = (id) => {
    const key = String(id ?? '');
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(key);
  };
  if (!store || typeof store !== 'object') return ordered;
  const payloads = [];
  if (typeof store.getEventsByObject === 'function') {
    try {
      for (const ev of store.getEventsByObject(String(questionId)) || []) {
        const payload = ev && typeof ev === 'object' ? ev.payload : null;
        if (payload && typeof payload === 'object') payloads.push(payload);
      }
    } catch { /* 读不到账本时退化为当前集合，不假装有历史 */ }
  }
  if (typeof store.getEventTriplesByObject === 'function') {
    try {
      for (const triple of store.getEventTriplesByObject(String(questionId)) || []) {
        const payload = triple && triple.body ? triple.body.payload : null;
        if (payload && typeof payload === 'object') payloads.push(payload);
      }
    } catch { /* 同上 */ }
  }
  const absorb = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const list = payload.answer_ref_ids;
    if (Array.isArray(list)) for (const id of list) push(id);
    if (payload.object && typeof payload.object === 'object') absorb(payload.object);
    if (payload.before && typeof payload.before === 'object') absorb(payload.before);
    if (payload.after && typeof payload.after === 'object') absorb(payload.after);
  };
  for (const payload of payloads) absorb(payload);
  return ordered;
}

/**
 * 收集一条判断**曾经引用过**的依据（`supporting_evidence_ids` 的历史并集）。
 *
 * 为什么需要它：擦除闭包把 `insight.supporting_evidence_ids` 也按 `uuid-array`
 * 语义摘成员（`erasure-closure.ts` 的 insight 条目），摘完当前字段里就只剩没被
 * 擦的那几条——而且**不给 insight 补写 updated 事件**（与 P13 踩过的同一类问题）。
 * 所以「这条判断当初依据了什么」只能从它自己的事件历史取。
 *
 * 读的位置与 question 的 `answer_ref_ids` 完全同构（三种 payload 位置 + 三层关联体），
 * 复用同一套 absorb 逻辑，避免两处口径漂移。
 */
function collectEverSupportIds(store, insightId) {
  const ordered = [];
  const seen = new Set();
  const push = (id) => {
    const key = String(id ?? '');
    if (!key || seen.has(key)) return;
    seen.add(key);
    ordered.push(key);
  };
  if (!store || typeof store !== 'object') return ordered;
  const payloads = [];
  if (typeof store.getEventsByObject === 'function') {
    try {
      for (const ev of store.getEventsByObject(String(insightId)) || []) {
        const payload = ev && typeof ev === 'object' ? ev.payload : null;
        if (payload && typeof payload === 'object') payloads.push(payload);
      }
    } catch { /* 读不到账本时退化为当前集合，不假装有历史 */ }
  }
  if (typeof store.getEventTriplesByObject === 'function') {
    try {
      for (const triple of store.getEventTriplesByObject(String(insightId)) || []) {
        const payload = triple && triple.body ? triple.body.payload : null;
        if (payload && typeof payload === 'object') payloads.push(payload);
      }
    } catch { /* 同上 */ }
  }
  const absorb = (payload) => {
    if (!payload || typeof payload !== 'object') return;
    const list = payload.supporting_evidence_ids;
    if (Array.isArray(list)) for (const id of list) push(id);
    if (payload.object && typeof payload.object === 'object') absorb(payload.object);
    if (payload.before && typeof payload.before === 'object') absorb(payload.before);
    if (payload.after && typeof payload.after === 'object') absorb(payload.after);
  };
  for (const payload of payloads) absorb(payload);
  return ordered;
}

function consumeScenarioConfirmation({ confirmationId, requestText, capabilityIds, knowledgeIds, anchor, windowId, sessionId, workbenchSessionId, projectionCommitment, modelRouteCommitment, externalCapabilityIdentity }) {
  const confirmation = scenarioConfirmationLedger.get(String(confirmationId ?? ''));
  if (!confirmation) {
    throw Object.assign(new Error('scenario confirmation not issued by host'), { code: 'ERR_SCENARIO_CONFIRMATION_REQUIRED' });
  }
  const { verifyScenarioConfirmation } = require('./lib/scenario/scenario-recommender.cjs');
  verifyScenarioConfirmation({
    confirmation,
    requestText,
    capabilityIds,
    knowledgeIds,
    anchor,
    windowId,
    sessionId,
    workbenchSessionId,
    projectionCommitment,
    modelRouteCommitment,
    externalCapabilityIdentity,
    now: () => new Date(),
  });
  scenarioConfirmationLedger.delete(confirmation.confirmation_id);
  return confirmation;
}

// 评审 5 轮卡：确认单必须绑定「最终投影承诺」——主进程用与 Broker 完全相同的
// 编译/投影口径（purpose/锚点/最终知识集）重算，签发与消费两侧各自调用本函数，
// 杜绝「确认的是 A、发送的是 B」。
function computeScenarioRunProjection(store, { anchor, selectedIds }) {
  const vendor = require('./vendor/kernel-main.cjs');
  const generation = typeof store.getGeneration === 'function' ? store.getGeneration() : 0;
  const preview = vendor.compileContextPackagePreview(
    'practice_planning',
    { type: String((anchor && anchor.type) ?? ''), id: String((anchor && anchor.id) ?? '') },
    Array.isArray(selectedIds) ? selectedIds.map(String) : [],
    (id) => store.getObject(id) ?? null,
    generation,
  );
  const { buildKnowledgeProjection } = require('./lib/agent/knowledge-projection.cjs');
  const requestedIds = [...new Set([preview.anchor.id, ...preview.selected_items.map((item) => item.object_id)])];
  const projection = buildKnowledgeProjection({ store, purpose: 'practice_planning', preview, deliveredIds: requestedIds });
  return { preview, projection, projectionCommitment: projection.commitment, requestedIds, generation };
}

// ── P2-2：长期场景实例 · 运行归属台账与运行前复核 ──
// 运行摘要落盘时必须以「本次运行实际所属的实例」为准，而不是 renderer 自报的实例 ID；
// 因此 AgentRunStart 成功启动后在此登记 run_id → {instance_id, summary_id}，
// 终态回调（Broker onRunFinished）只按本台账结算，未登记的运行不写任何摘要。
// 台账仅存在于主进程内存（运行本身就是内存态），窗口关闭/进程退出即失效。
const sceneCapabilityRegistryModule = require('./lib/scene/scene-capability-registry.cjs');
// P2-2 定向收口（第 1 项）：实例授权对「实际外发」的约束判据（纯读）。
const sceneRunScopeModule = require('./lib/scene/scene-run-scope.cjs');
// P2-2 三次收口（第 1 项）：归属台账 + 归属判定下沉成模块。
// 台账有上限（不能无限增长），但「淘汰」不等于「归属失效」——判定会同时看
// Broker 运行记录里的归属（寿命与运行可读性一致），台账只是补充来源。
const sceneRunBindingsModule = require('./lib/scene/scene-run-bindings.cjs');
// P2-2 四次收口：场景预览依据台账（短期、一次性、绑定实例/配置修订/窗口/会话/送达范围）。
const scenePreviewLedgerModule = require('./lib/scene/scene-preview-ledger.cjs');
const scenePreviewLedger = scenePreviewLedgerModule.createScenePreviewLedger();
// P5 第三轮收口：能力证据导出预览凭据（短期、一次性、绑定窗口/会话/集合修订/内容身份，
// 并把**渲染好的整段文本**存在凭据里——确认写入时原样写它，字节必然与预览一致）。
const evidenceExportLedgerModule = require('./lib/evidence/evidence-export-ledger.cjs');
const evidenceExportLedger = evidenceExportLedgerModule.createEvidenceExportLedger();
// P11：外部 Skill 取回件台账（进程内、30 分钟 TTL、容量 20）。
// 未安装的取回件不进 growth-data——否则「装了没有」会有两个真相。
const externalSkillIntakeModule = require('./lib/external-skill/external-skill-intake.cjs');
const externalSkillIntake = externalSkillIntakeModule.createIntake();
// 台账上限默认 500。测试需要一个能真正触发淘汰的小上限（真机边界证明「淘汰后
// 归属仍可证实、别人仍读不到」），所以留一个显式环境变量钩子；不设则用默认值。
const sceneRunBindings = sceneRunBindingsModule.createSceneRunBindings({
  max: Number(process.env.GP_SCENE_RUN_BINDINGS_MAX) || undefined,
});
const SCENE_RUN_BINDINGS_MAX = sceneRunBindings.max;
function bindRunToSceneInstance({ runId, windowId, instanceId, summaryId }) {
  return sceneRunBindings.bind({ runId, windowId, instanceId, summaryId });
}
function getRunSceneBinding(runId) {
  return sceneRunBindings.get(runId);
}
function releaseRunSceneBinding(runId) {
  sceneRunBindings.release(runId);
}
/** 结算后不释放归属：把条目标记为终态，读取/取消仍按原归属核验。 */
function markRunSceneBindingTerminal(runId) {
  sceneRunBindings.markTerminal(runId);
}

/**
 * P2-2 三次收口（第 1 项）：场景运行的归属判定（读取状态与取消共用）。
 *
 * 取证顺序：Broker 运行记录里的归属优先（它与「这条运行还能不能被读到」同寿命），
 * 台账兜底（覆盖结算前后、并记录启动窗口）。两边都在且不一致时按拒绝处理。
 * 未登记场景归属的运行（普通思辨 / W4 工作台）返回 sceneOwned:false，调用方按既有合同走。
 */
function resolveSceneOwnershipForRun({ webContentsId, runId, claimedInstanceId, action }) {
  const ledgerBinding = getRunSceneBinding(runId);
  let brokerOwnership = null;
  try {
    // 惰性 require：Broker 运行时只在这里按需取用（本函数在模块顶层，不能依赖
    // 命令分支内的局部 require；否则取不到 Broker 记录，归属会退化成「不可证实」
    // 而被当作无场景归属放行——三次收口边界反例正是这样漏过去的）。
    const { getAgentRunBroker: getBrokerForOwnership } = require('./lib/agent/agent-run-runtime.cjs');
    const state = getBrokerForOwnership(getDataStorage).getRunState({ webContentsId, runId });
    brokerOwnership = state && state.scene_ownership ? state.scene_ownership : null;
  } catch (err) {
    // 运行不存在（记录已被清理）或窗口不可信：交给台账与后续 Broker 调用给出结论。
    // 但**归属取证失败不等于「无归属」**——下面判定里台账缺席时会按不可证实拒绝。
    console.error('[scene] 归属取证失败（按台账兜底）: %s', (err && err.message) || String(err));
    brokerOwnership = null;
  }
  return sceneRunBindingsModule.resolveSceneRunOwnership({
    ledgerBinding,
    brokerOwnership,
    windowId: webContentsId,
    claimedInstanceId,
    action,
  });
}

/**
 * 终态先到的兜底：极快的运行（确定性双）可能在主进程登记归属之前就已结算。
 * 未登记的终态记录先暂存在这里，登记完成后立刻补结算——两个方向都不丢摘要。
 */
const scenePendingTerminals = new Map();

/**
 * P2-2 定向收口（第 3 项）：把 Broker 回执压成**可落盘的脱敏视图**。
 * 只保留状态、时间、范围与终态依据——正文、模型提示、密钥、候选内容一律不进历史索引。
 * 回执缺失（Broker 未产出）时返回 null，界面如实显示「回执不可用」。
 */
function receiptViewOf(receipt) {
  if (!receipt || typeof receipt !== 'object') return null;
  const steps = receipt.steps && typeof receipt.steps === 'object' ? receipt.steps : {};
  const candidates = receipt.candidates && typeof receipt.candidates === 'object' ? receipt.candidates : {};
  const permissions = receipt.permissions && typeof receipt.permissions === 'object' ? receipt.permissions : {};
  const context = receipt.context && typeof receipt.context === 'object' ? receipt.context : {};
  const count = (value) => (Number.isFinite(Number(value)) && Number(value) >= 0 ? Math.trunc(Number(value)) : 0);
  return {
    status: String(receipt.status || 'failed'),
    started_at: String(receipt.started_at || ''),
    finished_at: String(receipt.finished_at || ''),
    duration_ms: count(receipt.duration_ms),
    model_mode: String(receipt.model_mode || 'deterministic_gateway_double'),
    engine_verified: receipt.engine_verified === true,
    worker_pid: Number.isFinite(Number(receipt.worker_pid)) ? Number(receipt.worker_pid) : null,
    steps: {
      provider_requests: count(steps.provider_requests),
      tool_calls: count(steps.tool_calls),
    },
    candidates: {
      emitted: count(candidates.emitted),
      accepted: count(candidates.accepted),
      rejected: count(candidates.rejected),
    },
    permissions: {
      requested: count(permissions.requested),
      denied: count(permissions.denied),
      consumed: count(permissions.consumed),
    },
    context: {
      anchor_id: context.anchor_id ? String(context.anchor_id) : null,
      generation: Number.isFinite(Number(context.generation)) ? Number(context.generation) : 0,
      selection_commitment: context.selection_commitment ? String(context.selection_commitment) : null,
      delivered_count: count(context.delivered_count),
      blocked_count: count(context.blocked_count),
    },
    temp_dir_cleaned: receipt.temp_dir_cleaned === true,
    error_code: receipt.error_code ? String(receipt.error_code) : null,
  };
}

/**
 * 把一条已结算的运行写进运行摘要（单写队列内）。
 * status 只接受 Broker 的四态；steps 取运行聚合步数；回执在场才记 receipt_id。
 */
function settleSceneRunSummary({ binding, record }) {
  const dir = path.join(app.getPath('userData'), 'growth-data');
  const Si = require('./lib/scene/scene-instances.cjs');
  const finishedAt = record.finishedAt || new Date().toISOString();
  const status = ['completed', 'stopped', 'cancelled', 'failed'].includes(record.status)
    ? record.status
    : 'failed';
  const stepsObj = record.steps && typeof record.steps === 'object' ? record.steps : {};
  const steps = (Number(stepsObj.provider_requests) || 0) + (Number(stepsObj.tool_calls) || 0);
  const receiptView = receiptViewOf(record.receipt);
  return enqueue(() => {
    try {
      Si.finishRunSummary(dir, {
        summary_id: binding.summary_id,
        status,
        ended_at: finishedAt,
        steps,
        receipt_available: !!record.receipt,
        // 回执本体在 Broker 侧按 run_id 取回；这里如实记 run_id 作为可查凭据。
        receipt_id: record.receipt ? String(record.runId) : null,
        // 定向收口（第 3 项）：脱敏回执视图随摘要落盘——重启后 Broker 已无内存记录，
        // 历史仍能打开详情（且与摘要一一对应）。
        receipt_view: receiptView,
        error_code: record.errorCode || null,
        note: null,
      });
    } catch (err) {
      console.error(
        '[scene] 运行摘要结算失败（保持 running，下次启动按中断处理）: %s',
        (err && err.message) || String(err),
      );
    } finally {
      // 二次收口（第 1 项）：结算后**不**丢弃归属——终态运行仍需按原实例核验读取，
      // 否则同窗口的另一个实例就能读到它的终态（真机反例）。
      markRunSceneBindingTerminal(record.runId);
    }
  });
}

/** Broker 终态回调：只按主进程归属台账结算，未归属的运行不写任何摘要。 */
function handleAgentRunFinished(record) {
  try {
    const runId = record && record.runId;
    const binding = getRunSceneBinding(runId);
    if (!binding) {
      // 归属尚未登记（登记在 startRun 之后）：暂存，登记完成后补结算。
      if (runId) scenePendingTerminals.set(String(runId), record);
      return;
    }
    void settleSceneRunSummary({ binding, record });
  } catch (err) {
    console.error('[scene] 运行终态回调失败: %s', (err && err.message) || String(err));
  }
}

/**
 * P2-2 运行前复核（P11 能力版本 / P12 资料授权）——只读，零写入。
 * - 能力：实例登记的能力必须在当前注册中心存在、未停用，且版本与绑定一致（漂移即拒）；
 * - 资料：实例登记的每份文档必须仍 active，且内容摘要与授权时记录一致（漂移即拒）。
 * 返回 {ok:true, scope_check:{capabilities,materials}} 或 {ok:false, code, message}。
 * 能力注册中心按场景层同一口径装配（OpenMAIC / World Cabin / 内置能力），
 * 因此「界面看到可用」与「进入时核验」用的是同一份 Manifest。
 */
function buildSceneCapabilityRegistry(bundle) {
  // 装配下沉到 electron/lib/scene/scene-capability-registry.cjs：复核与能力目录共用同一份，
  // 且**不登记运行自身能力**（pi-deliberation 由 Broker 无条件预检，不是可绑定能力）。
  // P11：带上 growth-data 目录，让已安装的外部 Skill 也进入同一份装配——
  // 否则「外部能力装好了」与「场景里绑不上」会同时成立。
  return sceneCapabilityRegistryModule.createSceneCapabilityRegistry(bundle, {
    growthDataDir: path.join(app.getPath('userData'), 'growth-data'),
  });
}

function precheckSceneInstanceScope(bundle, instance) {
  const registry = buildSceneCapabilityRegistry(bundle);
  const capabilityResults = [];
  for (const binding of instance.capability_bindings || []) {
    const manifest = registry.get(binding.capability_id);
    if (!manifest) {
      return {
        ok: false,
        code: 'ERR_SCENE_CAPABILITY_UNAVAILABLE',
        message: `能力「${binding.capability_id}」未在当前注册中心登记，无法进入（请移除或重新绑定该能力）`,
      };
    }
    if (manifest.status === 'disabled') {
      return {
        ok: false,
        code: 'ERR_SCENE_CAPABILITY_DISABLED',
        message: `能力「${binding.capability_id}」已停用，无法进入（请在能力管理中恢复或移除绑定）`,
      };
    }
    if (String(manifest.version) !== String(binding.capability_version)) {
      return {
        ok: false,
        code: 'ERR_SCENE_CAPABILITY_VERSION_DRIFT',
        message: `能力「${binding.capability_id}」版本已从 ${binding.capability_version} 变为 ${String(manifest.version)}，请重新确认绑定后再进入`,
      };
    }
    capabilityResults.push({
      capability_id: binding.capability_id,
      capability_version: binding.capability_version,
      status: 'ok',
    });
  }
  const store = getDataStorage();
  const materialResults = [];
  for (const auth of instance.material_authorizations || []) {
    try {
      // expectedDigest 为空（旧档/手工授权）时只核验来源仍可读与登记摘要一致。
      bundle.assertKnowledgeSourceLive(
        (id) => store.getObject(id) ?? null,
        auth.document_id,
        auth.source_digest || undefined,
      );
    } catch (err) {
      return {
        ok: false,
        code: (err && err.code) || 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE',
        message: `资料「${auth.document_id}」已不可用（${(err && err.message) || '来源已变更或失效'}），请重新授权资料后再进入`,
      };
    }
    materialResults.push({ document_id: auth.document_id, status: 'ok' });
  }
  return {
    ok: true,
    scope_check: {
      checked_at: new Date().toISOString(),
      capabilities: capabilityResults,
      materials: materialResults,
    },
  };
}

// ELECTRON_MODE=prod 强制加载本地构建文件
const isProd = app.isPackaged || process.env.ELECTRON_MODE === 'prod';
const isDev = !isProd;

// ─── 存储模式（M3：主进程权威，一次会话固定；renderer 只能从 StorageSession 读取）───
// 决定来源：①启动参数 --gp-storage-mode=file（E2E/实验）；②D2 后由 MigrationLedger.cutover_state；
// 默认 'legacy'（正式自用数据仍走 localStorage 权威路径）。gp:flags 不参与后端选择。
// renderer 没有任何切换通道；preload 不暴露 setStorageMode。
// fail-closed 规则（评审 P0-1 修正版）：①开发/E2E：显式参数 + 隔离 userData → file；
// ②正式应用：MigrationLedger.cutover_state=complete → file（D2 前恒 false）；
// ③其余（打包版误带参数/有 legacy 数据未迁移）→ 保持 legacy，参数被忽略——
// 绝不让用户进入空文件空间冒充"数据全没了"。

// 必须在 app.setPath('userData', ...) 覆盖之前取正式默认目录，作为"是否正式目录"的比对基线
const DEFAULT_USER_DATA = app.getPath('userData');
const argvFile = process.argv.find((a) => a.startsWith('--gp-storage-mode='));
const argvUd = process.argv.find((a) => a.startsWith('--gp-user-data='));
const argvUdValue = argvUd ? argvUd.split('=').slice(1).join('=') : null;
// E2E 隔离：--gp-user-data=<dir> 把 userData 指到测试临时目录，禁止测试触碰正式用户数据。
// 必须在 STORAGE_SESSION 之前生效：cutover 完成探测要读的就是这个目录下的侧车台账与凭证。
if (argvUdValue && path.isAbsolute(argvUdValue)) {
  app.setPath('userData', argvUdValue);
  console.log('[Electron] 测试 userData:', argvUdValue);
}

// B 包·备份恢复：三段分离（只读预检 → 明确确认 → 冷启动两侧一起落地）。
// 关键约束：
//   ① 预检零写入——不生成 pending、不改任何业务值；用户取消后重启仍是最新状态。
//   ② 恢复不是「先写一半」：正式档案先进 restore-staging，renderer 覆盖层在应用启动
//      的第一段脚本里写入并逐键回读校验；两侧都成功才 swap 成正式目录，
//      任一侧失败则两侧都回到恢复前状态。
//   ③ 受管键是显式白名单（BACKUP_OVERLAY_KEYS）：备份里没有的受管键会被删掉
//      （备份后新增的排期不会残留），范围外的键（缓存、密钥、旧会话）一律不碰。
const PENDING_RESTORE_FILE = 'gp-pending-restore.json';
const RESTORE_STATE_FILE = 'gp-restore-state.json';
const LAST_RESTORE_FILE = 'gp-last-restore.json';
const BACKUP_INSPECTION_TTL_MS = 10 * 60 * 1000;
const BACKUP_OVERLAY_KEYS = [
  { key: 'gp:action-schedule-v1', label: '行动排期与已结算耗时', group: '时间' },
  { key: 'gp:action-estimate-hint-v1', label: '下一次的参考时长', group: '时间' },
  { key: 'gp:p7-recall-settings', label: '经验召回设置', group: '召回' },
  { key: 'gp:scene-reminders-v1', label: '场景周期提醒', group: '提醒' },
  { key: 'gp:appearance', label: '外观设置', group: '外观' },
  { key: 'gp:dark', label: '深色模式（旧键）', group: '外观' },
  { key: 'gp:model-config', label: '模型配置（不含密钥）', group: '模型' },
];
const BACKUP_OVERLAY_KEY_SET = new Set(BACKUP_OVERLAY_KEYS.map((k) => k.key));
const BACKUP_EXCLUDED = [
  { group: 'API 密钥', reason: '只在本机加密保存，从不进入备份' },
  { group: '旧版本地会话缓存', reason: 'gp:chat-threads / gp:conversation / gp:drafts / gp:raw-materials / gp:proposals' },
  { group: '运行期缓存与内部台账', reason: '事件账本、迁移台账、视图缓存、列表展开状态等' },
];
const BACKUP_SECRET_FIELDS = ['deepseekApiKey', 'apiKey', 'api_key', 'token', 'secret', 'accessToken', 'refreshToken'];
const backupInspections = new Map();

function verifyBackupFiles(files) {
  for (const item of files) {
    const digest = crypto.createHash('sha256').update(Buffer.from(item.text, 'utf8')).digest('hex');
    if (digest !== item.sha256) return item.path;
  }
  return null;
}

/** 模型配置里可能残留旧版明文密钥：导出与恢复都剔除，绝不把密钥写进备份。 */
function sanitizeModelConfigText(text) {
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_) { return { value: null, reason: '不是合法 JSON' }; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { value: null, reason: '结构不合法' };
  const clean = { ...parsed };
  for (const field of BACKUP_SECRET_FIELDS) delete clean[field];
  return { value: JSON.stringify(clean), reason: null };
}

/**
 * 只保留显式受管键；模型配置剔除密钥字段。返回 { values, dropped }。
 * dropped 会如实展示给用户（例如旧版明文密钥被剔除），不宣称「完整包含」。
 */
function sanitizeOverlay(input) {
  const values = {};
  const dropped = [];
  if (!input || typeof input !== 'object') return { values, dropped };
  let total = 0;
  for (const [key, raw] of Object.entries(input)) {
    if (!BACKUP_OVERLAY_KEY_SET.has(key)) continue;
    if (typeof raw !== 'string') { dropped.push({ key, reason: '不是字符串' }); continue; }
    if (raw.length > 4 * 1024 * 1024) { dropped.push({ key, reason: '超过 4 MB' }); continue; }
    let value = raw;
    if (key === 'gp:model-config') {
      const cleaned = sanitizeModelConfigText(raw);
      if (cleaned.reason) { dropped.push({ key, reason: cleaned.reason }); continue; }
      value = cleaned.value;
      if (value !== raw) dropped.push({ key, reason: '已剔除明文密钥字段' });
    }
    total += value.length;
    if (total > 24 * 1024 * 1024) { dropped.push({ key, reason: '覆盖层总量超过 24 MB' }); continue; }
    values[key] = value;
  }
  return { values, dropped };
}

function overlaySummary(values) {
  return BACKUP_OVERLAY_KEYS.map((meta) => ({
    key: meta.key,
    label: meta.label,
    group: meta.group,
    present: Object.prototype.hasOwnProperty.call(values || {}, meta.key),
    bytes: Object.prototype.hasOwnProperty.call(values || {}, meta.key) ? Buffer.byteLength(values[meta.key], 'utf8') : 0,
  }));
}

/**
 * B 包备份/恢复写盘原语（与 mdExportFs 同范式：按「模块+函数名」登记进
 * persistence-write-classifier 的 PRIMITIVE_WRAPPERS 豁免表）。
 * 用途：①用户通过原生对话框选定的外部备份文件；②userData 下的待恢复暂存；
 * ③冷启动时把备份写进 restore-staging、提交时 swap、失败时丢弃。
 * 运行期没有任何调用点（只在预检确认与下次启动时执行）。
 */
function backupFs(op, args) {
  if (op === 'write-external' || op === 'stage') {
    fs.writeFileSync(args.target, args.text, 'utf8');
    return;
  }
  if (op === 'invalidate') {
    fs.renameSync(args.pendingPath, args.pendingPath + '.invalid');
    return;
  }
  if (op === 'stage-dir') {
    fs.rmSync(args.stagingDir, { recursive: true, force: true });
    fs.mkdirSync(args.stagingDir, { recursive: true });
    for (const item of args.files) {
      const target = path.join(args.stagingDir, item.path);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, item.text, 'utf8');
    }
    return;
  }
  if (op === 'discard-dir') {
    fs.rmSync(args.dir, { recursive: true, force: true });
    return;
  }
  if (op === 'apply') {
    if (fs.existsSync(args.dir)) fs.renameSync(args.dir, args.backupDir);
    try {
      fs.renameSync(args.stagingDir, args.dir);
    } catch (err) {
      if (args.backupDir && fs.existsSync(args.backupDir)) fs.renameSync(args.backupDir, args.dir);
      throw err;
    }
    return;
  }
  if (op === 'record') {
    fs.writeFileSync(args.target, JSON.stringify(args.record), 'utf8');
    return;
  }
  if (op === 'swap-back') {
    // 回退「已切但未确认」的恢复：当前目录改名留档，再把恢复前目录换回来
    if (fs.existsSync(args.dir)) {
      fs.renameSync(args.dir, args.dir + '.restore-unconfirmed-' + Date.now());
    }
    if (args.previousBackup && fs.existsSync(args.previousBackup)) {
      fs.renameSync(args.previousBackup, args.dir);
    }
    return;
  }
  if (op === 'clear') {
    for (const file of args.files || []) {
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (_) { /* 已不存在即视为清理完成 */ }
    }
    return;
  }
  throw new Error('backupFs 未知操作');
}

/**
 * 上次启动在「档案已切、覆盖层还没确认」时中断：退回恢复前档案。
 * 宁可这次恢复没发生，也不留下「档案是旧的、排期是新的」的半截状态。
 */
function rollbackAppliedRestore(state, userData, reason) {
  const recordPath = path.join(userData, LAST_RESTORE_FILE);
  try {
    backupFs('swap-back', { dir: state.dir, previousBackup: state.previous_backup });
  } catch (e) {
    console.error('[backup] 回退恢复前档案失败: %s', (e && e.message) || String(e));
  }
  backupFs('record', {
    target: recordPath,
    record: {
      schema: 'gp-last-restore-v2',
      ok: false,
      reason,
      applied_at: new Date().toISOString(),
      backup_created_at: state.backup_created_at || null,
      rolled_back: true,
      restored_files: 0,
    },
  });
  backupFs('clear', { files: [state.pending_path, state.state_path] });
}

/**
 * 启动时把 pending 恢复落地：先写 staging，再在存储会话初始化之前完成目录切换。
 * 顺序很重要——内核在 STORAGE_SESSION 之后立刻读 growth-data，如果等 renderer 再切，
 * 本次启动读到的仍是旧档案（正是补交卡指出的「两边不同版本」）。
 * 因此：档案先切（旧目录留底），覆盖层由 renderer 第一段脚本写入并回读；
 * 覆盖层失败或启动中断都会把旧目录换回来，两侧始终同一版本。
 */
function preparePendingRestore(userData) {
  const pendingPath = path.join(userData, PENDING_RESTORE_FILE);
  const statePath = path.join(userData, RESTORE_STATE_FILE);
  const dir = path.join(userData, 'growth-data');
  const existing = readRestoreState(userData);
  if (existing && existing.phase === 'applied') {
    rollbackAppliedRestore(existing, userData, 'interrupted_before_overlay');
  }
  if (!fs.existsSync(pendingPath)) return null;
  let bundle = null;
  try { bundle = JSON.parse(fs.readFileSync(pendingPath, 'utf8')); } catch (_) { bundle = null; }
  if (!bundle || bundle.schema !== 'gp-backup-v1-staged' || !Array.isArray(bundle.growth_data_files)) {
    backupFs('invalidate', { pendingPath });
    backupFs('record', {
      target: path.join(userData, LAST_RESTORE_FILE),
      record: { schema: 'gp-last-restore-v2', ok: false, reason: 'staged_format', applied_at: new Date().toISOString() },
    });
    return null;
  }
  const bad = verifyBackupFiles(bundle.growth_data_files);
  if (bad) {
    backupFs('invalidate', { pendingPath });
    backupFs('record', {
      target: path.join(userData, LAST_RESTORE_FILE),
      record: { schema: 'gp-last-restore-v2', ok: false, reason: 'staged_corrupt', detail: bad, applied_at: new Date().toISOString() },
    });
    return null;
  }
  const stagedAt = bundle.staged_at || new Date().toISOString();
  const stagingDir = dir + '.restore-staging-' + Date.now();
  const backupDir = dir + '.before-restore-' + Date.now();
  backupFs('stage-dir', { stagingDir, files: bundle.growth_data_files });
  const previousBackup = fs.existsSync(dir) ? backupDir : null;
  try {
    backupFs('apply', { dir, stagingDir, backupDir });
  } catch (err) {
    try { backupFs('discard-dir', { dir: stagingDir }); } catch (_) { /* 丢弃失败也要记录 */ }
    backupFs('record', {
      target: path.join(userData, LAST_RESTORE_FILE),
      record: {
        schema: 'gp-last-restore-v2', ok: false, reason: 'swap_failed',
        detail: String((err && err.message) || err), applied_at: new Date().toISOString(), rolled_back: true, restored_files: 0,
      },
    });
    backupFs('clear', { files: [pendingPath] });
    return null;
  }
  const state = {
    schema: 'gp-restore-state-v1',
    phase: 'applied',
    staged_at: stagedAt,
    applied_at: new Date().toISOString(),
    backup_created_at: bundle.created_at || null,
    dir,
    staging_dir: stagingDir,
    previous_backup: previousBackup,
    pending_path: pendingPath,
    state_path: statePath,
    overlay: sanitizeOverlay(bundle.renderer_storage).values,
    previous_overlay: sanitizeOverlay(bundle.previous_renderer_storage).values,
    files: bundle.growth_data_files.length,
    managed_keys: BACKUP_OVERLAY_KEYS.map((k) => k.key),
  };
  backupFs('stage', { target: statePath, text: JSON.stringify(state) });
  return state;
}

function readRestoreState(userData) {
  try {
    const p = path.join(userData, RESTORE_STATE_FILE);
    if (!fs.existsSync(p)) return null;
    const state = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!state || state.schema !== 'gp-restore-state-v1') return null;
    return state;
  } catch (_) { return null; }
}

const RESTORE_ON_STARTUP = (() => {
  try { return preparePendingRestore(app.getPath('userData')); }
  catch (e) {
    console.error('[backup] 启动预置恢复失败: %s', (e && e.message) || String(e));
    return { ok: false, reason: 'threw' };
  }
})();

// renderer 启动第一段脚本用这两个通道：①拿待落地计划；②确认覆盖层已写好或回退。
ipcMain.handle('gp:data:restore-boot-plan', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  const state = readRestoreState(app.getPath('userData'));
  if (!state || state.phase !== 'applied') return { ok: true, pending: false };
  return {
    ok: true,
    pending: true,
    overlay: state.overlay || {},
    previous_overlay: state.previous_overlay || {},
    managed_keys: state.managed_keys || BACKUP_OVERLAY_KEYS.map((k) => k.key),
    applied_at: state.applied_at,
    backup_created_at: state.backup_created_at,
    files: state.files,
  };
});

ipcMain.handle('gp:data:restore-boot-commit', async (e, arg) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  const userData = app.getPath('userData');
  const state = readRestoreState(userData);
  if (!state || state.phase !== 'applied') return { ok: false, code: 'ERR_RESTORE_NOT_PENDING' };
  const recordPath = path.join(userData, LAST_RESTORE_FILE);
  const overlayOk = !!(arg && arg.ok === true);
  const simulateFail = process.env.GP_TEST_RESTORE_SWAP_FAIL === '1';
  if (!overlayOk || simulateFail) {
    rollbackAppliedRestore(state, userData, simulateFail && overlayOk ? 'swap_failed' : 'overlay_write_failed');
    // 本次进程已按备份档案建好读模型；回退只在磁盘上完成，必须重启才能让两侧一致。
    setTimeout(() => {
      if (process.env.GP_TEST_NO_RELAUNCH !== '1') {
        try { app.relaunch(); } catch (_) { /* 重启失败也要退出，避免带着旧读模型继续跑 */ }
      }
      app.exit(0);
    }, 120);
    return { ok: false, code: 'ERR_RESTORE_ROLLED_BACK', previous_overlay: state.previous_overlay || {}, restart_required: true };
  }
  backupFs('record', {
    target: recordPath,
    record: {
      schema: 'gp-last-restore-v2',
      ok: true,
      applied_at: new Date().toISOString(),
      backup_created_at: state.backup_created_at,
      restored_files: state.files,
      overlay_keys: Object.keys(state.overlay || {}),
      previous_backup: state.previous_backup || null,
    },
  });
  backupFs('clear', { files: [state.pending_path, state.state_path] });
  return { ok: true, restored_files: state.files, previous_backup: state.previous_backup || null };
});
// D2·M1：上次已提交切换但 final 还没落位 —— 必须在决定存储模式之前同步落位。
// bootstrapAfterRestart 做三证校验 + materializeFinal + 台账推进 cutover_verified；
// 成功则本次启动即可进入 file（cutover-complete），用户只需重启一次。
const CUTOVER_STARTUP = (() => {
  try {
    if (!migrationOrchestrator.needsCutoverFinalize(app.getPath('userData'))) return null;
    return migrationOrchestrator.finalizeCutoverOnStartup(app.getPath('userData'), new Date().toISOString());
  } catch (e) {
    return { status: 'recovery', mismatches: ['finalize_threw:' + ((e && e.code) || 'unknown')] };
  }
})();
// D2·M1：迁移是否已完成 = 启动时求值的一次性快照（不是常量）。
// 纯磁盘同步探测：侧车台账阶段 ∈ {cutover_verified, legacy_retention, completed}
// 且 growth-data 里的 CutoverManifest 校验通过且 migration_id 一致；任何异常一律 false。
// 早于 app.whenReady() 求值，因此不能依赖任何 storage 实例。
const MIGRATION_COMPLETE = (() => {
  try {
    return migrationOrchestrator.probeCutoverComplete(app.getPath('userData')) === true;
  } catch (e) {
    console.warn('[storage] cutover 完成探测失败，按未迁移处理：%s', (e && e.code) || e);
    return false;
  }
})();
// 落位失败（三证不一致/无法 materialize）时进入恢复态：本次不启用任何数据源，报错退出。
const CUTOVER_FINALIZE_PENDING = !!(CUTOVER_STARTUP && CUTOVER_STARTUP.status !== 'file_session');
// StorageSession：主进程启动一次性冻结，运行期不可变；renderer 只能读投影、无任何切换通道。
const STORAGE_SESSION = Object.freeze(resolveStorageSession({
  isPackaged: app.isPackaged,
  paramFile: !!argvFile && argvFile.split('=').slice(1).join('=') === 'file',
  requestedUserData: argvUdValue,
  defaultUserData: DEFAULT_USER_DATA,
  tmpDir: os.tmpdir(),
  migrationComplete: MIGRATION_COMPLETE,
}));
if (STORAGE_SESSION.mode === 'legacy' && argvFile) {
  console.warn('[storage] 拒绝 --gp-storage-mode=file（%s）：D2 cutover 前仅允许测试构建+临时目录隔离 userData；保持 legacy', STORAGE_SESSION.reason);
}
// 试用确认：启动即打印解析后的存储模式，便于核对是否真的进入 file 可写模式（而非 legacy）
console.log('[storage] mode=%s fileWritable=%s reason=%s userData=%s',
  STORAGE_SESSION.mode, STORAGE_SESSION.fileWritable, STORAGE_SESSION.reason,
  argvUdValue || '(default)');
const STORAGE_MODE = STORAGE_SESSION.mode;
/** 统一前置门：非 file 可写会话一律拒绝文件权威读写，禁止惰性创建影子文件事实源（评审 P0） */
function requireFileWritable() {
  if (!STORAGE_SESSION.fileWritable) {
    const err = new Error('当前存储模式尚未迁移到文件后端（' + STORAGE_SESSION.reason + '）');
    err.code = 'ERR_NOT_MIGRATED';
    throw err;
  }
}

// E2E 隔离：--gp-user-data=<dir> 已在 STORAGE_SESSION 之前处理（cutover 探测要读同一目录），此处不再重复。

/** @type {BrowserWindow | null} */
let mainWindow = null;

// ─── 密钥库（M0.5）─────────────────────────────────────────
// gp-keys.bin: { deepseek: <safeStorage 加密的 base64>, endpoints: [https 端点] }，位于 userData 内
const keysFile = () => path.join(app.getPath('userData'), 'gp-keys.bin');

// 默认放行的 OpenAI 兼容端点（非密文；用户自定义端点由渲染进程经白名单 IPC 登记）
const DEFAULT_ENDPOINTS = ['https://api.deepseek.com'];

function readKeyStore() {
  try {
    if (!fs.existsSync(keysFile())) return {};
    return JSON.parse(fs.readFileSync(keysFile(), 'utf-8'));
  } catch {
    return {};
  }
}

function writeKeyStore(store) {
  // D3b-6-5b-2 hardening-2：经 PersistenceGate 原子写入口（authoritative_business_content 组：
  // 主进程密钥库属业务存储，非擦除制品也非缓存四类）
  Gate.getDefaultPersistenceGate().writeAtomic(
    Gate.getTarget('authoritative_business_content'), keysFile(), JSON.stringify(store),
  );
}

/** 白名单校验：只接受本应用窗口的调用方 */
function isTrustedSender(e) {
  return mainWindow !== null && e.sender === mainWindow.webContents;
}

// ─── M3·D1 主进程单写者（文件事实源 + 串行队列 + 持久化回执）─────────────
// 第一条权威命令：appendGovernanceEvent。渲染端只发命令，主进程是唯一写入者。
let dataStorage = null;
let dataChain = Promise.resolve();
// D3a-3-4 启动激活门：构造任何业务存储前先跑激活决策树（maintenance/recovery 一律拒绝业务读写）
const activationBootstrap = require('./lib/migration/activation-bootstrap.cjs');
// D2 cutover 只读仪表盘（M0）：只读凭证/台账/目标状态，不写盘、不构造业务存储
const migrationController = require('./lib/migration/migration-controller.cjs');
let activationGate = null;
function runActivationBootstrap() {
  if (activationGate) return activationGate;
  const gateDir = path.join(app.getPath('userData'), 'growth-data');
  try {
    activationGate = activationBootstrap.bootstrapActivation(gateDir);
  } catch (e) {
    activationGate = { action: 'recovery_required', mismatches: ['bootstrap_threw:' + ((e && e.code) || 'unknown')] };
  }
  return activationGate;
}
function assertBusinessStorageAllowed() {
  const r = runActivationBootstrap();
  if (r.action === 'no_activation' || r.action === 'activated') return r;
  const err = new Error('激活处于 ' + r.action + ' 状态，业务存储关闭 ' + (r.reason || JSON.stringify(r.mismatches || [])));
  err.code = (r.action === 'activation_prepared' || r.action === 'maintenance')
    ? 'ERR_ACTIVATION_MAINTENANCE' : 'ERR_ACTIVATION_RECOVERY_REQUIRED';
  throw err;
}

function getDataStorage() {
  if (!dataStorage) {
    const bundle = require('./vendor/kernel-main.cjs');
    const dir = path.join(app.getPath('userData'), 'growth-data');
    assertBusinessStorageAllowed();
    dataStorage = new bundle.JsonFileStorage(dir);
    // P0-1：file 会话在业务存储构造后立即绑定擦除能力登记处并运行启动分类，
    // 让持久维护门在任何普通数据端口可达前安装（不依赖设置页被打开）。
    if (STORAGE_SESSION.fileWritable) {
      dataStorage.bindErasureCapabilityRegistry(getErasureRegistry());
      ensureErasureBootstrap();
    }
  }
  return dataStorage;
}

// ─── D3b-5 进程级擦除门（P0-1 启动门）────────────────────────
// 业务存储构造时即绑定 registry 并运行 erasureBootstrap：磁盘有 journal 时
// bootstrap 会 adoptPersistent 安装持久门；此后任何普通业务写入口都必须在
// enqueue 前调用 assertErasureIdleForBusiness()（见各 handler）。
let erasureGate = null;
let erasureRegistry = null;
let erasureBoot = null;

function getErasureGate() {
  if (!STORAGE_SESSION.fileWritable) return null;
  if (!erasureGate) {
    const Maintenance = require('./lib/erasure/erasure-maintenance.cjs');
    erasureGate = Maintenance.createErasureMaintenanceGate();
  }
  return erasureGate;
}

function getErasureRegistry() {
  if (!STORAGE_SESSION.fileWritable) return null;
  if (!erasureRegistry) {
    const bundle = require('./vendor/kernel-main.cjs');
    erasureRegistry = bundle.createErasureCapabilityRegistry();
  }
  return erasureRegistry;
}

function ensureErasureBootstrap() {
  if (!STORAGE_SESSION.fileWritable) return null;
  if (erasureBoot) return erasureBoot;
  erasureBoot = computeErasureBootstrap();
  return erasureBoot;
}

/** 只读重跑一次启动分类（不做任何业务写；派生 GC 仅在 bootstrap 既有分支内发生） */
function computeErasureBootstrap() {
  const Bootstrap = require('./lib/erasure/erasure-bootstrap.cjs');
  const KP = require('./lib/migration/key-protector.cjs');
  const gate = getErasureGate();
  const protector = KP.createSafeStorageKeyProtector(safeStorage);
  const dataDir = path.join(app.getPath('userData'), 'growth-data');
  // hardening-9：completed 收敛态重启需凭永久 Receipt 自证（HMAC 密钥在 config 目录）
  const configDir = path.join(app.getPath('userData'), 'config');
  return Bootstrap.erasureBootstrap(dataDir, { gate, protector, configDir });
}

/**
 * hardening-13：维护门已回到 idle、但缓存 decision 仍非 idle（同一 Electron 进程内
 * resume/abort 已把现场收敛）时，重跑只读 bootstrap 并原子替换缓存，避免业务写被
 * 陈旧分类永久锁死。门仍 preparing/persistent 时现场必然未收敛，不重跑（避免执行
 * 中途重新分类/重复 adopt）。匿名 preserve 现场重跑仍非 idle → 继续封锁、零写入。
 */
function refreshErasureBootstrapIfIdle() {
  if (!STORAGE_SESSION.fileWritable) return null;
  const gate = getErasureGate();
  const snap = gate && typeof gate.snapshot === 'function' ? gate.snapshot() : null;
  if (snap && snap.state !== 'idle') return erasureBoot;
  erasureBoot = computeErasureBootstrap();
  return erasureBoot;
}

/**
 * UI 投影/状态查询使用的当前 decision：缓存非 idle 且门已 idle 时先刷新。
 * 只读重扫本身失败时保持旧的非 idle 分类（fail-closed），绝不阻断状态查询入口。
 */
function liveBootstrapDecision() {
  if (!STORAGE_SESSION.fileWritable) return null;
  let boot = ensureErasureBootstrap();
  if (boot && boot.decision !== 'idle') {
    try {
      boot = refreshErasureBootstrapIfIdle();
    } catch {
      return boot.decision;
    }
  }
  return boot ? boot.decision : null;
}

/** 普通业务写入口的统一擦除门（持久门安装后拒绝新业务写/导出/模型外发） */
function assertErasureIdleForBusiness() {
  const gate = getErasureGate();
  if (gate) gate.assertErasureIdle();
  // hardening-12：门为 idle 不代表可写。身份未知的 preserve 现场（如多请求孤槽归属
  // 歧义，request_id=null 无法安装持久门）门仍是 idle，但 bootstrap decision 非 idle；
  // 业务写/导出/模型外发必须按恢复要求 fail-closed。擦除状态查询/修复诊断不经此门。
  if (STORAGE_SESSION.fileWritable) {
    let boot = ensureErasureBootstrap();
    // hardening-13：门已 idle 但缓存的是启动时非 idle 分类（同进程 resume/abort 已
    // 收敛）→ 重跑只读 bootstrap；现场仍未收敛（含匿名 preserve）则保持封锁。
    if (boot && boot.decision !== 'idle') boot = refreshErasureBootstrapIfIdle();
    if (!boot || boot.decision !== 'idle') {
      const decision = boot && boot.decision ? boot.decision : 'bootstrap_unavailable';
      const e = new Error('擦除恢复现场未收敛（' + decision + '），业务写与数据外发入口关闭');
      e.code = 'ERR_ERASURE_RECOVERY_REQUIRED';
      throw e;
    }
  }
}

/**
 * M3·D2-M1 迁移维护门：维护态（maintenance_entered … restart_required）期间
 * 一切业务写/导出/模型外发必须拒绝（设计 §0.5 第 5 条）。
 *
 * 与擦除门并列、互不替代：
 *  - 擦除门看「擦除现场是否收敛」；
 *  - 迁移门看「档案是否正在换库」。
 * 只读查询、迁移自身的八个通道、擦除状态查询/修复诊断都**不**经此门。
 *
 * 阶段来源只用侧车台账（纯磁盘读，永不抛）；读不到即视为不在维护态。
 */
function assertNotInMigrationMaintenance() {
  let stage = null;
  try {
    const side = migrationOrchestrator.readSidecar(app.getPath('userData'));
    stage = side && side.ledger ? side.ledger.current_stage : null;
  } catch {
    stage = null;
  }
  if (!stage) return;
  const verdict = migrationSession.assertBusinessWriteAllowed(stage);
  if (verdict.allowed) return;
  const err = new Error(verdict.reason);
  err.code = verdict.code;
  err.stage = verdict.stage;
  throw err;
}

/**
 * D3b-5 hardening-8 P0-2：启动时把「激活前登记、随 B 路由 shadow promotion 进入 triple 库」
 * 的历史 erasure_request 一次性升级为 ready（设计 Q4 先登记后激活路径）。
 * 必须在三证 activated（triple 权威）且擦除启动分类 idle（无未决 journal/恢复现场）时才执行；
 * 经 dataChain 串行、逐请求幂等（builder 对非严格资格返回 null，升级后重跑为空）。
 * 任一步失败 fail-closed：不抛出阻断启动，仅记录，相关请求保持不可执行。
 */
function promoteHistoricalErasureRequests() {
  if (!STORAGE_SESSION.fileWritable) return 0;
  const bundle = require('./vendor/kernel-main.cjs');
  const store = getDataStorage(); // 构造即绑定 registry 并运行 erasure bootstrap
  const boot = erasureBoot;
  if (!boot || boot.decision !== 'idle') return 0; // 有维护/恢复现场：不升级
  let mode = null;
  try {
    mode = typeof store.recognizeLedgerMode === 'function' ? store.recognizeLedgerMode().mode : null;
  } catch { mode = null; }
  if (mode !== 'triple_authoritative') return 0;

  const now = new Date().toISOString();
  let promoted = 0;
  for (const obj of store.getAllObjects()) {
    if (!obj || obj.type !== 'erasure_request') continue;
    let built = null;
    try {
      built = bundle.buildErasureAvailabilityPromotion(obj, now);
    } catch { built = null; }
    if (!built) continue;
    // erasure_request 不存在合法的通用 updated 事件负载：启动可用性升级是“无事件的
    // 请求当前态更新”（generation+1、seq+0），与 set_recovery/clear_recovery 同形态。
    store.commitDomain({
      command: 'PromoteErasureAvailability',
      idempotencyKey: 'gp:erasure-ready-promotion:' + String(obj.id),
      fingerprint: bundle.checksumOf({ request_id: String(obj.id), at: now }),
      updateObjects: built.objects,
    });
    promoted += 1;
  }
  if (promoted > 0) console.log('[erasure] 启动升级 %d 个激活前登记请求为可执行(ready)', promoted);
  return promoted;
}

// ─── D3b-5 生产擦除运行时（懒实例化）────────────────────────────
// 复用进程级 gate/registry/bootstrap 结果；不自动续跑/中止——由 IPC 显式驱动。
let erasureRuntime = null;
function getErasureRuntime() {
  if (!STORAGE_SESSION.fileWritable) return null;
  if (!erasureRuntime) {
    erasureRuntime = ErasureRuntime.createErasureRuntime({
      userDataDir: app.getPath('userData'),
      storage: getDataStorage(),
      safeStorage,
      gate: getErasureGate(),
      registry: getErasureRegistry(),
      bootstrapDecision: ensureErasureBootstrap(),
    });
  }
  return erasureRuntime;
}

/** 串行化所有权威写入：严格按入队顺序提交，杜绝交错写 */
function enqueue(task) {
  const run = dataChain.then(() => task());
  dataChain = run.catch(() => {});
  return run;
}

// ─── D2·M1 迁移编排器（懒实例化；不碰 renderer、不下发路径/密钥）────────────
let migrationOrch = null;
let migrationBackupService = null;
function getMigrationOrchestrator() {
  if (migrationOrch) return migrationOrch;
  const KP = require('./lib/migration/key-protector.cjs');
  const SafeSeal = require('./lib/migration/safe-seal.cjs');
  const protector = KP.createSafeStorageKeyProtector(safeStorage);
  migrationOrch = migrationOrchestrator.createMigrationOrchestrator({
    userDataDir: app.getPath('userData'),
    protector,
    sealAdapter: SafeSeal.createProtectedSeal(protector),
    getBackupService: () => {
      // file 会话优先复用擦除运行时已有的 EncryptedBackupService（同一 registry）；
      // legacy 会话（迁移正是在这里发生）自建一个同目录的服务实例并缓存。
      const rt = getErasureRuntime();
      if (rt && rt.backupService) return rt.backupService;
      if (!migrationBackupService) {
        const Backup = require('./lib/migration/encrypted-backup.cjs');
        migrationBackupService = new Backup.EncryptedBackupService(
          path.join(app.getPath('userData'), 'backups'),
          {
            protector,
            creationGate: {
              assertAllowed: () => {
                // 擦除执行期间禁止新建备份（与 erasure-runtime 同一保守策略）。
                // 注意：这里只查擦除门，不能走 assertErasureIdleForBusiness——后者含迁移维护门，
                // 而迁移备份本身正发生在维护态里。
                const eg = getErasureGate();
                if (eg) eg.assertErasureIdle();
              },
            },
          },
        );
      }
      return migrationBackupService;
    },
  });
  return migrationOrch;
}

/** 迁移通道错误信封：只下发稳定 code/文案，绝不下发路径或原始 stack */
function migrationEnvelope(err) {
  const code = err && typeof err.code === 'string' && err.code.startsWith('ERR_')
    ? err.code : 'ERR_MIGRATION_FAILED';
  const out = { ok: false, code, message: err && err.message ? String(err.message) : '迁移操作失败' };
  if (err && Array.isArray(err.missing)) out.missing = err.missing;
  if (err && err.report) out.report = err.report;
  if (err && Array.isArray(err.locations)) out.locations = err.locations;
  if (err && err.stage) out.stage = err.stage;
  return out;
}

/* ─────────────── D4-1：导入预览的进程级设施 ─────────────── */

/** 导入文件大小上限：32 MB（远超正常库体积，又不至于把内存读爆） */
const IMPORT_MAX_BYTES = 32 * 1024 * 1024;

/**
 * 预览记录存储（进程内唯一）。容量与有效期受限，见 import-preview-store.cjs。
 * 进程重启即丢失（不做任何持久化）——符合"进程重启后失效"的要求。
 */
const importPreviewStore = createImportPreviewStore();

/**
 * 当前目标库身份：预览与执行都必须绑定它。
 *
 * 为什么不能只靠文件字节摘要：同一份字节在"空库"与"已有大量同 id 对象"的库上，
 * 校验结论完全不同（新增 vs 冲突 vs 擦除拒绝）。用户裁决明确"目标库变化也必须
 * 重新校验；文件不变不代表导入仍然安全"。
 *
 * 身份构成（全部可确定性复算，不含随机值）：
 *  - userData 绝对路径（区分不同 profile）
 *  - 存储模式（legacy / file）
 *  - dataDir（growth-data 实际位置）
 * 不把"库内容的哈希"放进来：那会让每次写入都使旧预览失效（包括本次预览自己），
 * 反而制造误判；库内容变化由执行前的重新校验负责（下一片）。
 */
function currentTargetIdentity() {
  let userData = DEFAULT_USER_DATA;
  try { userData = app.getPath('userData'); } catch { /* 极端情况下回退默认值 */ }
  return {
    userData,
    storageMode: STORAGE_MODE,
    // 与 runActivationBootstrap / getDataStorage 同源的 growth-data 位置
    // （`gateDir` 是那个函数内的局部变量，此处不可引用）
    dataDir: path.join(userData, 'growth-data'),
  };
}

/**
 * M3·D2 档案迁移状态（M0 只读仪表盘）。
 *
 * 只读、零写入：
 *  - legacy 会话**不构造**业务存储（那会凭空创建 growth-data 影子文件），改从磁盘只读探测；
 *  - file 会话复用已存在的 storage 读同一份事实，不另开第二个实例；
 *  - legacy 键清单由 renderer 传入（只有键与字节，不含值），注册状态由主进程判定。
 * @param {Array<{key:string,bytes?:number,parseOk?:boolean}>|null} [legacy]
 */
function computeMigrationState(legacy) {
  const { dataDir } = currentTargetIdentity();
  let storage = null;
  if (STORAGE_SESSION.fileWritable) {
    try { storage = getDataStorage(); } catch { storage = null; }
  }
  // M1：台账在独立侧车区域（<userData>/migration/ledger.json）。纯磁盘读、永不抛；
  // 侧车不存在时 readMigrationState 回落到 raw-materials.json 里的历史形态。
  let sidecar = null;
  try { sidecar = migrationOrchestrator.readSidecar(app.getPath('userData')); } catch { sidecar = null; }
  try {
    return {
      ...migrationController.readMigrationState({ dataDir, storage, legacy: legacy || null, sidecar }),
      // 展示层要区分「已经是文件模式」与「还在浏览器本地等迁移」：文件模式不再提供迁移入口。
      storage_mode: STORAGE_MODE,
    };
  } catch (err) {
    // 仪表盘不许把主进程带崩：失败即明确呈现"状态读不出来"，而非猜一个阶段
    return {
      schema: 'gp-migration-state-v1', stage: 'unknown', cutover_state: 'unknown',
      can_migrate: false, converging: false,
      blockers: [{ code: 'state_read_failed', message: '档案状态读取失败：' + ((err && err.code) || 'unknown') }],
      ledger: null, cutover: null,
      final: { empty: null, code: 'unknown', objectCount: null, eventCount: null },
      legacy: null, data_dir_exists: false, checked_at: new Date().toISOString(),
    };
  }
}

/**
 * 作废某个窗口的预览记录（窗口关闭时调用，避免跨窗口复用）。
 * @param {number} webContentsId
 */
function revokeImportPreviewsForWindow(webContentsId) {
  if (typeof webContentsId !== 'number') return 0;
  return importPreviewStore.revokeWhere((rec) => rec && rec.webContentsId === webContentsId);
}

// ── 9A-2b-1 主进程内部领域提交（不暴露给 renderer；builder(...existingArgs, input)）──
function commitInternal(commandName, builder, existingArgs, input, idemKey) {
  return enqueue(() => {
    // D3b-5 P0-1：擦除持久维护门安装后，模型/内部业务提交同样拒绝
    assertErasureIdleForBusiness();
    assertNotInMigrationMaintenance();
    const bundle = require('./vendor/kernel-main.cjs');
    const store = getDataStorage();
    let built;
    try {
      built = builder(...(Array.isArray(existingArgs) ? existingArgs : [existingArgs]), input);
    } catch (z) {
      if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
      const msg = z?.issues?.[0]?.message;
      const e = new Error(commandName + ' 不合法: ' + (msg || 'invalid')); e.code = 'ERR_PAYLOAD'; throw e;
    }
    built.events.forEach((ev, i) => { ev.idempotency_key = idemKey ? idemKey + ':' + i : undefined; });
    const upsertObjects = built.objects.filter((o) => !store.getObject(String(o.id)));
    const updateObjects = built.objects.filter((o) => store.getObject(String(o.id)));
    const res = store.commitDomain({
      command: commandName,
      idempotencyKey: idemKey ?? undefined,
      fingerprint: bundle.checksumOf(input ?? {}),
      ...(upsertObjects.length ? { upsertObjects } : {}),
      ...(updateObjects.length ? { updateObjects } : {}),
      appendEvents: built.events,
    });
    return {
      ok: true, receipt: res.receipt,
      objects: (res.objects ?? []).concat(res.updatedObjects ?? []),
      events: built.events,
    };
  });
}

/** 9B：找 scope 内处于 current 的情境（current 唯一以 scope 为界，不同 scope 互不覆盖） */
function findCurrentContextInScope(store, scopeRef) {
  return store.getAllObjects()
    .filter((o) => o.type === 'context_input' && o.scope_ref === scopeRef && o.is_current === true
      && o.status !== 'archived' && o.status !== 'superseded')
    .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))[0] || null;
}

let conversationRunner = null;
/** 云端对话发送授权：只认治理事件账本中的有效 data_consent（renderer 的 consent 布尔不算授权）。
 *  本地模型走不同级别（不触外网）放行但仍由编排产出 context 回执。*/
function authorizeConversationSend({ provider, isLocal, contextSensitive }) {
  if (isLocal) return { ok: true };
  if (!STORAGE_SESSION.fileWritable) return { ok: false, code: 'ERR_NOT_MIGRATED' };
  // D3a-1（C4）：授权只认事件三层的可擦关联体投影，不再扫描事件正文 payload；
  // 关联体被擦除后授权自然消失（fail-closed）。判定规则全部内聚在内核纯函数中。
  const store = getDataStorage();
  if (typeof store.getEventTriples !== 'function') return { ok: false, code: 'ERR_CONSENT_REQUIRED' };
  const bundle = require('./vendor/kernel-main.cjs');
  return bundle.authorizeCloudSendFromTriples(store.getEventTriples(), { provider, contextSensitive });
}
function getConversationRunner() {
  if (conversationRunner) return conversationRunner;
  const bundle = require('./vendor/kernel-main.cjs');
  conversationRunner = createConversationRunner({
    bundle,
    loadObject: (id) => getDataStorage().getObject(String(id)),
    listTurns: () => getDataStorage().getAllObjects().filter((o) => o.type === 'conversation_turn'),
    findTurnByBusinessId: (turnId, attempt) => getDataStorage().getAllObjects()
      .filter((o) => o.type === 'conversation_turn' && o.turn_id === turnId && (attempt == null || o.attempt === attempt))
      .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)))[0] || null,
    authorizeSend: (q) => Promise.resolve(authorizeConversationSend(q)),
    commitBuilder: (name, builder, existingArgs, input, idemKey) => commitInternal(name, builder, existingArgs, input, idemKey),
    resolveModelConfig: async (selection) => {
      const store = readKeyStore();
      const cfg = ModelGateway.resolveProvider(selection || {}, store, isAllowedEndpoint);
      if (!cfg.local && cfg.encryptedKey) {
        cfg.apiKey = safeStorage.decryptString(Buffer.from(cfg.encryptedKey, 'base64'));
        delete cfg.encryptedKey;
      }
      return { cfg };
    },
    // 流式投影只回发起窗口（scope=webContents），不做全窗口广播
    emitProjection: (wc, evt) => { try { if (wc && !wc.isDestroyed()) wc.send('gp:conversation:event', evt); } catch { /* 窗口已关 */ } },
  });
  return conversationRunner;
}
let __turnRecovered = false;
function recoverTurnsOnce() {
  if (__turnRecovered) return; __turnRecovered = true;
  if (!STORAGE_SESSION.fileWritable) return;
  getConversationRunner().recoverInterruptedTurns().catch(() => {});
}

// ─── 主进程草稿区（M3·D1 UI 纵切，评审 P0-2）────────────────────────────
// 行动草稿可能含健康/社交/学业等真实生活内容 → 属需保护/迁移/擦除的工作数据，
// 不得存 renderer localStorage。特性：独立于正式 Action；**不产生成长事件**；
// draft 状态显式；默认不进普通备份（独立文件，D2 备份框架排除）；**纳入擦除**
// （D3b 扩展位置：对话与候选/草稿）；7 天过期；提交成功后由 renderer 调
// DeleteActionDraft 删除（删除失败可由幂等键对账收敛）；崩溃后与权威事件对账。
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const draftsFile = () => path.join(app.getPath('userData'), 'growth-drafts.json');

function loadDrafts() {
  try {
    if (!fs.existsSync(draftsFile())) return [];
    const list = JSON.parse(fs.readFileSync(draftsFile(), 'utf-8'));
    if (!Array.isArray(list)) return [];
    const now = Date.now();
    // 过期清理按 expires_at（可重入）；已提交草稿以对账结果优先，过期不影响正式 Action
    const live = list.filter((d) => d && d.draft_id && (!d.expires_at || Date.parse(d.expires_at) > now));
    if (live.length !== list.length) writeDrafts(live);
    return live;
  } catch {
    return [];
  }
}

/** 草稿 Save：按 draft_id 幂等 upsert（编辑反复保存安全；无 submission key = 纯编辑态）。
 *  字段：draft_id（标识可编辑草稿）/ submission_idempotency_key（第一次提交时冻结的提交键，
 *  与 draft_id 分离）/ submission_fingerprint / supersedes_submission_key（换语义重提溯源）/
 *  created_at/updated_at/expires_at（7 天，UI 轻量可见）。
 *  P7 复验 R4（来源依赖随草稿身份）：source_action_ref 随草稿身份保留，编辑标题不影响它；
 *  只有用户显式「独立保存」（换新提交键 + supersedes 指向旧键 + source_action_ref:null）才解除。
 *  普通保存沿用原提交键，传 null 或换另一个 UUID 都不能改掉已有绑定（m21421 收口）。*/
const DRAFT_SOURCE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 旧 10 键草稿（无 source_action_ref 字段）的来源引用只编码在标题安全泛称里
// （P7 首片 deriveSuggestedStep 写入「…（出处：行动 <uuid>）」）。与渲染端
// draft-source-guard.ts 的 DRAFT_SOURCE_REF_RE 同一口径——同一 UUID 正则。
const DRAFT_TITLE_SOURCE_RE = /出处：行动\s*([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})/i;
function parseDraftSourceFromTitle(title) {
  if (typeof title !== 'string') return null;
  const m = DRAFT_TITLE_SOURCE_RE.exec(title);
  return m ? m[1].toLowerCase() : null;
}
/** 草稿当前的有效来源绑定：字段优先，旧档从标题安全泛称恢复一次。 */
function currentDraftSourceRef(prev) {
  if (!prev) return null;
  if (typeof prev.source_action_ref === 'string' && DRAFT_SOURCE_UUID_RE.test(prev.source_action_ref)) {
    return prev.source_action_ref.toLowerCase();
  }
  return parseDraftSourceFromTitle(prev.title);
}
function upsertDraft(input) {
  const list = loadDrafts();
  const now = new Date().toISOString();
  const expires = new Date(Date.parse(now) + DRAFT_TTL_MS).toISOString();
  const draftId = typeof input.draft_id === 'string' && input.draft_id ? input.draft_id : crypto.randomUUID();
  const idx = list.findIndex((d) => d.draft_id === draftId);
  const prev = idx >= 0 ? list[idx] : null;
  const bound = currentDraftSourceRef(prev);
  const prevKey = prev && typeof prev.submission_idempotency_key === 'string' ? prev.submission_idempotency_key : null;
  // P7 复验 m21233 反例 1 + m21421 解绑卡：
  //  - 非法值一律拒绝（ERR_PAYLOAD），绝不静默清成 null；
  //  - 普通保存（沿用原提交键）传 null 或换另一个 UUID 都不能改掉已有绑定；
  //  - 解除只走「独立保存」三要件：显式 null + 换新提交键 + supersedes 指向旧键。
  let sourceRef;
  if (Object.prototype.hasOwnProperty.call(input, 'source_action_ref')) {
    const v = input.source_action_ref;
    if (v === null) {
      if (bound) {
        const newKey = input.submission_idempotency_key;
        // 换新提交键是「独立保存」与普通保存的分界：普通保存沿用原键（或不传键），
        // 独立保存必换新键。有旧键时还须 supersedes 精确指向旧键；无旧键（刚采纳未冻结）
        // 时 supersedes 应缺省或显式 null（渲染端传 undefined 即省略该字段）。
        const changedKey = typeof newKey === 'string' && newKey.length > 0 && newKey !== prevKey;
        const supersedesOk = prevKey
          ? input.supersedes_submission_key === prevKey
          : (input.supersedes_submission_key === undefined || input.supersedes_submission_key === null);
        if (!changedKey || !supersedesOk) {
          const err = new Error('已绑定来源的草稿只能通过「独立保存」解除依赖（换新提交键并记录 supersedes）；普通保存不能清空来源绑定，你写的内容未受影响');
          err.code = 'ERR_PAYLOAD';
          throw err;
        }
        sourceRef = null; // 独立保存三要件齐备 → 合法解绑
      } else {
        sourceRef = null; // 本就没有绑定（普通自写/新草稿），null 无意义
      }
    } else if (typeof v === 'string' && DRAFT_SOURCE_UUID_RE.test(v)) {
      const wanted = v.toLowerCase();
      if (bound && wanted !== bound) {
        const err = new Error('已绑定来源的草稿不能通过普通保存换绑来源；原有来源绑定保持不变');
        err.code = 'ERR_PAYLOAD';
        throw err;
      }
      sourceRef = wanted;
    } else {
      const err = new Error('source_action_ref 不合法（须为合法 UUID 或 null），已拒绝保存，原有来源绑定保持不变');
      err.code = 'ERR_PAYLOAD';
      throw err;
    }
  } else {
    // 没传 = 保留已有绑定（字段或旧档标题恢复），改标题不影响
    sourceRef = bound;
  }
  const record = {
    draft_id: draftId,
    title: String(input.title ?? prev?.title ?? '').slice(0, 500),
    due_date: input.due_date ? String(input.due_date) : (prev?.due_date ?? null),
    status: 'draft',
    submission_idempotency_key: input.submission_idempotency_key ?? (prev?.submission_idempotency_key ?? null),
    submission_fingerprint: input.submission_fingerprint ?? (prev?.submission_fingerprint ?? null),
    supersedes_submission_key: input.supersedes_submission_key ?? (prev?.supersedes_submission_key ?? null),
    source_action_ref: sourceRef,
    created_at: prev?.created_at ?? now,
    updated_at: now,
    expires_at: expires,
  };
  if (idx >= 0) list[idx] = record; else list.push(record);
  writeDrafts(list);
  return { record, drafts: list };
}
// Windows 下 rename 可能瞬时 EPERM/EBUSY/EACCES（杀软/索引器句柄延迟释放），有限重试（与内核 FileTransaction 同语义）
function renameWithRetry(from, to) {
  try { fs.renameSync(from, to); }
  catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/EPERM|EBUSY|EACCES/.test(msg)) {
      for (let i = 0; i < 3; i++) {
        try { fs.renameSync(from, to); return; } catch { /* retry */ }
      }
    }
    throw e;
  }
}
/**
 * D4-4：Markdown 导出写盘原语（mkdir / write / rename 的薄封装）。
 *
 * 为什么放在 main.cjs 而不是独立的 writer 模块：
 * 仓库有冻结的静态门（persistence-write-classifier）证明"生产源无绕过 PersistenceGate 的裸写"，
 * 其模块级白名单是**封闭的**（子片 5b-2 的 N-6e6 硬编码成员与数量）。
 * 为导出功能扩充白名单等于削弱门的证明力。而 Markdown 导出写的是**用户通过原生对话框
 * 选择的外部目录**，不是内核持久化数据（growth-data / 事件三层 / 擦除资产），
 * 本就不该混进那张表。
 *
 * 因此：可测的规划/校验逻辑留在纯函数模块（markdown-export-writer.cjs，零 fs 写），
 * 真正的 fs 调用收敛到本函数，并按**函数**（而非整文件）在 classifier 登记豁免
 * ——main.cjs 是混合型文件，整文件放行会打穿门。
 *
 * @param {string} tmpDir 临时目录
 * @param {string[]} dirs 需创建的子目录
 * @param {Array<{path:string, bytes:Buffer}>} writes 文件写入指令
 * @param {string} targetDir 最终目标目录
 */
/**
 * D4-4：Markdown 导出写盘的**唯一** fs 原语封装（mkdir / write / rename / rm）。
 *
 * 收理理由（为何在这里而不在 writer 模块）：
 *  仓库有冻结的静态门证明"生产源无绕过 PersistenceGate 的裸写"，其模块级白名单
 *  与逐行原语豁免表都是**封闭**的（子片 5b-2 有硬编码数量断言）。
 *  而 Markdown 导出写的是**用户通过原生对话框选择的外部目录**，不是内核持久化数据
 *  （growth-data / 事件三层 / 擦除资产），本就不该进那张"持久化写点"表。
 *  因此：可测的规划/校验逻辑留在纯函数模块（markdown-export-writer.cjs，零 fs 写），
 *  真正的 fs 调用收敛到这**一个**函数，按「模块 + 函数名」双条件登记豁免
 *  （main.cjs 是混合型文件，绝不整文件放行）。
 *
 * @param {'write'|'publish'|'cleanup'} op
 * @param {object} args
 */
function mdExportFs(op, args) {
  if (op === 'write') {
    // 只写临时目录，**不发布**：保证校验不通过时目标目录从未出现过
    const { tmpDir, dirs, writes } = args;
    fs.mkdirSync(tmpDir, { recursive: false });
    for (const d of dirs) fs.mkdirSync(path.join(tmpDir, d), { recursive: true });
    for (const w of writes) fs.writeFileSync(path.join(tmpDir, w.path), w.bytes);
    return;
  }
  if (op === 'publish') {
    // 同卷 rename 才是原子的；跨卷会退化为 copy+delete
    fs.renameSync(args.tmpDir, args.targetDir);
    return;
  }
  if (op === 'cleanup') {
    try { fs.rmSync(args.tmpDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
    return;
  }
  throw new Error('mdExportFs 未知操作');
}

/**
 * D4-6：Canvas 导出写盘原语（与 mdExportFs 同范式：按「模块+函数名」双条件
 * 登记进 persistence-write-classifier 的 PRIMITIVE_WRAPPERS 豁免表）。
 * 写目标是用户通过原生对话框选择的**外部目录**（.canvas 交换文件），不是内核
 * 持久化路径；单文件原子写（tmp→rename），失败零残留。
 * @param {'write'} op
 * @param {{file:string, text:string}} args
 */
function canvasExportFs(op, args) {
  if (op === 'write') {
    const tmp = args.file + '.tmp';
    fs.writeFileSync(tmp, args.text, 'utf8');
    fs.renameSync(tmp, args.file);
    return;
  }
  throw new Error('canvasExportFs 未知操作');
}

/**
 * P5：能力证据集导出写盘原语（与 canvasExportFs 同范式：按「模块+函数名」双条件
 * 登记进 persistence-write-classifier 的 PRIMITIVE_WRAPPERS 豁免表）。
 * 写目标是用户通过原生对话框选择的**外部文件**（一份 Markdown），不是内核持久化
 * 路径；单文件原子写（tmp→rename），失败零残留。
 * @param {'write'} op
 * @param {{file:string, text:string}} args
 */
function evidenceExportFs(op, args) {
  if (op === 'write') {
    const tmp = args.file + '.tmp';
    fs.writeFileSync(tmp, args.text, 'utf8');
    fs.renameSync(tmp, args.file);
    return;
  }
  throw new Error('evidenceExportFs 未知操作');
}

/**
 * 导出内容身份摘要（预览与写入共用同一算法）。
 *
 * 覆盖的是「这次到底写了什么」：集合修订 + 实际导出条目（ID/判断/出处）+ 目标是否可用。
 * **刻意不含生成时间**——预览与写入必然相差几秒，把时间算进去会让每次确认都判定为「内容变了」，
 * 于是用户永远无法确认。字段顺序固定、逐项取纯量，避免对象键序影响结果。
 * @param {{set:object, goalTitle:string, goalAvailable:boolean, exportable:object[]}} input
 * @returns {string} 64 位十六进制摘要
 */
function capabilityEvidenceDigest(input) {
  const items = Array.isArray(input.exportable) ? input.exportable : [];
  const payload = [
    'gp-capability-evidence-export-v1',
    String(input.set && input.set.set_id ? input.set.set_id : ''),
    String(input.set && typeof input.set.revision === 'number' ? input.set.revision : ''),
    input.goalAvailable ? '1' : '0',
    input.goalAvailable ? String(input.goalTitle ?? '') : '',
    String(items.length),
  ];
  for (const it of items) {
    payload.push(String(it.item_id ?? ''));
    payload.push(String(it.unit_title ?? ''));
    payload.push(String(it.capability_gap ?? ''));
    payload.push(String(it.applicable_context ?? ''));
    payload.push(String(it.practice_result ?? ''));
    payload.push(String(it.practice_status ?? ''));
    payload.push(String(it.action_completed_at ?? ''));
    payload.push(String(it.action_title ?? ''));
    payload.push(String(it.reflection_excerpt ?? ''));
  }
  return crypto.createHash('sha256').update(payload.join('\u0001'), 'utf8').digest('hex');
}

/** 读取磁盘视图供纯函数校验（D4-4）；读操作不需写点豁免 */
function mdExportReadView(root) {
  const rels = [];
  const walk = (rel) => {
    const base = rel ? path.join(root, rel) : root;
    for (const name of fs.readdirSync(base)) {
      const childRel = rel ? rel + '/' + name : name;
      const st = fs.lstatSync(path.join(root, childRel));
      if (st.isDirectory()) walk(childRel);
      else rels.push(childRel);
    }
  };
  walk('');
  return {
    actualPaths: rels,
    readFile: (p) => fs.readFileSync(path.join(root, p)),
  };
}

function writeDrafts(list) {  const text = JSON.stringify(list, null, 2);
  const tmp = draftsFile() + '.tmp';
  const fd = fs.openSync(tmp, 'w');
  try { fs.writeSync(fd, text, null, 'utf-8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  renameWithRetry(tmp, draftsFile());
}

/** 主进程只接受这些白名单领域命令（不暴露通用 insert/update/delete/appendEvent） */
// 领域命令白名单见 electron/lib/domain-commands.cjs（9A-2a 抽成可单测纯模块）；
// 内部专用命令（RecordAssistantResponse/Open|AdvanceConversationTurn）不在其中，renderer 不可达。
void isInternalOnlyDomainCommand;

/**
 * 领域命令检查顺序（已冻结，0009 后评审约束 2；scope fail-closed 见约束 6）：
 *   1) IPC 来源与命令 envelope（isTrustedSender + 白名单 + 载荷上限）
 *   2) scope 权限（**本地单所有者策略**：scope 必须显式为 'local'，缺失/未知/其他一律拒绝；
 *      单用户 ≠ 无 scope，只是只有一个本地所有者空间。D6 起扩展为多 scope 权限票据）
 *   3) 规范化命令并计算 canonical 指纹
 *   4) 幂等查询（同键同内容回原始回执；同键异内容冲突）——幂等命中不得绕过第 2 步权限
 *      （权限撤销后，即使幂等键命中也拒绝返回历史回执）
 *   5) expected generation 校验（stale → ERR_VERSION_CONFLICT）
 *   6) 领域状态机（builder 内 validateTypeStatusTransition）
 *   7) 事务（commitDomain）
 * lookupIdempotency 是主进程内部能力，不进 preload/renderer。
 */
function checkScopePermission(e, cmd) {
  // fail-closed：scope 必须显式存在且为 'local'（缺失/空/未知数据空间一律拒绝）
  if (!isTrustedSender(e)) return { ok: false, reason: 'sender' };
  if (!cmd || typeof cmd.scope !== 'string' || cmd.scope === '') return { ok: false, reason: 'scope-missing' };
  if (cmd.scope !== 'local') return { ok: false, reason: 'scope-unknown' };
  // 本地单所有者策略：凡从本权威存储取出的对象即属于 local scope——
  // "Action 与 Commitment 跨 scope"在本策略下构造不出来；多 scope 时此处升级为票据比对。
  return { ok: true, scope: 'local' };
}

/** 从 zod 错误提取第一条可读信息 */
function firstZodIssue(err) {
  const issues = err && Array.isArray(err.issues) ? err.issues : [];
  if (issues.length === 0) return err instanceof Error ? err.message : 'invalid';
  const i0 = issues[0];
  return (i0.path || []).join('.') + ': ' + i0.message;
}

function errorEnvelope(err) {
  const code = err && typeof err.code === 'string' && err.code.startsWith('ERR_') ? err.code : 'ERR_WRITE_FAILED';
  return { ok: false, code, message: err && err.message ? String(err.message) : 'write-failed' };
}

/** 端点白名单：https 且在登记列表（或默认列表）内 */
function isAllowedEndpoint(urlStr, store) {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'https:') return false;
    const registered = Array.isArray(store.endpoints) ? store.endpoints : [];
    return DEFAULT_ENDPOINTS.includes(u.origin) || registered.includes(u.origin);
  } catch {
    return false;
  }
}

/**
 * D4-2：读取并解码一个导入候选文件（**预览与执行共用同一实现**）。
 *
 * 抽成共用函数的原因：确认导入时必须"重新读取同一份字节"，
 * 若预览与执行各写一份读取逻辑，就会出现两套校验（类型检查/大小/编码/解析）
 * 迟早分叉，届时"预览通过、执行放行"或反之都会发生。共用一份即消除该风险。
 *
 * 全程不碰权威存储；失败返回稳定脱敏码，绝不下发路径或原始异常。
 * @returns {{ok:true, rawBytes:Buffer, fileName:string, parsed:unknown}
 *   | {ok:false, code:string, message:string}}
 */
function readImportFile(filePath) {
  let rawBytes;
  let fileName = '';
  try {
    const st = fs.lstatSync(filePath);
    // 非普通文件（目录/符号链接/设备）一律拒绝，避免跟随到意外目标
    if (!st.isFile()) {
      return { ok: false, code: 'ERR_IMPORT_NOT_REGULAR_FILE', message: '所选项目不是普通文件' };
    }
    if (st.size > IMPORT_MAX_BYTES) {
      return {
        ok: false,
        code: 'ERR_IMPORT_FILE_TOO_LARGE',
        message: '文件超过导入上限（' + Math.floor(IMPORT_MAX_BYTES / (1024 * 1024)) + ' MB）',
      };
    }
    rawBytes = fs.readFileSync(filePath);
    fileName = path.basename(filePath);
  } catch {
    // 读取失败不带原始异常（可能含路径）
    return { ok: false, code: 'ERR_IMPORT_READ_FAILED', message: '无法读取所选文件' };
  }
  // 大小以实际字节为准（lstat 与 read 之间可能变化），再核一次
  if (!rawBytes || rawBytes.length > IMPORT_MAX_BYTES) {
    return { ok: false, code: 'ERR_IMPORT_FILE_TOO_LARGE', message: '文件超过导入上限' };
  }

  // 解码：严格 UTF-8，非法编码明确拒绝（不猜测 GBK 等）
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    return { ok: false, code: 'ERR_IMPORT_ENCODING_INVALID', message: '文件不是合法的 UTF-8 文本' };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, code: 'ERR_IMPORT_JSON_INVALID', message: '文件不是合法的 JSON' };
  }
  return { ok: true, rawBytes, fileName, parsed };
}

/** 计算导入文件的字节摘要（统一前缀口径，预览与执行必须一致） */
function importByteSha256(rawBytes) {
  return 'sha256:' + crypto.createHash('sha256').update(rawBytes).digest('hex');
}

// M4 首片：课程大纲专用有界读取。刻意不复用 readImportFile()——后者强制 JSON.parse，
// 而大纲是纯文本。只读 fs 原语，无任何写点；大小/普通文件/严格 UTF-8 三道门。
function readSyllabusSourceFile(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return { ok: false, code: 'ERR_SYLLABUS_READ_FAILED', message: '无法读取所选文件' };
  }
  if (!st.isFile()) {
    return { ok: false, code: 'ERR_SYLLABUS_NOT_REGULAR_FILE', message: '所选项目不是普通文件' };
  }
  if (st.size > IMPORT_MAX_BYTES) {
    return { ok: false, code: 'ERR_SYLLABUS_FILE_TOO_LARGE', message: '文件太大，请拆分后再试' };
  }
  let rawBytes;
  let fileName = '';
  let format = '';
  try {
    rawBytes = fs.readFileSync(filePath);
    fileName = path.basename(filePath);
    format = path.extname(filePath).replace(/^\./, '').toLowerCase();
  } catch {
    return { ok: false, code: 'ERR_SYLLABUS_READ_FAILED', message: '无法读取所选文件' };
  }
  if (!rawBytes || rawBytes.length > IMPORT_MAX_BYTES) {
    return { ok: false, code: 'ERR_SYLLABUS_FILE_TOO_LARGE', message: '文件太大，请拆分后再试' };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    return { ok: false, code: 'ERR_SYLLABUS_ENCODING_INVALID', message: '文件不是合法的 UTF-8 文本' };
  }
  return { ok: true, rawBytes, fileName, format, text };
}

const SYLLABUS_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// renderer 传来的 format 只做语义分类（怎么切行、按什么结构找日期），
// 与 kernel 侧 SYLLABUS_SUPPORTED_FORMATS 同集合。容器格式（docx/pdf/xlsx）
// 在 renderer 已被解码成纯文本，到这里一律归为 txt。
const SYLLABUS_FORMAT_WHITELIST = new Set(['md', 'markdown', 'txt', 'text']);

// M4 首片：IPC 层稳定明文码 → 用户可据此行动的固定文案。绝不把内部异常 message 原样下发。
const SYLLABUS_MESSAGES = Object.freeze({
  ERR_SYLLABUS_READ_FAILED: '无法读取所选文件，请重新选择',
  ERR_SYLLABUS_NOT_REGULAR_FILE: '请选择一个纯文本文件',
  ERR_SYLLABUS_FILE_TOO_LARGE: '文件太大，请拆分后再试',
  ERR_SYLLABUS_ENCODING_INVALID: '文件不是合法的 UTF-8 文本，请另存为 UTF-8 后重试',
  ERR_SYLLABUS_FORMAT_UNSUPPORTED: '请选择 .md、.markdown、.txt 或 .text 文件',
  ERR_SYLLABUS_EMPTY: '文件里没有可读取的文字，请换一份文件',
  ERR_SYLLABUS_CANDIDATE_MISSING: '这条安排已不存在或已处理，请重新打开安排表',
  ERR_SYLLABUS_SOURCE_INVALID: '来源已删除或失效，无法确认这条安排',
  ERR_SYLLABUS_TIME_INVALID: '导入时刻缺失或格式不正确，请重试',
  ERR_SYLLABUS_PREVIEW_INVALID: '预览已过期，请重新选择文件',
  ERR_SYLLABUS_PREVIEW_WRONG_WINDOW: '请在当前窗口重新选择文件',
  ERR_SYLLABUS_TARGET_CHANGED: '已切换档案，请重新选择文件',
  ERR_SYLLABUS_STALE_PREVIEW: '档案内容有变化，请重新选择文件并核对安排',
  // 擦除后重新保存同一来源：导入命令键被墓碑化，拒绝重放（防复活）。
  // 原大纲与其余行动仍在库内可用，不需要重新导入；这条文案只说清实际状态。
  ERR_CONTENT_ERASED: '这份文件有内容已被擦除，无法再次导入。其余安排可在安排表里查看。',
  ERR_ERASURE_IN_PROGRESS: '正在擦除数据，请稍后再导入安排表',
});

// M4 大纲通道错误信封：从 err.code 提取稳定码，映射到 SYLLABUS_MESSAGES 固定文案，
// 绝不回传原始异常 message，避免泄漏内部实现细节或堆栈。
function syllabusErrorEnvelope(err) {
  const code = err && typeof err.code === 'string' && err.code.startsWith('ERR_')
    ? err.code
    : 'ERR_SYLLABUS_READ_FAILED';
  return { ok: false, code, message: SYLLABUS_MESSAGES[code] || SYLLABUS_MESSAGES.ERR_SYLLABUS_READ_FAILED };
}

// S4：对话附件通道稳定码 → 固定文案。与大纲通道同规矩：内部异常 message 不下发。
const ATTACH_MESSAGES = Object.freeze({
  ERR_ATTACH_EMPTY: '这个文件没有可读取的文字，换一份或复制正文粘贴进来',
  ERR_ATTACH_TOO_LARGE: '文件超过附件上限（32 MB），请拆分或复制关键段落',
  ERR_ATTACH_SCOPE_INVALID: '附件的归属位置不合法，请刷新后重试',
  ERR_ATTACH_FAILED: '附件没有存进资料库，请重试',
  ERR_ERASURE_IN_PROGRESS: '正在执行擦除维护，请等收敛后再添加附件',
  ERR_CONTENT_ERASED: '这个附件的来源内容已被擦除，不能再重新导入',
});

function attachErrorEnvelope(err) {
  const code = err && typeof err.code === 'string' && err.code.startsWith('ERR_')
    ? err.code
    : 'ERR_ATTACH_FAILED';
  return { ok: false, code, message: ATTACH_MESSAGES[code] || ATTACH_MESSAGES.ERR_ATTACH_FAILED };
}

// ── M4 学习闭环：ICS 只读导入（会话级，不落业务库）─────────────────────────
// 与大纲同一套只读边界：普通文件 / 大小上限 / 严格 UTF-8 三道门，零写点。
function readIcsSourceFile(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch {
    return { ok: false, code: 'ERR_ICS_READ_FAILED', message: '无法读取所选文件' };
  }
  if (!st.isFile()) {
    return { ok: false, code: 'ERR_ICS_NOT_REGULAR_FILE', message: '所选项目不是普通文件，请选择 .ics 日历文件' };
  }
  if (st.size > IMPORT_MAX_BYTES) {
    return { ok: false, code: 'ERR_ICS_FILE_TOO_LARGE', message: '文件超过日历读取上限，请选择更小的文件' };
  }
  let rawBytes;
  let fileName = '';
  let format = '';
  try {
    rawBytes = fs.readFileSync(filePath);
    fileName = path.basename(filePath);
    format = path.extname(filePath).replace(/^\./, '').toLowerCase();
  } catch {
    return { ok: false, code: 'ERR_ICS_READ_FAILED', message: '无法读取所选文件' };
  }
  if (!rawBytes || rawBytes.length > IMPORT_MAX_BYTES) {
    return { ok: false, code: 'ERR_ICS_FILE_TOO_LARGE', message: '文件超过日历读取上限，请选择更小的文件' };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(rawBytes);
  } catch {
    return { ok: false, code: 'ERR_ICS_ENCODING_INVALID', message: '文件不是合法的 UTF-8 文本，请另存为 UTF-8 后重试' };
  }
  return { ok: true, rawBytes, fileName, format, text };
}

const ICS_SUPPORTED_FORMATS = ['ics', 'ical', 'ifb'];

// M4 学习闭环：ICS 通道稳定明文码 → 固定文案。绝不把内部异常 message 原样下发。
const ICS_MESSAGES = Object.freeze({
  ERR_ICS_READ_FAILED: '无法读取所选文件，请重新选择',
  ERR_ICS_NOT_REGULAR_FILE: '所选项目不是普通文件，请选择 .ics 日历文件',
  ERR_ICS_FILE_TOO_LARGE: '文件超过日历读取上限，请选择更小的文件',
  ERR_ICS_ENCODING_INVALID: '文件不是合法的 UTF-8 文本，请另存为 UTF-8 后重试',
  ERR_ICS_FORMAT_UNSUPPORTED: '仅支持 .ics / .ical / .ifb 日历文件',
  ERR_ICS_PARSE_FAILED: '日历内容无法解析，请确认这是导出的 .ics 文件',
  ERR_ICS_EMPTY: '日历里没有可读的日程条目',
  ERR_ICS_TOO_MANY_ENTRIES: '日历条目过多，超过单次读取上限，请拆分后重试',
  // P12：停用与撤销是两种不同状态，界面要能给出不同的下一步（启用 vs 换文件）。
  ERR_SOURCE_DISABLED: '这份日历来源的连接已停用，导入入口不再返回日程；请先「启用连接」再使用',
  ERR_SOURCE_REVOKED: '这份日历来源此前已被撤销并清理，不能重复授权同一内容；如确需再次使用，请更换文件内容后重试',
});

function icsErrorEnvelope(err) {
  const code = err && typeof err.code === 'string' && err.code.startsWith('ERR_')
    ? err.code
    : 'ERR_ICS_READ_FAILED';
  return { ok: false, code, message: ICS_MESSAGES[code] || ICS_MESSAGES.ERR_ICS_READ_FAILED };
}

/* ── M4 步 2：会话级只读来源（SourceAdapter 过渡形态）────────────────────────
   来源描述、规范化条目与游标都只活在本进程内存里，退出即消失。
   纪律：不落盘、不进 Evidence Vault、不写业务库、不打日志；
   撤销只清内存态并作废游标，绝不声称清理过从未存在的持久化副本。 */
const sessionSources = new Map();

function resetSessionSources() {
  sessionSources.clear();
}

function rememberSessionSource(record) {
  // 同一 sourceId 覆盖旧记录：重复读取同一版本得到确定结果，不堆叠。
  sessionSources.set(record.descriptor.sourceId, record);
  return record;
}

function forgetSessionSource(sourceId) {
  const rec = sessionSources.get(sourceId);
  if (!rec) return null;
  sessionSources.delete(sourceId);
  return rec;
}

/* M4 步 2：持久化来源的清理对账器由 registerIpc 注入（它依赖 erasureRunner 闭包），
   启动后在擦除现场收敛时调用，补完「撤销已提交但清理未完成」的残留。 */
let sourceCleanupReconciler = null;


// M4 预览暂存：preview 读文件算出 plan 后存入 importPreviewStore（一次性 preview_id），
// persist 必须携带该 preview_id，并核对窗口、目标库与库版本后才能落盘。
// 不向 renderer 下发原文/路径，避免内容泄漏到渲染进程。enqueue 串行保证无竞态。
// 正文摘要只用于识别内容一致性，不作授权凭据（同正文不同文件名的两份来源摘要相同）。

function registerIpc() {
  // 登记允许代理的 API 端点（非密文配置；仅 https，最多 8 个）
  ipcMain.handle('gp:endpoints:set', (e, urls) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted-sender' };
    if (!Array.isArray(urls) || urls.length > 8) return { ok: false, error: 'invalid-payload' };
    const clean = [];
    for (const u of urls) {
      try {
        const parsed = new URL(String(u));
        if (parsed.protocol !== 'https:' || parsed.href.length > 200) return { ok: false, error: 'invalid-endpoint' };
        if (!clean.includes(parsed.origin)) clean.push(parsed.origin);
      } catch {
        return { ok: false, error: 'invalid-endpoint' };
      }
    }
    try {
      const store = readKeyStore();
      store.endpoints = clean;
      writeKeyStore(store);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // 密钥写入（一次性明文，来自用户在设置页的输入）
  ipcMain.handle('gp:keys:set', (e, plain) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted-sender' };
    if (typeof plain !== 'string' || plain.length === 0 || plain.length > 512) {
      return { ok: false, error: 'invalid-payload' };
    }
    if (!safeStorage.isEncryptionAvailable()) {
      return { ok: false, error: 'encryption-unavailable' };
    }
    try {
      const store = readKeyStore();
      store.deepseek = safeStorage.encryptString(plain).toString('base64');
      writeKeyStore(store);
      // 写后验证：能解密且一致才算成功
      const verify = safeStorage.decryptString(Buffer.from(store.deepseek, 'base64'));
      if (verify !== plain) return { ok: false, error: 'verify-failed' };
      return { ok: true, hasKey: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // 密钥状态——永不返回明文
  ipcMain.handle('gp:keys:status', (e) => {
    if (!isTrustedSender(e)) return { hasKey: false, encryptionAvailable: false, trusted: false };
    return {
      hasKey: Boolean(readKeyStore().deepseek),
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
      trusted: true,
    };
  });

  ipcMain.handle('gp:keys:delete', (e) => {
    if (!isTrustedSender(e)) return { ok: false, error: 'untrusted-sender' };
    try {
      if (fs.existsSync(keysFile())) fs.unlinkSync(keysFile());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err) };
    }
  });

  // OpenAI 兼容网络代理：主进程注入 Authorization，渲染进程只见响应
  // 白名单：仅登记过的 https 端点；POST；载荷 ≤ 1MB；剥除调用方自带鉴权头
  ipcMain.handle('gp:net:openai', async (e, { url, body }) => {
    if (!isTrustedSender(e)) return { ok: false, status: 0, text: 'untrusted-sender' };
    // 9A-2b-1：file 权威模式下旧 renderer 网络代理封口，禁止绕过 Turn 编排直连模型（不发任何网络请求）；
    // legacy 模式仅 D2 cutover 前兼容，cutover 后删除本通道。
    if (STORAGE_SESSION.fileWritable) return { ok: false, status: 0, code: 'ERR_LEGACY_PROXY_DISABLED', text: 'file-mode-disabled' };
    const store = readKeyStore();
    if (typeof url !== 'string' || !isAllowedEndpoint(url, store)) {
      return { ok: false, status: 0, text: 'url-not-allowed' };
    }
    if (typeof body !== 'string' || body.length > 1_000_000) {
      return { ok: false, status: 0, text: 'payload-too-large' };
    }
    const encrypted = store.deepseek;
    if (!encrypted) return { ok: false, status: 0, text: 'no-api-key' };
    let apiKey;
    try {
      apiKey = safeStorage.decryptString(Buffer.from(encrypted, 'base64'));
    } catch {
      return { ok: false, status: 0, text: 'decrypt-failed' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body,
        signal: controller.signal,
      });
      const text = await res.text();
      return { ok: res.ok, status: res.status, text };
    } catch (err) {
      return { ok: false, status: 0, text: err instanceof Error ? err.message : 'network-error' };
    } finally {
      clearTimeout(timer);
    }
  });

  // 9A-2b-1 主进程 Turn 编排：renderer 只提交内容与模型选择引用，主进程原子开轮→模型→原子完成
  ipcMain.handle('gp:conversation:run-turn', async (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    if (!arg || typeof arg !== 'object' || !arg.input || typeof arg.input.content !== 'string') {
      return { ok: false, code: 'ERR_PAYLOAD' };
    }
    try {
      requireFileWritable(); // 与 gp:data:command 同一存储模式门
      // D3b-5 P0-1：擦除维护期间禁止模型外发（数据不得在擦除中被带出）
      assertErasureIdleForBusiness();
      assertNotInMigrationMaintenance();
      recoverTurnsOnce();
      const scope = checkScopePermission(e, { scope: arg.scope || 'local' });
      if (!scope.ok) return { ok: false, code: 'ERR_SCOPE_DENIED', message: scope.reason };
      const turnId = typeof arg.input.turn_id === 'string' ? arg.input.turn_id : 'turn-' + crypto.randomUUID();
      arg.input.turn_id = turnId;
      if (Number.isInteger(arg.input.attempt)) { /* 显式 attempt 透传，重问必须递增 */ }
      const idemKey = typeof arg.idempotencyKey === 'string' ? arg.idempotencyKey : 'turn-' + crypto.randomUUID();
      // 去重/中止/超时由 conversation-runner 内部 activeRuns + ModelGateway 统一负责；
      // 同 turn_id+attempt 的并发第二次调用只加入订阅、复用在途 run，模型只调用一次。
      // P0-1：模型外发是长任务——通过门后立即登记 model_compile 在途活动，异步结束
      // 时结束登记；否则擦除 prepare 的 waitForDrain 会误判在途为 0 而在模型仍运行时
      // 冻结计划。
      const gate = getErasureGate();
      let activityToken = null;
      if (gate) activityToken = gate.beginActivity('model_compile');
      try {
        return await getConversationRunner().runTurn({
          scope: e.sender,
          selection: { provider: arg.provider, model: arg.model, baseUrl: arg.baseUrl },
          authRef: arg.authRef || null,
          input: arg.input,
          idemKey,
        });
      } finally {
        if (activityToken) gate.endActivity(activityToken);
      }
    } catch (err) {
      return { ok: false, code: err?.code || 'ERR_TURN_FAILED', message: err instanceof Error ? err.message : String(err) };
    }
  });

  ipcMain.handle('gp:conversation:abort', async (e, turnId, attempt) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return getConversationRunner().abort(String(turnId), attempt || 1);
  });

  // M3·D1 数据命令通道（白名单发送方 + 串行单写者 + 持久化回执）
  ipcMain.handle('gp:data:command', async (e, cmd) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    if (!cmd || typeof cmd !== 'object') return { ok: false, code: 'ERR_PAYLOAD' };
    try {
      // 冻结顺序 1) envelope：命令白名单
      if (!DOMAIN_COMMANDS.has(cmd.command)) {
        return { ok: false, code: 'ERR_UNKNOWN_COMMAND', message: '不支持的领域命令: ' + String(cmd.command) };
      }
      // 评审 P0：任何文件领域命令执行前先过统一存储模式门——legacy/未迁移一律 ERR_NOT_MIGRATED，
      // 即使 renderer 直接发 IPC 也不能在后台惰性创建 growth-data 影子文件。
      requireFileWritable();
      // D3b-5 P0-1：擦除持久维护门安装后，普通业务写一律拒绝（renderer 不得在
      // 擦除执行期间经数据命令写入/登记/导出）。
      assertErasureIdleForBusiness();
      assertNotInMigrationMaintenance();
      // 冻结顺序 2) scope 权限——先于指纹与幂等查询（幂等命中不得绕过权限；
      // 权限撤销后即使幂等键命中也拒绝返回历史回执）
      const scope = checkScopePermission(e, cmd);
      if (!scope.ok) {
        return { ok: false, code: 'ERR_SCOPE_DENIED', message: 'scope 权限不足: ' + scope.reason };
      }
      if (cmd.command === 'RecordGovernanceDecision') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          // 乐观并发：携带过期 generation 直接拒绝
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少治理决定 input' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          // 幂等指纹按"调用方原始输入"的 canonical 形式计算（不含主进程补的 effective_at 等易变字段），
          // 保证同一逻辑请求重试时指纹稳定；键序差异由 canonical 化消除。
          const idemFingerprint = bundle.checksumOf(cmd.input); // canonical v1，按调用方原始输入
          // 判别联合校验：治理决定必须结构化，拒绝任意 JSON
          let govInput;
          try {
            govInput = bundle.parseGovernanceDecision(cmd.input);
          } catch (z) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '治理决定结构不合法: ' + firstZodIssue(z) };
          }
          // 一条领域命令在同一提交内原子产生事件并落盘，回执后才算已保存
          const ev = bundle.createGovernanceDecisionEvent(govInput, {
            actor: cmd.actor === 'system' || cmd.actor === 'ai' ? cmd.actor : 'user',
            idempotencyKey: cmd.idempotencyKey ?? null,
          });
          const parsed = bundle.LedgerEventSchema.parse(ev);
          const receipt = store.appendEvent(parsed, {
            command: 'RecordGovernanceDecision',
            fingerprint: idemFingerprint,
          });
          return { ok: true, receipt, event: parsed };
        });
      }
      if (cmd.command === 'CreateAction') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少行动 input' };
          }
          if (typeof cmd.input.title !== 'string' || !cmd.input.title.trim()) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '行动标题必填' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          // 纯构造（不落盘）：Action 对象 + created 事件
          let built;
          try {
            built = bundle.buildCreateAction(cmd.input);
          } catch (z) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '行动结构不合法: ' + firstZodIssue(z) };
          }
          if (cmd.idempotencyKey) built.event.idempotency_key = cmd.idempotencyKey;
          // 来源在下方由主进程复核后，再通过可信参数写入正式 Action。
          // P7 复验 R4：提交入口复核草稿的来源依赖——引用随草稿身份持久（source_action_ref），
          // 编辑标题不影响；只有用户显式「独立保存」才清除。按幂等键反查草稿（不信任 renderer 传来的
          // 引用），来源行动失效即零写入拒绝。幂等重放时成功提交已删草稿 → 反查不到 → 跳过（行动已存在）。
          // m21233 反例 2：旧 10 键草稿无 source_action_ref 字段，但标题安全泛称里保留了来源 ID；
          // 升级冷重启后须照样恢复依赖并复核——字段缺失时回退从标题解析（同一 UUID 正则），
          // 与 upsertDraft 的旧档恢复口径一致。
          let draftSourceRef = null;
          if (cmd.idempotencyKey) {
            const owner = loadDrafts().find((d) => d && d.submission_idempotency_key === cmd.idempotencyKey);
            if (owner) {
              draftSourceRef = typeof owner.source_action_ref === 'string' && owner.source_action_ref
                ? owner.source_action_ref.toLowerCase()
                : parseDraftSourceFromTitle(owner.title);
            }
          }
          if (draftSourceRef) {
            let src = null;
            try { src = store.getObject(draftSourceRef); } catch { src = null; }
            const live = src && src.type === 'action'
              && !['erased', 'tombstone', 'deleted'].includes(String(src.status ?? ''))
              && src.erased !== true && src.tombstone !== true;
            if (!live) {
              return {
                ok: false,
                code: 'ERR_DRAFT_SOURCE_INVALID',
                message: '这条草稿引用的来源行动已不在当前档案（已被撤销或擦除）。你写的内容仍保留，可去掉失效出处后独立保存。',
              };
            }
          }
          if (draftSourceRef) {
            // 只有主进程已按草稿身份反查并确认活体后，才把来源写入正式行动。
            // renderer 的 cmd.input 继续保持 strict，不能自行注入 why_ref_ids。
            built = bundle.buildCreateAction(cmd.input, { sourceActionRef: draftSourceRef });
          }
          if (cmd.idempotencyKey) built.event.idempotency_key = cmd.idempotencyKey;
          const fingerprint = bundle.checksumOf(cmd.input); // 按调用方原始输入
          // 一个多文件事务原子产生对象 + 事件 + meta（StorageError 由外层 errorEnvelope 转稳定码）
          const res = store.commitDomain({
            command: 'CreateAction',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            upsertObjects: [built.object],
            appendEvents: [built.event],
          });
          // W4 收口 1（崩溃窗口·三层档案）：幂等命中时返回**原始行动对象**——重放方
          // （恢复路径）需要拿回首次创建的真实 ID 去补挂接；built.object 只是本次重放
          // 的新构造，并未入库，不能当作回执对象返回（否则恢复会挂到幽灵 ID 上）。
          // 对象身份解析走 getObjectIdByIdempotencyKey（内联事件 + 三层关联体都算数）；
          // 命中却解析不到（对象已被擦除等）时 fail-closed，绝不退回幽灵对象。
          let respObject = res.objects[0] ?? null;
          if (!respObject && res.receipt && res.receipt.existing && cmd.idempotencyKey) {
            const origId = store.getObjectIdByIdempotencyKey(String(cmd.idempotencyKey));
            const origObj = origId ? store.getObject(origId) : null;
            if (origObj && origObj.type === 'action') {
              respObject = origObj;
            } else {
              return {
                ok: false,
                code: 'ERR_IDEMPOTENCY_ORIGINAL_MISSING',
                message: '该幂等键已提交过，但原始行动对象已无法解析（可能已被擦除）；请改用新会话或手动继续。',
              };
            }
          }
          return {
            ok: true,
            receipt: res.receipt,
            object: respObject ?? built.object,
            event: built.event,
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      // 8A：完成/复盘族命令共用的"纯构造 + 单事务提交"。
      // 对象按是否已存在分流：已存在（行动/旧复盘）→ updateObjects，新对象（新复盘行）→ upsertObjects，
      // 保证一个 commit 内 Action 更新与 Reflection 新增原子落盘、generation 只推进一次。
      const runCompletionCommand = (commandName, builder, existing, payloadCap) => enqueue(() => {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!cmd.input || typeof cmd.input !== 'object') {
          return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 ' + commandName + ' input' };
        }
        if (JSON.stringify(cmd.input).length > payloadCap) {
          return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
        }
        if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
          return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
        }
        if (cmd.idempotencyKey) {
          const hit = store.lookupIdempotency(cmd.idempotencyKey, commandName, bundle.checksumOf(cmd.input));
          if (hit.status === 'hit') {
            return { ok: true, changed: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
          }
        }
        // existing 可传值或 (store)=>value 解析器；解析器在串行队列内重读，避免基于过期版本追加
        const existingVal = (typeof existing === 'function') ? existing(store) : existing;
        let built;
        try {
          built = builder(existingVal, cmd.input);
        } catch (z) {
          if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
          return { ok: false, code: 'ERR_PAYLOAD', message: commandName + ' 不合法: ' + firstZodIssue(z) };
        }
        // 事件幂等后缀（确定性，重放不产生第二条）
        built.events.forEach((ev, i) => { ev.idempotency_key = cmd.idempotencyKey ? cmd.idempotencyKey + ':' + i : undefined; });
        // 有的 builder（如 DecideWeeklyProposal）只产出候选记录不产出对象
        const builtObjects = Array.isArray(built.objects) ? built.objects : [];
        const upsertObjects = builtObjects.filter((o) => !store.getObject(String(o.id)));
        const updateObjects = builtObjects.filter((o) => store.getObject(String(o.id)));
        const res = store.commitDomain({
          command: commandName,
          idempotencyKey: cmd.idempotencyKey ?? undefined,
          fingerprint: bundle.checksumOf(cmd.input),
          baseGeneration: cmd.baseGeneration,
          ...(upsertObjects.length ? { upsertObjects } : {}),
          ...(updateObjects.length ? { updateObjects } : {}),
          // M4 步 3：builder 可附带一条 ProposalRecord（候选），与对象/事件同事务落库。
          ...(built.record ? { proposalRecords: [built.record] } : {}),
          appendEvents: built.events,
        });
        return {
          ok: true,
          changed: true,
          receipt: res.receipt,
          objects: (res.objects ?? []).concat(res.updatedObjects ?? []),
          object: (res.updatedObjects?.[0]) ?? (res.objects?.[0]) ?? builtObjects[0],
          event: built.events[0],
          events: built.events,
          existing: Boolean(res.receipt.existing),
          // M4 步 3：builder 附带的 ProposalRecord（候选）随回执返回，供调用方直接核验。
          ...(built.record ? { record: built.record } : {}),
        };
      });

      if (cmd.command === 'CompleteAction') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const existing = store.getObject(String(cmd.input?.action_id ?? ''));
        return await runCompletionCommand('CompleteAction', bundle.buildCompleteAction, existing, 64 * 1024);
      }
      if (cmd.command === 'CompleteActionWithReflection') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const existing = store.getObject(String(cmd.input?.action_id ?? ''));
        if (!existing || existing.type !== 'action') {
          return { ok: false, code: 'ERR_NOT_FOUND', message: '行动不存在' };
        }
        return await runCompletionCommand('CompleteActionWithReflection', bundle.buildCompleteActionWithReflection, existing, 96 * 1024);
      }
      if (cmd.command === 'AddReflectionToCompletedAction') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const existing = store.getObject(String(cmd.input?.action_id ?? ''));
        if (!existing || existing.type !== 'action') {
          return { ok: false, code: 'ERR_NOT_FOUND', message: '行动不存在' };
        }
        return await runCompletionCommand('AddReflectionToCompletedAction', bundle.buildAddReflectionToCompletedAction, existing, 96 * 1024);
      }
      if (cmd.command === 'ReviseReflection') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const existing = store.getObject(String(cmd.input?.reflection_id ?? ''));
        if (!existing || existing.type !== 'reflection') {
          return { ok: false, code: 'ERR_NOT_FOUND', message: '复盘不存在' };
        }
        return await runCompletionCommand('ReviseReflection', bundle.buildReviseReflection, existing, 96 * 1024);
      }
      // ── M3·D1·9A 对话线程与消息（与完成族同形态：外部取 existing，runCompletionCommand 入队单事务）──
      if (cmd.command === 'CreateConversationThread') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (cmd.input && JSON.stringify(cmd.input).length > 8 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          let built;
          try {
            built = bundle.buildCreateConversationThread(cmd.input ?? {});
          } catch (z) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '对话线程结构不合法: ' + firstZodIssue(z) };
          }
          if (cmd.idempotencyKey) built.events.forEach((ev, i) => { ev.idempotency_key = cmd.idempotencyKey + ':' + i; });
          const res = store.commitDomain({
            command: 'CreateConversationThread',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint: bundle.checksumOf(cmd.input ?? {}),
            baseGeneration: cmd.baseGeneration,
            upsertObjects: built.objects,
            appendEvents: built.events,
          });
          return { ok: true, receipt: res.receipt, object: res.objects[0] ?? built.objects[0], events: built.events, existing: Boolean(res.receipt.existing) };
        });
      }
      const conversationThreadCommands = {
        AppendUserMessage: 'buildAppendUserMessage',
        ArchiveConversationThread: 'buildArchiveConversationThread',
        RenameConversationThread: 'buildRenameConversationThread',
      };
      if (conversationThreadCommands[cmd.command]) {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!cmd.input || typeof cmd.input !== 'object') {
          return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 ' + cmd.command + ' input' };
        }
        if (JSON.stringify(cmd.input).length > 80 * 1024) return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
        const existing = store.getObject(String(cmd.input.thread_id ?? ''));
        if (!existing || existing.type !== 'conversation_thread') {
          return { ok: false, code: 'ERR_NOT_FOUND', message: '对话线程不存在' };
        }
        return await runCompletionCommand(cmd.command, bundle[conversationThreadCommands[cmd.command]], existing, 80 * 1024);
      }
      // ── M4 纠偏片：问题主干（一根能回看的枝条）。Question 走既有 QuestionSchema，
      //    answer_ref_ids 复用既有出处关系字段；不新增持久化桶、不改确认/擦除契约。──
      if (cmd.command === 'CreateQuestion') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (cmd.input && JSON.stringify(cmd.input).length > 8 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          let built;
          try {
            built = bundle.buildCreateQuestion(cmd.input ?? {});
          } catch (z) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '问题结构不合法: ' + firstZodIssue(z) };
          }
          if (cmd.idempotencyKey) built.events.forEach((ev, i) => { ev.idempotency_key = cmd.idempotencyKey + ':' + i; });
          const res = store.commitDomain({
            command: 'CreateQuestion',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint: bundle.checksumOf(cmd.input ?? {}),
            baseGeneration: cmd.baseGeneration,
            upsertObjects: built.objects,
            appendEvents: built.events,
          });
          return { ok: true, receipt: res.receipt, object: res.objects[0] ?? built.objects[0], events: built.events, existing: Boolean(res.receipt.existing) };
        });
      }
      if (cmd.command === 'LinkQuestionAnswer') {
        const bundle = require('./vendor/kernel-main.cjs');
        // 两道核验都在串行队列内完成：
        // 1) existing 传解析器 → 队列内重读问题，避免两次追加基于同一个过期版本；
        // 2) builder 也在队列内执行 → 逐项从权威存储取 answer_ref 对象并核验
        //    存在 / status==='active' / 类型符合用途 / 复盘属于该问题下的验证行动，
        //    并（第四轮收口）核验问题本身仍 active、复盘所属行动仍 active ——
        //    后者同样经 resolveById 在队列内重读，不用提交方带来的状态。
        //    不合法抛既有稳定码（ERR_NOT_FOUND / ERR_INVALID_STATE），不落盘。
        return await runCompletionCommand('LinkQuestionAnswer', (existingQ, input) => {
          const store = getDataStorage();
          const ids = Array.isArray(input && input.answer_ref_ids) ? input.answer_ref_ids : [];
          const resolvedRefs = ids.map((id) => store.getObject(String(id)));
          bundle.assertQuestionAnswerRefs(existingQ, resolvedRefs, (id) => store.getObject(String(id)));
          return bundle.buildLinkQuestionAnswer(existingQ, input);
        }, (s) => s.getObject(String(cmd.input?.question_id ?? '')), 8 * 1024);
      }
      // ── P4/P10「一个问题，两次验证」：把用户自己的判断记回原问题 ──
      // 判断用既有 insight（insight_status='candidate'，修订版带 previous_version_id 指向上一版），
      // 出处用既有 question.answer_ref_ids 保序关系。这里只做两件事：
      // 1) 队列内重读问题与它已记下的引用（判断只能依据枝条上已有的东西）；
      // 2) 由内核纯函数构造 insight + 追加引用，一个事务落盘。
      // 不产生 model/value，不替用户下结论（宪法 #3/#7）。
      if (cmd.command === 'RecordQuestionJudgment') {
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('RecordQuestionJudgment', (existingQ, input) => {
          const store = getDataStorage();
          const support = Array.isArray(input && input.supporting_evidence_ids) ? input.supporting_evidence_ids : [];
          const prev = input && input.previous_judgment_id ? String(input.previous_judgment_id) : '';
          const ids = prev ? support.concat([prev]) : support;
          const resolved = ids.map((id) => store.getObject(String(id)));
          for (const r of resolved) {
            if (!r || String(r.status ?? '') !== 'active') {
              throw Object.assign(new Error('判断依据的引用当前不可用（已归档或已失效）'), { code: 'ERR_NOT_FOUND' });
            }
          }
          return bundle.buildRecordQuestionJudgment(existingQ, input);
        }, (s) => s.getObject(String(cmd.input?.question_id ?? '')), 64 * 1024);
      }
      // ── P4/P10：按记录顺序回看一条枝条（只读）──
      // 顺序只认 answer_ref_ids 的位置；每条引用是否还活着按「当前能否解析」判，
      // 失效项保留并标出原因（静默隐藏会让用户看不出「这里原本有一条证据」）。
      if (cmd.command === 'GetQuestionBranch') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const questionId = String(cmd.input?.question_id ?? '');
        const question = questionId ? store.getObject(questionId) : null;
        if (!question || String(question.type) !== 'question') {
          return { ok: false, code: 'ERR_NOT_FOUND', message: '问题不存在' };
        }
        const all = store.getAllObjects();
        const byId = new Map(all.map((o) => [String(o.id), o]));
        // 撤销/擦除按 `uuid-array` 语义把成员从 answer_ref_ids 里摘掉，且不给问题补写
        // updated 事件（P13 已踩过同一类）。所以「曾经记过什么」只能从问题自己的事件
        // 历史里取：created 快照与 updated 的 before/after 都要读，三层关联体也算。
        const everRefIds = collectEverQuestionRefIds(store, questionId);
        // 判断依据同理：擦除把 insight 的 supporting_evidence_ids 也按成员摘掉，
        // 且不补写 updated 事件。只传当前值会让「曾引用、现已失效」那条从判断里消失。
        const view = bundle.buildQuestionBranch(
          question,
          (id) => byId.get(String(id)) ?? null,
          everRefIds,
          (insightId) => collectEverSupportIds(store, insightId),
        );
        return { ok: true, branch: view };
      }
      // ── P4/P10 收口：打开出处（只读，零写入）──
      // 枝条是索引（顺序 + 角色 + 失效）；「打开」是另一个动作，才读正文。
      // 失效不等于不可读：对象还在但状态变了，照样把能读的部分读出来并给出原因，
      // 用户看见的是「这条是什么、为什么不能用了」，而不是一个空白面板。
      //
      // **归属必须核验**：只按 ref_id 查对象，等于把「这条记录属于哪条枝条」交给
      // 调用方自己保证。别的问题的上下文里就能读到本不该看到的正文。所以这里
      // 先证明这条引用确实挂在这条枝条上（当前集合或历史并集），否则一律不返回正文。
      if (cmd.command === 'GetQuestionBranchEntry') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const refId = String(cmd.input?.ref_id ?? '');
        const questionId = String(cmd.input?.question_id ?? '');
        if (!refId) return { ok: false, code: 'ERR_PAYLOAD', message: '缺少要打开的引用' };
        if (!questionId) return { ok: false, code: 'ERR_PAYLOAD', message: '打开出处必须指明它属于哪条问题' };
        const question = store.getObject(questionId);
        if (!question || String(question.type) !== 'question') {
          return { ok: false, code: 'ERR_NOT_FOUND', message: '问题不存在' };
        }
        const current = Array.isArray(question.answer_ref_ids)
          ? question.answer_ref_ids.map(String)
          : [];
        const everRefIds = collectEverQuestionRefIds(store, questionId);
        const belongs = current.includes(refId) || everRefIds.includes(refId);
        if (!belongs) {
          return {
            ok: false,
            code: 'ERR_QUESTION_BRANCH_REF_NOT_IN_BRANCH',
            message: '这条记录不在这条问题的枝条上，不能从这里打开',
          };
        }
        const byId = new Map(store.getAllObjects().map((o) => [String(o.id), o]));
        const detail = bundle.buildQuestionBranchEntryDetail(
          refId,
          (id) => byId.get(String(id)) ?? null,
          (insightId) => collectEverSupportIds(store, insightId),
        );
        return { ok: true, detail };
      }
      // ── M4 步 3：本周闭环（锚点 / AI 计划草案落盘 / 方向假设 / 个人模型候选与版本链）──
      // 全部走单写队列 + 权威回执；候选生成（AI）零写入，只有用户确认后才落库。
      if (cmd.command === 'StartWeeklyAction') {
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('StartWeeklyAction', bundle.buildStartWeeklyAction,
          (s) => s.getObject(String(cmd.input?.action_id ?? '')), 8 * 1024);
      }
      if (cmd.command === 'SaveWeeklyPlan') {
        const bundle = require('./vendor/kernel-main.cjs');
        // P0-1：队列内活体核验出处（行动存在且 active），绝不信任 renderer 提交的引用
        return await runCompletionCommand('SaveWeeklyPlan',
          (_existing, input) => bundle.buildSaveWeeklyPlan(input),
          (s) => { bundle.assertWeeklyProvenance((id) => s.getObject(id), { actionId: String(cmd.input?.action_id ?? ''), phase: 'plan' }); return null; },
          64 * 1024);
      }
      if (cmd.command === 'ProposeWeeklyDirection') {
        const bundle = require('./vendor/kernel-main.cjs');
        // P0-1：行动/复盘/计划必须真实存在、active 且相互匹配（错配或已擦除 → 拒绝且零写入）
        return await runCompletionCommand('ProposeWeeklyDirection',
          (_existing, input) => bundle.buildProposeWeeklyDirection(input),
          (s) => { bundle.assertWeeklyProvenance((id) => s.getObject(id), {
            actionId: String(cmd.input?.action_id ?? ''),
            reflectionId: cmd.input?.reflection_id ?? null,
            planId: cmd.input?.plan_id ?? null,
            phase: 'candidate',
          }); return null; },
          32 * 1024);
      }
      if (cmd.command === 'ProposeWeeklyModel') {
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('ProposeWeeklyModel',
          (_existing, input) => bundle.buildProposeWeeklyModel(input),
          (s) => { bundle.assertWeeklyProvenance((id) => s.getObject(id), {
            actionId: String(cmd.input?.action_id ?? ''),
            reflectionId: cmd.input?.reflection_id ?? null,
            phase: 'candidate',
          }); return null; },
          32 * 1024);
      }
      if (cmd.command === 'DecideWeeklyProposal') {
        // 拒绝 / 暂缓：只做 ProposalRecord 状态转移，不晋升任何成长对象
        // P0-1：只允许本片（weekly-）候选；候选引用的出处仍存活（来源失效 → 拒绝且零写入）
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('DecideWeeklyProposal', (existingRec, input) => {
          bundle.assertWeeklyProposalLive(existingRec, (id) => getDataStorage().getObject(id));
          return bundle.buildWeeklyProposalDecision(existingRec, input);
        },
          (s) => (typeof s.getProposalRecord === 'function' ? s.getProposalRecord(String(cmd.input?.proposal_id ?? '')) : null),
          16 * 1024);
      }
      if (cmd.command === 'ConfirmWeeklyProposal') {
        // 确认晋升：ProposalRecord 状态转移 + 对象晋升必须在**同一权威事务**内完成
        // （goal 直接激活；model 走版本取代：新版本 version=old+1、previous_version_id=old.id、
        //  旧版本同事务置 superseded，不留双当前版本）。runCompletionCommand 只支持单 builder，
        //  这里按 syllabus-confirm 范式自写 enqueue + 一次 commitDomain。
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 ConfirmWeeklyProposal input' };
          }
          if (JSON.stringify(cmd.input).length > 32 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          // P0-3：幂等台账前置——同键同输入返回首次回执（与 D1 契约同形），不再撞状态机
          if (cmd.idempotencyKey) {
            const bundle0 = require('./vendor/kernel-main.cjs');
            const hit = store.lookupIdempotency(cmd.idempotencyKey, cmd.command, bundle0.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, changed: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          const proposalId = String(cmd.input?.proposal_id ?? '');
          const record = typeof store.getProposalRecord === 'function' ? store.getProposalRecord(proposalId) : null;
          if (!record) {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '候选不存在或已被清理' };
          }
          // P0-1：只裁决本片（weekly-）候选，且候选引用的出处仍存活（来源/行动/复盘失效 → 拒绝）
          {
            const bundleLive = require('./vendor/kernel-main.cjs');
            bundleLive.assertWeeklyProposalLive(record, (id) => store.getObject(id));
          }
          // 同 dimension 的当前有效 Model（供版本取代判定）：在队列内重读。
          // P0-3：发现两条以上当前 Model 属数据异常，fail-closed，绝不静默取第一条。
          const dimension = String(record?.proposed_object?.dimension ?? '');
          let existingModel = null;
          if (record.object_type === 'model' && dimension) {
            const current = store.getAllObjects().filter((o) => (
              o && o.type === 'model' && o.dimension === dimension && o.model_status !== 'superseded'
            ));
            if (current.length > 1) {
              return { ok: false, code: 'ERR_INVALID_STATE', message: '同一维度存在多条当前个人模型，拒绝自动选择，请先修正数据' };
            }
            existingModel = current[0] ?? null;
          }
          let built;
          try {
            built = bundle.buildConfirmWeeklyProposal(record, existingModel, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: '确认晋升不合法: ' + firstZodIssue(z) };
          }
          if (cmd.idempotencyKey) built.events.forEach((ev, i) => { ev.idempotency_key = cmd.idempotencyKey + ':' + i; });
          const upsertObjects = built.objects.filter((o) => !store.getObject(String(o.id)));
          const updateObjects = built.objects.filter((o) => store.getObject(String(o.id)));
          const res = store.commitDomain({
            command: 'ConfirmWeeklyProposal',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint: bundle.checksumOf(cmd.input),
            baseGeneration: cmd.baseGeneration,
            ...(upsertObjects.length ? { upsertObjects } : {}),
            ...(updateObjects.length ? { updateObjects } : {}),
            // 候选转 confirmed 与晋升对象同事务落桶，避免留下永久 pending 的候选。
            ...(built.record ? { proposalRecords: [built.record] } : {}),
            appendEvents: built.events,
          });
          return {
            ok: true,
            changed: true,
            receipt: res.receipt,
            objects: (res.objects ?? []).concat(res.updatedObjects ?? []),
            promoted: built.promoted,
            events: built.events,
            existing: Boolean(res.receipt.existing),
            // P0-2：回执带上确认后的候选记录（proposed_object 已与晋升对象对齐），供调用方核验。
            ...(built.record ? { record: built.record } : {}),
          };
        });
      }
      // ── M4 步 3：本周闭环只读快照（授权通道：只回本周候选与闭环事实，不下发未授权内容）──
      if (cmd.command === 'GetWeeklySnapshot') {
        const store = getDataStorage();
        const all = store.getAllObjects();
        const proposalRecords = typeof store.getProposalRecords === 'function' ? store.getProposalRecords() : [];
        const weeklyProposals = proposalRecords.filter((r) => r && typeof r.model_used === 'string' && r.model_used.startsWith('weekly-'));
        return {
          ok: true,
          proposals: weeklyProposals,
          actions: all.filter((o) => o && o.type === 'action'),
          reflections: all.filter((o) => o && o.type === 'reflection'),
          plans: all.filter((o) => o && o.type === 'derived_artifact' && o.artifact_type === 'plan'),
          goals: all.filter((o) => o && o.type === 'goal'),
          models: all.filter((o) => o && o.type === 'model'),
        };
      }
      // ── M4 步 4A：知识枝条（K1 候选 / K2 集合 / K3 确认知识 / K4 实践证据）──
      // 全部走单写队列 + 权威回执 + 幂等键 + 维护门；K1 候选只写 ProposalRecord，
      // 用户逐条确认后才晋升 knowledge_unit；来源/行动/复盘失效一律拒绝且零写入。
      if (cmd.command === 'ProposeKnowledgeUnit') {
        const bundle = require('./vendor/kernel-main.cjs');
        // 出处活体核验 + 候选与原文逐项匹配（P0-2）：
        //  - 来源文档必须存在且 active，且其当前正文 SHA 与登记摘要一致（旧摘要不放行）；
        //  - 提交的正文/excerpt/行号/字符偏移/类型必须能与「用同一算法从当前原文
        //    重新提取的候选」之一完全相等，防止「合法 digest + 伪造正文/位置」绕过。
        return await runCompletionCommand('ProposeKnowledgeUnit',
          (_existing, input) => bundle.buildProposeKnowledgeUnit(input),
          (s) => {
            const rid = (id) => s.getObject(id);
            const srcId = String(cmd.input?.source_document_id ?? '');
            bundle.assertKnowledgeSourceLive(rid, srcId, String(cmd.input?.source_digest ?? ''));
            bundle.assertKnowledgeCandidateMatchesSource(rid, srcId, {
              content: String(cmd.input?.content ?? ''),
              excerpt: String(cmd.input?.excerpt ?? ''),
              line_number: cmd.input?.line_number ?? null,
              char_position: cmd.input?.char_position ?? null,
              knowledge_kind: String(cmd.input?.knowledge_kind ?? ''),
            });
            return null;
          },
          32 * 1024);
      }
      if (cmd.command === 'ConfirmKnowledgeUnit') {
        // 确认晋升：ProposalRecord pending→confirmed + knowledge_unit 写入 + 确认事件（同一权威事务）
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('ConfirmKnowledgeUnit',
          (existingRec, input) => bundle.buildConfirmKnowledgeUnit(existingRec, (id) => getDataStorage().getObject(id), input),
          (s) => (typeof s.getProposalRecord === 'function' ? s.getProposalRecord(String(cmd.input?.proposal_id ?? '')) : null),
          32 * 1024);
      }
      if (cmd.command === 'RejectKnowledgeUnit') {
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('RejectKnowledgeUnit',
          (existingRec, input) => bundle.buildDecideKnowledgeProposal(existingRec, (id) => getDataStorage().getObject(id), input),
          (s) => (typeof s.getProposalRecord === 'function' ? s.getProposalRecord(String(cmd.input?.proposal_id ?? '')) : null),
          16 * 1024);
      }
      if (cmd.command === 'CreateKnowledgeCollection') {
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('CreateKnowledgeCollection',
          (_existing, input) => bundle.buildCreateKnowledgeCollection(input), null, 16 * 1024);
      }
      if (cmd.command === 'AddKnowledgeUnitToCollection') {
        const bundle = require('./vendor/kernel-main.cjs');
        // P0-3：集合成员活体核验——要加入的 unit 必须是 active 且已确认的 knowledge_unit，
        // 缺失/类型错误/已擦除/未确认一律拒绝且零写入（不产生悬空引用）。
        return await runCompletionCommand('AddKnowledgeUnitToCollection',
          (existingCol, input) => bundle.buildAddKnowledgeUnitToCollection(existingCol, input),
          (s) => {
            bundle.assertKnowledgeUnitLive((id) => s.getObject(id), String(cmd.input?.knowledge_unit_id ?? ''));
            return s.getObject(String(cmd.input?.collection_id ?? ''));
          }, 16 * 1024);
      }
      if (cmd.command === 'RemoveKnowledgeUnitFromCollection') {
        const bundle = require('./vendor/kernel-main.cjs');
        return await runCompletionCommand('RemoveKnowledgeUnitFromCollection',
          (existingCol, input) => bundle.buildRemoveKnowledgeUnitFromCollection(existingCol, input),
          (s) => s.getObject(String(cmd.input?.collection_id ?? '')), 16 * 1024);
      }
      if (cmd.command === 'AddKnowledgeCounterEvidence') {
        const bundle = require('./vendor/kernel-main.cjs');
        // B1：反证登记——anchor 与 target 都必须在队列内活体读取，且都是
        // active + confirmed 的 knowledge_unit；禁止自指；幂等追加 counter_evidence_ids。
        return await runCompletionCommand('AddKnowledgeCounterEvidence',
          (pair, input) => bundle.buildAddKnowledgeCounterEvidence(pair.anchor, pair.target, input),
          (s) => {
            const anchorId = String(cmd.input?.anchor_unit_id ?? '');
            const targetId = String(cmd.input?.target_unit_id ?? '');
            bundle.assertKnowledgeUnitLive((id) => s.getObject(id), anchorId);
            bundle.assertKnowledgeUnitLive((id) => s.getObject(id), targetId);
            return { anchor: s.getObject(anchorId), target: s.getObject(targetId) };
          }, 16 * 1024);
      }
      if (cmd.command === 'RecordKnowledgePractice') {
        const bundle = require('./vendor/kernel-main.cjs');
        // K4：只接受 active 已确认知识 + done 行动 + 属于该行动的 active 复盘（卡片 3.3/K4）
        return await runCompletionCommand('RecordKnowledgePractice',
          (_existing, input) => bundle.buildRecordKnowledgePractice(input),
          (s) => { bundle.assertKnowledgePracticeProvenance((id) => s.getObject(id), {
            knowledgeUnitId: String(cmd.input?.knowledge_unit_id ?? ''),
            actionId: String(cmd.input?.action_id ?? ''),
            reflectionId: String(cmd.input?.reflection_id ?? ''),
          }); return null; },
          32 * 1024);
      }
      // ── M4 步 4A：知识工作台只读快照（授权通道：只回知识链路事实，不下发未授权内容）──
      if (cmd.command === 'GetKnowledgeWorkbenchSnapshot') {
        const store = getDataStorage();
        const all = store.getAllObjects();
        const proposalRecords = typeof store.getProposalRecords === 'function' ? store.getProposalRecords() : [];
        const knowledgeProposals = proposalRecords.filter((r) => r && typeof r.model_used === 'string' && r.model_used.startsWith('knowledge-'));
        return {
          ok: true,
          proposals: knowledgeProposals,
          documents: all.filter((o) => o && o.type === 'document'),
          units: all.filter((o) => o && o.type === 'knowledge_unit'),
          collections: all.filter((o) => o && o.type === 'knowledge_collection'),
          practices: all.filter((o) => o && o.type === 'knowledge_practice'),
          actions: all.filter((o) => o && o.type === 'action'),
          reflections: all.filter((o) => o && o.type === 'reflection'),
          // P13：个人认识（model）只读清单——场景页据此列出可授权的认识（只给身份/版本/
          // 维度/范围/状态，正文与证据由成长页展示）。旧档没有 model 时返回空数组。
          models: all.filter((o) => o && o.type === 'model'),
          // P4/P10：问题枝条入口——工作台要能「打开同一个问题」，就必须先看到问题清单；
          // insights 是枝条上的判断（insight_status='candidate'），用于把修订串起来。
          questions: all.filter((o) => o && o.type === 'question'),
          insights: all.filter((o) => o && o.type === 'insight'),
        };
      }
      // ── M4 步 4B：知识关系 / 机会 / 情境草案（唯一权威实现 = kernel 三个纯函数；renderer 只消费 DTO）──
      if (cmd.command === 'GetKnowledgeInsights') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const all = store.getAllObjects();
        const units = all.filter((o) => o && o.type === 'knowledge_unit');
        const collections = all.filter((o) => o && o.type === 'knowledge_collection');
        const practices = all.filter((o) => o && o.type === 'knowledge_practice');
        const generation = typeof store.getGeneration === 'function' ? store.getGeneration() : 0;
        const anchorUnitId = typeof cmd.input?.anchor_unit_id === 'string' ? cmd.input.anchor_unit_id : '';
        const selectedIds = Array.isArray(cmd.input?.context_selected_ids)
          ? cmd.input.context_selected_ids.filter((x) => typeof x === 'string')
          : [];

        const anchorUnit = anchorUnitId ? (units.find((u) => u.id === anchorUnitId) ?? null) : null;
        const relations = anchorUnit
          ? bundle.suggestKnowledgeRelations(anchorUnit, units, collections, practices)
          : [];
        const opportunities = bundle.deriveKnowledgeOpportunities(units, collections, practices);

        let contextDraft = null;
        let contextDraftError = null;
        if (anchorUnitId) {
          try {
            contextDraft = bundle.compileKnowledgeContext(
              { type: 'knowledge_unit', id: anchorUnitId },
              selectedIds,
              (id) => store.getObject(id) ?? null,
              generation,
            );
          } catch (e) {
            // 锚点失效等 fail-closed 情形如实回报稳定码，不伪造草案
            contextDraftError = e && e.message ? String(e.message) : 'ERR_KNOWLEDGE_UNIT_UNAVAILABLE';
          }
        }

        return {
          ok: true,
          generation,
          anchor_unit_id: anchorUnitId || null,
          relations,
          opportunities,
          context_draft: contextDraft,
          context_draft_error: contextDraftError,
        };
      }
      // ── M4 Step 4C：Context Package 交接边界（只读预览；唯一权威实现 = kernel compileContextPackagePreview）──
      // 停在交接点：主进程只做「活体核验 + 调 kernel 编译 + 严格 DTO」，零写入、零模型调用、零 context_input；
      // 不把完整对象集合交给 renderer；renderer 伪造的 package 一律不被接受（每次都由本编译器重算）。
      if (cmd.command === 'GetKnowledgeContextPackagePreview') {
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const generation = typeof store.getGeneration === 'function' ? store.getGeneration() : 0;
        const purpose = typeof cmd.input?.purpose === 'string' ? cmd.input.purpose : '';
        const anchorType = cmd.input?.anchor?.type === 'knowledge_collection'
          ? 'knowledge_collection'
          : (cmd.input?.anchor?.type === 'knowledge_unit' ? 'knowledge_unit' : null);
        const anchorId = typeof cmd.input?.anchor?.id === 'string' ? cmd.input.anchor.id : '';
        const selectedIds = Array.isArray(cmd.input?.selected_ids)
          ? cmd.input.selected_ids.filter((x) => typeof x === 'string')
          : [];
        if (!purpose || !anchorType || !anchorId) {
          return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 purpose / anchor' };
        }
        // ── P2-2 二次收口（第 2 项）：场景预览与启动共用同一套授权/过滤/投影口径 ──
        // 真机反例：绑定确定性过滤的场景，预览按「过滤前」集合签发承诺，启动时主进程
        // 按过滤后集合交给 Broker，承诺对不上 → ERR_AGENT_PREVIEW_STALE，正常运行起不来。
        // 现在预览在场景上下文里就完成授权校验与过滤，并按**过滤后**集合编译与投影：
        // 界面看到的就是实际会送达的范围，启动核验的集合/承诺/回执都对应这一口径。
        const previewSceneInstanceId = typeof cmd.input?.scene_instance_id === 'string'
          ? cmd.input.scene_instance_id.trim()
          : '';
        // 四次收口：预览依据要绑定「发起窗口 + 受信会话」，否则同窗口另一实例、
        // 或另一窗口都能拿这张预览去启动。会话由主进程按 webContents 稳定签发。
        // 注意：这个 require 必须写在函数体内——模块作用域没有 getTrustedSessionId 绑定，
        // 写在外面会在运行时抛 ReferenceError（归属取证那次已经踩过一次）。
        const { getTrustedSessionId } = require('./lib/agent/agent-run-runtime.cjs');
        const previewWindowId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
        const previewSessionId = getTrustedSessionId(previewWindowId);
        let previewInstance = null;
        let previewCaps = [];
        let sceneScope = null;
        let effectiveSelectedIds = selectedIds;
        if (previewSceneInstanceId) {
          const SiPreview = require('./lib/scene/scene-instances.cjs');
          const previewSceneDir = path.join(app.getPath('userData'), 'growth-data');
          const previewInstanceRow = SiPreview.getInstance(previewSceneDir, previewSceneInstanceId);
          if (!previewInstanceRow) {
            return { ok: false, code: 'ERR_SCENE_INSTANCE_NOT_FOUND', message: '场景实例不存在，无法生成预览' };
          }
          if (previewInstanceRow.phase === 'closed') {
            return { ok: false, code: 'ERR_SCENE_INSTANCE_CLOSED', message: '场景实例已关闭，无法生成预览' };
          }
          previewInstance = previewInstanceRow;
          // 本次将请求的能力集由调用方给出（与启动时 task_directive.capability_ids 同源），
          // 缺省为空——预览与启动因此始终对同一集合说话，不会一方过滤、一方不过滤。
          previewCaps = Array.isArray(cmd.input?.capability_ids)
            ? cmd.input.capability_ids.filter((x) => typeof x === 'string').map((x) => x.trim())
            : [];
          const previewScope = sceneRunScopeModule.enforceRunScope({
            bundle,
            store,
            instance: previewInstanceRow,
            anchor: { type: anchorType, id: anchorId },
            selectedIds,
            capabilityIds: previewCaps,
            growthDataDir: previewSceneDir,
          });
          if (!previewScope.ok) {
            return { ok: false, code: previewScope.code, message: previewScope.message };
          }
          sceneScope = previewScope;
          effectiveSelectedIds = previewScope.effectiveSelectedIds;
        }
        try {
          // anchor 活体核验与逐项选择核验都在 kernel 编译器内完成（单一权威实现，fail-closed）；
          // 超限/失效/错型进入 blocked_items，不静默省略。
          const preview = bundle.compileContextPackagePreview(
            purpose,
            { type: anchorType, id: anchorId },
            effectiveSelectedIds,
            (id) => store.getObject(id) ?? null,
            generation,
          );
          const contextPackage = bundle.ContextPackagePreviewSchema.parse(preview);
          // M6A A2 closeout P0-1：附带给 AgentRun 用的活体投影承诺——renderer 只见
          // commitment/字节数/条目数/ID 集，不见正文；Broker 启动时会重算并做投影 CAS。
          // FINAL closeout P1-1：投影构建失败必须显式失败（固定脱敏错误码），
          // 不得吞错后以 ok:true + agent_projection:null 伪装成功预览。
          // FINAL closeout P0-1（零投影边界）：requested_ids 与 delivered_ids 显式分离——
          // 前者是原始请求集（expected_delivered_ids 的 CAS 口径），后者是 entries 实况
          // （blocked/容器不在内），二者不得混用。
          const { buildKnowledgeProjection } = require('./lib/agent/knowledge-projection.cjs');
          const requestedIds = [...new Set([preview.anchor.id, ...preview.selected_items.map((item) => item.object_id)])];
          let agentProjection;
          try {
            const projection = buildKnowledgeProjection({ store, purpose, preview, deliveredIds: requestedIds });
            agentProjection = {
              projection_commitment: projection.commitment,
              byte_count: projection.byteCount,
              entry_count: projection.projection.entries.length,
              blocked_count: projection.blockedCount,
              requested_ids: projection.requestedIds,
              delivered_ids: projection.projectedIds,
            };
          } catch {
            return { ok: false, code: 'ERR_AGENT_PROJECTION_UNAVAILABLE', message: 'knowledge projection unavailable' };
          }
          return {
            ok: true,
            generation,
            context_package: contextPackage,
            agent_projection: agentProjection,
            // P2-2 二次收口（第 2 项）：场景预览把「实际会送达 / 被绑定能力剔除」一并展示，
            // 界面据此在启动前就能看见范围（不再等到启动才发现承诺不符）。
            scene_scope: sceneScope
              ? {
                effective_selected_ids: sceneScope.effectiveSelectedIds,
                invoked_capability_ids: sceneScope.invokedCapabilityIds,
                filtered_out: sceneScope.filter ? sceneScope.filter.filtered_out : [],
                // P11 收口第 1 项：外部能力不只是「被点名」，它在这一步真的跑了——
                // 把版本、制品摘要、规则版本与剔除规模一并回给界面，用户确认前就能核对。
                external_capability_evidence: Array.isArray(sceneScope.external) ? sceneScope.external : [],
                // P12 / 2A：来源授权摘要（由当前权威重算，与启动回执逐字一致），
                // 界面据此展示「这次实际用了哪些来源、什么范围」，不含正文。
                source_context: Array.isArray(sceneScope.sceneSourceContext) ? sceneScope.sceneSourceContext : [],
                // P13：个人认识授权摘要（由当前权威重算，与启动回执逐字一致），
                // 界面据此展示「这次实际带回哪条认识、什么范围」，不含正文。
                model_context: Array.isArray(sceneScope.sceneModelContext) ? sceneScope.sceneModelContext : [],
                // P13 收口卡 2：一条由已授权且适用的认识**实际推导**的本地建议。
                // 只给用户看：不进外发集合、不进投影、不落盘、不回执。
                model_suggestion: sceneScope.sceneModelSuggestion || null,
              }
              : null,
            // P2-2 四次收口：场景预览签发一张短期依据，绑定实例 / 配置修订 / 窗口 / 会话 /
            // 实际送达集合与承诺。启动必须带这张依据并通过逐项核验，否则「普通预览」
            // 或「别的实例的预览」都能拿来启动本实例（三次复验的三条反例）。
            // 普通思辨预览（无实例身份）不签发依据，行为与既有入口一致。
            scene_preview: previewSceneInstanceId
              ? (() => {
                const issued = scenePreviewLedger.issue({
                  instance_id: previewSceneInstanceId,
                  instance_revision: previewInstance.revision,
                  window_id: previewWindowId,
                  session_id: previewSessionId,
                  purpose,
                  anchor_type: anchorType,
                  anchor_id: anchorId,
                  selected_ids: effectiveSelectedIds,
                  capability_ids: previewCaps,
                  selection_commitment: contextPackage.selection_commitment,
                  projection_commitment: agentProjection.projection_commitment,
                  generation,
                  delivered_ids: agentProjection.requested_ids,
                });
                return { preview_id: issued.preview_id, expires_at: issued.expires_at, instance_revision: previewInstance.revision };
              })()
              : null,
          };
        } catch (e) {
          // 锚点失效等 fail-closed 情形如实回报稳定码，不伪造 package
          return { ok: false, code: e && e.message ? String(e.message) : 'ERR_PAYLOAD', message: 'context package preview failed' };
        }
      }
      // ── 场景工作台 W1：从一句需求到可确认工作台（只读推荐与装配，零模型调用）──
      // 推荐与装配是纯逻辑（electron/lib/scenario/scenario-recommender.cjs）：
      // 需求文本 ↔ 现有可读知识对象/已启用能力做确定性匹配；装配只校验与选锚点，
      // 后续 Context Package 预览仍走 GetKnowledgeContextPackagePreview（活体核验单一权威）。
      if (cmd.command === 'ScenarioRecommend' || cmd.command === 'ScenarioAssemble') {
        const { recommendForRequest, assembleScenarioWorkbench } = require('./lib/scenario/scenario-recommender.cjs');
        const store = getDataStorage();
        const objects = store.getAllObjects().filter((o) => (
          o && typeof o.id === 'string'
          && ['document', 'knowledge_unit', 'knowledge_collection', 'knowledge_practice'].includes(o.type)
        ));
        const vendor = require('./vendor/kernel-main.cjs');
        // 评审 3：推荐池只含内置能力——pi-deliberation-runtime 是运行本身
        // （Broker 第 8 步无条件预检），不是用户可勾选的工具能力。
        // P11：已安装且裁决通过的外部 Skill 也进同一池——它同样是「用户可勾选的工具能力」。
        // 目录读失败/字节损坏/已停用/未通过裁决的条目由目录自己剔除并给出 skipped 原因，
        // 这里不做二次判断，避免两处口径漂移。
        let externalManifests = [];
        try {
          externalManifests = require('./lib/external-skill/external-capability-catalog.cjs')
            .listForWorkbench(path.join(app.getPath('userData'), 'growth-data'));
        } catch (err) {
          externalManifests = [];
        }
        const capabilities = [
          ...vendor.BUILTIN_CAPABILITY_MANIFESTS,
          ...externalManifests,
        ].filter((c) => c && c.status !== 'disabled');
        const now = () => new Date();
        try {
          if (cmd.command === 'ScenarioRecommend') {
            return {
              ok: true,
              recommendation: recommendForRequest({
                requestText: cmd.input?.request_text,
                objects,
                capabilities,
                now,
              }),
            };
          }
          return {
            ok: true,
            workbench: assembleScenarioWorkbench({
              requestText: cmd.input?.request_text,
              selectedMaterialIds: Array.isArray(cmd.input?.selected_material_ids) ? cmd.input.selected_material_ids : [],
              selectedCapabilityIds: Array.isArray(cmd.input?.selected_capability_ids) ? cmd.input.selected_capability_ids : [],
              anchorId: typeof cmd.input?.anchor_id === 'string' ? cmd.input.anchor_id : undefined,
              objects,
              capabilities,
              now,
            }),
          };
        } catch (err) {
          return { ok: false, code: err && err.code ? err.code : 'ERR_SCENARIO_INTERNAL', message: 'scenario command failed' };
        }
      }
      // ── 场景工作台 W1 · 运行确认（评审 4 轮卡第 1/3 项）──
      // 输入 = 用户在装配页明确勾选后的最终选择（推荐只是建议，外发以这里的勾选为准）。
      // 主进程活体核验（材料仍 active、能力已登记且启用）→ deterministic-filter 实际
      // 处理（能力可观察结果，过滤结果随确认单回显到工作台）→ 按最终知识集签发
      // 一次性确认单（10 分钟有效）。AgentRunStart 对 action_step_draft 运行强制消费。
      if (cmd.command === 'ScenarioConfirmRun') {
        const store = getDataStorage();
        const vendor = require('./vendor/kernel-main.cjs');
        const { createScenarioConfirmation, applyDeterministicFilter, FILTER_CAPABILITY_ID } = require('./lib/scenario/scenario-recommender.cjs');
        const now = () => new Date();
        try {
          const requestText = String(cmd.input?.request_text ?? '');
          const capabilityIds = Array.isArray(cmd.input?.capability_ids) ? cmd.input.capability_ids.map(String) : [];
          const knowledgeIds = Array.isArray(cmd.input?.knowledge_ids) ? [...new Set(cmd.input.knowledge_ids.map(String))] : [];
          const anchorInput = cmd.input?.anchor;
          if (!requestText || requestText.length > 500) {
            throw Object.assign(new Error('request text required (<=500 chars)'), { code: 'ERR_SCENARIO_REQUEST_EMPTY' });
          }
          const builtinManifests = Array.isArray(vendor.BUILTIN_CAPABILITY_MANIFESTS) ? vendor.BUILTIN_CAPABILITY_MANIFESTS : [];
          // P11：确认单也必须认外部 Skill——否则「推荐里能看到、确认时被判不可用」。
          // 与 ScenarioRecommend 同一份目录口径（目录自己剔除坏条目）。
          let externalManifestsForConfirm = [];
          try {
            externalManifestsForConfirm = require('./lib/external-skill/external-capability-catalog.cjs')
              .listForWorkbench(path.join(app.getPath('userData'), 'growth-data'));
          } catch (err) {
            externalManifestsForConfirm = [];
          }
          const manifests = [...builtinManifests, ...externalManifestsForConfirm];
          for (const id of capabilityIds) {
            const manifest = manifests.find((m) => m && m.capability_id === id);
            if (!manifest || manifest.status === 'disabled') {
              throw Object.assign(new Error(`capability not available: ${id}`), { code: 'ERR_SCENARIO_CAPABILITY_NOT_APPLICABLE' });
            }
          }
          for (const id of knowledgeIds) {
            const obj = store.getObject(id);
            if (!obj || obj.status === 'archived') {
              throw Object.assign(new Error(`knowledge unavailable: ${id}`), { code: 'ERR_SCENARIO_MATERIAL_UNAVAILABLE' });
            }
          }
          // 能力实际参与（可观察）：deterministic-filter 对本次将外发的知识正文做确定性体检。
          let effectiveKnowledgeIds = knowledgeIds;
          let capabilityEffects = null;
          if (capabilityIds.includes(FILTER_CAPABILITY_ID)) {
            const entries = knowledgeIds.map((id) => {
              const obj = store.getObject(id);
              return { object_id: id, title: obj && obj.title ? obj.title : '', content: obj && typeof obj.content === 'string' ? obj.content : '' };
            });
            const result = applyDeterministicFilter({ knowledgeEntries: entries });
            effectiveKnowledgeIds = result.kept_ids;
            capabilityEffects = { capability_id: result.capability_id, filtered_out: result.filtered_out, kept_ids: result.kept_ids };
            if (effectiveKnowledgeIds.length === 0) {
              throw Object.assign(new Error('all knowledge filtered by capability'), { code: 'ERR_SCENARIO_FILTERED_EMPTY' });
            }
          }
          // P11 收口第 1 项：外部 Skill 在确认分支也必须**真执行**。
          // 复验反例：此前这里只把外部能力 ID 放进任务指令，一个字节都没处理——
          // 「能力已启用」在 W4 路径上无法证伪。现在与长期场景共用 runner 同一份实现，
          // 证据随确认单一起回到界面，用户批准前就能核对版本、制品摘要与剔除规模。
          let externalEvidence = [];
          const externalRequested = capabilityIds.filter((id) => id.startsWith('external.'));
          if (externalRequested.length > 0) {
            const runner = require('./lib/external-skill/external-skill-runner.cjs');
            const growthDirForExternal = path.join(app.getPath('userData'), 'growth-data');
            const boundVersions = new Map();
            for (const manifest of manifests) {
              if (manifest && externalRequested.includes(manifest.capability_id)) {
                boundVersions.set(manifest.capability_id, String(manifest.version ?? ''));
              }
            }
            for (const capabilityId of externalRequested) {
              const texts = [];
              for (const id of effectiveKnowledgeIds) {
                const obj = store.getObject(id) ?? null;
                if (!obj) continue;
                if (typeof obj.content === 'string' && obj.content) texts.push(obj.content);
                if (typeof obj.title === 'string' && obj.title) texts.push(obj.title);
              }
              const ran = runner.runExternalCapability({
                growthDataDir: growthDirForExternal,
                capabilityId,
                texts,
                boundVersion: boundVersions.get(capabilityId) ?? '',
              });
              if (!ran.ok) {
                throw Object.assign(new Error(ran.message), { code: ran.code });
              }
              externalEvidence.push(ran.evidence);
            }
          }
          // 锚点必须仍在最终外发集内（被过滤则回退第一个保留项）。
          let anchor = anchorInput && typeof anchorInput === 'object' && anchorInput.id
            ? { type: String(anchorInput.type), id: String(anchorInput.id) }
            : { type: 'knowledge_unit', id: effectiveKnowledgeIds[0] };
          if (!effectiveKnowledgeIds.includes(anchor.id)) {
            anchor = { type: 'knowledge_unit', id: effectiveKnowledgeIds[0] };
          }
          // W4 补验 1（四轮卡）：确认单签发时就把「这次运行属于哪个工作台会话」签进事实。
          // 运行归属是确认单的一部分——启动必须复核、放弃只认这条绑定；缺绑定即拒绝启动，
          // 改绑（拿 B 的会话去启动 A 的确认单）由事实核验直接拦下。
          const confirmWorkbenchSessionId = typeof cmd.input?.workbench_session_id === 'string'
            ? cmd.input.workbench_session_id.trim()
            : '';
          if (!confirmWorkbenchSessionId) {
            throw Object.assign(new Error('workbench session required'), { code: 'ERR_AGENT_RUN_UNBOUND' });
          }
          const { getSession: getWorkbenchSession } = require('./lib/workbench/workbench-sessions.cjs');
          const confirmWorkbenchSession = getWorkbenchSession(
            path.join(app.getPath('userData'), 'growth-data'),
            confirmWorkbenchSessionId,
          );
          if (!confirmWorkbenchSession) {
            throw Object.assign(new Error('workbench session not found'), { code: 'ERR_SESSION_NOT_FOUND' });
          }
          if (confirmWorkbenchSession.phase === 'archived' || confirmWorkbenchSession.phase === 'abandoned') {
            throw Object.assign(new Error('workbench session closed'), { code: 'ERR_SESSION_TERMINAL' });
          }
          // 评审 5 轮卡：确认单绑定最终投影承诺——主进程按最终锚点+最终知识集
          // （与 Broker 同口径）重算投影，承诺进入确认单事实；消费端复核。
          const { getTrustedSessionId } = require('./lib/agent/agent-run-runtime.cjs');
          const confirmWebContentsId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
          const confirmSessionId = getTrustedSessionId(confirmWebContentsId);
          let projectionCommitment;
          try {
            const computed = computeScenarioRunProjection(store, { anchor, selectedIds: effectiveKnowledgeIds });
            projectionCommitment = computed.projectionCommitment;
          } catch {
            throw Object.assign(new Error('knowledge projection unavailable'), { code: 'ERR_AGENT_PROJECTION_UNAVAILABLE' });
          }
          // W1 最后一轮收口：预览中的模型信息取自主进程实际路由（不再由渲染端猜测）。
          // 路由承诺签进确认单——确认后凭据/供应商/端点变化 → 启动与外发前核验失败。
          const modelRoute = resolveAgentModelRoute();
          const modelRouteCommitment = routeCommitmentOf(modelRoute);
          const confirmation = createScenarioConfirmation({
            requestText,
            capabilityIds,
            knowledgeIds: effectiveKnowledgeIds,
            anchor,
            windowId: confirmWebContentsId,
            sessionId: confirmSessionId,
            workbenchSessionId: confirmWorkbenchSessionId,
            projectionCommitment,
            modelRouteCommitment,
            // P11 第四轮收口（卡 1）：把本次真执行的外部能力身份（ID+版本+制品摘要）
            // 签进确认单事实；启动时重读安装权威比对，停用/更新/回滚即 MISMATCH。
            externalCapabilityIdentity: externalEvidence,
            now,
          });
          issueScenarioConfirmation(confirmation);
          return {
            ok: true,
            confirmation,
            capability_effects: capabilityEffects,
            effective_knowledge_ids: effectiveKnowledgeIds,
            external_capability_evidence: externalEvidence,
            model_route: modelRoute,
          };
        } catch (err) {
          return { ok: false, code: err && err.code ? err.code : 'ERR_SCENARIO_INTERNAL', message: 'scenario confirm failed' };
        }
      }
      // ── M5B：互动学习室（OpenMAIC 真实引擎 PoC）──
      // 可信 SceneSession + 一次性票据（Scene Broker）+ M5A 合同预检 + 独立 Worker + SceneReceipt。
      // renderer 永远拿不到票据与 vendor 路径；Context Package 一律由主进程重算。
      const SCENE_COMMANDS = ['ScenePreview', 'SceneDescribe', 'SceneStart', 'SceneStatus', 'SceneDecide', 'SceneCancel', 'SceneExit', 'SceneHandoffRequest'];
      if (SCENE_COMMANDS.includes(cmd.command)) {
        const { getSceneController } = require('./lib/scene/scene-runtime.cjs');
        const controller = getSceneController(getDataStorage);
        const webContentsId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
        try {
          if (cmd.command === 'ScenePreview') return controller.preview(cmd.input, webContentsId);
          if (cmd.command === 'SceneDescribe') return controller.describe();
          if (cmd.command === 'SceneStart') return controller.start(cmd.input, webContentsId);
          if (cmd.command === 'SceneStatus') return controller.status(cmd.input, webContentsId);
          if (cmd.command === 'SceneDecide') return controller.decide(cmd.input, webContentsId);
          if (cmd.command === 'SceneCancel') return controller.cancel(cmd.input, webContentsId);
          if (cmd.command === 'SceneExit') return controller.exit(cmd.input, webContentsId);
          if (cmd.command === 'SceneHandoffRequest') return controller.requestHandoff(cmd.input, webContentsId);
        } catch (err) {
          return { ok: false, code: err && err.code ? err.code : 'ERR_SCENE_INTERNAL', message: 'scene command failed' };
        }
      }
      // ── M6A A2：Trusted AgentRun Broker（受控思辨实验入口）──
      // 主进程唯一编排者：Context Package 一律重算（renderer 伪造无效）+ 三重 CAS + 能力预检 + 一次性票据 + harness 运行。
      // renderer 只能提交「选择意图」（purpose/anchor/selected_ids/expected_*），永远拿不到票据、worker 句柄与工具白名单。
      const AGENT_RUN_COMMANDS = ['AgentRunStart', 'AgentRunStatus', 'AgentRunCancel'];
      if (AGENT_RUN_COMMANDS.includes(cmd.command)) {
        const vendorKernel = require('./vendor/kernel-main.cjs');
        const { getAgentRunBroker, getTrustedSessionId } = require('./lib/agent/agent-run-runtime.cjs');
        // 场景工作台 W1：能力清单（内置能力）随 Broker 首建登记；模型桥走经授权的
        // ModelGateway 路径（未配置凭据时自动回退确定性双）。
        // P11：外部 Skill 投影出的能力与其项目卡也必须在**首建**时进同一注册表——
        // Broker 是单例，注册表首建后不再重建；漏了这一步，任务指令引用的外部能力
        // 会在启动核验里被判「未登记」（ERR_CAPABILITY_DENIED），而推荐池里却看得到。
        const brokerCapabilityManifests = Array.isArray(vendorKernel.BUILTIN_CAPABILITY_MANIFESTS)
          ? [...vendorKernel.BUILTIN_CAPABILITY_MANIFESTS]
          : [];
        const brokerReferenceCards = [];
        try {
          const externalCatalogForBroker = require('./lib/external-skill/external-capability-catalog.cjs').listForScene(
            path.join(app.getPath('userData'), 'growth-data'),
          );
          brokerCapabilityManifests.push(...externalCatalogForBroker.manifests);
          if (externalCatalogForBroker.card) brokerReferenceCards.push(externalCatalogForBroker.card);
        } catch {
          // 目录读失败只意味着「这次没有外部能力」；内置能力与普通思辨不受影响。
        }
        const broker = getAgentRunBroker(getDataStorage, {
          capabilityManifests: brokerCapabilityManifests,
          referenceCards: brokerReferenceCards,
          createModelBridge: createAgentModelBridgeFactory(),
          // W1 最后一轮收口：票据/回执的 model_route 由主进程实际路由判定——
          // 真实 provider 仅用于已确认（确认单已消费）的场景工作台运行。
          resolveModelRouteMode: ({ task_directive: directive }) => {
            if (!directive || directive.expected_output !== 'action_step_draft') return 'deterministic_gateway_double';
            return resolveAgentModelRoute().ok ? 'real_provider' : 'deterministic_gateway_double';
          },
          // P2-2：运行终态 → 场景运行摘要落盘。只按主进程归属台账结算——
          // 未登记的运行（普通思辨、无实例归属）不写任何摘要；写盘失败只记日志，
          // 绝不反向影响运行终态与回执。
          onRunFinished: handleAgentRunFinished,
        });
        // P11 收口第 3 项：单例已存在时上面的清单参数不会生效（只在首建时读一次）。
        // 复验反例：先跑普通思辨 → 再安装 Skill → 同一进程里新能力永远进不来。
        // 每次进入运行命令都补登记一次（幂等：已在册的跳过），安装后无需重启即可调用。
        try {
          const { registerCapabilitiesIntoBroker } = require('./lib/agent/agent-run-runtime.cjs');
          registerCapabilitiesIntoBroker({
            referenceCards: brokerReferenceCards,
            capabilityManifests: brokerCapabilityManifests,
          });
        } catch {
          // 补登记失败只意味着「这次没带进新能力」；已登记的能力与普通思辨不受影响。
        }
        const webContentsId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
        try {
          if (cmd.command === 'AgentRunStart') {
            // 评审 4 轮卡第 1 项：场景工作台运行（action_step_draft）必须先消费主进程
            // 签发的运行确认单（ScenarioConfirmRun 签发、单次有效、事实逐项核验）——
            // 预览后修改需求/能力/材料、或授权被撤销 → 核验失败，模型外发为零。
            // 旧「受控思辨」入口没有 task_directive → 不经过此门（保持确定性双原路由）。
            const runInput = cmd.input || {};
            const taskDirective = runInput.task_directive;
            // W4 启动授权卡（第 1 项）：授权状态严格限于当前请求——每次 AgentRunStart
            // 都必须从空值重新签发，绝不继承上一轮运行的确认单（本函数无 'use strict'，
            // 旧写法直接赋值会落成隐式全局，使后续普通思辨的运行票据带着上一轮的
            // confirmation_id 与路由承诺）。
            let scenarioAuthorization = null;
            // P11 第四轮收口（卡 2）：W4 路径本次真执行外部能力的证据（消费确认单成功后才产生）。
            let w4ExternalEvidence = [];
            // W4 补验 1（四轮卡）：workbench_session_id 是主进程层的归属凭据，不进 Broker/内核
            // 契约（strict），在这里先取出来：既用于与确认单事实比对，也用于登记运行绑定。
            const workbenchSessionId = typeof runInput.workbench_session_id === 'string'
              ? runInput.workbench_session_id.trim()
              : '';
            const isConfirmedScenarioRun = !!(taskDirective && taskDirective.expected_output === 'action_step_draft');
            if (isConfirmedScenarioRun) {
              // 缺绑定 → 该运行无法被任何工作台证明归属，一律不启动（不外发）。
              if (!workbenchSessionId) {
                return { ok: false, code: 'ERR_AGENT_RUN_UNBOUND', message: '缺少工作台会话绑定，拒绝启动' };
              }
              // W4 启动授权卡（第 3 项）：消费确认单并启动前重读会话——确认单签发之后
              // 会话可能被归档或放弃；这类旧确认单必须被拒，且拒绝发生在消费之前
              // （确认单不被白白消耗）与 startRun 之前（运行数不增、外发为零）。
              const WbsPre = require('./lib/workbench/workbench-sessions.cjs');
              const preDir = path.join(app.getPath('userData'), 'growth-data');
              const preSession = WbsPre.getSession(preDir, workbenchSessionId);
              if (!preSession) {
                return { ok: false, code: 'ERR_SESSION_NOT_FOUND', message: '发起运行的工作台会话不存在或已过期，拒绝启动' };
              }
              if (preSession.phase === 'archived' || preSession.phase === 'abandoned') {
                return { ok: false, code: 'ERR_SESSION_TERMINAL', message: '工作台会话已归档或已放弃，拒绝启动' };
              }
              // 评审 5 轮卡：消费前由主进程按同一口径重算最终投影——确认单必须
              // 绑定同一窗口、同一受信会话、同一锚点与同一投影承诺，单次消费。
              // 任一不符（换窗/换锚点/正文变化/重放）→ 稳定码失败，provider 调用为零。
              // 四轮卡：确认单还签入了 workbench_session_id——改绑（拿 B 的会话启动
              // A 的确认单）由事实核验直接拦下。
              const scenarioAnchor = runInput.anchor && typeof runInput.anchor === 'object'
                ? { type: String(runInput.anchor.type), id: String(runInput.anchor.id) }
                : { type: '', id: '' };
              let projectionCommitment;
              try {
                const computed = computeScenarioRunProjection(getDataStorage(), {
                  anchor: scenarioAnchor,
                  selectedIds: Array.isArray(runInput.selected_ids) ? runInput.selected_ids : [],
                });
                projectionCommitment = computed.projectionCommitment;
              } catch (err) {
                throw Object.assign(new Error('knowledge projection unavailable'), { code: (err && err.code) || 'ERR_AGENT_PROJECTION_UNAVAILABLE' });
              }
              // W1 最后一轮收口：按「当时的实际路由」复核确认单——确认后凭据/
              // 供应商/端点被改动 → MISMATCH，模型外发为零；随后把
              // {confirmation_id, model_route_commitment} 随运行下发，桥在每次
              // 真实外发前再次核验（运行期间路由被改 → 稳定码失败）。
              const authorizedRoute = resolveAgentModelRoute();
              const authorizedRouteCommitment = routeCommitmentOf(authorizedRoute);
              // P11 第四轮收口（卡 1）：启动前从安装权威重读外部能力身份——
              // 停用/更新/回滚后旧确认单签入的身份与当前不符 → MISMATCH，零启动零调用。
              // 关键：读的是当前磁盘权威，不是调用方 self-report，Broker 注册表也不参与判定。
              const currentExternalIdentity = readCurrentExternalCapabilityIdentity(
                path.join(app.getPath('userData'), 'growth-data'),
                taskDirective.capability_ids,
              );
              consumeScenarioConfirmation({
                confirmationId: runInput.scenario_confirmation_id,
                requestText: taskDirective.request_text,
                capabilityIds: taskDirective.capability_ids,
                knowledgeIds: Array.isArray(runInput.selected_ids) ? runInput.selected_ids.map(String) : [],
                anchor: scenarioAnchor,
                windowId: webContentsId,
                sessionId: getTrustedSessionId(webContentsId),
                workbenchSessionId,
                projectionCommitment,
                modelRouteCommitment: authorizedRouteCommitment,
                externalCapabilityIdentity: currentExternalIdentity,
              });
              // P11 第四轮收口（卡 2）：确认单消费成功（身份已比对当前安装权威）后，
              // 才在启动路径真执行外部能力并留下证据。停用/更新/回滚 → 上面的 consume
              // 已抛 MISMATCH，这里根本不执行（零调用）。
              try {
                w4ExternalEvidence = executeW4ExternalCapabilities(
                  path.join(app.getPath('userData'), 'growth-data'),
                  taskDirective.capability_ids,
                  Array.isArray(runInput.selected_ids) ? runInput.selected_ids.map(String) : [],
                );
              } catch (extErr) {
                return {
                  ok: false,
                  code: (extErr && extErr.code) || 'ERR_EXTERNAL_SKILL_UNAVAILABLE',
                  message: (extErr && extErr.message) || '外部能力此刻不可用，拒绝启动',
                };
              }
              scenarioAuthorization = {
                confirmation_id: String(runInput.scenario_confirmation_id),
                model_route_commitment: authorizedRouteCommitment,
              };
            }
            // P0-2：startRun 同步校验 + 四重 CAS + 票据后立即返回 {status:'running'}；
            // 运行在 Broker 后台推进，renderer 用 AgentRunStatus(run_id) 轮询至终态。
            // P1-1：session 由主进程按 webContents 稳定签发（不接受 renderer 自报）。
            // workbenchSessionId 已在上方取出（归属凭据），这里只做剥离与绑定登记。
            let brokerInput = runInput;
            if ('workbench_session_id' in runInput || 'scene_instance_id' in runInput || 'scene_preview_id' in runInput) {
              const { workbench_session_id: _dropWb, scene_instance_id: _dropScene, scene_preview_id: _dropPreview, ...rest } = runInput;
              brokerInput = rest;
            }
            // ── P2-2：长期场景实例的运行（可选归属）──
            // scene_instance_id 是主进程层的实例归属凭据（同 workbench_session_id 的地位），
            // 不进 Broker/内核契约。启动前先做运行前复核：实例必须 active，能力版本与
            // 资料授权必须仍然成立（P11/P12 接缝）——不通过则零启动、零外发。
            const sceneInstanceId = typeof runInput.scene_instance_id === 'string'
              ? runInput.scene_instance_id.trim()
              : '';
            let sceneInstance = null;
            // P2-2 定向收口（第 1 项）：本次运行的实际外发范围（受实例授权约束后的结果）。
            let sceneScope = null;
            if (sceneInstanceId) {
              const SiPre = require('./lib/scene/scene-instances.cjs');
              const sceneDir = path.join(app.getPath('userData'), 'growth-data');
              sceneInstance = SiPre.getInstance(sceneDir, sceneInstanceId);
              if (!sceneInstance) {
                return { ok: false, code: 'ERR_SCENE_INSTANCE_NOT_FOUND', message: '场景实例不存在，拒绝启动' };
              }
              if (sceneInstance.phase === 'closed') {
                return { ok: false, code: 'ERR_SCENE_INSTANCE_CLOSED', message: '场景实例已关闭，拒绝启动' };
              }
              if (sceneInstance.phase !== 'active') {
                return {
                  ok: false,
                  code: 'ERR_SCENE_INSTANCE_PHASE',
                  message: sceneInstance.phase === 'paused'
                    ? '场景实例已暂停，请先重开后再启动运行'
                    : '场景实例尚未进入（请先「进入」完成运行前复核）',
                };
              }
              // 登记范围此刻是否仍然成立（能力版本 / 资料来源活体）。
              const scenePrecheck = precheckSceneInstanceScope(vendorKernel, sceneInstance);
              if (!scenePrecheck.ok) return scenePrecheck;
              // 定向收口（第 1 项核心）：把运行绑定到这个实例的**当次授权**——
              // 用实例已授权资料与已绑定能力约束实际送达的知识、锚点与所请求能力。
              // 派生知识的文档出处也在这里校验；绑定能力（确定性过滤）在此真实执行。
              // 任一不通过 → 拒绝启动（运行数不增、模型外发为零）。
              // 第四轮收口：先用 planRunScope 做**纯判定**（不执行外部能力）。
              // 外部能力的真执行必须等到预览依据 consume 通过之后——否则真机反例
              // 「退出预览后提交旧依据」虽被正确拒绝、运行数未增，runner 却已被多调用一次。
              const sceneScopeResult = sceneRunScopeModule.planRunScope({
                bundle: vendorKernel,
                store: getDataStorage(),
                instance: sceneInstance,
                anchor: runInput.anchor && typeof runInput.anchor === 'object'
                  ? { type: String(runInput.anchor.type), id: String(runInput.anchor.id) }
                  : { type: '', id: '' },
                selectedIds: Array.isArray(runInput.selected_ids) ? runInput.selected_ids.map(String) : [],
                capabilityIds: Array.isArray(taskDirective && taskDirective.capability_ids)
                  ? taskDirective.capability_ids.map(String)
                  : [],
                growthDataDir: sceneDir,
              });
              if (!sceneScopeResult.ok) {
                return { ok: false, code: sceneScopeResult.code, message: sceneScopeResult.message };
              }
              sceneScope = sceneScopeResult;
              // 绑定能力实际收缩了外发集 → 后续投影/送达必须按收缩后的集合重算，
              // 否则摘要与票据仍会按「未过滤」的集合说话（配置数冒充实际送达）。
              const scopedIds = sceneScopeResult.effectiveSelectedIds;
              const originalIds = Array.isArray(runInput.selected_ids) ? runInput.selected_ids.map(String) : [];
              const sameSet = scopedIds.length === originalIds.length
                && scopedIds.every((id) => originalIds.includes(id));
              if (!sameSet) {
                brokerInput = { ...brokerInput, selected_ids: scopedIds };
              }
              // ── P2-2 四次收口（唯一项）：启动必须凭「本次实例的、当前配置版本的、本窗口的」预览依据 ──
              // 三次复验的三条反例（普通预览启动 B / A 的预览启动 B / B 改配置后用旧预览启动 B）
              // 都是因为主进程只比对通用 Context Package 承诺，而承诺不绑定实例、配置版本、
              // 窗口会话与实际送达范围——两份资料范围相同就能通过。
              // 现在核验：依据由主进程签发 → 未过期未消费未作废 → 实例/修订/窗口/会话/
              // 用途锚点/能力集/送达集合/两个承诺/代次逐项一致。任一不符在 broker.startRun
              // 之前返回稳定码（零运行、零外发）。
              const scenePreviewId = typeof runInput.scene_preview_id === 'string'
                ? runInput.scene_preview_id.trim()
                : '';
              if (!scenePreviewId) {
                return {
                  ok: false,
                  code: 'ERR_SCENE_PREVIEW_REQUIRED',
                  message: '场景运行必须先「查看实际范围」并确认启动（缺少主进程签发的预览依据）',
                };
              }
              let previewReceipt = null;
              try {
                previewReceipt = scenePreviewLedger.consume(scenePreviewId, {
                  instance_id: sceneInstance.instance_id,
                  instance_revision: sceneInstance.revision,
                  window_id: webContentsId,
                  session_id: getTrustedSessionId(webContentsId),
                  purpose: String(runInput.purpose ?? ''),
                  anchor_type: String((runInput.anchor && runInput.anchor.type) || ''),
                  anchor_id: String((runInput.anchor && runInput.anchor.id) || ''),
                  selected_ids: sceneScopeResult.effectiveSelectedIds,
                  capability_ids: Array.isArray(taskDirective && taskDirective.capability_ids)
                    ? taskDirective.capability_ids.map(String)
                    : [],
                  selection_commitment: String(runInput.expected_commitment ?? ''),
                  projection_commitment: String(runInput.expected_projection_commitment ?? ''),
                  generation: Number(runInput.expected_generation ?? 0) || 0,
                  delivered_ids: Array.isArray(runInput.expected_delivered_ids)
                    ? runInput.expected_delivered_ids.map(String)
                    : [],
                });
              } catch (previewErr) {
                return {
                  ok: false,
                  code: (previewErr && previewErr.code) || 'ERR_SCENE_PREVIEW_MISMATCH',
                  message: (previewErr && previewErr.message) || '预览依据与本次启动不一致',
                };
              }
              void previewReceipt;
              // 第四轮收口：预览依据已消费、所有门禁通过——此刻才**真执行**外部能力。
              // 若依据作废/过期，上面的 return 已经挡住，runner 调用数保持不变（零调用）。
              const externalExec = sceneRunScopeModule.executeRunScopePlan({
                plan: sceneScopeResult.externalPlan,
                store: getDataStorage(),
              });
              if (!externalExec.ok) {
                return { ok: false, code: externalExec.code, message: externalExec.message };
              }
              sceneScope = {
                ...sceneScopeResult,
                external: externalExec.invoked,
              };
            }
            // P2-2 三次收口（第 1 项）：归属在**启动前**就交给 Broker，随运行记录一起保存。
            // 台账有上限会淘汰，而运行记录一直可读；归属写进记录后，淘汰也不会让
            // 「还能读到的运行」变成「归属不可证实」。
            const summary = await broker.startRun(
              { webContentsId, sessionId: getTrustedSessionId(webContentsId), input: brokerInput },
              {
                scenarioAuthorization,
                sceneOwnership: sceneInstance
                  ? { instance_id: sceneInstance.instance_id }
                  : null,
                // P11 第四轮收口（卡 2）：两条产品路径真执行的外部能力证据都随运行记录
                // 保存，可在 AgentRunStatus 摘要里回读——W4 走 w4ExternalEvidence，
                // 长期场景走 sceneScope.external（同一份 runner 实现、同一套九字段）。
                externalCapabilityEvidence: sceneScope && Array.isArray(sceneScope.external)
                  ? sceneScope.external
                  : w4ExternalEvidence,
              },
            );
            // W4 启动授权卡（第 2 项）：只有主进程核验通过的确认单能建立工作台运行归属。
            // 普通思辨（无 task_directive / 非 action_step_draft）即使自带 workbench_session_id
            // 也不登记绑定——它照样能在原入口取消（AgentRunCancel 按 run_id + 窗口），
            // 但任何工作台都不能凭自报的会话 ID 获得该运行的取消权。
            if (isConfirmedScenarioRun && workbenchSessionId && summary && summary.run_id) {
              bindRunToWorkbenchSession({
                runId: summary.run_id,
                windowId: webContentsId,
                workbenchSessionId,
              });
            }
            // ── P2-2：登记 run → 场景实例归属，并写下运行摘要的「开始」──
            // summary_id 由幂等键确定性派生（同一 run 重放不会写出两条摘要）。
            // 归属只按主进程已复核的实例登记——renderer 自报的实例 ID 不能凭空取得归属；
            // 终态回调只按本台账结算（见 handleAgentRunFinished）。
            if (sceneInstance && summary && summary.run_id) {
              const SiBind = require('./lib/scene/scene-instances.cjs');
              const sceneDirBind = path.join(app.getPath('userData'), 'growth-data');
              const summaryId = vendorKernel.deterministicUuid('scene-run:' + String(summary.run_id));
              // 定向收口（第 1 项）：摘要按**实际送达**与宿主执行证据生成——
              // 配置数（实例登记了几份资料）、参与本次运行的能力（请求且已绑定）、
              // 实际调用（宿主真正执行过的能力）三者分开记录，互不冒充。
              const deliveredIds = Array.isArray(summary.delivered_ids) ? summary.delivered_ids : [];
              const scopeSummary = {
                // 只落摘要值与计数：正文、模型提示、密钥一律不进运行历史索引。
                request_digest: (() => {
                  const text = taskDirective && typeof taskDirective.request_text === 'string'
                    ? taskDirective.request_text
                    : '';
                  return text ? vendorKernel.sha256Text(text) : null;
                })(),
                capability_ids: Array.isArray(taskDirective && taskDirective.capability_ids)
                  ? taskDirective.capability_ids.map(String)
                  : [],
                material_count: Array.isArray(sceneInstance.material_authorizations)
                  ? sceneInstance.material_authorizations.length
                  : 0,
                selection_commitment: summary.selection_commitment || null,
                projection_commitment: summary.projection_commitment || null,
                configured_material_count: Array.isArray(sceneInstance.material_authorizations)
                  ? sceneInstance.material_authorizations.length
                  : 0,
                delivered_knowledge_count: deliveredIds.length,
                invoked_capability_ids: sceneScope && Array.isArray(sceneScope.invokedCapabilityIds)
                  ? sceneScope.invokedCapabilityIds
                  : [],
                // P11 收口第 1 项：外部能力的可核验事实随摘要落盘——版本、制品摘要、
                // 规则版本、剔除规模与保留结果摘要。此前只留一个能力 ID，回执上无法核对
                // 「用的是哪一版、改了哪些内容」，用户复验因此退回。
                external_capability_evidence:
                  sceneScope && Array.isArray(sceneScope.external) ? sceneScope.external : [],
                // P12 / 2A：场景来源授权摘要随回执落盘——由当前权威重算（预览与回执
                // 同一个 buildSceneSourceContext），逐字一致，冷重启可读，不含正文。
                source_context:
                  sceneScope && Array.isArray(sceneScope.sceneSourceContext)
                    ? sceneScope.sceneSourceContext
                    : [],
                // P13：个人认识授权摘要随回执落盘——由当前权威重算（预览与回执同一个
                // buildSceneModelContext），逐字一致，冷重启可读，不含正文。
                model_context:
                  sceneScope && Array.isArray(sceneScope.sceneModelContext)
                    ? sceneScope.sceneModelContext
                    : [],
              };
              try {
                await enqueue(() => SiBind.startRunSummary(sceneDirBind, {
                  summary_id: summaryId,
                  instance_id: sceneInstance.instance_id,
                  run_id: String(summary.run_id),
                  run_kind: isConfirmedScenarioRun ? 'agent_run' : 'scene_run',
                  started_at: new Date().toISOString(),
                  scope_summary: scopeSummary,
                }));
                bindRunToSceneInstance({
                  runId: summary.run_id,
                  windowId: webContentsId,
                  instanceId: sceneInstance.instance_id,
                  summaryId,
                });
                // 终态先到的兜底：登记完成后立刻补结算暂存的终态记录。
                const pending = scenePendingTerminals.get(String(summary.run_id));
                if (pending) {
                  scenePendingTerminals.delete(String(summary.run_id));
                  const bindingNow = getRunSceneBinding(summary.run_id);
                  if (bindingNow) void settleSceneRunSummary({ binding: bindingNow, record: pending });
                }
              } catch (err) {
                // 摘要写不进去不阻断运行本身，但要如实记录（运行仍可在 Broker 侧查状态）。
                console.error('[scene] 运行摘要登记失败: %s', (err && err.message) || String(err));
              }
            }
            return { ok: true, run: summary };
          }
          if (cmd.command === 'AgentRunStatus') {
            // P0-2：带 run_id → 返回该运行实时状态；缺省 → Broker 总览。
            const runId = cmd.input && typeof cmd.input.run_id === 'string' ? cmd.input.run_id : null;
            if (runId) {
              // 定向收口（第 2 项）+ 二次收口（第 1 项）+ 三次收口（第 1 项）：
              // 场景运行的读取必须按权威归属核验，且**实例身份不可省略**；归属取证
              // 同时看 Broker 运行记录（寿命与运行可读性一致）与主进程台账，
              // 台账淘汰后旧运行的归属仍可证实，别人也仍读不到。
              const statusClaim = cmd.input && typeof cmd.input.scene_instance_id === 'string'
                ? cmd.input.scene_instance_id.trim()
                : '';
              const statusOwnership = resolveSceneOwnershipForRun({
                webContentsId,
                runId,
                claimedInstanceId: statusClaim,
                action: 'read',
              });
              if (!statusOwnership.ok) {
                return { ok: false, code: statusOwnership.code, message: statusOwnership.message };
              }
              return { ok: true, run: broker.getRunStatus({ webContentsId, runId }) };
            }
            return {
              ok: true,
              broker: {
                ...broker.getStatus(),
                // 三次收口（第 1 项）：台账容量可观测——淘汰边界只能靠「淘汰真的发生过」
                // 来证明，所以把当前条目数与上限一并回给调用方（只读，不含归属内容）。
                scene_run_bindings: sceneRunBindings.size(),
                scene_run_bindings_max: SCENE_RUN_BINDINGS_MAX,
              },
            };
          }
          if (cmd.command === 'AgentRunCancel') {
            const explicitRunId = cmd.input && typeof cmd.input.run_id === 'string' && cmd.input.run_id
              ? cmd.input.run_id
              : null;
            const claimedInstanceId = cmd.input && typeof cmd.input.scene_instance_id === 'string'
              ? cmd.input.scene_instance_id.trim()
              : '';
            // 二次收口（第 1 项）：省略 run_id 时先解析「这次取消会落到哪条运行」，
            // 再按该运行的权威归属核验——否则带 B 实例、省略运行 ID 的请求会默默
            // 落到窗口当前运行（真机反例：取消掉了 A）。
            const cancelRunId = explicitRunId || broker.getWindowRunId(webContentsId) || null;
            // 定向收口（第 2 项）+ 三次收口（第 1 项）：场景运行的取消必须核验权威归属，
            // 且归属取证同时看 Broker 运行记录与台账——台账淘汰后旧运行的归属仍可证实。
            // 未登记场景归属的运行（普通思辨 / W4 工作台运行）保持原语义，只按
            // run_id + 窗口在 Broker 侧校验（各按现有合同走）。
            if (cancelRunId) {
              const cancelOwnership = resolveSceneOwnershipForRun({
                webContentsId,
                runId: cancelRunId,
                claimedInstanceId,
                action: 'cancel',
              });
              if (!cancelOwnership.ok) {
                return { ok: false, code: cancelOwnership.code, message: cancelOwnership.message };
              }
            }
            const cancelled = broker.cancelRun({ webContentsId, runId: explicitRunId });
            return { ok: true, cancelled };
          }
        } catch (err) {
          return { ok: false, code: err && err.code ? err.code : 'ERR_AGENT_BROKER_FAILED', message: 'agent run command failed' };
        }
      }
      // ── M5D：场景内临时行动草稿编辑（主进程私有状态，内存操作不入写队列）──
      if (cmd.command === 'SceneDraftUpdate') {
        const { getSceneController } = require('./lib/scene/scene-runtime.cjs');
        const controller = getSceneController(getDataStorage);
        const webContentsId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
        return controller.updateSceneDraft(cmd.input, webContentsId);
      }
      // ── M5D：确认场景行动草稿 → 原子创建 citation document + 真实 Action ──
      // 出处字段全部由主进程从冻结 Scene 草稿读取（renderer 不可提交 URL/provider/signal_id 等）；
      // 与既有领域命令同一单写队列 + 幂等 + baseGeneration CAS + 一次 commitDomain 原子事务。
      // M5D closeout（P0-1）：顶层 baseGeneration + idempotencyKey 必填（真实 UI 必须过两道门）；
      // 幂等命中判定先于草稿状态与 CAS——提交成功但响应丢失后，原键原代次重放返回首次成功语义。
      if (cmd.command === 'ConfirmSceneActionDraft') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          const { getSceneController } = require('./lib/scene/scene-runtime.cjs');
          const controller = getSceneController(getDataStorage);
          const webContentsId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
          if (!cmd.input || typeof cmd.input !== 'object') return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 ConfirmSceneActionDraft input' };
          if (JSON.stringify(cmd.input).length > 8 * 1024) return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          if (!Number.isInteger(cmd.baseGeneration)) {
            return { ok: false, code: 'ERR_PAYLOAD', message: 'ConfirmSceneActionDraft 需要顶层 baseGeneration（乐观并发控制）' };
          }
          if (typeof cmd.idempotencyKey !== 'string' || cmd.idempotencyKey.length === 0) {
            return { ok: false, code: 'ERR_PAYLOAD', message: 'ConfirmSceneActionDraft 需要顶层 idempotencyKey（提交幂等保护）' };
          }
          // P0-8：先规范化再取指纹——字段顺序/空白/可选字段缺省形态不产生不同指纹，
          // 同一语义提交（含丢响应后的重试）稳定命中同一幂等记录。
          let input;
          try {
            input = bundle.canonicalSceneConfirmInput(cmd.input);
          } catch (c) {
            if (c && typeof c.code === 'string' && c.code.startsWith('ERR_')) return { ok: false, code: c.code, message: c.message };
            return { ok: false, code: 'ERR_PAYLOAD', message: 'ConfirmSceneActionDraft 不合法: ' + firstZodIssue(c) };
          }
          const fingerprint = bundle.checksumOf(input);
          // 1) 幂等预检（先于草稿查找/CAS/消费检查），并做归属掩蔽（P0-5）：
          //    台账记录携带 draft_id + web_contents_id；非本窗口/非本草稿的命中或冲突
          //    一律按"草稿不存在"返回，绝不泄露他人回执、对象 ID 或键的存在性。
          const pre = store.lookupIdempotency(cmd.idempotencyKey, cmd.command, fingerprint);
          if (pre.status !== 'new') {
            // P0-A（第三轮收口）：erased 墓碑按设计不携带 web_contents_id/draft_id，
            // 无法证明调用者归属；无论谁问，一律按"草稿不存在"掩蔽，
            // 不泄露"该键曾存在并被擦除"的事实（D3b 墓碑结构保持不变）。
            if (pre.status === 'erased') {
              return { ok: false, code: 'ERR_SCENE_DRAFT_UNKNOWN', message: '场景行动草稿不存在或不属于当前窗口' };
            }
            const meta = pre.record && typeof pre.record.meta === 'object' && pre.record.meta ? pre.record.meta : null;
            const owned = Boolean(meta && meta.web_contents_id === webContentsId && meta.draft_id === input.scene_draft_id);
            if (!owned) {
              return { ok: false, code: 'ERR_SCENE_DRAFT_UNKNOWN', message: '场景行动草稿不存在或不属于当前窗口' };
            }
            if (pre.status === 'conflict') {
              return { ok: false, code: 'ERR_IDEMPOTENCY_CONFLICT', message: '同一幂等键对应不同提交内容' };
            }
            // hit → 首次成功语义完整回放：零新增对象/事件，回执与对象 ID 与首次一致。
            return {
              ok: true,
              changed: true,
              replay: true,
              existing: true,
              receipt: { ...pre.record.receipt, existing: true },
              objects: [],
              events: [],
              action_id: typeof meta.action_id === 'string' ? meta.action_id : null,
              citation_document_id: typeof meta.citation_document_id === 'string' ? meta.citation_document_id : null,
              reused_citation: meta.reused_citation === true,
            };
          }
          // 2) 草稿存在性（写队列内）→ 3) 乐观并发 CAS（P0-6：在单写队列锁内、以提交时刻
          //    store 的当前代次复核，紧邻 commitDomain；同代次并发双确认只有一次成功，
          //    另一路稳定 ERR_VERSION_CONFLICT）→ 4) 一次性消费检查。
          const draft = controller.getSceneDraft(input.scene_draft_id, webContentsId);
          if (!draft) return { ok: false, code: 'ERR_SCENE_DRAFT_UNKNOWN', message: '场景行动草稿不存在或不属于当前窗口' };
          if (cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          // 一次性草稿：幂等重试（同键同内容）已在上面 hit 分支返回；除此之外，
          // 已消费草稿的再次确认/换内容确认一律拒绝，杜绝同一草稿二次晋升出重复 Action。
          if (draft.confirmed) {
            return { ok: false, code: 'ERR_SCENE_DRAFT_CONSUMED', message: '场景行动草稿已确认，不能重复晋升' };
          }
          const existingCitation = store.getObject(bundle.worldSignalCitationDocumentId(draft.citation.signal_id)) ?? null;
          let built;
          try {
            built = bundle.buildConfirmSceneActionDraft(existingCitation, {
              citation: draft.citation,
              citation_title: draft.citation_title,
              action: {
                title: input.title,
                description: input.description,
                due_date: input.due_date,
                action_kind: input.action_kind,
                execution_mode: input.execution_mode,
              },
              // 确定性 Action ID：同一草稿的首次提交与原键重放产出同一对象身份。
              action_id: bundle.sceneDraftActionId(input.scene_draft_id),
              confirmed_at: new Date().toISOString(),
            });
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) return { ok: false, code: z.code, message: z.message };
            return { ok: false, code: 'ERR_PAYLOAD', message: 'ConfirmSceneActionDraft 不合法: ' + firstZodIssue(z) };
          }
          const upsertObjects = built.objects.filter((o) => !store.getObject(String(o.id)));
          const updateObjects = built.objects.filter((o) => store.getObject(String(o.id)));
          const res = store.commitDomain({
            command: cmd.command,
            idempotencyKey: cmd.idempotencyKey,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            // P0-5：幂等台账随提交记录归属（窗口 + 草稿 + 首次产物 ID），
            // 重放时用于归属校验与首次语义完整回放。
            idempotencyMeta: {
              web_contents_id: webContentsId,
              draft_id: input.scene_draft_id,
              action_id: built.objects.find((o) => o.type === 'action')?.id ?? null,
              citation_document_id: built.citation_document_id,
              reused_citation: built.reused_citation,
            },
            ...(upsertObjects.length ? { upsertObjects } : {}),
            ...(updateObjects.length ? { updateObjects } : {}),
            appendEvents: built.events,
          });
          // 事务成功后才消费草稿（失败保留可重试）。
          controller.consumeSceneDraft(input.scene_draft_id, webContentsId);
          const action = built.objects.find((o) => o.type === 'action');
          return {
            ok: true,
            receipt: res.receipt,
            objects: (res.objects ?? []).concat(res.updatedObjects ?? []),
            events: built.events,
            existing: Boolean(res.receipt.existing),
            action_id: action ? action.id : null,
            citation_document_id: built.citation_document_id,
            reused_citation: built.reused_citation,
          };
        });
      }
      // ── M3·D1·9B 情境输入命令（renderer 五条；EmitContextCandidate 为内部专用不在白名单）──
      const CONTEXT_COMMANDS = {
        CreateUserContextInput: { builder: 'buildCreateUserContextInput', cap: 8 * 1024 },
        CreateContextFromMessage: { builder: 'buildCreateContextFromSelectedSource', cap: 8 * 1024 },
        UpdateUserContextInput: { builder: 'buildUpdateUserContextInput', cap: 8 * 1024 },
        ActivateContextInput: { builder: 'buildActivateContextInput', cap: 4 * 1024 },
        ArchiveContextInput: { builder: 'buildArchiveContextInput', cap: 4 * 1024 },
        ConfirmContextCandidate: { builder: 'buildConfirmContextCandidate', cap: 8 * 1024 },
      };
      if (CONTEXT_COMMANDS[cmd.command]) {
        const meta = CONTEXT_COMMANDS[cmd.command];
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 ' + cmd.command + ' input' };
          }
          if (JSON.stringify(cmd.input).length > meta.cap) return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          if (cmd.idempotencyKey) {
            const hit = store.lookupIdempotency(cmd.idempotencyKey, cmd.command, bundle.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, changed: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          // 按命令解析 existing 上下文（current 只在同一 scope 内解析，绝不跨 scope 串）
          let existingArgs;
          try {
            if (cmd.command === 'CreateContextFromMessage') {
              // 引用型情境：正文/角色/provenance 一律由主进程从 Message 读取，renderer 只给 source_ref/scope
              bundle.assertScopeRef(String(cmd.input.scope_ref || ''));
              const srcMsg = store.getObject(String(cmd.input.source_ref || ''));
              if (!srcMsg || srcMsg.type !== 'message') {
                return { ok: false, code: 'ERR_NOT_FOUND', message: '来源消息不存在' };
              }
              const mt = /^conversation_thread:(.+)$/.exec(String(cmd.input.scope_ref || ''));
              if (mt && srcMsg.thread_id && mt[1] !== srcMsg.thread_id) {
                return { ok: false, code: 'ERR_INVALID_STATE', message: '情境范围与来源消息所在对话不一致' };
              }
              const srcProv = srcMsg.provenance && typeof srcMsg.provenance === 'object' ? srcMsg.provenance : {};
              const srcRole = srcMsg.role === 'assistant' ? 'assistant' : 'user';
              cmd.input = {
                scope_ref: String(cmd.input.scope_ref),
                source_ref: String(srcMsg.id),
                source_role: srcRole,
                source_content: String(srcMsg.content ?? '').slice(0, 2000),
                source_thread_id: srcMsg.thread_id ?? null,
                provider: srcProv.provider ?? null,
                model: srcProv.model ?? null,
                ...(cmd.input.make_current !== undefined ? { make_current: Boolean(cmd.input.make_current) } : {}),
                ...(cmd.input.expires_at ? { expires_at: cmd.input.expires_at } : {}),
              };
              existingArgs = [findCurrentContextInScope(store, String(cmd.input.scope_ref))];
            } else if (cmd.command === 'CreateUserContextInput') {
              bundle.assertScopeRef(String(cmd.input.scope_ref || ''));
              existingArgs = [findCurrentContextInScope(store, String(cmd.input.scope_ref))];
            } else {
              const target = store.getObject(String(cmd.input.context_id ?? ''));
              if (!target || target.type !== 'context_input') {
                return { ok: false, code: 'ERR_NOT_FOUND', message: '情境不存在' };
              }
              if (cmd.command === 'UpdateUserContextInput' || cmd.command === 'ArchiveContextInput' || cmd.command === 'ConfirmContextCandidate') {
                // Update/Archive 只取目标；Confirm 只把候选转 active（不设当前），故也只取目标
                existingArgs = [target];
              } else {
                // Activate：还要带同 scope 当前 current 以便互斥 supersede
                existingArgs = [target, findCurrentContextInScope(store, String(target.scope_ref))];
              }
            }
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) return { ok: false, code: z.code, message: z.message };
            return { ok: false, code: 'ERR_PAYLOAD', message: '情境解析失败: ' + firstZodIssue(z) };
          }
          let built;
          try {
            built = bundle[meta.builder](...existingArgs, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: cmd.command + ' 不合法: ' + firstZodIssue(z) };
          }
          built.events.forEach((ev, i) => { ev.idempotency_key = cmd.idempotencyKey ? cmd.idempotencyKey + ':' + i : undefined; });
          const upsertObjects = built.objects.filter((o) => !store.getObject(String(o.id)));
          const updateObjects = built.objects.filter((o) => store.getObject(String(o.id)));
          const res = store.commitDomain({
            command: cmd.command,
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint: bundle.checksumOf(cmd.input),
            baseGeneration: cmd.baseGeneration,
            ...(upsertObjects.length ? { upsertObjects } : {}),
            ...(updateObjects.length ? { updateObjects } : {}),
            appendEvents: built.events,
          });
          return {
            ok: true,
            receipt: res.receipt,
            objects: (res.objects ?? []).concat(res.updatedObjects ?? []),
            events: built.events,
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      // ── M3·D1 擦除请求（renderer 只能登记意图；D1 恒 blocked，不执行物理删除、不签发成功回执）──
      if (cmd.command === 'RequestErasure') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少擦除请求 input' };
          }
          if (JSON.stringify(cmd.input).length > 8 * 1024) return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          // 时间切点由可信主进程从权威存储冻结（renderer 不得自带）：只覆盖切点之前数据。
          // boundary-closeout P0-3：三层账本 = 内联事件 + v4 导入存根，getAllEvents().length
          // 只等于内联数、会漏掉导入事件；切点必须取权威账本头 next_event_seq（覆盖内联+存根），
          // 后端不支持该端口时 fail-closed，禁止用数组长度推断 seq。
          if (typeof store.getLedgerHead !== 'function') {
            return { ok: false, code: 'ERR_STORAGE_STATE', message: '当前存储后端不支持权威账本头（getLedgerHead），拒绝推断擦除切点' };
          }
          const ledgerHead = store.getLedgerHead();
          // final-invariant-fix 封板修正：两切点都是排他上界（范围内 ⇔ 严格小于 cutoff）。
          // cutoff_event_seq = next_event_seq；cutoff_generation = generation + 1
          // （generation 是请求前最后一个已存在世代，必须在范围内；请求自身提交后才推进到
          // generation+1=cutoff，恰好被排除）。统一走 buildErasureCutoffs，含安全整数上限保护。
          let cutoffs;
          try {
            cutoffs = bundle.buildErasureCutoffs(ledgerHead);
          } catch (cErr) {
            return { ok: false, code: cErr && cErr.code ? cErr.code : 'ERR_STORAGE_STATE', message: '冻结擦除切点失败: ' + (cErr && cErr.message ? cErr.message : String(cErr)) };
          }
          const builderInput = {
            ...cmd.input,
            cutoff_generation: cutoffs.cutoff_generation,
            cutoff_event_seq: cutoffs.cutoff_event_seq,
          };
          // scope 成员快照在登记路径冻结（D3b-0 P0-1）：只取当前态对象 + 账本头，不拉事件正文；
          // time_range v1 只登记不执行，快照为 null；drift 检测以该快照为唯一基线。
          if (cmd.input.scope_kind !== 'time_range') {
            try {
              builderInput.scope_snapshot = bundle.buildErasureScopeSnapshot({
                scopeKind: cmd.input.scope_kind,
                subjectRef: cmd.input.subject_ref,
                objects: store.getAllObjects(),
                head: ledgerHead,
                cutoffs,
              });
            } catch (sErr) {
              return { ok: false, code: sErr && sErr.code ? sErr.code : 'ERR_STORAGE_STATE', message: '冻结擦除范围快照失败: ' + (sErr && sErr.message ? sErr.message : String(sErr)) };
            }
          } else {
            builderInput.scope_snapshot = null;
          }
          // 纯构造：只生成 erasure_request（request_status=recorded）+ created 元数据事件，不触碰任何目标数据
          let built;
          try {
            built = bundle.buildRequestErasure(builderInput);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) {
              return { ok: false, code: z.code, message: z.message };
            }
            return { ok: false, code: 'ERR_PAYLOAD', message: '擦除请求不合法: ' + firstZodIssue(z) };
          }
          // 登记即 ready（E2E 缺口修复）：工厂恒产 requires_migration_and_activation 且全仓
          // 此前无升级点，UI 登记的请求永远不可执行。库已 triple 且擦除现场空闲时登记即 ready，
          // 对象与 created 事件 payload 必须同步覆盖（否则账实不一致）；time_range 恒不升级；
          // prepare 的全部硬资格检查仍由协调器 fail-closed，本判定只决定是否给用户执行入口。
          let ledgerMode = null;
          try {
            ledgerMode = typeof store.recognizeLedgerMode === 'function'
              ? store.recognizeLedgerMode().mode
              : null;
          } catch { /* 识别失败保持 null → 不升级，保持工厂默认 */ }
          const rtNow = getErasureRuntime();
          if (
            ErasureRuntime.availabilityAtRegistration({
              ledgerMode,
              bootstrapDecision: rtNow ? liveBootstrapDecision() : null,
              scopeKind: cmd.input.scope_kind,
            }) === 'ready'
          ) {
            for (const obj of built.objects) {
              if (obj.type === 'erasure_request') {
                obj.execution_availability = 'ready';
                obj.execution_note = ErasureRuntime.ERASURE_READY_NOTE;
              }
            }
            for (const ev of built.events) {
              if (ev.payload && ev.payload.execution_availability === 'requires_migration_and_activation') {
                ev.payload.execution_availability = 'ready';
              }
            }
          }
          built.events.forEach((ev, i) => { ev.idempotency_key = cmd.idempotencyKey ? cmd.idempotencyKey + ':' + i : undefined; });
          const res = store.commitDomain({
            command: 'RequestErasure',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint: bundle.checksumOf(cmd.input),
            baseGeneration: cmd.baseGeneration,
            upsertObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            receipt: res.receipt,
            objects: res.objects ?? [],
            events: built.events,
            // 语义分离：请求已成功登记；执行能力当前未开放（不是失败/被阻止）
            request_state: 'recorded',
            execution_availability: built.objects[0].execution_availability,
            execution_note: built.objects[0].execution_note,
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      // ── W4：临时工作台会话（短暂实例：创建→装配→完成→归档/放弃→下次找回）──
      // 契约 docs/WORKBENCH-SESSION-CONTRACT.md v2：独立文件 growth-data/workbench-sessions.json，
      // 主进程单一写者（enqueue 串行）+ 原子写；会话不进 kernel 正式对象账本、不进 portable 导出。
      // 服务端权威：session_id 由幂等键确定性派生（重放同键返回原会话）、created_at/expires_at
      // （30 天 TTL）与 change_log.at 一律服务端盖章，不信任客户端时钟。
      if (cmd.command === 'WorkbenchSessionCreate') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const Wbs = require('./lib/workbench/workbench-sessions.cjs');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          const title = typeof input.title === 'string' ? input.title.trim() : '';
          const requestText = typeof input.request_text === 'string' ? input.request_text : '';
          if (!title) return { ok: false, code: 'ERR_PAYLOAD', message: '缺少会话标题' };
          if (!requestText) return { ok: false, code: 'ERR_PAYLOAD', message: '缺少需求正文' };
          if (typeof cmd.idempotencyKey !== 'string' || !cmd.idempotencyKey) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少幂等键' };
          }
          const dir = path.join(app.getPath('userData'), 'growth-data');
          try {
            const { session, existing } = Wbs.createSession(dir, {
              session_id: bundle.deterministicUuid('wb-session:' + cmd.idempotencyKey),
              title,
              request_text: requestText,
              origin: input.origin === 'chat' ? 'chat' : 'workbench',
              source_thread_id: typeof input.source_thread_id === 'string' && input.source_thread_id.trim()
                ? input.source_thread_id.trim() : null,
              source_message_id: typeof input.source_message_id === 'string' && input.source_message_id.trim()
                ? input.source_message_id.trim() : null,
              selected_material_ids: Array.isArray(input.selected_material_ids)
                ? input.selected_material_ids.map(String) : [],
              selected_capability_ids: Array.isArray(input.selected_capability_ids)
                ? input.selected_capability_ids.map(String) : [],
              created_at: new Date().toISOString(),
              expires_at: new Date(Date.now() + bundle.WORKBENCH_SESSION_TTL_MS).toISOString(),
            });
            return { ok: true, session, existing };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '会话结构不合法: ' + firstZodIssue(err) };
            }
            return { ok: false, code: err && err.code ? err.code : 'ERR_SESSION_INTERNAL', message: '会话创建失败' };
          }
        });
      }
      if (cmd.command === 'WorkbenchSessionUpdate') {
        return await enqueue(() => {
          const Wbs = require('./lib/workbench/workbench-sessions.cjs');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          if (typeof input.session_id !== 'string' || !input.session_id) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 session_id' };
          }
          const dir = path.join(app.getPath('userData'), 'growth-data');
          try {
            const { session } = Wbs.updateSession(dir, {
              session_id: input.session_id,
              base_revision: Number(input.base_revision),
              title: typeof input.title === 'string' ? input.title : undefined,
              request_text: typeof input.request_text === 'string' ? input.request_text : undefined,
              append_material_ids: Array.isArray(input.append_material_ids)
                ? input.append_material_ids.map(String) : [],
              append_capability_ids: Array.isArray(input.append_capability_ids)
                ? input.append_capability_ids.map(String) : [],
              advance_phase_to: typeof input.advance_phase_to === 'string' ? input.advance_phase_to : undefined,
              confirmed_snapshot: input.confirmed_snapshot && typeof input.confirmed_snapshot === 'object'
                ? input.confirmed_snapshot : undefined,
              // W4 收口 1：待挂回行动意图（用户确认创建行动时先落会话，崩溃窗口恢复凭它重放幂等键）。
              pending_action: input.pending_action && typeof input.pending_action === 'object'
                ? input.pending_action : undefined,
              at: new Date().toISOString(),
              detail: typeof input.detail === 'string' ? input.detail : '',
            });
            return { ok: true, session };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '会话更新不合法: ' + firstZodIssue(err) };
            }
            return { ok: false, code: err && err.code ? err.code : 'ERR_SESSION_INTERNAL', message: '会话更新失败' };
          }
        });
      }
      if (cmd.command === 'WorkbenchSessionAttachAction') {
        return await enqueue(() => {
          const Wbs = require('./lib/workbench/workbench-sessions.cjs');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          if (typeof input.session_id !== 'string' || !input.session_id) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 session_id' };
          }
          if (typeof input.action_id !== 'string' || !input.action_id) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 action_id' };
          }
          // 行动必须真实存在（W1/W4 链路里 CreateAction 成功回执后才允许挂回）
          const store = getDataStorage();
          const actionObj = store.getObject(String(input.action_id));
          if (!actionObj || actionObj.type !== 'action') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '行动不存在，无法挂回会话' };
          }
          const dir = path.join(app.getPath('userData'), 'growth-data');
          try {
            const { session, existing } = Wbs.attachAction(dir, {
              session_id: input.session_id,
              base_revision: Number(input.base_revision),
              action_id: String(input.action_id),
              reflection_ids: Array.isArray(input.reflection_ids) ? input.reflection_ids.map(String) : [],
              run_status: input.run_status && typeof input.run_status === 'object' ? input.run_status : null,
              at: new Date().toISOString(),
              detail: typeof input.detail === 'string' ? input.detail : '',
            });
            return { ok: true, session, existing };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '会话挂回不合法: ' + firstZodIssue(err) };
            }
            return { ok: false, code: err && err.code ? err.code : 'ERR_SESSION_INTERNAL', message: '会话挂回失败' };
          }
        });
      }
      if (cmd.command === 'WorkbenchSessionArchive') {
        return await enqueue(() => {
          const Wbs = require('./lib/workbench/workbench-sessions.cjs');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          if (typeof input.session_id !== 'string' || !input.session_id) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 session_id' };
          }
          const dir = path.join(app.getPath('userData'), 'growth-data');
          try {
            // W4 收口 3：成果与回执由主进程核定——先读当前会话做幂等判定与
            // 活体/类型/归属核验，再由主进程生成 archived_refs 与归档回执，
            // 不信任 renderer 侧的引用清单与回执串。
            const current = Wbs.getSession(dir, String(input.session_id), { includeExpired: true });
            if (!current) {
              return { ok: false, code: 'ERR_SESSION_NOT_FOUND', message: '工作台会话不存在或已过期' };
            }
            const baseRevision = Number(input.base_revision);
            const receipt = ('arch-' + String(input.session_id) + '-' + String(baseRevision)).slice(0, 120);
            const keepIn = input.keep_plan && typeof input.keep_plan === 'object' ? input.keep_plan : {};
            const keep = {
              action_ids: Array.isArray(keepIn.action_ids) ? keepIn.action_ids.map(String) : [],
              reflection_ids: Array.isArray(keepIn.reflection_ids) ? keepIn.reflection_ids.map(String) : [],
              knowledge_ids: Array.isArray(keepIn.knowledge_ids) ? keepIn.knowledge_ids.map(String) : [],
            };
            const keepSame = (a, b) => JSON.stringify({
              action_ids: [...a.action_ids].sort(),
              reflection_ids: [...a.reflection_ids].sort(),
              knowledge_ids: [...a.knowledge_ids].sort(),
            }) === JSON.stringify({
              action_ids: [...b.action_ids].sort(),
              reflection_ids: [...b.reflection_ids].sort(),
              knowledge_ids: [...b.knowledge_ids].sort(),
            });
            if (current.phase === 'archived') {
              // 幂等重放两形态：①客户端回传首归档回执（receiptIn 精确比对）；
              // ②UI 超时重试原载荷（未带回执，base_revision 仍为归档前值，重算回执比对）。
              // 两者都还须通过 keep_plan 一致性校验，防止借重放改保留清单。
              const receiptIn = typeof input.archive_receipt_id === 'string' ? input.archive_receipt_id : '';
              const receiptMatch = (receiptIn !== '' && receiptIn === current.archive_receipt_id)
                || receipt === current.archive_receipt_id;
              if (receiptMatch && keepSame(current.keep_plan, keep)) {
                return { ok: true, session: current, existing: true };
              }
              return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '会话已归档，保留计划或回执不一致' };
            }
            const store = getDataStorage();
            const snap = current.confirmed_snapshot && typeof current.confirmed_snapshot === 'object'
              ? current.confirmed_snapshot : {};
            const knownKnowledge = new Set([
              ...(Array.isArray(snap.knowledge_ids) ? snap.knowledge_ids.map(String) : []),
              ...current.selected_material_ids.map(String),
            ]);
            const archivedRefs = [];
            if (keep.action_ids.length > 0) {
              if (!current.saved_action_id) {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '会话尚未挂回行动，不能保留行动' };
              }
              if (keep.action_ids.some((id) => id !== current.saved_action_id)) {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '保留清单包含不属于本会话的行动' };
              }
            }
            for (const id of keep.action_ids) {
              const obj = store.getObject(id);
              if (!obj || obj.type !== 'action') {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '保留清单包含不存在或非行动对象：' + id };
              }
              archivedRefs.push({ id, kind: 'action', title: String(obj.title || '行动').slice(0, 200) });
            }
            for (const id of keep.reflection_ids) {
              const obj = store.getObject(id);
              if (!obj || obj.type !== 'reflection') {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '保留清单包含不存在或非复盘对象：' + id };
              }
              if (current.saved_action_id && obj.action_ref_id !== current.saved_action_id) {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '保留清单包含不属于本会话行动的复盘：' + id };
              }
              archivedRefs.push({ id, kind: 'reflection', title: String(obj.title || obj.content || '复盘').slice(0, 200) });
            }
            for (const id of keep.knowledge_ids) {
              const obj = store.getObject(id);
              if (!obj || obj.type !== 'knowledge_unit') {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '保留清单包含不存在或非知识对象：' + id };
              }
              if (!knownKnowledge.has(id)) {
                return { ok: false, code: 'ERR_SESSION_ARCHIVE_CONFLICT', message: '保留清单包含不属于本会话的知识：' + id };
              }
              archivedRefs.push({ id, kind: 'knowledge_unit', title: String(obj.title || '知识').slice(0, 200) });
            }
            const { session, existing } = Wbs.archiveSession(dir, {
              session_id: input.session_id,
              base_revision: baseRevision,
              keep_plan: keep,
              archived_refs: archivedRefs,
              archive_receipt_id: receipt,
              at: new Date().toISOString(),
              detail: typeof input.detail === 'string' ? input.detail : '',
            });
            return { ok: true, session, existing };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '会话归档不合法: ' + firstZodIssue(err) };
            }
            return { ok: false, code: err && err.code ? err.code : 'ERR_SESSION_INTERNAL', message: '会话归档失败' };
          }
        });
      }
      if (cmd.command === 'WorkbenchSessionAbandon') {
        return await enqueue(() => {
          const Wbs = require('./lib/workbench/workbench-sessions.cjs');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          if (typeof input.session_id !== 'string' || !input.session_id) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 session_id' };
          }
          const dir = path.join(app.getPath('userData'), 'growth-data');
          try {
            // W4 收口 2（二次退回）：先核对会话/版本/运行归属，再请求取消；按 Broker
            // 实际终态如实回读（run_outcome），绝不吞异常装「已同步终止」。
            const current = Wbs.getSession(dir, input.session_id);
            if (!current) return { ok: false, code: 'ERR_SESSION_NOT_FOUND', message: '会话不存在' };
            if (Number(input.base_revision) !== current.revision) {
              return { ok: false, code: 'ERR_SESSION_REVISION_CONFLICT', message: `会话已被其他操作更新（当前 revision ${current.revision}），请刷新后重试` };
            }
            if (current.phase === 'archived') {
              return { ok: false, code: 'ERR_SESSION_TERMINAL', message: '会话已归档，不能放弃' };
            }
            const runId = typeof input.run_id === 'string' && input.run_id ? input.run_id : '';
            let runOutcome = { requested: false, status_after: null, note: runId ? '' : '未携带运行 ID（会话停在中断态或无进行中运行）' };
            if (runId) {
              const { getAgentRunBroker } = require('./lib/agent/agent-run-runtime.cjs');
              const broker = getAgentRunBroker(getDataStorage);
              const state = broker.getRunState({ webContentsId: e.sender.id, runId });
              if (!state) {
                runOutcome = { requested: false, status_after: null, note: '运行记录不存在（可能已在先前生命周期结束），无需终止' };
              } else if (!state.owned) {
                return { ok: false, code: 'ERR_AGENT_RUN_UNKNOWN', message: '运行不属于当前窗口，拒绝放弃请求' };
              } else if (state.status !== 'running') {
                runOutcome = { requested: false, status_after: state.status, note: '运行已结束，无需终止' };
              } else {
                // W4 补验 1（四轮卡）：归属只认主进程启动时登记的「运行 ↔ 会话实例」绑定。
                // 同窗口同需求文本的另一个会话持有他人 run_id 时，request_text 比对会放过
                // 误杀，因此不再保留文本兜底：绑定缺失 = 归属未证实 → 一律拒绝取消。
                const binding = getRunWorkbenchBinding(runId);
                if (!binding) {
                  return {
                    ok: false,
                    code: 'ERR_AGENT_RUN_MISMATCH',
                    message: '该运行的会话归属未登记（可能由未绑定会话的入口启动），拒绝终止',
                  };
                }
                if (binding.window_id !== Number(e.sender.id)
                  || binding.workbench_session_id !== current.session_id) {
                  return {
                    ok: false,
                    code: 'ERR_AGENT_RUN_MISMATCH',
                    message: '该运行属于另一个工作台会话（运行归属不符），拒绝终止',
                  };
                }
                broker.cancelRun({ webContentsId: e.sender.id, runId });
                let statusAfter = null;
                try {
                  statusAfter = broker.getRunStatus({ webContentsId: e.sender.id, runId }).status ?? null;
                } catch (_statusErr) {
                  statusAfter = null;
                }
                runOutcome = {
                  requested: true,
                  status_after: statusAfter,
                  note: statusAfter && statusAfter !== 'running'
                    ? '运行已终止'
                    : '终止请求已发出，等待运行退出确认（迟到候选不会再回页、业务写入为零）',
                };
              }
            }
            const { session, existing } = Wbs.abandonSession(dir, {
              session_id: input.session_id,
              base_revision: Number(input.base_revision),
              reason: typeof input.reason === 'string' ? input.reason : '',
              run_id: runId || undefined,
              at: new Date().toISOString(),
            });
            // 会话已放弃：运行归属登记随之释放（同 run_id 不再可被任何会话认领）。
            if (runId && runOutcome.requested) releaseRunWorkbenchBinding(runId);
            return { ok: true, session, existing, run_outcome: runOutcome };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '会话放弃不合法: ' + firstZodIssue(err) };
            }
            if (err && err.code === 'ERR_AGENT_RUN_UNKNOWN') {
              return { ok: false, code: 'ERR_AGENT_RUN_UNKNOWN', message: '运行不存在或不属于当前窗口' };
            }
            return { ok: false, code: err && err.code ? err.code : 'ERR_SESSION_INTERNAL', message: '会话放弃失败' };
          }
        });
      }
      if (cmd.command === 'WorkbenchSessionList' || cmd.command === 'WorkbenchSessionGet') {
        return await enqueue(() => {
          const Wbs = require('./lib/workbench/workbench-sessions.cjs');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          const includeExpired = input.include_expired === true;
          const dir = path.join(app.getPath('userData'), 'growth-data');
          try {
            if (cmd.command === 'WorkbenchSessionList') {
              return { ok: true, sessions: Wbs.listSessions(dir, { includeExpired }) };
            }
            const session = Wbs.getSession(dir, String(input.session_id ?? ''), { includeExpired });
            if (!session) return { ok: false, code: 'ERR_SESSION_NOT_FOUND', message: '工作台会话不存在或已过期' };
            return { ok: true, session };
          } catch (err) {
            return { ok: false, code: err && err.code ? err.code : 'ERR_SESSION_INTERNAL', message: '会话读取失败' };
          }
        });
      }
      // ── P11：外部 Skill 接入（取回 → 评测 → 批准 → 安装 → 版本治理）──
      // 契约：docs/EXTERNAL-SKILL-CONTRACT.md。
      // 三条口径写在这里，供复核对照：
      //  1. renderer 拿不到制品字节，也不能自带评测结论——安装用的是台账里的字节与宿主
      //     跑出的报告，两者在 install 内重新对账（摘要不一致即拒）。
      //  2. 批准令牌绑定 {skill_id, skill_version, artifact_sha256, eval_report_id}，
      //     一次性、10 分钟；消费在任何写盘之前。
      //  3. 安装是一次事务（先目录后记录，记录前读回复核），失败不留半份。
      const EXTERNAL_SKILL_COMMANDS = [
        'ExternalSkillFetch',
        'ExternalSkillFetchSelf',
        'ExternalSkillEvaluate',
        'ExternalSkillApprove',
        'ExternalSkillInstall',
        'ExternalSkillRollback',
        'ExternalSkillDisable',
        'ExternalSkillEnable',
        'ExternalSkillUninstall',
        'ExternalSkillList',
        'ExternalSkillGet',
        'ExternalSkillRecover',
      ];
      if (EXTERNAL_SKILL_COMMANDS.includes(cmd.command)) {
        return await enqueue(async () => {
          const SKILL = require('./lib/external-skill/external-skill-service.cjs');
          const dir = path.join(app.getPath('userData'), 'growth-data');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          const requireString = (value, label) => {
            if (typeof value !== 'string' || !value.trim()) {
              throw Object.assign(new Error('缺少 ' + label), { code: 'ERR_PAYLOAD' });
            }
            return value.trim();
          };
          try {
            if (cmd.command === 'ExternalSkillFetch') {
              const variant = requireString(input.variant, 'variant').toUpperCase();
              // 离线夹具根只从受控环境变量读，renderer 不能自带字节路径；生产环境此变量不存在，
              // 仍走 raw+atom 真取回。variant 必须命中固定白名单，避免拼路径时逃逸。
              let fixtureDir;
              const fixtureRoot = process.env.GP_EXTERNAL_SKILL_FIXTURE_DIR;
              if (typeof fixtureRoot === 'string' && fixtureRoot.trim()) {
                if (!/^[ABC]$/.test(variant)) {
                  throw Object.assign(new Error('夹具通道只支持固定的 A / B / C'), { code: 'ERR_PAYLOAD' });
                }
                // 先校验环境变量给出的那个根：下面还要拼 `/<variant>`，若根本身是
                // junction，拼接后的路径 lstat 只查最后一段，中间那层会被操作系统
                // 直接穿过去（isSymbolicLink() 为 false）。所以根必须在拼接之前单独校验。
                const checkedFixtureRoot = require('./lib/external-skill/external-skill-fetch.cjs')
                  .assertFixtureRoot(fixtureRoot);
                fixtureDir = path.join(checkedFixtureRoot.root, variant);
              }
              return {
                ok: true,
                ...(await SKILL.fetchVariant({ intake: externalSkillIntake, variant, fixtureDir })),
              };
            }
            if (cmd.command === 'ExternalSkillFetchSelf') {
              // 自助装配（v4）：仓库 + 提交 + 制品路径由用户指定，但**摘要不接受 renderer 声明**——
              // 由宿主取回后实算并回给界面展示，界面看到的摘要就是真字节的摘要。
              // 夹具根同样只从受控环境变量读；自助装配的夹具目录固定为 `<root>/self`，
              // 因为制品路径本身带子目录（如 `raw/fixes-zh.txt`），不能让用户拼路径。
              let fixtureDir;
              const selfFixtureRoot = process.env.GP_EXTERNAL_SKILL_FIXTURE_DIR;
              if (typeof selfFixtureRoot === 'string' && selfFixtureRoot.trim()) {
                // 同 ExternalSkillFetch：根先校验，再拼 `/self`。
                const checkedSelfRoot = require('./lib/external-skill/external-skill-fetch.cjs')
                  .assertFixtureRoot(selfFixtureRoot);
                fixtureDir = path.join(checkedSelfRoot.root, 'self');
              }
              return {
                ok: true,
                ...(await SKILL.fetchSelfService({
                  intake: externalSkillIntake,
                  spec: {
                    repo: input.repo,
                    commit_sha: input.commit_sha,
                    artifact_path: input.artifact_path,
                    branch: input.branch,
                    license: input.license,
                    // 可选：仓内许可证路径（留空则按根目录候选表试）
                    license_path: input.license_path,
                    accessed_on: input.accessed_on,
                  },
                  fixtureDir,
                })),
              };
            }
            if (cmd.command === 'ExternalSkillEvaluate') {
              return {
                ok: true,
                ...(await SKILL.evaluateIntake({
                  intake: externalSkillIntake,
                  fetchId: requireString(input.fetch_id, 'fetch_id'),
                })),
              };
            }
            if (cmd.command === 'ExternalSkillApprove') {
              return {
                ok: true,
                ...SKILL.prepareApproval({
                  growthDataDir: dir,
                  intake: externalSkillIntake,
                  fetchId: requireString(input.fetch_id, 'fetch_id'),
                }),
              };
            }
            if (cmd.command === 'ExternalSkillInstall') {
              return {
                ok: true,
                ...SKILL.installFromIntake({
                  growthDataDir: dir,
                  intake: externalSkillIntake,
                  fetchId: requireString(input.fetch_id, 'fetch_id'),
                  approvalToken: requireString(input.approval_id, 'approval_id'),
                }),
              };
            }
            if (cmd.command === 'ExternalSkillRollback') {
              return {
                ok: true,
                ...SKILL.rollbackTo({ growthDataDir: dir, targetVersion: Number(input.target_version) }),
              };
            }
            if (cmd.command === 'ExternalSkillDisable') {
              return { ok: true, ...SKILL.setEnabled({ growthDataDir: dir, enabled: false }) };
            }
            if (cmd.command === 'ExternalSkillEnable') {
              return { ok: true, ...SKILL.setEnabled({ growthDataDir: dir, enabled: true }) };
            }
            if (cmd.command === 'ExternalSkillUninstall') {
              return { ok: true, ...SKILL.uninstall({ growthDataDir: dir }) };
            }
            if (cmd.command === 'ExternalSkillGet') {
              return { ok: true, ...SKILL.getOne({ growthDataDir: dir }) };
            }
            if (cmd.command === 'ExternalSkillRecover') {
              return { ok: true, ...SKILL.recover({ growthDataDir: dir }) };
            }
            return { ok: true, ...SKILL.listAll({ growthDataDir: dir }) };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '外部 Skill 结构不合法: ' + firstZodIssue(err) };
            }
            return {
              ok: false,
              code: err && err.code ? err.code : 'ERR_EXTERNAL_SKILL_INTERNAL',
              message: (err && err.message) || '外部 Skill 命令失败',
            };
          }
        });
      }
      // ── P5：能力证据集（用户自己的判断 + 选择性导出）──
      // 契约：docs/CAPABILITY-EVIDENCE-CONTRACT.md。
      // 三条口径写在这里，供复核对照：
      //  1. 证据集是**用户判断**，不是内核事实：独立文件 growth-data/capability-evidence.json，
      //     不入 kernel 十二类对象、不进 portable 导出、不进事件账本。
      //  2. 条目只持 practice_id（K4 知识实践）——不允许直接挂 action_id，否则会绕开
      //     assertKnowledgePracticeProvenance 的三件套校验。
      //  3. 活体链在**读取时**重算（practice→unit/action/reflection）；失效条目留在原位、
      //     只显示原因、不进导出与召回，绝不把已擦除正文经证据集回流。
      const CAPABILITY_EVIDENCE_COMMANDS = [
        'CapabilityEvidenceList',
        'CapabilityEvidenceGet',
        'CapabilityEvidenceCreate',
        'CapabilityEvidenceSave',
        'CapabilityEvidenceAddItem',
        'CapabilityEvidenceEditItem',
        'CapabilityEvidenceRemoveItem',
        'CapabilityEvidenceSetSelection',
        'CapabilityEvidenceDelete',
        'PreviewCapabilityEvidenceMarkdown',
        'ExportCapabilityEvidenceMarkdown',
      ];
      if (CAPABILITY_EVIDENCE_COMMANDS.includes(cmd.command)) {
        const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
        // 导出凭据的归属：签发与核验都用同一对（窗口 + 受信会话）。
        // 顶层辅助函数必须自带 require——本文件无 'use strict'，命令分支里的局部 require
        // 在模块作用域拿不到（同类缺陷已在本片踩过多次）。
        const evidenceWindowId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
        const evidenceSessionId = (() => {
          try {
            const { getTrustedSessionId: trustedSessionForEvidence } = require('./lib/agent/agent-run-runtime.cjs');
            return String(trustedSessionForEvidence(evidenceWindowId) ?? '');
          } catch {
            return '';
          }
        })();
        const requireId = (value, label) => {
          if (typeof value !== 'string' || !value.trim()) {
            const e = new Error('缺少 ' + label);
            e.code = 'ERR_PAYLOAD';
            throw e;
          }
          return value.trim();
        };
        const evidenceDir = () => path.join(app.getPath('userData'), 'growth-data');

        // 预览：不弹对话框、不写任何文件，只把「将要写入的内容」与跳过原因回给界面。
        // 同时签发一张一次性预览凭据，把**这次渲染好的整段文本**（含生成时间）存进去——
        // 确认写入时原样写它，而不是重新渲染一遍。重新渲染会让文件比预览多出/差掉
        // 「生成时间」这一行（复验实测的缺口），因为两次调用必然相差几秒。
        if (cmd.command === 'PreviewCapabilityEvidenceMarkdown') {
          return enqueue(() => {
            const bundle = require('./vendor/kernel-main.cjs');
            const EV = require('./lib/evidence/capability-evidence.cjs');
            const store = getDataStorage();
            const readObject = (id) => store.getObject(String(id));
            try {
              const setId = requireId(input.set_id, 'set_id');
              const set = EV.getSet(evidenceDir(), setId);
              if (!set) {
                return { ok: false, code: 'ERR_EVIDENCE_SET_NOT_FOUND', message: '这套证据集不存在' };
              }
              const { exportable, skipped } = bundle.selectEvidenceItems(set, readObject);
              const goal = store.getObject(String(set.goal_id));
              const goalAvailable = !!goal && goal.type === 'goal' && goal.status === 'active';
              const goalTitle = goalAvailable ? String(goal.title ?? '') : '';
              if (exportable.length === 0) {
                return {
                  ok: false,
                  code: 'ERR_EVIDENCE_EXPORT_EMPTY',
                  message: '没有选中且仍然有效的条目，未生成任何文件',
                  skipped_item_ids: skipped.map((s) => s.item_id),
                  skipped_reasons: skipped,
                  preview_digest: capabilityEvidenceDigest({ set, goalTitle, goalAvailable, exportable }),
                };
              }
              const generatedAt = new Date().toISOString();
              const text = bundle.buildCapabilityEvidenceMarkdown({
                set, goalTitle, goalAvailable, items: exportable, generatedAt,
              });
              const digest = capabilityEvidenceDigest({ set, goalTitle, goalAvailable, exportable });
              const receipt = evidenceExportLedger.issue({
                facts: {
                  window_id: evidenceWindowId,
                  session_id: evidenceSessionId,
                  set_id: set.set_id,
                  set_revision: set.revision,
                  preview_digest: digest,
                  exported_item_ids: exportable.map((it) => it.item_id),
                },
                text,
                generated_at: generatedAt,
                skipped,
              });
              return {
                ok: true,
                text,
                generated_at: generatedAt,
                exported_item_ids: exportable.map((it) => it.item_id),
                skipped_item_ids: skipped.map((s) => s.item_id),
                skipped_reasons: skipped,
                preview_digest: digest,
                preview_receipt_id: receipt.receipt_id,
                preview_expires_at: receipt.expires_at,
              };
            } catch (err) {
              return {
                ok: false,
                code: err && err.code ? err.code : 'ERR_EVIDENCE_EXPORT_FAILED',
                message: (err && err.message) || '生成导出预览失败',
              };
            }
          });
        }

        // 导出：**必须**先有预览凭据。
        // 弹保存框之前只「核对」凭据（存在、未过期、属于这个窗口/会话）——不消费：
        // 用户可能在这里点取消，取消不该把凭据烧掉，否则再点一次「确认」会莫名其妙报已过期。
        // 真正的 consume 放在写入之前（见下方 enqueue 内），且只在内容身份复核通过之后。
        if (cmd.command === 'ExportCapabilityEvidenceMarkdown') {
          let receipt;
          try {
            const setId = requireId(input.set_id, 'set_id');
            const receiptId = String(input.preview_receipt_id ?? '').trim();
            if (!receiptId) {
              return {
                ok: false,
                code: 'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED',
                message: '确认导出必须带上预览凭据（请先「预览导出」看到将写入的内容再确认）',
              };
            }
            const found = evidenceExportLedger.findEntry(receiptId);
            if (!found) {
              return {
                ok: false,
                code: 'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED',
                message: '这张预览凭据不存在或已过期（可能已经用过了，请重新「预览导出」）',
              };
            }
            if (found.consumed) {
              return {
                ok: false,
                code: 'ERR_EVIDENCE_EXPORT_PREVIEW_CONSUMED',
                message: '这张预览凭据已经用过了，请重新「预览导出」',
              };
            }
            if (String(found.facts.set_id) !== setId) {
              return {
                ok: false,
                code: 'ERR_EVIDENCE_EXPORT_PREVIEW_STALE',
                message: '这张预览凭据属于另一套证据集，请重新「预览导出」',
              };
            }
            if (Number(found.facts.window_id) !== Number(evidenceWindowId)
              || String(found.facts.session_id) !== String(evidenceSessionId)) {
              return {
                ok: false,
                code: 'ERR_EVIDENCE_EXPORT_PREVIEW_STALE',
                message: '这张预览凭据属于另一个窗口或会话，不能在这里写入',
              };
            }
            receipt = found;
          } catch (err) {
            return {
              ok: false,
              code: err && err.code ? err.code : 'ERR_EVIDENCE_EXPORT_PREVIEW_REQUIRED',
              message: (err && err.message) || '确认导出必须带上预览凭据',
            };
          }
          let pickedFile;
          try {
            const win = BrowserWindow.fromWebContents(e.sender);
            const res = await dialog.showSaveDialog(win || undefined, {
              title: '导出能力证据（Markdown）',
              defaultPath: '能力证据.md',
              filters: [{ name: 'Markdown', extensions: ['md'] }],
            });
            if (res.canceled || !res.filePath) return { ok: true, canceled: true };
            pickedFile = res.filePath;
          } catch {
            return { ok: false, code: 'ERR_EVIDENCE_EXPORT_FAILED', message: '无法打开保存对话框' };
          }
          if (!/\.md$/i.test(pickedFile)) pickedFile += '.md';
          return enqueue(() => {
            const bundle = require('./vendor/kernel-main.cjs');
            const EV = require('./lib/evidence/capability-evidence.cjs');
            const store = getDataStorage();
            const readObject = (id) => store.getObject(String(id));
            try {
              const setId = requireId(input.set_id, 'set_id');
              const set = EV.getSet(evidenceDir(), setId);
              if (!set) {
                return { ok: false, code: 'ERR_EVIDENCE_SET_NOT_FOUND', message: '这套证据集不存在' };
              }
              const { exportable, skipped } = bundle.selectEvidenceItems(set, readObject);
              if (exportable.length === 0) {
                return {
                  ok: false,
                  code: 'ERR_EVIDENCE_EXPORT_EMPTY',
                  message: '没有选中且仍然有效的条目，未生成任何文件',
                  skipped_item_ids: skipped.map((s) => s.item_id),
                  skipped_reasons: skipped,
                };
              }
              const goal = store.getObject(String(set.goal_id));
              const goalAvailable = !!goal && goal.type === 'goal' && goal.status === 'active';
              const goalTitle = goalAvailable ? String(goal.title ?? '') : '';
              const digest = capabilityEvidenceDigest({ set, goalTitle, goalAvailable, exportable });
              // 写入前复核 + 一次性消费：重读集合与来源状态后，内容身份必须与预览凭据签发时一致。
              // 期间集合被改（选中/判断/条目增减）或来源失效，都要拒绝而不是「照写旧内容」；
              // 事实不符时 consume 内部不消费，用户的预览仍然有效，可以改回去再写。
              let verified;
              try {
                verified = evidenceExportLedger.consume(receipt.receipt_id, {
                  window_id: evidenceWindowId,
                  session_id: evidenceSessionId,
                  set_id: setId,
                  set_revision: set.revision,
                  preview_digest: digest,
                  exported_item_ids: exportable.map((it) => it.item_id),
                });
              } catch (staleErr) {
                return {
                  ok: false,
                  code: staleErr && staleErr.code ? staleErr.code : 'ERR_EVIDENCE_EXPORT_PREVIEW_STALE',
                  message: (staleErr && staleErr.message) || '导出内容已经变了，请重新预览再确认',
                  preview_digest: digest,
                  exported_item_ids: exportable.map((it) => it.item_id),
                  skipped_item_ids: skipped.map((s) => s.item_id),
                  skipped_reasons: skipped,
                };
              }
              // 写的就是预览时那段文本（含当时的生成时间）——不重新渲染，字节才可能与预览一致。
              evidenceExportFs('write', { file: pickedFile, text: verified.text });
              return {
                ok: true,
                canceled: false,
                file_path: pickedFile,
                generated_at: verified.generated_at,
                exported_item_ids: exportable.map((it) => it.item_id),
                skipped_item_ids: skipped.map((s) => s.item_id),
                skipped_reasons: skipped,
                preview_digest: digest,
                preview_receipt_id: receipt.receipt_id,
              };
            } catch (err) {
              return {
                ok: false,
                code: err && err.code ? err.code : 'ERR_EVIDENCE_EXPORT_FAILED',
                message: (err && err.message) || '导出能力证据失败',
              };
            }
          });
        }

        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const EV = require('./lib/evidence/capability-evidence.cjs');
          const store = getDataStorage();
          const readObject = (id) => store.getObject(String(id));
          const dir = evidenceDir();
          const now = new Date().toISOString();
          try {
            if (cmd.command === 'CapabilityEvidenceList') {
              // 列表带上解析后的条目状态（失效原因要能直接显示，不能只在详情里才算）。
              const sets = EV.listSets(dir).map((set) => ({
                set,
                items: bundle.resolveEvidenceSet(set, readObject),
              }));
              return { ok: true, sets };
            }
            if (cmd.command === 'CapabilityEvidenceGet') {
              const setId = requireId(input.set_id, 'set_id');
              const set = EV.getSet(dir, setId);
              if (!set) {
                return { ok: false, code: 'ERR_EVIDENCE_SET_NOT_FOUND', message: '这套证据集不存在' };
              }
              const goal = store.getObject(String(set.goal_id));
              return {
                ok: true,
                set,
                items: bundle.resolveEvidenceSet(set, readObject),
                goal: goal && goal.type === 'goal'
                  ? { id: goal.id, title: goal.title, status: goal.status }
                  : null,
              };
            }
            if (cmd.command === 'CapabilityEvidenceCreate') {
              const goalId = requireId(input.goal_id, 'goal_id');
              const goal = store.getObject(goalId);
              const goalAvailable = !!goal && goal.type === 'goal' && goal.status === 'active';
              const title = typeof input.title === 'string' && input.title.trim()
                ? input.title.trim()
                : (goalAvailable ? String(goal.title ?? '') : '');
              if (!title) {
                return { ok: false, code: 'ERR_EVIDENCE_GOAL_UNAVAILABLE', message: '这个长期目标已不可用' };
              }
              const result = EV.createSet(dir, {
                setId: bundle.deterministicUuid('capability-evidence:' + goalId),
                goalId,
                title,
                summary: typeof input.summary === 'string' ? input.summary : '',
                now,
                goalAvailable,
              });
              return {
                ok: true,
                set: result.set,
                existing: result.existing,
                items: bundle.resolveEvidenceSet(result.set, readObject),
              };
            }
            if (cmd.command === 'CapabilityEvidenceSave') {
              const set = EV.editSet(dir, {
                setId: requireId(input.set_id, 'set_id'),
                baseRevision: Number(input.base_revision),
                title: typeof input.title === 'string' ? input.title : undefined,
                summary: typeof input.summary === 'string' ? input.summary : undefined,
                now,
              });
              return { ok: true, set, items: bundle.resolveEvidenceSet(set, readObject) };
            }
            if (cmd.command === 'CapabilityEvidenceAddItem') {
              const setId = requireId(input.set_id, 'set_id');
              const practiceId = requireId(input.practice_id, 'practice_id');
              // 加条目时必须当场验活体链——否则会把「早就失效的实践」写成一条证据，
              // 用户看到的是「刚加就失效」，分不清是自己弄错还是数据没了。
              const practice = readObject(practiceId);
              const probe = bundle.resolveEvidenceItemState(
                {
                  item_id: '00000000-0000-4000-8000-000000000000',
                  practice_id: practiceId,
                  capability_gap: '',
                  applicable_context: '',
                  selected: false,
                  added_at: now,
                  edited_at: null,
                  order: 0,
                },
                readObject,
              );
              if (!practice || probe.state !== 'live') {
                return {
                  ok: false,
                  code: 'ERR_EVIDENCE_PRACTICE_UNAVAILABLE',
                  message: '这条实践记录当前不可用，不能加入证据集',
                  reason: probe.invalid_reason,
                };
              }
              const set = EV.addItem(dir, {
                setId,
                itemId: bundle.deterministicUuid('capability-evidence-item:' + setId + ':' + practiceId),
                practiceId,
                capabilityGap: typeof input.capability_gap === 'string' ? input.capability_gap : '',
                applicableContext: typeof input.applicable_context === 'string' ? input.applicable_context : '',
                now,
              });
              return { ok: true, set, items: bundle.resolveEvidenceSet(set, readObject) };
            }
            if (cmd.command === 'CapabilityEvidenceEditItem') {
              const set = EV.editItem(dir, {
                setId: requireId(input.set_id, 'set_id'),
                itemId: requireId(input.item_id, 'item_id'),
                capabilityGap: typeof input.capability_gap === 'string' ? input.capability_gap : undefined,
                applicableContext: typeof input.applicable_context === 'string'
                  ? input.applicable_context : undefined,
                now,
              });
              return { ok: true, set, items: bundle.resolveEvidenceSet(set, readObject) };
            }
            if (cmd.command === 'CapabilityEvidenceRemoveItem') {
              const set = EV.removeItem(dir, {
                setId: requireId(input.set_id, 'set_id'),
                itemId: requireId(input.item_id, 'item_id'),
                now,
              });
              return { ok: true, set, items: bundle.resolveEvidenceSet(set, readObject) };
            }
            if (cmd.command === 'CapabilityEvidenceSetSelection') {
              const set = EV.setSelection(dir, {
                setId: requireId(input.set_id, 'set_id'),
                selectedItemIds: Array.isArray(input.selected_item_ids)
                  ? input.selected_item_ids.map(String) : [],
                now,
              });
              return { ok: true, set, items: bundle.resolveEvidenceSet(set, readObject) };
            }
            const set = EV.deleteSet(dir, requireId(input.set_id, 'set_id'));
            return { ok: true, ...set };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '证据集结构不合法: ' + firstZodIssue(err) };
            }
            return {
              ok: false,
              code: err && err.code ? err.code : 'ERR_EVIDENCE_INTERNAL',
              message: (err && err.message) || '证据集命令失败',
            };
          }
        });
      }
      // ── P2-2：长期场景实例（长期对象 + 运行观察面）──
      // 实例与运行摘要存独立文件 growth-data/scene-instances.json（契约
      // docs/SCENE-INSTANCE-CONTRACT.md v1），主进程单一写者队列内原子读写。
      // 服务端权威：instance_id 由幂等键确定性派生（重放同键返回原实例）、created_at/
      // updated_at/change_log.at 一律服务端盖章，不信任客户端时钟。
      // 进入（Enter）前做运行前复核（P11/P12 接缝）：能力版本必须与当前注册中心一致且
      // 未停用；资料授权必须仍可读且内容摘要未漂移。任一不通过 → 拒绝进入并给出实际原因。
      const SCENE_INSTANCE_COMMANDS = [
        'SceneInstanceCreate',
        'SceneInstanceUpdate',
        'SceneInstanceEnter',
        'SceneInstancePause',
        'SceneInstanceResume',
        'SceneInstanceClose',
        'SceneInstanceList',
        'SceneInstanceGet',
        'SceneCapabilityCatalog',
        'SceneRunSummaryList',
        'SceneRunSummaryGet',
        'ScenePreviewDiscard',
      ];
      if (SCENE_INSTANCE_COMMANDS.includes(cmd.command)) {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const Si = require('./lib/scene/scene-instances.cjs');
          const dir = path.join(app.getPath('userData'), 'growth-data');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          const requireString = (value, label) => {
            if (typeof value !== 'string' || !value.trim()) {
              throw Object.assign(new Error('缺少 ' + label), { code: 'ERR_PAYLOAD' });
            }
            return value.trim();
          };
          try {
            if (cmd.command === 'SceneInstanceCreate') {
              if (typeof cmd.idempotencyKey !== 'string' || !cmd.idempotencyKey) {
                return { ok: false, code: 'ERR_PAYLOAD', message: '缺少幂等键' };
              }
              const { instance, existing } = Si.createInstance(dir, {
                instance_id: bundle.deterministicUuid('scene-instance:' + cmd.idempotencyKey),
                title: requireString(input.title, '场景标题'),
                purpose: input.purpose,
                goal_text: typeof input.goal_text === 'string' ? input.goal_text : '',
                material_authorizations: Array.isArray(input.material_authorizations)
                  ? input.material_authorizations
                  : [],
                capability_bindings: Array.isArray(input.capability_bindings) ? input.capability_bindings : [],
                // P12：场景级来源授权（与能力/资料正交，身份+版本+范围，不含正文）。
                source_authorizations: Array.isArray(input.source_authorizations)
                  ? input.source_authorizations
                  : [],
                // P13：场景级个人认识授权（身份+版本，正交于资料/能力/来源）。
                // 收口卡 1：版本与证据快照由主进程从权威档案核定，客户端提交值只在
                // 「要授权哪一条认识」这一层起作用（空/伪造快照一律被重算覆盖）。
                model_authorizations: deriveSceneModelAuthorizations(input.model_authorizations),
                cadence: input.cadence && typeof input.cadence === 'object' ? input.cadence : undefined,
                created_at: new Date().toISOString(),
              });
              return { ok: true, instance, existing };
            }
            if (cmd.command === 'SceneInstanceUpdate') {
              const { instance, changed } = Si.updateInstance(dir, {
                instance_id: requireString(input.instance_id, 'instance_id'),
                base_revision: Number(input.base_revision),
                title: typeof input.title === 'string' ? input.title : undefined,
                goal_text: typeof input.goal_text === 'string' ? input.goal_text : undefined,
                append_material_authorizations: Array.isArray(input.append_material_authorizations)
                  ? input.append_material_authorizations
                  : [],
                append_capability_bindings: Array.isArray(input.append_capability_bindings)
                  ? input.append_capability_bindings
                  : [],
                // 定向收口（第 3 项）：已保存实例的配置可实际编辑——移除资料、解绑能力、
                // 重绑能力版本。范围真的变化时内核把 active 实例退回 draft（须重新进入复核），
                // 旧授权不会被用来跑新配置。
                remove_material_document_ids: Array.isArray(input.remove_material_document_ids)
                  ? input.remove_material_document_ids
                  : [],
                remove_capability_ids: Array.isArray(input.remove_capability_ids)
                  ? input.remove_capability_ids
                  : [],
                rebind_capability_versions: Array.isArray(input.rebind_capability_versions)
                  ? input.rebind_capability_versions
                  : [],
                // P12：来源授权可增可移除；范围变化由内核把 active 退回 draft。
                append_source_authorizations: Array.isArray(input.append_source_authorizations)
                  ? input.append_source_authorizations
                  : [],
                remove_source_ids: Array.isArray(input.remove_source_ids)
                  ? input.remove_source_ids
                  : [],
                // P13：个人认识授权可增可移除；范围变化由内核把 active 退回 draft。
                // 收口卡 1：新增的授权同样走权威核定（不信任提交的 version/evidence_ids）。
                append_model_authorizations: deriveSceneModelAuthorizations(input.append_model_authorizations),
                remove_model_ids: Array.isArray(input.remove_model_ids)
                  ? input.remove_model_ids
                  : [],
                cadence: input.cadence && typeof input.cadence === 'object' ? input.cadence : undefined,
                append_outcome_refs:
                  input.append_outcome_refs && typeof input.append_outcome_refs === 'object'
                    ? input.append_outcome_refs
                    : undefined,
                at: new Date().toISOString(),
                detail: typeof input.detail === 'string' ? input.detail : '',
              });
              return { ok: true, instance, changed };
            }
            if (cmd.command === 'SceneInstanceEnter') {
              const instanceId = requireString(input.instance_id, 'instance_id');
              const current = Si.getInstance(dir, instanceId);
              if (!current) {
                return { ok: false, code: 'ERR_SCENE_INSTANCE_NOT_FOUND', message: '场景实例不存在' };
              }
              // 运行前复核：能力版本（P11）与资料授权（P12）——不通过即拒绝进入，
              // 界面按 code/message 显示实际原因，不静默放行。
              const precheck = precheckSceneInstanceScope(bundle, current);
              if (!precheck.ok) return precheck;
              const { instance } = Si.enterInstance(dir, {
                instance_id: instanceId,
                base_revision: Number(input.base_revision),
                at: new Date().toISOString(),
              });
              return { ok: true, instance, scope_check: precheck.scope_check };
            }
            if (cmd.command === 'SceneInstancePause') {
              const { instance } = Si.pauseInstance(dir, {
                instance_id: requireString(input.instance_id, 'instance_id'),
                base_revision: Number(input.base_revision),
                reason: typeof input.reason === 'string' ? input.reason : '',
                at: new Date().toISOString(),
              });
              return { ok: true, instance };
            }
            if (cmd.command === 'SceneInstanceResume') {
              const { instance } = Si.resumeInstance(dir, {
                instance_id: requireString(input.instance_id, 'instance_id'),
                base_revision: Number(input.base_revision),
                at: new Date().toISOString(),
              });
              return { ok: true, instance };
            }
            if (cmd.command === 'SceneInstanceClose') {
              const closeInstanceId = requireString(input.instance_id, 'instance_id');
              // 定向收口（第 2 项）：关闭与启动在权威层不交错——该实例还有未结算的运行
              // （running）时拒绝关闭，要求先取消；否则会出现「场景已关闭、运行仍在跑完」
              // 的成功路径（真机反例）。
              const running = Si.listRunningSummaries(dir, closeInstanceId);
              if (running.length > 0) {
                return {
                  ok: false,
                  code: 'ERR_SCENE_INSTANCE_RUNNING',
                  message: `这个场景还有 ${running.length} 个运行未结束（${running
                    .map((row) => String(row.run_id))
                    .join('、')}），请先取消它们再关闭`,
                };
              }
              const { instance, existing } = Si.closeInstance(dir, {
                instance_id: closeInstanceId,
                base_revision: Number(input.base_revision),
                reason: typeof input.reason === 'string' ? input.reason : '',
                at: new Date().toISOString(),
              });
              return { ok: true, instance, existing };
            }
            if (cmd.command === 'SceneInstanceList') {
              return { ok: true, instances: Si.listInstances(dir) };
            }
            if (cmd.command === 'SceneInstanceGet') {
              const instance = Si.getInstance(dir, requireString(input.instance_id, 'instance_id'));
              if (!instance) {
                return { ok: false, code: 'ERR_SCENE_INSTANCE_NOT_FOUND', message: '场景实例不存在' };
              }
              return {
                ok: true,
                instance,
                run_summaries: Si.listRunSummaries(dir, { instanceId: instance.instance_id, limit: 20 }),
              };
            }
            // ScenePreviewDiscard：界面「退出（不启动）」时由主进程作废这张预览依据。
            // 归属核验放在主进程（签发时的窗口 + 受信会话），别处拿不走、也作废不了。
            // 作废是显式动作：不靠后续签发间接失效，所以退出之后再提交原依据会被拒。
            if (cmd.command === 'ScenePreviewDiscard') {
              const previewId = requireString(input.preview_id, 'preview_id');
              const windowId = e && e.sender && typeof e.sender.id === 'number' ? e.sender.id : -1;
              const { getTrustedSessionId: getSessionForPreview } = require('./lib/agent/agent-run-runtime.cjs');
              const discarded = scenePreviewLedger.discardOwned(previewId, {
                windowId,
                sessionId: getSessionForPreview(windowId),
              });
              return {
                ok: true,
                preview_id: discarded.preview_id,
                discarded: true,
                instance_id: discarded.facts.instance_id,
                instance_revision: discarded.facts.instance_revision,
              };
            }
            // SceneCapabilityCatalog：只读能力目录（P11 接缝的「从场景看可用能力」）。
            // 与运行前复核用同一份装配（buildSceneCapabilityRegistry），所以界面看到的
            // 版本就是进入时核验的版本；停用能力也照实返回（status），由界面提示。
            if (cmd.command === 'SceneCapabilityCatalog') {
              const capabilities = sceneCapabilityRegistryModule.listSceneCapabilities(bundle, {
                growthDataDir: dir,
              });
              return { ok: true, capabilities, generated_at: new Date().toISOString() };
            }
            // SceneRunSummaryList：只读运行历史（可按实例过滤）。
            if (cmd.command === 'SceneRunSummaryGet') {
              // 定向收口（第 3 项）：单条摘要 + 脱敏回执视图——重启后详情与摘要一一对应。
              // 回执视图缺失（Broker 未产出回执 / 旧档）时 receipt_view 为 null，
              // 界面按「回执不可用」如实显示，不冒充可查。
              const summaryId = requireString(input.summary_id, 'summary_id');
              const summary = Si.getRunSummary(dir, summaryId);
              if (!summary) {
                return { ok: false, code: 'ERR_SCENE_RUN_SUMMARY_NOT_FOUND', message: '运行摘要不存在' };
              }
              return { ok: true, summary, receipt_view: summary.receipt_view ?? null };
            }
            const instanceId = typeof input.instance_id === 'string' && input.instance_id.trim()
              ? input.instance_id.trim()
              : null;
            return {
              ok: true,
              run_summaries: Si.listRunSummaries(dir, {
                instanceId: instanceId || undefined,
                limit: Number.isInteger(Number(input.limit)) ? Number(input.limit) : 50,
              }),
            };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '场景实例结构不合法: ' + firstZodIssue(err) };
            }
            return {
              ok: false,
              code: err && err.code ? err.code : 'ERR_SCENE_INSTANCE_INTERNAL',
              message: (err && err.message) || '场景实例命令失败',
            };
          }
        });
      }
      // ── P8：跨场景多视角汇总（契约 docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md v1）──
      // 汇总存独立文件 growth-data/scene-synthesis.json，主进程单一写者队列内原子读写。
      //
      // 三条边界写在这里，避免以后改坏：
      // 1) **不新起场景运行**。刷新只读既有运行摘要与 Broker 里那次运行的候选；要跑场景
      //    请到「场景」页走既有预览依据与能力身份核验。复制第二套运行编排会绕过 P2-2/P11。
      // 2) **视角卡存快照**（引用 + 标题 + 摘要截断），不存知识正文、不存复盘原文。
      //    活体状态在读取时重算，所以擦除后能如实变成 invalid，而不是假装还在。
      // 3) **不替用户下结论**。只并列机械可判的三类张力，采纳是用户自己的选择。
      const SCENE_SYNTHESIS_COMMANDS = [
        'SceneSynthesisList',
        'SceneSynthesisGet',
        'SceneSynthesisCreate',
        'SceneSynthesisRefresh',
        'SceneSynthesisBindRuns',
        'SceneSynthesisAdopt',
        'SceneSynthesisDelete',
      ];
      if (SCENE_SYNTHESIS_COMMANDS.includes(cmd.command)) {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const Ys = require('./lib/scene/scene-synthesis.cjs');
          const Si = require('./lib/scene/scene-instances.cjs');
          const dir = path.join(app.getPath('userData'), 'growth-data');
          const input = cmd.input && typeof cmd.input === 'object' ? cmd.input : {};
          const requireString = (value, label) => {
            if (typeof value !== 'string' || !value.trim()) {
              throw Object.assign(new Error('缺少 ' + label), { code: 'ERR_PAYLOAD' });
            }
            return value.trim();
          };
          const store = getDataStorage();
          const readObject = (id) => {
            const o = store.getObject(String(id));
            return o ? { id: o.id, type: o.type, status: o.status, title: o.title ?? null } : null;
          };
          const readInstance = (id) => {
            const inst = Si.getInstance(dir, String(id));
            return inst ? { phase: inst.phase } : null;
          };
          /**
           * 组装一张视角卡。
           *
           * 判断与证据只能来自 Broker 里那次运行的候选（候选信封含 source_refs 与 summary）。
           * 冷重启后 Broker 内存已空 → 视角卡照常生成（运行事实取自落盘摘要），
           * 但 evidence/judgment 为空。这是诚实的：宁可显示「这次运行没留下判断」，
           * 也不要从摘要计数里编出内容来。
           */
          const buildView = (instance, instanceId, synthesisId, boundRunId) => {
            const base = {
              view_id: bundle.deterministicUuid('synthesis-view:' + synthesisId + ':' + instanceId),
              instance_id: instanceId,
              instance_title: instance ? String(instance.title ?? '') : '',
              run_id: null,
              run_status: null,
              started_at: null,
              finished_at: null,
              receipt_available: false,
              evidence: [],
              judgment: [],
              limitation: {
                delivered_count: 0,
                blocked_count: 0,
                filtered_out_count: 0,
                permission_denied_count: 0,
                invoked_capability_ids: [],
                error_code: null,
                note: null,
              },
              unavailable_reason: 'no_run',
            };
            if (!instance) return base;
            const summaries = Si.listRunSummaries(dir, { instanceId, limit: 200 });
            const completed = summaries.filter((s) => s.status === 'completed');
            if (completed.length === 0) {
              return {
                ...base,
                unavailable_reason: instance.phase === 'closed' ? 'instance_closed' : 'no_run',
              };
            }
            // 只认用户指定过的那次运行。没指定就标 run_unbound 让用户去选——
            // 自动挑「最近一次」会让新问题悄悄沿用旧结论，这是 P8 复验退回的第一条。
            const done = boundRunId ? completed.find((s) => s.run_id === boundRunId) : null;
            if (!done) {
              return {
                ...base,
                unavailable_reason: instance.phase === 'closed' ? 'instance_closed' : 'run_unbound',
              };
            }
            const scope = done.scope_summary || {};
            const view = {
              ...base,
              run_id: done.run_id,
              run_status: done.status,
              started_at: done.started_at,
              finished_at: done.ended_at ?? null,
              receipt_available: !!done.receipt_available,
              limitation: {
                delivered_count: Number(scope.delivered_knowledge_count ?? 0),
                blocked_count: Number(done.receipt_view?.context?.blocked_count ?? 0),
                filtered_out_count: Number(
                  done.receipt_view?.permissions?.denied ?? 0,
                ),
                permission_denied_count: Number(done.receipt_view?.permissions?.denied ?? 0),
                invoked_capability_ids: Array.isArray(scope.invoked_capability_ids)
                  ? scope.invoked_capability_ids.map(String)
                  : [],
                error_code: done.error_code ?? null,
                note: done.note ?? null,
              },
              unavailable_reason: null,
            };
            // 候选只在 Broker 内存里（冷重启即失，见契约 §1）。
            let candidates = [];
            try {
              // 本文件没有 'use strict'，模块作用域也没有 getAgentRunBroker 绑定：
              // 顶层/回调里直接引用它只会抛 ReferenceError，被下面的 catch 吞成
              // 「没有候选」——视角卡于是永远空着，而运行本身是成功的。
              // 同类缺陷已踩过四次（P2-2 归属、预览依据），这里必须自带 require。
              const { getAgentRunBroker } = require('./lib/agent/agent-run-runtime.cjs');
              const broker = getAgentRunBroker(getDataStorage);
              const record = broker && broker._test && broker._test.runs
                ? broker._test.runs.get(done.run_id)
                : null;
              if (record && Array.isArray(record.candidates)) candidates = record.candidates;
            } catch {
              candidates = [];
            }
            const evidenceSeen = new Set();
            const evidence = [];
            const judgment = [];
            for (const cand of candidates.slice(0, bundle.SYNTHESIS_JUDGMENT_MAX)) {
              const sourceIds = (cand.source_refs || []).map((r) => String(r.object_id));
              judgment.push({
                candidate_id: String(cand.candidate_id ?? ''),
                statement_kind: String(cand.statement_kind ?? 'fact'),
                title: String(cand.title ?? ''),
                summary_excerpt: bundle.excerptOf(String(cand.summary ?? ''), bundle.SYNTHESIS_EXCERPT_MAX),
                source_object_ids: sourceIds,
                state: 'live',
                invalid_reason: null,
                judgment_source: 'live',
              });
              for (const oid of sourceIds) {
                if (evidenceSeen.has(oid)) continue;
                if (evidence.length >= bundle.SYNTHESIS_EVIDENCE_MAX) break;
                evidenceSeen.add(oid);
                const o = readObject(oid);
                evidence.push({
                  object_id: oid,
                  object_type: o ? String(o.type) : 'unknown',
                  title: o && o.title ? String(o.title) : '',
                  state: 'live',
                  invalid_reason: null,
                });
              }
            }
            return { ...view, evidence, judgment };
          };
          try {
            if (cmd.command === 'SceneSynthesisList') {
              const all = Ys.listSyntheses(dir);
              return { ok: true, syntheses: all.map((s) => Ys.listView(s)) };
            }
            if (cmd.command === 'SceneSynthesisGet') {
              const synthesisId = requireString(input.synthesis_id, 'synthesis_id');
              const found = Ys.getSynthesis(dir, synthesisId);
              if (!found) {
                return { ok: false, code: 'ERR_SYNTHESIS_NOT_FOUND', message: '这份汇总不存在' };
              }
              const resolved = Ys.resolveSynthesis(found, readObject, readInstance);
              return {
                ok: true,
                synthesis: resolved,
                tensions: bundle.detectSynthesisTensions(resolved.views),
                adopted: bundle.resolveAdoptedRefs(resolved),
              };
            }
            if (cmd.command === 'SceneSynthesisCreate') {
              if (typeof cmd.idempotencyKey !== 'string' || !cmd.idempotencyKey) {
                return { ok: false, code: 'ERR_PAYLOAD', message: '缺少幂等键' };
              }
              const questionText = requireString(input.question_text, 'question_text');
              const instanceIds = Array.isArray(input.instance_ids)
                ? input.instance_ids.map(String)
                : [];
              // 先核实例在场：引用了不存在的场景要当场拒，而不是等刷新时才空着。
              for (const iid of instanceIds) {
                if (!Si.getInstance(dir, iid)) {
                  return {
                    ok: false,
                    code: 'ERR_SYNTHESIS_INSTANCE_MISSING',
                    message: '引用的场景不存在：' + iid,
                  };
                }
              }
              const created = Ys.createSynthesis(dir, {
                synthesisId: bundle.deterministicUuid(
                  'scene-synthesis:' + questionText + ':' + instanceIds.join(','),
                ),
                questionText,
                questionId: typeof input.question_id === 'string' && input.question_id.trim()
                  ? input.question_id.trim()
                  : null,
                instanceIds,
                now: new Date().toISOString(),
              });
              return {
                ok: true,
                synthesis: created.synthesis,
                existing: created.existing,
              };
            }
            if (cmd.command === 'SceneSynthesisRefresh') {
              const synthesisId = requireString(input.synthesis_id, 'synthesis_id');
              const found = Ys.getSynthesis(dir, synthesisId);
              if (!found) {
                return { ok: false, code: 'ERR_SYNTHESIS_NOT_FOUND', message: '这份汇总不存在' };
              }
              // 只按**用户绑定过的运行**建视角，不自动挑「最近一次」——同一个场景跑过
              // 多次，最近那次未必在回答这个问题。没绑定就如实标 run_unbound。
              const views = found.instance_ids.map((iid) =>
                buildView(
                  Si.getInstance(dir, iid),
                  iid,
                  synthesisId,
                  bundle.boundRunId(found, iid),
                ),
              );
              const updated = Ys.refreshSynthesis(dir, {
                synthesisId,
                views,
                now: new Date().toISOString(),
                baseRevision: input.base_revision,
              });
              const resolved = Ys.resolveSynthesis(updated, readObject, readInstance);
              return {
                ok: true,
                synthesis: resolved,
                tensions: bundle.detectSynthesisTensions(resolved.views),
                adopted: bundle.resolveAdoptedRefs(resolved),
              };
            }
            if (cmd.command === 'SceneSynthesisBindRuns') {
              const synthesisId = requireString(input.synthesis_id, 'synthesis_id');
              const found = Ys.getSynthesis(dir, synthesisId);
              if (!found) {
                return { ok: false, code: 'ERR_SYNTHESIS_NOT_FOUND', message: '这份汇总不存在' };
              }
              const raw = Array.isArray(input.bindings) ? input.bindings : [];
              const now = new Date().toISOString();
              const bindings = [];
              for (const item of raw) {
                const instanceId = requireString(item && item.instance_id, 'instance_id');
                const runId = requireString(item && item.run_id, 'run_id');
                if (!found.instance_ids.includes(instanceId)) {
                  return {
                    ok: false,
                    code: 'ERR_SYNTHESIS_REF_NOT_IN_VIEW',
                    message: '场景「' + instanceId + '」不在这份汇总里，不能给它指定运行',
                  };
                }
                // 运行必须真实属于这个场景且已完成：拿别人的 run_id 或未完成的运行
                // 都会让视角卡展示一次根本没回答过这个问题的运行。
                const summaries = Si.listRunSummaries(dir, { instanceId, limit: 200 });
                const hit = summaries.find((s) => s.run_id === runId);
                if (!hit) {
                  return {
                    ok: false,
                    code: 'ERR_SYNTHESIS_RUN_NOT_FOUND',
                    message: '这个场景下没有这次运行：' + runId,
                  };
                }
                if (hit.status !== 'completed') {
                  return {
                    ok: false,
                    code: 'ERR_SYNTHESIS_RUN_NOT_COMPLETED',
                    message: '这次运行还没完成（' + String(hit.status) + '），不能作为回答这个问题的依据',
                  };
                }
                bindings.push({ instance_id: instanceId, run_id: runId, bound_at: now });
              }
              const updated = Ys.bindRuns(dir, {
                synthesisId,
                bindings,
                now,
                baseRevision: input.base_revision,
              });
              const resolved = Ys.resolveSynthesis(updated, readObject, readInstance);
              return {
                ok: true,
                synthesis: resolved,
                tensions: bundle.detectSynthesisTensions(resolved.views),
                adopted: bundle.resolveAdoptedRefs(resolved),
              };
            }
            if (cmd.command === 'SceneSynthesisAdopt') {
              const synthesisId = requireString(input.synthesis_id, 'synthesis_id');
              const found = Ys.getSynthesis(dir, synthesisId);
              if (!found) {
                return { ok: false, code: 'ERR_SYNTHESIS_NOT_FOUND', message: '这份汇总不存在' };
              }
              // 采纳前必须按当前活体重算一次：界面上的按钮可能停在旧状态。
              const resolved = Ys.resolveSynthesis(found, readObject, readInstance);
              const refs = Array.isArray(input.adopted_refs) ? input.adopted_refs : [];
              const updated = Ys.adoptRefs(dir, {
                synthesisId,
                // 采纳判定必须基于「此刻」的活体状态，不是落盘快照里的旧 state。
                base: resolved,
                // 界面手上的版本号：过期草稿不能覆盖别人刚写的结果（P8 复验退回第二条）。
                baseRevision: input.base_revision,
                adoptedRefs: refs.map((r) => ({
                  view_id: String(r && r.view_id ? r.view_id : ''),
                  kind: String(r && r.kind ? r.kind : ''),
                  ref_id: String(r && r.ref_id ? r.ref_id : ''),
                })),
                adoptionNote: typeof input.adoption_note === 'string' ? input.adoption_note : null,
                now: new Date().toISOString(),
              });
              const again = Ys.resolveSynthesis(updated, readObject, readInstance);
              return {
                ok: true,
                synthesis: again,
                adopted: bundle.resolveAdoptedRefs(again),
                // 采纳依据的是 resolved 里的活体状态；这里回传它，便于界面核对
                // 「你采纳的那一刻这些条目是什么状态」。
                resolved_view_count: resolved.views.filter((v) => v.unavailable_reason === null).length,
              };
            }
            const synthesisId = requireString(input.synthesis_id, 'synthesis_id');
            return { ok: true, ...Ys.deleteSynthesis(dir, synthesisId) };
          } catch (err) {
            if (err && Array.isArray(err.issues)) {
              return { ok: false, code: 'ERR_PAYLOAD', message: '汇总结构不合法: ' + firstZodIssue(err) };
            }
            return {
              ok: false,
              code: err && err.code ? err.code : 'ERR_SYNTHESIS_INTERNAL',
              message: (err && err.message) || '汇总命令失败',
            };
          }
        });
      }
      // EraseContent / 成功擦除回执刻意不在 gp:data:command：D3b 主进程擦除协调器内部能力，renderer 永不可达。
      // EmitContextCandidate 刻意不在 gp:data:command 处理：AI 情境候选只能由主进程内部 AI 链路产出。
      // RecordAssistantResponse 刻意不在 gp:data:command 处理（白名单不可达）；主进程模型链路
      // 在模型结束后直接调 bundle.buildRecordAssistantResponse 内部提交，不经 renderer。

      if (cmd.command === 'CreateCommitment') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少承诺 input' };
          }
          if (typeof cmd.input.title !== 'string' || !cmd.input.title.trim()) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '阶段承诺内容必填' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          // 纯构造（不落盘）：Goal 容器 +（非 exploring）Commitment，各带 created 事件；
          // ID/时间/初始状态全部由主进程侧工厂生成，renderer 只发 narrow input。
          let built;
          try {
            built = bundle.buildCreateCommitment(cmd.input);
          } catch (z) {
            return { ok: false, code: 'ERR_PAYLOAD', message: '承诺结构不合法: ' + firstZodIssue(z) };
          }
          if (cmd.idempotencyKey) {
            // 事件级幂等键按"命令键+稳定后缀"派生，重放时完全一致
            built.events.forEach((ev, i) => {
              ev.idempotency_key = cmd.idempotencyKey + ':' + (built.objects[i]?.type ?? String(i));
            });
          }
          const fingerprint = bundle.checksumOf(cmd.input); // 按调用方原始输入
          const res = store.commitDomain({
            command: 'CreateCommitment',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            upsertObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            receipt: res.receipt,
            goal: res.objects[0] ?? built.objects[0],
            commitment: res.objects[1] ?? null,
            objects: res.objects,
            events: built.events,
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      if (cmd.command === 'UpdateCommitment') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少承诺编辑 input' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          const existing = store.getObject(String(cmd.input.commitment_id ?? ''));
          if (!existing || existing.type !== 'commitment') {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '承诺不存在' };
          }
          // 命令层幂等重放：同键+同命令+同指纹 → 回第一次原始回执（即使内容已与现状一致）
          if (cmd.idempotencyKey) {
            const hit = store.lookupIdempotency(cmd.idempotencyKey, 'UpdateCommitment', bundle.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, changed: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          // 纯构造：只有 active 可编辑；内容未变化 → changed:false（不推进 generation）
          let built;
          try {
            built = bundle.buildUpdateCommitment(existing, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: '承诺编辑不合法: ' + firstZodIssue(z) };
          }
          if (!built.changed) {
            return { ok: true, changed: false, object: built.objects[0], events: [] };
          }
          if (cmd.idempotencyKey) built.events[0].idempotency_key = cmd.idempotencyKey + ':upd';
          const fingerprint = bundle.checksumOf(cmd.input);
          const res = store.commitDomain({
            command: 'UpdateCommitment',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            updateObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            changed: true,
            receipt: res.receipt,
            object: res.updatedObjects?.[0] ?? built.objects[0],
            event: built.events[0],
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      if (cmd.command === 'WithdrawCommitment') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少承诺撤回 input' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          const existing = store.getObject(String(cmd.input.commitment_id ?? ''));
          if (!existing || existing.type !== 'commitment') {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '承诺不存在' };
          }
          // 命令层幂等重放：同键+同命令+同指纹 → 回第一次原始回执
          if (cmd.idempotencyKey) {
            const hit = store.lookupIdempotency(cmd.idempotencyKey, 'WithdrawCommitment', bundle.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          // 级联：撤回承诺 +（关联目标仍 active/exploring 时）同事务释放目标；
          // 状态机拒绝（非 active）→ ERR_INVALID_STATE 由外层转稳定码
          let built;
          try {
            const linkedGoal = existing.related_goal_id ? store.getObject(String(existing.related_goal_id)) : null;
            built = bundle.buildWithdrawCommitment(existing, linkedGoal, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: '承诺撤回不合法: ' + firstZodIssue(z) };
          }
          if (cmd.idempotencyKey) {
            built.events.forEach((ev, i) => {
              ev.idempotency_key = cmd.idempotencyKey + ':cancel:' + (built.objects[i]?.type ?? String(i));
            });
          }
          const fingerprint = bundle.checksumOf(cmd.input);
          const res = store.commitDomain({
            command: 'WithdrawCommitment',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            updateObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            receipt: res.receipt,
            commitment: res.updatedObjects?.[0] ?? built.objects[0],
            goal: res.updatedObjects?.[1] ?? null,
            events: built.events,
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      if (cmd.command === 'LinkActionToCommitment') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少关联 input' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          const action = store.getObject(String(cmd.input.action_id ?? ''));
          if (!action || action.type !== 'action') {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '行动不存在' };
          }
          const commitment = store.getObject(String(cmd.input.commitment_id ?? ''));
          if (!commitment || commitment.type !== 'commitment') {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '承诺不存在' };
          }
          // 幂等重放（冻结顺序 4）：同键同内容回第一次回执
          if (cmd.idempotencyKey) {
            const hit = store.lookupIdempotency(cmd.idempotencyKey, 'LinkActionToCommitment', bundle.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          // 冻结顺序 5) generation 预检；6) 状态机在 builder 内（承诺须 active）
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          let built;
          try {
            built = bundle.buildLinkActionToCommitment(action, commitment, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: '关联不合法: ' + firstZodIssue(z) };
          }
          if (!built.changed) {
            return { ok: true, changed: false, object: built.objects[0], events: [] };
          }
          if (cmd.idempotencyKey) built.events[0].idempotency_key = cmd.idempotencyKey + ':link';
          const fingerprint = bundle.checksumOf(cmd.input);
          const res = store.commitDomain({
            command: 'LinkActionToCommitment',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            updateObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            changed: true,
            receipt: res.receipt,
            object: res.updatedObjects?.[0] ?? built.objects[0],
            event: built.events[0],
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      if (cmd.command === 'UnlinkActionFromCommitment') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少解除关联 input' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          const action = store.getObject(String(cmd.input.action_id ?? ''));
          if (!action || action.type !== 'action') {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '行动不存在' };
          }
          if (cmd.idempotencyKey) {
            const hit = store.lookupIdempotency(cmd.idempotencyKey, 'UnlinkActionFromCommitment', bundle.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          let built;
          try {
            built = bundle.buildUnlinkActionFromCommitment(action, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: '解除关联不合法: ' + firstZodIssue(z) };
          }
          if (!built.changed) {
            return { ok: true, changed: false, object: built.objects[0], events: [] };
          }
          if (cmd.idempotencyKey) built.events[0].idempotency_key = cmd.idempotencyKey + ':unlink';
          const fingerprint = bundle.checksumOf(cmd.input);
          const res = store.commitDomain({
            command: 'UnlinkActionFromCommitment',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            updateObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            changed: true,
            receipt: res.receipt,
            object: res.updatedObjects?.[0] ?? built.objects[0],
            event: built.events[0],
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      if (cmd.command === 'ReassignActionCommitment') {
        return await enqueue(() => {
          const bundle = require('./vendor/kernel-main.cjs');
          const store = getDataStorage();
          if (!cmd.input || typeof cmd.input !== 'object') {
            return { ok: false, code: 'ERR_PAYLOAD', message: '缺少重新归属 input' };
          }
          if (JSON.stringify(cmd.input).length > 64 * 1024) {
            return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
          }
          const action = store.getObject(String(cmd.input.action_id ?? ''));
          if (!action || action.type !== 'action') {
            return { ok: false, code: 'ERR_NOT_FOUND', message: '行动不存在' };
          }
          if (cmd.idempotencyKey) {
            const hit = store.lookupIdempotency(cmd.idempotencyKey, 'ReassignActionCommitment', bundle.checksumOf(cmd.input));
            if (hit.status === 'hit') {
              return { ok: true, receipt: { ...hit.record.receipt, existing: true }, existing: true, replay: true };
            }
          }
          if (typeof cmd.baseGeneration === 'number' && cmd.baseGeneration !== store.getGeneration()) {
            return { ok: false, code: 'ERR_VERSION_CONFLICT', generation: store.getGeneration() };
          }
          const toCommitment = store.getObject(String(cmd.input.to_commitment_ref_id ?? ''));
          let built;
          try {
            built = bundle.buildReassignActionCommitment(action, toCommitment, cmd.input);
          } catch (z) {
            if (z && typeof z.code === 'string' && z.code.startsWith('ERR_')) throw z;
            return { ok: false, code: 'ERR_PAYLOAD', message: '重新归属不合法: ' + firstZodIssue(z) };
          }
          if (!built.changed) {
            return { ok: true, changed: false, object: built.objects[0], events: [] };
          }
          if (cmd.idempotencyKey) built.events[0].idempotency_key = cmd.idempotencyKey + ':reassign';
          const fingerprint = bundle.checksumOf(cmd.input);
          const res = store.commitDomain({
            command: 'ReassignActionCommitment',
            idempotencyKey: cmd.idempotencyKey ?? undefined,
            fingerprint,
            baseGeneration: cmd.baseGeneration,
            updateObjects: built.objects,
            appendEvents: built.events,
          });
          return {
            ok: true,
            changed: true,
            receipt: res.receipt,
            object: res.updatedObjects?.[0] ?? built.objects[0],
            event: built.events[0],
            existing: Boolean(res.receipt.existing),
          };
        });
      }
      return { ok: false, code: 'ERR_UNKNOWN_COMMAND' };
    } catch (err) {
      return errorEnvelope(err);
    }
  });

  // ── D3b-5 擦除 UI 桥（只读投影 + 两个受限写通道；不暴露底层原语）──────────
  // 列表/详情/预览/回执全部**脱敏投影**：不下发 reason 正文、不返回任何
  // plan/DEK/票据/HMAC 密钥原语。execute/abort 是受限写通道（request_id
  // + 确认票据 + 保守选项），执行端口对 hard_delete=true 恒返回
  // ERR_ERASURE_HARD_DELETE_BLOCKED（D3b-6 复签前不执行彻底删除）。
  // hardening-3：withdraw 通道已移除——recorded→withdrawn 状态转移落地前不暴露。
  ipcMain.handle('gp:data:erasure-requests', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // 评审 P0（D1 storage gate）：legacy 会话里绝不能为「读一个空列表」而构造业务存储——
    // 那会惰性创建 growth-data 影子文件事实源。未迁移时擦除清单本就是空的。
    if (!STORAGE_SESSION.fileWritable) return { ok: true, requests: [] };
    return enqueue(() => {
      const store = getDataStorage();
      const rt = getErasureRuntime();
      const reqs = store.getAllObjects()
        .filter((o) => o.type === 'erasure_request')
        .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
      const journal = rt ? ErasureJournal.readErasureJournal(rt.dataDir) : null;
      return {
        ok: true,
        requests: reqs.map((r) => ErasureRuntime.requestToView(r, journal, rt ? liveBootstrapDecision() : null)),
      };
    });
  });

  ipcMain.handle('gp:data:erasure-status', (e, requestId) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // 评审 P0（D1 storage gate）：同上——未迁移时没有擦除请求可查，别为查询构造存储。
    if (!STORAGE_SESSION.fileWritable) {
      return { ok: false, code: 'ERR_NOT_MIGRATED', message: '擦除执行仅在迁移与激活完成后可用' };
    }
    return enqueue(() => {
      if (typeof requestId !== 'string' || !requestId) {
        return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 requestId' };
      }
      const store = getDataStorage();
      const rt = getErasureRuntime();
      const req = store.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
      if (!req) return { ok: false, code: 'ERR_ERASURE_REQUEST_MISSING', message: '擦除请求不存在' };
      const journal = rt ? ErasureJournal.readErasureJournal(rt.dataDir) : null;
      const view = ErasureRuntime.requestToView(req, journal, rt ? liveBootstrapDecision() : null);
      // hardening-3：后台推进失败时，向 UI 暴露 recovery_required（可轮询进入可恢复视图）
      const bg = rt ? erasureRunner.get(requestId) : null;
      if (bg && bg.errorCode) {
        view.recovery_required = true;
        view.background_error_code = bg.errorCode;
      }
      // hardening-3 P0-3：completed 请求的回执分流——缺失/损坏是稳定错误（receipt_error），
      // 合法回执四态照常返回；绝不把账实损坏吞成 null 让 UI 无限"生成中"。
      let receipt = null;
      let receipt_error = null;
      if (req.request_status === 'completed') {
        const cls = rt
          ? ErasureRuntime.classifyCompletedReceipt(req, (id) => rt.readReceiptView(id))
          : { receipt_error: { code: 'ERR_NOT_MIGRATED', message: '擦除执行仅在迁移与激活完成后可用' } };
        receipt = cls.receipt || null;
        receipt_error = cls.receipt_error || null;
      } else if (rt && req.receipt_ref) {
        try { receipt = rt.readReceiptView(req.receipt_ref); } catch { /* 非 completed 读取失败保持 null */ }
      }
      // 维护门现场（只读快照）：`bootstrap_decision` 是启动分类，维护门才是「此刻
      // 能否写业务」的真身；收敛瞬间两者可能短暂不同步（分类已 idle、门仍持锁），
      // 验收与 UI 都必须看门本身，否则会把「刚收敛」当成「已可写」而抢跑。
      // 只下发状态与在途计数，不携带任何密钥/计划原语。
      const gateNow = getErasureGate();
      const maintenance = gateNow && typeof gateNow.snapshot === 'function'
        ? gateNow.snapshot()
        : null;
      return { ok: true, request: view, receipt, receipt_error, maintenance };
    });
  });

  ipcMain.handle('gp:data:erasure-preview', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(() => {
      const rt = getErasureRuntime();
      if (!rt) return { ok: false, code: 'ERR_NOT_MIGRATED', message: '擦除执行仅在迁移与激活完成后可用' };
      // D3b-6-3：第二参可选为策略（旧签名 erasurePreview(requestId) 兼容直传字符串）
      const requestId = typeof arg === 'string' ? arg : (arg && arg.requestId);
      const policyOpt = arg && typeof arg === 'object' && arg.unmappedKeysPolicy === 'tombstone_all_confirmed'
        ? 'tombstone_all_confirmed' : 'blocking';
      if (typeof requestId !== 'string' || !requestId) {
        return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 requestId' };
      }
      const req = rt.storage.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
      if (!req) return { ok: false, code: 'ERR_ERASURE_REQUEST_MISSING', message: '擦除请求不存在' };
      try {
        const preview = ErasureRuntime.buildErasurePreview({
          storage: rt.storage,
          req,
          listActiveBackups: () => rt.backupService.listBackups(),
          listQuarantineLocators: () => rt.listQuarantineLocators(),
        });
        // D3b-6-3：hard 请求附加只读执行预览——预览引用（确认绑定）+ 13 组真实能力报告。
        // 复用协调器同一冻结计划（identity.plan_commitment 覆盖成员集与存储版本），
        // previewRef 随预览下发、execute 重算核对；软请求不附加（无短语/无能力门）。
        // 非致命附加：矩阵漂移/计划非法等现场由 buildErasurePreview 的
        // matrix_requires_reconfirm 呈现 blocked 卡（无确认按钮），此处失败不得
        // 让整个预览失败——previewRef 缺席时 execute 的绑定重算必然拒绝（fail-closed）。
        let previewRef = null;
        let capability = null;
        if (req.hard_delete) {
          try {
            const pv = rt.coordinator.previewExecution(requestId, { unmappedKeysPolicy: policyOpt });
            previewRef = ErasureConfirmation.buildPreviewRef(pv.identity);
            capability = pv.capability;
          } catch (pvErr) {
            console.error('[erasure] 执行预览附加失败（预览仍下发 blocked 卡；原文不下发）:', pvErr && pvErr.code);
          }
        }
        return { ok: true, preview, preview_ref: previewRef, capability };
      } catch (err) {
        // P0-4：preview 同样只下发稳定码 + 安全文案；原文仅进本地日志
        console.error('[erasure] 预览失败（原文不下发）:', err && err.code, err && err.message);
        return { ok: false, ...sanitizeErasureError(err) };
      }
    });
  });

  /**
   * D3b-5 P0-4：稳定错误码 → 安全文案（不含内部路径/quarantine_id/event_id/
   * 文件名/现场信息）。原始错误只进本地日志，绝不下发 renderer。
   */
  const ERASURE_SAFE_MESSAGES = {
    ERR_ERASURE_REQUEST_MISSING: '擦除请求不存在（可能已清理）',
    ERR_ERASURE_SCOPE_DRIFT: '请求范围自登记后已变化；请重新登记新请求（撤回能力尚未开放）',
    ERR_ERASURE_SCOPE_INVALID: '擦除范围不合法，请重新登记新请求',
    ERR_ERASURE_BLOCKING: '存在无法安全解除的引用或缺失证据；请重新登记新请求（撤回能力尚未开放）',
    ERR_ERASURE_UNMAPPABLE_KEYS: '存在无法归属到所选对象的命令台账键：默认阻断执行；可选择"一并墓碑化"或重新登记新请求',
    ERR_ERASURE_UNMAPPABLE_DRAFTS: '存在无法归属的草稿；请重新登记新请求（撤回能力尚未开放）',
    ERR_ERASURE_GROUP_UNAVAILABLE: '某个可控副本组当前不可用，执行被阻断',
    ERR_ERASURE_CONFIRM_MISMATCH: '确认短语或票据不匹配，未执行任何擦除',
    ERR_ERASURE_PREVIEW_STALE: '预览已过期（请求或数据已变化），请刷新预览后重新确认',
    ERR_ERASURE_PREVIEW_INVALID: '确认缺少有效预览引用，请重新预览',
    ERR_ERASURE_CONFIRM_REQUIRED: '确认授权已消费，请重新预览并确认',
    ERR_ERASURE_PHASE: '当前状态不允许该操作',
    ERR_ERASURE_JOURNAL_MISSING: '没有可续跑的执行现场',
    ERR_ERASURE_JOURNAL_RESIDUE: '存在未收敛的现场，请先完成恢复',
    ERR_ERASURE_HARD_DELETE_BLOCKED: '彻底删除能力尚未开放（hardDelete BLOCKED）',
    ERR_NOT_MIGRATED: '擦除执行仅在迁移与激活完成后可用',
  };
  function sanitizeErasureError(err) {
    const code = err && typeof err.code === 'string' ? err.code : 'ERR_ERASURE';
    if (err && err.message && !ERASURE_SAFE_MESSAGES[code]) {
      // 未知稳定码：原始消息只留本地日志，不下发
      console.error('[erasure] 内部错误原文（不下发）:', code, err.message);
    }
    return { code, message: ERASURE_SAFE_MESSAGES[code] || ('擦除执行未完成（稳定错误码：' + code + '）') };
  }

  /** D3b-5 hardening-3/5：后台分步执行器（epoch 状态机，可注入测试）。
   *  - 每次 start 分配不可复用 epoch；stop() 原子失效——未入队或已在队列中的回调
   *    都不会再调用 runNextStage；
   *  - start 对失败条目清除错误并以新 epoch 重启——resume 后 runner 真正重新推进；
   *  - 阶段推进经 enqueue 与 abort/状态查询严格串行；失败记录稳定码暴露 recovery；
   *  - hardening-5：execute 的"分流 + runner 启动"决策在 driveExecutionAction
   *    （erasure-background）——abort_cleanup 不启动 runner、started=false。 */
  // D3b-6-3：hard 一次性授权台账（主进程内存；签发与消费同处 execute 的串行队列任务内）
  const hardDeleteAuthLedger = ErasureConfirmation.createHardDeleteAuthorizationLedger();
  const erasureRunner = ErasureBackground.createErasureBackgroundRunner({
    enqueue,
    schedule: (fn) => setTimeout(fn, 25),
    // hardening-13：后台推进到达终态（正常收敛/阶段失败）后，在同一串行队列内
    // 重跑只读 bootstrap——门已释放且现场收敛时缓存 decision 原子更新为 idle，
    // 使同进程 resume 完成后业务写与 UI 投影立即恢复，无需重启；门仍锁定则刷新为空操作。
    onSettled: () => {
      enqueue(() => {
        try { refreshErasureBootstrapIfIdle(); } catch (e) {
          console.error('[erasure] 终态后刷新启动分类失败（原文不下发）:', e && e.code);
        }
      });
    },
  });

  /* ── M4 步 2：持久化来源证据的撤销清理对账器 ────────────────────────────
     撤销在同一事务落「已撤销 + cleanup.pending」；本对账器把仍处 pending 的清理
     真正走完：登记 single_object 擦除 → 执行 → **回执核验通过后**才把 cleanup 置
     completed。任何一步失败都保持 pending（可重试），绝不把「没做」说成「做完了」。
     启动时与每次擦除收敛后都会重入，覆盖「撤销已提交、擦除尚未登记就退出」的窗口。 */
  /** 回执核验（M4 最终收口 §1）：cleanup.completed 不能只看请求对象上的
   *  request_status='completed'，必须经现有 readReceiptView / classifyCompletedReceipt
   *  读取并验签**永久 Receipt**，且 Receipt 绑定同一请求。返回
   *  { verified, code }：verified=true 表示 Receipt 恰好一份、验签通过且绑定本请求。 */
  function verifySourceCleanupReceipt(requestId) {
    if (!requestId) return { verified: false, code: 'ERR_ERASURE_NOT_COMPLETED' };
    const store = getDataStorage();
    const rt = getErasureRuntime();
    if (!store || !rt) return { verified: false, code: 'ERR_ERASURE_NOT_COMPLETED' };
    const req = store.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
    if (!req) return { verified: false, code: 'ERR_ERASURE_REQUEST_MISSING' };
    if (req.request_status !== 'completed') return { verified: false, code: 'ERR_ERASURE_NOT_COMPLETED' };
    // 请求 completed 只是必要条件；再经 classifyCompletedReceipt 验签永久 Receipt。
    const cls = ErasureRuntime.classifyCompletedReceipt(req, (id) => rt.readReceiptView(id));
    if (cls.receipt_error) return { verified: false, code: cls.receipt_error.code };
    const view = cls.receipt;
    // M4 最终复验 §1：classifyCompletedReceipt 返回合法视图只代表「Receipt 可读取」；
    // readReceiptView 的 verification.state='key_unavailable' 表示**尚未完成 HMAC 验签**。
    // 来源清理是 soft erase，必须要求 verification.state==='verified' 才能记 completed。
    const vState = view && view.verification && view.verification.state;
    if (vState !== 'verified') {
      return { verified: false, code: 'ERR_ERASURE_RECEIPT_CORRUPT' };
    }
    const boundReq = view && view.receipt && view.receipt.erasure_request_id;
    if (boundReq !== requestId) {
      // 回执存在且验签通过，但绑定的是别的请求 → 账实不一致，不能替本请求记完成。
      return { verified: false, code: 'ERR_ERASURE_RECEIPT_CORRUPT' };
    }
    return { verified: true, code: null };
  }

  function markSourceCleanup(authId, state, errorCode, erasureRequestId) {
    const bundle = require('./vendor/kernel-main.cjs');
    const store = getDataStorage();
    const auth = store.getAllObjects().find((o) => o.type === 'source_authorization' && o.id === authId);
    if (!auth) return;
    const built = bundle.buildSourceCleanupStateChange(auth, {
      source_id: auth.source_id,
      state,
      error_code: errorCode ?? null,
      // 绑定/更新本次清理对应的实际擦除请求 id（重启后按同一请求续跑的确定性找回键）。
      ...(erasureRequestId === undefined ? {} : { erasure_request_id: erasureRequestId }),
    }, new Date());
    if (built.unchanged) return;
    store.commitDomain({
      command: 'SourceCleanupStateChange',
      idempotencyKey: 'source-cleanup-state-' + authId + '-' + state + '-' + (auth.cleanup ? auth.cleanup.attempts : 0),
      fingerprint: bundle.checksumOf({ authId, state, req: erasureRequestId ?? null }),
      updateObjects: built.objects,
      appendEvents: built.events,
    });
  }

  async function cleanupRevokedSource(sourceId) {
    const rt = getErasureRuntime();
    if (!rt) return { ok: false, code: 'ERR_NOT_MIGRATED' };
    const bundle = require('./vendor/kernel-main.cjs');
    const store = rt.storage;
    const auth = store.getAllObjects().find((o) => o.type === 'source_authorization' && o.source_id === sourceId);
    if (!auth) return { ok: false, code: 'ERR_SOURCE_REVOKE_INVALID' };
    const evidence = store.getAllObjects().find((o) => o.type === 'source_evidence' && o.source_id === sourceId);
    if (!evidence) {
      // M4 最终收口 §1 反例（对象已消失但 Receipt 缺失/损坏）：**对象已无 ≠ 清理完成**。
      // 只有存在可验签的永久 Receipt（绑定到本授权的擦除请求已 completed、门 idle、
      // Receipt 恰一份且绑定同一请求）才允许记 completed；否则保持 pending/failed
      // （可复核、可重试），绝不把「没法证明」说成「做完了」。
      const boundReqId = auth.cleanup && auth.cleanup.erasure_request_id ? auth.cleanup.erasure_request_id : null;
      const vr = verifySourceCleanupReceipt(boundReqId);
      markSourceCleanup(auth.id, vr.verified ? 'completed' : 'failed', vr.verified ? null : vr.code, boundReqId ?? undefined);
      return {
        ok: true,
        cleaned: vr.verified,
        alreadyGone: true,
        cleanup: vr.verified ? 'completed' : 'pending',
        cleanupError: vr.verified ? null : vr.code,
      };
    }
    // 擦除管线可用性门控（与 UI 登记路径同一把尺子）：只有 triple_authoritative
    // 且引导空闲时才走生产擦除管线。未激活库（inline_only，含隔离/E2E 库）没有
    // 三层原生写入端口，coordinator.prepare → updateErasureRequestStatus 会抛
    // ERR_LEDGER_STATE（且 prepare 落 journal 后不回滚，维护门会锁死）。这里直接
    // 走主进程物理清除：deleteObjectPermanent 是存储适配器既有契约端口
    // （kernel.hardDelete 同款），删除后权威存储不再有该 source_evidence 对象；
    // 事件账本按 D1 契约不做物理改写，故证据登记事件自始不落账
    //（见 domain-source.buildSourceEvidenceRegistration：登记不产生事件）。
    const ledgerMode = (() => {
      try { return store.recognizeLedgerMode().mode; } catch (e) { return null; }
    })();
    const pipelineReady = ErasureRuntime.availabilityAtRegistration({
      ledgerMode,
      bootstrapDecision: liveBootstrapDecision(),
      scopeKind: 'single_object',
    }) === 'ready';
    if (!pipelineReady) {
      // M4 收口 §2：持久化只发生在已激活（triple）库；inline_only 库本就不落盘来源。
      // 这里**不再**走「直接删对象」的旁路（那是被复核指出的缺陷：绕过擦除管线、
      // 且无回执可验）。若异常态下在未激活库发现持久化来源，保持 pending 交由
      // 对账器重试/人工复核，绝不绕过擦除管线伪造完成。
      return { ok: false, code: 'ERR_ERASURE_PIPELINE_UNAVAILABLE', cleanup: 'pending' };
    }
    // 登记 single_object 擦除（复用生产 builder；切点由主进程冻结，renderer 不可自带）
    const ledgerHead = store.getLedgerHead();
    const cutoffs = bundle.buildErasureCutoffs(ledgerHead);
    const subjectRef = 'source_evidence:' + evidence.id;
    // M4 收口 §2：确定性找回——撤销时已绑定的擦除请求，重启后续跑**同一请求**，
    // 不新开请求（覆盖「擦除已登记、阶段尚未收敛就退出」的窗口）。
    const boundReqId = auth.cleanup && auth.cleanup.erasure_request_id ? auth.cleanup.erasure_request_id : null;
    const existingReq = boundReqId
      ? store.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === boundReqId)
      : null;
    let requestId;
    let req;
    if (existingReq) {
      requestId = existingReq.id;
      req = existingReq;
    } else {
      const built = bundle.buildRequestErasure({
        subject_ref: subjectRef,
        scope_kind: 'single_object',
        // source_evidence 属工作空间内容组：擦它就是擦这份证据正文本身，
        // 不牵连 growth_object / content_body（那是业务行动的擦除目标）。
        target_kinds: ['source_evidence'],
        hard_delete: false,
        cutoff_generation: cutoffs.cutoff_generation,
        cutoff_event_seq: cutoffs.cutoff_event_seq,
        scope_snapshot: bundle.buildErasureScopeSnapshot({
          scopeKind: 'single_object',
          subjectRef,
          objects: store.getAllObjects(),
          head: ledgerHead,
          cutoffs,
        }),
      });
      for (const obj of built.objects) {
        if (obj.type === 'erasure_request') {
          obj.execution_availability = 'ready';
          obj.execution_note = ErasureRuntime.ERASURE_READY_NOTE;
        }
      }
      for (const ev of built.events) {
        if (ev.payload && ev.payload.execution_availability === 'requires_migration_and_activation') {
          ev.payload.execution_availability = 'ready';
        }
      }
      built.events.forEach((ev, i) => { ev.idempotency_key = 'source-cleanup-' + sourceId + ':' + i; });
      store.commitDomain({
        command: 'RequestErasure',
        idempotencyKey: 'source-cleanup-' + sourceId,
        fingerprint: bundle.checksumOf({ sourceId }),
        upsertObjects: built.objects,
        appendEvents: built.events,
      });
      requestId = built.objects.find((o) => o.type === 'erasure_request').id;
      // 立即把请求 id 绑定到授权（此刻维护门尚未被 runner 占用，可安全 commitDomain），
      // 覆盖「擦除已登记、阶段尚未收敛就退出」的窗口：重启后按同一请求续跑。
      markSourceCleanup(auth.id, 'pending', null, requestId);
      req = store.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
    }
    try {
      await erasureRunner.driveExecutionAction({
        coordinator: rt.coordinator,
        runner: erasureRunner,
        requestId,
        req,
        journal: ErasureJournal.readErasureJournal(rt.dataDir),
        options: { unmappedKeysPolicy: 'tombstone_all_confirmed' },
        authorizePrepare: null,
      });
    } catch (err) {
      // 登记或驱动失败：保持 cleanup.pending，交由对账器重试。此时维护门可能仍被
      // 占用，绝不能在这里走 commitDomain（markSourceCleanup），否则自锁。
      // M4 最终收口 §1：只回稳定码与固定脱敏文案，不把原始异常（debugMessage）给 renderer。
      return {
        ok: false,
        code: (err && err.code) || 'ERR_ERASURE_FAILED',
        cleanup: 'pending',
        cleanupError: (err && err.code) || 'ERR_ERASURE_FAILED',
      };
    }
    // 不在 enqueue 任务内等待擦除收敛：后台 runner 的阶段推进也走同一个 enqueue，
    // 在这里 await 门回 idle 会把自己排在 runner 前面造成自锁（实测 phase 永远停在
    // prepared）。改为脱离队列单独等门回 idle，再核验回执并落 cleanup 终态。
    void settleSourceCleanup(auth.id, sourceId, requestId);
    return { ok: true, revoked: true, cleanup: 'pending' };
  }

  /** 脱离单写队列的清理收敛器。M4 最终收口 §1：completed 需**四条件齐备**——
   *  ①绑定的擦除请求已完成 ②维护门回 idle ③永久 Receipt 验签通过且绑定同一请求
   *  ④现场核验证据确实从权威存储消失。缺一不可，否则保持 pending/failed 可续办。
   *  等门可在队列外进行；**终态 SourceCleanupStateChange 必须重新进入单写队列**，
   *  不得绕过串行写纪律直接 commitDomain。 */
  async function settleSourceCleanup(authId, sourceId, requestId) {
    try {
      const gate = getErasureGate();
      const deadline = Date.now() + 60000;
      let gateIdle = false;
      while (Date.now() < deadline) {
        const snap = gate && typeof gate.snapshot === 'function' ? gate.snapshot() : null;
        if (!snap || snap.state === 'idle') { gateIdle = true; break; }
        await new Promise((r) => setTimeout(r, 100));
      }
      // M4 最终复验 §1：维护门真实回到 idle 是 completed 的**必要条件**。
      // 超时仍非 idle ⇒ 写可续办失败，不得继续用「Receipt + 对象消失」判 completed
      //（否则收敛门仍占用时可能提前标记完成）。
      if (!gateIdle) {
        await enqueue(async () => {
          markSourceCleanup(authId, 'failed', 'ERR_ERASURE_IN_PROGRESS', requestId);
        });
        return;
      }
      try { refreshErasureBootstrapIfIdle(); } catch (e) { /* 刷不回就保持现场，交由恢复流程 */ }
      const store = getDataStorage();
      const vr = verifySourceCleanupReceipt(requestId);
      const gone = !!store && !store.getAllObjects().some((o) => o.type === 'source_evidence' && o.source_id === sourceId);
      const verified = vr.verified && gone;
      const state = verified ? 'completed' : 'failed';
      const code = verified ? null : (vr.code || (gone ? 'ERR_ERASURE_FAILED' : 'ERR_ERASURE_NOT_COMPLETED'));
      // 终态写回**重新进入单写队列**（此处已在队列外，enqueue 不会自锁）。
      await enqueue(async () => {
        markSourceCleanup(authId, state, code, requestId);
      });
    } catch (e) {
      // 收敛器自身异常不外抛：保持 pending，由下一次对账重试
    }
  }

  /** 启动/收敛后对账：扫描所有需要续办的来源清理意图。
   *  M4 最终收口 §1：**pending 与 failed 都要续办**（failed 是上次收敛失败的可恢复
   *  现场，不是终态），按 attempts 上限防无限重试；重复撤销也会走到这里对账，
   *  不能只返回 already-revoked 就跳过。 */
  async function reconcileSourceCleanups() {
    const rt = getErasureRuntime();
    if (!rt) return { checked: 0, cleaned: 0, failed: 0 };
    const CLEANUP_MAX_ATTEMPTS = 5;
    const resumable = rt.storage.getAllObjects()
      .filter((o) => o.type === 'source_authorization'
        && o.consent_state === 'revoked'
        && o.cleanup
        && (o.cleanup.state === 'pending' || o.cleanup.state === 'failed')
        && (o.cleanup.attempts || 0) < CLEANUP_MAX_ATTEMPTS);
    let cleaned = 0;
    let failed = 0;
    for (const auth of resumable) {
      const r = await cleanupRevokedSource(auth.source_id);
      if (r && r.ok) cleaned += 1; else failed += 1;
    }
    return { checked: resumable.length, cleaned, failed };
  }
  sourceCleanupReconciler = reconcileSourceCleanups;

  ipcMain.handle('gp:data:execute-erasure', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(async () => {
      const rt = getErasureRuntime();
      if (!rt) return { ok: false, code: 'ERR_NOT_MIGRATED', message: '擦除执行仅在迁移与激活完成后可用' };
      const payload = arg && typeof arg === 'object' ? arg : {};
      const { requestId, confirmation, unmappedKeysPolicy } = payload;
      if (typeof requestId !== 'string' || !requestId) {
        return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 requestId' };
      }
      const req = rt.storage.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
      if (!req) return { ok: false, code: 'ERR_ERASURE_REQUEST_MISSING', message: '擦除请求不存在' };
      const options = {
        unmappedKeysPolicy: unmappedKeysPolicy === 'tombstone_all_confirmed'
          ? 'tombstone_all_confirmed'
          : 'blocking',
      };
      // D3b-6-3：hard 的预览承诺随 options 下传到 coordinator.prepare，
      // 由它在构造出**本次实际候选计划**后从该计划的源事实重算并核对。
      // 非 hard 请求不需要预览绑定（软擦除为单次确认语义）。
      if (req.hard_delete) {
        options.requirePreviewCommitment = true;
        const refC = payload.previewRef;
        if (refC && typeof refC === 'object'
          && typeof refC.preview_commitment === 'string') {
          options.expectedPreviewCommitment = refC.preview_commitment;
        }
      }
      // D3b-6-3 生产判定链（替换原恒拒）：hard 新开 prepare 必须经
      // ①短语逐字校验（恒时比较，原文不进日志）→②预览引用存在性/形状预检
      // →③一次性授权（同一串行队列内签发并消费）。
      // **预览承诺的实质核对在 coordinator.prepare 内部完成**（裁决第 3 点）：
      // prepare 门内排空在途后重新读取权威请求、构造本次实际候选计划，再从**该计划
      // 的源事实**重算 preview 承诺并比较——避免"这里重算一次验证、那里另构造一份
      // 计划去执行"的检查/执行脱节。此处只阻挡明显非法引用，尽早给用户明确反馈。
      // resume/reconfirm/abort_cleanup 是已授权计划的续行/收敛，不经此链（不创建新擦除任务）。
      // 其余真实门全部保留：维护门与排空、13 组能力门、prepare 冻结/CAS、runner 串行推进。
      let authorizePrepare = null;
      if (req.hard_delete) {
        authorizePrepare = () => {
          if (!ErasureConfirmation.verifyHardDeletePhrase(confirmation)) {
            return { ok: false, code: 'ERR_ERASURE_CONFIRM_MISMATCH', message: '确认短语不匹配，未执行任何擦除' };
          }
          // 形状预检：schema/字段齐全且无未知字段；值本身由 prepare 内重算核对。
          const shape = ErasureConfirmation.assertPreviewRefShape(payload.previewRef);
          if (!shape.ok) return shape;
          hardDeleteAuthLedger.issue(requestId);
          if (!hardDeleteAuthLedger.consume(requestId)) {
            return { ok: false, code: 'ERR_ERASURE_CONFIRM_REQUIRED', message: '确认授权已消费，请重新预览并确认' };
          }
          return { ok: true };
        };
      } else {
        // 子集/非 hard_delete：单次明确确认（设计稿 S3-b 子集语义；无短语步骤）
        if (confirmation !== 'gp-erasure-confirm-v1') {
          return { ok: false, code: 'ERR_ERASURE_CONFIRM_MISMATCH', message: '确认票据不匹配，未执行任何擦除' };
        }
      }
      // P0-2（hardening-3/4/5）：分流 + runner 启动决策提取到 erasure-background的
      // driveExecutionAction（可测单元）——processing→resume、prepared+commitment=null
      // 按 baseline/version 分流（abort_tuple→幂等 abort cleanup / awaiting_begin→
      // reconfirm）、其余→prepare；**仅 prepare/reconfirm/resume 启动后台 runner，
      // abort_cleanup 直接返回终态 started=false**（journal/槽已删、维护锁已释放，
      // 不存在后续执行阶段）。D3b-6-3：authorizePrepare 仅在新开 prepare 分支触发。
      const journal = ErasureJournal.readErasureJournal(rt.dataDir);
      let action;
      let started;
      try {
        const drive = await erasureRunner.driveExecutionAction({
          coordinator: rt.coordinator,
          runner: erasureRunner,
          requestId,
          req,
          journal,
          options,
          authorizePrepare,
        });
        action = drive.action;
        started = drive.started;
      } catch (err) {
        // P0-4：原始错误只进日志，renderer 只收稳定码 + 安全文案
        console.error('[erasure] 准备/续跑失败（原文不下发）:', err && err.code, err && err.message);
        return { ok: false, ...sanitizeErasureError(err) };
      }
      // hardening-13：abort_cleanup 不启动 runner（无终态钩子），journal/槽已幂等删尽、
      // 维护门已释放，立即重跑只读 bootstrap 刷新缓存 decision。
      if (action === 'abort_cleanup') {
        try { refreshErasureBootstrapIfIdle(); } catch (e) {
          console.error('[erasure] abort cleanup 后刷新启动分类失败（原文不下发）:', e && e.code);
        }
      }
      // P1-3：runner 启动后不阻塞 IPC；UI 轮询 status 呈现真实阶段
      const journalNow = ErasureJournal.readErasureJournal(rt.dataDir);
      const reqNow = rt.storage.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
      return {
        ok: true,
        action,
        started,
        request: ErasureRuntime.requestToView(reqNow, journalNow, liveBootstrapDecision()),
      };
    });
  });

  ipcMain.handle('gp:data:erasure-abort', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(async () => {
      const rt = getErasureRuntime();
      if (!rt) return { ok: false, code: 'ERR_NOT_MIGRATED', message: '擦除执行仅在迁移与激活完成后可用' };
      const payload = arg && typeof arg === 'object' ? arg : {};
      const requestId = payload.requestId;
      const to = payload.to === 'withdrawn' ? 'withdrawn' : 'recorded';
      if (typeof requestId !== 'string' || !requestId) {
        return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 requestId' };
      }
      try {
        // hardening-4 P0-1b：进入 abort 前先原子失效后台 runner（同一串行队列内冻结
        // epoch）——状态 CAS 提交后 DEK/槽/journal 清理失败时，执行 runner 与 abort
        // recovery 绝不共存：runner 保持停止，现场由"继续修复"按 abort_tuple → 幂等
        // abort cleanup 收敛。
        erasureRunner.stop(requestId);
        await rt.coordinator.abort(requestId, to);
        // hardening-13：abort 成功意味着 journal/槽/DEK 已幂等清尽、维护门释放，
        // 立即重跑只读 bootstrap，使同进程后续业务写与 UI 投影读到 idle（无需重启）。
        try { refreshErasureBootstrapIfIdle(); } catch (e) {
          console.error('[erasure] abort 后刷新启动分类失败（原文不下发）:', e && e.code);
        }
        const store = getDataStorage();
        const req = store.getAllObjects().find((o) => o.type === 'erasure_request' && o.id === requestId);
        const journal = ErasureJournal.readErasureJournal(rt.dataDir);
        return {
          ok: true,
          request: ErasureRuntime.requestToView(req, journal, liveBootstrapDecision()),
        };
      } catch (err) {
        // P0-4：原始错误只进日志，renderer 只收稳定码 + 安全文案
        // runner 已在 abort 前失效：部分失败现场保持停止，由恢复路由收敛（不续跑阶段）。
        console.error('[erasure] 中止失败（原文不下发）:', err && err.code, err && err.message);
        return { ok: false, ...sanitizeErasureError(err) };
      }
    });
  });

  // 只读：实验文件空间的启动会话（mode/schema_version/generation/snapshot/migration_state）
  // 渲染端据此水合只读视图；业务读写此后只走 gp:data:command，不碰 localStorage 业务键。
  // 只读启动会话 = **应用投影**（不是原始存储 dump）：不含幂等台账/事务 journal/
  // 文件路径/内部校验材料。legacy 模式不带投影（业务数据权威在 renderer localStorage，
  // D2 迁移后切换）；file 模式带当前用户空间的必要对象与事件投影 + 主进程草稿。
  ipcMain.handle('gp:data:session', (e, legacyKeys) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try {
      // D2 M0：同一次调用内读出档案迁移状态，避免 UI 为徽标再往返一次
      const legacyArg = Array.isArray(legacyKeys) ? legacyKeys.slice(0, 400) : null;
      const migration = computeMigrationState(legacyArg);
      if (STORAGE_MODE === 'legacy') {
        return { ok: true, mode: 'legacy', schema_version: 2, migration_state: migration.stage, migration };
      }
      const store = getDataStorage();
      // D3a-3-2：会话投影不再下发完整内联 LedgerEvent（那会把可擦正文/关系长期下发给
      // renderer 当事实源）。改下发三层事件（信封+关联+内容体，读模型直接水合）与候选
      // 权威桶；renderer 不再以 getAllEvents 为长期事实源。
      const bundle = require('./vendor/kernel-main.cjs');
      // D3a-3-2 hardening-2 P0-1：会话只下发**状态 DTO**（envelope + 必要 link + body 状态），
      // 不含 payload（reason/快照/object）、content_sha256、body_id；自由文本历史走下方
      // gp:data:object-history 按对象限域只读通道，renderer 无按 body_id 取正文的通用通道。
      const rawTriples = typeof store.getEventTriples === 'function' ? store.getEventTriples() : [];
      const eventTriples = bundle.projectTriplesForSession(rawTriples);
      const proposalRecords = typeof store.getProposalRecords === 'function' ? store.getProposalRecords() : [];
      return {
        ok: true,
        mode: 'file',
        schema_version: 2,
        generation: store.getGeneration(),
        projection: {
          // M4 收口 §1：会话投影**排除来源证据与来源授权**——证据正文（规范化条目）
          // 与私有登记数据（文件名/授权状态机）不进通用读模型；撤销后即使清理未完成，
          // 普通会话也读不到来源内容。日程视图由专用授权通道 gp:data:source-schedule
          // 在核对有效授权后返回最少字段。
          objects: store.getAllObjects().filter((o) => o.type !== 'source_evidence' && o.type !== 'source_authorization'),
          event_triples: eventTriples,
          proposal_records: proposalRecords,
        },
        // 幂等键对账端口（只含键、无内容；D3a-3-2 注明草稿/回执对账用）：
        // 草稿 submission key 与事件 link 键（带 :i 后缀）不同源，权威对账以台账键为准
        idempotency_keys: typeof store.getIdempotencyKeys === 'function' ? store.getIdempotencyKeys() : [],
        drafts: loadDrafts(),
        migration_state: migration.stage, // D2：真实阶段（脱敏），migration 见下方完整投影
        migration,
        // W3 档案徽标（只读展示）：当前档案身份 = userData 目录 + growth-data 位置 +
        // 存储模式。不含任何业务内容，供界面显示「正在使用哪个档案」。
        user_data: currentTargetIdentity().userData,
        data_dir: currentTargetIdentity().dataDir,
      };
    } catch (err) {
      return errorEnvelope(err);
    }
  });

  // ── D2·M0 档案迁移只读投影（独立通道：界面刷新状态不必拉整份会话投影）──
  // 只读：不 require 文件可写门、不进 enqueue 业务队列、不构造业务存储、零写入。
  // 入参只有 renderer 侧 localStorage 的键与字节（无值），主进程据此判注册状态。
  ipcMain.handle('gp:migration:state', (e, legacyKeys) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const legacyArg = Array.isArray(legacyKeys) ? legacyKeys.slice(0, 400) : null;
    const state = computeMigrationState(legacyArg);
    return { ok: true, state };
  });

  // ── D2·M1 迁移执行八通道 ────────────────────────────────────────────────
  // 语义：preview 预估 → accept 逐条接受 → begin 进维护态并冻结来源（此后业务写全拒）
  // → stage 分块接收快照 → backup 加密备份+恢复演练 → verify 真实准入 → commit 原子提交
  // → 重启落位；abort 在 cutover 前放弃。
  //
  // 安全边界：全部 isTrustedSender 前置；全部经 enqueue 串行（与业务写同一单写者队列）；
  // 不接受任何路径/密钥参数，token 只在主进程内存里；错误只回稳定 code。
  const MIGRATION_STAGE_KEYS = new Set(['gp:raw-materials', 'gp:chat-threads', 'gp:context-snapshot', 'gp:event-ledger']);
  const MIGRATION_MAX_ITEMS = 5000;
  const MIGRATION_MAX_CHUNK_BYTES = 8 * 1024 * 1024;

  function normalizeMigrationChunk(raw) {
    if (!raw || typeof raw !== 'object') return { ok: false, code: 'ERR_PAYLOAD', message: '迁移分块格式不正确' };
    const token = typeof raw.token === 'string' ? raw.token : '';
    const key = typeof raw.key === 'string' ? raw.key : '';
    const chunkIndex = Number.isInteger(raw.chunk_index) ? raw.chunk_index : -1;
    const chunkTotal = Number.isInteger(raw.chunk_total) ? raw.chunk_total : -1;
    const items = Array.isArray(raw.items) ? raw.items : null;
    const checksum = typeof raw.checksum === 'string' ? raw.checksum : '';
    if (!token || token.length !== 64) return { ok: false, code: 'ERR_PAYLOAD', message: '迁移令牌不合法' };
    if (!MIGRATION_STAGE_KEYS.has(key)) return { ok: false, code: 'ERR_PAYLOAD', message: '该键不允许分块迁移' };
    if (chunkIndex < 0 || chunkTotal <= 0 || chunkIndex >= chunkTotal) {
      return { ok: false, code: 'ERR_PAYLOAD', message: '分块序号不合法' };
    }
    if (!items || items.length > MIGRATION_MAX_ITEMS) return { ok: false, code: 'ERR_PAYLOAD', message: '分块条目数不合法' };
    if (!/^[0-9a-f]{64}$/i.test(checksum)) return { ok: false, code: 'ERR_PAYLOAD', message: '分块校验和不合法' };
    let bytes = 0;
    try { bytes = Buffer.byteLength(JSON.stringify(items), 'utf8'); } catch { bytes = -1; }
    if (bytes < 0 || bytes > MIGRATION_MAX_CHUNK_BYTES) {
      return { ok: false, code: 'ERR_PAYLOAD', message: '分块体积超出上限' };
    }
    return {
      ok: true,
      chunk: { token, key, chunk_index: chunkIndex, chunk_total: chunkTotal, items, checksum },
    };
  }

  ipcMain.handle('gp:migration:status', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try { return { ok: true, status: getMigrationOrchestrator().status() }; } catch (err) { return migrationEnvelope(err); }
  });

  ipcMain.handle('gp:migration:preview', (e, payload) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const rawLegacy = Array.isArray(payload) ? payload : (payload && Array.isArray(payload.legacy) ? payload.legacy : []);
    const legacy = rawLegacy.slice(0, 400);
    return enqueue(() => {
      try { return getMigrationOrchestrator().preview({ legacy }); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:accept', (e, acceptedIds) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const ids = Array.isArray(acceptedIds) ? acceptedIds.filter((x) => typeof x === 'string').slice(0, 200) : [];
    return enqueue(() => {
      try { return getMigrationOrchestrator().accept({ acceptedIds: ids }); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:begin', (e, payload) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const windows = payload && Array.isArray(payload.windows)
      ? payload.windows.filter((x) => typeof x === 'string').slice(0, 8) : undefined;
    const plan = payload && Array.isArray(payload.plan)
      ? payload.plan
        .filter((p) => p && typeof p.key === 'string' && MIGRATION_STAGE_KEYS.has(p.key) && Number.isInteger(p.chunk_total) && p.chunk_total > 0 && p.chunk_total <= 500)
        .slice(0, 8)
        .map((p) => ({ key: p.key, chunk_total: p.chunk_total }))
      : undefined;
    return enqueue(() => {
      try { return getMigrationOrchestrator().begin({ windows, plan }); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:stage', (e, raw) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const norm = normalizeMigrationChunk(raw);
    if (!norm.ok) return norm;
    return enqueue(() => {
      try { return getMigrationOrchestrator().stageChunk(norm.chunk); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:backup', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(() => {
      try { return getMigrationOrchestrator().backup(); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:verify', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(() => {
      try { return getMigrationOrchestrator().verify(); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:commit', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(() => {
      try { return getMigrationOrchestrator().commit(); } catch (err) { return migrationEnvelope(err); }
    });
  });

  ipcMain.handle('gp:migration:abort', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(() => {
      try { return getMigrationOrchestrator().abort(); } catch (err) { return migrationEnvelope(err); }
    });
  });

  // 只读：按对象 ID 取历史**展示投影**（D3a-3-2 hardening-2 P0-1 ObjectHistoryService）。
  // 严格 object scope：只接受合法对象 UUID（拒绝 body_id/其他定位符），主进程从完整三层
  // 投影出 changed_fields + 限长 reason 等展示行，不返回 body_id/content_sha256/完整正文。
  ipcMain.handle('gp:data:object-history', (e, objectId) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try {
      if (STORAGE_MODE === 'legacy') return { ok: true, rows: [] };
      if (typeof objectId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(objectId)) {
        return { ok: false, code: 'ERR_PAYLOAD', message: 'object-history 只接受合法对象 UUID' };
      }
      const store = getDataStorage();
      const bundle = require('./vendor/kernel-main.cjs');
      if (typeof store.getEventTriplesByObject !== 'function') return { ok: true, rows: [] };
      const triples = store.getEventTriplesByObject(objectId);
      const rows = bundle.projectObjectHistoryRows(triples, objectId);
      return { ok: true, rows };
    } catch (err) {
      return errorEnvelope(err);
    }
  });

  // D3a-3-2 hardening-3 P0-1：便携导出改由**主进程权威三层**生成（renderer 只拿包落盘）。
  // 公共通道仅 portable（不含历史 EventBody 正文）；full_audit 未加密前不暴露任何入口。
  // exportAll 内部追加 exported 事件，经 enqueue 与其他权威写串行（单写者、不产生半提交）。
  ipcMain.handle('gp:data:export-portable', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    return enqueue(() => {
      try {
        if (STORAGE_MODE === 'legacy') {
          return { ok: false, code: 'ERR_NOT_MIGRATED', message: 'legacy 模式请在本地导出' };
        }
        requireFileWritable();
        // D3b-5 P0-1：擦除维护期间禁止导出（防止数据在擦除中被带出）
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const kernel = new bundle.Kernel({ storage: store });
        // 强制 portable：忽略 renderer 传入的任何模式，full_audit 不经过公共通道
        const data = kernel.exportAll({ mode: 'portable' });
        return { ok: true, data };
      } catch (err) {
        return errorEnvelope(err);
      }
    });
  });

  /**
   * D4-4：Markdown 导出（选择目标目录 → 序列化 → 临时目录 → 校验 → 原子发布）。
   *
   * 复用现有导出数据源（用户裁决）：
   *  - 包来自同一次 `kernel.exportAll({ mode: 'portable' })`，**不重扫存储**；
   *  - 该调用本身会追加恰好一条 `exported` 审计事件，因此这里**不再追加第二次**；
   *  - full_audit 不经过本通道（序列化器也会拒绝）。
   *
   * 生命周期：
   *  ① 目录对话框在 enqueue **之外**（等待用户选择期间不占住单写队列）；
   *  ② 取得路径后进队列：可写会话 + 擦除门 + 重新取包 + 序列化 + 写入 + 校验 + 发布；
   *  ③ 取消是正常结果。
   *
   * 安全边界：
   *  - renderer 不提交路径、不接触任何文件内容；
   *  - 目标已存在一律拒绝（不覆盖、不合并、不追加序号）；
   *  - 先写同级临时目录，校验通过才 rename；失败清理临时目录，不留半包；
   *  - 错误只回固定脱敏文案（走统一映射，绝不下发 err.message 或本地路径）。
   */
  ipcMain.handle('gp:data:export-markdown', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };

    // ① 目录对话框（队列外）
    let pickedDir;
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const res = await dialog.showOpenDialog(win || undefined, {
        title: '选择 Markdown 导出位置（将新建一个文件夹）',
        buttonLabel: '导出到此位置',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
        return { ok: true, canceled: true };
      }
      pickedDir = res.filePaths[0];
    } catch {
      return { ok: false, code: 'ERR_IMPORT_PICK_FAILED', message: '无法打开文件夹选择框' };
    }

    // ② 队列内：取包 → 序列化 → 写入 → 校验 → 发布
    return enqueue(() => {
      try {
        if (STORAGE_MODE === 'legacy') {
          return { ok: false, code: 'ERR_EXPORT_LEGACY_MODE', message: '当前模式不支持 Markdown 导出' };
        }
        requireFileWritable();
        // 擦除维护期间禁止导出（与便携导出同一门）
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();

        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const kernel = new bundle.Kernel({ storage: store });
        // 同一次导出调用：包与审计事件都只产生一次
        const pkg = kernel.exportAll({ mode: 'portable' });

        const writer = require('./lib/transfer/markdown-export-writer.cjs');
        const nowIso = new Date().toISOString();
        let built;
        try {
          built = bundle.buildMarkdownExport(pkg, { generatedAt: nowIso });
        } catch (err) {
          return toImportErrorEnvelope(err, 'ERR_EXPORT_WRITE_FAILED');
        }

        // 目标目录名带日期；重名一律拒绝（不覆盖、不合并、不追加序号）
        const dirName = writer.targetDirName(nowIso);
        const target = path.join(pickedDir, dirName);

        if (fs.existsSync(target)) {
          let st = null;
          try { st = fs.lstatSync(target); } catch { /* 竞态：按已存在处理 */ }
          return {
            ok: false,
            code: st && !st.isDirectory()
              ? 'ERR_EXPORT_TARGET_NOT_DIR' : 'ERR_EXPORT_TARGET_EXISTS',
            message: '目标文件夹已存在，请换一个位置（不会覆盖已有内容）',
          };
        }

        // 规划（纯函数）：路径安全 + 确定写入顺序
        const plan = writer.planWrite(built.files);
        if (!plan.ok) {
          return { ok: false, code: plan.code, message: plan.message };
        }

        // 写临时目录（不发布）→ 校验 → 才 rename。
        // 这个顺序保证"校验不通过时目标目录从未出现过"，也就不可能有半包。
        const tmpDir = path.join(pickedDir, writer.tempDirName());
        const view = (() => {
          try {
            mdExportFs('write', { tmpDir, dirs: plan.dirs, writes: plan.writes });
            return mdExportReadView(tmpDir);
          } catch (err) {
            mdExportFs('cleanup', { tmpDir });
            const code = err && (err.code === 'EEXIST' || err.code === 'ENOTEMPTY')
              ? 'ERR_EXPORT_TARGET_EXISTS' : 'ERR_EXPORT_WRITE_FAILED';
            return { error: { ok: false, code, message: '写入导出文件失败，未生成任何文件' } };
          }
        })();

        if (view && view.error) return view.error;

        const verified = writer.verifyAgainstDisk(built.files, built.counts.objects, view);
        if (!verified.ok) {
          mdExportFs('cleanup', { tmpDir });
          return { ok: false, code: verified.code, message: verified.message };
        }

        try {
          mdExportFs('publish', { tmpDir, targetDir: target });
        } catch {
          mdExportFs('cleanup', { tmpDir });
          return {
            ok: false,
            code: fs.existsSync(target)
              ? 'ERR_EXPORT_TARGET_EXISTS' : 'ERR_EXPORT_PUBLISH_FAILED',
            message: '发布导出目录失败，未生成任何文件',
          };
        }

        return {
          ok: true,
          canceled: false,
          dir_name: dirName,
          file_count: built.files.length,
          object_count: built.counts.objects,
          by_type: built.counts.by_type,
          skipped_count: built.skipped.length,
        };
      } catch (err) {
        return toImportErrorEnvelope(err, 'ERR_EXPORT_WRITE_FAILED');
      }
    });
  });

  /**
   * D4-1：导入预览（选择文件 + 只读校验 + 临时预览记录）。
   *
   * 生产生命周期（用户裁决要求）：
   *  ① **文件对话框在 enqueue 之外**——等待用户选择期间不占住单写队列；
   *  ② 取得文件后，在**串行队列内**重新检查当前 session、擦除门、目标库状态，
   *     再形成预览；
   *  ③ 擦除处理中不生成可继续使用的导入预览。
   *
   * 安全边界：
   *  - renderer **不提交路径**，也不接触文件原文（原生对话框由主进程弹出）；
   *  - 只读**普通 JSON 文件**，读取前检查大小上限；
   *  - 非法编码 / 读取失败 / 非普通文件 / 超限 一律返回**稳定脱敏**错误，
   *    绝不下发本地路径或原始异常文本；
   *  - 预览**零写入**：不追加审计、不推进 generation、不创建 staging/journal。
   */
  ipcMain.handle('gp:data:import-preview', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // ① 对话框在队列外（此处 await 不占用 dataChain）
    let picked;
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const res = await dialog.showOpenDialog(win || undefined, {
        title: '选择导入文件',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
        // 取消是正常结果，不是错误
        return { ok: true, canceled: true };
      }
      picked = res.filePaths[0];
    } catch {
      return { ok: false, code: 'ERR_IMPORT_PICK_FAILED', message: '无法打开文件选择框' };
    }

    // 读取并解码（仍在队列外；纯 IO，不碰权威存储）。
    // 与"确认导入"共用 readImportFile，保证两处校验口径完全一致。
    const loaded = readImportFile(picked);
    if (!loaded.ok) return toImportErrorEnvelope(loaded, 'ERR_IMPORT_READ_FAILED');
    const { rawBytes, fileName, parsed } = loaded;

    // ② 进串行队列：重新检查 session / 擦除门 / 目标库状态，再形成预览
    return enqueue(() => {
      try {
        requireFileWritable();
        // 擦除处理中不生成可继续使用的导入预览
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!store || typeof store.commitImportBatch !== 'function') {
          return {
            ok: false,
            code: 'ERR_IMPORT_UNSUPPORTED_BACKEND',
            message: '当前存储后端不支持原子导入（需先完成迁移与激活）',
          };
        }
        const kernel = new bundle.Kernel({ storage: store });
        let preview;
        try {
          preview = kernel.previewImportFromExport(parsed);
        } catch (err) {
          // D4-1h：**不得下发 err.message**——kernel 文案含未经校验的 candidate id、
          // 对象/事件 ID、Zod 路径与 issue message；恶意包可把路径或正文塞进 id 字段
          // 从而泄漏。统一走固定文案映射（未登记的码用兜底文案）。
          return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
        }

        // ③ 形成预览记录：绑定字节摘要、目标库身份、窗口身份、已校验内容、唯一策略
        const byteSha256 = importByteSha256(rawBytes);
        const targetIdentity = currentTargetIdentity();
        const previewId = importPreviewStore.put({
          byteSha256,
          byteLength: rawBytes.length,
          formatVersion: preview.export_format_version,
          schemaVersion: preview.schema_version,
          targetIdentity,
          webContentsId: e.sender && e.sender.id ? e.sender.id : null,
          fileName,
          // D4-2：主进程内部持有绝对路径，供"确认导入"时**重新读取同一份字节**。
          // 永不下发 renderer（返回值里只有 fileName）。
          filePath: picked,
          parsed,
          preview,
          conflictPolicy: 'abort',
        });

        // renderer 只拿摘要投影：无原文、无路径、无内部存储对象
        return {
          ok: true,
          canceled: false,
          preview_id: previewId,
          file: {
            name: fileName,
            size: rawBytes.length,
            byte_sha256: byteSha256,
          },
          preview,
        };
      } catch (err) {
        return errorEnvelope(err);
      }
    });
  });

  /**
   * D4-2：确认导入（消费预览记录 → 重新读取同一份字节 → 校验 → 原子提交）。
   *
   * 安全链（按用户裁决逐项落实）：
   *  ① 取出预览记录并**校验身份**：同一窗口、同一目标库身份（userData/storageMode/dataDir）；
   *     任一不符即拒绝（窗口换了、profile 切了、库迁移了，都必须重新预览）；
   *  ② **重新读取文件**并核对字节摘要（`byteSha256`）：文件被改过即拒绝，
   *     要求重新预览——"文件不变不代表导入仍安全"，反过来"文件变了绝对不能继续"；
   *  ③ 用**重新读取的同一份字节**重新解析、重新走 `preflightImport` 校验，
   *     并比对 `content_digest`：目标库在预览之后发生变化（新增/擦除/迁移）时，
   *     摘要会变 ⇒ 拒绝并要求重新预览；
   *  ④ 全部通过后才调 `importFromExport` 走既有原子事务；
   *  ⑤ 成功后**消费**预览记录（同一预览只能导入一次）。
   *
   * 冲突策略恒为 abort（D-2 裁决）：任何冲突都由 preflight 抛出，不会部分写入。
   */
  ipcMain.handle('gp:data:import-commit', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const previewId = arg && typeof arg === 'object' ? arg.previewId : null;
    if (typeof previewId !== 'string' || !previewId) {
      return { ok: false, code: 'ERR_IMPORT_PREVIEW_MISSING', message: '缺少有效的预览标识，请重新选择文件' };
    }
    // 读取与重新校验都在队列外先做一遍"存在性"判定，真正的写仍在 enqueue 内完成。
    return enqueue(() => {
      try {
        requireFileWritable();
        // 擦除处理中不允许提交导入（与预览同一门）
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();

        const rec = importPreviewStore.get(previewId);
        if (!rec) {
          return {
            ok: false,
            code: 'ERR_IMPORT_PREVIEW_EXPIRED',
            message: '预览已失效（过期或已被使用），请重新选择文件',
          };
        }

        // ① 身份校验：窗口 + 目标库
        const senderId = e.sender && e.sender.id ? e.sender.id : null;
        if (rec.webContentsId !== senderId) {
          return {
            ok: false,
            code: 'ERR_IMPORT_PREVIEW_WRONG_WINDOW',
            message: '预览不属于当前窗口，请重新选择文件',
          };
        }
        const targetNow = currentTargetIdentity();
        const targetBefore = rec.targetIdentity || {};
        if (targetNow.userData !== targetBefore.userData
          || targetNow.storageMode !== targetBefore.storageMode
          || targetNow.dataDir !== targetBefore.dataDir) {
          importPreviewStore.revoke(previewId);
          return {
            ok: false,
            code: 'ERR_IMPORT_TARGET_CHANGED',
            message: '目标库已变化（profile 或存储模式不同），请重新预览',
          };
        }

        // ② 重新读取文件并核对字节摘要
        const reloaded = readImportFile(rec.filePath);
        if (!reloaded.ok) {
          importPreviewStore.revoke(previewId);
          return toImportErrorEnvelope(reloaded, 'ERR_IMPORT_READ_FAILED');
        }
        const byteShaNow = importByteSha256(reloaded.rawBytes);
        if (byteShaNow !== rec.byteSha256) {
          importPreviewStore.revoke(previewId);
          return {
            ok: false,
            code: 'ERR_IMPORT_FILE_CHANGED',
            message: '所选文件已在预览后发生变化，请重新预览',
          };
        }

        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!store || typeof store.commitImportBatch !== 'function') {
          return {
            ok: false,
            code: 'ERR_IMPORT_UNSUPPORTED_BACKEND',
            message: '当前存储后端不支持原子导入（需先完成迁移与激活）',
          };
        }
        const kernel = new bundle.Kernel({ storage: store });

        // ③ 用重新读取的同一份字节重新校验，并比对内容摘要
        let previewNow;
        try {
          previewNow = kernel.previewImportFromExport(reloaded.parsed);
        } catch (err) {
          importPreviewStore.revoke(previewId);
          // D4-1h：同预览路径，绝不下发 kernel 原文（可能含 ID/路径）
          return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
        }
        if (previewNow.content_digest !== rec.preview.content_digest) {
          importPreviewStore.revoke(previewId);
          return {
            ok: false,
            code: 'ERR_IMPORT_STALE_PREVIEW',
            message: '目标库在预览后已变化，导入结果将不同，请重新预览',
          };
        }

        // ④ 原子提交（复用既有 importFromExport，不新写导入事务）
        let summary;
        try {
          summary = kernel.importFromExport(reloaded.parsed);
        } catch (err) {
          // D4-1h：正式 importer 的 catch 同样不得下发原文
          importPreviewStore.revoke(previewId);
          return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
        }

        // ⑤ 消费预览记录：同一预览只能导入一次
        importPreviewStore.consume(previewId);

        // 结果展示所需统计（不含任何正文/路径）
        return {
          ok: true,
          summary: {
            objects_inserted: summary.objects_inserted,
            objects_skipped_same: summary.objects_skipped_same,
            events_appended: summary.events_appended,
            events_skipped_same: summary.events_skipped_same,
            proposal_records_upserted: summary.proposal_records_upserted,
            content_bodies_restored: summary.content_bodies_restored,
            content_body_omitted: summary.content_body_omitted,
            source_schema_version: summary.source_schema_version,
            source_export_format_version: summary.source_export_format_version ?? null,
            import_id: summary.import_id ?? null,
          },
          file: { name: rec.fileName, size: rec.byteLength, byte_sha256: rec.byteSha256 },
        };
      } catch (err) {
        return errorEnvelope(err);
      }
    });
  });


  /**
   * D4-5：Markdown 文件集导入预览（选择导出目录 → 读取 → 完整性校验 → 只读预览）。
   *
   * 与 JSON 导入预览产出**同一种记录**：读回一个与 exportAll 形状对齐的包，
   * 再走 kernel.previewImportFromExport（真实校验链）。
   * 因此"确认导入"无需区分来源——它消费的仍是同一份已校验内容。
   *
   * 生命周期与安全边界同 JSON 预览：对话框在队列外、取得后在队列内重查
   * 会话/擦除门/后端、零写入、错误只回稳定脱敏码。
   */
  ipcMain.handle('gp:data:import-markdown-preview', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };

    let pickedDir;
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const res = await dialog.showOpenDialog(win || undefined, {
        title: '选择 Markdown 导出文件夹',
        properties: ['openDirectory'],
      });
      if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
        return { ok: true, canceled: true };
      }
      pickedDir = res.filePaths[0];
    } catch {
      return { ok: false, code: 'ERR_IMPORT_PICK_FAILED', message: '无法打开文件夹选择框' };
    }

    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();

        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!store || typeof store.commitImportBatch !== 'function') {
          return {
            ok: false,
            code: 'ERR_IMPORT_UNSUPPORTED_BACKEND',
            message: '当前存储后端不支持原子导入（需先完成迁移与激活）',
          };
        }

        const reader = require('./lib/transfer/markdown-import-reader.cjs');
        const partitioner = reader.makePartitioner(
          bundle.isWorkspaceRecordType, bundle.isGovernanceRecordType,
        );
        const read = reader.readMarkdownExportDir(pickedDir, {
          parseObjectFile: bundle.parseObjectFile,
          parseManifest: bundle.parseManifest,
          parseGovernance: bundle.parseGovernance,
          isSafeExportPath: bundle.isSafeExportPath,
        }, partitioner);
        if (!read.ok) {
          return { ok: false, code: read.code, message: read.message };
        }

        const kernel = new bundle.Kernel({ storage: store });
        let preview;
        try {
          preview = kernel.previewImportFromExport(read.pkg);
        } catch (err) {
          return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
        }

        const targetIdentity = currentTargetIdentity();
        const dirName = path.basename(pickedDir);
        const previewId = importPreviewStore.put({
          byteSha256: null,            // 目录没有单一字节摘要
          sourceKind: 'markdown_dir',  // 执行时据此重新读取目录而非文件
          dirPath: pickedDir,
          byteLength: 0,
          // D4-5 hardening：目录的确定性文件集承诺（全部文件 path+sha256 的总摘要），
          // 确认阶段重新快照后先比对它——目录内容被改动在此即被发现
          sourceDigest: read.sourceDigest,
          formatVersion: preview.export_format_version,
          schemaVersion: preview.schema_version,
          targetIdentity,
          webContentsId: e.sender && e.sender.id ? e.sender.id : null,
          fileName: dirName,
          filePath: pickedDir,
          parsed: null,                // 目录内容在确认时重新读取并重校验
          preview,
          conflictPolicy: 'abort',
          markdownStats: read.stats,
        });

        return {
          ok: true,
          canceled: false,
          preview_id: previewId,
          file: { name: dirName, size: 0, byte_sha256: null },
          source_kind: 'markdown_dir',
          preview,
        };
      } catch (err) {
        return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
      }
    });
  });

  /**
   * D4-5：Markdown 目录确认导入。
   *
   * 与 JSON 确认共享全部安全门，差异只在第 ⑤⑥ 步：
   *  - JSON：重读**文件字节**并核对 byteSha256；
   *  - 目录：重新**读取整个目录**（含 manifest 完整性校验）并比对 content_digest。
   *    目录没有单一字节摘要，但 content_digest 覆盖逐记录判定，
   *    仍能发现"目标库变化"与"目录内容被改动"。
   */
  /* ══════════ D4-6：JSON Canvas 思维图导出/导入（导入不覆盖原稿） ══════════ */

  // Canvas 导出：mindmap 对象的 outline → JSON Canvas v1.0 文件（外部目录，用户选定）
  ipcMain.handle('gp:data:export-mindmap-canvas', async (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const payload = arg && typeof arg === 'object' ? arg : {};
    const artifactId = payload.artifactId;
    if (typeof artifactId !== 'string' || !artifactId) {
      return { ok: false, code: 'ERR_PAYLOAD', message: '缺少 artifactId' };
    }

    // ① 队列内：取对象 → 大纲 → Canvas JSON（校验/导出同一来源）
    const canvasText = await enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const obj = store.getObject(artifactId);
        if (!obj || obj.type !== 'derived_artifact'
          || obj.artifact_type !== 'mindmap') {
          return { error: { code: 'ERR_PAYLOAD', message: '对象不是思维图（mindmap 类型的派生制品）' } };
        }
        const c = bundle.outlineToCanvas(obj.content);
        if (!c.ok) return { error: { code: c.code, message: c.message } };
        return { text: JSON.stringify(c.canvas, null, 2), title: c.title };
      } catch (err) {
        console.error('[canvas] 导出失败（原文不下发）:', err && err.code, err && err.message);
        return { error: { code: 'ERR_EXPORT_WRITE_FAILED', message: '思维图导出失败' } };
      }
    });
    if (canvasText.error) {
      return { ok: false, code: canvasText.error.code, message: canvasText.error.message };
    }

    // ② 队列外：用户选保存位置（showSaveDialog 自带覆盖确认）
    let pickedFile;
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const res = await dialog.showSaveDialog(win || undefined, {
        title: '导出思维图（JSON Canvas）',
        defaultPath: 'mindmap.canvas',
        filters: [{ name: 'JSON Canvas', extensions: ['canvas'] }],
      });
      if (res.canceled || !res.filePath) return { ok: true, canceled: true };
      pickedFile = res.filePath;
    } catch {
      return { ok: false, code: 'ERR_EXPORT_WRITE_FAILED', message: '无法打开保存对话框' };
    }
    if (!pickedFile.endsWith('.canvas')) pickedFile += '.canvas';

    // ③ 外部目录写盘（调用方执行；经 canvasExportFs 原语豁免——写用户选定的
    //    外部目录，不属于 PersistenceGate 持久化写点，同 Markdown 导出口径）
    canvasExportFs('write', { file: pickedFile, text: canvasText.text });
    return { ok: true, file: path.basename(pickedFile), path: pickedFile };
  });

  // Canvas 导入预览：单次字节快照 → 严格校验 → 新增草案（强制新 UUID，不覆盖原稿）
  ipcMain.handle('gp:data:import-canvas-preview', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    let pickedFile;
    try {
      const win = BrowserWindow.fromWebContents(e.sender);
      const res = await dialog.showOpenDialog(win || undefined, {
        title: '选择 JSON Canvas 文件',
        filters: [{ name: 'JSON Canvas', extensions: ['canvas'] }],
        properties: ['openFile'],
      });
      if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
        return { ok: true, canceled: true };
      }
      pickedFile = res.filePaths[0];
    } catch {
      return { ok: false, code: 'ERR_IMPORT_PICK_FAILED', message: '无法打开文件选择框' };
    }

    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!store || typeof store.commitImportBatch !== 'function') {
          return { ok: false, code: 'ERR_IMPORT_UNSUPPORTED_BACKEND', message: '当前存储后端不支持原子导入' };
        }

        // 单次字节快照：校验、草案、指纹全部消费这一份 Buffer
        const rawBytes = fs.readFileSync(pickedFile);
        const draft = bundle.draftArtifactFromCanvasText(rawBytes.toString('utf8'));
        if (!draft.ok) {
          return { ok: false, ...sanitizeErasureError(draft) };
        }
        // 幂等：同 content 的 mindmap 已存在 → 提示已存在（不覆盖、不重复）
        const contentSha = bundle.checksumOf({ content: draft.draft.content });
        const dup = store.getAllObjects().find((o) => o.type === 'derived_artifact'
          && o.artifact_type === 'mindmap'
          && bundle.checksumOf({ content: o.content }) === contentSha);
        if (dup) {
          return {
            ok: true, canceled: false, duplicate: true,
            existing: { id: dup.id, created_at: dup.created_at },
          };
        }

        // 新增草案：强制新 UUID（导入不覆盖原稿——.canvas 内不含任何 id 可被采信）
        const nowIso = new Date().toISOString();
        const newObj = bundle.AnyObjectSchema.parse({
          id: crypto.randomUUID(),
          type: 'derived_artifact',
          status: 'active',
          tags: [],
          confidence: null,
          created_at: nowIso,
          updated_at: nowIso,
          source: 'user',
          artifact_type: 'mindmap',
          content: draft.draft.content,
          source_object_ids: draft.draft.source_object_ids,
          generated_at: nowIso,
        });
        const pkg = {
          schema_version: 4, export_format_version: 1, export_mode: 'portable',
          growth_records: [newObj], workspace_records: [], governance_records: [],
          event_triples: { envelopes: [], links: [], bodies: [] },
        };
        const kernel = new bundle.Kernel({ storage: store });
        const preview = kernel.previewImportFromExport(pkg);

        const targetIdentity = currentTargetIdentity();
        const fileName = path.basename(pickedFile);
        const byteSha256 = require('crypto').createHash('sha256').update(rawBytes).digest('hex');
        const previewId = importPreviewStore.put({
          byteSha256,
          byteLength: rawBytes.length,
          sourceKind: 'canvas_file', // 执行时据此重读同一文件字节
          filePath: pickedFile,
          formatVersion: preview.export_format_version,
          schemaVersion: preview.schema_version,
          targetIdentity,
          webContentsId: e.sender && e.sender.id ? e.sender.id : null,
          fileName,
          parsed: null, // 提交时重读文件字节并重算草案（状态驱动，不缓存中间对象）
          preview,
          conflictPolicy: 'abort',
          canvasStats: draft.stats,
        });
        return {
          ok: true, canceled: false, preview_id: previewId,
          stats: draft.stats,
          file: { name: fileName },
        };
      } catch (err) {
        return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
      }
    });
  });

  // Canvas 导入提交：重读同一文件字节 → SHA 比对 → 重算草案 → 原子新增
  ipcMain.handle('gp:data:import-canvas-commit', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const previewId = arg && typeof arg === 'object' ? arg.previewId : null;
    if (typeof previewId !== 'string' || !previewId) {
      return { ok: false, code: 'ERR_IMPORT_PREVIEW_MISSING', message: '缺少有效的预览标识，请重新选择文件' };
    }
    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();

        const rec = importPreviewStore.get(previewId);
        if (!rec) {
          return { ok: false, code: 'ERR_IMPORT_PREVIEW_EXPIRED', message: '预览已失效，请重新选择文件' };
        }
        if (rec.sourceKind !== 'canvas_file') {
          return { ok: false, code: 'ERR_IMPORT_PREVIEW_KIND_MISMATCH', message: '预览类型不匹配，请重新选择' };
        }
        const senderId = e.sender && e.sender.id ? e.sender.id : null;
        if (rec.webContentsId !== senderId) {
          return { ok: false, code: 'ERR_IMPORT_PREVIEW_WRONG_WINDOW', message: '预览不属于当前窗口，请重新选择' };
        }
        const targetNow = currentTargetIdentity();
        if (targetNow.userData !== (rec.targetIdentity || {}).userData
          || targetNow.dataDir !== (rec.targetIdentity || {}).dataDir) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: 'ERR_IMPORT_TARGET_CHANGED', message: '目标数据库已变化，请重新预览' };
        }

        // 状态驱动：重读同一文件字节 → SHA 比对 → 重算草案（同源同果）
        const rawBytes = fs.readFileSync(rec.filePath);
        const byteSha256 = require('crypto').createHash('sha256').update(rawBytes).digest('hex');
        if (byteSha256 !== rec.byteSha256) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: 'ERR_IMPORT_FILE_CHANGED', message: '所选文件在预览后发生了变化，请重新预览' };
        }
        const bundle = require('./vendor/kernel-main.cjs');
        const draft = bundle.draftArtifactFromCanvasText(rawBytes.toString('utf8'));
        if (!draft.ok) {
          importPreviewStore.revoke(previewId);
          return { ok: false, ...sanitizeErasureError(draft) };
        }
        // 幂等：提交时再查一次同 content（预览后另一窗口可能已导入同一 Canvas）
        const contentSha = bundle.checksumOf({ content: draft.draft.content });
        const dup = getDataStorage().getAllObjects().find((o) => o.type === 'derived_artifact'
          && o.artifact_type === 'mindmap'
          && bundle.checksumOf({ content: o.content }) === contentSha);
        if (dup) {
          importPreviewStore.revoke(previewId);
          return { ok: true, duplicate: true, existing: { id: dup.id }, imported: 0 };
        }

        // 强制新 UUID：导入不覆盖原稿（.canvas 内不含 id；此处也绝不采信外部 id）。
        // 走 D4 原子导入范式：importFromExport 保证幂等与整包原子性——不另造插入事务。
        // 来源/反复活契约（D4-7 复验裁定）：本路径强制 crypto.randomUUID() +
        // new Date().toISOString() 且 event_triples 恒空，故对象层 global-hard
        // 时间界（依赖 created_at < hard 时刻）与事件层「已擦内容禁止复活」整包
        // 拒绝（依赖 body 关联）对 Canvas 生产路径结构性不适用。Canvas = 单向
        // 新建草案通道：无来源凭证、不承诺反复活；hard 前导出的旧副本回灌会被
        // 当作当前新建放行。产品入口（preload + UI）在来源绑定/反复活立法前保持
        // 不开放。D1 的 ERR_CONTENT_ERASED 是通用门收到历史 created_at 包的拒绝，
        // 不是本生产路径的承诺，二者不可混淆。
        const nowIso = new Date().toISOString();
        const newObj = bundle.AnyObjectSchema.parse({
          id: crypto.randomUUID(),
          type: 'derived_artifact',
          status: 'active',
          tags: [],
          confidence: null,
          created_at: nowIso,
          updated_at: nowIso,
          source: 'user',
          artifact_type: 'mindmap',
          content: draft.draft.content,
          source_object_ids: draft.draft.source_object_ids,
          generated_at: nowIso,
        });
        const pkg = {
          schema_version: 4,
          export_format_version: 1,
          export_mode: 'portable',
          growth_records: [newObj],
          workspace_records: [],
          governance_records: [],
          event_triples: { envelopes: [], links: [], bodies: [] },
        };
        const kernel = new bundle.Kernel({ storage: getDataStorage() });
        let summary;
        try { summary = kernel.importFromExport(pkg); }
        catch (err) {
          importPreviewStore.revoke(previewId);
          return { ok: false, ...toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID') };
        }
        importPreviewStore.revoke(previewId); // 一次性：消费即失效
        const importedId = newObj.id;
        return {
          ok: true,
          imported: summary.objects_inserted,
          object: { id: importedId, artifact_type: 'mindmap', created_at: newObj.created_at },
          stats: draft.stats,
          summary: { objects_inserted: summary.objects_inserted, events_appended: summary.events_appended },
        };
      } catch (err) {
        return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
      }
    });
  });

  ipcMain.handle('gp:data:import-markdown-commit', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const previewId = arg && typeof arg === 'object' ? arg.previewId : null;
    if (typeof previewId !== 'string' || !previewId) {
      return {
        ok: false,
        code: 'ERR_IMPORT_PREVIEW_MISSING',
        message: '缺少有效的预览标识，请重新选择文件夹',
      };
    }
    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();

        const rec = importPreviewStore.get(previewId);
        if (!rec) {
          return {
            ok: false,
            code: 'ERR_IMPORT_PREVIEW_EXPIRED',
            message: '预览已失效，请重新选择文件夹',
          };
        }
        if (rec.sourceKind !== 'markdown_dir') {
          return {
            ok: false,
            code: 'ERR_IMPORT_PREVIEW_KIND_MISMATCH',
            message: '预览类型不匹配，请重新选择',
          };
        }

        const senderId = e.sender && e.sender.id ? e.sender.id : null;
        if (rec.webContentsId !== senderId) {
          return {
            ok: false,
            code: 'ERR_IMPORT_PREVIEW_WRONG_WINDOW',
            message: '预览不属于当前窗口，请重新选择',
          };
        }
        const targetNow = currentTargetIdentity();
        const targetBefore = rec.targetIdentity || {};
        if (targetNow.userData !== targetBefore.userData
          || targetNow.storageMode !== targetBefore.storageMode
          || targetNow.dataDir !== targetBefore.dataDir) {
          importPreviewStore.revoke(previewId);
          return {
            ok: false,
            code: 'ERR_IMPORT_TARGET_CHANGED',
            message: '目标数据库已变化，请重新预览',
          };
        }

        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        if (!store || typeof store.commitImportBatch !== 'function') {
          return {
            ok: false,
            code: 'ERR_IMPORT_UNSUPPORTED_BACKEND',
            message: '当前存储后端不支持原子导入',
          };
        }

        // 重新读取目录：**单次字节快照** → sourceDigest 比对 → 同一快照解析。
        //  - sourceDigest 不同 ⇒ 目录内容在预览后被改动（ERR_IMPORT_FILE_CHANGED）；
        //  - content_digest 不同 ⇒ 目标库变化导致导入结果不同（ERR_IMPORT_STALE_PREVIEW）；
        //  - 校验、解析、导入消费的都是**本次快照**的字节，不存在"校验旧字节、
        //    导入新字节"的窗口。
        const reader = require('./lib/transfer/markdown-import-reader.cjs');
        const partitioner = reader.makePartitioner(
          bundle.isWorkspaceRecordType, bundle.isGovernanceRecordType,
        );
        const parser = {
          parseObjectFile: bundle.parseObjectFile,
          parseManifest: bundle.parseManifest,
          parseGovernance: bundle.parseGovernance,
          isSafeExportPath: bundle.isSafeExportPath,
        };

        const snap = reader.snapshotDirectory(rec.dirPath);
        if (!snap.ok) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: snap.code, message: snap.message };
        }
        const reread = reader.parseSnapshot(snap.snapshot, parser, partitioner);
        if (!reread.ok) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: reread.code, message: reread.message };
        }
        if (reread.sourceDigest !== rec.sourceDigest) {
          importPreviewStore.revoke(previewId);
          return {
            ok: false,
            code: 'ERR_IMPORT_FILE_CHANGED',
            message: '所选文件夹在预览后发生了变化，请重新预览',
          };
        }

        const kernel = new bundle.Kernel({ storage: store });
        let previewNow;
        try {
          previewNow = kernel.previewImportFromExport(reread.pkg);
        } catch (err) {
          importPreviewStore.revoke(previewId);
          return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
        }
        if (previewNow.content_digest !== rec.preview.content_digest) {
          importPreviewStore.revoke(previewId);
          return {
            ok: false,
            code: 'ERR_IMPORT_STALE_PREVIEW',
            message: '数据在预览后发生了变化，导入结果将不同，请重新预览',
          };
        }

        let summary;
        try {
          summary = kernel.importFromExport(reread.pkg);
        } catch (err) {
          importPreviewStore.revoke(previewId);
          return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
        }

        importPreviewStore.consume(previewId);
        return {
          ok: true,
          summary: {
            objects_inserted: summary.objects_inserted,
            objects_skipped_same: summary.objects_skipped_same,
            events_appended: summary.events_appended,
            events_skipped_same: summary.events_skipped_same,
            proposal_records_upserted: summary.proposal_records_upserted,
            content_bodies_restored: summary.content_bodies_restored,
            content_body_omitted: summary.content_body_omitted,
            source_schema_version: summary.source_schema_version,
            source_export_format_version: summary.source_export_format_version ?? null,
            import_id: summary.import_id ?? null,
          },
          file: { name: rec.fileName, size: 0, byte_sha256: null },
        };
      } catch (err) {
        return toImportErrorEnvelope(err, 'ERR_IMPORT_INVALID');
      }
    });
  });

  // 草稿区命令（主进程草稿区）：Save 幂等（同键更新）、Delete 按键；
  // 不产生成长事件、不进普通备份、7 天过期、纳入擦除范围。
  ipcMain.handle('gp:drafts:save', (e, draft) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try {
      requireFileWritable();
      // D3b-5 P0-1：擦除维护期间禁止草稿写
      assertErasureIdleForBusiness();
      assertNotInMigrationMaintenance();
    } catch (gErr) { return errorEnvelope(gErr); }
    if (!draft || typeof draft !== 'object') {
      return { ok: false, code: 'ERR_PAYLOAD', message: '缺少草稿 input' };
    }
    if (JSON.stringify(draft).length > 64 * 1024) {
      return { ok: false, code: 'ERR_PAYLOAD_TOO_LARGE' };
    }
    if (draft.submission_idempotency_key !== undefined &&
        (typeof draft.submission_idempotency_key !== 'string' || draft.submission_idempotency_key.length > 128)) {
      return { ok: false, code: 'ERR_PAYLOAD', message: 'submission_idempotency_key 不合法' };
    }
    try {
      const { record, drafts } = upsertDraft(draft);
      return { ok: true, draft: record, drafts };
    } catch (err) {
      return errorEnvelope(err);
    }
  });
  ipcMain.handle('gp:drafts:delete', (e, key) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // key = draft_id 或 submission_idempotency_key（提交成功删除与对账删除两者皆可）
    try {
      requireFileWritable();
      // D3b-5 P0-1：擦除维护期间禁止草稿写
      assertErasureIdleForBusiness();
      assertNotInMigrationMaintenance();
    } catch (gErr) { return errorEnvelope(gErr); }
    if (typeof key !== 'string' || !key) return { ok: false, code: 'ERR_PAYLOAD' };
    try {
      writeDrafts(loadDrafts().filter((d) => d.draft_id !== key && d.submission_idempotency_key !== key));
      return { ok: true, drafts: loadDrafts() };
    } catch (err) {
      return errorEnvelope(err);
    }
  });

  // 只读：当前 generation 与治理当前态（启动水合/对账用）。
  // boundary-closeout P0-3：不再用 getAllEvents().filter(governance)——那会漏掉只存在于
  // 三层信封/导入存根中的治理事件；改走无正文的治理当前态投影（覆盖内联+存根）。
  ipcMain.handle('gp:data:state', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try {
      // 会话/迁移状态只读：legacy 下也必须能安全读取（水合/对账），但绝不触发目录创建
      if (!STORAGE_SESSION.fileWritable) {
        return { ok: true, mode: 'legacy', generation: 0, governanceCurrentState: [] };
      }
      const store = getDataStorage();
      const bundle = require('./vendor/kernel-main.cjs');
      const triples = typeof store.getEventTriples === 'function' ? store.getEventTriples() : [];
      return {
        ok: true,
        mode: 'file',
        generation: store.getGeneration(),
        ledger_head: typeof store.getLedgerHead === 'function' ? store.getLedgerHead() : null,
        governanceCurrentState: Array.from(bundle.projectGovernanceCurrentState(triples).values()),
      };
    } catch (err) {
      return errorEnvelope(err);
    }
  });

  // ── M4 步 2：会话级只读来源——本地 ICS ─────────────────────────────────
  // 用户主动选择本地 .ics；主进程三道门读取后解析为规范化日程 + 一条时间约束，
  // 并按只读 SourceAdapter 契约登记为**会话级来源**（sourceId / accountId /
  // scopes / syncCursor / items），只活在内存里。
  // 只读：不 commitDomain、不建影子文件、不写日志；原文/路径不下发。
  ipcMain.handle('gp:data:ics-read', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showOpenDialog(win || undefined, {
      title: '选择本地日历文件（iCalendar）',
      filters: [{ name: 'iCalendar 日历', extensions: ICS_SUPPORTED_FORMATS }],
      properties: ['openFile'],
    });
    // 取消选择：零读取、零写入。
    if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
      return { ok: true, canceled: true };
    }
    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const source = readIcsSourceFile(res.filePaths[0]);
        if (!source.ok) return source;
        if (!ICS_SUPPORTED_FORMATS.includes(source.format)) {
          return { ok: false, code: 'ERR_ICS_FORMAT_UNSUPPORTED', message: ICS_MESSAGES.ERR_ICS_FORMAT_UNSUPPORTED };
        }
        const parsed = bundle.parseIcsCalendar({ text: source.text, fileName: source.fileName });
        if (!parsed.ok) {
          return { ok: false, code: parsed.code, message: ICS_MESSAGES[parsed.code] || parsed.code };
        }
        const constraint = bundle.deriveIcsConstraint(parsed.events, new Date(), parsed.sourceMark);
        // 只读 SourceAdapter 契约：描述 → 规范化 → 游标，全部在内存里。
        // 来源身份必须来自**内容摘要**而非文件名：同一文件同一版本稳定、不同内容不同，
        // 且不能把文件名当成不透明标识下发（文件名可能含个人信息，也不是版本）。
        // sourceMark 仍用于面向用户的时间约束文案（「来源：xxx.ics」）。
        const contentDigest = importByteSha256(source.rawBytes);
        // content_version / content_sha256 的契约是**裸 64 位十六进制摘要**；
        // importByteSha256 返回带 `sha256:` 前缀（与 D4 导入同口径），这里剥掉前缀再用。
        const contentVersionHex = contentDigest.startsWith('sha256:')
          ? contentDigest.slice('sha256:'.length)
          : contentDigest;
        const descriptor = bundle.describeLocalIcsSource({
          fileName: source.fileName,
          digest: contentDigest,
          eventCount: parsed.events.length,
        });
        // 来源登记 ID 与内容版本都来自可信摘要；摘要不可用就**拒绝登记**，
        // 不降级成占位 id（占位会让多份来源无法区分，还伪装成「已确认内容」）。
        if (!descriptor) {
          return {
            ok: false,
            code: 'ERR_SOURCE_IDENTITY_UNAVAILABLE',
            message: '无法为这份日历计算可信的内容标识，已拒绝登记该来源；请确认文件可读后重试。',
          };
        }
        const items = bundle.normalizeIcsSourceItems(descriptor, parsed.events, parsed.sourceMark);
        const readAt = new Date().toISOString();
        // 游标只含版本与条目稳定信息；readAt 属于本次读取回执，不入游标。
        const cursor = bundle.buildSyncCursor(descriptor, items);
        // M4 步 2：持久化登记。一份已授权 ICS = 一个有界、可单独擦除的证据对象
        // + 一条治理侧授权记录，同一 source_id 对账；正文只存对象、绝不进事件。
        // 幂等：同 source_id 已授权则不重复建档；已撤销则拒绝（防复活，与步 1.1 同纪律）。
        const regBase = {
          source_id: descriptor.sourceId,
          content_version: contentVersionHex,
          adapter: 'local-ics',
          account_id: descriptor.accountId,
          display_name: source.fileName,
          scopes: [...descriptor.scopes],
        };
        const existingAuth = store.getAllObjects()
          .find((o) => o.type === 'source_authorization' && o.source_id === descriptor.sourceId);
        if (existingAuth && existingAuth.consent_state === 'revoked') {
          return {
            ok: false,
            code: 'ERR_SOURCE_REVOKED',
            message: '这份日历来源此前已被撤销并清理，不能重复授权同一内容；如确需再次使用，请更换文件内容后重试。',
          };
        }
        // P12 反例：连接被停用后重新导入同一份 ICS，导入入口曾经照样返回日程，
        // 与「停用即时停读」自相矛盾（source-schedule / 场景预览都已在停用判定上）。
        // 停用是可逆状态，不是重新授权：必须先显式启用，导入入口才能再返回条目。
        if (existingAuth && existingAuth.connection_state === 'disabled') {
          return {
            ok: false,
            code: 'ERR_SOURCE_DISABLED',
            message: '这份日历来源的连接已停用，导入入口不再返回日程；请先「启用连接」再使用。',
          };
        }
        // M4 收口 §2：持久化只发生在已激活（triple_authoritative）库；inline_only 库
        // 保持会话级只读（不落盘来源），与「持久化限已激活库」的裁决一致。
        const ledgerModeNow = (() => {
          try { return store.recognizeLedgerMode().mode; } catch (e) { return null; }
        })();
        const canPersistSource = ledgerModeNow === 'triple_authoritative';
        if (canPersistSource && !existingAuth) {
          // M4 收口 §1：证据只存**规范化最小条目**（entries），绝不存整份 ICS 原文——
          // DESCRIPTION/LOCATION 等可能携带私人备注的属性在此被丢弃，私密备注既不落盘、
          // 也不进通用会话投影。
          const sourceEntries = items.map((it) => ({
            uid: String(it.itemId || ''),
            title: String(it.title || ''),
            start: String(it.start || ''),
            end: it.end == null ? null : String(it.end),
            all_day: !!it.allDay,
            // P12：不可解释项（非法日期/浮游时间/未知 TZID）必须如实标记，
            // 不能一律 interpretable:true 把 unsupported 洗成「可解释」。
            interpretable: it.unsupportedReason == null,
            counted: !!it.counted,
            unsupported_reason: it.unsupportedReason ?? null,
          }));
          const evWrite = bundle.buildSourceEvidenceRegistration({
            ...regBase,
            entries: sourceEntries,
            content_sha256: contentVersionHex,
            event_count: parsed.events.length,
          }, new Date());
          const authWrite = bundle.buildSourceAuthorizationRegistration(regBase, new Date());
          store.commitDomain({
            command: 'RegisterSourceEvidence',
            idempotencyKey: 'source-register-' + descriptor.sourceId,
            fingerprint: bundle.checksumOf({ sourceId: descriptor.sourceId, version: contentVersionHex }),
            upsertObjects: [...evWrite.objects, ...authWrite.objects],
            appendEvents: [...evWrite.events, ...authWrite.events],
          });
        }
        rememberSessionSource({ descriptor, items, cursor, readAt });
        // 用途/连接状态必须取**登记之后**的权威记录：首次导入时上面读到的
        // existingAuth 还是 null，直接用它会让新来源的用途恒为空，界面与冷重启
        // 读回不一致（P12 D5 反例）。
        const authAfter = store.getAllObjects()
          .find((o) => o.type === 'source_authorization' && o.source_id === descriptor.sourceId) || null;
        return {
          ok: true,
          canceled: false,
          fileName: source.fileName,
          sourceMark: parsed.sourceMark,
          events: parsed.events,
          notices: parsed.notices,
          constraint,
          source: {
            sourceId: descriptor.sourceId,
            accountId: descriptor.accountId,
            scopes: descriptor.scopes,
            displayName: descriptor.displayName,
            version: descriptor.version,
            // P12：用途与连接状态随导入回执一起返回，界面才不会出现「刚导入看不见用途、
            // 冷重启后才有」的不一致（读回口径必须与 source-list 一致）。
            purpose: authPurposeOf(authAfter),
            connectionState: authAfter && authAfter.connection_state === 'disabled' ? 'disabled' : 'active',
          },
          cursor,
          readAt,
          items,
        };
      } catch (err) {
        return icsErrorEnvelope(err);
      }
    });
  });

  /* P12：用途口径只有一处。导入回执与 source-list 必须用同一个函数取，
     否则「刚导入看不见用途、冷重启后才有」就是两个口径在打架。 */
  const authPurposeOf = (auth) => (auth && typeof auth.purpose === 'string' ? auth.purpose : '');

  /* ── M4 步 2：撤销一个会话级来源 ─────────────────────────────────────────
     撤销 = scopes 失效 + 游标作废 + 内存态与派生视图清除。
     本片来源从未落盘，因此返回里显式区分 clearedRanges 与 notPersisted，
     不把「没有持久化副本」说成「已经清理过持久化副本」。 */
  ipcMain.handle('gp:data:source-revoke', async (e, payload) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const sourceId = typeof payload === 'string' ? payload : String(payload && payload.sourceId ? payload.sourceId : '');
    if (!sourceId) {
      return { ok: false, code: 'ERR_SOURCE_REVOKE_INVALID', message: '没有指定要撤销的来源，请重新选择日历。' };
    }
    // 评审 P0（D1 storage gate）：撤销要 commitDomain 写盘，未迁移会话里必须先拒，
    // 而不是先构造业务存储（那会凭空创建 growth-data 影子文件事实源）。
    if (!STORAGE_SESSION.fileWritable) {
      return { ok: false, code: 'ERR_NOT_MIGRATED', message: '来源撤销仅在迁移完成后可用' };
    }
    // 与其他业务写同一串行队列，避免与擦除/导入并发写盘。
    return enqueue(async () => {
    const rec = forgetSessionSource(sourceId);
    const bundle = require('./vendor/kernel-main.cjs');
    const store = getDataStorage();
    const auth = store.getAllObjects()
      .find((o) => o.type === 'source_authorization' && o.source_id === sourceId);
    if (!auth || auth.consent_state === 'revoked') {
      // 已撤销或从未登记：幂等返回，不报错、不重建任何东西。
      // M4 最终收口 §1：重复撤销也要**触发既有清理意图的对账**（pending/failed 续办），
      // 不能只返回 already-revoked 就跳过；否则 failed 现场永远无人续办。
      let cleanup = null;
      if (auth) {
        try { cleanup = await cleanupRevokedSource(sourceId); } catch { /* 对账失败保持现场 */ }
      }
      const cur = auth
        ? store.getAllObjects().find((o) => o.type === 'source_authorization' && o.id === auth.id)
        : null;
      const cs = cur && cur.cleanup ? cur.cleanup.state : null;
      return {
        ok: true,
        revoked: false,
        alreadyRevoked: true,
        sourceId,
        // 如实回传当前清理状态：仅回执可验才算 completed，其余一律 pending（可续办）。
        cleanup: cs === 'completed' ? 'completed' : 'pending',
        cleanupError: cur && cur.cleanup ? cur.cleanup.last_error_code : null,
        invalidatedScopes: [],
        voidedCursor: false,
        clearedRanges: [],
      };
    }
    const plan = bundle.buildRevokePlan(
      // display_name 只存证据对象（授权记录无私有展示名），此处取同源证据的展示名。
      { sourceId, accountId: auth.account_id, scopes: auth.scopes,
        displayName: (store.getAllObjects().find((o) => o.type === 'source_evidence' && o.source_id === sourceId) || {}).display_name,
        version: auth.content_version },
      { sourceId, contractVersion: 1, version: auth.content_version, itemCount: 0, readAt: null },
    );
    // 同一事务落「已撤销 + cleanup.pending」，覆盖「撤销已提交、擦除尚未登记就退出」的窗口。
    const revokeWrite = bundle.buildSourceAuthorizationRevocation(auth, { source_id: sourceId }, new Date());
    if (!revokeWrite.unchanged) {
      store.commitDomain({
        command: 'RevokeSourceConsent',
        idempotencyKey: 'source-revoke-' + sourceId,
        fingerprint: bundle.checksumOf({ sourceId }),
        updateObjects: revokeWrite.objects,
        appendEvents: revokeWrite.events,
      });
    }
    // 沿用现有擦除确认与恢复入口：登记并执行 single_object 擦除，
    // 回执核验通过后才把 cleanup 置 completed；失败保持 pending（可重试）。
    let cleanup = null;
    try {
      cleanup = await cleanupRevokedSource(sourceId);
    } catch (cErr) {
      // M4 最终收口 §1：只回稳定码，不把原始异常（debugMessage）给 renderer。
      cleanup = {
        ok: false,
        code: (cErr && cErr.code) || 'ERR_ERASURE_FAILED',
        cleanup: 'pending',
        cleanupError: (cErr && cErr.code) || 'ERR_ERASURE_FAILED',
      };
    }
    return {
      ok: true,
      revoked: true,
      alreadyRevoked: false,
      sourceId,
      invalidatedScopes: plan.invalidatedScopes,
      voidedCursor: plan.voidedCursor,
      clearedRanges: plan.clearedRanges,
      // 回执如实透传清理状态：撤销受理时清理通常尚未收敛（pending，由脱离队列的
      // settleSourceCleanup 做四条件核验后落终态）；仅「证据已无且擦除回执可验」才 completed。
      cleanup: cleanup && cleanup.cleanup ? cleanup.cleanup : 'pending',
      cleanupError: (cleanup && cleanup.cleanupError) || (cleanup && !cleanup.ok ? (cleanup.code || 'ERR_ERASURE_FAILED') : null),
    };
    });
  });

  /* ── P12 / 2A：连接停用/启用（与授权/擦除正交的可逆开关）────────────────
     停用不改 consent_state，也不触发擦除；只把 source_authorization.connection_state
     在 active↔disabled 间切换。已撤销来源不可启用（拒绝复活）。串行入队写盘。 */
  const sourceConnectionHandler = (intent) => async (e, payload) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const sourceId = typeof payload === 'string' ? payload : String(payload && payload.sourceId ? payload.sourceId : '');
    if (!sourceId) {
      return { ok: false, code: 'ERR_SOURCE_CONNECTION_INVALID', message: '没有指定要切换的来源。' };
    }
    // 评审 P0（D1 storage gate）：连接开关也是 commitDomain 写盘，未迁移会话先拒。
    if (!STORAGE_SESSION.fileWritable) {
      return { ok: false, code: 'ERR_NOT_MIGRATED', message: '来源连接开关仅在迁移完成后可用' };
    }
    return enqueue(() => {
      const bundle = require('./vendor/kernel-main.cjs');
      const store = getDataStorage();
      if (!store) return { ok: false, code: 'ERR_SOURCE_UNAVAILABLE', message: '来源存储不可用。' };
      const auth = store.getAllObjects()
        .find((o) => o.type === 'source_authorization' && o.source_id === sourceId);
      if (!auth) return { ok: false, code: 'ERR_SOURCE_UNAVAILABLE', message: '这份来源尚未登记。' };
      let write;
      try {
        write = bundle.buildSourceConnectionStateChange(auth, { source_id: sourceId, intent }, new Date());
      } catch (cErr) {
        return { ok: false, code: (cErr && cErr.code) || 'ERR_SOURCE_CONNECTION_INVALID', message: (cErr && cErr.message) || '无法切换连接状态。' };
      }
      if (!write.unchanged) {
        store.commitDomain({
          command: 'SetSourceConnection',
          idempotencyKey: 'source-connection-' + intent + '-' + sourceId,
          fingerprint: bundle.checksumOf({ sourceId, intent }),
          updateObjects: write.objects,
          appendEvents: write.events,
        });
      }
      const cur = store.getAllObjects().find((o) => o.type === 'source_authorization' && o.id === auth.id);
      return {
        ok: true,
        sourceId,
        connectionState: cur ? cur.connection_state : (intent === 'disable' ? 'disabled' : 'active'),
        unchanged: !!write.unchanged,
      };
    });
  };
  ipcMain.handle('gp:data:source-disable', sourceConnectionHandler('disable'));
  ipcMain.handle('gp:data:source-enable', sourceConnectionHandler('enable'));

  // 持久化来源的只读清单：以权威存储为准（冷重启仍可读），只给不透明 sourceId
  // 与版本/条目数，不给路径与正文。返回全部授权（含 disabled 与 cleanup 状态），
  // 由界面按 status/consent_state/connection_state 自行区分停用/撤销/擦除。
  ipcMain.handle('gp:data:source-list', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // 评审 P0（D1 storage gate）：legacy/未迁移会话里这条通道会在启动时被界面挂载即调用，
    // 若无门就会惰性构造业务存储、凭空创建 growth-data 影子文件事实源。只读清单在
    // 未迁移时就是空清单——直接返回，不碰 getDataStorage()。
    if (!STORAGE_SESSION.fileWritable) return { ok: true, sources: [] };
    const store = getDataStorage();
    // P12：默认仍只列「未撤销」来源（保持 M4 封板语义：撤销即从清单消失）。
    // 审计/治理视图可显式 includeRevoked=true 读回已撤销的治理记录，
    // 用于在界面上把「停用连接」与「撤销授权」分清——撤销行不带任何条目内容。
    const includeRevoked = !!(arg && arg.includeRevoked === true);
    const sources = [];
    if (store) {
      const auths = store.getAllObjects()
        .filter((o) => o.type === 'source_authorization'
          && (includeRevoked || o.consent_state !== 'revoked'));
      for (const auth of auths) {
        const evidence = store.getAllObjects()
          .find((o) => o.type === 'source_evidence' && o.source_id === auth.source_id);
        const sessionRec = sessionSources.get(auth.source_id);
        const consentState = auth.consent_state === 'revoked' ? 'revoked' : 'granted';
        const connectionState = auth.connection_state === 'disabled' ? 'disabled' : 'active';
        const cleanupState = auth.cleanup && auth.cleanup.state ? auth.cleanup.state : 'none';
        // status 是界面唯一展示口径：撤销 > 停用 > 正常，与三态正交表一致。
        const status = consentState === 'revoked'
          ? 'revoked'
          : (connectionState === 'disabled' ? 'disabled' : 'active');
        sources.push({
          sourceId: auth.source_id,
          accountId: auth.account_id,
          scopes: auth.scopes,
          displayName: auth.display_name,
          version: auth.content_version,
          itemCount: evidence ? evidence.event_count : (sessionRec ? sessionRec.items.length : 0),
          readAt: evidence ? evidence.updated_at : (sessionRec ? sessionRec.readAt : null),
          // P12 读回字段：界面与回执分清停用连接 / 撤销授权 / 擦除清理。
          status,
          consentState,
          connectionState,
          cleanupState,
          purpose: auth.purpose || '',
        });
      }
    }
    return { ok: true, sources };
  });

  /* ── M4 收口 §1：日程视图专用授权读取通道（冷重启读回）──────────────────
     通用会话投影已排除来源对象；界面要在冷重启后仍显示已授权来源的实际条目与
     时间约束，必须走这条**主进程鉴权**通道：只返回 consent_state==='granted'
     来源的规范化最小条目（title/start/end/all_day/counted），绝不下发整份 ICS、
     路径或未授权来源的任何内容。撤销后（consent_state!=='granted'）即从本通道
     消失 → 实现「撤销后即时停读」。 */
  ipcMain.handle('gp:data:source-schedule', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // 评审 P0（D1 storage gate）：未迁移会话里没有持久化来源，空清单直接返回。
    if (!STORAGE_SESSION.fileWritable) return { ok: true, sources: [] };
    const store = getDataStorage();
    const sources = [];
    if (store) {
      const auths = store.getAllObjects()
        .filter((o) => o.type === 'source_authorization'
          && o.consent_state === 'granted'
          && o.connection_state !== 'disabled');
      for (const auth of auths) {
        const evidence = store.getAllObjects()
          .find((o) => o.type === 'source_evidence' && o.source_id === auth.source_id);
        if (!evidence) continue;
        // 从规范化条目重组出与 ics-read 相同形状的条目视图（复用界面渲染），
        // 不携带整份 ICS、绝对路径或任何未授权来源的内容。
        const items = (evidence.entries || []).map((en, idx) => ({
          itemId: en.uid || (auth.source_id + ':item:' + idx),
          sourceId: auth.source_id,
          kind: 'calendar_event',
          title: en.title,
          start: en.start,
          end: en.end,
          allDay: !!en.all_day,
          // P12：把持久化的可解释标记如实读回（旧档缺字段时按 unsupported_reason 推断）。
          interpretable: typeof en.interpretable === 'boolean'
            ? en.interpretable
            : (en.unsupported_reason == null),
          counted: !!en.counted,
          unsupportedReason: en.unsupported_reason ?? null,
          provenance: { fileName: evidence.display_name, sourceMark: evidence.display_name },
        }));
        sources.push({
          sourceId: auth.source_id,
          displayName: evidence.display_name,
          version: auth.content_version,
          scopes: auth.scopes,
          items,
        });
      }
      // 会话级来源（inline_only 尚未落盘）同样由用户显式导入授权；只要它仍在
      // 本次进程内存里，就应能供时间规划读取。撤销会 forgetSessionSource，因此
      // 这里不会把已撤销来源重新暴露出来。条目仍只给最小日程字段。
      // 停用（connection_state=disabled）必须先于会话记录判定：停用的来源在
      // 持久化分支已被过滤，若这里再按 sessionSources 补回，就成了「停用了却还在读」。
      const ineligible = new Set(store.getAllObjects()
        .filter((o) => o.type === 'source_authorization'
          && (o.consent_state !== 'granted' || o.connection_state === 'disabled'))
        .map((o) => o.source_id));
      const seenSources = new Set(sources.map((s) => s.sourceId));
      for (const rec of sessionSources.values()) {
        const sourceId = rec && rec.descriptor ? rec.descriptor.sourceId : null;
        if (!sourceId || seenSources.has(sourceId) || ineligible.has(sourceId)) continue;
        const items = (Array.isArray(rec.items) ? rec.items : []).map((it, idx) => ({
          itemId: it.itemId || (sourceId + ':session:' + idx),
          sourceId,
          kind: 'calendar_event',
          title: it.title || '',
          start: it.start,
          end: it.end == null ? null : it.end,
          allDay: !!it.allDay,
          interpretable: it.unsupportedReason == null,
          counted: it.counted !== false,
          unsupportedReason: it.unsupportedReason ?? null,
          provenance: { fileName: rec.descriptor.displayName, sourceMark: rec.descriptor.displayName },
        }));
        sources.push({
          sourceId,
          displayName: rec.descriptor.displayName,
          version: rec.descriptor.version,
          scopes: rec.descriptor.scopes || [],
          items,
        });
      }
    }
    return { ok: true, sources };
  });

  /* ── M4 来源闭环步 1.2：来源原文 → 带出处的原子知识点（只读，零写入）──────
      知识点在读取时从已落盘的来源正文派生，不落盘、不进新桶、不改擦除契约。
      只给摘要 + 出处（文件名/行号/字符偏移/段落序号/原文摘录），不下发路径。
      同源任务候选引用来自既有大纲候选投影；同源关系在投影里显式记录，
      依据是「同一份来源材料」，不用行号邻近冒充派生关系。 */
  ipcMain.handle('gp:data:source-knowledge', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try {
      if (!STORAGE_SESSION.fileWritable) return { ok: true, chains: [] };
      const bundle = require('./vendor/kernel-main.cjs');
      const store = getDataStorage();
      const objects = typeof store.getAllObjects === 'function' ? store.getAllObjects() : [];
      const records = typeof store.getProposalRecords === 'function' ? store.getProposalRecords() : [];
      const projected = bundle.projectSyllabusCandidates(records, objects);
      const candsByDoc = new Map();
      for (const c of projected) {
        const key = String(c.sourceDocumentId || '');
        if (!key || typeof c.candidateId !== 'string' || !c.candidateId) continue;
        const list = candsByDoc.get(key) || [];
        list.push({
          candidateId: c.candidateId,
          title: String(c.title || ''),
          lineNumber: typeof c.lineNumber === 'number' ? c.lineNumber : 0,
        });
        candsByDoc.set(key, list);
      }
      return { ok: true, chains: bundle.projectKnowledgeChains(objects, candsByDoc) };
    } catch {
      return { ok: false, code: 'ERR_KNOWLEDGE_READ_FAILED', message: '读取来源知识点失败，请重试。' };
    }
  });

  /* ── M4 首片 hardening：课程大纲 → 可确认的行动候选 ────────────────────────
      三阶段：选择预览（零写入）→ 明确保存来源并生成候选（落盘）→ 确认行动。
      纪律：通道名不含 import/erasure/canvas 字面；选文件只授权读这一份来源；
      确认前不生成 Action、不写日历、不触发提醒；所有落盘走 commitDomain 单事务。 */

  // M4 步 4A：K1 知识候选预览——只读，零写入。从已导入的来源文档（K0）确定性提取
  // 原子知识候选，绑定来源 digest/行号/字符偏移/excerpt；用户逐条挑选后才走
  // ProposeKnowledgeUnit 落 ProposalRecord（确认前绝不进入对象桶）。
  ipcMain.handle('gp:data:knowledge-preview', (e, payload) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    // 评审 P0（D1 storage gate）：未迁移会话没有可读文档，别为预览构造业务存储。
    if (!STORAGE_SESSION.fileWritable) {
      return { ok: false, code: 'ERR_NOT_MIGRATED', message: '知识候选提取仅在迁移完成后可用' };
    }
    try {
      const documentId = String(payload?.document_id ?? '');
      if (!documentId) return { ok: false, code: 'ERR_PAYLOAD', message: '缺少来源文档。' };
      const bundle = require('./vendor/kernel-main.cjs');
      const store = getDataStorage();
      const doc = typeof store.getObject === 'function' ? store.getObject(documentId) : null;
      if (!doc || doc.type !== 'document') {
        return { ok: false, code: 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', message: '来源文档不存在或已失效。' };
      }
      if (doc.status !== 'active') {
        return { ok: false, code: 'ERR_KNOWLEDGE_SOURCE_UNAVAILABLE', message: '来源文档已失效，不能提取知识候选。' };
      }
      const content = String(doc.content ?? '');
      // 4A 封板收尾 A1：预览必须绑定当前正文版本。当前正文 SHA-256 是唯一活体判据；
      // 导入时登记的 metadata 摘要若与当前正文不一致，说明来源已改版——旧候选必然
      // 无法通过确认门，这里直接返回稳定版本漂移错误，不展示一批注定失败的候选。
      const currentDigest = bundle.sha256Text(content);
      const meta = (doc.metadata && typeof doc.metadata === 'object') ? doc.metadata : {};
      const registeredDigest = typeof meta.source_digest === 'string' ? meta.source_digest : '';
      if (registeredDigest && registeredDigest !== currentDigest) {
        return { ok: false, code: 'ERR_KNOWLEDGE_SOURCE_DRIFT', message: '来源文档已改版，请重新导入后再提取知识候选。' };
      }
      const digest = currentDigest;
      const points = bundle.extractKnowledgePoints(
        content,
        digest,
        documentId,
        String(doc.filename ?? doc.title ?? '来源'),
        doc.structure ?? null,
        true,
      );
      return { ok: true, document_id: documentId, source_digest: digest, points };
    } catch {
      return { ok: false, code: 'ERR_KNOWLEDGE_READ_FAILED', message: '提取知识候选失败，请重试。' };
    }
  });

  // 阶段一：选择并预览——只读，不落盘。返回候选摘要供用户审视。
  ipcMain.handle('gp:data:syllabus-preview', async (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const win = BrowserWindow.fromWebContents(e.sender);
    const res = await dialog.showOpenDialog(win || undefined, {
      title: '选择安排表（纯文本）',
      filters: [{ name: '纯文本文件', extensions: ['md', 'markdown', 'txt', 'text'] }],
      properties: ['openFile'],
    });
    // 取消选择：零写入，连权威存储都不构造。
    if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
      return { ok: true, canceled: true };
    }
    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const source = readSyllabusSourceFile(res.filePaths[0]);
        if (!source.ok) return source;
        const plan = bundle.buildSyllabusImportPlan({
          fileName: source.fileName,
          format: source.format,
          text: source.text,
          fileSize: source.rawBytes.length,
          importedAt: new Date().toISOString(),
        });
        if (!plan.ok) {
          return { ok: false, code: plan.code, message: SYLLABUS_MESSAGES[plan.code] || plan.code };
        }
        // 暂存预览状态到一次性预览存储：persist 必须携带该 preview_id 才能落盘。
        // 绑定窗口 + 目标库 + 当前库版本；正文摘要只识别内容一致性，不作授权凭据。
        const previewStore = getDataStorage();
        const previewId = importPreviewStore.put({
          kind: 'syllabus',
          webContentsId: e.sender && typeof e.sender.id === 'number' ? e.sender.id : null,
          targetIdentity: currentTargetIdentity(),
          libraryGeneration: previewStore ? previewStore.getGeneration() : null,
          source,
          plan,
        });
        // 预览零写入：只返回候选摘要 + 一次性 preview_id，不 commitDomain。
        return {
          ok: true,
          canceled: false,
          previewId,
          fileName: source.fileName,
          sourceDigest: plan.sourceDigest,
          candidateCount: plan.candidates.length,
          candidates: plan.candidates,
        };
      } catch (err) {
        return syllabusErrorEnvelope(err);
      }
    });
  });

  // 阶段一（renderer 已解析版）：同一个预览出口，入参是**文本**而不是路径。
  // 动机：docx/pdf/xlsx 的解析器（mammoth/pdfjs/xlsx）只在 renderer 里，主进程不引这些包；
  // 但大纲提取必须留在主进程（它是 commitDomain 的唯一写者）。于是把「已解码的文本」送进来。
  // 边界：只传 {fileName, format, text}，不传路径；fileName 仅作展示且必须 basename 净化；
  // 一次性 previewId 的绑定与消费规则与路径版完全一致（persist 侧零改动）。
  ipcMain.handle('gp:data:syllabus-preview-from-text', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const args = arg && typeof arg === 'object' ? arg : {};
    const rawText = typeof args.text === 'string' ? args.text : '';
    const rawFormat = typeof args.format === 'string' ? args.format.trim().toLowerCase().replace(/^\./, '') : '';
    // 文件名只做展示：剥掉任何目录成分与残留控制字符，绝不把它当路径使用。
    const rawName = typeof args.fileName === 'string' ? args.fileName : '';
    const fileName = path.basename(rawName.replace(/[\u0000-\u001f]/g, '')).slice(0, 260) || '未命名安排表';
    const format = rawFormat || 'txt';

    if (!SYLLABUS_FORMAT_WHITELIST.has(format)) {
      return { ok: false, code: 'ERR_SYLLABUS_FORMAT_UNSUPPORTED', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_FORMAT_UNSUPPORTED };
    }
    if (!rawText.trim()) {
      return { ok: false, code: 'ERR_SYLLABUS_EMPTY', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_EMPTY };
    }
    // 与路径版同口径的大小门：按 UTF-8 字节数核对，而不是 JS 字符数——
    // 中文在 UTF-8 下 3 字节/字，用 length 判会放过三倍体量的文本。
    if (Buffer.byteLength(rawText, 'utf8') > IMPORT_MAX_BYTES) {
      return { ok: false, code: 'ERR_SYLLABUS_FILE_TOO_LARGE', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_FILE_TOO_LARGE };
    }

    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const plan = bundle.buildSyllabusImportPlan({
          fileName,
          format,
          text: rawText,
          fileSize: Buffer.byteLength(rawText, 'utf8'),
          importedAt: new Date().toISOString(),
        });
        if (!plan.ok) {
          return { ok: false, code: plan.code, message: SYLLABUS_MESSAGES[plan.code] || plan.code };
        }
        const previewStore = getDataStorage();
        const previewId = importPreviewStore.put({
          kind: 'syllabus',
          webContentsId: e.sender && typeof e.sender.id === 'number' ? e.sender.id : null,
          targetIdentity: currentTargetIdentity(),
          libraryGeneration: previewStore ? previewStore.getGeneration() : null,
          // source 在这里只有元数据意义（没有真实字节可留），persist 侧只读 plan。
          source: { fileName, format, rawBytes: null, text: null },
          plan,
        });
        return {
          ok: true,
          canceled: false,
          previewId,
          fileName,
          sourceDigest: plan.sourceDigest,
          candidateCount: plan.candidates.length,
          candidates: plan.candidates,
        };
      } catch (err) {
        return syllabusErrorEnvelope(err);
      }
    });
  });

  // 阶段二：明确保存来源并生成候选——用户确认后落盘，commitDomain 单事务。
  // 授权凭据是一次性 preview_id（绑定窗口/目标库/库版本）；sourceDigest 只做内容一致性核对。
  ipcMain.handle('gp:data:syllabus-persist', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const args = arg && typeof arg === 'object' ? arg : {};
    const previewId = typeof args.previewId === 'string' ? args.previewId : '';
    const sourceDigest = typeof args.sourceDigest === 'string' ? args.sourceDigest : null;
    if (!previewId || !sourceDigest) {
      return { ok: false, code: 'ERR_SYLLABUS_PREVIEW_INVALID', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_PREVIEW_INVALID };
    }
    // 取凭据、校验、提交、消费全部放在同一串行任务内：排队期间预览可能
    // 过期、被作废或窗口关闭，任何在入队前取出的记录都会失效。
    return enqueue(() => {
      try {
        // 一次性预览凭据：取不到即已过期、不存在或已被消费。
        const rec = importPreviewStore.get(previewId);
        if (!rec || rec.kind !== 'syllabus') {
          return { ok: false, code: 'ERR_SYLLABUS_PREVIEW_INVALID', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_PREVIEW_INVALID };
        }
        // 绑定窗口：其他窗口/发送方不能拿这条预览落盘。
        if (!e.sender || typeof rec.webContentsId !== 'number' || rec.webContentsId !== e.sender.id) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: 'ERR_SYLLABUS_PREVIEW_WRONG_WINDOW', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_PREVIEW_WRONG_WINDOW };
        }
        // 绑定目标库：切换 userData / 存储模式后旧预览一律失效。
        const identity = currentTargetIdentity();
        if (JSON.stringify(identity) !== JSON.stringify(rec.targetIdentity)) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: 'ERR_SYLLABUS_TARGET_CHANGED', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_TARGET_CHANGED };
        }
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const store = getDataStorage();
        // 绑定库版本：预览之后库发生过任何提交（含擦除收敛），旧预览一律失效。
        if (rec.libraryGeneration !== null && rec.libraryGeneration !== undefined
          && store.getGeneration() !== rec.libraryGeneration) {
          importPreviewStore.revoke(previewId);
          return { ok: false, code: 'ERR_SYLLABUS_STALE_PREVIEW', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_STALE_PREVIEW };
        }
        const plan = rec.plan;
        if (!plan || !plan.ok || plan.sourceDigest !== sourceDigest) {
          return { ok: false, code: 'ERR_SYLLABUS_SOURCE_INVALID', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_SOURCE_INVALID };
        }
        const bundle = require('./vendor/kernel-main.cjs');
        const commit = store.commitDomain({
          command: plan.command,
          idempotencyKey: plan.idempotencyKey,
          fingerprint: plan.fingerprint,
          upsertObjects: [plan.document],
          appendEvents: plan.events,
          proposalRecords: plan.proposalRecords,
        });
        // 落盘成功：一次性消费预览凭据，防重复 persist。
        importPreviewStore.consume(previewId);
        return {
          ok: true,
          sourceDigest: plan.sourceDigest,
          candidateCount: plan.candidates.length,
          appliedObjects: (commit.objects || []).length,
          appliedEvents: (commit.events || []).length,
        };
      } catch (err) {
        return syllabusErrorEnvelope(err);
      }
    });
  });

  // 只读投影：不下发原文全文/路径/内部对象，只给摘要 + 可回查出处。
  ipcMain.handle('gp:data:syllabus-candidates', (e) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    try {
      if (!STORAGE_SESSION.fileWritable) return { ok: true, candidates: [] };
      const bundle = require('./vendor/kernel-main.cjs');
      const store = getDataStorage();
      const records = typeof store.getProposalRecords === 'function' ? store.getProposalRecords() : [];
      const documents = typeof store.getAllObjects === 'function' ? store.getAllObjects() : [];
      return { ok: true, candidates: bundle.projectSyllabusCandidates(records, documents) };
    } catch (err) {
      return syllabusErrorEnvelope(err);
    }
  });

  // 阶段三：确认一条候选——renderer 只下发不透明 candidateId；来源失效/版本变更一律拒绝落 Action。
  ipcMain.handle('gp:data:syllabus-confirm', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const candidateId = arg && typeof arg === 'object' ? arg.candidateId : null;
    if (typeof candidateId !== 'string' || !SYLLABUS_UUID_RE.test(candidateId)) {
      return { ok: false, code: 'ERR_SYLLABUS_CANDIDATE_MISSING', message: SYLLABUS_MESSAGES.ERR_SYLLABUS_CANDIDATE_MISSING };
    }
    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const record = store.getProposalRecord(candidateId);
        const docId = record && record.triggered_by ? record.triggered_by : null;
        const document = docId && typeof store.getObject === 'function' ? store.getObject(docId) : null;
        const plan = bundle.buildSyllabusConfirmPlan(record, document, new Date().toISOString());
        if (!plan.ok) {
          return { ok: false, code: plan.code, message: SYLLABUS_MESSAGES[plan.code] || plan.code };
        }
        if (plan.alreadyConfirmed) {
          return { ok: true, alreadyConfirmed: true, actionId: null, appliedObjects: 0 };
        }
        const commit = store.commitDomain({
          command: plan.command,
          idempotencyKey: plan.idempotencyKey,
          fingerprint: plan.fingerprint,
          upsertObjects: [plan.action],
          appendEvents: plan.events,
          proposalRecords: plan.proposalRecords,
        });
        return {
          ok: true,
          alreadyConfirmed: false,
          actionId: plan.action.id,
          appliedObjects: (commit.objects || []).length,
        };
      } catch (err) {
        return syllabusErrorEnvelope(err);
      }
    });
  });

  // ── S4：对话附件落库（附件必落 document 对象 + 一条 context_input 指路）───────────
  // 边界：
  // - renderer 只下发已解码的纯文本 + 文件名 + 归属 scope；不下发路径、不下发明文摘要。
  // - document 用内容摘要派生确定性 id（同一份文件重复附加 = 同一个 document，不重复入库）。
  // - context_input 正文只放「文件名 + 前 200 字」，全文留在 document.content（可回溯/可擦除/可检索）。
  // - 幂等键只带 docId + scope，不带原始摘要（擦除后命令键以墓碑长期留在 storage-meta，不能泄露内容摘要）。
  ipcMain.handle('gp:data:attach-persist', (e, arg) => {
    if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
    const a = arg && typeof arg === 'object' ? arg : {};
    // 数据空间门：fail-closed，renderer 必须显式声明 local（缺失即拒）。
    const scopeCheck = checkScopePermission(e, { scope: a.scope });
    if (!scopeCheck.ok) {
      return { ok: false, code: 'ERR_ATTACH_SCOPE_INVALID', message: ATTACH_MESSAGES.ERR_ATTACH_SCOPE_INVALID };
    }
    const rawName = typeof a.fileName === 'string' ? a.fileName : '';
    const rawFormat = typeof a.format === 'string' ? a.format : 'txt';
    const rawText = typeof a.text === 'string' ? a.text : '';
    const rawScope = typeof a.scopeRef === 'string' ? a.scopeRef : '';
    const fileName = normalizeAttachFileName(rawName);
    if (!rawText.trim()) {
      return { ok: false, code: 'ERR_ATTACH_EMPTY', message: ATTACH_MESSAGES.ERR_ATTACH_EMPTY };
    }
    if (Buffer.byteLength(rawText, 'utf8') > IMPORT_MAX_BYTES) {
      return { ok: false, code: 'ERR_ATTACH_TOO_LARGE', message: ATTACH_MESSAGES.ERR_ATTACH_TOO_LARGE };
    }
    // 归属：全局工作区，或某条对话线程；其余一律拒绝（不猜、不兜底到全局）。
    if (!isValidAttachScope(rawScope)) {
      return { ok: false, code: 'ERR_ATTACH_SCOPE_INVALID', message: ATTACH_MESSAGES.ERR_ATTACH_SCOPE_INVALID };
    }
    return enqueue(() => {
      try {
        requireFileWritable();
        assertErasureIdleForBusiness();
        assertNotInMigrationMaintenance();
        const bundle = require('./vendor/kernel-main.cjs');
        const store = getDataStorage();
        const now = new Date().toISOString();
        const text = rawText;
        const format = normalizeAttachFormat(rawFormat);

        // 计划生成是纯函数（electron/lib/attach-plan.cjs），可离线校验，主进程只负责门控与落盘。
        const plan = buildAttachPlan({ bundle, store, fileName, format, text, scopeRef: rawScope, now });
        if (plan.reused) {
          return {
            ok: true,
            reused: true,
            documentId: plan.documentId,
            contextId: plan.contextId,
            fileName: plan.fileName,
            chars: plan.chars,
            excerpt: plan.excerpt,
          };
        }

        store.commitDomain({
          command: 'AttachDocument',
          idempotencyKey: plan.idempotencyKey,
          fingerprint: plan.fingerprint,
          upsertObjects: plan.objects,
          appendEvents: plan.events,
        });

        return {
          ok: true,
          reused: false,
          documentId: plan.documentId,
          contextId: plan.contextId,
          fileName: plan.fileName,
          chars: plan.chars,
          excerpt: plan.excerpt,
        };
      } catch (err) {
        return attachErrorEnvelope(err);
      }
    });
  });

}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 960,
    minHeight: 640,
    title: '成长合伙人',
    icon: process.platform === 'win32' ? path.join(__dirname, 'brand', 'timering.ico') : undefined,
    backgroundColor: '#F7F2E8',
    show: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  // 外部链接用系统浏览器打开
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  // 加载失败时打印错误
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[Electron] 加载失败: ${code} ${desc} (${url})`);
  });

  mainWindow.webContents.on('console-message', (_e, { level, message }) => {
    if (level >= 2) console.log(`[Renderer] ${message}`);
  });

  if (isDev) {
    console.log('[Electron] 开发模式，加载 http://localhost:5173');
    mainWindow.loadURL('http://localhost:5173');
  } else {
    const indexPath = path.join(__dirname, '..', 'apps', 'web', 'dist', 'index.html');
    console.log('[Electron] 生产模式，加载', indexPath);
    mainWindow.loadFile(indexPath);
  }

  // D4-1：窗口关闭 ⇒ 该窗口发起的导入预览全部作废（跨窗口不复用）。
  // 用 webContents id 绑定而不是"全部清空"，避免多窗口场景下误伤另一窗口的有效预览。
  const previewWcId = mainWindow.webContents.id;
  // M6A A2 closeout P0-2：窗口/webContents 销毁 ⇒ 取消该窗口在跑 AgentRun、
  // 撤销未消费票据（broker.closeWindow）并遗忘受信会话（P1-1）。
  const destroyAgentRunForWindow = () => {
    try {
      const { getAgentRunBroker, forgetTrustedSession } = require('./lib/agent/agent-run-runtime.cjs');
      getAgentRunBroker(getDataStorage).closeWindow(previewWcId);
      forgetTrustedSession(previewWcId);
    } catch { /* Broker 未启用或装配失败时无需收敛 */ }
  };
  mainWindow.webContents.on('destroyed', destroyAgentRunForWindow);
  mainWindow.on('closed', () => {
    revokeImportPreviewsForWindow(previewWcId);
    destroyAgentRunForWindow();
    mainWindow = null;
  });
}

// ── 备份与恢复（B 包·数据主权）────────────────────────────────────────────
// 只打包 growth-data 明文 JSON 与本机覆盖层键值；逐文件 sha256 校验，恢复前整目录改名留底。
// 恢复成功只返回 restart_required，由 renderer 明确提示并等待用户手动重启；不静默覆盖。
const BACKUP_SCHEMA = 'gp-backup-v1';

function listGrowthDataFiles(rootDir) {
  const out = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        const buf = fs.readFileSync(full);
        out.push({ path: rel, sha256: crypto.createHash('sha256').update(buf).digest('hex'), text: buf.toString('utf8') });
      }
    }
  };
  walk(rootDir);
  return out;
}

function sanitizeRendererStorage(input) {
  return sanitizeOverlay(input).values;
}

function backupInspectionView(token, filePath, bundle, files, rawBytes) {
  const overlay = sanitizeOverlay(bundle.renderer_storage);
  return {
    token,
    file_name: path.basename(filePath),
    created_at: bundle.created_at || null,
    app_version: bundle.app_version || null,
    file_count: files.length,
    bundle_bytes: rawBytes,
    plaintext: true,
    overlay: overlaySummary(overlay.values),
    overlay_dropped: overlay.dropped.map((d) => d.key + '（' + d.reason + '）'),
    excluded: BACKUP_EXCLUDED,
    affected: '正式档案 growth-data（' + files.length + ' 个文件）与本机受管设置（' + Object.keys(overlay.values).length + ' 项）。恢复后当前档案会整目录留底到 growth-data.before-restore-*。',
    missing: '密钥（gp-keys.bin）、旧版会话缓存、运行期台账不在备份里；这些不会被恢复，也不会被删除。',
  };
}

ipcMain.handle('gp:data:backup-export', async (e, arg) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  const win = BrowserWindow.fromWebContents(e.sender);
  const stamp = new Date().toISOString().slice(0, 10);
  const res = await dialog.showSaveDialog(win || undefined, {
    title: '导出成长合伙人备份',
    defaultPath: '成长合伙人备份-' + stamp + '.gpbackup.json',
    filters: [{ name: '成长合伙人备份', extensions: ['json'] }],
  });
  if (res.canceled || !res.filePath) return { ok: true, canceled: true };
  return enqueue(() => {
    try {
      requireFileWritable();
      assertErasureIdleForBusiness();
      assertNotInMigrationMaintenance();
      const dir = path.join(app.getPath('userData'), 'growth-data');
      const files = listGrowthDataFiles(dir);
      const overlay = sanitizeOverlay(arg && arg.rendererStorage);
      const bundle = {
        schema: BACKUP_SCHEMA,
        created_at: new Date().toISOString(),
        app_version: app.getVersion(),
        growth_data_files: files,
        renderer_storage: overlay.values,
        overlay_manifest: overlaySummary(overlay.values),
        excluded: BACKUP_EXCLUDED,
      };
      const text = JSON.stringify(bundle);
      backupFs('write-external', { target: res.filePath, text });
      return {
        ok: true,
        path: res.filePath,
        file_count: files.length,
        bytes: Buffer.byteLength(text, 'utf8'),
        renderer_keys: Object.keys(overlay.values).length,
        overlay: bundle.overlay_manifest,
        excluded: BACKUP_EXCLUDED,
      };
    } catch (err) {
      return { ok: false, code: 'ERR_BACKUP_EXPORT', message: '导出没有完成：' + String((err && err.message) || err) };
    }
  });
});

// 只读预检：选文件 + 逐文件 sha256 + 覆盖层清单。零写入（不产生 pending、不改业务值）。
ipcMain.handle('gp:data:backup-inspect', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  const win = BrowserWindow.fromWebContents(e.sender);
  const res = await dialog.showOpenDialog(win || undefined, {
    title: '选择成长合伙人备份文件（只读预检）',
    filters: [{ name: '成长合伙人备份', extensions: ['json'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !Array.isArray(res.filePaths) || res.filePaths.length === 0) {
    return { ok: true, canceled: true };
  }
  const filePath = res.filePaths[0];
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    let bundle = null;
    try { bundle = JSON.parse(raw); } catch (_) { bundle = null; }
    if (!bundle || bundle.schema !== BACKUP_SCHEMA || !Array.isArray(bundle.growth_data_files)) {
      return { ok: false, code: 'ERR_BACKUP_FORMAT', message: '这不是可识别的成长合伙人备份文件。' };
    }
    const files = [];
    for (const item of bundle.growth_data_files) {
      if (!item || typeof item.path !== 'string' || typeof item.text !== 'string' || typeof item.sha256 !== 'string') {
        return { ok: false, code: 'ERR_BACKUP_FORMAT', message: '备份里有条目缺字段，已停止预检。' };
      }
      const rel = item.path.replace(/\\/g, '/');
      if (rel.startsWith('/') || rel.includes('..') || rel.includes(':')) {
        return { ok: false, code: 'ERR_BACKUP_FORMAT', message: '备份里有不安全的路径，已停止预检。' };
      }
      const digest = crypto.createHash('sha256').update(Buffer.from(item.text, 'utf8')).digest('hex');
      if (digest !== item.sha256) {
        return { ok: false, code: 'ERR_BACKUP_CORRUPT', message: '备份文件校验不通过（' + rel + '），可能已损坏或被改过。' };
      }
      files.push({ path: rel, text: item.text, sha256: item.sha256 });
    }
    const token = crypto.randomUUID();
    for (const [id, entry] of backupInspections) {
      if (Date.now() - entry.at > BACKUP_INSPECTION_TTL_MS) backupInspections.delete(id);
    }
    while (backupInspections.size >= 3) backupInspections.delete(backupInspections.keys().next().value);
    backupInspections.set(token, { at: Date.now(), filePath, bundle, files, rawBytes: Buffer.byteLength(raw, 'utf8') });
    return { ok: true, inspection: backupInspectionView(token, filePath, bundle, files, Buffer.byteLength(raw, 'utf8')) };
  } catch (err) {
    return { ok: false, code: 'ERR_BACKUP_INSPECT', message: '预检没有完成：' + String((err && err.message) || err) };
  }
});

// 明确确认后才落 pending：把正式档案与覆盖层一起写入待恢复文件，仍不改任何业务值。
ipcMain.handle('gp:data:backup-commit', async (e, arg) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  const token = arg && typeof arg.token === 'string' ? arg.token : '';
  const entry = backupInspections.get(token);
  if (!entry || Date.now() - entry.at > BACKUP_INSPECTION_TTL_MS) {
    backupInspections.delete(token);
    return { ok: false, code: 'ERR_BACKUP_INSPECTION_EXPIRED', message: '预检已过期，请重新选择备份文件。' };
  }
  return enqueue(() => {
    try {
      requireFileWritable();
      assertErasureIdleForBusiness();
      assertNotInMigrationMaintenance();
      const bad = verifyBackupFiles(entry.files);
      if (bad) return { ok: false, code: 'ERR_BACKUP_CORRUPT', message: '备份文件在确认前发生了变化（' + bad + '），已停止恢复。' };
      const overlay = sanitizeOverlay(entry.bundle.renderer_storage);
      const previous = sanitizeOverlay(arg && arg.currentRendererStorage);
      const staged = {
        schema: 'gp-backup-v1-staged',
        created_at: entry.bundle.created_at || null,
        staged_at: new Date().toISOString(),
        growth_data_files: entry.files,
        renderer_storage: overlay.values,
        previous_renderer_storage: previous.values,
        overlay_manifest: overlaySummary(overlay.values),
      };
      const pendingPath = path.join(app.getPath('userData'), PENDING_RESTORE_FILE);
      backupFs('stage', { target: pendingPath, text: JSON.stringify(staged) });
      backupInspections.delete(token);
      return {
        ok: true,
        staged: true,
        restart_required: true,
        restored_files: entry.files.length,
        overlay: staged.overlay_manifest,
        overlay_dropped: overlay.dropped.map((d) => d.key + '（' + d.reason + '）'),
        created_at: staged.created_at,
      };
    } catch (err) {
      return { ok: false, code: 'ERR_BACKUP_COMMIT', message: '恢复没有完成：' + String((err && err.message) || err) };
    }
  });
});

ipcMain.handle('gp:data:backup-cancel', async (e, arg) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  backupInspections.delete(arg && arg.token);
  return { ok: true };
});

ipcMain.handle('gp:data:backup-restore-result', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  try {
    const p = path.join(app.getPath('userData'), LAST_RESTORE_FILE);
    if (!fs.existsSync(p)) return { ok: true, result: null };
    return { ok: true, result: JSON.parse(fs.readFileSync(p, 'utf8')) };
  } catch (_) {
    return { ok: true, result: null };
  }
});

/* ─────────────────────────────────────────────────────────────────────────────
 * TimeRing MCP：只读 timering_today
 *
 * 产品边界（卡 01）：
 *  - 只回答桌面「当前本地日」，工具无任何调用者参数；
 *  - 数据由渲染端从正式读通道（行动投影 + loadActionPlans）取，只把**已授权**
 *    条目的排期字段推到主进程内存；主进程不解析 localStorage、不整目录读档案；
 *  - 凭据（配对令牌）用 safeStorage 加密后写 gp-mcp-pairing.json，明文只在启用/
 *    轮换的那一次返回给界面，不写日志、不进 URL、不进模型上下文；
 *  - 默认关闭、只绑 127.0.0.1；重启默认关闭并清空本机共享选择（渲染端负责）；
 *  - 查询只在内存里算，不建行动/草稿/运行/计划。
 * ──────────────────────────────────────────────────────────────────────────── */
const { createTimeringMcpServer } = require('./lib/mcp/server.cjs');
const {
  MAX_CONNECTIONS,
  TOOL_CATALOG,
  TOOL_NAMES,
  DRAFT_TOOL_NAME,
  PRESETS,
  DEFAULT_PRESET,
  toolByName,
  cleanName,
  cleanToolList,
  cleanScopeIds,
  cleanExpiry,
  newConnection,
  connectionPublicView,
  authorizationStatus,
  presetOf,
  applyPreset,
  parseConnectionFile,
  serializeConnectionFile,
} = require('./lib/mcp/connections.cjs');

const MCP_PAIRING_FILE = 'gp-mcp-pairing.json';
const MCP_DEFAULT_PORT = 8787;
const MCP_MAX_PLANS = 200;
const MCP_PRIMARY_ID = 'primary';

const mcpRuntime = {
  // 全局开关：server 是否在跑。任一连接被暂停不等于全局停。
  enabled: false,
  server: null,
  endpoint: null,
  port: null,
  tokenProtected: false,
  // 连接表：每条连接 = 独立凭据 + 独立工具授权 + 独立对象范围 + 独立快照 + 独立最近访问。
  connections: [],
  lastError: null,
  // 兼容旧视图字段（指向 primary 连接）
  token: null,
  snapshot: null,
  rendererReady: false,
  scopeUnsafe: false,
  lastAccessAt: null,
  lastQueryAt: null,
  // 待确认草稿提案（内存队列；按 `${connId}:${request_key}` 去重）
  proposals: new Map(),
};

function mcpPairingPath() {
  return path.join(app.getPath('userData'), MCP_PAIRING_FILE);
}

/**
 * 配对凭据的唯一写/读/删原语。目标只有 userData/gp-mcp-pairing.json，
 * 内容是 safeStorage 密文，不写 growth-data、不写日志。
 * 已在 persistence-write-classifier 的 PRIMITIVE_WRAPPERS 登记（按函数豁免）。
 */
function mcpPairingFs(op, args) {
  const file = mcpPairingPath();
  try {
    if (op === 'read') {
      if (!fs.existsSync(file)) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    if (op === 'write') {
      const body = JSON.stringify(args && args.value ? args.value : {}, null, 2);
      fs.writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 });
      return true;
    }
    if (op === 'remove') {
      if (fs.existsSync(file)) fs.unlinkSync(file);
      return true;
    }
    return false;
  } catch (_) {
    return op === 'read' ? null : false;
  }
}

function mcpDecryptToken(tokenEnc) {
  if (typeof tokenEnc !== 'string' || !tokenEnc) return null;
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.decryptString(Buffer.from(tokenEnc, 'base64'));
  } catch (_) {
    return null;
  }
}

function mcpEncryptToken(token) {
  if (typeof token !== 'string' || !token) return null;
  try {
    if (!safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.encryptString(token).toString('base64');
  } catch (_) {
    return null;
  }
}

/** 从磁盘读连接表（v2 连接数组 / v1 旧配对迁移成一条 legacy 连接）。 */
function mcpLoadConnections() {
  const raw = mcpPairingFs('read');
  if (!raw) return { connections: [], port: null, migrated: false };
  return parseConnectionFile(raw, mcpDecryptToken);
}

/** 落盘：只写 long_term 的连接（令牌走 safeStorage 密文），没有可持久化的就删文件。 */
function mcpPersistConnections() {
  const value = serializeConnectionFile(
    mcpRuntime.connections,
    mcpRuntime.port || MCP_DEFAULT_PORT,
    mcpEncryptToken,
  );
  if (!value) {
    mcpPairingFs('remove');
    return false;
  }
  return mcpPairingFs('write', { value });
}

function mcpEnsureLoaded() {
  if (mcpRuntime.loaded) return;
  mcpRuntime.loaded = true;
  const loaded = mcpLoadConnections();
  mcpRuntime.connections = loaded.connections || [];
  if (loaded.migrated && mcpRuntime.connections.length) {
    // 旧单配对迁移成一条可重命名连接：只保留 timering_today、范围沿用当前共享清单，不扩大权限。
    const legacy = mcpRuntime.connections[0];
    legacy.id = MCP_PRIMARY_ID;
    legacy.legacy = true;
    legacy.long_term = true;
    mcpPersistConnections();
  }
}

function mcpPrimaryConnection() {
  return mcpRuntime.connections.find((c) => c.id === MCP_PRIMARY_ID) || null;
}

function mcpConnectionById(id) {
  return mcpRuntime.connections.find((c) => c.id === id) || null;
}

/**
 * 新建一条连接：独立 ID、独立随机凭据。
 * 默认档位是「只读」（五个只读工具），但对象范围默认「仅我选中的条目」且一条都没选，
 * 所以新连接在用户勾选授权池之前读不到任何数据。
 */
function mcpCreateConnection(input) {
  const opts = input && typeof input === 'object' ? input : {};
  if (mcpRuntime.connections.length >= MAX_CONNECTIONS) return null;
  const conn = newConnection({
    name: cleanName(opts.name, '新连接'),
    preset: typeof opts.preset === 'string' ? opts.preset : DEFAULT_PRESET,
    tools: Array.isArray(opts.tools) ? cleanToolList(opts.tools) : undefined,
    scope_mode: opts.scope_mode === 'pool' || opts.scope_mode === 'selected' ? opts.scope_mode : undefined,
    action_ids: cleanScopeIds(opts.action_ids),
    reflection_ids: cleanScopeIds(opts.reflection_ids),
    knowledge_unit_ids: cleanScopeIds(opts.knowledge_unit_ids),
    expires_at: cleanExpiry(opts.expires_at),
    long_term: opts.long_term === true,
  });
  conn.token = mcpNewToken();
  conn.tokenProtected = safeStorage.isEncryptionAvailable();
  mcpRuntime.connections.push(conn);
  return conn;
}

function mcpNewToken() {
  return crypto.randomBytes(32).toString('hex');
}

function mcpSanitizePlans(input) {
  const out = [];
  for (const row of Array.isArray(input) ? input : []) {
    if (out.length >= MCP_MAX_PLANS) break;
    if (!row || typeof row.action_id !== 'string' || !row.action_id) continue;
    const ps = Date.parse(row.planned_start);
    const pe = Date.parse(row.planned_end);
    if (!Number.isFinite(ps) || !Number.isFinite(pe) || pe <= ps) continue;
    const status = row.status === 'running' || row.status === 'completed' ? row.status : 'scheduled';
    out.push({
      action_id: row.action_id,
      display_name: String(row.display_name == null ? '' : row.display_name).slice(0, 60),
      planned_start: new Date(ps).toISOString(),
      planned_end: new Date(pe).toISOString(),
      estimated_minutes: Math.max(1, Math.round(Number(row.estimated_minutes) || Math.round((pe - ps) / 60000))),
      status,
      started_at: typeof row.started_at === 'string' ? row.started_at : null,
      completed_at: typeof row.completed_at === 'string' ? row.completed_at : null,
    });
  }
  return out;
}

function mcpSanitizeActions(input) {
  const out = [];
  for (const row of Array.isArray(input) ? input : []) {
    if (out.length >= MCP_MAX_PLANS) break;
    if (!row || typeof row.action_id !== 'string' || !row.action_id) continue;
    const status = ['pending', 'in-progress', 'done', 'cancelled'].includes(String(row.action_status))
      ? String(row.action_status)
      : 'pending';
    out.push({
      action_id: row.action_id,
      display_name: String(row.display_name == null ? '' : row.display_name).slice(0, 60),
      action_status: status,
      due_date: typeof row.due_date === 'string' && row.due_date ? row.due_date : null,
      planned_start: typeof row.planned_start === 'string' && row.planned_start ? row.planned_start : null,
      planned_end: typeof row.planned_end === 'string' && row.planned_end ? row.planned_end : null,
    });
  }
  return out;
}

function mcpSanitizeExperiences(input) {
  const out = [];
  for (const row of Array.isArray(input) ? input : []) {
    if (out.length >= MCP_MAX_PLANS) break;
    if (!row || typeof row.reflection_id !== 'string' || !row.reflection_id) continue;
    out.push({
      reflection_id: row.reflection_id,
      action_id: typeof row.action_id === 'string' ? row.action_id : null,
      summary: String(row.summary == null ? '' : row.summary).slice(0, 240),
      applicable_reason: String(row.applicable_reason == null ? '' : row.applicable_reason).slice(0, 240),
      source_label: String(row.source_label == null ? '' : row.source_label).slice(0, 60),
      valid: row.valid === true,
    });
  }
  return out;
}

function mcpSanitizeKnowledge(input) {
  const out = [];
  for (const row of Array.isArray(input) ? input : []) {
    if (out.length >= MCP_MAX_PLANS) break;
    if (!row || typeof row.knowledge_unit_id !== 'string' || !row.knowledge_unit_id) continue;
    out.push({
      knowledge_unit_id: row.knowledge_unit_id,
      title: String(row.title == null ? '' : row.title).slice(0, 120),
      excerpt: String(row.excerpt == null ? '' : row.excerpt).slice(0, 240),
      source_ref: String(row.source_ref == null ? '' : row.source_ref).slice(0, 60),
      valid: row.valid === true,
    });
  }
  return out;
}

function mcpClientView(conn) {
  const view = connectionPublicView(conn);
  return {
    ...view,
    status: conn.enabled === false ? 'paused' : authorizationStatus(conn),
    token_protected: !!conn.tokenProtected,
    scope_rev: Number(conn.scope_rev) || 0,
    // 今日 + 本周两份授权都要计进去，否则只授权本周时面板会显示 0。
    shared_count: conn.snapshot ? (conn.snapshot.plans || []).length + (conn.snapshot.week_plans || []).length : 0,
    renderer_ready: !!conn.renderer_ready,
    scope_unsafe: !!conn.scope_unsafe,
    // 权限档位：由 tools + scope_mode 反推，不额外落盘，旧档案自然落到「自定义」。
    preset: presetOf(conn),
  };
}

function mcpInvalidateConnection(conn) {
  if (!conn) return;
  conn.snapshot = null;
  conn.renderer_ready = false;
  conn.scope_rev = (Number(conn.scope_rev) || 0) + 1;
}

/**
 * 对象范围在主进程再核一次。
 *
 * 渲染端按连接组装并推送，但主进程不能把「渲染端已经筛过」当作保证：一次写错的推送、
 * 一个还没更新的旧渲染进程，都会让 A 读到 B 的条目。所以 selected 模式下这里按连接
 * 自己的 id 白名单再过滤一遍；pool 模式才是「授权池全部」。
 */
function mcpApplyScope(conn, payload) {
  const p = payload || {};
  if (!conn || conn.scope_mode !== 'selected') return p;
  const allowActions = new Set(Array.isArray(conn.action_ids) ? conn.action_ids : []);
  const allowReflections = new Set(Array.isArray(conn.reflection_ids) ? conn.reflection_ids : []);
  const allowUnits = new Set(Array.isArray(conn.knowledge_unit_ids) ? conn.knowledge_unit_ids : []);
  const keep = (list, key, allow) =>
    (Array.isArray(list) ? list : []).filter((row) => row && typeof row[key] === 'string' && allow.has(row[key]));
  return {
    ...p,
    plans: keep(p.plans, 'action_id', allowActions),
    week_plans: keep(p.week_plans, 'action_id', allowActions),
    actions: keep(p.actions, 'action_id', allowActions),
    experiences: keep(p.experiences, 'reflection_id', allowReflections),
    knowledge: keep(p.knowledge, 'knowledge_unit_id', allowUnits),
  };
}

function mcpApplyPublish(conn, payload) {
  const p = mcpApplyScope(conn, payload && typeof payload === 'object' ? payload : {});
  if (typeof p.scope_rev === 'number' && p.scope_rev !== (Number(conn.scope_rev) || 0)) {
    return { ok: false, code: 'ERR_MCP_STALE_SCOPE', accepted: 0 };
  }
  // 暂停/到期的连接不该再拿到新鲜数据：即使渲染端还在推，也不接受。
  if (conn.enabled === false) return { ok: false, code: 'ERR_MCP_CONNECTION_PAUSED', accepted: 0 };
  if (conn.expires_at && Date.parse(conn.expires_at) <= Date.now()) {
    return { ok: false, code: 'ERR_MCP_AUTHORIZATION_EXPIRED', accepted: 0 };
  }
  if (p.degraded === true) {
    conn.scope_unsafe = true;
    conn.snapshot = null;
    conn.renderer_ready = false;
    conn.scope_rev = (Number(conn.scope_rev) || 0) + 1;
    mcpRuntime.lastError = 'ERR_MCP_SCOPE_UNSAFE';
    return { ok: false, code: 'ERR_MCP_SCOPE_UNSAFE', accepted: 0 };
  }
  conn.scope_unsafe = false;
  const plans = mcpSanitizePlans(p.plans);
  const weekPlans = mcpSanitizePlans(p.week_plans);
  conn.snapshot = {
    published_at: new Date().toISOString(),
    time_zone: typeof p.time_zone === 'string' && p.time_zone ? p.time_zone : 'Asia/Shanghai',
    plans,
    // 周视图单独一份：没有这个字段（旧渲染端）时服务端才回退到 plans。
    week_plans: weekPlans,
    actions: mcpSanitizeActions(p.actions),
    experiences: mcpSanitizeExperiences(p.experiences),
    knowledge: mcpSanitizeKnowledge(p.knowledge),
    authorized_count: plans.length + weekPlans.length,
  };
  conn.renderer_ready = true;
  return { ok: true, accepted: plans.length + weekPlans.length, at: conn.snapshot.published_at };
}

function mcpStatusView() {
  mcpEnsureLoaded();
  const primary = mcpPrimaryConnection();
  const snap = primary && primary.snapshot ? primary.snapshot : null;
  return {
    ok: true,
    enabled: mcpRuntime.enabled,
    paired: !!(primary && primary.token),
    token_protected: mcpRuntime.tokenProtected,
    protected_storage_available: safeStorage.isEncryptionAvailable(),
    endpoint: mcpRuntime.enabled ? mcpRuntime.endpoint : null,
    port: mcpRuntime.enabled ? mcpRuntime.port : null,
    tool: 'timering_today',
    tools: TOOL_NAMES,
    last_access_at: mcpRuntime.lastAccessAt,
    last_query_at: mcpRuntime.lastQueryAt,
    last_error: mcpRuntime.lastError,
    renderer_ready: !!(primary && primary.renderer_ready),
    scope_unsafe: !!(primary && primary.scope_unsafe),
    snapshot_age_ms: snap && snap.published_at ? Date.now() - Date.parse(snap.published_at) : null,
    shared_count: snap ? (snap.plans || []).length : 0,
    clients: mcpRuntime.connections.map(mcpClientView),
  };
}

async function mcpStartServer(preferredPort) {
  mcpEnsureLoaded();
  if (mcpRuntime.server) return { ok: true, already: true };
  const port = Number(preferredPort) || MCP_DEFAULT_PORT;
  // 默认端口与备用端口共用同一份状态视图：按连接表实时解析身份与快照。
  const getState = () => ({
    enabled: mcpRuntime.enabled,
    connections: mcpRuntime.connections.map((c) => ({
      id: c.id,
      name: c.name,
      token: c.token,
      enabled: c.enabled !== false,
      tools: Array.isArray(c.tools) ? c.tools : [],
      expires_at: c.expires_at || null,
      snapshot: c.snapshot || null,
      renderer_ready: !!c.renderer_ready,
      scope_unsafe: !!c.scope_unsafe,
      onAccess: (id) => {
        const now = new Date().toISOString();
        const target = mcpConnectionById(id) || c;
        if (target) target.last_access_at = now;
        mcpRuntime.lastAccessAt = now;
        mcpRuntime.lastQueryAt = now;
      },
    })),
  });
  const proposeAction = (connId, args) => mcpProposeAction(connId, args);
  const candidate = createTimeringMcpServer({ host: '127.0.0.1', port, getState, proposeAction });
  let addr;
  let active = candidate;
  try {
    addr = await candidate.start();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE' && port !== 0) {
      active = createTimeringMcpServer({ host: '127.0.0.1', port: 0, getState, proposeAction });
      addr = await active.start();
    } else {
      mcpRuntime.lastError = 'ERR_MCP_LISTEN_FAILED';
      return { ok: false, code: 'ERR_MCP_LISTEN_FAILED' };
    }
  }
  mcpRuntime.server = active;
  mcpRuntime.port = addr.port;
  mcpRuntime.endpoint = `http://127.0.0.1:${addr.port}/mcp`;
  mcpRuntime.tokenProtected = safeStorage.isEncryptionAvailable();
  mcpRuntime.lastError = null;
  return { ok: true, port: addr.port, endpoint: mcpRuntime.endpoint };
}

async function mcpStopServer() {
  if (mcpRuntime.server) {
    try { await mcpRuntime.server.stop(); } catch (_) { /* ignore */ }
  }
  mcpRuntime.server = null;
  mcpRuntime.endpoint = null;
  mcpRuntime.port = null;
}

/**
 * 草稿提案：只进主进程待确认队列，不创建正式行动、不改排期。
 * 相同连接 + 相同 request_key 重试只形成一份提案；同一 request_key 但正文不同 → 拒绝。
 */
function mcpProposeAction(connId, args) {
  const conn = mcpConnectionById(connId);
  if (!conn) return { ok: false, code: 'connection_not_found', message: '这条连接已不存在。' };
  const title = String(args && args.title != null ? args.title : '').trim();
  const requestKey = String(args && args.request_key != null ? args.request_key : '').trim();
  const dueDate = args && typeof args.due_date === 'string' && args.due_date ? args.due_date : null;
  const rationale = args && typeof args.rationale === 'string' ? args.rationale.trim().slice(0, 500) : '';
  if (!title) return { ok: false, code: 'invalid_title', message: '标题不能为空。' };
  if (!requestKey) return { ok: false, code: 'invalid_request_key', message: '必须带请求键用于去重。' };
  const fingerprint = JSON.stringify([title, dueDate, rationale]);
  const key = `${conn.id}:${requestKey}`;
  const existing = mcpRuntime.proposals.get(key);
  if (existing) {
    if (existing.fingerprint === fingerprint) {
      return { ok: true, proposal_id: existing.id, status: existing.status, duplicate: true };
    }
    return { ok: false, code: 'idempotency_conflict', message: '相同请求键但内容不同，已拒绝覆盖已有提案。' };
  }
  const id = crypto.randomUUID();
  mcpRuntime.proposals.set(key, {
    id,
    conn_id: conn.id,
    title,
    due_date: dueDate,
    rationale,
    request_key: requestKey,
    fingerprint,
    status: 'pending',
    created_at: new Date().toISOString(),
  });
  return { ok: true, proposal_id: id, status: 'pending', duplicate: false };
}

/** 确保主连接存在（旧单配对面板使用的「本次共享」连接）。 */
function mcpEnsurePrimary(longTerm) {
  let primary = mcpPrimaryConnection();
  if (primary) return { conn: primary, freshlyIssued: false };
  primary = mcpCreateConnection({
    name: '本次共享',
    tools: ['timering_today'],
    scope_mode: 'pool',
    long_term: longTerm === true,
  });
  primary.id = MCP_PRIMARY_ID;
  return { conn: primary, freshlyIssued: true };
}

function mcpRevokePrimary() {
  const idx = mcpRuntime.connections.findIndex((c) => c.id === MCP_PRIMARY_ID);
  if (idx >= 0) mcpRuntime.connections.splice(idx, 1);
}

ipcMain.handle('gp:mcp:status', (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  return mcpStatusView();
});

ipcMain.handle('gp:mcp:enable', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  if (mcpRuntime.enabled && mcpRuntime.server) {
    const primary = mcpPrimaryConnection();
    return { ok: true, already: true, endpoint: mcpRuntime.endpoint, port: mcpRuntime.port, token: null, paired: !!(primary && primary.token) };
  }
  const ensured = mcpEnsurePrimary(true);
  const primary = ensured.conn;
  primary.enabled = true;
  let freshlyIssued = ensured.freshlyIssued;
  if (!primary.token) {
    primary.token = mcpNewToken();
    freshlyIssued = true;
  }
  mcpRuntime.enabled = true;
  const started = await mcpStartServer(mcpRuntime.port || MCP_DEFAULT_PORT);
  if (!started.ok) {
    mcpRuntime.enabled = false;
    return started;
  }
  if (freshlyIssued || primary.long_term) mcpPersistConnections();
  return {
    ok: true,
    endpoint: mcpRuntime.endpoint,
    port: mcpRuntime.port,
    token: freshlyIssued ? primary.token : null,
    paired: !!primary.token,
    token_protected: mcpRuntime.tokenProtected,
    client: mcpClientView(primary),
  };
});

ipcMain.handle('gp:mcp:disable', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  mcpRuntime.enabled = false;
  for (const c of mcpRuntime.connections) c.enabled = false;
  await mcpStopServer();
  return { ok: true, paused: true, paired: !!mcpPrimaryConnection() };
});

ipcMain.handle('gp:mcp:rotate', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const ensured = mcpEnsurePrimary(true);
  const primary = ensured.conn;
  primary.token = mcpNewToken();
  mcpInvalidateConnection(primary);
  const keepPort = mcpRuntime.port || MCP_DEFAULT_PORT;
  await mcpStopServer();
  mcpRuntime.enabled = true;
  primary.enabled = true;
  const started = await mcpStartServer(keepPort);
  if (!started.ok) return started;
  mcpPersistConnections();
  return { ok: true, endpoint: mcpRuntime.endpoint, port: mcpRuntime.port, token: primary.token, paired: true, token_protected: mcpRuntime.tokenProtected };
});

ipcMain.handle('gp:mcp:revoke', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  mcpRevokePrimary();
  mcpRuntime.enabled = false;
  await mcpStopServer();
  mcpPersistConnections();
  return { ok: true, revoked: true, paired: false };
});

ipcMain.handle('gp:mcp:publish', (e, payload) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  if (!mcpRuntime.enabled) return { ok: false, code: 'ERR_MCP_DISABLED' };
  let primary = mcpPrimaryConnection();
  if (!primary) {
    const ensured = mcpEnsurePrimary(true);
    primary = ensured.conn;
  }
  return mcpApplyPublish(primary, payload);
});

ipcMain.handle('gp:mcp:unpublish', (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  if (process.env.GP_MCP_DEBUG) console.log('[mcp-debug] unpublish clears', mcpRuntime.connections.map((c) => c.id).join(','));
  for (const c of mcpRuntime.connections) {
    c.snapshot = null;
    c.renderer_ready = false;
  }
  return { ok: true };
});

ipcMain.handle('gp:mcp:mark-unsafe', (e, arg) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const unsafe = !(arg && arg.unsafe === false);
  if (process.env.GP_MCP_DEBUG) console.log('[mcp-debug] mark-unsafe', unsafe, mcpRuntime.connections.map((c) => c.id).join(','));
  for (const c of mcpRuntime.connections) {
    c.scope_unsafe = unsafe;
    c.snapshot = null;
    c.renderer_ready = false;
    if (unsafe) c.scope_rev = (Number(c.scope_rev) || 0) + 1;
  }
  mcpRuntime.scopeUnsafe = unsafe;
  mcpRuntime.lastError = unsafe ? 'ERR_MCP_SCOPE_UNSAFE' : null;
  return { ok: true, unsafe };
});

// 撤回授权时先用它把旧快照打掉：在渲染端重新发布新范围之前，客户端只会得到
// 「桌面未就绪」，不可能读到已经撤回的旧范围（fail-closed，而不是 fail-stale）。
ipcMain.handle('gp:mcp:invalidate', (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  for (const c of mcpRuntime.connections) mcpInvalidateConnection(c);
  mcpRuntime.lastError = 'ERR_MCP_SCOPE_INVALIDATED';
  return { ok: true };
});

/* ── 多客户端连接管理（A1）：每条连接独立凭据 / 工具 / 范围 / 期限 / 最近访问 ── */

ipcMain.handle('gp:mcp:clients', (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  return {
    ok: true,
    clients: mcpRuntime.connections.map(mcpClientView),
    tools: TOOL_CATALOG,
    presets: PRESETS,
    default_preset: DEFAULT_PRESET,
  };
});

ipcMain.handle('gp:mcp:client-add', async (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const conn = mcpCreateConnection(input);
  if (!conn) return { ok: false, code: 'ERR_MCP_TOO_MANY_CONNECTIONS' };
  // 新连接默认没有任何工具、没有任何对象范围（新连接默认无数据）。
  if (!mcpRuntime.enabled || !mcpRuntime.server) {
    mcpRuntime.enabled = true;
    const started = await mcpStartServer(mcpRuntime.port || MCP_DEFAULT_PORT);
    if (!started.ok) {
      mcpRuntime.connections = mcpRuntime.connections.filter((c) => c.id !== conn.id);
      return started;
    }
  }
  mcpPersistConnections();
  return { ok: true, client: mcpClientView(conn), token: conn.token, endpoint: mcpRuntime.endpoint, token_protected: !!conn.tokenProtected };
});

ipcMain.handle('gp:mcp:client-update', (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const p = input && typeof input === 'object' ? input : {};
  const conn = mcpConnectionById(p.id);
  if (!conn) return { ok: false, code: 'ERR_MCP_NO_SUCH_CONNECTION' };
  let scopeChanged = false;
  if (p.name != null) conn.name = cleanName(p.name, conn.name);
  // 档位优先：先按档位铺开工具与范围，后面的显式 tools/scope_mode 可以再覆盖（面板就是这么用的）。
  // legacy 连接不允许被档位抬高权限——它永远只有「今天的排期」。
  if (typeof p.preset === 'string' && !conn.legacy) {
    const before = JSON.stringify([conn.tools, conn.scope_mode]);
    applyPreset(conn, p.preset);
    if (JSON.stringify([conn.tools, conn.scope_mode]) !== before) scopeChanged = true;
  }
  if (Array.isArray(p.tools)) {
    const next = cleanToolList(p.tools);
    if (JSON.stringify(next) !== JSON.stringify(conn.tools)) scopeChanged = true;
    conn.tools = next;
  }
  if (p.scope_mode === 'pool' || p.scope_mode === 'selected') {
    if (p.scope_mode !== conn.scope_mode) scopeChanged = true;
    conn.scope_mode = p.scope_mode;
  }
  for (const key of ['action_ids', 'reflection_ids', 'knowledge_unit_ids']) {
    if (Array.isArray(p[key])) {
      const next = cleanScopeIds(p[key]);
      if (JSON.stringify(next) !== JSON.stringify(conn[key])) scopeChanged = true;
      conn[key] = next;
    }
  }
  if (p.expires_at !== undefined) conn.expires_at = cleanExpiry(p.expires_at);
  if (p.long_term !== undefined) conn.long_term = p.long_term === true;
  if (p.enabled !== undefined) {
    conn.enabled = p.enabled !== false;
    if (!conn.enabled) scopeChanged = true;
  }
  if (scopeChanged) mcpInvalidateConnection(conn);
  mcpPersistConnections();
  return { ok: true, client: mcpClientView(conn) };
});

ipcMain.handle('gp:mcp:client-pause', (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const conn = mcpConnectionById(input && input.id);
  if (!conn) return { ok: false, code: 'ERR_MCP_NO_SUCH_CONNECTION' };
  conn.enabled = false;
  mcpInvalidateConnection(conn);
  mcpPersistConnections();
  return { ok: true, client: mcpClientView(conn) };
});

ipcMain.handle('gp:mcp:client-resume', async (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const conn = mcpConnectionById(input && input.id);
  if (!conn) return { ok: false, code: 'ERR_MCP_NO_SUCH_CONNECTION' };
  conn.enabled = true;
  if (!mcpRuntime.enabled || !mcpRuntime.server) {
    mcpRuntime.enabled = true;
    const started = await mcpStartServer(mcpRuntime.port || MCP_DEFAULT_PORT);
    if (!started.ok) {
      conn.enabled = false;
      return started;
    }
  }
  mcpPersistConnections();
  return { ok: true, client: mcpClientView(conn), endpoint: mcpRuntime.endpoint };
});

ipcMain.handle('gp:mcp:client-rotate', (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const conn = mcpConnectionById(input && input.id);
  if (!conn) return { ok: false, code: 'ERR_MCP_NO_SUCH_CONNECTION' };
  conn.token = mcpNewToken();
  mcpInvalidateConnection(conn);
  mcpPersistConnections();
  return { ok: true, client: mcpClientView(conn), token: conn.token, token_protected: !!conn.tokenProtected };
});

ipcMain.handle('gp:mcp:client-remove', (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const id = input && input.id;
  const before = mcpRuntime.connections.length;
  mcpRuntime.connections = mcpRuntime.connections.filter((c) => c.id !== id);
  if (mcpRuntime.connections.length === before) return { ok: false, code: 'ERR_MCP_NO_SUCH_CONNECTION' };
  for (const key of [...mcpRuntime.proposals.keys()]) {
    if (key.startsWith(`${id}:`)) mcpRuntime.proposals.delete(key);
  }
  mcpPersistConnections();
  return { ok: true, removed: true };
});

ipcMain.handle('gp:mcp:client-publish', (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  if (!mcpRuntime.enabled) return { ok: false, code: 'ERR_MCP_DISABLED' };
  const p = input && typeof input === 'object' ? input : {};
  const conn = mcpConnectionById(p.id);
  if (!conn) return { ok: false, code: 'ERR_MCP_NO_SUCH_CONNECTION' };
  return mcpApplyPublish(conn, p);
});

/** 待确认草稿提案的对外视图：只给用户看内容与来源，不带令牌、不带连接内部分字段。 */
function mcpProposalView(p) {
  const conn = mcpConnectionById(p.conn_id);
  return {
    id: p.id,
    connection_id: p.conn_id,
    connection_name: conn ? conn.name : '（已移除的连接）',
    title: p.title,
    due_date: p.due_date || null,
    rationale: p.rationale || '',
    request_key: p.request_key,
    status: p.status,
    created_at: p.created_at,
    decided_at: p.decided_at || null,
    action_id: p.action_id || null,
  };
}

function mcpProposalByKey(key) {
  return mcpRuntime.proposals.get(key) || null;
}

ipcMain.handle('gp:mcp:proposals', (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const rows = [...mcpRuntime.proposals.values()]
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')))
    .slice(0, 100)
    .map(mcpProposalView);
  return { ok: true, proposals: rows };
});

/**
 * 待确认提案的收口：接受=用户在桌面确认后才建正式行动，拒绝=只是关掉这条提案。
 * 这里不创建行动、不改排期——正式行动由渲染端走既有提交门禁（CreateAction）创建，
 * 创建成功后带着 action_id 回来标记，服务端才把提案记为 accepted。
 */
ipcMain.handle('gp:mcp:proposal-decide', (e, input) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  const p = input && typeof input === 'object' ? input : {};
  const decision = p.decision === 'accepted' ? 'accepted' : p.decision === 'rejected' ? 'rejected' : null;
  if (!decision) return { ok: false, code: 'ERR_PAYLOAD' };
  const key = [...mcpRuntime.proposals.keys()].find((k) => {
    const row = mcpProposalByKey(k);
    return row && row.id === p.id;
  });
  if (!key) return { ok: false, code: 'ERR_MCP_NO_SUCH_PROPOSAL' };
  const row = mcpProposalByKey(key);
  if (row.status !== 'pending') {
    return { ok: false, code: 'ERR_MCP_PROPOSAL_CLOSED', proposal: mcpProposalView(row) };
  }
  if (decision === 'accepted') {
    const actionId = typeof p.action_id === 'string' && p.action_id ? p.action_id : null;
    if (!actionId) return { ok: false, code: 'ERR_MCP_PROPOSAL_NEEDS_ACTION' };
    row.action_id = actionId;
  }
  row.status = decision;
  row.decided_at = new Date().toISOString();
  return { ok: true, proposal: mcpProposalView(row) };
});

ipcMain.handle('gp:mcp:stop-all', async (e) => {
  if (!isTrustedSender(e)) return { ok: false, code: 'ERR_UNTRUSTED_SENDER' };
  mcpEnsureLoaded();
  mcpRuntime.enabled = false;
  for (const c of mcpRuntime.connections) {
    c.enabled = false;
    mcpInvalidateConnection(c);
  }
  await mcpStopServer();
  mcpPersistConnections();
  return { ok: true, stopped: true };
});

// 简化菜单
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const template = [
    ...(isMac ? [{ role: 'appMenu' }] : []),
    {
      label: '文件',
      submenu: [isMac ? { role: 'close' } : { role: 'quit' }],
    },
    {
      label: '编辑',
      submenu: [
        { role: 'undo', label: '撤销' },
        { role: 'redo', label: '重做' },
        { type: 'separator' },
        { role: 'cut', label: '剪切' },
        { role: 'copy', label: '复制' },
        { role: 'paste', label: '粘贴' },
        { role: 'selectAll', label: '全选' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { role: 'reload', label: '重新加载' },
        { role: 'toggleDevTools', label: '开发者工具' },
        { type: 'separator' },
        { role: 'resetZoom', label: '重置缩放' },
        { role: 'zoomIn', label: '放大' },
        { role: 'zoomOut', label: '缩小' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '全屏' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(async () => {
  // D2·M1：切换落位已在存储模式求值之前同步完成。
  //  - file_session：本次启动就是 file/cutover-complete，正常进入应用；
  //  - recovery：三证不一致 → 明确报错并退出，绝不在两套档案之间猜一个。
  if (CUTOVER_FINALIZE_PENDING) {
    const mismatches = (CUTOVER_STARTUP && CUTOVER_STARTUP.mismatches) || [];
    dialog.showErrorBox('档案迁移需要恢复', '切换凭证与现场不一致，已保持原状（不猜用哪个数据源）：' + JSON.stringify(mismatches));
    app.exit(1);
    return;
  }
  if (CUTOVER_STARTUP && CUTOVER_STARTUP.status === 'file_session') {
    console.log('[migration] 切换落位完成（%s），本次会话进入正式档案', (CUTOVER_STARTUP.advanced || []).join(',') || 'idempotent');
  }

  if (STORAGE_SESSION.fileWritable) { const gate = runActivationBootstrap(); if (gate.action !== 'no_activation' && gate.action !== 'activated') { dialog.showErrorBox('数据激活需要处理', '激活流程处于 ' + gate.action + ' 状态，业务写入已关闭：' + (gate.reason || JSON.stringify(gate.mismatches || []))); app.exit(1); return; } if (gate.action === 'activated') { console.log('[activation] 启动三证通过: %s', gate.activation_id); try { await enqueue(() => promoteHistoricalErasureRequests()); } catch (e) { console.error('[erasure] 启动升级历史请求失败（保持不可执行）: %s', (e && e.message) || String(e)); } } }
  buildMenu();
  registerIpc();
  createWindow();

  // M4 步 2：启动时补完「撤销已提交但清理未完成」的来源证据（幂等、可重试）。
  // 只在擦除现场收敛（bootstrap idle）时才推进；失败保持 pending，不阻塞启动。
  if (STORAGE_SESSION.fileWritable && sourceCleanupReconciler) {
    try { await enqueue(() => sourceCleanupReconciler()); }
    catch (e) { console.error('[source] 启动清理对账失败（保持 pending 可重试）: %s', (e && e.message) || String(e)); }
  }

  // P2-2：冷重启把「仍为 running」的场景运行摘要记为 interrupted。
  // 运行本体是内存态，进程退出即不存在——界面上必须如实显示「上次中断」，
  // 而不是永远停在运行中；再次执行需重新进入（重新复核能力版本与资料授权）。
  if (STORAGE_SESSION.fileWritable) {
    try {
      const { interruptStaleRuns } = require('./lib/scene/scene-instances.cjs');
      const stale = await enqueue(() => interruptStaleRuns(path.join(app.getPath('userData'), 'growth-data')));
      if (stale && stale.changed) {
        console.log('[scene] 上次未结算的运行按中断记录: %d 条', stale.interrupted.length);
      }
    } catch (e) {
      console.error('[scene] 启动扫描未结算运行失败（保持原状可重试）: %s', (e && e.message) || String(e));
    }
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  try { if (dataStorage) dataStorage.flush(); } catch { /* 退出刷盘失败不阻塞退出 */ }
});

app.on('window-all-closed', () => {
  // D4-1：无任何窗口时预览记录一并作废（进程重启本就丢失，这里顺手收敛内存）
  importPreviewStore.clear();
  // M4 步 2：会话级来源同样随窗口关闭作废——撤销不需要用户额外操作。
  resetSessionSources();
  // M5B：窗口全关时收敛场景临时权限（终止 Worker、撤销未消费票据）。
  try {
    const { getSceneController } = require('./lib/scene/scene-runtime.cjs');
    getSceneController(getDataStorage).closeAll();
  } catch { /* 场景未启用或装配失败时无需收敛 */ }
  // M6A A2：窗口全关时收敛 AgentRun Broker（取消在跑运行、撤销未消费票据）。
  try {
    const { getAgentRunBroker } = require('./lib/agent/agent-run-runtime.cjs');
    getAgentRunBroker(getDataStorage).closeAll();
  } catch { /* Broker 未启用或装配失败时无需收敛 */ }
  if (process.platform !== 'darwin') app.quit();
});
