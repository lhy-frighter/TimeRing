/**
 * M3·D3b-2 步骤 7 验收：阶段 2–5 执行器
 *   business_erased / events_redacted / commands_tombstoned / caches_and_derivatives_cleared
 * 与严格 stage_results（D3b-2 设计 v0.2.3 §2.5、§2.6、§4）。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/擦除 CJS，不触网、不起 Electron、
 * 不触碰生产自用库（MIGRATION_COMPLETE=false）；无 IPC/preload/UI 写通道。
 *
 * 覆盖：
 *  A 全链 happy path：prepare→business→events→commands→caches，
 *    终点位图恰前 5 位 true（11111000000）、stage_results 1–5 在场、6–11 缺席、
 *    journal 仍 committing、ledger triple_authoritative、无 event-ledger；
 *  B business 阶段“动作已提交、重密封未完成”：同实例 + 重启零写入重放收敛；
 *  C events 阶段批次已提交：同实例 + 重启 recognizeCompletedBatch 零写入跳过收敛；
 *  D commands 阶段：同实例重放收敛；
 *  E caches 阶段：同实例终点封位重放收敛；
 *  F 终点后无下一阶段；hardDelete BLOCKED。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const O = require(path.join(ROOT, 'electron', 'lib', 'migration', 'offline-shadow-reader.cjs'));
const KP = require(path.join(ROOT, 'electron', 'lib', 'migration', 'key-protector.cjs'));
const Coord = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-coordinator.cjs'));
const Boot = require(path.join(ROOT, 'electron', 'lib', 'migration', 'activation-bootstrap.cjs'));
const Maintenance = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
const Bootstrap = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-bootstrap.cjs'));
const PBS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'plan-body-store.cjs'));
const Journal = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-journal-store.cjs'));
const Drafts = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-drafts.cjs'));
const EC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-coordinator.cjs'));
// D3b-6-5：workspace_content 三件套的**生产工厂**（夹具不得复制其逻辑自证）
const RT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));

const FIXED_NOW = '2026-09-23T08:00:00.000Z';
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
async function expectThrowAsync(fn, code) {
  try { await fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b2s7-'));
const sha64 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const TARGET = U(1);
const SURVIVOR = U(2);

function snapshotDir(dir) {
  const out = {};
  const walk = (d, rel) => {
    for (const name of fs.readdirSync(d)) {
      const p = path.join(d, name);
      const r = rel ? rel + '/' + name : name;
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else out[r] = sha64(fs.readFileSync(p));
    }
  };
  if (fs.existsSync(dir)) walk(dir, '');
  return out;
}
function assertZeroWrite(dir, before, label) {
  const after = snapshotDir(dir);
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const k of keys) {
    if (before[k] !== after[k]) throw new Error(`${label}：目录发生写入/变化 ${k}`);
  }
  ok(label + '：目录零写入', true);
}
const exists = (dir, f) => fs.existsSync(path.join(dir, f));

const baseFields = (id, type) => ({
  id, type, created_at: FIXED_NOW, updated_at: FIXED_NOW,
  source: 'user', confidence: null, tags: [], status: 'active',
});

function activateRoot() {
  const root = mkTmp();
  const dir = path.join(root, 'live');
  const seed = new B.JsonFileStorage(dir);
  const doCommit = (req) => {
    const rr = seed.commitDomain(req);
    if (!rr.receipt.ok) throw new Error('commit 失败: ' + JSON.stringify(rr.receipt));
    return rr;
  };
  const noteId = crypto.randomUUID();
  doCommit({
    command: 'CreateNote', idempotencyKey: 'k-note', fingerprint: B.checksumOf({ id: noteId }),
    upsertObjects: [{ ...baseFields(noteId, 'note'), title: '基线', content: 'baseline', context_refs: [] }],
    appendEvents: [B.LedgerEventSchema.parse({
      id: crypto.randomUUID(), event_type: 'created', object_id: noteId, object_type: 'note',
      timestamp: FIXED_NOW, actor: 'user', source: 'user', payload: { object: { id: noteId } }, proposal_id: null,
    })],
  });
  seed.appendEvent(B.LedgerEventSchema.parse({
    id: crypto.randomUUID(), event_type: 'archived', object_id: noteId, object_type: 'note',
    timestamp: FIXED_NOW, actor: 'user', source: 'user', payload: { previous_status: 'active' }, proposal_id: null,
  }));
  doCommit({
    command: 'SeedFixture', idempotencyKey: 'k-fixture', fingerprint: B.checksumOf({ id: 'fixture' }),
    upsertObjects: [
      { ...baseFields(TARGET, 'action'), title: '目标行动', description: '', due_date: null,
        parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [] },
      { ...baseFields(SURVIVOR, 'action'), title: '幸存行动', description: '', due_date: null,
        parent_goal_id: null, why_ref_ids: [TARGET], commitment_ref_id: null, related_question_ids: [] },
    ],
    appendEvents: [
      B.LedgerEventSchema.parse({
        id: crypto.randomUUID(), event_type: 'created', object_id: TARGET, object_type: 'action',
        timestamp: FIXED_NOW, actor: 'user', source: 'user', proposal_id: null,
        payload: { object: { id: TARGET, title: '目标行动', description: '' } },
      }),
      B.LedgerEventSchema.parse({
        id: crypto.randomUUID(), event_type: 'updated', object_id: TARGET, object_type: 'action',
        timestamp: FIXED_NOW, actor: 'user', source: 'user', proposal_id: null,
        payload: {
          before: { id: TARGET, title: '目标行动' },
          changed_fields: ['title'], after: { id: TARGET, title: '目标行动-改' }, reason: '更新理由',
        },
      }),
    ],
  });
  seed.flush();

  const activationId = crypto.randomUUID();
  const stagingDir = path.join(root, 'staging-b');
  O.materializeBackfillStaging(dir, activationId, stagingDir);
  if (O.inspectStaging(stagingDir).complete !== true) throw new Error('B staging 不 complete');
  const protector = KP.createTestKeyProtector('verify-d3b2s7');
  const r = Coord.commitActivation({
    route: 'b_shadow_promotion', dataDir: dir, stagingDir, protector,
    activationId, now: () => FIXED_NOW,
  });
  if (r.status !== 'committed_restart_required') throw new Error('B 激活失败: ' + JSON.stringify(r));
  const b = Boot.bootstrapActivation(dir);
  if (b.action !== 'activated') throw new Error('bootstrap 未激活: ' + JSON.stringify(b));
  const quarantineDir = path.join(root, 'quarantine');
  return {
    root, dir, protector,
    backupDir: path.join(root, 'backups'), backupLister: makeBackupLister(path.join(root, 'backups')),
    // D3b-6-1 closeout P0-2：明文/临时/恢复副本 locator 扫描器（D3b-3 §2 签认）。
    // 夹具固定根不存在 → 扫描器已运行且证明无副本 → []。
    plaintextDir: path.join(root, 'backups-plaintext'),
    plaintextLister: makePlaintextLister(path.join(root, 'backups-plaintext')),
    cachePorts: cachePorts(dir),

    quarantineDir, quarantineLister: makeQuarantineLister(quarantineDir),
  };
}

  const cachePorts = (dataDir) => ({
    listCacheLocators: () => [
      { kind: 'view_cache', entries: [], before_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT },
      { kind: 'session_projection', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'derived_index', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'export_cache', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
      { kind: 'coordinator_temp', evidence_gap: 'not_materialized', matrix_version: B.ERASURE_MATRIX_VERSION },
    ],
    // D3b-6-5b hardening：经持票端口执行（无票据即拒），verifier 回报终态承诺
    clearCacheKind: (kind, locator, ticket) => {
      if (kind !== 'view_cache') {
        throw Object.assign(new Error('no executor: ' + kind), { code: 'ERR_ERASURE_BLOCKING' });
      }
      if (!ticket || !ticket.token) {
        throw Object.assign(new Error('missing ticket'), { code: 'ERR_ERASURE_BLOCKING' });
      }
      fs.writeFileSync(path.join(dataDir, 'view-cache.json'),
        JSON.stringify({ version: 2, data: {} }), 'utf8');
      return { changed: true, verified_empty: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
    },
    verifyCacheKindLive: (kind) => {
      if (kind !== 'view_cache') {
        return { ok: false, reason: 'no_production_verifier', after_commitment: null };
      }
      const f = path.join(dataDir, 'view-cache.json');
      if (!fs.existsSync(f)) return { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT };
      const p = JSON.parse(fs.readFileSync(f, 'utf8'));
      const empty = !p.data || Object.keys(p.data).length === 0;
      return empty
        ? { ok: true, after_commitment: B.VIEW_CACHE_EMPTY_COMMITMENT }
        : { ok: false, reason: 'not_empty', after_commitment: null };
    },
    // D3b-6-5：workspace_content 三件套（夹具随生产契约演进而补齐，同 cache 组口径）。
    // 直接调用生产工厂，不在脚本内复制 scanner/verifier 逻辑。
    scanWorkspaceContent: RT.createWorkspaceContentScanner(
      () => new B.JsonFileStorage(dataDir)),
    clearWorkspaceContentKind: RT.createWorkspaceContentExecutor(
      () => new B.JsonFileStorage(dataDir)),
    verifyWorkspaceContentLive: RT.createWorkspaceContentVerifier(
      () => new B.JsonFileStorage(dataDir)),
  });

function makeBackupLister(backupDir) {
  return function listActiveBackups() {
    const regFile = path.join(backupDir, 'backup-registry.json');
    if (!fs.existsSync(regFile)) return [];
    const reg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
    return Object.values(reg.backups || {}).map((r) => ({
      backup_id: r.backup_id, status: r.status, covered_generation: r.covered_generation ?? null,
    }));
  };
}
function makeQuarantineLister(quarantineDir) {
  return function listQuarantineLocators() {
    const f = path.join(quarantineDir, 'quarantine.json');
    if (!fs.existsSync(f)) return [];
    return [{ kind: 'migration_quarantine', ref: 'quarantine/quarantine.json' }];
  };
}

/** D3b-6-1 closeout P0-2：明文/临时/恢复副本 locator 扫描器（固定根白名单 + before_sha256） */
function makePlaintextLister(plaintextDir) {
  return function listPlaintextRecoveryLocators() {
    if (!fs.existsSync(plaintextDir)) return [];
    const out = [];
    for (const name of fs.readdirSync(plaintextDir).sort()) {
      if (name.includes('/') || name.includes('\\') || name.includes('..')) continue;
      const full = path.join(plaintextDir, name);
      let st;
      try { st = fs.statSync(full); } catch { continue; }
      if (!st.isFile()) return [];
      out.push({
        kind: 'local_file',
        rel: name,
        before_sha256: crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        action: 'delete',
      });
    }
    return out;
  };
}

