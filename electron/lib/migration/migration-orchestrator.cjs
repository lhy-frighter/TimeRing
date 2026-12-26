'use strict';
/**
 * 迁移编排器（M3·D2-M1：档案迁移执行）。
 *
 * 职责边界：
 *  - 把 D2-0…D2-6 已经实现并有单测的模块（台账状态机 / 分块 staging / 加密备份 /
 *    准入分级 / 原子提交 / 重启引导）串成一条**主进程权威**的迁移流程；
 *  - 台账（MigrationLedger）是治理记录，落在**独立区域** `<userData>/migration/ledger.json`，
 *    不写进正在被迁移的正式档案目录（设计 §3「台账独立区域，不能被它迁移的数据覆盖」）；
 *  - 本模块不碰 Electron、不碰 localStorage、不决定存储模式：模式由启动时的
 *    CutoverManifest + 台账快照决定（main.cjs）。
 *
 * 阶段推进与 8 个动作的对应（与 docs/ROUND-1-EXPERIENCE-CLOSURE-DESIGN.md §1.2 M1 一致）：
 *   preview  not_started → previewed → awaiting_confirmation（只做预估，不冻结任何东西）
 *   accept   在 awaiting_confirmation 上逐条记录用户接受（不推进阶段）
 *   begin    → maintenance_entered → source_frozen，签发一次性 token（此后业务写被拒）
 *   stage    分块接收 legacy 快照；块齐后 → snapshot_received
 *   backup   装配 + 加密备份 + 恢复演练 → backup_verified → staging_ready
 *   verify   真实准入分级（含明文密钥扫描）→ verification_passed
 *   commit   原子写 CutoverManifest → restart_required（本会话不再可写）
 *   abort    撤销 token → rollback_required → rolled_back（终态，再迁移需新 migration_id）
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const B = require('../../vendor/kernel-main.cjs');
const Gate = require('../erasure/persistence-gate.cjs');
const Audit = require('./legacy-audit.cjs');
const Convert = require('./legacy-convert.cjs');
const WSConvert = require('./legacy-workspace-convert.cjs');
const Staging = require('./staging-store.cjs');
const Sess = require('./migration-session.cjs');
const Adm = require('./migration-admission.cjs');
const CC = require('./cutover-commit.cjs');
const CM = require('./cutover-manifest.cjs');
const FC = require('./finalize-cutover.cjs');
const Boot = require('./post-cutover-bootstrap.cjs');
const Q = require('./quarantine.cjs');

const LEDGER_SIDECAR_SCHEMA = 'gp-migration-sidecar-v1';
const LEDGER_SIDECAR_FILE = 'ledger.json';
const MIGRATION_DIR_NAME = 'migration';
const STAGING_DIR_NAME = 'staging';
const QUARANTINE_DIR_NAME = 'quarantine';

/** 主链顺序（推进时逐段走，绝不跳段） */
const MAIN_CHAIN = B.MIGRATION_MAIN_STAGES;

/** source_frozen 之前取消可回到 previewed 重试；之后取消才是终态回滚 */
const PRE_FREEZE_ABORT_STAGES = new Set(['previewed', 'awaiting_confirmation', 'maintenance_entered']);

/** 允许 abort 的阶段（cutover 之前才有"放弃"的意义） */
const ABORTABLE_STAGES = new Set([
  'previewed', 'awaiting_confirmation', 'maintenance_entered', 'source_frozen',
  'snapshot_received', 'backup_verified', 'staging_ready',
]);

/** 这些阶段说明"已经离开原地"，UI 必须显示进度而不是"未迁移" */
const MAINTENANCE_STAGES = new Set([
  'maintenance_entered', 'source_frozen', 'snapshot_received', 'backup_verified',
  'staging_ready', 'verification_passed', 'cutover_manifest_committed', 'restart_required',
]);

/**
 * 预估阶段（preview）还不存在的门：分块没上传、备份没做、事件序还没装配。
 * 它们不是"阻断"，只是"还没轮到"——必须如实列为 pending_gates，
 * 既不能谎称已通过（那会让 UI 显示"可以开始"），也不能当成阻断（那会让用户永远开不了工）。
 */
const PENDING_AT_PREVIEW = new Set(['backup_not_verified', 'chunks_incomplete', 'event_order_undeterminable']);

