'use strict';

/**
 * M6A A2 · Trusted AgentRun Broker（受信 AgentRun Broker）
 *
 * 把 A1 的 Pi Adapter 接入真实产品控制链（开工卡 §三 + closeout 收口卡 m01680）：
 *   renderer 只提交 anchor/selected IDs + expected_commitment/generation/delivered_ids
 *   + expected_projection_commitment；
 *   Broker 从权威存储重读对象 → 重算 M4 ContextPackagePreview → 活体核验 →
 *   四重 CAS 全等（selection/generation/delivered/projection）→ Capability Registry
 *   预检 → 签发一次性运行票据 → 启动 Pi Harness（父进程模型桥）→ 聚合候选/状态/
 *   宿主实测 Receipt → 取消与窗口收敛。
 *
 * closeout 强化：
 * - P0-1 活体知识投影：按 delivered IDs 现读正文（knowledge-projection.cjs），
 *   正文级 commitment 参与 CAS；投影随 Worker 请求下发并进入模型输入；
 * - P0-2 取消可达：startRun 立即返回 {status:'running'}，后台任务独立推进；
 *   getRunStatus 实时；取消经 harness 同时命中 Worker 与父进程模型桥；
 * - P0-3 Receipt 实证：只采信宿主验真的 Worker 回执（PID/清理/engine/权限），
 *   未知写 null/false，绝不填理想值；
 * - P0-4 候选全绑定：run_id/commitment/generation/anchor/有效期/来源活体逐项核验；
 *   终局复读 generation，权威变化 → 整批候选判 stale；
 * - 边界：renderer 永远不提交完整 Context Package、对象正文、权限声明、模型路由或
 *   票据原文；票据内存私有、一次消费；全链零 kernel 写入、零候选晋升、零持久化。
 */

const crypto = require('crypto');

const KERNEL = require('../../vendor/kernel-main.cjs');
const { createPiHarness } = require('./pi-harness.cjs');
const { createDeterministicModelBridge } = require('./pi-model-bridge.cjs');
const { buildKnowledgeProjection } = require('./knowledge-projection.cjs');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const ANCHOR_TYPES = ['knowledge_unit', 'knowledge_collection'];
const BROKER_TOOL_ALLOWLIST = ['emit_candidate'];
const RUN_EVENT_LIMIT = 500;
const RUN_TIMEOUT_MS = 120000;
const RUN_MAX_STEPS = 24;

function codeError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

/** kernel/内部异常多为 plain Error('ERR_...')；统一提取稳定码。 */
function stableCodeOf(err, fallback) {
  if (err && err.code && typeof err.code === 'string') return err.code;
  if (err && typeof err.message === 'string' && err.message.startsWith('ERR_')) return err.message;
  return fallback;
}

/** harness 词汇 → A0 AGENT_RUN_STATUSES 词汇（receipt 侧）。 */
function toReceiptStatus(harnessStatus) {
  switch (harnessStatus) {
    case 'finished':
      return 'completed';
    case 'stopped_after_step':
      return 'stopped';
    case 'expired':
      return 'failed';
    default:
      return harnessStatus;
  }
}