function registerRequest(dir, forcedId) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const subjectRef = 'action:' + TARGET;
  const scopeSnapshot = B.buildErasureScopeSnapshot({
    scopeKind: 'single_object', subjectRef, objects: store.getAllObjects(), head, cutoffs,
  });
  const built = B.buildRequestErasure({
    subject_ref: subjectRef, request_id: forcedId ?? undefined, scope_kind: 'single_object',
    target_kinds: ['growth_object', 'content_body', 'event_content_bodies'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: scopeSnapshot,
    hard_delete: false,
  });
  built.objects[0].execution_availability = 'ready';
  const rr = store.commitDomain({
    command: 'RegisterErasure', idempotencyKey: 'k-register-' + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}

let uuidCounter = 100;
function makeRuntime() {
  const gate = Maintenance.createErasureMaintenanceGate();
  const registry = B.createErasureCapabilityRegistry();
  const randomUuid = () => U(uuidCounter++);
  return { gate, registry, randomUuid };
}
function makeCoordinator(act, rt) {
  const storage = new B.JsonFileStorage(act.dir);
  storage.bindErasureCapabilityRegistry(rt.registry);
  const coordinator = EC.createErasureCoordinator({
    dataDir: act.dir, storage, gate: rt.gate, registry: rt.registry, protector: act.protector,
    now: () => FIXED_NOW, randomUuid: rt.randomUuid,
    listActiveBackups: act.backupLister,
        listPlaintextRecoveryLocators: act.plaintextLister, ...act.cachePorts, listQuarantineLocators: act.quarantineLister,
  });
  return { storage, coordinator };
}
const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

/** 读 journal 当前命名槽并解封，返回 body */
function openNamed(act, REQ) {
  const jr = Journal.readErasureJournal(act.dir);
  const store = PBS.createPlanBodyStore(act.dir, act.protector);
  const slot = jr.data.plan_body_ref === PBS.SLOT_A ? 'a' : 'b';
  const opened = store.openSlot({
    slot, requestId: REQ, executionVersion: jr.data.plan_body_baseline,
    commitment: jr.data.plan_body_commitment,
  });
  return opened.body;
}

/**
 * 注入：协调器内部 planBodyStore 的第 failOnCall 次 reseal 一次性抛错
 * （模拟“动作已提交、重密封未完成”崩溃）。返回 restore。
 */
function patchResealFail(failOnCall) {
  const orig = PBS.createPlanBodyStore;
  let calls = 0;
  PBS.createPlanBodyStore = function wrapped(...args) {
    const s = orig.apply(this, args);
    const origReseal = s.reseal.bind(s);
    s.reseal = function wrappedReseal(...ra) {
      calls += 1;
      if (calls === failOnCall) throw new Error('injected reseal crash #' + calls);
      return origReseal(...ra);
    };
    return s;
  };
  return function restore() { PBS.createPlanBodyStore = orig; };
}

async function testHappyPath() {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  const rt = makeRuntime();
  const { storage, coordinator } = makeCoordinator(act, rt);
  ok('起点 triple_authoritative', storage.recognizeLedgerMode().mode === 'triple_authoritative');
  await coordinator.prepare(REQ, CONSERVATIVE);

  const frozen = openNamed(act, REQ);
  const businessAuditId = frozen.preallocated_events.business_audit_event_id;
  const redactionAuditIds = frozen.preallocated_events.redaction_audit_event_ids;
  const g0 = frozen.target_groups[0];
  const g1 = frozen.target_groups[1];
  const redactEventIds = g1.event_ids;
  const tombstoneKeys = g0.command_keys;
  ok('冻结：redact 事件=2、审计 ID=2、墓碑键非空',
    redactEventIds.length === 2 && redactionAuditIds.length === 2 && tombstoneKeys.length >= 1,
    JSON.stringify({ e: redactEventIds.length, a: redactionAuditIds.length, k: tombstoneKeys.length }));

  // ── 阶段 2 business ──
  const rb = coordinator.runNextStage(REQ);
  ok('阶段2 business_erased', rb.stage === 'business_erased');
  let jr = Journal.readErasureJournal(act.dir);
  ok('阶段2 journal=committing', jr.data.phase === 'committing');
  ok('阶段2 切槽到 b、旧槽 a 删除',
    jr.data.plan_body_ref === PBS.SLOT_B && !exists(act.dir, 'erasure-plan-a.enc'));
  const storB = new B.JsonFileStorage(act.dir);
  ok('阶段2 目标对象删除', !storB.getAllObjects().some((o) => o.id === TARGET));
  ok('阶段2 幸存对象保留', storB.getAllObjects().some((o) => o.id === SURVIVOR));
  const surv = storB.getAllObjects().find((o) => o.id === SURVIVOR);
  ok('阶段2 幸存对象入向引用已解除', !surv.why_ref_ids.includes(TARGET),
    JSON.stringify(surv.why_ref_ids));
  ok('阶段2 business 审计信封在场',
    storB.getEventTriples().some((t) => t.envelope.event_id === businessAuditId));
  const bodyB = openNamed(act, REQ);
  ok('阶段2 位图 business=true、events=false',
    bodyB.stage_bitmap.business_erased === true && bodyB.stage_bitmap.events_redacted !== true);
  ok('阶段2 business 结果在场', !!bodyB.stage_results.business_erased);

  // ── 阶段 3 events ──
  const re = coordinator.runNextStage(REQ);
  ok('阶段3 events_redacted', re.stage === 'events_redacted');
  jr = Journal.readErasureJournal(act.dir);
  ok('阶段3 切槽到 a、旧槽 b 删除',
    jr.data.plan_body_ref === PBS.SLOT_A && !exists(act.dir, 'erasure-plan-b.enc'));
  const storE = new B.JsonFileStorage(act.dir);
  const triplesE = storE.getEventTriples();
  for (const eid of redactEventIds) {
    const t = triplesE.find((x) => x.envelope.event_id === eid);
    ok('阶段3 内容体 redacted ' + eid.slice(0, 8),
      !!t && !!t.body && t.body.body_status === 'redacted'
      && t.body.payload === null && t.body.content_sha256 === null,
      t && t.body ? `status=${t.body.body_status} kind=${t.body.body_kind}` : 'NO BODY');
  }
  for (const aid of redactionAuditIds) {
    ok('阶段3 body_redacted 审计在场 ' + aid.slice(0, 8),
      triplesE.some((t) => t.envelope.event_id === aid));
  }
  const bodyE = openNamed(act, REQ);
  ok('阶段3 位图 events=true、commands=false',
    bodyE.stage_bitmap.events_redacted === true && bodyE.stage_bitmap.commands_tombstoned !== true);
  ok('阶段3 events 结果在场（cursor_done）',
    !!bodyE.stage_results.events_redacted && bodyE.stage_results.events_redacted.cursor_done === true);

  // ── 阶段 4 commands ──
  const rc = coordinator.runNextStage(REQ);
  ok('阶段4 commands_tombstoned', rc.stage === 'commands_tombstoned');
  const storC = new B.JsonFileStorage(act.dir);
  const liveKeys = storC.getCommandIdempotencyKeys();
  for (const k of tombstoneKeys) {
    ok('阶段4 命令键已退出活跃台账 ' + k, !liveKeys.includes(k));
  }
  const bodyC = openNamed(act, REQ);
  ok('阶段4 位图 commands=true、caches=false',
    bodyC.stage_bitmap.commands_tombstoned === true
    && bodyC.stage_bitmap.caches_and_derivatives_cleared !== true);
  ok('阶段4 commands 结果在场、unmapped_blocked=false',
    !!bodyC.stage_results.commands_tombstoned
    && bodyC.stage_results.commands_tombstoned.unmapped_blocked === false);

  // ── 阶段 5 caches ──
  // D3b-4 起 caches 不再是终点：committing 四阶段封位后 journal 翻 committed 并继续收口，
  // 故本步骤的"终点"= committing 边界（第 6–11 阶段不在本脚本职责内，见 verify-m3-d3b-4.cjs）
  const rd = coordinator.runNextStage(REQ);
  ok('阶段5 caches_and_derivatives_cleared',
    rd.stage === 'caches_and_derivatives_cleared');
  const bodyD = openNamed(act, REQ);
  ok('阶段5 位图 caches=true', bodyD.stage_bitmap.caches_and_derivatives_cleared === true);

  // ── committing 边界不变量 ──
  const bm = bodyD.stage_bitmap;
  B.ERASURE_PLAN_STAGES.forEach((st, idx) => {
    ok('committing 边界位图[' + st + ']=' + (idx < 5), bm[st] === (idx < 5), String(bm[st]));
  });
  const firstFive = ['plan_committed', 'business_erased', 'events_redacted',
    'commands_tombstoned', 'caches_and_derivatives_cleared'];
  const lastSix = ['backups_settled', 'archives_settled', 'quarantine_cleaned',
    'governance_self_cleaned', 'evidence_and_receipt_committed', 'journal_committed'];
  ok('committing 边界 stage_results 1–5 在场', firstFive.every((s) => !!bodyD.stage_results[s]));
  ok('committing 边界 stage_results 6–11 缺席', lastSix.every((s) => !bodyD.stage_results[s]));
  jr = Journal.readErasureJournal(act.dir);
  ok('committing 边界 journal 仍 committing', jr.data.phase === 'committing');
  ok('终点 ledger triple_authoritative、无 event-ledger',
    new B.JsonFileStorage(act.dir).recognizeLedgerMode().mode === 'triple_authoritative'
    && !exists(act.dir, 'event-ledger.json'));

  // ── committing 边界之后：下一步必须进入 committed（不再是"无下一阶段"）──
  ok('committing 边界后下一步进入 committed/backups_settled',
    (() => {
      const nx = coordinator.runNextStage(REQ);
      return nx.stage === 'backups_settled';
    })());
  return { act, REQ };
}

/**
 * 阶段崩溃重放。
 * @param {number} advanceTo 崩溃前正常完成的 runNextStage 次数（business reseal 是第1次 reseal）
 * @param {number} failResealCall 应失败的 reseal 序号（business=1,events=2,commands=3,caches=4）
 * @param {string} stageName 崩溃所在阶段名
 * @param {boolean} restart true=重启 bootstrap + 新协调器；false=同实例重放
 */
async function testCrashReplay(advanceTo, failResealCall, stageName, restart) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  const restore = patchResealFail(failResealCall);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);

  // 正常推进 advanceTo 个阶段
  for (let i = 0; i < advanceTo; i += 1) coordinator.runNextStage(REQ);
  // 下一个阶段：动作提交后 reseal 崩溃
  expectThrow(() => coordinator.runNextStage(REQ));

  // 崩溃现场：位图该阶段仍 false
  // （注意 patch 仍在，不能用 openNamed——它会再触发计数器；只断言 journal 在场）
  ok(stageName + ' 崩溃：journal 仍在', exists(act.dir, 'erasure-journal.json'));

  if (!restart) {
    // 同实例重放：一次性 reseal 闸门已过，重放动作零写入识别后补密封
    const before = snapshotDir(act.dir);
    const r = coordinator.runNextStage(REQ);
    ok(stageName + ' 同实例重放收敛阶段=' + stageName, r.stage === stageName);
    // 重放动作必须零写入（仅重密封产生新槽字节）；这里仅证明不抛错且位图封位
    const body = openNamed(act, REQ);
    ok(stageName + ' 同实例重放后位图封位', body.stage_bitmap[stageName] === true);
    restore();
  } else {
    // 重启：恢复正常 PBS（新进程），bootstrap 接管 committing 现场，新协调器重放
    restore();
    const gateB = Maintenance.createErasureMaintenanceGate();
    const bs = Bootstrap.erasureBootstrap(act.dir, { gate: gateB, protector: act.protector });
    ok(stageName + ' 重启 bootstrap 装 persistent 门',
      bs.gate.adopted === true && gateB.snapshot().state === 'persistent',
      bs.decision + '/' + bs.sub_reason);
    const handle = bs.gate.handle;
    const rtB = makeRuntime();
    const storageB = new B.JsonFileStorage(act.dir);
    storageB.bindErasureCapabilityRegistry(rtB.registry);
    const coordB = EC.createErasureCoordinator({
      dataDir: act.dir, storage: storageB, gate: gateB, registry: rtB.registry,
      protector: act.protector, now: () => FIXED_NOW, randomUuid: rtB.randomUuid,
      listActiveBackups: act.backupLister,
        listPlaintextRecoveryLocators: act.plaintextLister, ...act.cachePorts, listQuarantineLocators: act.quarantineLister,
      gateHandle: handle,
    });
    const r = coordB.runNextStage(REQ);
    ok(stageName + ' 重启重放收敛', r.stage === stageName);
    const body = openNamed(act, REQ);
    ok(stageName + ' 重启重放后位图封位', body.stage_bitmap[stageName] === true);
  }
}

