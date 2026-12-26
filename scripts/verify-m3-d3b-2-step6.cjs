/**
 * M3·D3b-2 步骤 6 验收：ErasureCoordinator prepare / abort / reconfirm / resume
 * 与阶段 1（plan_committed）编排（D3b-2 设计 v0.2.3 §3、§5、§8）。
 *
 * 全部在隔离 tmp 目录运行，node 侧直调 bundle/迁移/擦除 CJS，不触网、不起 Electron、
 * 不触碰生产自用库（MIGRATION_COMPLETE=false）；无 IPC/preload/UI 写通道。
 *
 * 覆盖：
 *  A 真实 B 路由激活 triple 库 + commitDomain 登记 erasure_request；
 *  B prepare 全链：门排空→冻结→槽a/keys/journal prepared→begin CAS recorded v0→processing v1
 *    （真实连续链，槽不重密封）；ledger 仍 triple_authoritative；
 *  C resume 同实例 ready_processing 验签；
 *  D processing→abort(recorded)：状态 CAS→吊销 DEK→删双槽→最后删 journal→门 idle；
 *    业务目标与幸存引用零改动；
 *  E abort 后 re-prepare：基线 n′=1、begin→2；
 *  F precommit 崩溃（awaiting_begin）：重启 bootstrap 接管→reconfirm 重放 begin（不重密封）；
 *  G abort_tuple（状态 CAS 已完成、物理清理未开始）：重启 bootstrap 分类→新协调器续完 abort；
 *  H processing 缺 DEK 必须 preserve（不能冒充 abort）；槽密文篡改 bootstrap preserve；
 *  I 在途活动排空；重复 prepare / 缺 target 参数零写入拒绝；
 *  J hardDelete BLOCKED，无 execute-erasure / erasure-status IPC。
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
async function expectThrowAsync(fn, code) {
  try { await fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b2s6-'));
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

/** 造内联影子库并 B 路由激活，返回 triple 隔离库 */
function activateRoot() {
  const root = mkTmp();
  const dir = path.join(root, 'live');
  const seed = new B.JsonFileStorage(dir);
  const doCommit = (req) => {
    const rr = seed.commitDomain(req);
    if (!rr.receipt.ok) throw new Error('commit 失败: ' + JSON.stringify(rr.receipt));
    return rr;
  };
  // 基线 note：created + archived（link-only），保证 B 路由真实三层影子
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
  // 擦除夹具：目标 action + 幸存 action（why_ref_ids 指向目标）
  doCommit({
    command: 'SeedFixture', idempotencyKey: 'k-fixture', fingerprint: B.checksumOf({ id: 'fixture' }),
    upsertObjects: [
      { ...baseFields(TARGET, 'action'), title: '目标行动', description: '', due_date: null,
        parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [] },
      { ...baseFields(SURVIVOR, 'action'), title: '幸存行动', description: '', due_date: null,
        parent_goal_id: null, why_ref_ids: [TARGET], commitment_ref_id: null, related_question_ids: [] },
    ],
    // 为 TARGET 造 created(snapshot) + updated(delta) 两个内容体事件，
    // 使阶段 3 redaction 目标数=2，验证审计 ID 逐目标分配（P0-4）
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
  const protector = KP.createTestKeyProtector('verify-d3b2s6');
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
    // 该固定根在夹具中不存在 → 扫描器已运行且证明无副本 → 空数组。
    plaintextDir: path.join(root, 'backups-plaintext'),
    plaintextLister: makePlaintextLister(path.join(root, 'backups-plaintext')),
    cachePorts: cachePorts(dir),

    quarantineDir, quarantineLister: makeQuarantineLister(quarantineDir),
  };
}

/**
 * 只读明文/临时/恢复副本枚举（D3b-6-1 closeout P0-2）：固定根目录
 * `<root>/backups-plaintext`，逐文件算 before_sha256，rel 用相对文件名
 * （固定根白名单、禁路径分隔）。不存在/空目录 = 扫描器已运行且证明无副本 → []。
 */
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

/**
 * 只读 active 备份枚举：读备份目录 backup-registry.json（不存在=确无备份→[]），
 * 不 mkdir、不构造会写盘的 EncryptedBackupService。供协调器冻结 candidate_backup_ids。
 */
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

/**
 * quarantine 可信扫描器（P0-4）：真实枚举固定根 quarantine/quarantine.json；
 * 文件不存在 = 可信证明为空（返回 []），存在 = 作为待清理定位符（保守，不解析密封 payload）。
 * 不 mkdir、不写盘。
 */
function makeQuarantineLister(quarantineDir) {
  return function listQuarantineLocators() {
    const f = path.join(quarantineDir, 'quarantine.json');
    if (!fs.existsSync(f)) return [];
    return [{ kind: 'migration_quarantine', ref: 'quarantine/quarantine.json' }];
  };
}

/** 在 quarantine 固定根放置一个隔离存储文件（用于非空反例） */
function seedQuarantineFile(quarantineDir) {
  fs.mkdirSync(quarantineDir, { recursive: true });
  fs.writeFileSync(
    path.join(quarantineDir, 'quarantine.json'),
    JSON.stringify({ schema: 'gp-migration-quarantine-v1', migration_id: crypto.randomUUID(),
      alg: 'test-base64-not-encryption', count: 1, sealed: true }),
  );
}

const Drafts = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-drafts.cjs'));

/** 构造一条草稿（仅提交键链参与归属，title 不参与） */
function makeDraft(id, opts) {
  const o = Object.assign({
    submission: null, supersedes: null, expires: null, title: '草稿', status: 'pending',
  }, opts || {});
  return {
    draft_id: id,
    title: o.title,
    status: o.status,
    due_date: null,
    created_at: FIXED_NOW,
    updated_at: FIXED_NOW,
    expires_at: o.expires,
    submission_fingerprint: null,
    submission_idempotency_key: o.submission,
    supersedes_submission_key: o.supersedes,
  };
}

/**
 * 在 triple 库为 TARGET 追加一条携带 idempotency_key 的事件（native），
 * 使其关联体进入 scopeCommandKeys（供草稿归属）；返回该键。
 */
function addScopeEventKey(dir) {
  const store = new B.JsonFileStorage(dir);
  // 命令幂等键与事件关联体 idempotency_key 必须是同一个键，
  // 否则事件引用的键在命令台账中缺失，会被协调器判为 missing_idempotency_key
  const key = 'k-target-scope-' + crypto.randomUUID().slice(0, 8);
  const rr = store.commitDomain({
    command: 'AddScopeEvent', idempotencyKey: key,
    fingerprint: B.checksumOf({ id: key }),
    upsertObjects: [],
    appendEvents: [B.LedgerEventSchema.parse({
      id: crypto.randomUUID(), event_type: 'updated', object_id: TARGET, object_type: 'action',
      timestamp: FIXED_NOW, actor: 'user', source: 'user', idempotency_key: key, proposal_id: null,
      payload: { before: { id: TARGET }, changed_fields: ['title'], after: { id: TARGET, title: 'x' } },
    })],
  });
  if (!rr.receipt.ok) throw new Error('scope event 失败: ' + JSON.stringify(rr.receipt));
  return key;
}

/** 解封槽 a，返回 body（用于断言冻结计划内容） */
function openSlotA(dir, protector, REQ) {
  const jr = Journal.readErasureJournal(dir);
  const store = PBS.createPlanBodyStore(dir, protector);
  const opened = store.openSlot({
    slot: 'a', requestId: REQ, executionVersion: jr.data.plan_body_baseline,
    commitment: jr.data.plan_body_commitment,
  });
  return opened.body;
}

/**
 * 在 triple 库登记一条 erasure_request，返回 request id。
 * @param {object} [opts]
 * @param {boolean} [opts.ready=true] 是否把 execution_availability 置为 ready（triple 库）
 * @param {boolean} [opts.hardDelete=false] hard_delete 取值（默认子集 erasure）
 */
function registerRequest(dir, opts) {
  const options = Object.assign({ ready: true, hardDelete: false }, opts || {});
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const subjectRef = 'action:' + TARGET;
  const scopeSnapshot = B.buildErasureScopeSnapshot({
    scopeKind: 'single_object', subjectRef, objects: store.getAllObjects(), head, cutoffs,
  });
  const built = B.buildRequestErasure({
    subject_ref: subjectRef, scope_kind: 'single_object',
    target_kinds: ['growth_object', 'content_body', 'event_content_bodies'],
    cutoff_generation: cutoffs.cutoff_generation,
    cutoff_event_seq: cutoffs.cutoff_event_seq,
    scope_snapshot: scopeSnapshot,
    hard_delete: options.hardDelete,
  });
  // triple 库登记侧确认具备执行条件：execution_availability='ready'（buildRequestErasure
  // 默认 requires_migration_and_activation，需在 triple 登记侧显式置 ready）
  if (options.ready) built.objects[0].execution_availability = 'ready';
  const rr = store.commitDomain({
    command: 'RegisterErasure', idempotencyKey: 'k-register-' + built.objects[0].id,
    fingerprint: B.checksumOf({ id: built.objects[0].id }),
    upsertObjects: built.objects, appendEvents: built.events,
  });
  if (!rr.receipt.ok) throw new Error('登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}

/**
 * 在 triple 库登记一条 global（全域）erasure_request，返回 request id。
 * subject_ref='all-growth'，target_kinds=['all']（创建时展开固定）。
 */
function registerGlobalRequest(dir) {
  const store = new B.JsonFileStorage(dir);
  const head = store.getLedgerHead();
  const cutoffs = B.buildErasureCutoffs(head);
  const subjectRef = 'all-growth';
  const scopeSnapshot = B.buildErasureScopeSnapshot({
    scopeKind: 'global', subjectRef, objects: store.getAllObjects(), head, cutoffs,
  });
  const built = B.buildRequestErasure({
    subject_ref: subjectRef, scope_kind: 'global',
    target_kinds: ['all'],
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
  if (!rr.receipt.ok) throw new Error('全域登记失败: ' + JSON.stringify(rr.receipt));
  return built.objects[0].id;
}

let uuidCounter = 100;
function makeRuntime() {
  const gate = Maintenance.createErasureMaintenanceGate();
  const registry = B.createErasureCapabilityRegistry();
  const randomUuid = () => U(uuidCounter++);
  return { gate, registry, randomUuid };
}
function makeCoordinator(dir, protector, rt, backupLister, quarantineLister, plaintextLister) {
  const storage = new B.JsonFileStorage(dir);
  storage.bindErasureCapabilityRegistry(rt.registry);
  const coordinator = EC.createErasureCoordinator({
    dataDir: dir, storage, gate: rt.gate, registry: rt.registry, protector,
    now: () => FIXED_NOW, randomUuid: rt.randomUuid, listActiveBackups: backupLister,
    listPlaintextRecoveryLocators: plaintextLister || makePlaintextLister(null),
    ...cachePorts(dir),
    listQuarantineLocators: quarantineLister,
  });
  return { storage, coordinator };
}

/** 范围子集 erasure 正例统一采用经用户确认的保守非治理命令键全墓碑策略 */
const CONSERVATIVE = { unmappedKeysPolicy: 'tombstone_all_confirmed' };

/**
 * 步骤 6 测试缺口：abort 物理清理三个真实故障窗口（一次性故障，首次 abort 停在窗口、
 * 续跑收敛），各覆盖同实例与重启；重启路径用构造期默认 gateHandle、abort 不显式传参。
 *  window:
 *   dek_revoked_slot_present       ① DEK 已吊销（keys 没了）、槽 a 仍在
 *   slot_a_deleted                 ② 槽 a 已删、journal 仍在
 *   double_slot_deleted_journal_present ③ 双槽已删、journal 仍在
 */
async function runCrashWindow(windowName, restart) {
  const act = activateRoot();
  const dir = act.dir;
  const REQ = registerRequest(dir);

  const origCreate = PBS.createPlanBodyStore;
  const origRemoveJournal = Journal.removeErasureJournal;
  PBS.createPlanBodyStore = function wrapped(...args) {
    const s = origCreate.apply(this, args);
    const origDelete = s.deleteSlot.bind(s);
    if (windowName === 'dek_revoked_slot_present') {
      // revoke 成功后首个 deleteSlot 一次性失败 → keys 没了、槽 a 仍在
      let fired = false;
      s.deleteSlot = function onceDel(slot) {
        if (!fired) { fired = true; throw new Error('once: stop after revoke'); }
        return origDelete(slot);
      };
    } else if (windowName === 'slot_a_deleted') {
      // deleteSlot('a') 成功后首个 deleteSlot('b') 一次性失败 → 槽 a 已删
      let fired = false;
      s.deleteSlot = function onceDelB(slot) {
        if (slot === 'b' && !fired) { fired = true; throw new Error('once: stop after delete a'); }
        return origDelete(slot);
      };
    }
    return s;
  };
  if (windowName === 'double_slot_deleted_journal_present') {
    // 双槽删除后 journal 移除一次性失败 → journal 仍在
    let fired = false;
    Journal.removeErasureJournal = function onceRemove(d) {
      if (!fired) { fired = true; throw new Error('once: stop before journal remove'); }
      return origRemoveJournal(d);
    };
  }

  const rt = makeRuntime();
  const stor = new B.JsonFileStorage(dir);
  stor.bindErasureCapabilityRegistry(rt.registry);
  const coordinator = EC.createErasureCoordinator({
    dataDir: dir, storage: stor, gate: rt.gate, registry: rt.registry,
    protector: act.protector, now: () => FIXED_NOW, randomUuid: rt.randomUuid,
    listActiveBackups: act.backupLister,
        listPlaintextRecoveryLocators: act.plaintextLister, ...act.cachePorts, listQuarantineLocators: act.quarantineLister,
  });
  await coordinator.prepare(REQ, CONSERVATIVE);
  // 首次 abort 停在目标故障窗口
  await expectThrowAsync(() => coordinator.abort(REQ, 'recorded'), undefined);

  if (windowName === 'dek_revoked_slot_present') {
    ok(windowName + '：keys 已吊销、槽 a 仍在',
      !exists(dir, 'erasure-keys.json') && exists(dir, 'erasure-plan-a.enc'));
  } else if (windowName === 'slot_a_deleted') {
    ok(windowName + '：槽 a 已删、journal 仍在',
      !exists(dir, 'erasure-plan-a.enc') && exists(dir, 'erasure-journal.json'));
  } else {
    ok(windowName + '：双槽已删、journal 仍在',
      !exists(dir, 'erasure-plan-a.enc') && !exists(dir, 'erasure-plan-b.enc')
      && exists(dir, 'erasure-journal.json'));
  }

  if (!restart) {
    // P0-4：abort_tuple 终态已冻结 recorded，谎报 withdrawn 必须拒绝且零写入
    const snapW = snapshotDir(dir);
    await expectThrowAsync(() => coordinator.abort(REQ, 'withdrawn'), 'ERR_ERASURE_PHASE');
    assertZeroWrite(dir, snapW, windowName + ' 谎报终态拒绝');
    // 同实例续跑：一次性故障原语已恢复，abort 收敛
    const r2 = await coordinator.abort(REQ, 'recorded');
    ok(windowName + ' 同实例续完：journal 删、门 idle',
      r2.journal_deleted === true && rt.gate.snapshot().state === 'idle');
  } else {
    // 重启：故障窗口已由首个协调器制造，立即还原一次性注入，使重启新协调器的
    // 物理原语为正常实现（模拟全新进程）。
    PBS.createPlanBodyStore = origCreate;
    Journal.removeErasureJournal = origRemoveJournal;
    // 新 gate bootstrap 接管（abort tuple 优先于缺 keys/槽），新协调器把
    // gateHandle 放构造期默认槽；abort 不显式传门句柄（验证默认 gateHandle ④）
    const gateB = Maintenance.createErasureMaintenanceGate();
    const bsB = Bootstrap.erasureBootstrap(dir, { gate: gateB, protector: act.protector });
    ok(windowName + ' 重启 bootstrap 装 persistent 门（abort tuple）',
      bsB.gate.adopted === true && gateB.snapshot().state === 'persistent',
      bsB.decision + '/' + bsB.sub_reason);
    const handleB = bsB.gate.handle;
    const rtB = makeRuntime();
    const storB = new B.JsonFileStorage(dir);
    storB.bindErasureCapabilityRegistry(rtB.registry);
    const coordB = EC.createErasureCoordinator({
      dataDir: dir, storage: storB, gate: gateB, registry: rtB.registry,
      protector: act.protector, now: () => FIXED_NOW, randomUuid: rtB.randomUuid,
      listActiveBackups: act.backupLister,
        listPlaintextRecoveryLocators: act.plaintextLister, ...act.cachePorts, gateHandle: handleB,
    });
    const rB = await coordB.abort(REQ, 'recorded'); // 不传显式门句柄
    ok(windowName + ' 重启续完（构造期默认句柄、不显式传参）：journal 删、门 idle',
      rB.journal_deleted === true && gateB.snapshot().state === 'idle');
  }

  ok(windowName + '：无 erasure 产物、业务目标仍在、仍 triple_authoritative',
    !exists(dir, 'erasure-journal.json') && !exists(dir, 'erasure-plan-a.enc')
    && !exists(dir, 'erasure-keys.json')
    && new B.JsonFileStorage(dir).getAllObjects().some((o) => o.id === TARGET)
    && new B.JsonFileStorage(dir).recognizeLedgerMode().mode === 'triple_authoritative');

  PBS.createPlanBodyStore = origCreate;
  Journal.removeErasureJournal = origRemoveJournal;
}

async function main() {
  // ============ 根 1：prepare → resume → abort → re-prepare ============
  const act = activateRoot();
  const dir = act.dir;
  const protector = act.protector;
  const REQ = registerRequest(dir);

  let rt = makeRuntime();
  let { storage, coordinator } = makeCoordinator(dir, protector, rt, act.backupLister, act.quarantineLister, act.plaintextLister);
  ok('起点 triple_authoritative', storage.recognizeLedgerMode().mode === 'triple_authoritative');

  // ── B prepare 全链（真实 n=0→1 连续链） ──
  const prep = await coordinator.prepare(REQ, CONSERVATIVE);
  ok('prepare 后 request_status=processing', prep.request_status === 'processing');
  ok('prepare 后 execution_version=1（基线0，begin CAS）', prep.execution_version === 1, String(prep.execution_version));
  ok('prepare 活动槽=a', prep.active_slot === 'a');
  ok('prepare 产物：journal / 槽a / keys 存在',
    exists(dir, 'erasure-journal.json') && exists(dir, 'erasure-plan-a.enc') && exists(dir, 'erasure-keys.json'));
  ok('prepare 不产生槽b', !exists(dir, 'erasure-plan-b.enc'));
  ok('prepare 不改变 ledger 模式（仍 triple_authoritative）',
    new B.JsonFileStorage(dir).recognizeLedgerMode().mode === 'triple_authoritative');
  const reqAfterPrep = new B.JsonFileStorage(dir).getAllObjects().find((o) => o.id === REQ);
  ok('请求持久化为 processing v1 且承诺非空',
    reqAfterPrep.request_status === 'processing' && reqAfterPrep.execution_version === 1
    && /^[0-9a-f]{64}$/.test(reqAfterPrep.execution_plan_commitment));
  ok('prepare 不重建 event-ledger', !exists(dir, 'event-ledger.json'));

  // ── P0-4：解封槽体，断言 redaction 审计 ID 逐目标分配（2 目标 → 2 ID，单批切片 2）──
  const jr0 = Journal.readErasureJournal(dir);
  const inspectStore = PBS.createPlanBodyStore(dir, protector);
  const opened0 = inspectStore.openSlot({
    slot: 'a', requestId: REQ, executionVersion: 0,
    commitment: jr0.data.plan_body_commitment,
  });
  const body0 = opened0.body;
  ok('redaction 审计 ID 逐目标分配（数量=2）',
    body0.preallocated_events.redaction_audit_event_ids.length === 2,
    String(body0.preallocated_events.redaction_audit_event_ids.length));
  ok('redaction 单批、批次切片含 2 个审计 ID',
    body0.redaction_batch_ids.length === 1
    && body0.preallocated_events.redaction_audit_event_ids.slice(0, 200).length === 2);
  ok('prepare redact_count=2（两内容体事件）', prep.redact_count === 2, String(prep.redact_count));

  // ── C resume 同实例 ──
  const res = await coordinator.resume(REQ);
  ok('resume ready_processing 返回 processing/plan_committed',
    res.request_status === 'processing' && res.stage === 'plan_committed');

  // ── I（部分）重复 prepare 被门拒绝、零写入 ──
  let snap = snapshotDir(dir);
  await expectThrowAsync(() => coordinator.prepare(REQ), 'ERR_ERASURE_IN_PROGRESS');
  assertZeroWrite(dir, snap, '重复 prepare 拒绝（门已 persistent）');
  await expectThrowAsync(() => coordinator.abort(REQ, 'bogus'), 'ERR_ERASURE_TARGET_INVALID');
  assertZeroWrite(dir, snap, 'abort 非法 target 拒绝');

  // ── D processing → abort(recorded) ──
  const aborted = await coordinator.abort(REQ, 'recorded');
  ok('abort 后 request_status=recorded', aborted.request_status === 'recorded');
  ok('abort 后 journal 已删、门 idle', aborted.journal_deleted === true && aborted.gate === 'idle');
  ok('abort 后无任何 erasure 持久化产物',
    !exists(dir, 'erasure-journal.json') && !exists(dir, 'erasure-plan-a.enc')
    && !exists(dir, 'erasure-plan-b.enc') && !exists(dir, 'erasure-keys.json'));
  ok('abort 不删业务目标', new B.JsonFileStorage(dir).getAllObjects().some((o) => o.id === TARGET));
  ok('abort 不改动幸存引用（仍指向目标）',
    JSON.stringify(new B.JsonFileStorage(dir).getAllObjects().find((o) => o.id === SURVIVOR).why_ref_ids)
      === JSON.stringify([TARGET]));
  ok('abort 后仍 triple_authoritative',
    new B.JsonFileStorage(dir).recognizeLedgerMode().mode === 'triple_authoritative');

  // ── E abort 后 re-prepare：基线 n′=1、begin→2 ──
  rt = makeRuntime();
  ({ storage, coordinator } = makeCoordinator(dir, protector, rt, act.backupLister, act.quarantineLister, act.plaintextLister));
  const reqRecorded = storage.getAllObjects().find((o) => o.id === REQ);
  ok('abort 后请求停留 recorded v1（版本不回退）',
    reqRecorded.request_status === 'recorded' && reqRecorded.execution_version === 1
    && reqRecorded.execution_plan_commitment === null);
  const prep2 = await coordinator.prepare(REQ, CONSERVATIVE);
  ok('re-prepare 后 processing v2（基线1）', prep2.execution_version === 2, String(prep2.execution_version));
  await coordinator.abort(REQ, 'recorded');
  ok('re-prepare 后 abort 收敛 idle', rt.gate.snapshot().state === 'idle');

  // ============ 根 2：precommit 崩溃 → awaiting_begin → reconfirm ============
  const act2 = activateRoot();
  const dir2 = act2.dir;
  const REQ2 = registerRequest(dir2);
  let rt2 = makeRuntime();
  let stor2 = new B.JsonFileStorage(dir2);
  stor2.bindErasureCapabilityRegistry(rt2.registry);
  // 让 begin 的状态 CAS 失败，制造 journal/槽/keys 已写、请求仍 recorded v0 的 awaiting_begin
  const origUpdate = stor2.updateErasureRequestStatus.bind(stor2);
  stor2.updateErasureRequestStatus = () => {
    throw new B.StorageError('ERR_INJECTED', 'precommit crash before begin');
  };
  const coord2 = EC.createErasureCoordinator({
    dataDir: dir2, storage: stor2, gate: rt2.gate, registry: rt2.registry,
    protector: act2.protector, now: () => FIXED_NOW, randomUuid: rt2.randomUuid,
    listActiveBackups: act2.backupLister, listPlaintextRecoveryLocators: act2.plaintextLister, ...act2.cachePorts,
        listPlaintextRecoveryLocators: act2.plaintextLister, ...act2.cachePorts, listQuarantineLocators: act2.quarantineLister,
  });
  await expectThrowAsync(() => coord2.prepare(REQ2, CONSERVATIVE), 'ERR_INJECTED');
  stor2.updateErasureRequestStatus = origUpdate;
  ok('崩溃现场：journal/槽a/keys 在、请求仍 recorded v0',
    exists(dir2, 'erasure-journal.json') && exists(dir2, 'erasure-plan-a.enc')
    && exists(dir2, 'erasure-keys.json'));
  const crashedReq = new B.JsonFileStorage(dir2).getAllObjects().find((o) => o.id === REQ2);
  ok('崩溃后请求 recorded v0、承诺 null',
    crashedReq.request_status === 'recorded' && crashedReq.execution_version === 0
    && crashedReq.execution_plan_commitment === null);

  // 重启：新 gate，bootstrap 接管为 persistent（awaiting_begin）
  const gate2b = Maintenance.createErasureMaintenanceGate();
  const bs = Bootstrap.erasureBootstrap(dir2, { gate: gate2b, protector: act2.protector });
  ok('bootstrap 分类 precommit/awaiting_begin 且装 persistent 门',
    bs.decision === 'precommit_crash_abort_or_reconfirm'
    && bs.sub_reason === 'awaiting_begin'
    && bs.gate.adopted === true && bs.gate.state === 'persistent');
  const handle2 = bs.gate.handle;
  ok('bootstrap 回传 persistent 句柄', !!handle2);

  // 新协调器 reconfirm（不重密封槽）
  const rt2b = makeRuntime();
  const { storage: stor2b, coordinator: coord2b } = (() => {
    const s = new B.JsonFileStorage(dir2);
    s.bindErasureCapabilityRegistry(rt2b.registry);
    return { storage: s, coordinator: EC.createErasureCoordinator({
      dataDir: dir2, storage: s, gate: gate2b, registry: rt2b.registry,
      protector: act2.protector, now: () => FIXED_NOW, randomUuid: rt2b.randomUuid,
      gateHandle: handle2, listQuarantineLocators: act2.quarantineLister,
    }) };
  })();
  const reconf = await coord2b.reconfirm(REQ2, handle2);
  ok('reconfirm 后 processing v1（不重密封）',
    reconf.request_status === 'processing' && reconf.execution_version === 1);
  ok('reconfirm 后仍只有槽 a（未重密封出 b）',
    exists(dir2, 'erasure-plan-a.enc') && !exists(dir2, 'erasure-plan-b.enc'));
  await coord2b.abort(REQ2, 'recorded', handle2);
  ok('reconfirm 站点 abort 后 idle、产物清空',
    gate2b.snapshot().state === 'idle' && !exists(dir2, 'erasure-journal.json'));

  // ============ 根 3：abort_tuple（状态 CAS 完成、物理清理未开始）重启续完 ============
  const act3 = activateRoot();
  const dir3 = act3.dir;
  const REQ3 = registerRequest(dir3);
  // 注入：revokeKeyEntry 抛错，使 abort 在状态 CAS 后停在 abort_status_done
  const origCreate = PBS.createPlanBodyStore;
  PBS.createPlanBodyStore = function wrapped(...args) {
    const s = origCreate.apply(this, args);
    const origRevoke = s.revokeKeyEntry;
    s.revokeKeyEntry = function boom() { throw new Error('injected before revoke'); };
    return s;
  };
  const rt3 = makeRuntime();
  const stor3 = new B.JsonFileStorage(dir3);
  stor3.bindErasureCapabilityRegistry(rt3.registry);
  const coord3 = EC.createErasureCoordinator({
    dataDir: dir3, storage: stor3, gate: rt3.gate, registry: rt3.registry,
    protector: act3.protector, now: () => FIXED_NOW, randomUuid: rt3.randomUuid,
    listActiveBackups: act3.backupLister, listPlaintextRecoveryLocators: act3.plaintextLister, ...act3.cachePorts,
        listPlaintextRecoveryLocators: act3.plaintextLister, ...act3.cachePorts, listQuarantineLocators: act3.quarantineLister,
  });
  await coord3.prepare(REQ3, CONSERVATIVE);
  await expectThrowAsync(() => coord3.abort(REQ3, 'recorded'), undefined);
  PBS.createPlanBodyStore = origCreate;
  const tupleReq = new B.JsonFileStorage(dir3).getAllObjects().find((o) => o.id === REQ3);
  ok('abort_tuple：请求 recorded v1、承诺 null，槽/keys 仍在',
    tupleReq.request_status === 'recorded' && tupleReq.execution_version === 1
    && tupleReq.execution_plan_commitment === null
    && exists(dir3, 'erasure-plan-a.enc') && exists(dir3, 'erasure-keys.json'));

  // 重启 bootstrap 分类 abort_status_done，新协调器续完
  const gate3b = Maintenance.createErasureMaintenanceGate();
  const bs3 = Bootstrap.erasureBootstrap(dir3, { gate: gate3b, protector: act3.protector });
  ok('bootstrap 分类 abort_or_resume/abort_status_done 且装门',
    bs3.decision === 'abort_or_resume' && bs3.sub_reason === 'abort_status_done'
    && bs3.gate.adopted === true);
  const handle3 = bs3.gate.handle;
  const rt3b = makeRuntime();
  const stor3b = new B.JsonFileStorage(dir3);
  stor3b.bindErasureCapabilityRegistry(rt3b.registry);
  const coord3b = EC.createErasureCoordinator({
    dataDir: dir3, storage: stor3b, gate: gate3b, registry: rt3b.registry,
    protector: act3.protector, now: () => FIXED_NOW, randomUuid: rt3b.randomUuid,
    gateHandle: handle3, listQuarantineLocators: act3.quarantineLister,
  });
  const abort3 = await coord3b.abort(REQ3, 'recorded', handle3);
  ok('abort_tuple 重启后续完：journal 删、门 idle',
    abort3.journal_deleted === true && gate3b.snapshot().state === 'idle');
  ok('续完后无 erasure 产物、业务目标仍在',
    !exists(dir3, 'erasure-journal.json') && !exists(dir3, 'erasure-keys.json')
    && new B.JsonFileStorage(dir3).getAllObjects().some((o) => o.id === TARGET));

  // ============ 根 4：processing 缺 DEK 必须 preserve；槽篡改 preserve ============
  const act4 = activateRoot();
  const dir4 = act4.dir;
  const REQ4 = registerRequest(dir4);
  const rt4 = makeRuntime();
  const stor4 = new B.JsonFileStorage(dir4);
  stor4.bindErasureCapabilityRegistry(rt4.registry);
  const coord4 = EC.createErasureCoordinator({
    dataDir: dir4, storage: stor4, gate: rt4.gate, registry: rt4.registry,
    protector: act4.protector, now: () => FIXED_NOW, randomUuid: rt4.randomUuid,
    listActiveBackups: act4.backupLister, listPlaintextRecoveryLocators: act4.plaintextLister, ...act4.cachePorts,
        listPlaintextRecoveryLocators: act4.plaintextLister, ...act4.cachePorts, listQuarantineLocators: act4.quarantineLister,
  });
  await coord4.prepare(REQ4, CONSERVATIVE);
  // 请求仍 processing，手动吊销 DEK（keys 没了）→ 必须 preserve，不能冒充 abort
  const repairStore = PBS.createPlanBodyStore(dir4, act4.protector);
  repairStore.revokeKeyEntry(REQ4);
  const gate4b = Maintenance.createErasureMaintenanceGate();
  const bs4 = Bootstrap.erasureBootstrap(dir4, { gate: gate4b, protector: act4.protector });
  ok('processing 缺 DEK → recovery_required_preserve（非 abort）',
    bs4.decision === 'recovery_required_preserve');

  // 槽密文篡改 → preserve（journal 承诺与槽不一致）
  const act5 = activateRoot();
  const dir5 = act5.dir;
  const REQ5 = registerRequest(dir5);
  const rt5 = makeRuntime();
  const stor5 = new B.JsonFileStorage(dir5);
  stor5.bindErasureCapabilityRegistry(rt5.registry);
  const coord5 = EC.createErasureCoordinator({
    dataDir: dir5, storage: stor5, gate: rt5.gate, registry: rt5.registry,
    protector: act5.protector, now: () => FIXED_NOW, randomUuid: rt5.randomUuid,
    listActiveBackups: act5.backupLister, listPlaintextRecoveryLocators: act5.plaintextLister, ...act5.cachePorts,
        listPlaintextRecoveryLocators: act5.plaintextLister, ...act5.cachePorts, listQuarantineLocators: act5.quarantineLister,
  });
  await coord5.prepare(REQ5, CONSERVATIVE);
  // 篡改槽 a 密文信封 ct 中部（保持 JSON 形状）
  const slotPath = path.join(dir5, 'erasure-plan-a.enc');
  const env = JSON.parse(fs.readFileSync(slotPath, 'utf8'));
  env.ct = env.ct.slice(0, 20) + (env.ct[20] === 'A' ? 'B' : 'A') + env.ct.slice(21);
  fs.writeFileSync(slotPath, JSON.stringify(env));
  const gate5b = Maintenance.createErasureMaintenanceGate();
  const snap5 = snapshotDir(dir5);
  const bs5 = Bootstrap.erasureBootstrap(dir5, { gate: gate5b, protector: act5.protector });
  ok('槽密文篡改 → recovery_required_preserve',
    bs5.decision === 'recovery_required_preserve');
  assertZeroWrite(dir5, snap5, '篡改现场 bootstrap 零写入');

  // ── I 在途活动排空：prepare 期间有在途 backup，结束后排空成功 ──
  const act6 = activateRoot();
  const dir6 = act6.dir;
  const REQ6 = registerRequest(dir6);
  const rt6 = makeRuntime();
  const stor6 = new B.JsonFileStorage(dir6);
  stor6.bindErasureCapabilityRegistry(rt6.registry);
  const coord6 = EC.createErasureCoordinator({
    dataDir: dir6, storage: stor6, gate: rt6.gate, registry: rt6.registry,
    protector: act6.protector, now: () => FIXED_NOW, randomUuid: rt6.randomUuid,
    listActiveBackups: act6.backupLister, listPlaintextRecoveryLocators: act6.plaintextLister, ...act6.cachePorts,
        listPlaintextRecoveryLocators: act6.plaintextLister, ...act6.cachePorts, listQuarantineLocators: act6.quarantineLister,
  });
  const activity = rt6.gate.beginActivity('backup'); // 门安装前准入的在途任务
  const prepPromise = coord6.prepare(REQ6, CONSERVATIVE);
  setTimeout(() => rt6.gate.endActivity(activity), 30);
  const prep6 = await prepPromise;
  ok('在途活动排空后 prepare 成功 processing v1', prep6.execution_version === 1);
  await coord6.abort(REQ6, 'recorded');

  // ============ 根 7：P0-2 入口资格——非 ready 拒绝（零写入、门 idle） ============
  const act7 = activateRoot();
  const dir7 = act7.dir;
  const REQ7 = registerRequest(dir7, { ready: false });
  const rt7 = makeRuntime();
  const { storage: stor7, coordinator: coord7 } = makeCoordinator(dir7, act7.protector, rt7, act7.backupLister, act7.quarantineLister, act7.plaintextLister);
  const snap7 = snapshotDir(dir7);
  await expectThrowAsync(() => coord7.prepare(REQ7), 'ERR_ERASURE_NOT_READY');
  assertZeroWrite(dir7, snap7, '非 ready 请求 prepare 拒绝');
  ok('非 ready 拒绝后门 idle', rt7.gate.snapshot().state === 'idle');

  // ============ 根 8：P0-2 hard_delete 缺组拒绝（不写 journal/槽/keys，门 idle） ============
  const act8 = activateRoot();
  const dir8 = act8.dir;
  const REQ8 = registerRequest(dir8, { hardDelete: true });
  const rt8 = makeRuntime();
  const { storage: stor8, coordinator: coord8 } = makeCoordinator(dir8, act8.protector, rt8, act8.backupLister, act8.quarantineLister, act8.plaintextLister);
  const snap8 = snapshotDir(dir8);
  await expectThrowAsync(() => coord8.prepare(REQ8, CONSERVATIVE), 'ERR_ERASURE_GROUP_UNAVAILABLE');
  assertZeroWrite(dir8, snap8, 'hard_delete 缺组 prepare 拒绝');
  ok('hard_delete 拒绝后无 journal/槽/keys、门 idle',
    !exists(dir8, 'erasure-journal.json') && !exists(dir8, 'erasure-plan-a.enc')
    && !exists(dir8, 'erasure-keys.json') && rt8.gate.snapshot().state === 'idle');

  // ============ 根 9：P0-3 scope drift——登记后再变更目标，prepare 拒绝（零写入） ============
  const act9 = activateRoot();
  const dir9 = act9.dir;
  const REQ9 = registerRequest(dir9);
  const mut9 = new B.JsonFileStorage(dir9);
  mut9.commitDomain({
    command: 'MutateAfterReg', idempotencyKey: 'k-mut9',
    fingerprint: B.checksumOf({ id: 'mut9' }),
    upsertObjects: [],
    appendEvents: [B.LedgerEventSchema.parse({
      id: crypto.randomUUID(), event_type: 'updated', object_id: TARGET, object_type: 'action',
      timestamp: FIXED_NOW, actor: 'user', source: 'user', proposal_id: null,
      payload: {
        before: { id: TARGET, title: '目标行动-改' },
        changed_fields: ['title'], after: { id: TARGET, title: '切点后改动' }, reason: '切点后理由',
      },
    })],
  });
  const rt9 = makeRuntime();
  const { storage: stor9, coordinator: coord9 } = makeCoordinator(dir9, act9.protector, rt9, act9.backupLister, act9.quarantineLister, act9.plaintextLister);
  const snap9 = snapshotDir(dir9);
  await expectThrowAsync(() => coord9.prepare(REQ9), 'ERR_ERASURE_SCOPE_DRIFT');
  assertZeroWrite(dir9, snap9, 'scope drift prepare 拒绝');
  ok('scope drift 拒绝后门 idle', rt9.gate.snapshot().state === 'idle');

  // ============ 根 10：P0-5 pre-journal 清理失败保持门锁定（不回 idle） ============
  const act10 = activateRoot();
  const dir10 = act10.dir;
  const REQ10 = registerRequest(dir10);
  const origCreate10 = PBS.createPlanBodyStore;
  PBS.createPlanBodyStore = function wrapped10(...args) {
    const s = origCreate10.apply(this, args);
    // keys 登记失败：槽 a 已密封、journal 未写
    s.registerKeyEntry = function failReg() { throw new Error('injected register fail'); };
    // 清理阶段删槽也失败 → 清理不完整，门必须保持 preparing 锁定
    s.deleteSlot = function failDel() { throw new Error('injected delete fail'); };
    return s;
  };
  const rt10 = makeRuntime();
  const stor10 = new B.JsonFileStorage(dir10);
  stor10.bindErasureCapabilityRegistry(rt10.registry);
  const coord10 = EC.createErasureCoordinator({
    dataDir: dir10, storage: stor10, gate: rt10.gate, registry: rt10.registry,
    protector: act10.protector, now: () => FIXED_NOW, randomUuid: rt10.randomUuid,
    listActiveBackups: act10.backupLister, listPlaintextRecoveryLocators: act10.plaintextLister, ...act10.cachePorts,
        listPlaintextRecoveryLocators: act10.plaintextLister, ...act10.cachePorts, listQuarantineLocators: act10.quarantineLister,
  });
  await expectThrowAsync(() => coord10.prepare(REQ10, CONSERVATIVE), 'ERR_ERASURE_RECOVERY_REQUIRED');
  PBS.createPlanBodyStore = origCreate10;
  ok('pre-journal 清理失败：门保持 preparing 锁定（非 idle）',
    rt10.gate.snapshot().state === 'preparing', rt10.gate.snapshot().state);
  ok('清理失败现场保留槽 a（journal 未写）',
    exists(dir10, 'erasure-plan-a.enc') && !exists(dir10, 'erasure-journal.json'));

  // ============ 根 11：abort 物理清理三故障窗口（同实例 + 重启，默认 gateHandle） ============
  for (const windowName of [
    'dek_revoked_slot_present',
    'slot_a_deleted',
    'double_slot_deleted_journal_present',
  ]) {
    await runCrashWindow(windowName, false); // 同实例续跑
    await runCrashWindow(windowName, true);  // 重启 + 构造期默认句柄
  }

  // ============ 根 12：P0-1 proposal_ids 冻结 ProposalRecord 自身 id（非 proposed_object.id） ============
  {
    const act12 = activateRoot();
    const dir12 = act12.dir;
    const PR = crypto.randomUUID();
    const addPr = new B.JsonFileStorage(dir12);
    const rrPr = addPr.commitDomain({
      command: 'AddProposal', idempotencyKey: 'k-addpr-' + PR.slice(0, 8),
      fingerprint: B.checksumOf({ id: PR }),
      proposalRecords: [{
        id: PR, type: 'proposal_record', record_domain: 'workspace_candidate',
        schema_version: 'gp-proposal-record-v1', object_type: 'action',
        proposed_object: {
          ...baseFields(TARGET, 'action'), title: '目标行动', description: '', due_date: null,
          parent_goal_id: null, why_ref_ids: [], commitment_ref_id: null, related_question_ids: [],
        },
        rationale: '', impact: 'medium', proposal_status: 'pending',
        created_at: FIXED_NOW, updated_at: FIXED_NOW,
      }],
    });
    if (!rrPr.receipt.ok) throw new Error('候选登记失败: ' + JSON.stringify(rrPr.receipt));
    const REQ12 = registerRequest(dir12);
    const rt12 = makeRuntime();
    const { storage: stor12, coordinator: coord12 } = makeCoordinator(
      dir12, act12.protector, rt12, act12.backupLister, act12.quarantineLister);
    await coord12.prepare(REQ12, CONSERVATIVE);
    const body12 = openSlotA(dir12, act12.protector, REQ12);
    const g0 = body12.target_groups[0];
    // business commitment 的 unlink 入参是闭包原始指令（含 type/container），
    // 不是 target group 里经 action 投影的 unlink_instructions
    const rawUnlink = (B.computeInboundReferenceClosure({
      objects: stor12.getAllObjects(), deletedIds: new Set(g0.object_ids),
    }).unlink) || [];
    const withPR = B.computeErasurePlanCommitment({
      object_ids: g0.object_ids, proposal_ids: [PR],
      reminder_keys: [], unlink: rawUnlink,
    });
    const withTarget = B.computeErasurePlanCommitment({
      object_ids: g0.object_ids, proposal_ids: [TARGET],
      reminder_keys: [], unlink: rawUnlink,
    });
    ok('proposal_ids 冻结 ProposalRecord.id（business commitment 匹配 [PR]）',
      body12.business_plan_commitment === withPR);
    ok('proposal_ids 不冻结 proposed_object.id（[TARGET] 不匹配）',
      body12.business_plan_commitment !== withTarget);
    // 重启：bootstrap persistent，槽内冻结归属不变
    const gate12b = Maintenance.createErasureMaintenanceGate();
    const bs12 = Bootstrap.erasureBootstrap(dir12, { gate: gate12b, protector: act12.protector });
    ok('根12 重启 bootstrap persistent', bs12.gate.adopted === true,
      bs12.decision + '/' + bs12.sub_reason);
    const body12r = openSlotA(dir12, act12.protector, REQ12);
    ok('根12 重启后 business commitment 不变、门 persistent',
      body12r.business_plan_commitment === withPR && gate12b.snapshot().state === 'persistent');
  }

  // ============ 根 13：P0-2 关联体引用了台账缺失的键 → ERR_ERASURE_UNMAPPABLE_KEYS（零写入） ============
  {
    const act13 = activateRoot();
    const dir13 = act13.dir;
    const REQ13 = registerRequest(dir13);
    // 篡改 event-links.json：给一个 TARGET 关联体设置台账中不存在的 idempotency_key
    const linksFile = path.join(dir13, 'event-links.json');
    const lf = JSON.parse(fs.readFileSync(linksFile, 'utf8'));
    const targetEid = Object.keys(lf.data).find((k) => lf.data[k] && lf.data[k].object_id === TARGET);
    if (!targetEid) throw new Error('找不到 TARGET 关联体');
    const DK = 'k-dangling-' + crypto.randomUUID().slice(0, 8);
    lf.data[targetEid].idempotency_key = DK;
    fs.writeFileSync(linksFile, JSON.stringify(lf, null, 2));
    const rt13 = makeRuntime();
    const { storage: stor13, coordinator: coord13 } = makeCoordinator(
      dir13, act13.protector, rt13, act13.backupLister, act13.quarantineLister);
    const snap13 = snapshotDir(dir13);
    await expectThrowAsync(() => coord13.prepare(REQ13, CONSERVATIVE), 'ERR_ERASURE_UNMAPPABLE_KEYS');
    assertZeroWrite(dir13, snap13, '缺失台账键 prepare 拒绝');
    ok('缺失台账键拒绝后门 idle', rt13.gate.snapshot().state === 'idle');
  }

  // ============ 根 14：P0-3 草稿 subset 归属 / hard_delete 不可归属阻断 / global 整文件 ============
  // ── 14-A subset：1 命中（planned）、1 不可归属（unattributed，子集可继续）、1 过期（排除） ──
  {
    const act14 = activateRoot();
    const dir14 = act14.dir;
    const Ks = addScopeEventKey(dir14);
    const dHit = U(900);
    const dMiss = U(901);
    const dExp = U(902);
    Drafts.rewriteDraftsStrict(dir14, [
      makeDraft(dHit, { submission: Ks }),
      makeDraft(dMiss, { submission: 'k-unattributed-' + crypto.randomUUID().slice(0, 8) }),
      makeDraft(dExp, { submission: Ks, expires: '2026-09-22T00:00:00.000Z' }),
    ]);
    const REQ14 = registerRequest(dir14);
    const rt14 = makeRuntime();
    const { storage: stor14, coordinator: coord14 } = makeCoordinator(
      dir14, act14.protector, rt14, act14.backupLister, act14.quarantineLister);
    const prep14 = await coord14.prepare(REQ14, CONSERVATIVE);
    ok('subset prepare 成功 processing', prep14.request_status === 'processing');
    const body14 = openSlotA(dir14, act14.protector, REQ14);
    ok('subset drafts_plan：mode=subset_filter、file_present、planned=[命中]',
      body14.drafts_plan.mode === 'subset_filter'
      && body14.drafts_plan.file_present_at_plan === true
      && JSON.stringify(body14.drafts_plan.planned_ids) === JSON.stringify([dHit]),
      JSON.stringify(body14.drafts_plan));
    ok('subset 业务组 draft_ids=[命中]',
      JSON.stringify(body14.target_groups[0].draft_ids) === JSON.stringify([dHit]));
    // 重启：bootstrap persistent，drafts_plan 不变
    const gate14b = Maintenance.createErasureMaintenanceGate();
    const bs14 = Bootstrap.erasureBootstrap(dir14, { gate: gate14b, protector: act14.protector });
    ok('14-A 重启 bootstrap persistent', bs14.gate.adopted === true,
      bs14.decision + '/' + bs14.sub_reason);
    const body14r = openSlotA(dir14, act14.protector, REQ14);
    ok('14-A 重启后 drafts_plan 不变、门 persistent',
      JSON.stringify(body14r.drafts_plan.planned_ids) === JSON.stringify([dHit])
      && gate14b.snapshot().state === 'persistent');
  }
  // ── 14-B hard_delete：存在不可归属草稿 → ERR_ERASURE_UNMAPPABLE_DRAFTS（零写入、门 idle） ──
  {
    const act14b = activateRoot();
    const dir14b = act14b.dir;
    addScopeEventKey(dir14b);
    Drafts.rewriteDraftsStrict(dir14b, [
      makeDraft(U(910), { submission: 'k-unattributed-hd-' + crypto.randomUUID().slice(0, 8) }),
    ]);
    const REQ14b = registerRequest(dir14b, { hardDelete: true });
    const rt14b = makeRuntime();
    const { storage: stor14b, coordinator: coord14b } = makeCoordinator(
      dir14b, act14b.protector, rt14b, act14b.backupLister, act14b.quarantineLister);
    const snap14b = snapshotDir(dir14b);
    await expectThrowAsync(() => coord14b.prepare(REQ14b, CONSERVATIVE), 'ERR_ERASURE_UNMAPPABLE_DRAFTS');
    assertZeroWrite(dir14b, snap14b, 'hard_delete 不可归属草稿 prepare 拒绝');
    ok('hard_delete 草稿拒绝后门 idle', rt14b.gate.snapshot().state === 'idle');
  }
  // ── 14-C global：全部 live 草稿 planned（global_file_delete），过期排除 ──
  {
    const act14g = activateRoot();
    const dir14g = act14g.dir;
    const dG1 = U(920);
    const dG2 = U(921);
    const dGx = U(922);
    Drafts.rewriteDraftsStrict(dir14g, [
      makeDraft(dG1, { submission: 'k-g1' }),
      makeDraft(dG2, { supersedes: 'k-g2' }),
      makeDraft(dGx, { submission: 'k-gx', expires: '2026-09-22T00:00:00.000Z' }),
    ]);
    // global 要求每个成员都有最后事件序号证据；SeedFixture 只为 TARGET 造了事件、
    // SURVIVOR 是无事件 upsert，这里补一条 SURVIVOR created 事件（命令键=事件键，避免 dangling）
    const survKey = 'k-survivor-created';
    new B.JsonFileStorage(dir14g).commitDomain({
      command: 'SeedSurvivorEvent', idempotencyKey: survKey,
      fingerprint: B.checksumOf({ id: survKey }), upsertObjects: [],
      appendEvents: [B.LedgerEventSchema.parse({
        id: crypto.randomUUID(), event_type: 'created', object_id: SURVIVOR, object_type: 'action',
        timestamp: FIXED_NOW, actor: 'user', source: 'user', idempotency_key: survKey, proposal_id: null,
        payload: { object: { id: SURVIVOR, title: '幸存行动', description: '' } },
      })],
    });
    const REQ14g = registerGlobalRequest(dir14g);
    const rt14g = makeRuntime();
    const { storage: stor14g, coordinator: coord14g } = makeCoordinator(
      dir14g, act14g.protector, rt14g, act14g.backupLister, act14g.quarantineLister);
    const prep14g = await coord14g.prepare(REQ14g, CONSERVATIVE);
    ok('global prepare 成功 processing', prep14g.request_status === 'processing');
    const body14g = openSlotA(dir14g, act14g.protector, REQ14g);
    ok('global drafts_plan：mode=global_file_delete、planned=[两 live]、过期排除',
      body14g.drafts_plan.mode === 'global_file_delete'
      && JSON.stringify(body14g.drafts_plan.planned_ids.slice().sort())
        === JSON.stringify([dG1, dG2].slice().sort()),
      JSON.stringify(body14g.drafts_plan));
    // 重启 persistent，drafts_plan 不变
    const gate14gb = Maintenance.createErasureMaintenanceGate();
    const bs14g = Bootstrap.erasureBootstrap(dir14g, { gate: gate14gb, protector: act14g.protector });
    ok('14-C 重启 bootstrap persistent', bs14g.gate.adopted === true,
      bs14g.decision + '/' + bs14g.sub_reason);
    const body14gr = openSlotA(dir14g, act14g.protector, REQ14g);
    ok('14-C 重启后 drafts_plan 不变、门 persistent',
      JSON.stringify(body14gr.drafts_plan.planned_ids.slice().sort())
        === JSON.stringify([dG1, dG2].slice().sort())
      && gate14gb.snapshot().state === 'persistent');
  }

  // ============ 根 15：P0-4 quarantine 扫描器契约（缺/非法阻断，空/非空真实冻结） ============
  // ── 15-A 缺扫描器 → ERR_ERASURE_BLOCKING（零写入、门 idle） ──
  {
    const act15a = activateRoot();
    const dir15a = act15a.dir;
    const REQ15a = registerRequest(dir15a);
    const rt15a = makeRuntime();
    const stor15a = new B.JsonFileStorage(dir15a);
    stor15a.bindErasureCapabilityRegistry(rt15a.registry);
    const coord15a = EC.createErasureCoordinator({
      dataDir: dir15a, storage: stor15a, gate: rt15a.gate, registry: rt15a.registry,
      protector: act15a.protector, now: () => FIXED_NOW, randomUuid: rt15a.randomUuid,
      listActiveBackups: act15a.backupLister, listPlaintextRecoveryLocators: act15a.plaintextLister, ...act15a.cachePorts,
        listPlaintextRecoveryLocators: act15a.plaintextLister, ...act15a.cachePorts, // 故意不传 listQuarantineLocators
    });
    const snap15a = snapshotDir(dir15a);
    await expectThrowAsync(() => coord15a.prepare(REQ15a, CONSERVATIVE), 'ERR_ERASURE_BLOCKING');
    assertZeroWrite(dir15a, snap15a, '缺 quarantine 扫描器 prepare 拒绝');
    ok('缺扫描器拒绝后门 idle', rt15a.gate.snapshot().state === 'idle');
  }
  // ── 15-B 扫描结果非法（非数组 / 非法项）→ ERR_ERASURE_BLOCKING（零写入） ──
  for (const bad of [
    { label: '非数组', fn: () => 'not-array' },
    { label: '非法项', fn: () => [{ kind: '', ref: 'x' }] },
  ]) {
    const act15b = activateRoot();
    const dir15b = act15b.dir;
    const REQ15b = registerRequest(dir15b);
    const rt15b = makeRuntime();
    const stor15b = new B.JsonFileStorage(dir15b);
    stor15b.bindErasureCapabilityRegistry(rt15b.registry);
    const coord15b = EC.createErasureCoordinator({
      dataDir: dir15b, storage: stor15b, gate: rt15b.gate, registry: rt15b.registry,
      protector: act15b.protector, now: () => FIXED_NOW, randomUuid: rt15b.randomUuid,
      listActiveBackups: act15b.backupLister, listPlaintextRecoveryLocators: act15b.plaintextLister, ...act15b.cachePorts,
        listPlaintextRecoveryLocators: act15b.plaintextLister, ...act15b.cachePorts, listQuarantineLocators: bad.fn,
    });
    const snap15b = snapshotDir(dir15b);
    await expectThrowAsync(() => coord15b.prepare(REQ15b, CONSERVATIVE), 'ERR_ERASURE_BLOCKING');
    assertZeroWrite(dir15b, snap15b, 'quarantine 扫描结果' + bad.label + ' prepare 拒绝');
  }
  // ── 15-C 扫描为空 → quarantine_locators=[]；重启 persistent 仍 [] ──
  {
    const act15c = activateRoot(); // quarantine 目录不存在 → lister 返回 []
    const dir15c = act15c.dir;
    const REQ15c = registerRequest(dir15c);
    const rt15c = makeRuntime();
    const { storage: stor15c, coordinator: coord15c } = makeCoordinator(
      dir15c, act15c.protector, rt15c, act15c.backupLister, act15c.quarantineLister);
    await coord15c.prepare(REQ15c, CONSERVATIVE);
    const body15c = openSlotA(dir15c, act15c.protector, REQ15c);
    ok('扫描为空：quarantine_locators=[]',
      Array.isArray(body15c.quarantine_locators) && body15c.quarantine_locators.length === 0,
      JSON.stringify(body15c.quarantine_locators));
    const gate15cb = Maintenance.createErasureMaintenanceGate();
    const bs15c = Bootstrap.erasureBootstrap(dir15c, { gate: gate15cb, protector: act15c.protector });
    ok('15-C 重启 bootstrap persistent', bs15c.gate.adopted === true,
      bs15c.decision + '/' + bs15c.sub_reason);
    const body15cr = openSlotA(dir15c, act15c.protector, REQ15c);
    ok('15-C 重启后 quarantine_locators 仍 []、门 persistent',
      body15cr.quarantine_locators.length === 0 && gate15cb.snapshot().state === 'persistent');
  }
  // ── 15-D 扫描非空：冻结 locator 时必须同时冻结 quarantine_plan（D3b-4 hardening）──
  //     扫描器报了 locator 却没接密封适配器 → 前像无法开封核对 → prepare fail-closed。
  //     这条把 D3b-2 时期"只数 locator 个数"的验收，反转为"没有前像就不许开跑"。
  {
    const act15d = activateRoot();
    const dir15d = act15d.dir;
    seedQuarantineFile(act15d.quarantineDir);
    const REQ15d = registerRequest(dir15d);
    const rt15d = makeRuntime();
    const { coordinator: coord15d } = makeCoordinator(
      dir15d, act15d.protector, rt15d, act15d.backupLister, act15d.quarantineLister);
    let err15d = null;
    try { await coord15d.prepare(REQ15d, CONSERVATIVE); } catch (e) { err15d = e; }
    ok('15-D 扫描非空但无密封适配 → prepare 阻断（不得只数 locator 就开跑）',
      !!err15d && err15d.code === 'ERR_ERASURE_GROUP_UNAVAILABLE', err15d && err15d.code);
    ok('15-D 阻断时未写 journal（零副作用）',
      !fs.existsSync(path.join(dir15d, 'erasure-journal.json')));
  }

  // ── 根16 closeout-3 P0-A：只存在于命令台账、无事件/link 的命令键 ──
  {
    // 内核纯函数直接验证：台账孤儿键，blocking 阻断 / conservative 墓碑
    const ledgerOnlyEntry = [{ key: 'k-ledger-only-x', command: '' }];
    const clsBlock = B.classifyCommandKeys({
      entries: ledgerOnlyEntry, governanceKeys: new Set(), scopeCommandKeys: new Set(),
      referencedMissingKeys: [], policy: 'blocking',
    });
    ok('内核：台账孤儿键 blocking 进 blocking',
      clsBlock.blocking.some((b) => b.key === 'k-ledger-only-x' && b.reason === 'unmappable_command_key'));
    const clsCons = B.classifyCommandKeys({
      entries: ledgerOnlyEntry, governanceKeys: new Set(), scopeCommandKeys: new Set(),
      referencedMissingKeys: [], policy: 'conservative_tombstone_all_nongovernance',
    });
    ok('内核：台账孤儿键 conservative 进 tombstone', clsCons.tombstone.includes('k-ledger-only-x'));

    // e2e blocking：默认 blocking 策略 prepare 必须 fail-closed、零写入、门 idle
    const act16b = activateRoot();
    const dir16b = act16b.dir;
    const ledgerOnlyKey = 'k-ledger-only-' + crypto.randomUUID().slice(0, 8);
    const rr16 = new B.JsonFileStorage(dir16b).commitDomain({
      command: 'NoopLedgerOnly', idempotencyKey: ledgerOnlyKey,
      fingerprint: B.checksumOf({ id: ledgerOnlyKey }),
      upsertObjects: [], appendEvents: [],
    });
    if (!rr16.receipt.ok) throw new Error('ledger-only 登记失败');
    const REQ16b = registerRequest(dir16b);
    const snap16b = snapshotDir(dir16b);
    const rt16b = makeRuntime();
    const { coordinator: coord16b } = makeCoordinator(
      dir16b, act16b.protector, rt16b, act16b.backupLister, act16b.quarantineLister);
    await expectThrowAsync(() => coord16b.prepare(REQ16b), 'ERR_ERASURE_UNMAPPABLE_KEYS');
    assertZeroWrite(dir16b, snap16b, '台账孤儿键 blocking e2e 阻断');
    ok('台账孤儿键 blocking e2e 后门 idle', rt16b.gate.snapshot().state === 'idle');

    // e2e conservative：prepare 成功，台账孤儿键冻结为墓碑目标
    const act16c = activateRoot();
    const dir16c = act16c.dir;
    const consKey = 'k-ledger-only-cons-' + crypto.randomUUID().slice(0, 8);
    new B.JsonFileStorage(dir16c).commitDomain({
      command: 'NoopLedgerOnly', idempotencyKey: consKey,
      fingerprint: B.checksumOf({ id: consKey }),
      upsertObjects: [], appendEvents: [],
    });
    const REQ16c = registerRequest(dir16c);
    const rt16c = makeRuntime();
    const { coordinator: coord16c } = makeCoordinator(
      dir16c, act16c.protector, rt16c, act16c.backupLister, act16c.quarantineLister);
    const prep16c = await coord16c.prepare(REQ16c, CONSERVATIVE);
    ok('台账孤儿键 conservative prepare processing', prep16c.request_status === 'processing');
    const body16c = openSlotA(dir16c, act16c.protector, REQ16c);
    const frozenKeys = body16c.target_groups[0].command_keys;
    ok('台账孤儿键 conservative 冻结为墓碑目标', frozenKeys.includes(consKey), JSON.stringify(frozenKeys));
  }

  // ── 根17 closeout-3 P0-B：草稿多层 supersedes 链（完整/断链/循环/重复） ──
  {
    // 17-A 完整三层链：D3→D2→D1→scopeKey，三条草稿全部归属
    const act17a = activateRoot();
    const dir17a = act17a.dir;
    const scopeKey17 = addScopeEventKey(dir17a);
    const D17a = U(930), D17b = U(931), D17c = U(932);
    Drafts.rewriteDraftsStrict(dir17a, [
      makeDraft(D17c, { submission: 'k-chain3', supersedes: 'k-chain2' }),
      makeDraft(D17b, { submission: 'k-chain2', supersedes: 'k-chain1' }),
      makeDraft(D17a, { submission: 'k-chain1', supersedes: scopeKey17 }),
    ]);
    const REQ17a = registerRequest(dir17a);
    const rt17a = makeRuntime();
    const { coordinator: coord17a } = makeCoordinator(
      dir17a, act17a.protector, rt17a, act17a.backupLister, act17a.quarantineLister);
    const prep17a = await coord17a.prepare(REQ17a, CONSERVATIVE);
    ok('三层链 prepare processing', prep17a.request_status === 'processing');
    const body17a = openSlotA(dir17a, act17a.protector, REQ17a);
    const planned17 = body17a.drafts_plan.planned_ids;
    ok('三层链三条草稿全部归属',
      [D17a, D17b, D17c].every((d) => planned17.includes(d)) && planned17.length === 3,
      JSON.stringify(planned17));

    // 17-B 断链：supersedes 指向全集之外的键 → 不归属（普通子集不阻断）
    const act17b = activateRoot();
    const dir17b = act17b.dir;
    const D17x = U(933);
    Drafts.rewriteDraftsStrict(dir17b, [
      makeDraft(D17x, { submission: 'k-broken1', supersedes: 'k-ghost-missing' }),
    ]);
    const REQ17b = registerRequest(dir17b);
    const rt17b = makeRuntime();
    const { coordinator: coord17b } = makeCoordinator(
      dir17b, act17b.protector, rt17b, act17b.backupLister, act17b.quarantineLister);
    const prep17b = await coord17b.prepare(REQ17b, CONSERVATIVE);
    ok('断链 prepare 仍 processing', prep17b.request_status === 'processing');
    const body17b = openSlotA(dir17b, act17b.protector, REQ17b);
    ok('断链草稿不归属', !body17b.drafts_plan.planned_ids.includes(D17x),
      JSON.stringify(body17b.drafts_plan.planned_ids));

    // 17-C 循环链：两草稿互指 → fail-closed、零写入、门 idle
    const act17cc = activateRoot();
    const dir17cc = act17cc.dir;
    const D17p = U(934), D17q = U(935);
    Drafts.rewriteDraftsStrict(dir17cc, [
      makeDraft(D17p, { submission: 'k-cyc-a', supersedes: 'k-cyc-b' }),
      makeDraft(D17q, { submission: 'k-cyc-b', supersedes: 'k-cyc-a' }),
    ]);
    const REQ17cc = registerRequest(dir17cc);
    const snap17cc = snapshotDir(dir17cc);
    const rt17cc = makeRuntime();
    const { coordinator: coord17cc } = makeCoordinator(
      dir17cc, act17cc.protector, rt17cc, act17cc.backupLister, act17cc.quarantineLister);
    await expectThrowAsync(() => coord17cc.prepare(REQ17cc, CONSERVATIVE), 'ERR_STORAGE_CORRUPT');
    assertZeroWrite(dir17cc, snap17cc, '循环链 fail-closed 阻断');
    ok('循环链阻断后门 idle', rt17cc.gate.snapshot().state === 'idle');

    // 17-D 重复 submission 键：两条草稿共用同一提交键 → fail-closed、零写入、门 idle
    const act17d = activateRoot();
    const dir17d = act17d.dir;
    const D17r = U(936), D17s = U(937);
    Drafts.rewriteDraftsStrict(dir17d, [
      makeDraft(D17r, { submission: 'k-dup' }),
      makeDraft(D17s, { submission: 'k-dup' }),
    ]);
    const REQ17d = registerRequest(dir17d);
    const snap17d = snapshotDir(dir17d);
    const rt17d = makeRuntime();
    const { coordinator: coord17d } = makeCoordinator(
      dir17d, act17d.protector, rt17d, act17d.backupLister, act17d.quarantineLister);
    await expectThrowAsync(() => coord17d.prepare(REQ17d, CONSERVATIVE), 'ERR_STORAGE_CORRUPT');
    assertZeroWrite(dir17d, snap17d, '重复 submission 键 fail-closed 阻断');
    ok('重复 submission 键阻断后门 idle', rt17d.gate.snapshot().state === 'idle');
  }

  // ── 根18 closeout-4：submission_idempotency_key=null 的合法归属路径 ──
  {
    // 18-A 自身未提交（submission=null）但 supersedes 命中 scope 键 → 归属
    const act18a = activateRoot();
    const dir18a = act18a.dir;
    const scopeKey18 = addScopeEventKey(dir18a);
    const D18a = U(938);
    Drafts.rewriteDraftsStrict(dir18a, [
      makeDraft(D18a, { submission: null, supersedes: scopeKey18 }),
    ]);
    const REQ18a = registerRequest(dir18a);
    const rt18a = makeRuntime();
    const { coordinator: coord18a } = makeCoordinator(
      dir18a, act18a.protector, rt18a, act18a.backupLister, act18a.quarantineLister);
    const prep18a = await coord18a.prepare(REQ18a, CONSERVATIVE);
    ok('submission=null 命中 supersedes prepare processing', prep18a.request_status === 'processing');
    const body18a = openSlotA(dir18a, act18a.protector, REQ18a);
    ok('submission=null 沿 supersedes 归属', body18a.drafts_plan.planned_ids.includes(D18a),
      JSON.stringify(body18a.drafts_plan.planned_ids));

    // 18-B submission=null、supersedes 指向全集之外 → 不归属，普通子集仍 processing
    const act18b = activateRoot();
    const dir18b = act18b.dir;
    const D18b = U(939);
    Drafts.rewriteDraftsStrict(dir18b, [
      makeDraft(D18b, { submission: null, supersedes: 'k-nullsub-ghost' }),
    ]);
    const REQ18b = registerRequest(dir18b);
    const rt18b = makeRuntime();
    const { coordinator: coord18b } = makeCoordinator(
      dir18b, act18b.protector, rt18b, act18b.backupLister, act18b.quarantineLister);
    const prep18b = await coord18b.prepare(REQ18b, CONSERVATIVE);
    ok('submission=null 断链 prepare processing', prep18b.request_status === 'processing');
    const body18b = openSlotA(dir18b, act18b.protector, REQ18b);
    ok('submission=null 断链不归属', !body18b.drafts_plan.planned_ids.includes(D18b),
      JSON.stringify(body18b.drafts_plan.planned_ids));

    // 18-C submission 与 supersedes 皆 null → 无键证据，不归属
    const act18c = activateRoot();
    const dir18c = act18c.dir;
    const D18c = U(940);
    Drafts.rewriteDraftsStrict(dir18c, [makeDraft(D18c)]);
    const REQ18c = registerRequest(dir18c);
    const rt18c = makeRuntime();
    const { coordinator: coord18c } = makeCoordinator(
      dir18c, act18c.protector, rt18c, act18c.backupLister, act18c.quarantineLister);
    const prep18c = await coord18c.prepare(REQ18c, CONSERVATIVE);
    ok('无任何键证据 prepare processing', prep18c.request_status === 'processing');
    const body18c = openSlotA(dir18c, act18c.protector, REQ18c);
    ok('无任何键证据草稿不归属', !body18c.drafts_plan.planned_ids.includes(D18c),
      JSON.stringify(body18c.drafts_plan.planned_ids));
  }

  // ── J hardDelete BLOCKED + 无擦除 IPC ──
  ok('JsonFileStorage 无 hardDelete 端口', typeof new B.JsonFileStorage(dir6).hardDelete === 'undefined');
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
  // D3b-2 时点立法（不新增 renderer 写通道）已被 D3b-5 演进（0f68a28 起，六轮评审通过）：
  // main 现有五个擦除桥通道（requests/status/preview/execute/abort，受限写通道两枚），
  // withdraw 死通道在 hardening-3 移除且不得复活。
  ok('main 擦除桥五通道在场且无 withdraw 死通道（D3b-5 演进后口径）',
    mainSrc.includes("'gp:data:erasure-requests'") && mainSrc.includes("'gp:data:erasure-status'")
    && mainSrc.includes("'gp:data:erasure-preview'") && mainSrc.includes("'gp:data:execute-erasure'")
    && mainSrc.includes("'gp:data:erasure-abort'") && !mainSrc.includes('erasure-withdraw'));
  ok('preload executeErasure 通道在场且无 erasureWithdraw（D3b-5 演进后口径）',
    preloadSrc.includes('executeErasure') && !preloadSrc.includes('erasureWithdraw'));

  console.log(`\nD3b-2 步骤 6 验收全部通过：${pass} 项断言 PASS`);
}

main().catch((e) => {
  console.error('D3b-2 步骤 6 验收失败:', e && e.stack ? e.stack : e);
  process.exit(1);
});
