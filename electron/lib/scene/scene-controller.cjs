'use strict';

/**
 * M5B Scene Controller（主进程编排，m01421；closeout 收紧见 HANDOVER M5B-1 §十）。
 *
 * 职责：
 * - Context Package 执行绑定（§四）：renderer 只提交 anchor/selected_ids 与「预览凭据」
 *   （expected_commitment + expected_generation）；主进程重读权威对象重新编译 CP，并与
 *   用户确认过的预览身份做 CAS 比对——任一不一致返回 ERR_SCENE_PREVIEW_STALE，
 *   Worker 启动次数为 0，不签发/消费任何执行票据。renderer 自带的完整包内容一律不采信。
 * - 可信票据（§三）：经 Scene Broker 签发/消费一次性票据；M5A registry 做合同预检。
 * - 独立 Worker（§五）：经 scene-worker-host 生成纯 Node 子进程执行 pinned OpenMAIC；
 *   引擎产物先逐文件 SHA-256 验真（漂移 → ERR_SCENE_ENGINE_DRIFT）；Worker 结果走严格
 *   Schema 并绑定 run/session/engine；engine 证据由宿主生成，不采信 Worker 自报。
 * - 输出边界（§六）：Worker 大纲 → ≤2 条 CandidateEnvelope；source_refs 只包含实际
 *   交付给 Worker 的条目；投影截断/超限阻断显式暴露给 UI，不做静默截断。
 * - SceneReceipt（§三）：退出时汇总审计 id/候选计数/票据计数/worker 证据；退出前等待
 *   Worker 子进程真正退出。
 *
 * 本模块不写 kernel、不接触模型密钥、不向 renderer 下发票据或 vendor 路径。
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const { createNetworkGateway } = require('./network-gateway.cjs');
const { createWorldConnector } = require('./world-connector.cjs');

const SCENE_ID = 'learning-room';
const CANDIDATE_TTL_MS = 600000;
// M5C：世界舱外部响应字节上限（与 NetworkGateway 默认一致；显式传入防漂移）。
const WORLD_NETWORK_MAX_BYTES = 8 * 1024 * 1024;

/** 生产传输：Electron 主进程 net.fetch（Chromium 栈，走系统代理）；单测注入 fetchImpl。 */
function defaultWorldFetch() {
  try {
    const electron = require('electron');
    if (electron && electron.net && typeof electron.net.fetch === 'function') {
      return electron.net.fetch.bind(electron.net);
    }
  } catch {
    /* 非 Electron 主进程（单测环境） */
  }
  return globalThis.fetch.bind(globalThis);
}

function stableErrorCode(error) {
  const code = error && typeof error.code === 'string' ? error.code : error && error.message ? error.message : '';
  return /^ERR_[A-Z0-9_]+$/.test(code) ? code : 'ERR_SCENE_INTERNAL';
}