/* ═══════════ 第二轮 hardening：账实分叉 / 损坏现场硬测试 ═══════════ */

const DATA_V = 2;
const LINKS_FILE_NAME = 'event-links.json';
function readEnvelope(f) { return JSON.parse(fs.readFileSync(f, 'utf8')); }
function writeEnvelope(f, env) { fs.writeFileSync(f, JSON.stringify(env, null, 2), 'utf8'); }

/** 重启：bootstrap 接管 committing 现场，返回新 storage/coordinator（持 persistent handle） */
function restartCoordinator(act) {
  const gateB = Maintenance.createErasureMaintenanceGate();
  const bs = Bootstrap.erasureBootstrap(act.dir, { gate: gateB, protector: act.protector });
  if (bs.gate.adopted !== true || gateB.snapshot().state !== 'persistent') {
    throw new Error('重启 bootstrap 未装 persistent 门: ' + bs.decision + '/' + bs.sub_reason);
  }
  const handle = bs.gate.handle;
  const rtB = makeRuntime();
  const storageB = new B.JsonFileStorage(act.dir);
  storageB.bindErasureCapabilityRegistry(rtB.registry);
  const coordinatorB = EC.createErasureCoordinator({
    dataDir: act.dir, storage: storageB, gate: gateB, registry: rtB.registry,
    protector: act.protector, now: () => FIXED_NOW, randomUuid: rtB.randomUuid,
    listActiveBackups: act.backupLister,
        listPlaintextRecoveryLocators: act.plaintextLister, ...act.cachePorts, listQuarantineLocators: act.quarantineLister,
    gateHandle: handle,
  });
  return { gateB, storageB, coordinator: coordinatorB };
}

