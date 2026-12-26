'use strict';

/**
 * M5B Scene Broker（主进程私有，m01421 §三）。
 *
 * 职责边界：
 * - 可信身份与票据真实性：票据只存在主进程私有 Map，从不下发 renderer；
 * - 一次性消费：每张票消费一次即失效；错窗口/错会话/错 purpose/错 commitment/
 *   过期/重复消费/撤销后重放/会话关闭后重放全部 fail-closed；
 * - Scene 退出立即撤销未消费票据；
 * - M5A registry.assertInvocation 继续负责 Manifest 合同预检；本 Broker 只管
 *   可信身份与票据，两者缺一不可。
 *
 * 依赖注入（便于无 Electron 单测）：Schema 来自 kernel 单一权威；时钟与 id 生成可注入。
 */

const SESSION_STATUSES = ['active', 'exited', 'cancelled', 'failed'];

function toIso(value) {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  return String(value);
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return Date.parse(String(value));
}

function fail(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function createSceneBroker({
  sceneManifestSchema,
  sceneSessionSchema,
  ticketSchema,
  receiptSchema,
  contextPackageSchema,
  handoffPackageSchema,
  handoffTicketSchema,
  now,
  ttlMs = 300000,
  handoffTtlMs = 600000,
  newId,
}) {
  if (typeof now !== 'function') throw fail('ERR_PAYLOAD');
  if (typeof newId !== 'function') throw fail('ERR_PAYLOAD');
  for (const schema of [sceneManifestSchema, sceneSessionSchema, ticketSchema, receiptSchema, contextPackageSchema]) {
    if (!schema || typeof schema.safeParse !== 'function') throw fail('ERR_PAYLOAD');
  }
  // M5D：交接包/票据 Schema 也来自 kernel 单一权威。可选注入——未注入时交接
  // 通道整体停用（fail-closed），M5B 既有装配不受影响；生产 controller 必注入。
  for (const schema of [handoffPackageSchema, handoffTicketSchema]) {
    if (schema && typeof schema.safeParse !== 'function') throw fail('ERR_PAYLOAD');
  }
  const handoffEnabled = !!(handoffPackageSchema && handoffTicketSchema);

  /** @type {Map<string, object>} session_id -> session 审计记录（含票据索引） */
  const sessions = new Map();
  /** @type {Map<string, object>} ticket_id -> ticket（主进程私有，从不下发） */
  const tickets = new Map();
  /** @type {Map<string, object>} handoff ticket_id -> {ticket, package}（M5D 一次性跨场景交接） */
  const handoffTickets = new Map();

  function normalizeNow() {
    return toMs(now());
  }

  function sessionPublic(session) {
    return sceneSessionSchema.parse({
      version: 'gp-scene-session-v1',
      session_id: session.session_id,
      scene_id: session.scene_id,
      web_contents_id: session.web_contents_id,
      purpose: session.purpose,
      status: session.status,
      context_package_ref: session.context_package_ref ?? undefined,
      world_scope: session.world_scope ?? undefined,
      handoff_ref: session.handoff_ref ?? undefined,
      created_at: toIso(session.created_at),
      exited_at: session.exited_at === null ? null : toIso(session.exited_at),
      issued_ticket_ids: [...session.issued_ticket_ids],
    });
  }

  /**
   * 创建会话。学习室传 contextPackage；世界舱传 world（topic/time_window/domains，
   * commitment 由调用方先算好放入 worldCommitment 字段作票据绑定）；M5D 纵贯学习室
   * 传 handoff（{handoff_id,ticket_id,commitment,signal_id,provider}）。
   */
  function createSession({ manifest, purpose, contextPackage, world, handoff, webContentsId }) {
    const parsedManifest = sceneManifestSchema.safeParse(manifest);
    if (!parsedManifest.success) throw fail('ERR_SCENE_MANIFEST');
    const manifestValue = parsedManifest.data;
    if (!manifestValue.allowed_purposes.includes(purpose)) throw fail('ERR_SCENE_PURPOSE');
    if (!Number.isInteger(webContentsId) || webContentsId < 0) throw fail('ERR_SCENE_WINDOW');

    let contextPackageRef = null;
    let worldScope = null;
    let handoffRef = null;
    if (world && typeof world === 'object') {
      if (typeof world.topic !== 'string' || world.topic.length === 0) throw fail('ERR_SCENE_CONTEXT_PACKAGE');
      if (world.time_window !== '24h' && world.time_window !== '7d') throw fail('ERR_SCENE_CONTEXT_PACKAGE');
      if (!Array.isArray(world.domains) || world.domains.length === 0 || world.domains.length > 8) {
        throw fail('ERR_SCENE_CONTEXT_PACKAGE');
      }
      worldScope = { topic: world.topic, time_window: world.time_window, domains: [...world.domains] };
    } else if (handoff && typeof handoff === 'object') {
      handoffRef = {
        handoff_id: String(handoff.handoff_id || ''),
        ticket_id: String(handoff.ticket_id || ''),
        commitment: String(handoff.commitment || ''),
        signal_id: String(handoff.signal_id || ''),
        provider: String(handoff.provider || ''),
      };
    } else {
      const parsedPackage = contextPackageSchema.safeParse(contextPackage);
      if (!parsedPackage.success) throw fail('ERR_SCENE_CONTEXT_PACKAGE');
      const pkg = parsedPackage.data;
      contextPackageRef = {
        selection_commitment: pkg.selection_commitment,
        generation: pkg.generation,
        anchor_id: pkg.anchor.id,
      };
    }

    const createdAt = normalizeNow();
    const session = {
      session_id: newId('scn'),
      scene_id: manifestValue.scene_id,
      web_contents_id: webContentsId,
      purpose,
      status: 'active',
      context_package_ref: contextPackageRef,
      world_scope: worldScope,
      handoff_ref: handoffRef,
      created_at: createdAt,
      exited_at: null,
      issued_ticket_ids: [],
      audit_ids: [],
      candidate_stats: { emitted: 0, accepted: 0, rejected: 0 },
      worker_evidence: null,
      connector_evidence: null,
      error_code: null,
      manifest: manifestValue,
    };
    sessions.set(session.session_id, session);
    return { session, sessionView: sessionPublic(session) };
  }

  function requireActiveSession(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    if (session.status !== 'active') throw fail('ERR_SCENE_SESSION_CLOSED');
    return session;
  }

  function issueTicket({
    sessionId,
    webContentsId,
    capabilityId,
    capabilityVersion,
    modelAccess,
    readScopes,
    writeScopes,
    network,
    worldBinding,
  }) {
    const session = requireActiveSession(sessionId);
    if (session.web_contents_id !== webContentsId) throw fail('ERR_SCENE_WINDOW');
    if (session.issued_ticket_ids.length >= 16) throw fail('ERR_SCENE_TICKET_LIMIT');
    const issuedAt = normalizeNow();
    const scopesFromManifest =
      session.manifest && session.manifest.context_package ? { read: ['knowledge'], write: ['scene_workspace'] } : { read: ['external_public_signals'], write: ['scene_workspace'] };
    const readList = Array.isArray(readScopes) && readScopes.length > 0 ? readScopes : scopesFromManifest.read;
    const writeList = Array.isArray(writeScopes) && writeScopes.length > 0 ? writeScopes : scopesFromManifest.write;
    const networkValue =
      network && typeof network === 'object'
        ? { enabled: Boolean(network.enabled), domains: Array.isArray(network.domains) ? [...network.domains] : [] }
        : { enabled: false, domains: [] };
    const ticket = {
      version: 'gp-scene-ticket-v1',
      ticket_id: newId('tkt'),
      scene_id: session.scene_id,
      scene_session_id: session.session_id,
      web_contents_id: session.web_contents_id,
      capability_id: String(capabilityId),
      capability_version: String(capabilityVersion),
      purpose: session.purpose,
      selection_commitment:
        session.context_package_ref !== null
          ? session.context_package_ref.selection_commitment
          : String((worldBinding && worldBinding.commitment) || ''),
      generation:
        session.context_package_ref !== null
          ? session.context_package_ref.generation
          : Number.isFinite(worldBinding && worldBinding.generation)
            ? worldBinding.generation
            : -1,
      read_scopes: readList,
      write_scopes: writeList,
      network: networkValue,
      world_binding:
        worldBinding && typeof worldBinding === 'object' && worldBinding.topic
          ? { topic: String(worldBinding.topic), time_window: worldBinding.time_window === '7d' ? '7d' : '24h' }
          : undefined,
      model_access:
        modelAccess && typeof modelAccess === 'object'
          ? { allowed: Boolean(modelAccess.allowed), via: modelAccess.via === 'model_gateway_proxy' ? 'model_gateway_proxy' : 'deterministic_double' }
          : { allowed: false, via: 'deterministic_double' },
      issued_at: issuedAt,
      expires_at: issuedAt + ttlMs,
      consumed_at: null,
      revoked: false,
    };
    const parsed = ticketSchema.safeParse({
      ...ticket,
      issued_at: toIso(ticket.issued_at),
      expires_at: toIso(ticket.expires_at),
    });
    if (!parsed.success) throw fail('ERR_SCENE_TICKET_INVALID');
    tickets.set(ticket.ticket_id, ticket);
    session.issued_ticket_ids.push(ticket.ticket_id);
    return { ticket_id: ticket.ticket_id, expires_at: toIso(ticket.expires_at) };
  }

  /**
   * 一次性消费票据。任何绑定不一致都 fail-closed，且不泄露具体哪一项不匹配之外的信息。
   * 绑定来源二选一：学习室传 contextPackage（重过 CP Schema）；世界舱传 binding
   * （{selection_commitment, generation}，由调用方以同一 world identity 算出）。
   */
  function consumeTicket({ ticketId, sessionId, webContentsId, capabilityId, purpose, contextPackage, binding }) {
    const ticket = tickets.get(ticketId);
    if (!ticket) throw fail('ERR_SCENE_TICKET_UNKNOWN');
    if (ticket.revoked) throw fail('ERR_SCENE_TICKET_REVOKED');
    if (ticket.consumed_at !== null) throw fail('ERR_SCENE_TICKET_CONSUMED');
    if (normalizeNow() > ticket.expires_at) throw fail('ERR_SCENE_TICKET_EXPIRED');
    if (ticket.scene_session_id !== sessionId) throw fail('ERR_SCENE_TICKET_SESSION');
    if (ticket.web_contents_id !== webContentsId) throw fail('ERR_SCENE_TICKET_WINDOW');
    if (ticket.capability_id !== capabilityId) throw fail('ERR_SCENE_TICKET_CAPABILITY');
    if (ticket.purpose !== purpose) throw fail('ERR_SCENE_TICKET_PURPOSE');

    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    if (session.status !== 'active') throw fail('ERR_SCENE_SESSION_CLOSED');

    // 绑定核验：commitment 与 generation 必须与会话签发时一致。
    let commitment = null;
    let generation = null;
    if (binding && typeof binding === 'object') {
      commitment = typeof binding.selection_commitment === 'string' ? binding.selection_commitment : null;
      generation = Number.isInteger(binding.generation) ? binding.generation : null;
    } else if (contextPackage && typeof contextPackage === 'object') {
      const parsed = contextPackageSchema.safeParse(contextPackage);
      if (parsed.success) {
        commitment = parsed.data.selection_commitment;
        generation = parsed.data.generation;
      }
    }
    if (commitment !== ticket.selection_commitment || generation !== ticket.generation) {
      throw fail('ERR_SCENE_TICKET_CONTEXT');
    }

    ticket.consumed_at = normalizeNow();
    return { ticket, session };
  }

  function revokeSessionTickets(sessionId) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    let revoked = 0;
    for (const ticketId of session.issued_ticket_ids) {
      const ticket = tickets.get(ticketId);
      if (ticket && !ticket.revoked && ticket.consumed_at === null) {
        ticket.revoked = true;
        revoked += 1;
      }
    }
    return revoked;
  }

  // ==================== M5D：一次性跨场景交接票据 ====================

  /**
   * 签发交接票据：controller 先用 kernel Schema 校验交接包（含来源会话/候选归属），
   * broker 只负责私有保存、TTL 与一次性语义。renderer 仅拿到不透明 ticket_id。
   */
  function issueHandoffTicket(handoffPackage) {
    if (!handoffEnabled) throw fail('ERR_SCENE_HANDOFF_DISABLED');
    const parsed = handoffPackageSchema.safeParse(handoffPackage);
    if (!parsed.success) throw fail('ERR_SCENE_HANDOFF_INVALID');
    const pkg = parsed.data;
    const sourceSession = sessions.get(pkg.source.session_id);
    if (!sourceSession) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    if (sourceSession.status !== 'active') throw fail('ERR_SCENE_SESSION_CLOSED');
    if (sourceSession.scene_id !== pkg.source.scene_id) throw fail('ERR_SCENE_HANDOFF_SOURCE');
    if (sourceSession.web_contents_id !== pkg.web_contents_id) throw fail('ERR_SCENE_WINDOW');
    const issuedAt = normalizeNow();
    const ticket = {
      version: 'gp-scene-handoff-v1',
      ticket_id: newId('hnd'),
      handoff_id: pkg.handoff_id,
      source_scene_id: pkg.source.scene_id,
      source_session_id: pkg.source.session_id,
      source_run_id: pkg.source.run_id,
      source_candidate_id: pkg.source.candidate_id,
      target_scene_id: pkg.target.scene_id,
      purpose: pkg.target.purpose,
      web_contents_id: pkg.web_contents_id,
      commitment: pkg.commitment,
      issued_at: issuedAt,
      expires_at: issuedAt + handoffTtlMs,
      consumed_at: null,
      revoked: false,
    };
    const parsedTicket = handoffTicketSchema.safeParse({
      ...ticket,
      issued_at: toIso(ticket.issued_at),
      expires_at: toIso(ticket.expires_at),
    });
    if (!parsedTicket.success) throw fail('ERR_SCENE_HANDOFF_INVALID');
    handoffTickets.set(ticket.ticket_id, { ticket, package: pkg });
    return {
      ticket_id: ticket.ticket_id,
      expires_at: toIso(ticket.expires_at),
      preview: {
        title: pkg.signal.title,
        provider: pkg.signal.provider,
        original_source_url: pkg.signal.original_source_url,
        published_at: pkg.signal.published_at,
        observed_at: pkg.signal.observed_at,
        freshness_state: pkg.signal.freshness_state,
        freshness_basis: pkg.signal.freshness_basis,
      },
    };
  }

  /**
   * 一次性消费交接票据。renderer 只提交 ticket_id + 目标场景/目的 + 预览承诺；
   * 来源会话/运行/候选归属以主进程私有记录为准（renderer 不可伪造）。
   * 错窗口/错目标/错目的/错 commitment/过期/重放/撤销一律 fail-closed。
   */
  function consumeHandoffTicket({ ticketId, webContentsId, targetSceneId, purpose, commitment }) {
    if (!handoffEnabled) throw fail('ERR_SCENE_HANDOFF_DISABLED');
    const record = handoffTickets.get(ticketId);
    if (!record) throw fail('ERR_SCENE_HANDOFF_TICKET_UNKNOWN');
    const { ticket, package: pkg } = record;
    // 目标场景不匹配优先于票据状态判定：错误目标不得探知票据是否已消费/撤销。
    if (ticket.target_scene_id !== targetSceneId) throw fail('ERR_SCENE_HANDOFF_TARGET');
    if (ticket.revoked) throw fail('ERR_SCENE_HANDOFF_TICKET_REVOKED');
    if (ticket.consumed_at !== null) throw fail('ERR_SCENE_HANDOFF_TICKET_CONSUMED');
    if (normalizeNow() > ticket.expires_at) throw fail('ERR_SCENE_HANDOFF_TICKET_EXPIRED');
    if (ticket.web_contents_id !== webContentsId) throw fail('ERR_SCENE_HANDOFF_WINDOW');
    if (ticket.purpose !== purpose) throw fail('ERR_SCENE_HANDOFF_PURPOSE');
    if (typeof commitment !== 'string' || ticket.commitment !== commitment) throw fail('ERR_SCENE_HANDOFF_COMMITMENT');
    // 来源会话必须仍然存在且已正常完成（防"来源场景退出后继续使用"）。
    const sourceSession = sessions.get(ticket.source_session_id);
    if (!sourceSession) throw fail('ERR_SCENE_HANDOFF_SESSION');
    if (sourceSession.status !== 'active') throw fail('ERR_SCENE_HANDOFF_SESSION');
    ticket.consumed_at = normalizeNow();
    pkg.consumed_at = ticket.consumed_at;
    return { package: pkg, sourceSession };
  }

  /** 来源场景退出/窗口关闭时撤销未消费的交接票据。 */
  function revokeHandoffTicketsForSession(sessionId) {
    let revoked = 0;
    for (const record of handoffTickets.values()) {
      if (record.ticket.source_session_id === sessionId && !record.ticket.revoked && record.ticket.consumed_at === null) {
        record.ticket.revoked = true;
        revoked += 1;
      }
    }
    return revoked;
  }

  /**
   * P0-7：撤销本会话全部未消费交接票据，并返回被撤销票据的来源候选身份，
   * 供 controller 精确回滚"已接受"状态（消费掉的不回滚——学习确实发生了）。
   */
  function revokeUnconsumedHandoffTickets(sessionId) {
    const rolledBack = [];
    for (const record of handoffTickets.values()) {
      if (record.ticket.source_session_id === sessionId && !record.ticket.revoked && record.ticket.consumed_at === null) {
        record.ticket.revoked = true;
        rolledBack.push({
          ticket_id: record.ticket.ticket_id,
          run_id: record.ticket.source_run_id,
          candidate_id: record.ticket.source_candidate_id,
        });
      }
    }
    return rolledBack;
  }

  /** 会话是否仍处于 active（交接预览的来源会话门禁用）。 */
  function isSessionActive(sessionId) {
    const session = sessions.get(sessionId);
    return Boolean(session && session.status === 'active');
  }

  /**
   * 第三轮收口（P0-B）：来源场景结束即清除交接包正文（signal：标题/摘要/URL 等），
   * 只保留最小票据墓碑/审计字段（id、承诺、时间戳、来源/目标标识）。
   * 此后任何路径都无法再从 broker 读回信号正文。
   */
  function stripHandoffPackagesForSession(sessionId) {
    let stripped = 0;
    for (const record of handoffTickets.values()) {
      if (record.ticket.source_session_id === sessionId && record.package && record.package.signal !== undefined) {
        record.package = { ...record.package, signal: null };
        stripped += 1;
      }
    }
    return stripped;
  }

  /** 主进程侧读取交接包（学习室预览/启动核验用）；不向 renderer 暴露内部记录。 */
  function getHandoffRecord(ticketId) {
    return handoffTickets.get(ticketId) ?? null;
  }

  function recordAuditIds(sessionId, auditIds) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    for (const id of auditIds) {
      if (Number.isInteger(id) && id >= 0) session.audit_ids.push(id);
    }
  }

  function recordCandidateResult(sessionId, kind) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    if (kind === 'emitted') session.candidate_stats.emitted += 1;
    else if (kind === 'accepted') session.candidate_stats.accepted += 1;
    else if (kind === 'rejected') session.candidate_stats.rejected += 1;
    else throw fail('ERR_PAYLOAD');
  }

  function recordWorkerEvidence(sessionId, evidence) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    session.worker_evidence = evidence;
  }

  function recordConnectorEvidence(sessionId, evidence) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    session.connector_evidence = evidence;
  }

  function recordSessionError(sessionId, code) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    session.error_code = code;
  }

  function endSession(sessionId, status) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    if (!SESSION_STATUSES.includes(status)) throw fail('ERR_PAYLOAD');
    if (session.status === 'active') {
      session.status = status;
      session.exited_at = normalizeNow();
    }
    const revoked = revokeSessionTickets(sessionId);
    // M5D：来源场景结束即撤销未消费的交接票据（目标会话无交接票据，零影响）。
    const revokedHandoff = revokeHandoffTicketsForSession(sessionId);
    // 第三轮收口（P0-B）：来源场景结束即清除交接包正文，只留最小票据墓碑/审计字段。
    const strippedHandoff = stripHandoffPackagesForSession(sessionId);
    return { session, revokedTickets: revoked, revokedHandoffTickets: revokedHandoff, strippedHandoffPackages: strippedHandoff };
  }

  function closeWindow(webContentsId) {
    const closed = [];
    for (const session of sessions.values()) {
      if (session.web_contents_id === webContentsId && session.status === 'active') {
        const result = endSession(session.session_id, 'exited');
        closed.push(result.session.session_id);
      }
    }
    return closed;
  }

  function buildReceipt(sessionId, { runId, status, connectorEvidence = null, handoffEvidence = null }) {
    const session = sessions.get(sessionId);
    if (!session) throw fail('ERR_SCENE_SESSION_UNKNOWN');
    let ticketsConsumed = 0;
    let ticketsRevoked = 0;
    for (const ticketId of session.issued_ticket_ids) {
      const ticket = tickets.get(ticketId);
      if (!ticket) continue;
      if (ticket.consumed_at !== null) ticketsConsumed += 1;
      if (ticket.revoked) ticketsRevoked += 1;
    }
    const finishedAt = normalizeNow();
    const receipt = receiptSchema.parse({
      version: 'gp-scene-receipt-v1',
      receipt_id: newId('rcp'),
      scene_id: session.scene_id,
      scene_session_id: session.session_id,
      purpose: session.purpose,
      run_id: String(runId),
      status,
      started_at: toIso(session.created_at),
      finished_at: toIso(finishedAt),
      audit_ids: [...session.audit_ids],
      candidates_emitted: session.candidate_stats.emitted,
      candidates_accepted: session.candidate_stats.accepted,
      candidates_rejected: session.candidate_stats.rejected,
      tickets_issued: session.issued_ticket_ids.length,
      tickets_consumed: ticketsConsumed,
      tickets_revoked: ticketsRevoked,
      worker_evidence: session.worker_evidence,
      connector_evidence: connectorEvidence ?? null,
      handoff_evidence: handoffEvidence ?? null,
      error_code: session.error_code,
      temporary_permissions_revoked: true,
    });
    return receipt;
  }

  function getSession(sessionId) {
    const session = sessions.get(sessionId);
    return session ? sessionPublic(session) : null;
  }

  function activeSessionsForWindow(webContentsId) {
    const result = [];
    for (const session of sessions.values()) {
      if (session.web_contents_id === webContentsId && session.status === 'active') {
        result.push(sessionPublic(session));
      }
    }
    return result;
  }

  return {
    createSession,
    issueTicket,
    consumeTicket,
    revokeSessionTickets,
    issueHandoffTicket,
    consumeHandoffTicket,
    revokeHandoffTicketsForSession,
    revokeUnconsumedHandoffTickets,
    getHandoffRecord,
    recordAuditIds,
    recordCandidateResult,
    isSessionActive,
    recordWorkerEvidence,
    recordConnectorEvidence,
    recordSessionError,
    endSession,
    closeWindow,
    buildReceipt,
    getSession,
    activeSessionsForWindow,
  };
}

module.exports = { createSceneBroker, SCENE_BROKER_TTL_MS_DEFAULT: 300000 };