/** 把准入报告里"还没轮到"的门摘出来，重算 grade 与 summary（不改 admission 模块语义） */
function preflightReport(report) {
  const pending = [];
  const blocking = [];
  for (const item of report.blocking || []) {
    if (PENDING_AT_PREVIEW.has(item.code)) pending.push(item); else blocking.push(item);
  }
  const userAccept = report.user_accept_required || [];
  const grade = blocking.length
    ? 'blocked'
    : (userAccept.some((i) => !i.accepted) ? 'awaiting_user_acceptance' : 'ready');
  return Object.assign({}, report, {
    grade,
    blocking,
    pending_gates: pending,
    summary: Object.assign({}, report.summary, {
      blocking: blocking.length,
      pending_gates: pending.length,
      grade,
    }),
  });
}

function migrationPaths(userDataDir) {
  const root = path.join(String(userDataDir), MIGRATION_DIR_NAME);
  return {
    root,
    ledgerFile: path.join(root, LEDGER_SIDECAR_FILE),
    stagingRoot: path.join(root, STAGING_DIR_NAME),
    quarantineDir: path.join(root, QUARANTINE_DIR_NAME),
  };
}

function err(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

/**
 * 读侧车台账（永不抛）。主进程启动探测与编排器都走这一条口径。
 * @returns {{schema:string, ledger:object, events:object[], admission:object|null, backup:object|null}|null}
 */
function readSidecar(userDataDir) {
  const p = migrationPaths(userDataDir);
  let raw;
  try { raw = fs.readFileSync(p.ledgerFile, 'utf8'); } catch { return null; }
  let doc;
  try { doc = JSON.parse(raw); } catch { return null; }
  if (!doc || typeof doc !== 'object') return null;
  if (doc.schema !== LEDGER_SIDECAR_SCHEMA) return null;
  if (!doc.ledger || typeof doc.ledger !== 'object') return null;
  if (doc.ledger.type !== 'migration_ledger') return null;
  return {
    schema: LEDGER_SIDECAR_SCHEMA,
    ledger: doc.ledger,
    events: Array.isArray(doc.events) ? doc.events : [],
    admission: doc.admission && typeof doc.admission === 'object' ? doc.admission : null,
    backup: doc.backup && typeof doc.backup === 'object' ? doc.backup : null,
  };
}

/**
 * 启动期纯磁盘探测：本机正式档案是否**已经可用**（final 已落位并通过三证）。
 *
 * 只认 cutover_verified 及之后：`restart_required` 只代表"凭证已提交、final 还没落位"，
 * 此时把 STORAGE_SESSION 判成 file 会让用户进入一个空目录冒充"数据全没了"。
 * 该阶段由 needsCutoverFinalize 接管，启动序列先落位再重启。
 *
 * 两个事实源（CutoverManifest + 侧车台账）任一不可读都返回 false（fail-closed 回 legacy）。
 */
const FINAL_READY_STAGES = new Set(['cutover_verified', 'legacy_retention', 'completed']);

function probeCutoverComplete(userDataDir) {
  try {
    const side = readSidecar(userDataDir);
    if (!side) return false;
    const stage = side.ledger.current_stage;
    if (!FINAL_READY_STAGES.has(stage)) return false;
    const cut = CM.readCutoverManifest(path.join(String(userDataDir), 'growth-data'));
    if (!cut.ok) return false;
    return cut.manifest.migration_id === side.ledger.migration_id;
  } catch {
    return false;
  }
}

/**
 * 启动期纯磁盘探测：是否"已提交切换但 final 还没落位"。
 * 这一步必须在 app.whenReady() 里跑一次 bootstrapAfterRestart 完成 materialize，
 * 完成后重启应用，下一次启动 probeCutoverComplete 才会为真。
 */
function needsCutoverFinalize(userDataDir) {
  try {
    const side = readSidecar(userDataDir);
    if (!side) return false;
    if (side.ledger.current_stage !== 'restart_required') return false;
    const cut = CM.readCutoverManifest(path.join(String(userDataDir), 'growth-data'));
    if (!cut.ok) return false;
    return cut.manifest.migration_id === side.ledger.migration_id;
  } catch {
    return false;
  }
}

/**
 * 启动期落位（受控重启之后的第一件事）。
 *
 * `restart_required` + 磁盘 CutoverManifest 一致时，必须在这里完成
 * 三证校验 → materializeFinal → 台账推进 `cutover_verified` → 回写侧车。
 * 完成后**本次会话仍不能进 file**（STORAGE_SESSION 已在模块顶层冻结），
 * 调用方应提示用户重启；下一次启动 probeCutoverComplete 才会为真。
 *
 * @returns {{status:'no_manifest',reason:string}
 *   | {status:'recovery',mismatches:string[]}
 *   | {status:'file_session',advanced:string[],ledger:object,event?:object,manifest:object}}
 */
function finalizeCutoverOnStartup(userDataDir, at) {
  const side = readSidecar(userDataDir);
  if (!side) return { status: 'no_manifest', reason: 'no_sidecar' };
  if (side.ledger.current_stage !== 'restart_required') {
    return { status: 'no_manifest', reason: 'stage:' + side.ledger.current_stage };
  }
  const dataDir = path.join(String(userDataDir), 'growth-data');
  const read = CM.readCutoverManifest(dataDir);
  if (!read.ok) return { status: 'no_manifest', reason: read.reason };
  const paths = migrationPaths(userDataDir);
  let stagingStore;
  try {
    stagingStore = new Staging.StagingStore(paths.stagingRoot, side.ledger.migration_id);
  } catch (e) {
    return { status: 'recovery', mismatches: ['staging_unavailable:' + ((e && e.code) || 'unknown')] };
  }
  const res = Boot.bootstrapAfterRestart({
    dataDir,
    finalDir: dataDir,
    stagingStore,
    ledger: side.ledger,
    expectedVersion: side.ledger.expected_version,
    at: typeof at === 'string' ? at : new Date().toISOString(),
  });
  if (res.status === 'file_session' && res.ledger) {
    side.ledger = res.ledger;
    if (res.event) side.events = [...side.events, res.event];
    const gate = Gate.getDefaultPersistenceGate();
    const target = Gate.getTarget('migration_artifacts');
    gate.mkdirP(target, paths.root);
    gate.writeAtomic(target, paths.ledgerFile, JSON.stringify(side));
  }
  return res;
}

/**
 * 创建编排器。
 * @param {object} opt
 * @param {string} opt.userDataDir      userData 绝对路径
 * @param {object} opt.protector        KeyProtector（safeStorage 包装）
 * @param {{seal:Function, open:Function, alg:string}} opt.sealAdapter 隔离区密封适配器
 * @param {()=>object} opt.getBackupService 惰性取 EncryptedBackupService（含创建门）
 * @param {()=>Date} [opt.now]
 */
function createMigrationOrchestrator(opt) {
  if (!opt || typeof opt.userDataDir !== 'string' || !opt.userDataDir) {
    throw err('ERR_MIGRATION_OPTIONS', 'createMigrationOrchestrator 需要 userDataDir');
  }
  const now = typeof opt.now === 'function' ? opt.now : () => new Date();
  const paths = migrationPaths(opt.userDataDir);
  const dataDir = path.join(String(opt.userDataDir), 'growth-data');
  const target = Gate.getTarget('migration_artifacts');
  const gate = Gate.getDefaultPersistenceGate();

  let side = null;          // 侧车文档（内存镜像）
  let session = null;       // 一次性迁移会话（含 token，只在内存里）
  let staging = null;       // StagingStore
  let quarantine = null;    // QuarantineStore

  function iso() { return now().toISOString(); }

  function ensureDirs() {
    gate.mkdirP(target, paths.root);
    gate.mkdirP(target, paths.stagingRoot);
  }

  function persist() {
    if (!side) return;
    ensureDirs();
    gate.writeAtomic(target, paths.ledgerFile, JSON.stringify(side));
  }

  function load() {
    if (side !== null) return side;
    side = readSidecar(opt.userDataDir);
    return side;
  }

  function currentLedger() {
    const s = load();
    return s ? s.ledger : null;
  }

  function currentStage() {
    const l = currentLedger();
    return l ? l.current_stage : 'not_started';
  }

  /** 主链推进：逐段走，绝不跳段（kernel 会拒绝非相邻转移） */
  function advanceTo(targetStage, extra) {
    let ledger = currentLedger();
    if (!ledger) throw err('ERR_MIGRATION_NO_LEDGER', '迁移台账不存在');
    const fromIdx = MAIN_CHAIN.indexOf(ledger.current_stage);
    const toIdx = MAIN_CHAIN.indexOf(targetStage);
    if (fromIdx < 0 || toIdx < 0) throw err('ERR_MIGRATION_STAGE', '未知阶段：' + targetStage);
    if (toIdx <= fromIdx) return ledger;
    for (let i = fromIdx + 1; i <= toIdx; i += 1) {
      const step = MAIN_CHAIN[i];
      const built = B.advanceMigrationStage(ledger, step, {
        expectedVersion: ledger.expected_version,
        at: iso(),
        ...((extra && extra[step]) || {}),
      });
      ledger = built.objects[0];
      side.events = [...side.events, ...built.events];
    }
    side.ledger = ledger;
    persist();
    return ledger;
  }

  function freshLedger() {
    const created = B.createMigrationLedger(iso());
    side = {
      schema: LEDGER_SIDECAR_SCHEMA,
      ledger: created.objects[0],
      events: created.events,
      admission: null,
      backup: null,
    };
    session = null;
    staging = null;
    quarantine = null;
    persist();
    return side.ledger;
  }

  function getStaging() {
    const ledger = currentLedger();
    if (!ledger) throw err('ERR_MIGRATION_NO_LEDGER', '迁移台账不存在');
    if (!staging) {
      ensureDirs();
      staging = new Staging.StagingStore(paths.stagingRoot, ledger.migration_id);
    }
    return staging;
  }

  function getQuarantine() {
    const ledger = currentLedger();
    if (!quarantine) {
      ensureDirs();
      gate.mkdirP(target, paths.quarantineDir);
      quarantine = new Q.QuarantineStore(paths.quarantineDir, {
        migrationId: ledger.migration_id,
        seal: opt.sealAdapter.seal,
        open: opt.sealAdapter.open,
        alg: opt.sealAdapter.alg,
      });
    }
    return quarantine;
  }

  function requireSession() {
    if (!session) {
      throw err('ERR_NO_MIGRATION_SESSION', '迁移会话不存在或已结束（请重新开始迁移）');
    }
    return session;
  }

  function stagingViewForAdmission() {
    const st = getStaging();
    const q = getQuarantine();
    const qlist = q.list();
    const assembled = st.loadAssembled();
    const objects = st.loadObjectsForFinal();
    const broken = Convert.detectBrokenLinks(objects);
    return {
      assembled,
      chunksComplete: st.allChunksReceived(),
      quarantine: qlist.map((r) => ({
        reason: r.reason, source_key: r.source_key, source_record_id: r.source_record_id, note: r.note,
      })),
      integrityPending: broken,
      objectCount: objects.length,
      eventCount: st.loadLiveEventsForFinal().length,
    };
  }

  /** 明文密钥扫描：只回位置与类别，不回显值 */
  function scanSecrets() {
    const st = getStaging();
    const items = {};
    for (const key of Staging.OBJECT_CHUNK_KEYS) {
      items[key] = st.loadObjectsForFinal().filter((o) => o && o.type);
    }
    const raw = {};
    for (const key of [...Staging.OBJECT_CHUNK_KEYS, ...Staging.EVENT_CHUNK_KEYS]) {
      raw[key] = JSON.stringify(items[key] || []);
    }
    return Audit.detectPlaintextSecrets((k) => raw[k], Object.keys(raw));
  }

  function admissionFromStaging(backupVerified) {
    const view = stagingViewForAdmission();
    const secrets = scanSecrets();
    const report = Adm.gradeMigrationReadiness({
      secretFindings: secrets.locations || [],
      finalStoreStatus: finalStoreStatus(dataDir).code,
      backup: backupVerified || null,
      chunksComplete: view.chunksComplete,
      eventOrderDeterministic: true,
      sourceParseFailures: [],
      quarantine: view.quarantine,
      integrityPending: view.integrityPending,
    });
    return { report, view, secrets };
  }

  /* ────────────────────────── 8 个动作 ────────────────────────── */

  /** preview：只做预估，不冻结任何东西；不建目录以外的任何数据 */
  function preview(input) {
    const legacy = Array.isArray(input && input.legacy) ? input.legacy : [];
    const existing = load();
    const stage = currentStage();
    if (existing && !['not_started', 'rolled_back', 'completed'].includes(stage)) {
      return {
        ok: true,
        already_started: true,
        stage,
        ledger: projectLedger(existing.ledger),
        report: existing.admission || null,
      };
    }
    // 目标非空守卫：正式档案里有独立业务数据就绝不开始（不做隐式两库合并）
    const targetEmpty = finalStoreStatus(dataDir);
    const parseFailures = legacy
      .filter((it) => it && it.parseOk === false && typeof it.key === 'string')
      .map((it) => ({ source_key: it.key, note: 'parse_failed' }));
    const unknownKeys = legacy
      .filter((it) => it && typeof it.key === 'string' && it.key.startsWith('gp:')
        && !require('./legacy-asset-registry.cjs').getLegacyAsset(it.key))
      .map((it) => ({ source_key: it.key, note: 'unregistered' }));

    const rawReport = Adm.gradeMigrationReadiness({
      secretFindings: [],                 // 值还没上传，预估阶段如实标注"没扫过"
      finalStoreStatus: targetEmpty.code,
      backup: null,
      chunksComplete: false,              // 还没分块上传：预估阶段不谎称"已齐"
      eventOrderDeterministic: true,
      sourceParseFailures: parseFailures,
      quarantine: [],
      integrityPending: [],
    });
    const report = preflightReport(rawReport);

    if (stage === 'not_started' || stage === 'rolled_back') freshLedger();
    advanceTo('previewed');
    advanceTo('awaiting_confirmation');
    side.admission = report;
    persist();
    return {
      ok: true,
      already_started: false,
      stage: currentStage(),
      ledger: projectLedger(side.ledger),
      report,
      preflight: {
        target_empty: targetEmpty.empty === true,
        target_code: targetEmpty.code,
        target_objects: targetEmpty.objectCount,
        target_events: targetEmpty.eventCount,
        legacy_scanned: legacy.length,
        unknown_keys: unknownKeys.map((u) => u.source_key),
        plaintext_secrets_scanned: false,
      },
    };
  }

  /**
   * 正式档案（growth-data）当前是否为空。只读磁盘信封，不构造 storage 实例，
   * 因此可以在迁移维护态（storage 不可写）里安全调用。
   */
  function finalStoreStatus(dir) {
    const probe = require('./migration-controller.cjs').probeFinalFromDisk(dir);
    return {
      empty: probe.empty === true,
      code: probe.code,
      objectCount: probe.objectCount || 0,
      eventCount: probe.eventCount || 0,
    };
  }

  /** accept：逐条记录用户接受（不接受"全部默认同意"） */
  function accept(input) {
    const ids = Array.isArray(input && input.acceptedIds) ? input.acceptedIds : [];
    const cur = load();
    if (!cur || !cur.admission) throw err('ERR_MIGRATION_NO_PREVIEW', '还没有迁移预览可接受');
    const next = Adm.applyUserAcceptance(cur.admission, ids, iso());
    cur.admission = next;
    persist();
    return { ok: true, stage: currentStage(), report: next };
  }

  /** begin：进入维护态并冻结来源，签发一次性 token */
  function begin(input) {
    const cur = load();
    if (!cur) throw err('ERR_MIGRATION_NO_PREVIEW', '还没有迁移预览');
    const stage = cur.ledger.current_stage;
    if (stage === 'maintenance_entered' || stage === 'source_frozen') {
      // 幂等：重复 begin 只续发会话，不重复推进
      return issueSession(input);
    }
    if (stage !== 'awaiting_confirmation' && stage !== 'previewed') {
      throw err('ERR_INVALID_STATE', '当前阶段不能开始迁移：' + stage);
    }
    const report = cur.admission;
    if (report && report.grade === 'blocked') {
      throw err('ERR_ADMISSION_BLOCKED', '迁移准入存在阻断项，必须先处理', { report });
    }
    advanceTo('maintenance_entered');
    advanceTo('source_frozen');
    // 先声明完整分块计划，否则首个键到达就会被误判「已齐」提前装配。
    if (Array.isArray(input && input.plan) && input.plan.length) {
      getStaging().declarePlan(input.plan);
    }
    return issueSession(input);
  }

  function issueSession(input) {
    const ledger = currentLedger();
    const windows = Array.isArray(input && input.windows) && input.windows.length
      ? input.windows.slice(0, 8) : ['source-freeze'];
    const ttlMs = Number.isFinite(input && input.ttlMs) && input.ttlMs > 0
      ? Math.min(input.ttlMs, Sess.SESSION_TTL_MS) : Sess.SESSION_TTL_MS;
    session = Sess.createMigrationSession({
      migrationId: ledger.migration_id,
      now: now().getTime(),
      ttlMs,
      windows,
      stage: ledger.current_stage,
    });
    const acked = Array.isArray(input && input.acked) && input.acked.length
      ? input.acked : windows;
    for (const w of acked) Sess.ackWindow(session, w, now().getTime());
    return {
      ok: true,
      stage: ledger.current_stage,
      token: session.token,
      expires_at: new Date(session.expires_at).toISOString(),
      windows: Object.keys(session.windowAcks),
      windows_ack: Sess.allWindowsAcknowledged(session),
      business_writes_allowed: Sess.assertBusinessWriteAllowed(ledger.current_stage).allowed,
    };
  }

  /** stage：接收一块 legacy 快照；块齐后推进到 snapshot_received */
  function stageChunk(chunk) {
    const ledger = currentLedger();
    if (!ledger) throw err('ERR_MIGRATION_NO_LEDGER', '迁移台账不存在');
    const ses = requireSession();
    const st = getStaging();
    let items = chunk.items;
    let checksum = chunk.checksum;
    // 工作数据（chat-threads / context-snapshot）先按设计表转换成内核对象再入 staging。
    // 客户端校验和覆盖的是**原始上报内容**，转换后重新计算服务端校验和（转换是确定性纯函数）。
    if (chunk.key === WSConvert.CHAT_THREADS_KEY || chunk.key === WSConvert.CONTEXT_SNAPSHOT_KEY) {
      const rawChecksum = crypto.createHash('sha256').update(B.canonicalJson(chunk.items), 'utf8').digest('hex');
      if (rawChecksum !== chunk.checksum) {
        const e = err('ERR_CHUNK_CHECKSUM', '分块校验和不符');
        throw e;
      }
      const conv = WSConvert.convertWorkspaceItems(chunk.key, chunk.items, {
        migrationId: ledger.migration_id,
        at: iso(),
      });
      for (const q of conv.skipped) {
        getQuarantine().add({
          reason: q.reason,
          source_key: chunk.key,
          source_record_id: q.source_record_id,
          note: q.note,
          payload: null,
          at: iso(),
        });
      }
      items = conv.objects;
      checksum = crypto.createHash('sha256').update(B.canonicalJson(items), 'utf8').digest('hex');
    }
    const res = st.ingestChunk({ ...chunk, items, checksum }, {
      session: ses,
      stage: ledger.current_stage,
      quarantine: getQuarantine(),
      at: iso(),
      now: now().getTime(),
    });
    let advanced = null;
    if (st.allChunksReceived() && ledger.current_stage === 'source_frozen') {
      const assembledNow = st.assemble({ at: iso(), quarantineCount: getQuarantine().list().length });
      const snapshotId = B.uuidV5(B.LEGACY_MIGRATION_ID_NAMESPACE, ledger.migration_id);
      const manifestHash = assembledNow.objects_sha256;
      advanceTo('snapshot_received', {
        snapshot_received: { sourceSnapshotId: snapshotId, sourceManifestHash: manifestHash },
      });
      advanced = 'snapshot_received';
    }
    return {
      ok: true,
      ...res,
      stage: currentStage(),
      advanced,
      missing: st.missingChunks(),
      complete: st.allChunksReceived(),
    };
  }

  /** backup：装配 + 加密备份 + 恢复演练 → backup_verified → staging_ready */
  function backup() {
    const ledger = currentLedger();
    if (!ledger) throw err('ERR_MIGRATION_NO_LEDGER', '迁移台账不存在');
    if (!['source_frozen', 'snapshot_received'].includes(ledger.current_stage)) {
      if (['backup_verified', 'staging_ready'].includes(ledger.current_stage)) {
        return { ok: true, idempotent: true, stage: ledger.current_stage, backup: side.backup };
      }
      throw err('ERR_INVALID_STATE', '当前阶段不能做迁移备份：' + ledger.current_stage);
    }
    const st = getStaging();
    if (!st.allChunksReceived()) {
      throw err('ERR_CHUNKS_INCOMPLETE', '迁移分块未齐，不能做迁移备份', { missing: st.missingChunks() });
    }
    const assembled = st.loadAssembled()
      || st.assemble({ at: iso(), quarantineCount: getQuarantine().list().length });

    // 备份前先扫明文密钥：含凭据的内容绝不进备份（密钥只允许在 safeStorage）
    const secrets = scanSecrets();
    if (secrets.found) {
      throw err('ERR_PLAINTEXT_SECRET', '历史数据里存在明文凭据，必须先迁入 safeStorage 并清除', {
        locations: secrets.locations,
      });
    }

    if (ledger.current_stage === 'source_frozen') {
      const snapshotId = B.uuidV5(B.LEGACY_MIGRATION_ID_NAMESPACE, ledger.migration_id);
      advanceTo('snapshot_received', {
        snapshot_received: { sourceSnapshotId: snapshotId, sourceManifestHash: assembled.objects_sha256 },
      });
    }

    const cur = currentLedger();
    const svc = opt.getBackupService();
    const content = {
      objects: st.loadObjectsForFinal(),
      events: st.loadLiveEventsForFinal(),
      archive: st.loadArchiveForFinal(),
      assembled,
    };
    const meta = svc.createBackup({
      migrationId: cur.migration_id,
      sourceSnapshotId: cur.source_snapshot_id,
      content,
      coveredGeneration: null,
    });
    // 恢复演练：备份必须真的能解开，才允许进入 backup_verified
    let verified = false;
    try {
      const back = svc.restoreBackup(meta.backup_id);
      verified = !!back && typeof back === 'object';
    } catch (e) {
      throw err('ERR_BACKUP_NOT_RESTORABLE', '加密备份恢复演练失败：' + (e && e.code ? e.code : 'unknown'));
    }

    side.backup = {
      backup_ref: meta.backup_id,
      verified,
      content_sha256: meta.content_sha256,
      content_bytes: meta.content_bytes,
      created_at: meta.created_at,
    };
    persist();

    advanceTo('backup_verified', { backup_verified: { backupId: meta.backup_id } });
    advanceTo('staging_ready', {
      staging_ready: { counts: { objects: assembled.object_count, events: assembled.event_count } },
    });
    return {
      ok: true,
      stage: currentStage(),
      backup: side.backup,
      counts: { objects: assembled.object_count, events: assembled.event_count },
    };
  }

  /** verify：真实准入分级（含明文密钥扫描）→ verification_passed */
  function verify() {
    const ledger = currentLedger();
    if (!ledger) throw err('ERR_MIGRATION_NO_LEDGER', '迁移台账不存在');
    if (ledger.current_stage === 'verification_passed') {
      return { ok: true, idempotent: true, stage: ledger.current_stage, report: side.admission };
    }
    if (ledger.current_stage !== 'staging_ready') {
      throw err('ERR_INVALID_STATE', '当前阶段不能做切换前验证：' + ledger.current_stage);
    }
    const st = getStaging();
    const assembled = st.loadAssembled()
      || st.assemble({ at: iso(), quarantineCount: getQuarantine().list().length });
    const { report } = admissionFromStaging(
      side.backup && side.backup.verified
        ? { verified: true, backup_id: side.backup.backup_ref } : null,
    );
    // 保留 preview 阶段已经逐条接受过的项（按 id 对齐，用户不必重复确认同一件事）
    const prevAccepted = new Set(
      ((side.admission && side.admission.user_accept_required) || [])
        .filter((i) => i.accepted).map((i) => i.id),
    );
    const merged = prevAccepted.size
      ? Adm.applyUserAcceptance(report,
        report.user_accept_required.filter((i) => prevAccepted.has(i.id)).map((i) => i.id), iso())
      : report;
    side.admission = merged;
    persist();
    if (merged.grade !== 'ready') {
      return {
        ok: false,
        stage: currentStage(),
        grade: merged.grade,
        report: merged,
      };
    }
    const res = CC.prepareVerification({
      ledger,
      admissionReport: merged,
      assembled,
      backup: { verified: true, backup_id: side.backup.backup_ref },
      expectedVersion: ledger.expected_version,
      at: iso(),
    });
    side.ledger = res.ledger;
    side.events = [...side.events, res.event];
    persist();
    return { ok: true, stage: currentStage(), grade: 'ready', report: merged };
  }

  /** commit：原子写 CutoverManifest → restart_required（本会话不再可写） */
  function commit() {
    const ledger = currentLedger();
    if (!ledger) throw err('ERR_MIGRATION_NO_LEDGER', '迁移台账不存在');
    if (ledger.current_stage === 'restart_required' || ledger.current_stage === 'cutover_verified') {
      return { ok: true, idempotent: true, stage: ledger.current_stage, restart_required: true };
    }
    if (ledger.current_stage !== 'verification_passed') {
      throw err('ERR_INVALID_STATE', '当前阶段不能提交切换：' + ledger.current_stage);
    }
    const st = getStaging();
    const assembled = st.loadAssembled();
    if (!assembled) throw err('ERR_ASSEMBLED_MISSING', '装配结果不存在');
    const objects = st.loadObjectsForFinal();
    const liveEvents = st.loadLiveEventsForFinal();
    const finalChecksum = FC.computeFinalChecksums(objects, liveEvents, ledger.migration_id);
    const res = CC.commitCutover({
      ledger,
      dataDir,
      assembled,
      finalChecksum,
      sourceManifestHash: ledger.source_manifest_hash,
      stagingSha256: B.checksumOf(assembled),
      expectedVersion: ledger.expected_version,
      at: iso(),
    });
    side.ledger = res.ledger;
    if (Array.isArray(res.events)) side.events = [...side.events, ...res.events];
    persist();
    return {
      ok: true,
      stage: currentStage(),
      restart_required: res.restart_required === true,
      idempotent: res.idempotent === true,
      digest: res.digest || null,
      counts: { objects: finalChecksum.object_count, events: finalChecksum.event_count },
    };
  }

  /**
   * abort：撤销 token 并放弃本次迁移。
   *  - source_frozen 之前（previewed/awaiting_confirmation/maintenance_entered）：回到 previewed，
   *    台账留在原地可重新 begin（失败可续跑语义，不必新 migration_id）。
   *  - source_frozen 及之后（已开始拷贝/备份）：rollback_required → rolled_back 终态，
   *    再迁移需新 migration_id（数据已离开原地，不能假装什么都没发生）。
   */
  function abort() {
    const ledger = currentLedger();
    if (!ledger) return { ok: true, stage: 'not_started', aborted: false };
    if (!ABORTABLE_STAGES.has(ledger.current_stage)) {
      throw err('ERR_INVALID_STATE', '当前阶段不能中止迁移：' + ledger.current_stage);
    }
    if (session) { Sess.revokeSession(session); session = null; }
    let cur = ledger;
    const beforeFreeze = PRE_FREEZE_ABORT_STAGES.has(ledger.current_stage);
    if (beforeFreeze) {
      const failed = B.failMigrationStage(cur, {
        expectedVersion: cur.expected_version,
        code: 'ERR_MIGRATION_ABORTED',
        step: 'abort',
        sanitizedSummary: '用户取消迁移，回到预览阶段',
        resumeTo: 'previewed',
        at: iso(),
      });
      side.events = [...side.events, ...failed.events];
      cur = failed.objects[0];
      const back = B.advanceMigrationStage(cur, 'previewed', {
        expectedVersion: cur.expected_version, at: iso(),
      });
      side.events = [...side.events, ...back.events];
      cur = back.objects[0];
      side.ledger = cur;
      side.backup = null;
      staging = null;
      quarantine = null;
      persist();
      return { ok: true, stage: cur.current_stage, aborted: true, retryable: true };
    }
    const b1 = B.advanceMigrationStage(cur, 'rollback_required', {
      expectedVersion: cur.expected_version, at: iso(),
    });
    cur = b1.objects[0];
    side.events = [...side.events, ...b1.events];
    const b2 = B.advanceMigrationStage(cur, 'rolled_back', {
      expectedVersion: cur.expected_version, at: iso(),
    });
    cur = b2.objects[0];
    side.events = [...side.events, ...b2.events];
    side.ledger = cur;
    side.admission = null;
    side.backup = null;
    staging = null;
    quarantine = null;
    persist();
    return { ok: true, stage: cur.current_stage, aborted: true, retryable: false };
  }

  /** 只读投影：给 UI 的当前编排器视角（不含 token/密钥/路径） */
  function status() {
    const cur = load();
    if (!cur) {
      return {
        stage: 'not_started', migration_id: null, maintenance: false,
        session_active: false, has_preview: false, backup: null,
        admission: null, missing: [], complete: false,
        business_writes_allowed: true,
      };
    }
    let missing = [];
    let complete = false;
    try {
      // 只读：staging 目录不存在时绝不构造 StagingStore（它的构造函数会 mkdirP）
      if (fs.existsSync(paths.stagingRoot)) {
        const st = getStaging();
        missing = st.missingChunks();
        complete = st.allChunksReceived();
      }
    } catch { /* staging 还不存在或不可读 */ }
    return {
      stage: cur.ledger.current_stage,
      migration_id: cur.ledger.migration_id,
      maintenance: MAINTENANCE_STAGES.has(cur.ledger.current_stage),
      session_active: !!session,
      has_preview: !!cur.admission,
      backup: cur.backup || null,
      admission: cur.admission || null,
      missing,
      complete,
      business_writes_allowed: Sess.assertBusinessWriteAllowed(cur.ledger.current_stage).allowed,
    };
  }

  function projectLedger(ledger) {
    return require('./migration-controller.cjs').projectLedger(ledger);
  }

  return {
    preview, accept, begin, stageChunk, backup, verify, commit, abort, status,
    currentStage,
    readLedger: currentLedger,
    paths,
  };
}

module.exports = {
  LEDGER_SIDECAR_SCHEMA,
  LEDGER_SIDECAR_FILE,
  MIGRATION_DIR_NAME,
  MAIN_CHAIN,
  MAINTENANCE_STAGES,
  ABORTABLE_STAGES,
  migrationPaths,
  readSidecar,
  probeCutoverComplete,
  needsCutoverFinalize,
  finalizeCutoverOnStartup,
  FINAL_READY_STAGES,
  PENDING_AT_PREVIEW,
  preflightReport,
  createMigrationOrchestrator,
};