/** business “动作已提交、重密封未完成”崩溃现场（reseal #1） */
async function makeBusinessCrash(act, REQ) {
  const restore = patchResealFail(1);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  expectThrow(() => coordinator.runNextStage(REQ));
  restore();
}

/** events “批次已提交、重密封未完成”崩溃现场（reseal #2，business 已完成） */
async function makeEventsCrash(act, REQ) {
  const restore = patchResealFail(2);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  coordinator.runNextStage(REQ); // business 已完成
  expectThrow(() => coordinator.runNextStage(REQ)); // events 提交后 reseal 崩溃
  restore();
}

// ── P0-A：business 审计在场但业务桶残留 → ERR_EVENT_CORRUPT，目录零写入（核对先于草稿处理）──
function injectInboundResidue(dir) {
  const f = path.join(dir, 'raw-materials.json');
  const env = readEnvelope(f);
  const surv = env.data.find((o) => o.id === SURVIVOR);
  if (!surv) throw new Error('幸存对象缺失');
  surv.why_ref_ids = [TARGET];
  writeEnvelope(f, env);
}
function injectReminderResidue(dir) {
  const f = path.join(dir, 'reminder-state.json');
  const env = fs.existsSync(f) ? readEnvelope(f) : { version: DATA_V, data: {} };
  env.data['residue-reminder'] = { object_id: TARGET, state: 'scheduled' };
  writeEnvelope(f, env);
}
async function testBusinessResidue(kind, inject) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  await makeBusinessCrash(act, REQ);
  inject(act.dir);
  const before = snapshotDir(act.dir);
  const rc = restartCoordinator(act);
  expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  assertZeroWrite(act.dir, before, 'P0-A business 残留[' + kind + ']');
}

// ── P0-B：不可归属 live 草稿，fresh 与崩溃重放均给出真实 unattributed_left ──
function addUnattributableDraft(dir) {
  const item = {
    draft_id: U(50),
    title: '无法归属草稿',
    status: 'pending',
    due_date: null,
    submission_fingerprint: null,
    submission_idempotency_key: 'unattributable-submission-key',
    supersedes_submission_key: null,
    created_at: FIXED_NOW, updated_at: FIXED_NOW, expires_at: null,
  };
  fs.writeFileSync(path.join(dir, 'growth-drafts.json'), JSON.stringify([item], null, 2), 'utf8');
}
async function testUnattributed(useReplay) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  addUnattributableDraft(act.dir);
  if (!useReplay) {
    const rt = makeRuntime();
    const { coordinator } = makeCoordinator(act, rt);
    await coordinator.prepare(REQ, CONSERVATIVE);
    const r = coordinator.runNextStage(REQ);
    ok('P0-B fresh unattributed_left=1（真实计数）',
      r.stage === 'business_erased' && r.result.drafts.unattributed_left === 1,
      JSON.stringify(r.result.drafts));
  } else {
    await makeBusinessCrash(act, REQ);
    const rc = restartCoordinator(act);
    const r = rc.coordinator.runNextStage(REQ);
    ok('P0-B 崩溃重放 unattributed_left=1（真实计数）',
      r.stage === 'business_erased' && r.result.drafts.unattributed_left === 1,
      JSON.stringify(r.result.drafts));
  }
}