function isUuid(value) {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function dedupePreserveOrder(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function deepEqualIds(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * 候选准入分类（§十.12 + closeout P0-4 全绑定）：
 * Envelope Schema、run_id、commitment、generation、anchor、source 范围、
 * 有效期、来源活体——逐项核验，任一不符即拒绝（只进 rejected 审计，零晋升）。
 *
 * @param {object} candidate Worker 发出的候选信封（未信任）
 * @param {object} runIdentity 冻结的运行身份
 *   { runId, deliveredIds: string[]（=projectedIds，投影条目 ID；blocked/容器不在内）,
 *     selectionCommitment, generation, anchorId, nowMs, isObjectActive }
 */
function classifyCandidate(candidate, runIdentity) {
  const parsed = KERNEL.AgentCandidateEnvelopeSchema.safeParse(candidate);
  if (!parsed.success) return { ok: false, reason: 'schema_invalid' };
  const envelope = parsed.data;
  if (envelope.run_id !== runIdentity.runId) return { ok: false, reason: 'run_mismatch' };
  const sourceIds = envelope.source_refs.map((ref) => ref.object_id);
  const delivered = new Set(runIdentity.deliveredIds);
  if (!sourceIds.every((id) => delivered.has(id))) return { ok: false, reason: 'source_out_of_scope' };
  if (envelope.context_package_ref.selection_commitment !== runIdentity.selectionCommitment) {
    return { ok: false, reason: 'commitment_mismatch' };
  }
  if (envelope.context_package_ref.generation !== runIdentity.generation) {
    return { ok: false, reason: 'generation_mismatch' };
  }
  if (envelope.context_package_ref.anchor_id !== runIdentity.anchorId) {
    return { ok: false, reason: 'anchor_mismatch' };
  }
  const createdMs = Date.parse(envelope.created_at);
  const expiresMs = Date.parse(envelope.expires_at);
  if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs) || createdMs >= expiresMs) {
    return { ok: false, reason: 'candidate_window_invalid' };
  }
  if (Number.isFinite(runIdentity.nowMs) && runIdentity.nowMs > expiresMs) {
    return { ok: false, reason: 'candidate_expired' };
  }
  if (typeof runIdentity.isObjectActive === 'function') {
    for (const id of sourceIds) {
      if (!runIdentity.isObjectActive(id)) return { ok: false, reason: 'source_not_active' };
    }
  }
  return { ok: true, candidate: envelope };
}

function createAgentRunBroker({
  getDataStorage,
  now = () => new Date(),
  newId = () => crypto.randomUUID(),
  ticketTtlMs = KERNEL.AGENT_RUN_TICKET_TTL_MS,
  runTimeoutMs = RUN_TIMEOUT_MS,
  createModelBridge,
  // 场景工作台 W1：额外登记的能力清单（如内置能力）——任务指令引用的能力必须
  // 在本注册表内且处于启用状态，否则拒绝启动（授权撤销 = 立即失效）。
  capabilityManifests = [],
  // P11：额外登记的外部项目事实卡（Manifest 的 source_projects 前置条件）。
  // 顺序固定「先卡后能力」：register 对未登记 source_projects 会抛
  // ERR_CAPABILITY_PROJECT_NOT_REGISTERED，卡必须先在册。
  // 缺省空数组 = 只有 A0 冻结的 Pi 参照卡，与 P11 之前行为完全一致。
  referenceCards = [],
  // W1 最后一轮收口：主进程注入的模型路由判定（返回 'real_provider' |
  // 'deterministic_gateway_double'）——票据/回执的 model_route 与实际桥保持一致；
  // 未提供时按确定性双标注。
  resolveModelRouteMode,
  // 仅测试注入用：缺省装配 A1 冻结 Pi Harness。产品路径永远走默认。
  createHarness,
  /**
   * P2-2：运行终态通知端口（可选）。finalizeRun 的 finally 里在回执构建之后调用，
   * 参数是运行记录快照（只读用途：主进程据此把运行摘要落盘）。
   * **本回调的任何异常都被吞掉**——观测面绝不反向影响运行终态与回执；
   * 调用方（main.cjs）内部自行兜底与记错。
   */
  onRunFinished,
} = {}) {
  if (typeof getDataStorage !== 'function') {
    throw codeError('ERR_PAYLOAD', 'agent run broker requires getDataStorage');
  }

  // ── Capability Registry（§六）：登记 A0 冻结的 Pi 参照卡与思辨能力 ──
  const registry = KERNEL.createCapabilityRegistry({ now });
  registry.registerReferenceCard(KERNEL.PI_AGENT_PROJECT_REFERENCE_CARD);
  registry.register(KERNEL.PI_DELIBERATION_CAPABILITY_MANIFEST);
  const skippedCapabilityIds = [];
  /**
   * P11 收口第 3 项：能力登记做成可重复调用的入口。
   *
   * 复验反例：Broker 是进程内单例，注册表只在首建时按当时清单登记一次；
   * 用户先跑一次普通思辨、再安装 Skill，同一进程里新能力永远进不来
   * （「先创建 Broker 再传新清单，返回同一实例，新清单读取次数为零」）。
   * 所以登记逻辑必须是 Broker 的正式能力，而不是构造参数的一次性副作用。
   *
   * 顺序固定「先卡后能力」：register 对未登记 source_projects 抛
   * ERR_CAPABILITY_PROJECT_NOT_REGISTERED。已在册的卡/能力跳过（重复登记是正常调用）。
   * 单条失败只记录不抛：一条外部能力的存储问题不能让整台机器不可用。
   */
  function registerCapabilitySet({ referenceCards: cards = [], capabilityManifests: manifests = [] } = {}) {
    const registered = [];
    const skipped = [];
    for (const card of cards) {
      if (!card || typeof card !== 'object' || typeof card.project_id !== 'string') continue;
      let known = null;
      try {
        known = registry.getReferenceCard(card.project_id);
      } catch {
        known = null;
      }
      if (known) continue;
      try {
        registry.registerReferenceCard(card);
        registered.push({ kind: 'reference_card', id: card.project_id });
      } catch (err) {
        skipped.push({ kind: 'reference_card', id: card.project_id, reason: err && err.message ? err.message : String(err) });
      }
    }
    for (const manifest of manifests) {
      if (!manifest || typeof manifest !== 'object' || typeof manifest.capability_id !== 'string') continue;
      if (manifest.capability_id === KERNEL.PI_DELIBERATION_CAPABILITY_MANIFEST.capability_id) continue;
      let known = false;
      try {
        known = registry.get(manifest.capability_id) != null;
      } catch {
        known = false;
      }
      if (known) continue;
      try {
        registry.register(manifest);
        registered.push({ kind: 'capability', id: manifest.capability_id, version: manifest.version });
      } catch (err) {
        const reason = err && err.message ? err.message : String(err);
        skipped.push({ kind: 'capability', id: manifest.capability_id, reason });
        skippedCapabilityIds.push({ capability_id: manifest.capability_id, reason });
      }
    }
    return { registered, skipped };
  }
  registerCapabilitySet({ referenceCards, capabilityManifests });

  // ── Pi Harness（A1 冻结件）+ 父进程确定性模型桥工厂（§七）──
  // 默认：父进程确定性 ModelGateway 双（脚本化，零网络零凭据）。
  // 测试可注入 createModelBridge 覆盖（例如恒失败/慢速桥）；凭据永远只留在父进程。
  const bridgeFactory =
    typeof createModelBridge === 'function'
      ? createModelBridge
      : ({ request }) =>
          createDeterministicModelBridge({
            contextPackage: request.context_package,
            // FINAL closeout P0-1：桥的合法候选来源取投影条目（projectedIds）。
            projection: request.projection,
            maxRounds: request.limits.max_model_rounds,
            // 场景工作台 W1：需求文本/能力/期望产物随请求进入确定性双。
            taskDirective: request.task_directive,
          });
  const harness = typeof createHarness === 'function'
    ? createHarness({ now })
    : createPiHarness({ now, createModelBridge: bridgeFactory });

  /** ticket_id -> { ticket, consumedAt, revokedAt }（内存私有，永不下发原文） */
  const tickets = new Map();
  /** run_id -> 运行记录（含聚合候选与回执） */
  const runs = new Map();
  /** webContentsId -> run_id（一窗一运行） */
  const windowRuns = new Map();

  function assertTrustedWindow(webContentsId) {
    if (!Number.isInteger(webContentsId) || webContentsId < 0) {
      throw codeError('ERR_AGENT_WINDOW_INVALID', 'trusted sender window required');
    }
  }

  function issueTicket({ runId, webContentsId, sessionId, purpose, preview, capabilityVersion, projection, modelMode }) {
    const issuedAt = now();
    const ticket = {
      version: KERNEL.AGENT_WORKER_PROTOCOL_VERSION,
      ticket_id: newId(),
      run_id: runId,
      window_id: webContentsId,
      session_id: sessionId,
      capability_id: KERNEL.AGENT_DELIBERATION_CAPABILITY_ID,
      capability_version: capabilityVersion,
      purpose,
      context_package: {
        selection_commitment: preview.selection_commitment,
        generation: preview.generation,
        anchor_id: preview.anchor.id,
      },
      // FINAL closeout P0-1：票据 delivered_ids = projectedIds（投影条目实况），
      // blocked/容器对象不在内——票据授权范围与 Worker 实际所得一致。
      delivered_ids: [...projection.projectedIds],
      // P0-1：投影绑定进票据（正文级承诺 + 预算裁决实况）。
      projection_commitment: projection.commitment,
      projection_byte_count: projection.byteCount,
      projection_delivered_count: projection.projectedIds.length,
      projection_blocked_count: projection.blockedCount,
      read_scopes: ['knowledge'],
      write_scopes: ['candidates'],
      tool_allowlist: [...BROKER_TOOL_ALLOWLIST],
      // W1 最后一轮收口：model_route 由主进程实际路由判定注入（真实模型 vs 确定性回退），
      // 不再硬编码——回执与界面据此展示本次运行的三态。
      model_route: { mode: modelMode === 'real_provider' ? 'real_provider' : 'deterministic_gateway_double' },
      issued_at: issuedAt.toISOString(),
      expires_at: new Date(issuedAt.getTime() + ticketTtlMs).toISOString(),
      consumed_at: null,
      revoked: false,
      cancel_requested: false,
      stop_after_step_requested: false,
    };
    const parsed = KERNEL.AgentRunTicketSchema.safeParse(ticket);
    if (!parsed.success) {
      throw codeError('ERR_AGENT_TICKET_INVALID', 'issued ticket failed AgentRunTicketSchema');
    }
    const record = { ticket: parsed.data, consumedAt: null, revokedAt: null };
    tickets.set(ticket.ticket_id, record);
    return record;
  }

  /**
   * 一次性票据消费（§五）：错窗、错会话、错 purpose、错 commitment、
   * 过期、重放（重复消费）、已撤销全部拒绝。
   */
  function consumeTicket(ticketId, { webContentsId, sessionId, purpose, selectionCommitment, generation }) {
    const record = tickets.get(ticketId);
    if (!record) throw codeError('ERR_AGENT_TICKET_UNKNOWN', 'ticket not found');
    if (record.consumedAt) throw codeError('ERR_AGENT_TICKET_REPLAYED', 'ticket already consumed');
    if (record.revokedAt) throw codeError('ERR_AGENT_TICKET_REVOKED', 'ticket revoked');
    const t = record.ticket;
    if (t.window_id !== webContentsId) throw codeError('ERR_AGENT_TICKET_WINDOW_MISMATCH', 'ticket bound to another window');
    if (t.session_id !== sessionId) throw codeError('ERR_AGENT_TICKET_SESSION_MISMATCH', 'ticket bound to another session');
    if (t.purpose !== purpose) throw codeError('ERR_AGENT_TICKET_PURPOSE_MISMATCH', 'ticket purpose mismatch');
    if (t.context_package.selection_commitment !== selectionCommitment) {
      throw codeError('ERR_AGENT_TICKET_COMMITMENT_MISMATCH', 'ticket commitment mismatch');
    }
    if (t.context_package.generation !== generation) {
      throw codeError('ERR_AGENT_TICKET_GENERATION_MISMATCH', 'ticket generation mismatch');
    }
    const nowMs = now().getTime();
    if (nowMs > Date.parse(t.expires_at)) {
      throw codeError('ERR_AGENT_TICKET_EXPIRED', 'ticket expired');
    }
    record.consumedAt = now().toISOString();
    return record.ticket;
  }

  function revokeTicket(record, reason) {
    if (!record.revokedAt && !record.consumedAt) {
      record.revokedAt = now().toISOString();
      record.revokedReason = reason || 'revoked';
    }
  }

  function getRunRecordForWindow(webContentsId, runId) {
    assertTrustedWindow(webContentsId);
    const record = runId ? runs.get(runId) : null;
    if (!record || record.windowId !== webContentsId) {
      throw codeError('ERR_AGENT_RUN_UNKNOWN', 'run not found for this window');
    }
    return record;
  }

  /**
   * P0-2：启动入口只做同步校验 + CAS + 票据 + 记录建档，随即返回 running 摘要；
   * 事件消费在后台独立推进（executeRun），终态后由 finalizeRun 收口。
   */
  async function startRun({ webContentsId, sessionId, input }, options = {}) {
    assertTrustedWindow(webContentsId);
    if (windowRuns.has(webContentsId)) {
      throw codeError('ERR_AGENT_BUSY', 'this window already has an active agent run');
    }
    if (!isUuid(sessionId)) {
      throw codeError('ERR_AGENT_SESSION_INVALID', 'valid session id required');
    }
    if (!input || typeof input !== 'object') {
      throw codeError('ERR_PAYLOAD', 'run input required');
    }

    // 1. renderer 输入仅允许身份与期望值（§三.2）；权限/模型路由/工具白名单由 Broker 定死。
    const purpose = input.purpose;
    if (!KERNEL.CONTEXT_PACKAGE_PURPOSES.includes(purpose)) {
      throw codeError('ERR_PAYLOAD', `purpose "${purpose}" is not allowed`);
    }
    const anchor = input.anchor;
    if (!anchor || !ANCHOR_TYPES.includes(anchor.type) || !isUuid(anchor.id)) {
      throw codeError('ERR_AGENT_ANCHOR_INVALID', 'anchor {type,id} required');
    }
    const rawSelected = Array.isArray(input.selected_ids) ? input.selected_ids : [];
    if (rawSelected.some((id) => !isUuid(id))) {
      throw codeError('ERR_AGENT_SELECTION_INVALID', 'selected_ids must be uuids');
    }
    const selectedIds = dedupePreserveOrder(rawSelected);
    if (selectedIds.length > KERNEL.AGENT_MAX_DELIVERED_IDS) {
      throw codeError('ERR_AGENT_SELECTION_INVALID', `selected_ids exceed AGENT_MAX_DELIVERED_IDS (${KERNEL.AGENT_MAX_DELIVERED_IDS})`);
    }
    if (typeof input.expected_commitment !== 'string' || !SHA256_PATTERN.test(input.expected_commitment)) {
      throw codeError('ERR_AGENT_PREVIEW_STALE', 'expected_commitment required (sha256:...)');
    }
    if (typeof input.expected_projection_commitment !== 'string' || !SHA256_PATTERN.test(input.expected_projection_commitment)) {
      // P0-1：投影正文承诺是强制 CAS 项——正文变化必须使旧运行失效。
      throw codeError('ERR_AGENT_PROJECTION_STALE', 'expected_projection_commitment required (sha256:...)');
    }
    const expectedGeneration = Number(input.expected_generation);
    if (!Number.isInteger(expectedGeneration) || expectedGeneration < 0) {
      throw codeError('ERR_AGENT_GENERATION_STALE', 'expected_generation required');
    }
    const expectedDelivered = Array.isArray(input.expected_delivered_ids) ? input.expected_delivered_ids : [];
    if (expectedDelivered.some((id) => !isUuid(id))) {
      throw codeError('ERR_AGENT_DELIVERED_IDS_STALE', 'expected_delivered_ids must be uuids');
    }

    // 场景工作台 W1：任务指令（需求文本+所选能力+期望产物）。可选；存在时逐字段校验，
    // 能力授权在下方注册表预检里一并执行（未登记/停用 → 零启动）。
    let taskDirective = null;
    if (input.task_directive !== undefined && input.task_directive !== null) {
      const td = input.task_directive;
      if (!td || typeof td !== 'object' || Array.isArray(td)) {
        throw codeError('ERR_PAYLOAD', 'task_directive must be an object');
      }
      const requestText = typeof td.request_text === 'string' ? td.request_text.trim() : '';
      if (!requestText || requestText.length > 2000) {
        throw codeError('ERR_PAYLOAD', 'task_directive.request_text required (1..2000 chars)');
      }
      const capabilityIds = Array.isArray(td.capability_ids) ? td.capability_ids : [];
      if (
        capabilityIds.length > 10
        || capabilityIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 120)
      ) {
        throw codeError('ERR_PAYLOAD', 'task_directive.capability_ids must be <=10 short strings');
      }
      const expectedOutput = td.expected_output === undefined || td.expected_output === null
        ? 'deliberation_note'
        : td.expected_output;
      if (expectedOutput !== 'deliberation_note' && expectedOutput !== 'action_step_draft') {
        throw codeError('ERR_PAYLOAD', 'task_directive.expected_output must be deliberation_note or action_step_draft');
      }
      taskDirective = {
        request_text: requestText,
        capability_ids: dedupePreserveOrder(capabilityIds.map((id) => id.trim())),
        expected_output: expectedOutput,
      };
    }

    // 2-4. 权威存储重读 + 重算 M4 ContextPackagePreview（活体/类型/上限复用 4B 冻结编译器）。
    const store = getDataStorage();
    const generation = store.getGeneration();
    if (generation !== expectedGeneration) {
      throw codeError('ERR_AGENT_GENERATION_STALE', `generation drifted: expected ${expectedGeneration}, actual ${generation}`);
    }
    let preview;
    try {
      preview = KERNEL.compileContextPackagePreview(
        purpose,
        { type: anchor.type, id: anchor.id },
        selectedIds,
        (id) => (store.getObject(id) ?? null),
        generation,
      );
    } catch (err) {
      // 锚点缺失/对象失效/擦除 → 零启动（稳定码透传）。
      throw codeError(stableCodeOf(err, 'ERR_AGENT_PREVIEW_COMPILE_FAILED'), (err && err.message) || 'preview compile failed');
    }

    // 5-6. 活体知识投影（P0-1）：按实际送达 ID 现读正文，正文级 commitment 参与 CAS；
    // 超预算对象进 blocked（不静默截断）。requestedIds=原始请求集（CAS/审计口径），
    // projectedIds=实际带正文条目的 ID——blocked/容器对象不在内，是候选来源子集、
    // Worker 来源门、票据与 delivered_count 的唯一依据。
    const requestedIds = dedupePreserveOrder([preview.anchor.id, ...preview.selected_items.map((item) => item.object_id)]);
    const projection = buildKnowledgeProjection({ store, purpose, preview, deliveredIds: requestedIds });
    const projectedIds = projection.projectedIds;

    // 7. 四重 CAS：selection commitment / generation / delivered ids（含顺序）/ 投影正文全等才继续。
    if (preview.selection_commitment !== input.expected_commitment) {
      throw codeError('ERR_AGENT_PREVIEW_STALE', 'selection commitment drifted; reselect and retry');
    }
    if (!deepEqualIds(requestedIds, expectedDelivered)) {
      throw codeError('ERR_AGENT_DELIVERED_IDS_STALE', 'delivered ids/order drifted from preview');
    }
    if (projection.commitment !== input.expected_projection_commitment) {
      throw codeError('ERR_AGENT_PROJECTION_STALE', 'knowledge projection drifted (object bodies changed); reselect and retry');
    }

    // 8. Capability Registry 预检（缺卡/漂移/停用/越权 → 零启动）。
    let audit;
    try {
      audit = registry.assertInvocation({
        capability_id: KERNEL.AGENT_DELIBERATION_CAPABILITY_ID,
        caller: 'agent-run-broker',
        purpose,
        read_scopes: ['knowledge'],
        write_scopes: ['candidates'],
        network: false,
      });
    } catch (err) {
      throw codeError(stableCodeOf(err, 'ERR_CAPABILITY_DENIED'), (err && err.message) || 'capability denied');
    }

    // 8b. 场景工作台 W1：任务指令引用的能力逐一过注册表（未登记/停用 → 零启动；
    // 授权撤销 = 下一次启动立即失效，正在运行的运行由终局来源活体复核兜底）。
    if (taskDirective) {
      for (const capabilityId of taskDirective.capability_ids) {
        let manifest = null;
        try {
          manifest = registry.get(capabilityId);
        } catch (err) {
          throw codeError(stableCodeOf(err, 'ERR_CAPABILITY_DENIED'), `capability "${capabilityId}" is not available`);
        }
        if (!manifest) {
          throw codeError('ERR_CAPABILITY_DENIED', `capability "${capabilityId}" is not registered`);
        }
        try {
          // 评审 3：按能力自己的权限 envelope 调用（不再统一申请 knowledge→candidates；
          // 本地检索一类「读知识、写 none」的能力不会因写范围被误拒）。
          registry.assertInvocation({
            capability_id: capabilityId,
            caller: 'agent-run-broker',
            purpose,
            read_scopes: Array.isArray(manifest.read_scopes) ? manifest.read_scopes : [],
            write_scopes: Array.isArray(manifest.write_scopes) ? manifest.write_scopes : [],
            network: manifest.network_access && manifest.network_access.enabled === true,
          });
        } catch (err) {
          throw codeError(stableCodeOf(err, 'ERR_CAPABILITY_DENIED'), `capability "${capabilityId}" denied: ${(err && err.message) || 'capability denied'}`);
        }
      }
    }

    // 9. 一次性运行票据（先签发，启动即消费；全文不出 Broker）。
    // W1 最后一轮收口：票据 model_route 由主进程按实际路由判定（真实 provider
    // 需要已消费的运行确认单 + 可用凭据；否则确定性回退）。
    let ticketModelMode = 'deterministic_gateway_double';
    if (typeof resolveModelRouteMode === 'function') {
      try {
        const resolvedMode = resolveModelRouteMode({ purpose, task_directive: taskDirective });
        if (resolvedMode === 'real_provider' || resolvedMode === 'deterministic_gateway_double') {
          ticketModelMode = resolvedMode;
        }
      } catch {
        // 路由判定失败按确定性回退标注（桥侧还会再核验一次）。
      }
    }
    const runId = newId();
    const ticketRecord = issueTicket({
      runId,
      webContentsId,
      sessionId,
      purpose,
      preview,
      capabilityVersion: audit.manifest.version || '1',
      projection,
      modelMode: ticketModelMode,
    });
    const ticket = consumeTicket(ticketRecord.ticket.ticket_id, {
      webContentsId,
      sessionId,
      purpose,
      selectionCommitment: preview.selection_commitment,
      generation,
    });

    // 启动授权卡（W4 第三项）：授权归一化提前到运行记录之前，让「本次请求是否
    // 携带已消费的场景授权」成为运行记录的一部分（摘要里以 scenario_authorized
    // 暴露），从而可在真机上证明授权不跨请求残留。
    const scenarioAuthorization =
      options.scenarioAuthorization && typeof options.scenarioAuthorization === 'object'
        ? {
            confirmation_id: String(options.scenarioAuthorization.confirmation_id ?? ''),
            model_route_commitment: String(options.scenarioAuthorization.model_route_commitment ?? ''),
          }
        : null;

    // P2-2 三次收口（第 1 项）：场景归属随运行记录一起保存。
    // 归属的寿命必须与「这条运行还能不能被读到」一致——主进程台账有上限、会淘汰，
    // 而 runs 里的记录一直可读；把归属放进记录本身，台账淘汰后仍能定位权威实例。
    const sceneOwnership =
      options.sceneOwnership && typeof options.sceneOwnership === 'object' && options.sceneOwnership.instance_id
        ? {
            instance_id: String(options.sceneOwnership.instance_id),
            summary_id: options.sceneOwnership.summary_id ? String(options.sceneOwnership.summary_id) : null,
          }
        : null;

    const runRecord = {
      runId,
      ticketId: ticket.ticket_id,
      windowId: webContentsId,
      sessionId,
      purpose,
      status: 'running',
      anchor: preview.anchor,
      generation,
      selectionCommitment: preview.selection_commitment,
      // FINAL closeout P0-1：requestedIds=请求送达口径（CAS/审计，含 blocked/容器）；
      // deliveredIds=projectedIds（实际获得正文投影的 ID）——候选来源子集、
      // Receipt delivered_count 与摘要 delivered_ids 的唯一依据。
      requestedIds,
      deliveredIds: projectedIds,
      // 投影预算裁决出的 blocked（来源失效/超预算）与预览期 blocked 合并审计。
      blockedItems: [
        ...preview.blocked_items.map((item) => ({ object_id: item.object_id, reason_code: item.reason_code })),
        ...projection.projection.blocked.map((item) => ({ object_id: item.object_id, reason_code: item.reason_code })),
      ],
      projectionCommitment: projection.commitment,
      projectionByteCount: projection.byteCount,
      projectionDeliveredCount: projection.projection.entries.length,
      projectionBlockedCount: projection.blockedCount,
      capabilityAuditId: audit.audit_id,
      events: [],
      candidates: [],
      rejectedCandidates: [],
      permissionDenials: [],
      toolCalls: 0,
      steps: { provider_requests: 0, tool_calls: 0 },
      errorCode: null,
      errorMessage: null,
      startedAt: now().toISOString(),
      finishedAt: null,
      receipt: null,
      workerPid: null,
      modelStats: null,
      modelMode: ticketModelMode,
      // 启动授权卡：本运行是否携带已消费的场景确认单（授权只属于本次请求）。
      scenarioAuthorized: scenarioAuthorization !== null,
      // 场景工作台 W1：本运行的任务指令（需求文本/能力/期望产物；无则 null）。
      taskDirective,
      // P2-2 三次收口（第 1 项）：场景归属随记录保存，寿命与可读性一致。
      sceneOwnership,
      // P11 第四轮收口（卡 2）：外部能力真执行的九字段证据随运行记录保存，
      // 与 task_directive 里的能力 ID 分开——ID 是「请求了什么」，证据是「实际跑了什么」。
      externalCapabilityEvidence: Array.isArray(options.externalCapabilityEvidence)
        ? options.externalCapabilityEvidence.map((ev) => ({
            capability_id: String(ev.capability_id ?? ''),
            capability_version: String(ev.capability_version ?? ''),
            artifact_sha256: String(ev.artifact_sha256 ?? ''),
            rule_version: String(ev.rule_version ?? ''),
            token_count: Number(ev.token_count ?? 0),
            source_char_count: Number(ev.source_char_count ?? 0),
            removed_token_count: Number(ev.removed_token_count ?? 0),
            removed_sample: Array.isArray(ev.removed_sample) ? ev.removed_sample.map(String) : [],
            kept_digest: String(ev.kept_digest ?? ''),
          }))
        : [],
    };
    runs.set(runId, runRecord);
    windowRuns.set(webContentsId, runId);

    // 10. 启动 Pi Harness（A1 冻结件；票据过期随 expires_at 传给 Worker Host，spawn 前拒绝）。
    // W1 最后一轮收口：model_route（票据判定的实际路由）与 scenario_authorization
    // （已消费的运行确认单 + 路由承诺）随请求下发；桥在每次真实外发前核验。
    // 启动授权卡：scenarioAuthorization 已在运行记录之前归一化（见上），这里直接用。
    const controlledRequest = {
      run_id: runId,
      purpose,
      context_package: preview,
      // P0-1：投影随请求下发（Worker 端注入模型输入；A1 legacy 请求无此字段）。
      projection: projection.projection,
      // 场景工作台 W1：任务指令随请求下发（Worker 注入模型输入；确定性双按
      // expected_output 产出对应候选类型）。无任务指令时缺省缺省。
      task_directive: taskDirective ?? undefined,
      model_route: { mode: ticketModelMode },
      scenario_authorization: scenarioAuthorization ?? undefined,
      tool_allowlist: [...BROKER_TOOL_ALLOWLIST],
      timeout_ms: runTimeoutMs,
      max_steps: RUN_MAX_STEPS,
      expires_at: Date.parse(ticket.expires_at),
    };

    // P0-2：后台独立推进；本函数立即返回 running 摘要。
    void executeRun(runRecord, controlledRequest, store);
    return summarizeRun(runRecord);
  }

  async function executeRun(record, controlledRequest, store) {
    const isObjectActive = (id) => {
      const obj = store.getObject(id) ?? null;
      return !!obj && obj.status === 'active';
    };
    try {
      const eventStream = harness.runTask(controlledRequest);
      for await (const event of eventStream) {
        if (record.events.length < RUN_EVENT_LIMIT) record.events.push(event);
        switch (event.type) {
          case 'tool_call_finished':
            record.toolCalls += 1;
            break;
          case 'permission_denied':
            record.permissionDenials.push({ type: event.payload.type, need: event.payload.need, reason: event.payload.reason, at: event.at });
            break;
          case 'candidate_emitted': {
            const verdict = classifyCandidate(event.payload.candidate, {
              runId: record.runId,
              deliveredIds: record.deliveredIds,
              selectionCommitment: record.selectionCommitment,
              generation: record.generation,
              anchorId: record.anchor.id,
              nowMs: now().getTime(),
              isObjectActive,
            });
            if (verdict.ok) {
              record.candidates.push(verdict.candidate);
            } else {
              record.rejectedCandidates.push({ candidate: event.payload.candidate, reason: verdict.reason, at: event.at });
            }
            break;
          }
          case 'run_started':
            record.workerPid = event.payload.worker_pid ?? null;
            record.modelMode = event.payload.model_mode || record.modelMode;
            break;
          case 'run_finished':
            record.status = toReceiptStatus('finished'); // 'completed'（A0 词汇）
            record.steps = event.payload.steps || record.steps;
            record.workerPid = event.payload.worker_pid ?? record.workerPid;
            record.modelStats = event.payload.model_stats || record.modelStats;
            break;
          case 'run_stopped_after_step':
            record.status = toReceiptStatus('stopped_after_step'); // 'stopped'
            record.steps = event.payload.steps || record.steps;
            record.modelStats = event.payload.model_stats || record.modelStats;
            break;
          case 'run_cancelled':
            record.status = 'cancelled';
            record.modelStats = event.payload.model_stats || record.modelStats;
            break;
          case 'run_failed':
            record.status = 'failed';
            record.errorCode = event.payload.code || 'ERR_AGENT_RUNTIME_WORKER_FAILED';
            record.errorMessage = event.payload.message || null;
            record.modelStats = event.payload.model_stats || record.modelStats;
            break;
          case 'run_expired':
            record.status = toReceiptStatus('expired'); // 'failed' + 稳定码保留过期语义
            record.errorCode = 'ERR_AGENT_EXPIRED';
            break;
          default:
            break;
        }
      }
    } catch (err) {
      record.status = 'failed';
      record.errorCode = (err && err.code) || 'ERR_AGENT_BROKER_FAILED';
      record.errorMessage = 'agent run failed (details withheld; see stable error_code)';
    } finally {
      finalizeRun(record, store);
    }
  }

  /**
   * 终局收口：终局 generation 复读 + 来源活体复核（P0-4）→ 实证 Receipt（P0-3）。
   * FINAL closeout P0-2：权威复读（getGeneration/getObject）失败一律 fail-closed——
   * 零候选 + ERR_AGENT_AUTHORITY_UNAVAILABLE + failed 回执 + 窗口槽释放；
   * 存储不可读绝不被解释为“没有变化”；本函数自身绝不向外抛异常。
   */
  function finalizeRun(record, store) {
    try {
      // P0-4：运行结束时再次读取权威 generation；权威变化 → 整批候选判 stale。
      // （不再捕获回退旧 generation——读不到权威就拒绝全部候选。）
      const finalGeneration = store.getGeneration();
      if (finalGeneration !== record.generation) {
        for (const candidate of record.candidates) {
          record.rejectedCandidates.push({ candidate, reason: 'generation_superseded', at: now().toISOString() });
        }
        record.candidates.length = 0;
      } else {
        // 逐候选复核来源仍 active（运行期间被擦除/归档 → 该候选作废）。
        // getObject 抛错同样视为权威不可用 → 整批拒绝（不部分放行）。
        const stillAccepted = [];
        for (const candidate of record.candidates) {
          const sourceIds = candidate.source_refs.map((ref) => ref.object_id);
          const allActive = sourceIds.every((id) => {
            const obj = store.getObject(id) ?? null;
            return !!obj && obj.status === 'active';
          });
          if (allActive) {
            stillAccepted.push(candidate);
          } else {
            record.rejectedCandidates.push({ candidate, reason: 'source_not_active', at: now().toISOString() });
          }
        }
        record.candidates.length = 0;
        record.candidates.push(...stillAccepted);
      }
    } catch {
      // FINAL closeout P0-2：权威不可用 → 全部候选 fail-closed 作废 + failed 终态。
      for (const candidate of record.candidates) {
        record.rejectedCandidates.push({ candidate, reason: 'authority_unavailable', at: now().toISOString() });
      }
      record.candidates.length = 0;
      record.status = 'failed';
      record.errorCode = 'ERR_AGENT_AUTHORITY_UNAVAILABLE';
      record.errorMessage = 'authority verification failed (details withheld; see stable error_code)';
    } finally {
      // 无论终验成功与否：诚实终态 + 释放窗口运行槽（后续可重新启动）。
      if (!record.finishedAt) record.finishedAt = now().toISOString();
      if (windowRuns.get(record.windowId) === record.runId) windowRuns.delete(record.windowId);
      try {
        record.receipt = buildReceipt(record);
      } catch {
        // 回执构建自身失败也不外抛；保留 null 由审计暴露（绝不虚构回执）。
        record.receipt = null;
      }
      // P2-2：终态通知（运行摘要落盘用）。观测面绝不反向影响运行终态与回执——
      // 回调自身异常一律吞掉，记录保持已结算状态。
      if (typeof onRunFinished === 'function') {
        try {
          onRunFinished(record);
        } catch {
          // 观测失败不得改写运行结论。
        }
      }
    }
  }

  /**
   * P0-3：产品 Receipt 只采信宿主验真的执行证据（harness.getRunEvidence →
   * pi-worker-host 校验并覆写过的 Worker 回执）+ 模型桥实测统计；
   * 缺证据的字段如实写 null/false，绝不填理想值。
   */
  function buildReceipt(record) {
    const evidence = harness.getRunEvidence ? harness.getRunEvidence(record.runId) : null;
    const exec = evidence ? evidence.execution_receipt : null;
    const modelStats = (evidence && evidence.model_stats) || record.modelStats || null;
    const emitted = record.candidates.length;
    const receipt = {
      version: KERNEL.AGENT_RUN_RECEIPT_VERSION,
      run_id: record.runId,
      purpose: record.purpose,
      status: record.status,
      runtime: 'pi-agent-core',
      engine: (exec && exec.engine) || {
        package_version: KERNEL.AGENT_RUNTIME_PINNED.package_version,
        commit_sha: KERNEL.AGENT_RUNTIME_PINNED.commit_sha,
        integrity: KERNEL.AGENT_RUNTIME_PINNED.integrity,
        adapter_version: KERNEL.AGENT_RUNTIME_PINNED.adapter_version,
      },
      // FINAL closeout P1-2：仅当宿主验真证据在场（exec.engine 由 pi-worker-host
      // 逐文件验真后覆写）才为 true；否则 pinned 常量只是“计划使用的引擎”身份。
      engine_verified: !!(exec && exec.engine),
      // 实测 PID；无证据（提前失败/取消未出帧）→ null，不虚构。
      worker_pid: (exec && Number.isInteger(exec.worker_pid) ? exec.worker_pid : null) ?? record.workerPid ?? null,
      model_mode: (exec && exec.model_mode) || record.modelMode,
      context: {
        selection_commitment: record.selectionCommitment,
        generation: record.generation,
        anchor_id: record.anchor.id,
        delivered_count: record.deliveredIds.length,
        blocked_count: record.blockedItems.length,
      },
      // 宿主验真的步数优先；无证据 → 运行期聚合值。
      steps: (exec && exec.steps) || record.steps,
      candidates: {
        emitted,
        accepted: 0, // M5D 冻结口径：A2 仍不晋升任何候选
        rejected: record.rejectedCandidates.length,
      },
      permissions: {
        requested: record.permissionDenials.length,
        denied: record.permissionDenials.length,
        // 权限消费取 Worker 实测；无证据 → 0（未观测到消费）。
        consumed: (exec && exec.permissions && Number.isInteger(exec.permissions.consumed) ? exec.permissions.consumed : 0),
      },
      // P0-3：只有宿主实测 true 才可签 true；无证据/TERMINATION_PENDING 一律 false。
      temp_dir_cleaned: !!(exec && exec.temp_dir_cleaned === true),
      error_code: record.errorCode,
      started_at: record.startedAt,
      finished_at: record.finishedAt,
      duration_ms: Math.max(0, Date.parse(record.finishedAt) - Date.parse(record.startedAt)),
    };
    const parsed = KERNEL.AgentRunReceiptSchema.safeParse(receipt);
    return parsed.success ? parsed.data : receipt;
  }

  function summarizeRun(record) {
    const evidence = harness.getRunEvidence ? harness.getRunEvidence(record.runId) : null;
    return {
      run_id: record.runId,
      status: record.status,
      purpose: record.purpose,
      anchor: record.anchor,
      generation: record.generation,
      selection_commitment: record.selectionCommitment,
      projection_commitment: record.projectionCommitment,
      projection_bytes: record.projectionByteCount,
      projection_entry_count: record.projectionDeliveredCount,
      projection_blocked_count: record.projectionBlockedCount,
      delivered_ids: [...record.deliveredIds],
      blocked_items: record.blockedItems.map((item) => ({ object_id: item.object_id, reason_code: item.reason_code })),
      capability_audit_id: record.capabilityAuditId,
      ticket_consumed: true,
      candidates: record.candidates.map((candidate) => ({
        candidate_id: candidate.candidate_id,
        type: candidate.type,
        title: candidate.title,
        statement_kind: candidate.statement_kind,
        source_object_ids: candidate.source_refs.map((ref) => ref.object_id),
        status: candidate.status,
        expires_at: candidate.expires_at,
      })),
      rejected_candidate_count: record.rejectedCandidates.length,
      rejected_reasons: record.rejectedCandidates.map((item) => item.reason),
      permission_denials: record.permissionDenials.map((denial) => ({ type: denial.type, need: denial.need, reason: denial.reason })),
      tool_calls: record.toolCalls,
      steps: record.steps,
      worker_pid: (evidence && evidence.execution_receipt && evidence.execution_receipt.worker_pid) ?? record.workerPid ?? null,
      // P0-3：清理状态只采信宿主实测证据；无证据时如实 null，不签理想值。
      temp_dir_cleaned: (evidence && evidence.execution_receipt) ? evidence.execution_receipt.temp_dir_cleaned === true : null,
      // FINAL closeout P1-2：执行实证引擎标识（宿主验真在场才 true）。
      engine_verified: !!(evidence && evidence.execution_receipt && evidence.execution_receipt.engine),
      model_stats: (evidence && evidence.model_stats) || record.modelStats,
      // 场景工作台 W1：本运行的任务指令快照（需求文本/能力/期望产物；无则 null）。
      task_directive: record.taskDirective
        ? {
            request_text: record.taskDirective.request_text,
            capability_ids: [...record.taskDirective.capability_ids],
            expected_output: record.taskDirective.expected_output,
          }
        : null,
      // W1 最后一轮收口：运行实际使用的模型路线（真实 provider 仅限已确认
      // 场景运行；无凭据/路由不可用 → deterministic_gateway_double）。
      model_mode: record.modelMode,
      // 启动授权卡：本运行是否由已核验的场景确认单授权（普通思辨恒为 false）。
      // 真机据此证明授权不跨请求残留。
      scenario_authorized: record.scenarioAuthorized === true,
      // P11 第四轮收口（卡 2）：外部能力真执行证据随运行摘要回读——
      // 用户可核对实际版本/制品摘要/剔除规模，而不是只有能力 ID。
      external_capability_evidence: Array.isArray(record.externalCapabilityEvidence)
        ? record.externalCapabilityEvidence.map((ev) => ({ ...ev }))
        : [],
      error_code: record.errorCode,
      started_at: record.startedAt,
      finished_at: record.finishedAt,
      receipt_available: !!record.receipt,
    };
  }

  function cancelRun({ webContentsId, runId } = {}) {
    assertTrustedWindow(webContentsId);
    // renderer 只知道窗口；runId 缺省时取消该窗口的当前运行。
    const targetRunId = runId || windowRuns.get(webContentsId);
    if (!targetRunId) return false;
    const record = runs.get(targetRunId);
    if (!record || record.windowId !== webContentsId) {
      throw codeError('ERR_AGENT_RUN_UNKNOWN', 'run not found for this window');
    }
    if (record.status !== 'running') return false;
    const ticketRecord = tickets.get(record.ticketId);
    if (ticketRecord) ticketRecord.ticket.cancel_requested = true;
    // P0-5：harness.cancel 同时 SIGKILL Worker 并 abort 父进程模型桥（迟到响应丢弃）。
    harness.cancel(record.runId);
    return true;
  }

  /**
   * W4 收口 2：放弃前的运行状态核对端口——区分「运行不存在（可能已随上一生命周期
   * 结束）」「运行属于其他窗口（归属不符，硬错误）」「本窗口运行（带当前状态与任务
   * 指令）」。取消动作的归属核验与终态如实回读都以此为准，不再吞异常装成功。
   */
  function getRunState({ webContentsId, runId } = {}) {
    assertTrustedWindow(webContentsId);
    if (!runId) return null;
    const record = runs.get(runId);
    if (!record) return null;
    // P2-2 三次收口（第 1 项）：把场景归属一并回传。归属存在运行记录里，
    // 所以「运行还能读到」就一定「归属还能定位」——台账淘汰不影响这条通道。
    const sceneOwnership = record.sceneOwnership
      ? {
          instance_id: String(record.sceneOwnership.instance_id),
          summary_id: record.sceneOwnership.summary_id ?? null,
          window_id: record.windowId,
        }
      : null;
    if (record.windowId !== webContentsId) return { owned: false, status: record.status, scene_ownership: sceneOwnership };
    return {
      owned: true,
      status: record.status,
      scene_ownership: sceneOwnership,
      task_directive: record.taskDirective
        ? { request_text: record.taskDirective.request_text, capability_ids: [...record.taskDirective.capability_ids], expected_output: record.taskDirective.expected_output }
        : null,
    };
  }

  /**
   * P2-2 二次收口（第 1 项）：取消请求省略 run_id 时，主进程必须先知道「这一取消会
   * 落到哪条运行」，才能按权威归属核验——否则带 B 实例、省略运行 ID 的请求会默默
   * 落到窗口当前运行（真机反例：取消掉了 A）。本端口只解析，不产生任何副作用。
   */
  function getWindowRunId(webContentsId) {
    assertTrustedWindow(webContentsId);
    return windowRuns.get(webContentsId) || null;
  }

  function getRunStatus({ webContentsId, runId }) {
    const record = getRunRecordForWindow(webContentsId, runId);
    return summarizeRun(record);
  }

  function getRunReceipt({ webContentsId, runId }) {
    const record = getRunRecordForWindow(webContentsId, runId);
    if (!record.receipt) throw codeError('ERR_AGENT_RECEIPT_PENDING', 'run has not reached a terminal state yet');
    return record.receipt;
  }

  /** 窗口关闭 / 退出收敛：取消在跑运行 + 撤销该窗口全部未消费票据。 */
  function closeWindow(webContentsId) {
    assertTrustedWindow(webContentsId);
    const activeRunId = windowRuns.get(webContentsId);
    if (activeRunId) {
      const record = runs.get(activeRunId);
      if (record && record.status === 'running') {
        const ticketRecord = tickets.get(record.ticketId);
        if (ticketRecord) ticketRecord.ticket.cancel_requested = true;
        harness.cancel(activeRunId);
      }
      windowRuns.delete(webContentsId);
    }
    for (const record of tickets.values()) {
      if (record.ticket.window_id === webContentsId) revokeTicket(record, 'window_closed');
    }
  }

  function closeAll() {
    for (const webContentsId of [...windowRuns.keys()]) closeWindow(webContentsId);
    for (const record of tickets.values()) revokeTicket(record, 'broker_closed');
  }

  function getStatus() {
    return {
      runtime: 'pi-agent-core',
      adapter_version: KERNEL.AGENT_RUNTIME_PINNED.adapter_version,
      capability_id: KERNEL.AGENT_DELIBERATION_CAPABILITY_ID,
      active_runs: [...windowRuns.values()],
      tickets_outstanding: [...tickets.values()].filter((record) => !record.consumedAt && !record.revokedAt).length,
      runs_total: runs.size,
      // P11：注入清单里登记失败的条目（外部能力卡缺失/被篡改等）。
      // 如实上报而不是静默丢弃——运行入口「看得见推荐池却起不来」必须能查。
      skipped_capabilities: skippedCapabilityIds.map((item) => ({ ...item })),
      harness: harness.getStatus(),
    };
  }

  return {
    startRun,
    cancelRun,
    getRunState,
    getRunStatus,
    getRunReceipt,
    getWindowRunId,
    closeWindow,
    closeAll,
    getStatus,
    // P11 收口第 3 项：运行期补登记能力（同进程安装后立即可调用）。
    registerCapabilitySet,
    // 仅供验证/测试使用：票据签发/消费规则与内部状态。
    _test: {
      tickets,
      runs,
      windowRuns,
      issueTicket,
      consumeTicket,
      registry,
      harness,
      BROKER_TOOL_ALLOWLIST,
    },
  };
}

module.exports = { createAgentRunBroker, classifyCandidate };
