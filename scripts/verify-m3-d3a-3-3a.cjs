'use strict';
/**
 * M3·D3a-3-3A 验证：A 类 D2 首次 cutover 同步生成三层 shadow/staging（只准备、不激活）。
 * 覆盖设计 v0.2.1 §5.1/§9/§11：
 *   1) 完整 mini cutover：legacy → staging(assemble) → materializeFinal(archive) 落六文件；
 *      内联 event-ledger 仅迁移标记（无正文），三层 body 承载 archive 原正文；信封 id 与内联 id 逐一对齐；
 *      不写激活元组/activation journal/stubs/proposals，envelopes 无顶层 ledger_format_version。
 *   2) 真实 JsonFileStorage 两次重开均识别 inline_with_validated_shadow，无 ERR_STORAGE_CORRUPT。
 *   3) 同输入两次独立 cutover，三层 shadow 文件逐字节确定。
 *   4) archive 正文被篡改 → ERR_CUTOVER_SHADOW_BLOCKED，业务/三层文件零落位。
 *   5) 崩溃矩阵：prepared 半成品（含三 shadow）被 recoverFinalize 全部清理，可重落并重开为 validated_shadow。
 *   6) buildCutoverShadow 信封 id 公式与 buildFinalEvents 内联 target id 完全一致。
 * 纯 node，不触网不起 Electron，文件只在 os.tmpdir。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const B = require('../electron/vendor/kernel-main.cjs');
const Sess = require('../electron/lib/migration/migration-session.cjs');
const { StagingStore } = require('../electron/lib/migration/staging-store.cjs');
const FC = require('../electron/lib/migration/finalize-cutover.cjs');
const CC = require('../electron/lib/migration/cutover-commit.cjs');
const Boot = require('../electron/lib/migration/post-cutover-bootstrap.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code || e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a33a-'));
const sha64 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex');
const SHADOW_FILES = ['event-envelopes.json', 'event-links.json', 'event-bodies.json'];
const BUSINESS_FILES = ['raw-materials.json', 'event-ledger.json', 'storage-meta.json'];

function note(id, content) {
  return {
    id, type: 'note', created_at: '2026-09-01T00:00:00Z', updated_at: '2026-09-01T00:00:00Z',
    source: 'user', confidence: null, tags: [], status: 'active', content,
  };
}

/** 完整 staging：objects + 带正文快照的 created 事件（正文进 archive） */
function buildStaging(root, migrationId, objects, rawEvents) {
  const stage = new StagingStore(path.join(root, 'stage'), migrationId);
  const session = Sess.createMigrationSession({ migrationId, now: 1, ttlMs: Number.MAX_SAFE_INTEGER - 2, windows: ['w'] });
  Sess.ackWindow(session, 'w', 1);
  const send = (key, items) => stage.ingestChunk({
    token: session.token, key, chunk_index: 0, chunk_total: 1, items,
    checksum: crypto.createHash('sha256').update(B.canonicalJson(items)).digest('hex'),
  }, { session, stage: 'source_frozen' });
  send('gp:raw-materials', objects);
  send('gp:event-ledger', rawEvents);
  return { stage, assembled: stage.assemble({ quarantineCount: 0 }) };
}

function cutover(root, migrationId, objects, rawEvents) {
  const { stage, assembled } = buildStaging(root, migrationId, objects, rawEvents);
  const finalDir = path.join(root, 'final');
  const mat = FC.materializeFinal(
    finalDir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
    { migrationId, archive: stage.loadArchiveForFinal() },
  );
  return { finalDir, stage, assembled, mat };
}

function newLedger(migrationId) {
  const l = B.createMigrationLedger().objects[0];
  if (migrationId) l.migration_id = migrationId;
  return l;
}
function walkTo(ledger, target, extra = {}) {
  const chain = ['previewed', 'awaiting_confirmation', 'maintenance_entered', 'source_frozen',
    'snapshot_received', 'backup_verified', 'staging_ready', 'verification_passed',
    'cutover_manifest_committed', 'restart_required'];
  let l = ledger;
  for (const s of chain.slice(0, chain.indexOf(target) + 1)) {
    l = B.advanceMigrationStage(l, s, { expectedVersion: l.expected_version, ...(extra[s] || {}) }).objects[0];
  }
  return l;
}