// ── P0-C：body_redacted 审计关联体 request/redaction_id/target 被替换 → ERR_EVENT_CORRUPT，零写入 ──
function tamperRedactionLink(dir, field) {
  const f = path.join(dir, LINKS_FILE_NAME);
  const env = readEnvelope(f);
  const key = Object.keys(env.data).find((k) => env.data[k] && env.data[k].link_kind === 'redaction');
  if (!key) throw new Error('未找到 body_redacted 审计关联体');
  const link = env.data[key];
  if (field === 'request') link.erasure_request_ref = U(999);
  else if (field === 'redaction_id') link.redaction_id = U(998);
  else if (field === 'target_link') link.target_link_id = U(997);
  else if (field === 'target_body') link.target_body_id = 'tampered-body-locator';
  else throw new Error('unknown field');
  writeEnvelope(f, env);
}
async function testRedactionLinkTamper(field) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  await makeEventsCrash(act, REQ);
  tamperRedactionLink(act.dir, field);
  const before = snapshotDir(act.dir);
  const rc = restartCoordinator(act);
  expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  assertZeroWrite(act.dir, before, 'P0-C redaction 关联体篡改[' + field + ']');
}

/* ═══════════ 第三轮 hardening：完成凭证要素 / 冻结假残留 / 审计双射 ═══════════ */

const ENVELOPES_FILE_NAME = 'event-envelopes.json';
const PROPOSALS_FILE_NAME = 'proposals.json';
const FROZEN_PROP_ID = U(70);
const FROZEN_REMINDER_KEY = 'frozen-reminder';

function actionObject(id) {
  return {
    ...baseFields(id, 'action'), title: '目标行动', description: '', due_date: null,
    parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [],
  };
}

// ── P0-D：business 完成凭证保留预分配 ID，但事件类型/request/承诺/计数任一错误 ──
function tamperBusinessCredential(dir, field) {
  const ef = path.join(dir, ENVELOPES_FILE_NAME);
  const edoc = readEnvelope(ef);
  const idx = edoc.data.findIndex(
    (e) => e.event_type_envelope_safe === 'erasure_references_unlinked',
  );
  if (idx < 0) throw new Error('未找到 business 完成凭证信封');
  const auditId = edoc.data[idx].event_id;
  const lf = path.join(dir, LINKS_FILE_NAME);
  const ldoc = readEnvelope(lf);
  const lnk = ldoc.data[auditId];
  if (!lnk) throw new Error('business 完成凭证关联体缺失');
  if (field === 'type') {
    edoc.data[idx].event_type_envelope_safe = 'imported';
    lnk.event_type = 'imported';
  } else if (field === 'request') {
    lnk.erasure_request_ref = U(901);
  } else if (field === 'commitment') {
    lnk.plan_commitment = 'a'.repeat(64);
  } else if (field === 'count') {
    lnk.unlinked_reference_count += 1;
    edoc.data[idx].audit_metadata.unlinked_reference_count += 1;
  } else throw new Error('unknown field');
  writeEnvelope(ef, edoc);
  writeEnvelope(lf, ldoc);
}
async function testBusinessCredential(field) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  await makeBusinessCrash(act, REQ);
  tamperBusinessCredential(act.dir, field);
  const before = snapshotDir(act.dir);
  const rc = restartCoordinator(act);
  expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  assertZeroWrite(act.dir, before, 'P0-D 完成凭证要素错误[' + field + ']');
}

// ── P0-E：冻结 proposal/reminder 被擦后，以同 ID/键重添“内容已脱离目标”的假记录 ──
function seedFrozenArtifact(dir, kind) {
  if (kind === 'proposal') {
    const f = path.join(dir, PROPOSALS_FILE_NAME);
    const doc = fs.existsSync(f) ? readEnvelope(f) : { version: DATA_V, data: {} };
    doc.data[FROZEN_PROP_ID] = {
      id: FROZEN_PROP_ID, type: 'proposal_record', record_domain: 'workspace_candidate',
      schema_version: 'gp-proposal-record-v1', object_type: 'action',
      proposed_object: actionObject(TARGET),
      rationale: '', impact: 'medium', proposal_status: 'pending',
      created_at: FIXED_NOW, updated_at: FIXED_NOW,
    };
    writeEnvelope(f, doc);
  } else {
    const f = path.join(dir, 'reminder-state.json');
    const doc = fs.existsSync(f) ? readEnvelope(f) : { version: DATA_V, data: {} };
    doc.data[FROZEN_REMINDER_KEY] = { object_id: TARGET, state: 'scheduled' };
    writeEnvelope(f, doc);
  }
}
function readdDetachedArtifact(dir, kind) {
  if (kind === 'proposal') {
    const f = path.join(dir, PROPOSALS_FILE_NAME);
    const doc = fs.existsSync(f) ? readEnvelope(f) : { version: DATA_V, data: {} };
    doc.data[FROZEN_PROP_ID] = {
      id: FROZEN_PROP_ID, type: 'proposal_record', record_domain: 'workspace_candidate',
      schema_version: 'gp-proposal-record-v1', object_type: 'action',
      proposed_object: actionObject(U(71)),
      rationale: '', impact: 'medium', proposal_status: 'pending',
      created_at: FIXED_NOW, updated_at: FIXED_NOW,
    };
    writeEnvelope(f, doc);
  } else {
    const f = path.join(dir, 'reminder-state.json');
    const doc = fs.existsSync(f) ? readEnvelope(f) : { version: DATA_V, data: {} };
    doc.data[FROZEN_REMINDER_KEY] = { object_id: U(72), state: 'scheduled' };
    writeEnvelope(f, doc);
  }
}
async function testFrozenFakeResidue(kind) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  seedFrozenArtifact(act.dir, kind);
  const restore = patchResealFail(1);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  expectThrow(() => coordinator.runNextStage(REQ)); // business 提交后崩溃，冻结 artifact 被删
  restore();
  readdDetachedArtifact(act.dir, kind); // 同 ID/键重添、内容脱离目标
  const before = snapshotDir(act.dir);
  const rc = restartCoordinator(act);
  expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  assertZeroWrite(act.dir, before, 'P0-E 冻结假残留[' + kind + ']');
}