function clampText(value, max) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function createSceneController({ bundle, getDataStorage, runWorker, vendorRoot, now, ttlMs = 300000, workerExitWaitMs = 3000, delayFn, fetchImpl, connectorFactory }) {
  if (!bundle || typeof bundle.compileContextPackagePreview !== 'function') throw new Error('ERR_PAYLOAD');
  if (typeof getDataStorage !== 'function') throw new Error('ERR_PAYLOAD');
  if (typeof runWorker !== 'function') throw new Error('ERR_PAYLOAD');
  if (typeof now !== 'function') now = () => new Date(); // 测试/简化调用方兜底；生产由 scene-runtime 注入

  // M5A 能力注册中心：先登记外部项目事实卡，再登记能力 Manifest（缺卡/漂移 fail-closed）。
  const registry = bundle.createCapabilityRegistry({ now });
  registry.registerReferenceCard(bundle.OPENMAIC_PROJECT_REFERENCE_CARD);
  registry.register(bundle.OPENMAIC_CAPABILITY_MANIFEST);
  // M5C 世界舱：仅当 bundle 提供能力 Manifest 时启用（M5B 专用测试替身可省略）。
  // closeout 裁决 m04527：World Monitor 降级为设计参照；连接器改用官方公开来源，
  // 无外部项目事实卡（source_projects=[]），无凭据、无跨场景状态。
  const worldEnabled = Boolean(bundle.WORLD_CABIN_CAPABILITY_MANIFEST);
  if (worldEnabled) {
    registry.register(bundle.WORLD_CABIN_CAPABILITY_MANIFEST);
  }

  // M5C：网络网关（出站域名白名单=能力 Manifest allowlist）。连接器按每次运行新建（P0-2：无跨场景状态）。
  const worldGateway = worldEnabled
    ? createNetworkGateway({
        fetchImpl: fetchImpl || defaultWorldFetch(),
        allowedDomains: [...bundle.WORLD_CABIN_CAPABILITY_MANIFEST.network_access.allowlist],
        maxBytes: WORLD_NETWORK_MAX_BYTES,
      })
    : null;
  function buildWorldConnector() {
    return connectorFactory
      ? connectorFactory({ gateway: worldGateway, now })
      : createWorldConnector({ gateway: worldGateway, now });
  }

  // Scene Broker：可信身份与一次性票据。
  const { createSceneBroker } = require('./scene-broker.cjs');
  const broker = createSceneBroker({
    sceneManifestSchema: bundle.SceneManifestSchema,
    sceneSessionSchema: bundle.SceneSessionSchema,
    ticketSchema: bundle.CapabilityInvocationTicketSchema,
    receiptSchema: bundle.SceneReceiptSchema,
    contextPackageSchema: bundle.ContextPackagePreviewSchema,
    handoffPackageSchema: bundle.SceneHandoffPackageSchema,
    handoffTicketSchema: bundle.SceneHandoffTicketSchema,
    now,
    ttlMs,
    handoffTtlMs: bundle.HANDOFF_TICKET_TTL_MS,
    newId: () => crypto.randomUUID(),
  });

  const sceneManifest = {
    version: 'gp-scene-manifest-v1',
    scene_id: SCENE_ID,
    title: '互动学习室（OpenMAIC 真实引擎）',
    entry_type: 'user_initiated',
    // M5D：学习室同时承接知识复习（M5B）与外部信号学习（M5D 纵贯）两种目的。
    allowed_purposes: ['knowledge_review', 'external_signal_learning'],
    context_package: { read_only: true, requires_explicit_selection: true, max_items: 12 },
    forbidden_reads: ['documents', 'evidence_vault', 'ics_raw', 'actions', 'reflections', 'other_conversations'],
    memory: { temporary_only: true, writes_long_term: false },
    max_candidates: 2,
    candidate_types: ['learning_outline', 'action_step'],
    auto_create_objects: false,
    capability_id: bundle.OPENMAIC_CAPABILITY_MANIFEST.capability_id,
    engine: {
      kind: 'openmaic',
      project_id: 'THU-MAIC/OpenMAIC',
      commit_sha: bundle.OPENMAIC_PINNED_COMMIT_SHA,
      adapter_version: bundle.OPENMAIC_ADAPTER_VERSION,
    },
    timeout_ms: bundle.SCENE_WORKER_TIMEOUT_MS,
  };

  // M5C 世界舱 Manifest：联网只读连接器场景（world_exploration）。
  // 惰性构建：仅在世界能力存在时使用（M5B 专用测试替身缺少 WORLD_CABIN_* 常量）。
  const WORLD_SCENE_ID = 'world-cabin';
  function buildWorldManifest() {
    return {
      version: 'gp-scene-manifest-v1',
      scene_id: WORLD_SCENE_ID,
      title: '世界视野舱（官方公开来源只读信号）',
      entry_type: 'user_initiated',
      allowed_purposes: ['world_exploration'],
      world_query: {
        topic: bundle.WORLD_TOPIC,
        time_windows: [...bundle.WORLD_TIME_WINDOWS],
        max_items: bundle.WORLD_MAX_ITEMS,
        display_max: bundle.WORLD_DISPLAY_MAX,
      },
      forbidden_reads: ['documents', 'evidence_vault', 'ics_raw', 'actions', 'reflections', 'other_conversations', 'personal_model'],
      memory: { temporary_only: true, writes_long_term: false },
      max_candidates: bundle.WORLD_DISPLAY_MAX,
      candidate_types: ['world_signal'],
      auto_create_objects: false,
      capability_id: bundle.WORLD_CABIN_CAPABILITY_MANIFEST.capability_id,
      engine: {
        kind: 'connector',
        project_id: bundle.WORLD_CABIN_CONNECTOR_PROJECT_ID,
        adapter_version: bundle.WORLD_CABIN_ADAPTER_VERSION,
      },
      timeout_ms: 60000,
    };
  }

  /** 世界舱预览身份（commitment 绑定域）：主题/时间窗/出站域名/上限。 */
  function worldPreviewIdentity(timeWindow) {
    return {
      scene_id: WORLD_SCENE_ID,
      purpose: 'world_exploration',
      topic: bundle.WORLD_TOPIC,
      time_window: timeWindow === '7d' ? '7d' : '24h',
      domains: [...bundle.WORLD_SOURCE_DOMAINS],
      max_items: bundle.WORLD_MAX_ITEMS,
      display_max: bundle.WORLD_DISPLAY_MAX,
    };
  }

  /** 世界舱预览承诺：对预览身份做稳定序列化后取 sha256（与 M4C commitment 同风格）。 */
  function worldCommitment(timeWindow) {
    const identity = worldPreviewIdentity(timeWindow);
    const canonical = JSON.stringify(identity);
    return `sha256:${crypto.createHash('sha256').update(canonical).digest('hex')}`;
  }

  function currentGeneration() {
    try {
      const store = getDataStorage();
      return typeof store.getGeneration === 'function' ? store.getGeneration() : 0;
    } catch {
      return 0;
    }
  }

  /** run_id -> 运行时状态（主进程私有） */
  const runs = new Map();
  /** session_id -> run_id */
  const sessionRuns = new Map();
  /** M5D：scene_draft_id -> 场景内临时行动草稿（主进程私有；确认后消费，退出/关窗即弃） */
  const sceneDrafts = new Map();
  /** M5D closeout（P0-4）：`run_id:candidate_id` -> 已签发交接票据（同候选仅一张，防无限签票） */
  const handoffTicketsByCandidate = new Map();

  /** 草稿的 renderer 安全视图（出处字段只读展示，不可由 renderer 回写）。 */
  function sceneDraftViewOf(draft) {
    return {
      draft_id: draft.draft_id,
      run_id: draft.run_id,
      session_id: draft.session_id,
      candidate_id: draft.candidate_id,
      confirmed: draft.consumed,
      // M5D closeout（P0-1）：renderer 冻结提交代次，确认时随信封上送做 CAS。
      generation: currentGeneration(),
      citation_title: draft.citation_title,
      citation: { ...draft.citation },
      action: { ...draft.action },
      created_at: new Date(draft.created_at).toISOString(),
    };
  }

  /** M5D closeout（P0-4）：交接证据必须能精确回指来源世界舱运行（Receipt 审计链闭合）。 */
  function handoffEvidenceOf(runtime) {
    if (!runtime.handoff) return null;
    const source = runtime.handoff.source || {};
    return {
      handoff_id: runtime.handoff.handoff_id,
      ticket_id: runtime.handoff.ticket_id,
      commitment: runtime.handoff.commitment,
      signal_id: runtime.handoff.signal.signal_id,
      provider: runtime.handoff.signal.provider,
      source_scene_id: source.scene_id ?? WORLD_SCENE_ID,
      source_scene_session_id: source.session_id,
      source_run_id: source.run_id,
      source_candidate_id: source.candidate_id,
    };
  }

  /**
   * M5D closeout（P0-7，第三轮修订）：来源场景收敛前，撤销全部未消费交接票据，
   * 并把候选的临时"已接受"状态精确回滚——候选回到未裁决。
   * accepted 计数自第三轮起只在票据成功消费时增加（P0-C），未消费票据从不推高计数，
   * 因此这里无需（也不应）回滚计数。已消费的票据不回滚（学习确实发生了）。
   */
  function rollbackUnconsumedHandoffs(runtime) {
    let revoked;
    try {
      revoked = broker.revokeUnconsumedHandoffTickets(runtime.session_id);
    } catch {
      return;
    }
    for (const entry of revoked) {
      handoffTicketsByCandidate.delete(`${entry.run_id}:${entry.candidate_id}`);
      if (runtime.decisions && runtime.decisions[entry.candidate_id] === 'accept') {
        delete runtime.decisions[entry.candidate_id];
      }
      const candidate = runtime.candidates.find((item) => item.candidate_id === entry.candidate_id);
      if (candidate && candidate.status === 'accepted') candidate.status = 'pending';
    }
  }

  function vendorConfigured() {
    if (typeof vendorRoot !== 'string' || vendorRoot.length === 0) return false;
    try {
      return fs.existsSync(path.join(vendorRoot, 'packages', '@openmaic', 'generation', 'dist', 'index.js'));
    } catch {
      return false;
    }
  }

  function describe() {
    return {
      ok: true,
      scene: {
        scene_id: sceneManifest.scene_id,
        title: sceneManifest.title,
        purpose: sceneManifest.allowed_purposes[0],
        context_package: sceneManifest.context_package,
        forbidden_reads: sceneManifest.forbidden_reads,
        memory: sceneManifest.memory,
        max_candidates: sceneManifest.max_candidates,
        auto_create_objects: sceneManifest.auto_create_objects,
      },
      capability: {
        capability_id: bundle.OPENMAIC_CAPABILITY_MANIFEST.capability_id,
        version: bundle.OPENMAIC_CAPABILITY_MANIFEST.version,
        category: bundle.OPENMAIC_CAPABILITY_MANIFEST.category,
        read_scopes: bundle.OPENMAIC_CAPABILITY_MANIFEST.read_scopes,
        write_scopes: bundle.OPENMAIC_CAPABILITY_MANIFEST.write_scopes,
        network_access: { enabled: false },
        model: 'worker_local_deterministic_double（Worker 本地确定性测试双；本片未接真实模型，也未接 ModelGateway 代理）',
      },
      sandbox: {
        engine_artifacts: 'sha256 manifest verified before every launch（漂移即拒绝启动）',
        fs_read: ['pinned openmaic vendor', 'worker temp dir'],
        fs_write: ['worker temp dir'],
        child_process: 'denied (node permission model)',
        worker_threads: 'denied (node permission model)',
        network: 'entry-level capability removal（入口层拆除断网；OS 级网络隔离为后续里程碑硬门）',
      },
      engine: {
        kind: 'openmaic',
        project_id: 'THU-MAIC/OpenMAIC',
        commit_sha: bundle.OPENMAIC_PINNED_COMMIT_SHA,
        version: bundle.OPENMAIC_PINNED_VERSION,
        adapter_version: bundle.OPENMAIC_ADAPTER_VERSION,
        vendor_configured: vendorConfigured(),
      },
      ...(worldEnabled
        ? {
            world: {
              scene_id: buildWorldManifest().scene_id,
              title: buildWorldManifest().title,
              purpose: 'world_exploration',
              topic: bundle.WORLD_TOPIC,
              time_windows: [...bundle.WORLD_TIME_WINDOWS],
              domains: [...bundle.WORLD_SOURCE_DOMAINS],
              max_items: bundle.WORLD_MAX_ITEMS,
              display_max: bundle.WORLD_DISPLAY_MAX,
              requires_credentials: false,
              credential_note: '无需凭据（arXiv/GitHub 官方公开接口；无令牌、无 API Key、无跨场景状态）',
              data_retention: '外部信号只进会话内存；退出即弃；不写长期记忆或行动/知识对象',
              engine: {
                kind: 'connector',
                project_id: bundle.WORLD_CABIN_CONNECTOR_PROJECT_ID,
                version: 'official-public-api',
                adapter_version: bundle.WORLD_CABIN_ADAPTER_VERSION,
              },
            },
          }
        : {}),
    };
  }

  function activeRunForWindow(webContentsId) {
    for (const run of runs.values()) {
      if (run.web_contents_id === webContentsId && run.status === 'running') return run;
    }
    return null;
  }

  /**
   * 严格投影（§四，第二次短收口 P0-2）：只带显式选择对象的最小字段；**不做任何
   * 静默截断**——正文完整送达；单项超预算或累计超预算的条目进入 blocked
   * （SCENE_PROJECTION_BUDGET_EXCEEDED），不送 Worker、也不得进入候选 source_refs。
   * 锚点（首项）优先保留。
   */
  function buildProjection(pkg, store) {
    const items = [];
    const deliveredIds = [];
    const blocked = [];
    let totalBytes = 0;
    for (const item of pkg.selected_items) {
      const obj = store.getObject(item.object_id);
      if (!obj) continue; // 来源失效：已由 CP 编译器记入 blocked_items
      const isUnit = item.object_type === 'knowledge_unit';
      const raw = isUnit ? String(obj.content ?? '') : String(obj.practice_result ?? '');
      const title = isUnit ? clampText(obj.title || '未命名知识', 120) : '实践证据';
      const entry = {
        object_id: item.object_id,
        object_type: item.object_type,
        title,
        summary: raw,
        key_points: [],
        bytes: Buffer.byteLength(raw, 'utf-8'),
      };
      const candidate = { anchor_title: items.length > 0 ? items[0].title : title, items: [...items, entry] };
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf-8') > bundle.SCENE_PROJECTION_MAX_BYTES) {
        blocked.push({ object_id: item.object_id, reason_code: 'SCENE_PROJECTION_BUDGET_EXCEEDED' });
        continue;
      }
      items.push(entry);
      deliveredIds.push(item.object_id);
      totalBytes += entry.bytes;
    }
    const projection = { anchor_title: items.length > 0 ? items[0].title : '学习主题', items };
    return { projection, deliveredIds, blocked, totalBytes };
  }

  /**
   * Worker 句柄归一化：生产宿主返回 {promise, cancel, pid}；测试双可能只返回
   * 裸 Promise（无取消能力）。统一成句柄形状，controller 只依赖句柄契约。
   */
  function normalizeWorkerHandle(handle) {
    if (handle && typeof handle === 'object' && typeof handle.then === 'function') {
      return { promise: handle, cancel: () => undefined, pid: -1 };
    }
    return handle;
  }

  function outlineToEnvelope(outline, index, deliveredIds, pkg, anchorTitle, handoff = null) {
    const candidateType = index === 0 ? 'learning_outline' : 'action_step';
    const title = clampText(outline.title || `学习环节 ${index + 1}`, 200);
    const summary = clampText(outline.description || outline.title || '学习建议', 2000);
    // 措辞门（§六）：宣称掌握/评分/人格/凭据形文本一律拒绝。
    try {
      bundle.assertSceneWording(`${title}\n${summary}\n${(outline.key_points || []).join('\n')}`);
    } catch {
      return { error: 'ERR_SCENE_WORDING' };
    }
    // M5D：handoff 运行没有 Context Package——承诺绑定交接包，来源引用为空
    //（外部 signal ID/URL 不得塞进 UUID source_refs）。
    const selectionCommitment = handoff ? handoff.commitment : pkg.selection_commitment;
    const generation = handoff ? handoff.generation : pkg.generation;
    const sourceRefs = handoff ? [] : deliveredIds.slice(0, 12);
    const envelope = {
      version: 'gp-scene-candidate-v1',
      candidate_id: crypto.randomUUID(),
      candidate_type: candidateType,
      title,
      summary,
      // source_refs 只能来自 Worker 实际收到的完整条目集合（closeout P0-4）。
      source_refs: sourceRefs,
      selection_commitment: selectionCommitment,
      generation,
      engine: {
        kind: 'openmaic',
        project_id: 'THU-MAIC/OpenMAIC',
        commit_sha: bundle.OPENMAIC_PINNED_COMMIT_SHA,
        adapter_version: bundle.OPENMAIC_ADAPTER_VERSION,
      },
      evidence: {
        facts: [
          handoff
            ? `由 pinned OpenMAIC（${bundle.OPENMAIC_PINNED_COMMIT_SHA.slice(0, 12)}）独立 Worker 生成；输入为用户一次性交接的外部信号（${clampText(handoff.ref.provider, 40)}），模型为 Worker 本地确定性测试双`
            : `由 pinned OpenMAIC（${bundle.OPENMAIC_PINNED_COMMIT_SHA.slice(0, 12)}）独立 Worker 生成；模型为 Worker 本地确定性测试双，未调用真实模型`,
        ].slice(0, 8),
        inferences: [`该建议基于显式选择材料「${clampText(anchorTitle, 80)}」推断，需你确认后才会使用`].slice(0, 8),
      },
      expires_at: new Date(Date.now() + CANDIDATE_TTL_MS).toISOString(),
      status: 'pending',
      simulated: false,
    };
    if (handoff) envelope.handoff_ref = handoff.ref;
    const parsed = bundle.SceneCandidateEnvelopeSchema.safeParse(envelope);
    if (!parsed.success) return { error: 'ERR_SCENE_CANDIDATE_INVALID' };
    return { envelope: parsed.data };
  }

  /**
   * 场景包编译（start/preview 共用）：校验场景与窗口、去重选择、重读权威对象并
   * 重新编译 CP（renderer 的完整包内容一律不采信）。超过 12 项的选择进 blocked_items。
   */
  function compileScenePackage(input, webContentsId) {
    if (!input || typeof input !== 'object') return { ok: false, code: 'ERR_PAYLOAD' };
    if (input.scene_id !== SCENE_ID) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    if (!Number.isInteger(webContentsId) || webContentsId < 0) return { ok: false, code: 'ERR_SCENE_WINDOW' };
    const purpose = 'knowledge_review';
    const anchorUnitId = typeof input.anchor_unit_id === 'string' ? input.anchor_unit_id : '';
    // 只去重，不预截断：超过 12 项的选择必须进 blocked_items（§四"不得静默省略"）。
    // 防御性上限 512：再多的输入直接按超限登记，不进编译器。
    const deduped = (Array.isArray(input.selected_ids) ? input.selected_ids : [])
      .filter((x) => typeof x === 'string' && x.length > 0)
      .filter((x, i, arr) => arr.indexOf(x) === i);
    const overflowIds = deduped.slice(512);
    const selectedIds = deduped.slice(0, 512);
    const store = getDataStorage();
    const generation = typeof store.getGeneration === 'function' ? store.getGeneration() : 0;
    let pkg;
    try {
      pkg = bundle.compileContextPackagePreview(
        purpose,
        { type: 'knowledge_unit', id: anchorUnitId },
        selectedIds,
        (id) => store.getObject(id) ?? null,
        generation,
      );
      if (overflowIds.length > 0) {
        pkg = {
          ...pkg,
          blocked_items: [
            ...pkg.blocked_items,
            ...overflowIds.map((object_id) => ({ object_id, reason_code: 'CONTEXT_DRAFT_LIMIT_EXCEEDED' })),
          ],
        };
      }
    } catch {
      return { ok: false, code: 'ERR_SCENE_CONTEXT_PACKAGE' };
    }
    return { ok: true, pkg, store, anchorUnitId, purpose };
  }

  /**
   * 启动前投影预览（第二次短收口 P0-2）：在用户点击"开始"之前给出投影预算——
   * 完整送达项、被阻断项与原因、实际字节数。只读，不建会话、不签票据、不启 Worker。
   * M5C：世界舱走 worldPreview（主题/时间窗/出站域名/上限 + commitment）。
   */
  function preview(input, webContentsId) {
    if (input && input.scene_id === WORLD_SCENE_ID) return worldPreview(input, webContentsId);
    // M5D：学习室交接预览（只读，不消费票据）。
    if (input && typeof input.handoff_ticket_id === 'string' && input.handoff_ticket_id) {
      return handoffPreview(input, webContentsId);
    }
    const compiled = compileScenePackage(input, webContentsId);
    if (!compiled.ok) return { ok: false, code: compiled.code };
    const { pkg, store } = compiled;
    const { deliveredIds, blocked, totalBytes } = buildProjection(pkg, store);
    return {
      ok: true,
      scene_id: SCENE_ID,
      context_package: {
        selection_commitment: pkg.selection_commitment,
        generation: pkg.generation,
        anchor_id: pkg.anchor.id,
        selected_count: pkg.selected_items.length,
        blocked_items: pkg.blocked_items,
      },
      projection: {
        delivered_ids: deliveredIds,
        delivered_count: deliveredIds.length,
        blocked_items: blocked.map((item) => ({ ...item })),
        total_bytes: totalBytes,
        max_bytes: bundle.SCENE_PROJECTION_MAX_BYTES,
      },
    };
  }

  /** 世界舱预览（只读）：不建会话、不签票据、不发任何网络请求。 */
  function worldPreview(input, webContentsId) {
    if (!worldGateway) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    if (!Number.isInteger(webContentsId) || webContentsId < 0) return { ok: false, code: 'ERR_SCENE_WINDOW' };
    if (input && input.time_window !== undefined && input.time_window !== '24h' && input.time_window !== '7d') {
      return { ok: false, code: 'ERR_PAYLOAD' };
    }
    const timeWindow = input && input.time_window === '7d' ? '7d' : '24h';
    return {
      ok: true,
      scene_id: WORLD_SCENE_ID,
      purpose: 'world_exploration',
      generation: currentGeneration(),
      world: {
        ...worldPreviewIdentity(timeWindow),
        // 预览承诺：用户确认后必须原样回传（start 时 CAS，任一不一致 → ERR_SCENE_PREVIEW_STALE）。
        selection_commitment: worldCommitment(timeWindow),
        requires_credentials: false,
        credential_note: '无需凭据（arXiv/GitHub 官方公开接口；无令牌、无 API Key、无跨场景状态）',
        data_retention: '外部信号只进会话内存；退出即弃；不写长期记忆或行动/知识对象',
        request_shape: {
          method: 'GET',
          param_kind: 'topic/time-window/language',
          max_items: bundle.WORLD_MAX_ITEMS,
          max_bytes: WORLD_NETWORK_MAX_BYTES,
        },
      },
    };
  }

  /**
   * M5C 世界舱执行：联网只读连接器（主进程出站，官方公开接口，免凭据）。
   * 连接器按每次运行新建（closeout P0-2：无跨场景共享状态/令牌）。
   * 预览 CAS 覆盖 commitment/generation/topic/time_window/domains；任一不一致
   * → ERR_SCENE_PREVIEW_STALE，网络请求 0 次、票据 0 签发 0 消费、候选 0 生成。
   */
  function startWorld(input, webContentsId) {
    if (!worldGateway) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    if (!Number.isInteger(webContentsId) || webContentsId < 0) return { ok: false, code: 'ERR_SCENE_WINDOW' };
    const active = activeRunForWindow(webContentsId);
    if (active) return { ok: false, code: 'ERR_SCENE_BUSY' };
    if (input && input.time_window !== undefined && input.time_window !== '24h' && input.time_window !== '7d') {
      return { ok: false, code: 'ERR_PAYLOAD' };
    }
    const timeWindow = input && input.time_window === '7d' ? '7d' : '24h';
    const commitment = worldCommitment(timeWindow);
    const generation = currentGeneration();
    const domains = [...bundle.WORLD_SOURCE_DOMAINS];

    const expectedCommitment = typeof input.expected_commitment === 'string' ? input.expected_commitment : '';
    const expectedGeneration = Number.isInteger(input.expected_generation) ? input.expected_generation : -1;
    const expectedTopic = typeof input.expected_topic === 'string' ? input.expected_topic : '';
    const expectedWindow = typeof input.expected_time_window === 'string' ? input.expected_time_window : '';
    const expectedDomains = Array.isArray(input.expected_domains) ? input.expected_domains : [];
    const domainsMatch = expectedDomains.length === domains.length && expectedDomains.every((d, i) => d === domains[i]);
    if (
      !/^sha256:[0-9a-f]{64}$/.test(expectedCommitment) ||
      expectedGeneration < 0 ||
      expectedCommitment !== commitment ||
      expectedGeneration !== generation ||
      expectedTopic !== bundle.WORLD_TOPIC ||
      expectedWindow !== timeWindow ||
      !domainsMatch
    ) {
      return { ok: false, code: 'ERR_SCENE_PREVIEW_STALE' };
    }

    // M5A 合同预检（联网能力；审计 id 进 SceneReceipt）。
    let auditId = null;
    try {
      const result = registry.assertInvocation({
        capability_id: bundle.WORLD_CABIN_CAPABILITY_MANIFEST.capability_id,
        caller: 'scene:world-cabin',
        purpose: 'M5C world exploration read',
        read_scopes: ['external_public_signals'],
        write_scopes: ['scene_workspace'],
        network: true,
        network_domains: domains,
      });
      auditId = result.audit_id;
    } catch (error) {
      return { ok: false, code: stableErrorCode(error) };
    }

    // 会话 + 一次性票据（绑定 scene/session/window/purpose/domains/topic/time-window/expiry）。
    let sessionId = null;
    try {
      const created = broker.createSession({
        manifest: buildWorldManifest(),
        purpose: 'world_exploration',
        world: { topic: bundle.WORLD_TOPIC, time_window: timeWindow, domains },
        webContentsId,
      });
      sessionId = created.session.session_id;
      broker.recordAuditIds(sessionId, auditId === null ? [] : [auditId]);
      const ticket = broker.issueTicket({
        sessionId,
        webContentsId,
        capabilityId: bundle.WORLD_CABIN_CAPABILITY_MANIFEST.capability_id,
        capabilityVersion: bundle.WORLD_CABIN_CAPABILITY_MANIFEST.version,
        modelAccess: { allowed: false, via: 'deterministic_double' },
        readScopes: ['external_public_signals'],
        writeScopes: ['scene_workspace'],
        network: { enabled: true, domains },
        worldBinding: { topic: bundle.WORLD_TOPIC, time_window: timeWindow, commitment, generation },
      });
      broker.consumeTicket({
        ticketId: ticket.ticket_id,
        sessionId,
        webContentsId,
        capabilityId: bundle.WORLD_CABIN_CAPABILITY_MANIFEST.capability_id,
        purpose: 'world_exploration',
        binding: { selection_commitment: commitment, generation },
      });
    } catch (error) {
      if (sessionId) {
        try {
          broker.endSession(sessionId, 'failed');
        } catch {
          /* 尽力 */
        }
      }
      return { ok: false, code: stableErrorCode(error) };
    }

    const runId = `run-${crypto.randomUUID()}`;
    const runtime = {
      session_id: sessionId,
      run_id: runId,
      scene_id: WORLD_SCENE_ID,
      web_contents_id: webContentsId,
      status: 'running',
      candidates: [],
      decisions: {},
      worker_evidence: null,
      connector_evidence: null,
      receipt: null,
      error_code: null,
      projection_blocked: [],
      projection_delivered_count: 0,
      started_at: Date.now(),
      workerHandle: null,
      pkg: null,
      anchor_title: null,
      anchor_unit_id: null,
      audit_ids: auditId === null ? [] : [auditId],
    };
    runs.set(runId, runtime);
    sessionRuns.set(sessionId, runId);

    // 连接器执行（主进程出站；AbortSignal 真实取消；票据已一次性消费）。
    // closeout P0-2：连接器按每次运行新建——无跨场景共享令牌/请求状态。
    const worldConnector = buildWorldConnector();
    const abortController = new AbortController();
    const connectorPromise = Promise.resolve()
      .then(() =>
        worldConnector.readSignals({
          topic: bundle.WORLD_TOPIC,
          timeWindow,
          maxItems: bundle.WORLD_MAX_ITEMS,
          signal: abortController.signal,
        })
      )
      .then((outcome) => {
        if (finalizedReceipts.has(runId)) return outcome;
        runtime.connector_evidence = {
          provider: outcome.provider,
          endpoints: outcome.endpoints,
          observed_at: outcome.observed_at,
          item_count: outcome.item_count,
        };
        try {
          broker.recordConnectorEvidence(sessionId, { ...runtime.connector_evidence });
        } catch {
          /* 尽力 */
        }
        if (runtime.status === 'cancelled') return outcome;
        const displayed = outcome.signals.slice(0, bundle.WORLD_DISPLAY_MAX);
        const expiresAt = new Date(now().getTime() + CANDIDATE_TTL_MS).toISOString();
        for (const signal of displayed) {
          const envelope = {
            version: bundle.SCENE_CANDIDATE_VERSION,
            candidate_id: crypto.randomUUID(),
            candidate_type: 'world_signal',
            title: signal.title,
            summary: signal.summary_or_excerpt,
            source_refs: [],
            selection_commitment: commitment,
            generation,
            engine: {
              kind: 'connector',
              project_id: bundle.WORLD_CABIN_CONNECTOR_PROJECT_ID,
              adapter_version: bundle.WORLD_CABIN_ADAPTER_VERSION,
            },
            evidence: {
              facts: [
                `provider: ${signal.provider}`,
                `freshness: ${signal.freshness_state}`,
                `source_kind: ${signal.source_kind}`,
                `statement_kind: ${signal.statement_kind}`,
              ],
              inferences: [],
            },
            expires_at: expiresAt,
            status: 'pending',
            simulated: false,
            world_signal: signal,
          };
          const parsed = bundle.SceneCandidateEnvelopeSchema.safeParse(envelope);
          if (!parsed.success) continue; // 严格 Schema 拒收即跳过，绝不产非法候选
          runtime.candidates.push(parsed.data);
          try {
            broker.recordCandidateResult(sessionId, 'emitted');
          } catch {
            /* 尽力 */
          }
        }
        runtime.status = 'completed';
        return outcome;
      })
      .catch((error) => {
        if (finalizedReceipts.has(runId)) return undefined;
        if (abortController.signal.aborted) {
          // 用户取消不是系统失败。
          runtime.status = 'cancelled';
          runtime.error_code = null;
        } else {
          runtime.status = 'failed';
          runtime.error_code = stableErrorCode(error);
          try {
            broker.recordSessionError(sessionId, runtime.error_code);
          } catch {
            /* 尽力 */
          }
        }
        return undefined;
      });
    runtime.workerHandle = { promise: connectorPromise, cancel: () => abortController.abort(), pid: -1 };

    return {
      ok: true,
      run_id: runId,
      session_id: sessionId,
      scene_id: WORLD_SCENE_ID,
      purpose: 'world_exploration',
      world: { topic: bundle.WORLD_TOPIC, time_window: timeWindow, domains, max_items: bundle.WORLD_MAX_ITEMS, display_max: bundle.WORLD_DISPLAY_MAX },
    };
  }

  // ── M5D：跨场景一次性交接（世界舱 → 互动学习室） ─────────────────────

  /** 交接承诺：绑定交接身份与全部信号字段（防篡改/防偷换）。 */
  function handoffCommitment(core) {
    return `sha256:${crypto.createHash('sha256').update(JSON.stringify(core)).digest('hex')}`;
  }

  /**
   * M5D 确认一：用户在世界舱选中一条信号并点击"进入互动学习室"。
   * 只签发一次性交接票据：不写业务对象、不建行动/知识/context_input，
   * generation 与业务存储文件保持不变。renderer 只拿不透明 ticket_id 与安全预览。
   *
   * M5D closeout（P0-4）：签票即"选择并交接"——同一候选只允许一张未消费票据
   *（重复点击返回同一张），已消费后禁止再签（不能生成无限票据）；
   * 已裁决（ignored/rejected/accepted）的候选禁止交接。
   */
  function requestHandoff(input, webContentsId) {
    if (!bundle.SceneHandoffPackageSchema) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    if (!input || input.scene_id !== WORLD_SCENE_ID) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    const runId = typeof input.run_id === 'string' ? input.run_id : '';
    const candidateId = typeof input.candidate_id === 'string' ? input.candidate_id : '';
    const runtime = runs.get(runId);
    if (!runtime || runtime.web_contents_id !== webContentsId) return { ok: false, code: 'ERR_SCENE_RUN_UNKNOWN' };
    if (runtime.scene_id !== WORLD_SCENE_ID) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    if (runtime.status !== 'completed') return { ok: false, code: 'ERR_SCENE_RUN_NOT_COMPLETED' };
    const candidate = runtime.candidates.find((item) => item.candidate_id === candidateId);
    if (!candidate || candidate.candidate_type !== 'world_signal' || !candidate.world_signal) {
      return { ok: false, code: 'ERR_SCENE_CANDIDATE_UNKNOWN' };
    }
    // 同一候选一次交接：已有未消费票据 → 原样返回同一张（先于"已裁决"判定，
    // 否则签票时记下的 accept 会挡住用户对同一张票据的重复点击/丢响应重试）；
    // 已消费 → 稳定拒绝（不能生成无限票据）。
    const ticketKey = `${runId}:${candidateId}`;
    const existing = handoffTicketsByCandidate.get(ticketKey);
    if (existing) {
      if (existing.consumed) return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_CONSUMED' };
      return {
        ok: true,
        ticket_id: existing.ticket_id,
        expires_at: existing.expires_at,
        preview: existing.preview,
        handoff_id: existing.handoff_id,
        commitment: existing.commitment,
        replayed: true,
      };
    }
    if (candidate.status !== 'pending') return { ok: false, code: 'ERR_SCENE_CANDIDATE_DECIDED' };
    // decide() 只写 decisions 映射、不改 candidate.status——被忽略/拒绝的候选 status 仍是
    // pending，因此必须同时检查裁决映射（否则 ignored 候选仍可被交接）。
    const decision = runtime.decisions ? runtime.decisions[candidateId] : undefined;
    if (decision === 'reject') return { ok: false, code: 'ERR_SCENE_CANDIDATE_DECIDED' };
    // P0-7：唯一权威的"接受"路径是 SceneDecide(accept)。签票本身不改变候选状态——
    // 未裁决候选直接拒绝（ERR_SCENE_CANDIDATE_NOT_ACCEPTED），避免"签票即接受"造成
    // 来源 Receipt 与真实学习事实不符。
    if (decision !== 'accept') {
      return { ok: false, code: 'ERR_SCENE_CANDIDATE_NOT_ACCEPTED', message: '候选尚未被接受（先在场景内裁决 accept 后才能交接）' };
    }
    const signal = candidate.world_signal;
    const handoffId = crypto.randomUUID();
    const issuedMs = now().getTime();
    const expiresMs = issuedMs + bundle.HANDOFF_TICKET_TTL_MS;
    const source = { scene_id: WORLD_SCENE_ID, session_id: runtime.session_id, run_id: runId, candidate_id: candidateId };
    const target = { scene_id: SCENE_ID, purpose: bundle.HANDOFF_PURPOSE };
    const commitment = handoffCommitment({ handoff_id: handoffId, source, target, signal });
    const handoffPackage = {
      version: 'gp-scene-handoff-v1',
      handoff_id: handoffId,
      source,
      target,
      web_contents_id: webContentsId,
      signal,
      commitment,
      issued_at: new Date(issuedMs).toISOString(),
      expires_at: new Date(expiresMs).toISOString(),
      consumed_at: null,
    };
    const issued = broker.issueHandoffTicket(handoffPackage);
    handoffTicketsByCandidate.set(ticketKey, {
      ticket_id: issued.ticket_id,
      handoff_id: handoffId,
      commitment,
      expires_at: issued.expires_at,
      preview: issued.preview,
      consumed: false,
    });
    return {
      ok: true,
      ticket_id: issued.ticket_id,
      expires_at: issued.expires_at,
      preview: issued.preview,
      handoff_id: handoffId,
      commitment,
    };
  }

  /**
   * M5D 确认二前半：学习室按票据显示"本次将提供给学习室的内容"。
   * 只读：不消费票据、不启动 Worker、零网络。
   */
  function handoffPreview(input, webContentsId) {
    if (!input || input.scene_id !== SCENE_ID) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    const ticketId = typeof input.handoff_ticket_id === 'string' ? input.handoff_ticket_id : '';
    const record = broker.getHandoffRecord(ticketId);
    if (!record) return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_UNKNOWN' };
    if (record.ticket.web_contents_id !== webContentsId) return { ok: false, code: 'ERR_SCENE_HANDOFF_WINDOW' };
    // M5D closeout 第三轮（P0-B）：预览只在"票据存活 + 来源会话仍在"时返回正文；
    // 撤销/已消费/过期/来源场景结束后一律 fail-closed，零正文（不回读标题/摘要/URL）。
    if (record.ticket.revoked) return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_REVOKED', message: '交接票据已撤销，预览不可用' };
    if (record.ticket.consumed_at !== null) return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_CONSUMED', message: '交接票据已消费，预览不可用' };
    if (now().getTime() > new Date(record.ticket.expires_at).getTime()) {
      return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_EXPIRED', message: '交接票据已过期，预览不可用' };
    }
    if (!broker.isSessionActive(record.ticket.source_session_id)) {
      return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_REVOKED', message: '来源场景已结束，交接票据预览不可用' };
    }
    const signal = record.package && record.package.signal;
    if (!signal) return { ok: false, code: 'ERR_SCENE_HANDOFF_TICKET_UNKNOWN' };
    return {
      ok: true,
      scene_id: SCENE_ID,
      purpose: bundle.HANDOFF_PURPOSE,
      ticket: {
        ticket_id: ticketId,
        expires_at: record.ticket.expires_at,
        consumed_at: record.ticket.consumed_at,
        revoked: record.ticket.revoked,
      },
      commitment: record.package.commitment,
      signal: {
        title: signal.title,
        summary_or_excerpt: signal.summary_or_excerpt,
        provider: signal.provider,
        original_source_url: signal.original_source_url,
        published_at: signal.published_at,
        observed_at: signal.observed_at,
        freshness_state: signal.freshness_state,
        freshness_basis: signal.freshness_basis,
        source_kind: signal.source_kind,
        statement_kind: signal.statement_kind,
      },
    };
  }

  /**
   * M5D 确认二：用户在学习室确认"开始学习拆解"。
   * 消费一次性票据 → OpenMAIC 固定版本 Worker（本地确定性模型双）只收到该交接包。
   */
  function startHandoffRun(input, webContentsId) {
    if (!bundle.SceneHandoffPackageSchema) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    if (!input) return { ok: false, code: 'ERR_SCENE_UNKNOWN' };
    // 目标场景由票据绑定（learning-room）；scene_id 与票据目标不符由 Broker 判 ERR_SCENE_HANDOFF_TARGET。
    const active = activeRunForWindow(webContentsId);
    if (active) return { ok: false, code: 'ERR_SCENE_BUSY' };
    const ticketId = typeof input.handoff_ticket_id === 'string' ? input.handoff_ticket_id : '';
    const expectedCommitment = typeof input.expected_commitment === 'string' ? input.expected_commitment : '';
    let consumed;
    try {
      consumed = broker.consumeHandoffTicket({
        ticketId,
        webContentsId,
        // 交结名义目标固定是学习室；renderer 提交的 scene_id 若与票据目标不符 → Broker 判 ERR_SCENE_HANDOFF_TARGET。
        targetSceneId: typeof input.scene_id === 'string' && input.scene_id ? input.scene_id : SCENE_ID,
        purpose: bundle.HANDOFF_PURPOSE,
        commitment: expectedCommitment,
      });
    } catch (error) {
      return { ok: false, code: stableErrorCode(error) };
    }
    const pkg = consumed.package;
    // M5D closeout（P0-4）：票据已消费——同候选不得再签新票。
    const issuedEntry = handoffTicketsByCandidate.get(`${pkg.source.run_id}:${pkg.source.candidate_id}`);
    if (issuedEntry && issuedEntry.ticket_id === ticketId) issuedEntry.consumed = true;
    // 第三轮收口（P0-C）：票据成功消费时，来源会话 accepted 恰加一次
    //（decide 阶段只登记决策；消费是一次性的，因此恰好一次、不重不漏）。
    try {
      broker.recordCandidateResult(consumed.sourceSession.session_id, 'accepted');
    } catch {
      /* 来源会话记录不可用时不再重复计数；票据消费本身已成立 */
    }
    const signal = pkg.signal;
    const runId = `run-${crypto.randomUUID()}`;
    const startedMs = now().getTime();

    // M5A 合同预检（学习室能力：无网络、只读场景工作空间）。
    // M5D closeout（P0-2）：external_signal_learning 实际读取的是世界舱一次性交接投影
    // （external_public_signals），必须按真实读取范围申报，不得用 knowledge 冒充。
    let auditId = null;
    try {
      const result = registry.assertInvocation({
        capability_id: bundle.OPENMAIC_CAPABILITY_MANIFEST.capability_id,
        caller: 'scene:learning-room',
        purpose: 'M5D handoff learning run',
        read_scopes: ['external_public_signals'],
        write_scopes: ['scene_workspace'],
        network: false,
      });
      auditId = result.audit_id;
    } catch (error) {
      return { ok: false, code: stableErrorCode(error) };
    }

    // 会话：handoff 绑定（context_package_ref/world_scope/handoff_ref 恰选一）。
    let sessionId = null;
    try {
      const created = broker.createSession({
        manifest: sceneManifest,
        purpose: bundle.HANDOFF_PURPOSE,
        handoff: {
          handoff_id: pkg.handoff_id,
          ticket_id: ticketId,
          commitment: pkg.commitment,
          signal_id: signal.signal_id,
          provider: signal.provider,
        },
        webContentsId,
      });
      sessionId = created.session.session_id;
      broker.recordAuditIds(sessionId, [auditId]);
    } catch (error) {
      return { ok: false, code: stableErrorCode(error) };
    }

    const runtime = {
      session_id: sessionId,
      run_id: runId,
      web_contents_id: webContentsId,
      scene_id: SCENE_ID,
      purpose: bundle.HANDOFF_PURPOSE,
      status: 'running',
      candidates: [],
      rejected_candidates: [],
      decisions: { accepted: [], rejected: [] },
      worker_evidence: null,
      connector_evidence: null,
      handoff: {
        handoff_id: pkg.handoff_id,
        ticket_id: ticketId,
        commitment: pkg.commitment,
        signal,
        source: pkg.source,
      },
      audit_ids: [auditId],
      error_code: null,
      error_message: null,
      started_at: startedMs,
      finished_at: null,
      workerHandle: null,
    };
    runs.set(runId, runtime);
    sessionRuns.set(sessionId, runId);

    // Worker 输入：只含该交接包（不读个人模型/其他行动/复盘/ICS/知识库）。
    const requirement = [
      `基于用户选择的外部信号「${signal.title}」（来源：${signal.provider}）生成学习拆解大纲。`,
      `信号摘要：${signal.summary_or_excerpt}`,
      '要求：只使用给定信号内容，不引入未提供的外部结论，不宣称掌握程度，不自动创建行动或知识。',
    ].join('\n');
    const workerRequest = {
      version: 'gp-scene-worker-request-v1',
      run_id: runId,
      scene_session_id: sessionId,
      purpose: bundle.HANDOFF_PURPOSE,
      requirement,
      projection: {
        anchor_title: signal.title,
        items: [
          {
            object_id: signal.signal_id,
            object_type: 'external_signal',
            title: signal.title,
            summary: signal.summary_or_excerpt,
            key_points: [],
          },
        ],
      },
    };

    // 消费端点：票据已消费；运行结束/取消/失败后凭 handoff_evidence 落 Receipt。
    let handle;
    try {
      // 与 M5B 学习室路径同构：runWorker({request, timeoutMs, vendorRoot})。
      // 之前误传 workerRequest 本体，宿主解构得 request=undefined → Promise.reject(ERR_PAYLOAD)
      // 被 .catch(() => {}) 吞掉，运行永久停留 running（E2E D4 卡死根因）。
      handle = normalizeWorkerHandle(runWorker({
        request: workerRequest,
        timeoutMs: bundle.SCENE_WORKER_TIMEOUT_MS,
        vendorRoot,
      }));
    } catch (error) {
      const code = stableErrorCode(error);
      runtime.status = 'failed';
      runtime.error_code = code;
      broker.recordSessionError(sessionId, code);
      broker.endSession(sessionId, 'failed');
      return { ok: false, code };
    }
    runtime.workerHandle = handle;
    handle.promise
      .then((outcome) => {
        if (finalizedReceipts.has(runId)) return;
        runtime.finished_at = now().getTime();
        const evidence = outcome && outcome.verifiedEngine ? outcome.verifiedEngine : null;
        const result = outcome && outcome.result ? outcome.result : null;
        if (evidence && outcome.pid > 0) {
          runtime.worker_evidence = {
            pid: outcome.pid,
            project_id: evidence.project_id,
            commit_sha: evidence.commit_sha,
            adapter_version: evidence.adapter_version,
            components: evidence.components,
          };
          broker.recordWorkerEvidence(sessionId, runtime.worker_evidence);
        }
        if (!evidence) {
          runtime.status = 'failed';
          runtime.error_code = 'ERR_SCENE_ENGINE_DRIFT';
        } else if (result && result.engine && (result.engine.commit_sha !== evidence.commit_sha || result.engine.adapter_version !== evidence.adapter_version)) {
          runtime.status = 'failed';
          runtime.error_code = 'ERR_SCENE_WORKER_RESULT_INVALID';
        } else if (result && result.status === 'cancelled') {
          runtime.status = 'cancelled';
        } else if (result && result.status === 'completed') {
          runtime.status = 'completed';
          const outlines = Array.isArray(result.outlines) ? result.outlines.slice(0, bundle.SCENE_MAX_CANDIDATES) : [];
          outlines.forEach((outline, index) => {
            const built = outlineToEnvelope(outline, index, [], null, signal.title, {
              ref: {
                handoff_id: pkg.handoff_id,
                ticket_id: ticketId,
                signal_id: signal.signal_id,
                provider: signal.provider,
              },
              commitment: pkg.commitment,
              generation: currentGeneration(),
            });
            if (built.envelope) {
              runtime.candidates.push(built.envelope);
              broker.recordCandidateResult(sessionId, 'emitted');
            }
          });
        } else {
          runtime.status = 'failed';
          runtime.error_code = (result && result.error_code) || 'ERR_SCENE_WORKER_FAILED';
        }
        if (runtime.status === 'failed') {
          // 失败即终态：会话立即收敛 failed（与 M5B markWorkerFailure 一致）。
          broker.recordSessionError(sessionId, runtime.error_code);
          broker.endSession(sessionId, 'failed');
        }
        // completed：会话保持 active，等用户裁决（SceneDecide）与 SceneExit 落 Receipt
        //（与 M5B 同构；SESSION_STATUSES 无 'completed'，endSession('completed') 必抛 ERR_PAYLOAD）。
      })
      .catch((error) => {
        // Worker 宿主级失败（参数错误/vendor 漂移/进程崩溃）：运行必须收敛为 failed，绝不静默挂起。
        if (runs.get(runId) !== runtime) return; // 会话已退出并清理
        const code = error && typeof error.message === 'string' && /^ERR_[A-Z0-9_]+$/.test(error.message)
          ? error.message
          : 'ERR_SCENE_WORKER_FAILED';
        try {
          runtime.status = 'failed';
          runtime.error_code = code;
          broker.recordSessionError(sessionId, code);
          broker.endSession(sessionId, 'failed');
        } catch {
          /* 尽力 */
        }
      });

    return {
      ok: true,
      run_id: runId,
      session_id: sessionId,
      scene_id: SCENE_ID,
      purpose: bundle.HANDOFF_PURPOSE,
      handoff: {
        handoff_id: pkg.handoff_id,
        ticket_id: ticketId,
        commitment: pkg.commitment,
        signal: {
          title: signal.title,
          provider: signal.provider,
          original_source_url: signal.original_source_url,
          published_at: signal.published_at,
          observed_at: signal.observed_at,
          freshness_state: signal.freshness_state,
          freshness_basis: signal.freshness_basis,
        },
      },
    };
  }

  function start(input, webContentsId) {
    // M5D：交接票据优先——票据只发给学习室；scene_id 与票据目标不一致由 Broker 判 ERR_SCENE_HANDOFF_TARGET。
    if (input && input.handoff_ticket_id) return startHandoffRun(input, webContentsId);
    if (input && input.scene_id === WORLD_SCENE_ID) return startWorld(input, webContentsId);
    const compiled = compileScenePackage(input, webContentsId);
    if (!compiled.ok) return { ok: false, code: compiled.code };
    const { pkg, store, anchorUnitId, purpose } = compiled;
    const active = activeRunForWindow(webContentsId);
    if (active) return { ok: false, code: 'ERR_SCENE_BUSY' };

    // closeout P0-1：预览凭据 CAS。renderer 必须提交用户确认过的预览身份
    //（expected_commitment + expected_generation）；与主进程重算结果任一不一致即
    // ERR_SCENE_PREVIEW_STALE——Worker 启动 0 次、不签发/消费任何票据。
    const expectedCommitment = typeof input.expected_commitment === 'string' ? input.expected_commitment : '';
    const expectedGeneration = Number.isInteger(input.expected_generation) ? input.expected_generation : -1;
    const commitmentFormatOk = /^sha256:[0-9a-f]{64}$/.test(expectedCommitment);
    if (
      !commitmentFormatOk ||
      expectedGeneration < 0 ||
      expectedCommitment !== pkg.selection_commitment ||
      expectedGeneration !== pkg.generation
    ) {
      return { ok: false, code: 'ERR_SCENE_PREVIEW_STALE' };
    }

    // 投影先于会话/票据计算：预览阶段（ScenePreview）与执行阶段必须产出同一送达集合。
    const { projection, deliveredIds, blocked } = buildProjection(pkg, store);

    // 第二次短收口 P0-2：投影 CAS——用户在预览里确认的送达集合必须与执行投影
    // 完全一致（顺序敏感），防止"预览投影 ≠ 执行投影"分叉。
    const expectedProjection = input.expected_projection && typeof input.expected_projection === 'object' ? input.expected_projection : null;
    const expectedDelivered = expectedProjection && Array.isArray(expectedProjection.delivered_ids) ? expectedProjection.delivered_ids : null;
    const projectionMatches =
      !!expectedDelivered &&
      expectedDelivered.length === deliveredIds.length &&
      expectedDelivered.every((id, i) => id === deliveredIds[i]);
    if (!projectionMatches) {
      return { ok: false, code: 'ERR_SCENE_PREVIEW_STALE' };
    }

    // M5A 合同预检（审计 id 进 SceneReceipt）。
    let auditId = null;
    try {
      const result = registry.assertInvocation({
        capability_id: bundle.OPENMAIC_CAPABILITY_MANIFEST.capability_id,
        caller: 'scene:learning-room',
        purpose: 'M5B learning scene run',
        read_scopes: ['knowledge'],
        write_scopes: ['scene_workspace'],
        network: false,
      });
      auditId = result.audit_id;
    } catch (error) {
      return { ok: false, code: stableErrorCode(error) };
    }

    // 会话 + 一次性票据。
    let sessionId = null;
    try {
      const created = broker.createSession({
        manifest: sceneManifest,
        purpose,
        contextPackage: pkg,
        webContentsId,
      });
      sessionId = created.session.session_id;
      broker.recordAuditIds(sessionId, auditId === null ? [] : [auditId]);
      const ticket = broker.issueTicket({
        sessionId,
        webContentsId,
        capabilityId: bundle.OPENMAIC_CAPABILITY_MANIFEST.capability_id,
        capabilityVersion: bundle.OPENMAIC_CAPABILITY_MANIFEST.version,
        modelAccess: { allowed: true, via: 'deterministic_double' },
      });
      broker.consumeTicket({
        ticketId: ticket.ticket_id,
        sessionId,
        webContentsId,
        capabilityId: bundle.OPENMAIC_CAPABILITY_MANIFEST.capability_id,
        purpose,
        contextPackage: pkg,
      });
    } catch (error) {
      if (sessionId) {
        try {
          broker.endSession(sessionId, 'failed');
        } catch {
          /* 尽力 */
        }
      }
      return { ok: false, code: stableErrorCode(error) };
    }

    const runId = `run-${crypto.randomUUID()}`;
    const runtime = {
      session_id: sessionId,
      run_id: runId,
      scene_id: SCENE_ID,
      web_contents_id: webContentsId,
      status: 'running',
      candidates: [],
      decisions: {},
      worker_evidence: null,
      receipt: null,
      error_code: null,
      projection_blocked: blocked,
      projection_delivered_count: deliveredIds.length,
      started_at: Date.now(),
      workerHandle: null,
      pkg,
      anchor_title: projection.anchor_title,
      anchor_unit_id: anchorUnitId,
      audit_ids: auditId === null ? [] : [auditId],
    };
    runs.set(runId, runtime);
    sessionRuns.set(sessionId, runId);

    const markWorkerFailure = (errorCode) => {
      if (runs.get(runId) !== runtime) return; // 会话已退出并清理
      runtime.status = 'failed';
      runtime.error_code = errorCode;
      broker.recordSessionError(sessionId, errorCode);
      try {
        broker.endSession(sessionId, 'failed');
      } catch {
        /* 尽力 */
      }
    };

    // closeout P1-2：Worker 启动前的同步异常也必须收敛（票据已消费，会话必须落终态）。
    try {
      const workerHandle = normalizeWorkerHandle(runWorker({
        request: {
          run_id: runId,
          scene_session_id: sessionId,
          purpose,
          requirement: `基于用户显式选择的知识材料（锚点：${projection.anchor_title}）生成学习拆解大纲；只使用给定材料，不引入外部结论，不宣称掌握程度。`,
          projection,
          model: { via: 'worker_local_deterministic_double' },
        },
        timeoutMs: bundle.SCENE_WORKER_TIMEOUT_MS,
        vendorRoot,
      }));
      runtime.workerHandle = workerHandle;

      workerHandle.promise
        .then((outcome) => {
          if (runs.get(runId) !== runtime) return; // 会话已退出并清理
          // closeout P0-2：engine 证据由宿主（验真产物）生成，不采信 Worker 自报。
          const verified = outcome && outcome.verifiedEngine ? outcome.verifiedEngine : null;
          if (!verified) {
            markWorkerFailure('ERR_SCENE_ENGINE_DRIFT');
            return;
          }
          // 第三次短收口 P0：只有真实 spawn 过（pid>0）才记录 Worker 证据；
          // 验真期取消/启动失败不伪造 PID，Receipt 的 worker_evidence 保持 null。
          if (Number.isFinite(outcome.pid) && outcome.pid > 0) {
            runtime.worker_evidence = {
              pid: outcome.pid,
              project_id: verified.project_id,
              commit_sha: verified.commit_sha,
              adapter_version: verified.adapter_version,
              components: verified.components,
            };
            broker.recordWorkerEvidence(sessionId, runtime.worker_evidence);
          }

          const result = outcome && outcome.result ? outcome.result : null;
          const engineMatches =
            result && result.engine
              ? result.engine.commit_sha === verified.commit_sha &&
                result.engine.adapter_version === verified.adapter_version &&
                result.engine.project_id === verified.project_id
              : false;
          if (!result || (result.status === 'completed' && !engineMatches)) {
            // Worker 自报 engine 与宿主验真不符：按无效结果处理，零候选。
            runtime.status = 'failed';
            runtime.error_code = 'ERR_SCENE_WORKER_RESULT_INVALID';
            broker.recordSessionError(sessionId, runtime.error_code);
            try {
              broker.endSession(sessionId, 'failed');
            } catch {
              /* 尽力 */
            }
            return;
          }
          if (result.status !== 'completed') {
            if (result.status === 'cancelled') {
              // 用户取消不是 Worker 失败：不写稳定错误码、不记 session error。
              runtime.status = 'cancelled';
              runtime.error_code = null;
            } else {
              runtime.status = 'failed';
              runtime.error_code = result.error_code ? result.error_code : 'ERR_SCENE_WORKER_FAILED';
              broker.recordSessionError(sessionId, runtime.error_code);
            }
            try {
              broker.endSession(sessionId, runtime.status);
            } catch {
              /* 尽力 */
            }
            return;
          }

          runtime.status = 'completed';
          let emitted = 0;
          for (const outline of result.outlines || []) {
            if (emitted >= bundle.SCENE_MAX_CANDIDATES) break;
            const mapped = outlineToEnvelope(outline, emitted, deliveredIds, pkg, runtime.anchor_title);
            if (mapped.error) {
              broker.recordCandidateResult(sessionId, 'rejected');
              continue;
            }
            runtime.candidates.push(mapped.envelope);
            broker.recordCandidateResult(sessionId, 'emitted');
            emitted += 1;
          }
        })
        .catch((error) => {
          // Worker 宿主级失败（vendor 漂移/未配置/进程崩溃/超时）：会话按失败收敛，绝不回退模拟候选。
          const code = error && typeof error.message === 'string' && /^ERR_[A-Z0-9_]+$/.test(error.message)
            ? error.message
            : 'ERR_SCENE_WORKER_FAILED';
          markWorkerFailure(code);
        });
    } catch (error) {
      markWorkerFailure(stableErrorCode(error));
      return { ok: true, ...runView(runtime) };
    }

    return { ok: true, ...runView(runtime) };
  }

  /** 裁决视图：{accepted:[candidateId…], rejected:[candidateId…]}（UI 契约）。 */
  function decisionsView(runtime) {
    const accepted = [];
    const rejected = [];
    for (const [candidateId, decision] of Object.entries(runtime.decisions || {})) {
      if (decision === 'accept') accepted.push(candidateId);
      else if (decision === 'reject') rejected.push(candidateId);
    }
    return { accepted, rejected };
  }

  /** 运行视图：renderer 可见的全部状态（不含票据/会话内部记录/vendor 路径/知识正文）。 */
  function runView(runtime) {
    const isWorld = runtime.scene_id === WORLD_SCENE_ID;
    return {
      run_id: runtime.run_id,
      session_id: runtime.session_id,
      scene_id: runtime.scene_id,
      purpose: runtime.purpose || (isWorld ? 'world_exploration' : 'knowledge_review'),
      anchor_unit_id: runtime.anchor_unit_id,
      status: runtime.status,
      error_code: runtime.error_code,
      projection: {
        delivered_count: runtime.projection_delivered_count,
        blocked_items: (runtime.projection_blocked || []).map((item) => ({ ...item })),
      },
      context_package: isWorld || runtime.handoff
        ? null
        : {
            selection_commitment: runtime.pkg.selection_commitment,
            generation: runtime.pkg.generation,
            anchor_id: runtime.pkg.anchor.id,
            selected_count: runtime.pkg.selected_items.length,
            blocked_items: runtime.pkg.blocked_items,
          },
      // M5D：学习室交接运行回显信号摘要（不回传 ticket 之外的主进程内部状态）。
      handoff: runtime.handoff
        ? {
            handoff_id: runtime.handoff.handoff_id,
            ticket_id: runtime.handoff.ticket_id,
            commitment: runtime.handoff.commitment,
            signal: {
              title: runtime.handoff.signal.title,
              provider: runtime.handoff.signal.provider,
              original_source_url: runtime.handoff.signal.original_source_url,
              published_at: runtime.handoff.signal.published_at,
              observed_at: runtime.handoff.signal.observed_at,
              freshness_state: runtime.handoff.signal.freshness_state,
              freshness_basis: runtime.handoff.signal.freshness_basis,
              source_kind: runtime.handoff.signal.source_kind,
              statement_kind: runtime.handoff.signal.statement_kind,
            },
          }
        : null,
      candidates: runtime.candidates,
      decisions: decisionsView(runtime),
      // M5D：交接运行中采纳 action_step 产生的场景内临时行动草稿（未确认，不持久化）。
      scene_draft: runtime.handoff
        ? (() => {
            for (const draft of sceneDrafts.values()) {
              if (draft.run_id === runtime.run_id && !draft.consumed) return sceneDraftViewOf(draft);
            }
            return null;
          })()
        : null,
      worker_evidence: runtime.worker_evidence,
      connector_evidence: runtime.connector_evidence ?? null,
      audit_ids: [...runtime.audit_ids],
    };
  }

  function findRun(input, webContentsId) {
    const runId = input && typeof input.run_id === 'string' ? input.run_id : '';
    const runtime = runs.get(runId);
    if (!runtime || runtime.web_contents_id !== webContentsId) return null;
    return runtime;
  }

  function status(input, webContentsId) {
    const runtime = findRun(input, webContentsId);
    if (!runtime) return { ok: false, code: 'ERR_SCENE_RUN_UNKNOWN' };
    return { ok: true, ...runView(runtime) };
  }

  function decide(input, webContentsId) {
    const runtime = findRun(input, webContentsId);
    if (!runtime) return { ok: false, code: 'ERR_SCENE_RUN_UNKNOWN' };
    const decision = input && input.decision === 'accept' ? 'accept' : input && input.decision === 'reject' ? 'reject' : null;
    if (!decision) return { ok: false, code: 'ERR_PAYLOAD' };
    const candidateId = input && typeof input.candidate_id === 'string' ? input.candidate_id : '';
    const candidate = runtime.candidates.find((c) => c.candidate_id === candidateId);
    if (!candidate) return { ok: false, code: 'ERR_SCENE_CANDIDATE_UNKNOWN' };
    if (runtime.decisions[candidateId]) return { ok: false, code: 'ERR_SCENE_CANDIDATE_DECIDED' };
    runtime.decisions[candidateId] = decision;
    // 第三轮收口（P0-C）：世界舱 accept 只登记决策、不立即计 accepted——
    // 待交接票据成功消费时由 startHandoffRun 对来源会话恰加一次；
    // 拒绝仍当场计数；学习室（M5B/M5D 目标侧）维持既有即时计数。
    if (decision === 'reject' || runtime.scene_id !== WORLD_SCENE_ID) {
      broker.recordCandidateResult(runtime.session_id, decision === 'accept' ? 'accepted' : 'rejected');
    }
    // M5D：交接运行中采纳 action_step → 生成场景内临时行动草稿（仍不写 kernel，
    // 退出/冷重启前未确认即消失；只有 ConfirmSceneActionDraft 才会持久化）。
    let sceneDraftView = null;
    if (runtime.handoff && candidate.candidate_type === 'action_step' && decision === 'accept') {
      const draft = {
        draft_id: crypto.randomUUID(),
        run_id: runtime.run_id,
        session_id: runtime.session_id,
        candidate_id: candidateId,
        web_contents_id: webContentsId,
        citation_title: runtime.handoff.signal.title,
        citation: {
          version: 1,
          signal_id: runtime.handoff.signal.signal_id,
          provider: runtime.handoff.signal.provider,
          original_source_url: runtime.handoff.signal.original_source_url,
          published_at: runtime.handoff.signal.published_at,
          observed_at: runtime.handoff.signal.observed_at,
          source_kind: runtime.handoff.signal.source_kind,
          statement_kind: runtime.handoff.signal.statement_kind,
          freshness_basis: runtime.handoff.signal.freshness_basis,
        },
        action: {
          title: clampText(candidate.title || runtime.handoff.signal.title, 500),
          description: clampText(candidate.summary || '', 8000),
          due_date: null,
          action_kind: 'task',
          execution_mode: 'self',
        },
        created_at: now().getTime(),
        consumed: false,
      };
      sceneDrafts.set(draft.draft_id, draft);
      sceneDraftView = sceneDraftViewOf(draft);
    }
    // M5B-1 不做候选晋升：接受也只改变会话内计数，不写 kernel（原子晋升见 ConfirmSceneActionDraft）。
    return { ok: true, decision, scene_draft: sceneDraftView, ...runView(runtime) };
  }

  function cancel(input, webContentsId) {
    const runtime = findRun(input, webContentsId);
    if (!runtime) return { ok: false, code: 'ERR_SCENE_RUN_UNKNOWN' };
    if (runtime.status !== 'running') return { ok: false, code: 'ERR_SCENE_RUN_NOT_RUNNING' };
    if (runtime.workerHandle && typeof runtime.workerHandle.cancel === 'function') {
      runtime.workerHandle.cancel(); // 硬取消：终止子进程
    }
    return { ok: true, ...runView(runtime) };
  }

  function receiptStatusFor(runtime) {
    if (runtime.status === 'completed') return 'completed';
    if (runtime.status === 'cancelled') return 'cancelled';
    if (runtime.status === 'failed') return 'failed';
    return 'cancelled'; // running 中退出按取消收敛
  }

  /** run_id -> 已在后台监督下确认子进程退出后签发的最终回执（退出通道的幂等出口）。 */
  const finalizedReceipts = new Map();

  /**
   * 等待 Worker 子进程退出，返回 {settled}。
   * 第二次短收口 P0-1：宽限到点而 Worker 尚未落定时，绝不签发
   * temporary_permissions_revoked=true 的回执——权限收敛必须以子进程真实退出为前提。
   */
  async function waitForWorkerExit(runtime) {
    if (!runtime.workerHandle) return { settled: true };
    try {
      if (typeof runtime.workerHandle.cancel === 'function') runtime.workerHandle.cancel();
    } catch {
      /* 尽力 */
    }
    const inner = runtime.workerHandle && runtime.workerHandle.promise ? runtime.workerHandle.promise : runtime.workerHandle;
    if (!inner || typeof inner.then !== 'function') return { settled: true };
    const state = { settled: false };
    const tracked = Promise.resolve(inner).then(
      (value) => {
        state.settled = true;
        return value;
      },
      (error) => {
        state.settled = true;
        throw error;
      },
    );
    // 正常路径：SIGKILL 保证子进程 close 事件必然触发（宿主 promise 随 close 落定）。
    // 兜底路径：注入的宽限计时器到点后返回未落定，由调用方转入后台监督。
    const grace = typeof delayFn === 'function' ? delayFn(workerExitWaitMs) : Promise.resolve();
    await Promise.race([tracked.catch(() => undefined), grace]);
    return { settled: state.settled };
  }

  /**
   * 后台终止监督（第二次短收口 P0-1-④）：Worker 子进程确认退出后，才结束会话并
   * 签发最终回执。不阻塞用户——exit 立即返回 TERMINATION_PENDING，收敛在后台完成。
   */
  function scheduleTerminationSupervision(runtime) {
    if (runtime.supervision_scheduled) return;
    runtime.supervision_scheduled = true;
    const inner = runtime.workerHandle && runtime.workerHandle.promise ? runtime.workerHandle.promise : runtime.workerHandle;
    if (!inner || typeof inner.then !== 'function') return;
    Promise.resolve(inner)
      .catch(() => undefined)
      .then(() => {
        if (finalizedReceipts.has(runtime.run_id)) return;
        rollbackUnconsumedHandoffs(runtime);
        try {
          broker.endSession(runtime.session_id, runtime.status === 'completed' ? 'exited' : runtime.status === 'cancelled' ? 'cancelled' : 'failed');
        } catch {
          /* 幂等：已结束 */
        }
        try {
          const receipt = broker.buildReceipt(runtime.session_id, {
            runId: runtime.run_id,
            status: receiptStatusFor(runtime),
            connectorEvidence: runtime.connector_evidence ?? null,
            handoffEvidence: handoffEvidenceOf(runtime),
          });
          finalizedReceipts.set(runtime.run_id, { receipt, web_contents_id: runtime.web_contents_id });
        } catch {
          /* 回执构建失败：保持未知态，不伪造收敛证明 */
        }
        runs.delete(runtime.run_id);
        sessionRuns.delete(runtime.session_id);
        deleteDraftsForRun(runtime.run_id);
      });
  }

  async function exit(input, webContentsId) {
    // 已在后台监督下完成收敛的运行：直接返回其最终回执（幂等出口）。
    const finalized = input && typeof input.run_id === 'string' ? finalizedReceipts.get(input.run_id) : null;
    if (finalized && finalized.web_contents_id === webContentsId) return { ok: true, receipt: finalized.receipt };
    // 允许 run_id 或 session_id 定位（UI 持有的是 run_id）。
    let runtime = null;
    let sessionId = '';
    if (input && typeof input.run_id === 'string' && runs.has(input.run_id)) {
      runtime = runs.get(input.run_id);
      sessionId = runtime.session_id;
    } else if (input && typeof input.session_id === 'string' && sessionRuns.has(input.session_id)) {
      sessionId = input.session_id;
      runtime = runs.get(sessionRuns.get(sessionId));
    }
    if (!runtime || runtime.web_contents_id !== webContentsId) return { ok: false, code: 'ERR_SCENE_SESSION_UNKNOWN' };
    if (runtime.status === 'running') {
      const { settled } = await waitForWorkerExit(runtime);
      if (!settled) {
        // 宽限到点仍未退出：不签发权限收敛回执，转入后台监督——确认 close 后才签最终回执。
        scheduleTerminationSupervision(runtime);
        return { ok: false, code: 'ERR_SCENE_WORKER_TERMINATION_PENDING' };
      }
    }
    // P0-7：先撤销未消费交接票据并回滚"签票即接受"的临时状态，再结算回执——
    // Receipt 的 candidates_accepted 只统计真实被学习室消费的候选。
    rollbackUnconsumedHandoffs(runtime);
    try {
      broker.endSession(sessionId, runtime.status === 'completed' ? 'exited' : runtime.status === 'cancelled' ? 'cancelled' : 'failed');
    } catch {
      /* 幂等：已结束 */
    }
    let receipt;
    try {
      receipt = broker.buildReceipt(sessionId, {
        runId: runtime.run_id,
        status: receiptStatusFor(runtime),
        connectorEvidence: runtime.connector_evidence ?? null,
        handoffEvidence: handoffEvidenceOf(runtime),
      });
    } catch (error) {
      return { ok: false, code: stableErrorCode(error) };
    }
    // 权限收敛：丢弃会话内全部临时状态（候选/票据/包引用/未确认草稿）；回执进幂等出口。
    finalizedReceipts.set(runtime.run_id, { receipt, web_contents_id: runtime.web_contents_id });
    runs.delete(runtime.run_id);
    sessionRuns.delete(sessionId);
    deleteDraftsForRun(runtime.run_id);
    return { ok: true, receipt };
  }

  // ── M5D：场景内临时行动草稿（主进程私有；确认即消费，退出/关窗即弃） ──

  function findSceneDraft(draftId, webContentsId) {
    const draft = sceneDrafts.get(draftId);
    if (!draft || draft.web_contents_id !== webContentsId) return null;
    return draft;
  }

  /** 学习室侧读取草稿（只读；ConfirmSceneActionDraft 的主进程数据源）。 */
  function getSceneDraft(draftId, webContentsId) {
    const draft = findSceneDraft(draftId, webContentsId);
    return draft ? sceneDraftViewOf(draft) : null;
  }

  /** 用户编辑草稿（仍不写 kernel；出处字段不可编辑，越权字段一律忽略/拒绝）。 */
  function updateSceneDraft(input, webContentsId) {
    const draftId = input && typeof input.scene_draft_id === 'string' ? input.scene_draft_id : '';
    const draft = findSceneDraft(draftId, webContentsId);
    if (!draft) return { ok: false, code: 'ERR_SCENE_DRAFT_UNKNOWN' };
    if (draft.consumed) return { ok: false, code: 'ERR_SCENE_DRAFT_CONSUMED' };
    const patch = input && typeof input.action === 'object' && input.action ? input.action : {};
    if (patch.title !== undefined) {
      const title = clampText(String(patch.title ?? ''), 500);
      if (!title.trim()) return { ok: false, code: 'ERR_PAYLOAD' };
      draft.action.title = title;
    }
    if (patch.description !== undefined) draft.action.description = clampText(String(patch.description ?? ''), 8000);
    if (patch.due_date !== undefined) {
      draft.action.due_date = patch.due_date === null || patch.due_date === '' ? null : clampText(String(patch.due_date), 40);
    }
    if (patch.action_kind !== undefined && ['task', 'exploration', 'experiment', 'conversation', 'experience'].includes(patch.action_kind)) {
      draft.action.action_kind = patch.action_kind;
    }
    if (patch.execution_mode !== undefined && ['self', 'collaborate', 'delegate'].includes(patch.execution_mode)) {
      draft.action.execution_mode = patch.execution_mode;
    }
    return { ok: true, scene_draft: sceneDraftViewOf(draft) };
  }

  /** 主进程在原子事务成功后消费草稿（一次性；失败时草稿保留可重试）。 */
  function consumeSceneDraft(draftId, webContentsId) {
    const draft = findSceneDraft(draftId, webContentsId);
    if (!draft) return { ok: false, code: 'ERR_SCENE_DRAFT_UNKNOWN' };
    if (draft.consumed) return { ok: false, code: 'ERR_SCENE_DRAFT_CONSUMED' };
    draft.consumed = true; // 保留记录：重放/二次确认必须得到 ERR_SCENE_DRAFT_CONSUMED，而非 UNKNOWN。
    return { ok: true, scene_draft: sceneDraftViewOf(draft) };
  }

  function deleteDraftsForRun(runId) {
    for (const [id, draft] of [...sceneDrafts.entries()]) {
      if (draft.run_id === runId) sceneDrafts.delete(id);
    }
  }

  function deleteDraftsForWindow(webContentsId) {
    for (const [id, draft] of [...sceneDrafts.entries()]) {
      if (draft.web_contents_id === webContentsId) sceneDrafts.delete(id);
    }
  }

  function closeWindow(webContentsId) {
    for (const runtime of [...runs.values()]) {
      if (runtime.web_contents_id !== webContentsId) continue;
      if (runtime.status === 'running') {
        // 同一监督逻辑（P0-1-⑤）：先硬取消，再由后台监督确认真实退出后收敛；
        // 不静默删除仍在运行的运行。
        try {
          if (runtime.workerHandle && typeof runtime.workerHandle.cancel === 'function') runtime.workerHandle.cancel();
        } catch {
          /* 尽力 */
        }
        scheduleTerminationSupervision(runtime);
        continue;
      }
      try {
        broker.endSession(runtime.session_id, 'exited');
      } catch {
        /* 尽力 */
      }
      runs.delete(runtime.run_id);
      sessionRuns.delete(runtime.session_id);
    }
    try {
      broker.closeWindow(webContentsId);
    } catch {
      /* 尽力 */
    }
    // M5D：窗口关闭 → 该窗口全部未确认场景草稿即弃（不复活）。
    deleteDraftsForWindow(webContentsId);
  }

  function closeAll() {
    for (const webContentsId of new Set([...runs.values()].map((r) => r.web_contents_id))) {
      closeWindow(webContentsId);
    }
  }

  return {
    describe,
    preview,
    requestHandoff,
    start,
    status,
    decide,
    cancel,
    exit,
    closeWindow,
    closeAll,
    getSceneDraft,
    updateSceneDraft,
    consumeSceneDraft,
  };
}

module.exports = { createSceneController, SCENE_CONTROLLER_CANDIDATE_TTL_MS: CANDIDATE_TTL_MS };