(async () => {
  console.log('M3·D3a-3-3A A 类首迁三层 shadow（只准备、不激活）');

  // ── 1. 完整 mini cutover：六文件、身份对齐、正文只在 body、无激活代 ──
  const root = mkTmp();
  const mig = crypto.randomUUID();
  const o1 = note(crypto.randomUUID(), 'VERIFY-SECRET-甲');
  const o2 = note(crypto.randomUUID(), 'VERIFY-SECRET-乙');
  const rawEvents = [
    { id: 'old-1', event_type: 'created', object_id: o1.id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: o1 } },
    { id: 'old-2', event_type: 'created', object_id: o2.id, object_type: 'note', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user', payload: { object: o2 } },
  ];
  const { finalDir, mat } = cutover(root, mig, [o1, o2], rawEvents);
  const present = BUSINESS_FILES.concat(SHADOW_FILES);
  for (const f of present) assert.ok(fs.existsSync(path.join(finalDir, f)), '缺少文件 ' + f);
  assert.strictEqual(mat.shadow_counts.envelope_count, 2);
  assert.strictEqual(mat.shadow_counts.body_count, 2);
  // 不得出现激活/对齐/proposal 痕迹
  for (const forbidden of ['.activation-journal.json', 'event-alignment-stubs.json', 'proposals.json']) {
    assert.ok(!fs.existsSync(path.join(finalDir, forbidden)), 'shadow 阶段不应产生 ' + forbidden);
  }
  const metaEnv = JSON.parse(fs.readFileSync(path.join(finalDir, 'storage-meta.json'), 'utf8'));
  for (const k of ['ledger_mode', 'activation_id', 'activated_at', 'activation_generation_exclusive',
    'activation_event_seq_exclusive', 'receipt_ref', 'ledger_format_version']) {
    assert.ok(!Object.prototype.hasOwnProperty.call(metaEnv.data, k), 'storage-meta 不得带激活字段 ' + k);
  }
  const envEnv = JSON.parse(fs.readFileSync(path.join(finalDir, 'event-envelopes.json'), 'utf8'));
  assert.ok(!Object.prototype.hasOwnProperty.call(envEnv, 'ledger_format_version'), 'shadow envelopes 不得盖顶层 ledger_format_version');
  // 身份对齐：内联 id === 信封 id，seq 连续
  const inline = JSON.parse(fs.readFileSync(path.join(finalDir, 'event-ledger.json'), 'utf8')).data;
  const envs = envEnv.data;
  assert.strictEqual(inline.length, envs.length);
  envs.forEach((e, i) => {
    assert.strictEqual(e.event_id, inline[i].id, '位置 ' + i + ' 信封/内联 id 未对齐');
    assert.strictEqual(e.ledger_seq, i);
  });
  // 正文只在三层 body；内联事件仅迁移标记，不含正文
  const bodiesText = fs.readFileSync(path.join(finalDir, 'event-bodies.json'), 'utf8');
  const inlineText = fs.readFileSync(path.join(finalDir, 'event-ledger.json'), 'utf8');
  assert.ok(bodiesText.includes('VERIFY-SECRET-甲') && bodiesText.includes('VERIFY-SECRET-乙'));
  assert.ok(!inlineText.includes('VERIFY-SECRET-甲') && !inlineText.includes('VERIFY-SECRET-乙'));
  inline.forEach((e) => assert.strictEqual(e.payload.migrated_from_legacy, true));
  // links 外层键闭合
  const links = JSON.parse(fs.readFileSync(path.join(finalDir, 'event-links.json'), 'utf8')).data;
  envs.forEach((e) => { assert.ok(links[e.event_id] && links[e.event_id].event_id === e.event_id); });
  ok('完整 cutover 落六文件：身份逐一对齐、seq 连续、正文只在 body、无激活代/journal/stubs/proposals/顶层 format');

  // ── 2. 真实 JsonFileStorage 两次重开：validated_shadow，无损坏 ──
  const s1 = new B.JsonFileStorage(finalDir);
  const r1 = s1.recognizeLedgerMode();
  assert.strictEqual(r1.mode, 'inline_with_validated_shadow');
  assert.strictEqual(s1.getAllEvents().length, envs.length);
  const s2 = new B.JsonFileStorage(finalDir);
  assert.strictEqual(s2.recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  ok('JsonFileStorage 两次重开均 inline_with_validated_shadow，内联事件数与信封数一致');

  // ── 3. 同输入两次独立 cutover：三层 shadow 逐字节确定 ──
  const rootA = mkTmp(); const rootB = mkTmp();
  const migA = crypto.randomUUID();
  const aObj = note(crypto.randomUUID(), '确定性');
  const aEvt = [{ id: 'e-1', event_type: 'created', object_id: aObj.id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: aObj } }];
  const ca = cutover(rootA, migA, [aObj], aEvt);
  const cb = cutover(rootB, migA, [aObj], aEvt);
  for (const f of SHADOW_FILES) {
    const ta = fs.readFileSync(path.join(ca.finalDir, f));
    const tb = fs.readFileSync(path.join(cb.finalDir, f));
    assert.strictEqual(sha64(ta), sha64(tb), f + ' 必须逐字节确定');
  }
  ok('相同输入+相同 migration_id 的两次独立 cutover，三层 shadow 文件逐字节一致');

  // ── 4. archive 篡改 → 阻断且零落位 ──
  const rootBad = mkTmp();
  const migBad = crypto.randomUUID();
  const bObj = note(crypto.randomUUID(), '原文');
  const built = buildStaging(rootBad, migBad, [bObj], [
    { id: 'e-1', event_type: 'created', object_id: bObj.id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: bObj } },
  ]);
  const archive = built.stage.loadArchiveForFinal();
  archive[0].payload = { object: { ...bObj, content: '被篡改正文' } }; // body_sha256 未同步
  const badDir = path.join(rootBad, 'final');
  expectThrow(() => FC.materializeFinal(
    badDir, built.stage.loadObjectsForFinal(), built.stage.loadLiveEventsForFinal(), built.assembled,
    { migrationId: migBad, archive },
  ), 'ERR_CUTOVER_SHADOW_BLOCKED');
  if (fs.existsSync(badDir)) {
    const landed = fs.readdirSync(badDir).filter((f) => present.includes(f));
    assert.strictEqual(landed.length, 0, '阻断时不得有业务/三层文件落位');
  }
  ok('archive 正文篡改（sha 不符）→ ERR_CUTOVER_SHADOW_BLOCKED，六类业务文件零落位');

  // ── 5. 崩溃恢复：prepared 半成品（含三 shadow）全清，可重落并重开为 validated_shadow ──
  const stateFile = path.join(finalDir, '.finalize-state.json');
  const saved = fs.readFileSync(stateFile, 'utf8');
  fs.rmSync(path.join(finalDir, 'event-bodies.json')); // 制造缺件
  fs.writeFileSync(stateFile, JSON.stringify({ ...JSON.parse(saved), phase: 'prepared' }));
  const rec = FC.recoverFinalize(finalDir);
  assert.strictEqual(rec.phase, 'incomplete_cleared');
  for (const f of present) assert.ok(!fs.existsSync(path.join(finalDir, f)), '半成品 ' + f + ' 应被清理');
  // 用同一输入重落（新 staging 目录，finalDir 仍是被清空的同一目标）
  const rebuild = (() => {
    const { stage, assembled } = buildStaging(root + '-re', mig, [o1, o2], rawEvents);
    return FC.materializeFinal(finalDir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
      { migrationId: mig, archive: stage.loadArchiveForFinal() });
  })();
  assert.ok(rebuild.files.includes('event-bodies.json'));
  assert.strictEqual(new B.JsonFileStorage(finalDir).recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  ok('崩溃半成品（含三 shadow）被 recoverFinalize 全清；重落成功并重开为 validated_shadow');

  // ── 6. 身份公式：buildCutoverShadow 信封 id === buildFinalEvents 内联 target id ──
  const live = [
    { legacy_event_id: 'old-1', legacy_index: 0, event_type: 'created', object_id: o1.id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', has_payload: true, body_ref: 'old-1' },
    { legacy_event_id: 'old-2', legacy_index: 1, event_type: 'created', object_id: o2.id, object_type: 'note', timestamp: '2026-09-02T00:00:00Z', actor: 'user', source: 'user', has_payload: true, body_ref: 'old-2' },
  ];
  const arch = rawEvents.map((e, i) => ({ legacy_event_id: e.id, legacy_index: i, body_sha256: B.checksumOf(e.payload), payload: e.payload }));
  const shadow = FC.buildCutoverShadow(live, arch, mig);
  const inlineIds = FC.buildFinalEvents(live, mig).map((e) => e.id);
  assert.deepStrictEqual(shadow.envelopes.map((e) => e.event_id), inlineIds);
  ok('buildCutoverShadow 信封 id 与 buildFinalEvents 内联 target id 完全一致（无 stubs）');

  // ── 7. P0-2：目标目录仅残留单个非空 shadow/meta 文件即拒绝（对象型 data 也不放过），且不覆盖 ──
  for (const name of ['event-links.json', 'event-bodies.json', 'storage-meta.json']) {
    const td = mkTmp();
    const data = name === 'storage-meta.json' ? { generation: 1, nextEventSeq: 0 } : { 'some-id': { x: 1 } };
    fs.writeFileSync(path.join(td, name), JSON.stringify({ version: 2, data }, null, 2));
    expectThrow(
      () => FC.materializeFinal(td, [], [], { object_count: 0, event_count: 0 }, { migrationId: mig, archive: [] }),
      'target_not_empty',
    );
    assert.ok(fs.existsSync(path.join(td, name)), '残留 ' + name + ' 不应被覆盖或删除');
    const only = fs.readdirSync(td);
    assert.deepStrictEqual(only.sort(), [name].sort(), '拒绝时目录不得新增任何文件：' + name);
    ok('目标目录仅存在非空 ' + name + '（对象型 data）→ target_not_empty，零落位且不覆盖');
    fs.rmSync(td, { recursive: true, force: true });
  }

  // ── 8. P0-3：finalize state 恶意/伪 committed 零修改；committed 必须重核全部六文件 ──
  const snapshotDir = (dir) => {
    const out = {};
    (function walk(d, rel) {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const r = rel ? rel + '/' + e.name : e.name;
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p, r);
        else out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
      }
    })(dir, '');
    return out;
  };
  let goodSeq = 0;
  const makeGoodFinal = () => {
    goodSeq += 1;
    const sroot = mkTmp() + '-' + goodSeq;
    const { stage, assembled } = buildStaging(sroot, mig, [o1, o2], rawEvents);
    const dir = sroot + '-final';
    FC.materializeFinal(dir, stage.loadObjectsForFinal(), stage.loadLiveEventsForFinal(), assembled,
      { migrationId: mig, archive: stage.loadArchiveForFinal() });
    fs.rmSync(path.join(sroot, 'stage'), { recursive: true, force: true });
    return dir;
  };
  const tamperState = (dir, mut) => {
    const sf = path.join(dir, '.finalize-state.json');
    const s = JSON.parse(fs.readFileSync(sf, 'utf8'));
    mut(s);
    fs.writeFileSync(sf, JSON.stringify(s));
  };
  const validSha = sha64('x');
  const stateCases = [
    ['../ 路径逃逸', (s) => { s.files = { '../escape.json': validSha }; }],
    ['绝对路径', (s) => { s.files = { 'D:\\evil.json': validSha }; }],
    ['未知文件', (s) => { s.files = { 'random.json': validSha }; }],
    ['非法 SHA', (s) => { s.files['raw-materials.json'] = 'not-a-sha'; }],
    ['错误 phase', (s) => { s.phase = 'wat'; }],
    ['错误 migration_id', (s) => { s.migration_id = '11111111-2222-4333-8444-555555555555'; }],
  ];
  for (const [label, mut] of stateCases) {
    const dir = makeGoodFinal();
    tamperState(dir, mut); // 篡改 state 本身是测试布置
    const baseline = snapshotDir(dir);
    const e = expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_STATE_INVALID');
    assert.ok(e.code === 'ERR_FINALIZE_STATE_INVALID', label + ' 错误码应为 state invalid');
    assert.deepStrictEqual(snapshotDir(dir), baseline, label + ' 恢复必须对正式文件与目录零修改');
    ok('finalize state「' + label + '」→ ERR_FINALIZE_STATE_INVALID，正式文件逐字节不变');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 8b. 伪 committed：缺件 / 哈希不符 → 重核六文件失败，零修改、不返回 committed、不清文件
  let dir = makeGoodFinal();
  fs.rmSync(path.join(dir, 'event-bodies.json'));
  tamperState(dir, (s) => { s.phase = 'committed'; });
  let base = snapshotDir(dir);
  expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_COMMITTED_INVALID');
  assert.deepStrictEqual(snapshotDir(dir), base, '伪 committed（缺件）必须零修改');
  ok('伪 committed（缺一件）→ ERR_FINALIZE_COMMITTED_INVALID，不凭状态字段放行、零修改');
  fs.rmSync(dir, { recursive: true, force: true });

  dir = makeGoodFinal();
  fs.writeFileSync(path.join(dir, 'event-links.json'), JSON.stringify({ version: 2, data: {} }));
  tamperState(dir, (s) => { s.phase = 'committed'; });
  base = snapshotDir(dir);
  expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_COMMITTED_INVALID');
  assert.deepStrictEqual(snapshotDir(dir), base, '伪 committed（哈希不符）必须零修改');
  ok('伪 committed（六文件哈希不符）→ 重核失败零修改，不清理正式文件');
  fs.rmSync(dir, { recursive: true, force: true });

  // 8c. 合法 committed（六文件齐备且哈希一致）→ 重核通过返回 committed，不破坏正常路径
  dir = makeGoodFinal();
  const recOk = FC.recoverFinalize(dir, mig);
  assert.strictEqual(recOk.phase, 'committed');
  assert.strictEqual(recOk.recovered, true);
  ok('合法 committed（六文件齐备且哈希一致、migration_id 匹配）→ 重核通过返回 committed');
  fs.rmSync(dir, { recursive: true, force: true });

  // ── 9. final closeout：两个 P0 漏口的 5 个负向断言 ──
  // 9-1. archive=null / liveEvents=null / objects=null / archive 缺失 / 非法 migrationId 经 CJS 公共入口必须拒绝
  const asm0 = { object_count: 0, event_count: 0 };
  expectThrow(() => FC.buildCutoverShadow(null, [], mig), 'ERR_FINAL_INPUT_INVALID');
  expectThrow(() => FC.buildCutoverShadow([], null, mig), 'ERR_FINAL_INPUT_INVALID');
  expectThrow(() => FC.materializeFinal(mkTmp(), null, [], asm0, { migrationId: mig, archive: [] }), 'ERR_FINAL_INPUT_INVALID');
  expectThrow(() => FC.materializeFinal(mkTmp(), [], null, asm0, { migrationId: mig, archive: [] }), 'ERR_FINAL_INPUT_INVALID');
  expectThrow(() => FC.materializeFinal(mkTmp(), [], [], asm0, { archive: [] }), 'ERR_FINAL_INPUT_INVALID'); // 缺 migrationId
  expectThrow(() => FC.materializeFinal(mkTmp(), [], [], asm0, { migrationId: 'not-a-uuid', archive: [] }), 'ERR_FINAL_INPUT_INVALID');
  expectThrow(() => FC.materializeFinal(mkTmp(), [], [], asm0, { migrationId: mig, archive: null }), 'ERR_FINAL_INPUT_INVALID');
  ok('CJS 公共入口：liveEvents/archive/objects 为 null、缺/非法 migrationId、archive=null 全部 ERR_FINAL_INPUT_INVALID');

  // 9-2. state 缺失或 null/空 migration_id 必须拒绝（零修改）
  for (const mut of [(s) => { delete s.migration_id; }, (s) => { s.migration_id = null; }, (s) => { s.migration_id = ''; }]) {
    dir = makeGoodFinal();
    tamperState(dir, mut);
    const base2 = snapshotDir(dir);
    expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_STATE_INVALID');
    assert.deepStrictEqual(snapshotDir(dir), base2, '缺/null migration_id 必须零修改');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  ok('finalize state 缺失/null/空 migration_id → ERR_FINALIZE_STATE_INVALID，正式文件逐字节不变');

  // 9-3. 磁盘只有 raw-materials、state 也只列它（子集）：shape 集合不精确相等 → 拒绝且逐字节不变
  dir = makeGoodFinal();
  {
    const sf = path.join(dir, '.finalize-state.json');
    const rawSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'raw-materials.json'))).digest('hex');
    for (const f of FC.SIX_FILES) { if (f !== 'raw-materials.json') fs.rmSync(path.join(dir, f), { force: true }); }
    fs.writeFileSync(sf, JSON.stringify({ phase: 'prepared', migration_id: mig, at: '2026-09-15T00:00:00.000Z', files: { 'raw-materials.json': rawSha } }));
    const base3 = snapshotDir(dir);
    expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_STATE_INVALID');
    assert.deepStrictEqual(snapshotDir(dir), base3, 'state 只列子集时必须逐字节不变，不清理');
    assert.ok(fs.existsSync(path.join(dir, 'raw-materials.json')), '唯一现存文件不得被清理');
    assert.ok(fs.existsSync(sf), 'state 不得被删除');
    // 纯形状函数同样判 files_set_mismatch
    const shape = FC.validateFinalizeStateShape({ phase: 'prepared', migration_id: mig, files: { 'raw-materials.json': rawSha } });
    assert.strictEqual(shape, 'files_set_mismatch');
    ok('磁盘只有 raw-materials 且 state 只列它（子集）→ files_set_mismatch 拒绝、逐字节不变（不清理）');
  }
  fs.rmSync(dir, { recursive: true, force: true });

  // 9-3b. 对照：state 列全六文件、磁盘只有部分（合法崩溃半成品）→ incomplete_cleared 可清理、可重落
  dir = makeGoodFinal();
  {
    const sf = path.join(dir, '.finalize-state.json');
    const full = JSON.parse(fs.readFileSync(sf, 'utf8')); // makeGoodFinal 的 state 本就列全六文件
    assert.strictEqual(Object.keys(full.files).length, FC.SIX_FILES.length);
    fs.rmSync(path.join(dir, 'event-bodies.json'), { force: true }); // 制造缺件，state 仍列全
    fs.writeFileSync(sf, JSON.stringify({ ...full, phase: 'prepared' }));
    const rec = FC.recoverFinalize(dir, mig);
    assert.strictEqual(rec.phase, 'incomplete_cleared', 'state 列全、磁盘缺件才是合法半成品');
    assert.ok(!fs.existsSync(sf), '半成品 state 应被清理');
    ok('对照：state 列全六文件、磁盘仅部分（崩溃半成品）→ incomplete_cleared 可清理');
  }
  fs.rmSync(dir, { recursive: true, force: true });

  // 9-4. 未知顶层字段必须拒绝（零修改）
  dir = makeGoodFinal();
  tamperState(dir, (s) => { s.evil = 1; });
  {
    const base4 = snapshotDir(dir);
    expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_STATE_INVALID');
    assert.deepStrictEqual(snapshotDir(dir), base4, '未知顶层字段必须零修改');
  }
  fs.rmSync(dir, { recursive: true, force: true });
  // 直接校验纯形状函数：未知字段/缺 migration 都返回非 null 稳定码
  assert.ok(FC.validateFinalizeStateShape({ phase: 'committed', files: { 'raw-materials.json': sha64('a') }, migration_id: mig, x: 1 }));
  assert.ok(FC.validateFinalizeStateShape({ phase: 'committed', files: { 'raw-materials.json': sha64('a') } }));
  ok('未知顶层字段 → ERR_FINALIZE_STATE_INVALID 且 validateFinalizeStateShape 封闭，零修改');

  // 9-5. 截断/损坏 JSON：稳定返回 unreadable recovery，正式文件与目录逐字节不变
  dir = makeGoodFinal();
  {
    const sf = path.join(dir, '.finalize-state.json');
    const base5 = snapshotDir(dir);
    fs.writeFileSync(sf, '{ "phase": "committed", "files": { '); // 截断
    const rec = FC.recoverFinalize(dir, mig);
    assert.strictEqual(rec.phase, 'unreadable');
    assert.strictEqual(rec.code, 'ERR_FINALIZE_STATE_UNREADABLE');
    assert.strictEqual(rec.recovered, false);
    // state 文件本身损坏保持原样（不删不改），其余正式文件不变
    assert.strictEqual(fs.readFileSync(sf, 'utf8'), '{ "phase": "committed", "files": { ');
    delete base5['.finalize-state.json'];
    const now5 = snapshotDir(dir); delete now5['.finalize-state.json'];
    assert.deepStrictEqual(now5, base5, '损坏 JSON 时其余正式文件逐字节不变');
    ok('截断/损坏 JSON → phase=unreadable/ERR_FINALIZE_STATE_UNREADABLE，零修改交恢复协调器');
  }
  fs.rmSync(dir, { recursive: true, force: true });

  // ── 10. 封板前端到端硬测试 ──
  // 10-1. 六文件均在、prepared state 只列一个文件：必须拒绝且目录逐字节不变（不清理、不留孤儿）
  dir = makeGoodFinal();
  {
    const sf = path.join(dir, '.finalize-state.json');
    const rawSha = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, 'raw-materials.json'))).digest('hex');
    fs.writeFileSync(sf, JSON.stringify({
      phase: 'prepared', migration_id: mig, at: '2026-09-15T00:00:00.000Z',
      files: { 'raw-materials.json': rawSha }, // 只列一个，但六文件都在磁盘上
    }));
    const before = snapshotDir(dir);
    expectThrow(() => FC.recoverFinalize(dir, mig), 'ERR_FINALIZE_STATE_INVALID');
    assert.deepStrictEqual(snapshotDir(dir), before, '六文件在、prepared 只列一个时必须逐字节不变');
    // 六个业务文件必须都还在
    for (const f of FC.SIX_FILES) assert.ok(fs.existsSync(path.join(dir, f)), '不得删除未列出的六文件 ' + f);
    ok('六文件均存在、prepared state 只列一个 → ERR_FINALIZE_STATE_INVALID，目录逐字节不变、不清理');
  }
  fs.rmSync(dir, { recursive: true, force: true });

  // 10-2. 截断 state 经 bootstrapAfterRestart：返回 recovery，state 原样、不新建/覆盖六文件
  {
    const broot = mkTmp();
    const bmig = crypto.randomUUID();
    const bobj = [note(crypto.randomUUID(), 'BOOT-SECRET')];
    const bev = [{ id: 'e-1', event_type: 'created', object_id: bobj[0].id, object_type: 'note', timestamp: '2026-09-01T00:00:00Z', actor: 'user', source: 'user', payload: { object: bobj[0] } }];
    const built = buildStaging(broot, bmig, bobj, bev);
    const fc = FC.computeFinalChecksums(built.stage.loadObjectsForFinal(), built.stage.loadLiveEventsForFinal(), bmig);
    let bledger = walkTo(newLedger(bmig), 'staging_ready', {
      snapshot_received: { sourceSnapshotId: 'snap-B', sourceManifestHash: sha64('src-B') },
    });
    bledger = B.advanceMigrationStage(bledger, 'verification_passed', { expectedVersion: bledger.expected_version }).objects[0];
    const bdataDir = path.join(broot, 'data');
    const bfinalDir = path.join(broot, 'final');
    fs.mkdirSync(bfinalDir, { recursive: true });
    const cc = CC.commitCutover({ ledger: bledger, assembled: built.assembled, finalChecksum: fc, dataDir: bdataDir });
    assert.strictEqual(cc.ledger.current_stage, 'restart_required');
    const bState = path.join(bfinalDir, '.finalize-state.json');
    fs.writeFileSync(bState, '{ "phase": "committed", "files": { '); // 截断
    const beforeBoot = snapshotDir(bfinalDir);
    const truncatedText = fs.readFileSync(bState, 'utf8');
    const bres = Boot.bootstrapAfterRestart({ dataDir: bdataDir, finalDir: bfinalDir, stagingStore: built.stage, ledger: cc.ledger });
    assert.strictEqual(bres.status, 'recovery', '截断 state 必须 recovery');
    assert.ok(bres.mismatches.some((m) => m.startsWith('finalize_state_unreadable')), 'mismatch 应为 finalize_state_unreadable，实际：' + JSON.stringify(bres.mismatches));
    // state 原样、六文件一个都不允许新建
    assert.strictEqual(fs.readFileSync(bState, 'utf8'), truncatedText, '截断 state 必须原样保留');
    assert.deepStrictEqual(snapshotDir(bfinalDir), beforeBoot, 'recovery 不得新建/覆盖任何文件');
    for (const f of FC.SIX_FILES) assert.ok(!fs.existsSync(path.join(bfinalDir, f)), '不得新建六文件 ' + f);
    ok('截断 state 经 bootstrapAfterRestart → recovery，state 原样、不新建/覆盖六文件');
    fs.rmSync(broot, { recursive: true, force: true });
  }

  for (const d of [root, rootA, rootB, rootBad, root + '-re']) fs.rmSync(d, { recursive: true, force: true });
  console.log('\nD3a-3-3A ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