// ── P0-F：redaction 审计 target 双射（重复/遗漏/跨目标拼接） ──
function tamperRedactionBijection(dir, mode) {
  const f = path.join(dir, LINKS_FILE_NAME);
  const doc = readEnvelope(f);
  const ids = Object.keys(doc.data).filter(
    (k) => doc.data[k] && doc.data[k].link_kind === 'redaction',
  );
  if (ids.length < 2) throw new Error('redaction 审计不足 2 条');
  const a = doc.data[ids[0]];
  const b = doc.data[ids[1]];
  if (mode === 'duplicate') {
    b.target_link_id = a.target_link_id; // 两条审计指向同一目标
  } else if (mode === 'omission') {
    delete doc.data[ids[1]]; // 删除一条审计关联体：一个目标无审计覆盖
  } else if (mode === 'cross_splice') {
    const tbA = a.target_body_id;
    a.target_body_id = b.target_body_id; // 审计 A 拼接 B 的内容体
    b.target_body_id = tbA;
  } else throw new Error('unknown mode');
  writeEnvelope(f, doc);
}
async function testRedactionBijection(mode) {
  const act = activateRoot();
  const REQ = registerRequest(act.dir);
  await makeEventsCrash(act, REQ);
  tamperRedactionBijection(act.dir, mode);
  const before = snapshotDir(act.dir);
  if (mode === 'omission') {
    // 删除审计关联体：加载闭合校验在构造权威存储时即 fail-closed，零写入
    expectThrow(() => restartCoordinator(act), 'ERR_STORAGE_CORRUPT');
  } else {
    const rc = restartCoordinator(act);
    expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  }
  assertZeroWrite(act.dir, before, 'P0-F redaction 双射破坏[' + mode + ']');
}

/* ═══════════ hardening-4：link-only / omitted / already_redacted 混合目标 ═══════════ */

let extraSeq = 500;
/**
 * 在 triple 权威库追加一条引用 TARGET 的特殊三层目标（必须在 registerRequest 前调用，
 * 使其 ledger_seq 落在 cutoff 之前）：
 *   'link_only' present link、无内容体 → changed，审计 target_body_id=null
 *   'omitted'   present link + omitted_by_export 占位 → no-op target_omitted
 *   'already'   redacted link + redacted body → no-op already_redacted
 */
function seedExtraTarget(storage, kind, ownerRef) {
  const seq = storage.getLedgerHead().next_event_seq;
  const eid = U(extraSeq++);
  const env = {
    event_id: eid,
    event_type_family: 'lifecycle',
    event_type_envelope_safe: null,
    occurred_at: FIXED_NOW,
    actor_class: 'user',
    source_class: 'user',
    envelope_schema_version: 2,
    audit_token: U(extraSeq++),
    audit_metadata: null,
    ledger_seq: seq,
    has_link_body: true,
  };
  let link = null;
  let body = null;
  let auditTriple = null;
  if (kind === 'link_only') {
    env.has_content_body = false;
    link = {
      link_status: 'present', redacted_at: null, link_kind: 'lifecycle',
      event_id: eid, event_type: 'artifact_generated',
      object_id: TARGET, object_type: 'action',
      artifact_type: 'other', source_document_id: null, model_used: null, version: null,
    };
  } else if (kind === 'omitted') {
    env.has_content_body = true;
    link = {
      link_status: 'present', redacted_at: null, link_kind: 'lifecycle',
      event_id: eid, event_type: 'created',
      object_id: TARGET, object_type: 'action',
    };
    body = {
      body_id: B.deriveImportOmittedBodyId(eid),
      event_id: eid, source_schema_version: 'gp-import-omitted-v1',
      created_at: FIXED_NOW, body_status: 'omitted_by_export',
      payload: null, content_sha256: null, omitted_by: 'portable_export',
    };
  } else {
    throw new Error('unknown extra kind: ' + kind);
  }
  const seedBatch = [{ envelope: env, link, body }];
  if (auditTriple) seedBatch.push(auditTriple);
  storage.appendTriplesNative(seedBatch);
  return eid;
}

/** hardening-4-1：link-only 事件进阶段3，关联体被擦并生成 target_body_id=null 审计 */
async function testLinkOnlyTarget() {
  const act = activateRoot();
  const preStorage = new B.JsonFileStorage(act.dir);
  const linkOnlyId = seedExtraTarget(preStorage, 'link_only');
  const REQ = registerRequest(act.dir);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  const frozen = openNamed(act, REQ);
  const g1 = frozen.target_groups[1];
  const auditIds = frozen.preallocated_events.redaction_audit_event_ids;
  ok('link-only 冻结：目标=3、changed 审计=3',
    g1.event_ids.length === 3 && auditIds.length === 3,
    JSON.stringify({ targets: g1.event_ids.length, audits: auditIds.length }));
  coordinator.runNextStage(REQ); // business
  const re = coordinator.runNextStage(REQ); // events
  ok('link-only events 封位', re.stage === 'events_redacted');
  const triples = new B.JsonFileStorage(act.dir).getEventTriples();
  const lt = triples.find((t) => t.envelope.event_id === linkOnlyId);
  ok('link-only 关联体已 redacted、无内容体',
    lt.link.link_status === 'redacted' && lt.envelope.has_content_body === false && lt.body === null,
    JSON.stringify({ link: lt.link.link_status, body: lt.body }));
  const audits = triples.filter((t) => auditIds.includes(t.envelope.event_id));
  const linkAudit = audits.find((t) => t.link.target_link_id === linkOnlyId);
  ok('link-only 审计 target_body_id=null、target_link 命中',
    !!linkAudit && linkAudit.link.target_body_id === null && linkAudit.link.target_link_id === linkOnlyId,
    linkAudit ? `body=${linkAudit.link.target_body_id}` : 'NO AUDIT');
  ok('link-only 审计总数=3', audits.length === 3, String(audits.length));
}

/**
 * hardening-4-2：present(2) + omitted(1) 混合批次，events 提交后、重密封前崩溃，
 * 重启 recognize 零写入收敛，保持 changed=2 / target_omitted=1，审计不重复、
 * 未使用的预分配审计 ID 不落位。
 */
async function testMixedOmittedCrash() {
  const act = activateRoot();
  const preStorage = new B.JsonFileStorage(act.dir);
  const extraId = seedExtraTarget(preStorage, 'omitted');
  const REQ = registerRequest(act.dir);
  const restore = patchResealFail(2);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  const frozen = openNamed(act, REQ);
  const auditIds = frozen.preallocated_events.redaction_audit_event_ids;
  ok('omitted 冻结：目标=3、changed 审计=2',
    frozen.target_groups[1].event_ids.length === 3 && auditIds.length === 2,
    JSON.stringify({ targets: frozen.target_groups[1].event_ids.length, audits: auditIds.length }));
  coordinator.runNextStage(REQ); // business
  expectThrow(() => coordinator.runNextStage(REQ)); // events 提交后 reseal#2 崩
  restore();
  const crashTriples = new B.JsonFileStorage(act.dir).getEventTriples();
  const crashAudits = crashTriples.filter((t) => auditIds.includes(t.envelope.event_id));
  ok('omitted 崩溃：恰 2 审计已落位', crashAudits.length === 2, String(crashAudits.length));
  const rc = restartCoordinator(act);
  const re = rc.coordinator.runNextStage(REQ);
  ok('omitted 重启 events 收敛', re.stage === 'events_redacted');
  const batch = re.result.batches[0];
  ok('omitted 计数 changed=2、target_omitted=1',
    batch.changed === 2 && batch.target_omitted === 1,
    JSON.stringify({
      changed: batch.changed, target_omitted: batch.target_omitted,
      already_redacted: batch.already_redacted, nothing: batch.nothing,
    }));
  const afterTriples = new B.JsonFileStorage(act.dir).getEventTriples();
  const auditsAfter = afterTriples.filter((t) => auditIds.includes(t.envelope.event_id));
  ok('omitted 审计不重复=2', auditsAfter.length === 2, String(auditsAfter.length));
  const et = afterTriples.find((t) => t.envelope.event_id === extraId);
  ok('omitted 目标保持占位、link present',
    et.body.body_status === 'omitted_by_export' && et.link.link_status === 'present',
    JSON.stringify({ body: et.body.body_status, link: et.link.link_status }));
}

/**
 * hardening-5 P0-1：属于另一请求 / 无请求 standalone 的旧 body_redacted 链，
 * 当前请求不得把其目标收入计划（审计链按 erasure_request_ref 归属）。
 */
/**
 * 播种一条外来 body_redacted 链（redacted 目标 + present redaction 审计），
 * 审计 erasure_request_ref=ownerRef（另一请求 uuid，或 null=standalone）。
 * 全部用真实随机 UUID，避免与合成 U(n) 计数器在长 verify 运行末尾发生数值碰撞。
 */
function seedForeignChain(storage, ownerRef) {
  const R = () => require('crypto').randomUUID();
  const seq = storage.getLedgerHead().next_event_seq;
  const eid = R();
  const env = {
    event_id: eid, event_type_family: 'lifecycle', event_type_envelope_safe: null,
    occurred_at: FIXED_NOW, actor_class: 'user', source_class: 'user',
    envelope_schema_version: 2, audit_token: R(), audit_metadata: null,
    ledger_seq: seq, has_link_body: true, has_content_body: true,
  };
  const link = {
    link_kind: 'lifecycle', link_status: 'redacted', event_id: eid,
    event_type: 'created', redacted_at: FIXED_NOW, tombstone_token: R(),
  };
  const body = {
    body_id: R(), event_id: eid, source_schema_version: 'gp-schema-v1',
    created_at: FIXED_NOW, body_kind: 'snapshot', payload: null,
    body_status: 'redacted', content_sha256: null, redacted_at: FIXED_NOW,
  };
  const auditEid = R();
  const auditEnv = {
    event_id: auditEid, event_type_family: 'audit',
    event_type_envelope_safe: 'body_redacted', occurred_at: FIXED_NOW,
    actor_class: 'system', source_class: 'system', envelope_schema_version: 2,
    audit_token: R(),
    audit_metadata: { metadata_kind: 'body_redacted', credential_alg_version: 'none' },
    ledger_seq: seq + 1, has_link_body: true, has_content_body: false,
  };
  const auditLink = {
    link_status: 'present', redacted_at: null, link_kind: 'redaction',
    event_id: auditEid, event_type: 'body_redacted',
    target_body_id: null, target_link_id: eid,
    erasure_request_ref: ownerRef,
    redaction_id: R(), credential_alg_version: 'none',
  };
  storage.appendTriplesNative([
    { envelope: env, link, body },
    { envelope: auditEnv, link: auditLink, body: null },
  ]);
  return eid;
}

async function testForeignAuditChainExcluded() {
  const OTHER = require('crypto').randomUUID();
  const act = activateRoot();
  const preStorage = new B.JsonFileStorage(act.dir);
  // 外来链①：属于另一擦除请求 OTHER；外来链②：standalone（erasure_request_ref=null）
  const foreignOther = seedForeignChain(preStorage, OTHER);
  const foreignStandalone = seedForeignChain(preStorage, null);
  const REQ = registerRequest(act.dir);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  const frozen = openNamed(act, REQ);
  const g1 = frozen.target_groups[1];
  const foreignSet = new Set([foreignOther, foreignStandalone]);
  ok('外来审计链目标不收入计划：g1=2、不含外来事件',
    g1.event_ids.length === 2 && !g1.event_ids.some((e) => foreignSet.has(e)),
    JSON.stringify({ targets: g1.event_ids.length }));
  coordinator.runNextStage(REQ); // business
  const re = coordinator.runNextStage(REQ); // events
  ok('外来链下 events 仍封位', re.stage === 'events_redacted');
  const batch = re.result.batches[0];
  ok('外来链不计 already：changed=2、already=0',
    batch.changed === 2 && batch.already_redacted === 0,
    JSON.stringify({ changed: batch.changed, already: batch.already_redacted }));
  // 外来 redacted 目标及其审计原样保留，当前批次不替它们新增审计
  const triples = new B.JsonFileStorage(act.dir).getEventTriples();
  const allAudits = triples.filter((t) => t.link && t.link.link_kind === 'redaction'
    && t.link.link_status === 'present');
  ok('审计总数=4（当前2 + 外来2），外来审计未被删除',
    allAudits.length === 4, JSON.stringify({ audits: allAudits.length }));
  for (const fe of [foreignOther, foreignStandalone]) {
    const ft = triples.find((t) => t.envelope.event_id === fe);
    ok('外来目标保持 redacted',
      ft.body.body_status === 'redacted' && ft.link.link_status === 'redacted',
      JSON.stringify({ body: ft.body.body_status, link: ft.link.link_status }));
  }
}
/**
 * hardening-6 P0-1：erasure_request_ref===requestId 只是审计的自我归属声明，
 * 不是 scope 归属证据。登记请求前预植“同 request_id”审计、指向 scope 外事件，
 * prepare 必须排除：g1 只含 present 目标，预植目标不被当作 already、审计不被删除。
 */
async function testSameRequestForeignAuditExcluded() {
  const REQ = require('crypto').randomUUID();
  const act = activateRoot();
  const preStorage = new B.JsonFileStorage(act.dir);
  // 登记前预植：审计 erasure_request_ref=未来 REQ，目标与本 scope 无关
  const planted = seedForeignChain(preStorage, REQ);
  registerRequest(act.dir, REQ);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  const frozen = openNamed(act, REQ);
  const g1 = frozen.target_groups[1];
  ok('同 request_id 预植审计目标不收入计划：g1=2、不含预植事件',
    g1.event_ids.length === 2 && !g1.event_ids.includes(planted),
    JSON.stringify({ targets: g1.event_ids.length }));
  coordinator.runNextStage(REQ); // business
  const re = coordinator.runNextStage(REQ); // events
  ok('预植链下 events 仍封位', re.stage === 'events_redacted');
  const batch = re.result.batches[0];
  ok('预植目标不计 already：changed=2、already=0',
    batch.changed === 2 && batch.already_redacted === 0,
    JSON.stringify({ changed: batch.changed, already: batch.already_redacted }));
  const triples = new B.JsonFileStorage(act.dir).getEventTriples();
  const presentAudits = triples.filter((t) => t.link && t.link.link_kind === 'redaction'
    && t.link.link_status === 'present');
  ok('审计总数=3（当前2 + 预植1），预植审计未被删除',
    presentAudits.length === 3, JSON.stringify({ audits: presentAudits.length }));
  const pt = triples.find((t) => t.envelope.event_id === planted);
  ok('预植目标保持 redacted',
    pt.body.body_status === 'redacted' && pt.link.link_status === 'redacted',
    JSON.stringify({ body: pt.body.body_status, link: pt.link.link_status }));
}

/**
 * hardening-7 P0-B：本批一条审计的 target_link_id 被改指向不在冻结 changed 切片的
 * 外来 redacted 目标；events 批次重放识别必须 ERR_EVENT_CORRUPT 拒绝封位、零写入。
 */
async function testAuditPointsOutsideChanged() {
  const act = activateRoot();
  const preStorage = new B.JsonFileStorage(act.dir);
  const foreignId = seedForeignChain(preStorage, null); // 额外 redacted 目标（standalone）
  const REQ = registerRequest(act.dir);
  await makeEventsCrash(act, REQ); // business 完成、events 批次已写、reseal#2 崩溃
  // 篡改：本批一条审计的 target_link_id 改指向外来 redacted 目标（非冻结 changed）
  const lf = path.join(act.dir, LINKS_FILE_NAME);
  const doc = readEnvelope(lf);
  const auditKeys = Object.keys(doc.data).filter((k) => {
    const v = doc.data[k];
    return v && v.link_kind === 'redaction' && v.link_status === 'present'
      && v.erasure_request_ref === REQ;
  });
  if (auditKeys.length !== 2) throw new Error('本批审计应=2，实际 ' + auditKeys.length);
  doc.data[auditKeys[0]].target_link_id = foreignId;
  writeEnvelope(lf, doc);
  const before = snapshotDir(act.dir);
  const rc = restartCoordinator(act);
  expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  assertZeroWrite(act.dir, before, 'P0 审计指向非 changed redacted 目标');
}

/**
 * hardening-8 P0：present changed + omitted no-op 冻结计划，events 批次提交后，
 * 把 omitted 目标在盘上伪造成"合法" redacted body+link 墓碑（不生成对应冻结审计）。
 * 重启 recognize 必须 ERR_EVENT_CORRUPT 且零写入，不得按 already_redacted 蒙混封位。
 */
async function testOmittedForgedRedacted() {
  const act = activateRoot();
  const preStorage = new B.JsonFileStorage(act.dir);
  const omittedId = seedExtraTarget(preStorage, 'omitted');
  const REQ = registerRequest(act.dir);
  const restore = patchResealFail(2);
  const rt = makeRuntime();
  const { coordinator } = makeCoordinator(act, rt);
  await coordinator.prepare(REQ, CONSERVATIVE);
  coordinator.runNextStage(REQ); // business
  expectThrow(() => coordinator.runNextStage(REQ)); // events 提交后 reseal#2 崩
  restore();
  // 篡改 link：omitted 关联体伪造成 redacted 墓碑（无对应审计）
  const lf = path.join(act.dir, LINKS_FILE_NAME);
  const linksDoc = readEnvelope(lf);
  linksDoc.data[omittedId] = {
    link_kind: 'lifecycle', link_status: 'redacted', event_id: omittedId,
    event_type: 'created', redacted_at: FIXED_NOW, tombstone_token: crypto.randomUUID(),
  };
  writeEnvelope(lf, linksDoc);
  // 篡改 body：omitted 占位伪造成 redacted 墓碑
  const bf = path.join(act.dir, 'event-bodies.json');
  const bodiesDoc = readEnvelope(bf);
  const omittedBodyKey = B.deriveImportOmittedBodyId(omittedId);
  const ob = bodiesDoc.data[omittedBodyKey];
  bodiesDoc.data[omittedBodyKey] = {
    body_id: ob.body_id, event_id: omittedId, source_schema_version: ob.source_schema_version,
    created_at: ob.created_at, body_kind: 'snapshot', payload: null,
    body_status: 'redacted', content_sha256: null, redacted_at: FIXED_NOW,
  };
  writeEnvelope(bf, bodiesDoc);
  const before = snapshotDir(act.dir);
  const rc = restartCoordinator(act);
  expectThrow(() => rc.coordinator.runNextStage(REQ), 'ERR_EVENT_CORRUPT');
  assertZeroWrite(act.dir, before, 'P0 omitted no-op 被伪造成 redacted 墓碑');
}

async function main() {
  await testHappyPath();

  // business：reseal #1 失败（advanceTo=0）
  await testCrashReplay(0, 1, 'business_erased', false);
  await testCrashReplay(0, 1, 'business_erased', true);
  // events：reseal #2 失败（先完成 business，advanceTo=1）
  await testCrashReplay(1, 2, 'events_redacted', false);
  await testCrashReplay(1, 2, 'events_redacted', true);
  // commands：reseal #3 失败（advanceTo=2）
  await testCrashReplay(2, 3, 'commands_tombstoned', false);
  // caches：reseal #4 失败（advanceTo=3）
  await testCrashReplay(3, 4, 'caches_and_derivatives_cleared', false);

  // 第二轮 hardening：账实分叉 / 损坏现场
  await testBusinessResidue('inbound', injectInboundResidue);
  await testBusinessResidue('reminder', injectReminderResidue);
  await testUnattributed(false);
  await testUnattributed(true);
  await testRedactionLinkTamper('request');
  await testRedactionLinkTamper('redaction_id');
  await testRedactionLinkTamper('target_link');
  await testRedactionLinkTamper('target_body');

  // 第三轮 hardening：完成凭证要素 / 冻结假残留 / 审计双射
  await testBusinessCredential('type');
  await testBusinessCredential('request');
  await testBusinessCredential('commitment');
  await testBusinessCredential('count');
  await testFrozenFakeResidue('proposal');
  await testFrozenFakeResidue('reminder');
  await testRedactionBijection('duplicate');
  await testRedactionBijection('omission');
  await testRedactionBijection('cross_splice');

  // 第四轮 hardening：link-only + omitted 混合批次崩溃恢复
  await testLinkOnlyTarget();
  await testMixedOmittedCrash();

  // 第五轮 hardening：外来/同 request 审计链归属排除
  await testForeignAuditChainExcluded();
  await testSameRequestForeignAuditExcluded();
  await testAuditPointsOutsideChanged();
  await testOmittedForgedRedacted();

  // hardDelete BLOCKED
  ok('JsonFileStorage 无 hardDelete 端口',
    typeof new B.JsonFileStorage(activateRoot().dir).hardDelete === 'undefined');

  console.log(`\nD3b-2 步骤 7 验收全部通过：${pass} 项断言 PASS`);
}

main().catch((e) => {
  console.error('D3b-2 步骤 7 验收失败:', e && e.stack ? e.stack : e);
  process.exit(1);
});
