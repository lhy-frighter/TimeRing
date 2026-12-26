'use strict';
/**
 * M3·D3a-3-2 命令级 + 静态门验证（不起 Electron、不触外网、不写真实数据）：
 *  运行时：
 *   - inline 稳态（inline_only / validated_shadow）正常内联写；
 *   - triple_authoritative 下 appendEvent/commitDomain 拒绝（ERR_LEDGER_STATE）、不重建
 *     event-ledger.json、generation 不推进；flush 合法但不写 events 桶；
 *   - appendTriplesNative 仅 triple 可用：只落 meta/envelopes/links/bodies，不建 event-ledger；
 *   - MemoryStorage 永不 triple：appendTriplesNative 恒抛；getIdempotencyKeys 三后端口径；
 *  静态门：
 *   - 三后端 appendEvent/commitDomain 都有内联可写断言落点；
 *   - appendTriplesNative 文件端只提交 ['meta','envelopes','links','bodies']，绝不含 'events'；
 *     memory/web 恒抛；
 *   - 三层原生写入前对 envelope/link/body 严格 Schema 复校验 + validateTripleConsistency；
 *   - buildMeta/metaValue 透传激活字段，不再硬编码 dual_body_*:null 清空；
 *   - kernel-main-entry 导出 5 个门控纯函数；main.cjs session 只下发 event_triples/proposal_records；
 *   - preload 无新增 IPC 通道；triple 业务事实源不再是 getAllEvents（白名单）。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectCode(fn, code) {
  try { fn(); }
  catch (e) { assert.strictEqual(e && e.code, code, '期望 ' + code + ' 实得 ' + (e && e.code)); return; }
  throw new Error('expected StorageError ' + code + ', but no throw');
}
function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a3-2-verify-'));
}
function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }
function writeJson(p, o) { fs.writeFileSync(p, JSON.stringify(o, null, 2)); }

/** 造一份 inline + 闭合三层影子库 */
function buildShadowLib(dir) {
  const s = new B.JsonFileStorage(dir);
  const seed = B.buildCreateAction({ title: '3-2 验证', description: 'd' });
  s.commitDomain({ command: 'CreateAction', upsertObjects: [seed.object], appendEvents: [seed.event] });
  s.flush();
  return s;
}
/** 把影子库升级为 triple_authoritative（模拟 3-4 激活后的磁盘形态） */
function makeTriple(dir) {
  const metaPath = path.join(dir, 'storage-meta.json');
  const m = readJson(metaPath);
  const d = m.data;
  Object.assign(d, {
    ledger_mode: 'triple_authoritative',
    activation_id: '22222222-2222-4222-8222-222222222222',
    activated_at: '2026-09-13T08:00:00.000Z',
    activation_generation_exclusive: d.generation + 1,
    activation_event_seq_exclusive: d.nextEventSeq,
    receipt_ref: 'receipt-verify',
    ledger_format_version: 2,
  });
  writeJson(metaPath, m);
  const envPath = path.join(dir, 'event-envelopes.json');
  const env = readJson(envPath);
  env.ledger_format_version = 2;
  writeJson(envPath, env);
  fs.unlinkSync(path.join(dir, 'event-ledger.json'));
}

(async () => {
  console.log('M3·D3a-3-2 三层消费者/原生写入者/写入封锁 命令级 + 静态门验证');

  // 0 门控纯函数导出齐备
  for (const fn of [
    'INLINE_WRITABLE_MODES', 'TRIPLE_NATIVE_WRITABLE_MODES',
    'isInlineWritableMode', 'isTripleNativeWritableMode', 'inlineWriteBlockCode',
    'BUSINESS_WRITABLE_MODES', 'FROZEN_LEDGER_MODES',
    'isBusinessWritableMode', 'isFrozenLedgerMode', 'businessWriteBlockCode',
    'projectBodyForSession', 'projectLinkForSession', 'projectTripleForSession', 'projectTriplesForSession',
    'projectObjectHistoryRows', 'OBJECT_HISTORY_REASON_MAX_LEN',
  ]) {
    assert.ok(fn in B, 'bundle 导出 ' + fn);
  }
  // hardening-2：旧的整 payload 白名单投影已删除，不得再导出
  assert.ok(!('projectBodyPayloadForSession' in B), 'projectBodyPayloadForSession 必须已删除');
  assert.deepStrictEqual(B.INLINE_WRITABLE_MODES, ['inline_only', 'inline_with_validated_shadow']);
  assert.deepStrictEqual(B.TRIPLE_NATIVE_WRITABLE_MODES, ['triple_authoritative']);
  assert.deepStrictEqual(B.FROZEN_LEDGER_MODES, ['activating', 'recovery_required']);
  assert.strictEqual(B.isInlineWritableMode('inline_only'), true);
  assert.strictEqual(B.isInlineWritableMode('triple_authoritative'), false);
  assert.strictEqual(B.isTripleNativeWritableMode('triple_authoritative'), true);
  assert.strictEqual(B.isBusinessWritableMode('triple_authoritative'), true);
  assert.strictEqual(B.isBusinessWritableMode('activating'), false);
  assert.strictEqual(B.isFrozenLedgerMode('recovery_required'), true);
  assert.strictEqual(typeof B.inlineWriteBlockCode('activating'), 'string');
  assert.strictEqual(typeof B.businessWriteBlockCode('recovery_required'), 'string');
  // 会话 DTO：present 正文（before/after 快照/哈希/body_id）一律不进 renderer
  const secret = 'PRIVATE-SNAPSHOT-SENTINEL';
  const rawSessionEvt = B.LedgerEventSchema.parse(makeRawEvent('updated', 'note', {
    before: { x: secret }, after: { x: secret }, changed_fields: ['x'],
  }));
  const sessionTriple = B.projectLegacyEvent(rawSessionEvt, { ledgerSeq: 0 });
  const dto = B.projectTripleForSession(sessionTriple);
  // DTO body 只保留状态/类型，不含 payload/content_sha256/body_id/source_schema_version/created_at
  assert.ok(dto.body, 'present 事件仍带 body 状态 DTO');
  for (const banned of ['payload', 'content_sha256', 'body_id', 'source_schema_version', 'created_at']) {
    assert.ok(!(banned in dto.body), '会话 DTO body 不得含 ' + banned);
  }
  assert.ok(!JSON.stringify(dto).includes(secret), '会话 DTO 不含哨兵正文（before/after 快照被剥离）');
  // 按对象历史投影是唯一可取历史明细的限域只读端口：同一 triple 在此可按对象取回行
  const rows = B.projectObjectHistoryRows([sessionTriple], 'cccccccc-cccc-4ccc-8ccc-cccccccccccc');
  assert.ok(rows.length === 1, '按对象历史端口返回该对象 1 行');
  assert.deepStrictEqual(rows[0].changed_fields, ['x'], '历史行经关联体取 changed_fields');
  // 非 UUID 入参 fail-closed（拒绝 body_id 通用取正文）
  expectCode(() => B.projectObjectHistoryRows([sessionTriple], 'body-id-not-uuid'), 'ERR_PAYLOAD');
  ok('门控纯函数/冻结谓词/会话 DTO 脱敏/按对象历史限域端口 导出与判定正确');

  // 1 inline 稳态正常写
  const dir1 = tmpDir();
  const shadow = buildShadowLib(dir1);
  assert.strictEqual(shadow.recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  const seed2 = B.buildCreateAction({ title: '第二条', description: 'd' });
  assert.doesNotThrow(() => shadow.appendEvent(seed2.event));
  shadow.flush();
  assert.ok(fs.existsSync(path.join(dir1, 'event-ledger.json')));
  ok('inline_with_validated_shadow：内联写正常，event-ledger 保留');

  // 2 triple 态：旧内联 appendEvent 被拒；commitDomain 走三层原生路由（对象+三层同成），
  //   不重建 event-ledger、不写内联 events、generation 恰好 +1
  const dir2 = tmpDir();
  const s0 = buildShadowLib(dir2);
  const genBefore = s0.getGeneration();
  makeTriple(dir2);
  const s = new B.JsonFileStorage(dir2);
  assert.strictEqual(s.recognizeLedgerMode().mode, 'triple_authoritative');
  assert.ok(!fs.existsSync(path.join(dir2, 'event-ledger.json')));
  const inlineBefore = s.getAllEvents().length; // cutover 后在线内联桶已迁出（=0）
  const ev = B.LedgerEventSchema.parse(makeRawEvent('archived', 'note', {}));
  expectCode(() => s.appendEvent(ev), 'ERR_LEDGER_STATE');
  // hardening P0-3：triple 下 commitDomain 不再被拒，而是原子写对象 + 三层事件
  const native = B.buildCreateAction({ title: 'triple 领域事务', description: 'd' });
  const triplesBefore = s.getEventTriples().length;
  const rcpt = s.commitDomain({
    command: 'CreateAction', upsertObjects: [native.object], appendEvents: [native.event],
  });
  assert.ok(rcpt, 'triple commitDomain 返回回执');
  assert.strictEqual(s.getAllEvents().length, inlineBefore, '不写在线内联 events 桶');
  assert.strictEqual(s.getEventTriples().length, triplesBefore + 1, '三层信封 +1');
  assert.ok(!fs.existsSync(path.join(dir2, 'event-ledger.json')), '不重建 event-ledger');
  assert.strictEqual(s.getGeneration(), genBefore + 1, '单事务 generation 恰好 +1');
  const sReload = new B.JsonFileStorage(dir2);
  assert.strictEqual(sReload.recognizeLedgerMode().mode, 'triple_authoritative', '重建仍 triple');
  assert.strictEqual(sReload.getAllObjects().some((o) => o.title === 'triple 领域事务'), true, '对象已落盘');
  assert.doesNotThrow(() => s.flush()); // flush 合法但不写 events 桶
  assert.ok(!fs.existsSync(path.join(dir2, 'event-ledger.json')), 'flush 不重建 event-ledger');
  ok('triple_authoritative：appendEvent 拒绝、commitDomain 走三层原子事务、flush 不重建内联桶');

  // 3 appendTriplesNative：成功追加三层，不建 event-ledger，seq 接续
  const add = B.LedgerEventSchema.parse({
    ...makeRawEvent('archived', 'note', {}),
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  });
  const head = s.getLedgerHead();
  const tr = B.projectLegacyEvent(add, { ledgerSeq: head.next_event_seq });
  const beforeEnvCount = s.getEventTriples().length;
  const rcp = s.appendTriplesNative([tr]);
  assert.ok(rcp);
  assert.ok(!fs.existsSync(path.join(dir2, 'event-ledger.json')), '原生写入不建 event-ledger');
  const s2 = new B.JsonFileStorage(dir2);
  assert.strictEqual(s2.recognizeLedgerMode().mode, 'triple_authoritative', '原生写入后仍是 triple');
  assert.strictEqual(s2.getEventTriples().length, beforeEnvCount + 1, '三层信封 +1');
  // seq 不接续必须拒绝
  const bad = B.projectLegacyEvent(
    B.LedgerEventSchema.parse({
      ...makeRawEvent('archived', 'note', {}),
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    }),
    { ledgerSeq: 999 },
  );
  expectCode(() => s2.appendTriplesNative([bad]), 'ERR_STORAGE_CORRUPT');
  // validated_shadow 下原生写入被拒
  const sh = new B.JsonFileStorage(dir1);
  expectCode(() => sh.appendTriplesNative([tr]), 'ERR_LEDGER_STATE');
  ok('appendTriplesNative 仅 triple 可用、seq 严格接续、不建 event-ledger、非 triple 拒绝');

  // 4 三后端 getIdempotencyKeys 端口齐备（memory/web 恒抛由静态门 S2 + vitest 覆盖；
  //    主 bundle 按设计不打包 memory/browser 后端）
  assert.ok(typeof s.getIdempotencyKeys === 'function');
  assert.ok(Array.isArray(s.getIdempotencyKeys()));
  ok('文件端 getIdempotencyKeys 可用；memory/web 原生写入恒抛由静态门与单测覆盖');

  // 5 hardening P0-4 / hardening-2 P0-3：activating 冻结态全局业务只读；forceReset 仅 recovery，
  //   activating 的干净放弃走 abortActivation（核对 prepared journal 的 activation_id）
  const dirF = tmpDir();
  buildShadowLib(dirF);
  // activating = 影子库仍为 inline/shadow 稳态 + prepared activation journal（激活事务进行中）
  const ACT_ID = '33333333-3333-4333-8333-333333333333';
  writeJson(path.join(dirF, 'activation-journal.json'), {
    version: 1, data: { phase: 'prepared', activation_id: ACT_ID },
  });
  const frozen = new B.JsonFileStorage(dirF);
  assert.strictEqual(frozen.recognizeLedgerMode().mode, 'activating');
  const frozenEv = B.LedgerEventSchema.parse(makeRawEvent('archived', 'note', {}));
  const frozenSeed = B.buildCreateAction({ title: '不应写入', description: 'd' });
  for (const [label, fn] of [
    ['appendEvent', () => frozen.appendEvent(frozenEv)],
    ['commitDomain', () => frozen.commitDomain({ command: 'X', upsertObjects: [frozenSeed.object], appendEvents: [frozenSeed.event] })],
    ['appendTriplesNative', () => frozen.appendTriplesNative([])],
    ['insertObject', () => frozen.insertObject(frozenSeed.object)],
    ['flush', () => frozen.flush()],
    ['clear', () => frozen.clear()],
  ]) {
    expectCode(fn, 'ERR_LEDGER_STATE');
  }
  assert.ok(!frozen.getAllObjects().some((o) => o.title === '不应写入'), '冻结态对象未落地');
  // hardening-2 P0-3：activating 不允许 forceResetAfterRecovery（只接受 recovery_required）
  expectCode(() => frozen.forceResetAfterRecovery(), 'ERR_LEDGER_STATE');
  // 错误 activation_id 的 abort 拒绝；正确 id 的 abort 移除 journal、数据保留、回到 shadow
  expectCode(() => frozen.abortActivation('wrong-id'), 'ERR_LEDGER_STATE');
  const keptCount = frozen.getAllObjects().length;
  const keptTriples = frozen.getEventTriples().length;
  assert.doesNotThrow(() => frozen.abortActivation(ACT_ID));
  assert.ok(!fs.existsSync(path.join(dirF, 'activation-journal.json')), 'abort 移除 prepared journal');
  assert.strictEqual(frozen.getAllObjects().length, keptCount, 'abort 不删业务数据');
  assert.strictEqual(frozen.getEventTriples().length, keptTriples, 'abort 不删三层');
  assert.strictEqual(frozen.recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  const afterAbort = new B.JsonFileStorage(dirF);
  assert.strictEqual(afterAbort.recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  ok('activating 冻结态业务写全拒、forceReset 拒绝、abortActivation 凭正确 id 干净放弃并保留数据');

  // 5b recovery_required：普通 clear 拒绝，专用 forceResetAfterRecovery 清空回 inline_only
  const dirR = tmpDir();
  buildShadowLib(dirR);
  const metaR = readJson(path.join(dirR, 'storage-meta.json'));
  metaR.data.ledger_mode = 'triple_authoritative'; // 故意不补全元组 → recovery_required
  writeJson(path.join(dirR, 'storage-meta.json'), metaR);
  const rec = new B.JsonFileStorage(dirR);
  assert.strictEqual(rec.recognizeLedgerMode().mode, 'recovery_required');
  expectCode(() => rec.clear(), 'ERR_LEDGER_STATE');
  // 健康库不能用 forceReset：用一个 shadow 库验证状态门
  const dirHealthy = tmpDir();
  buildShadowLib(dirHealthy);
  const healthy = new B.JsonFileStorage(dirHealthy);
  expectCode(() => healthy.forceResetAfterRecovery(), 'ERR_LEDGER_STATE');
  assert.doesNotThrow(() => rec.forceResetAfterRecovery());
  const afterReset = new B.JsonFileStorage(dirR);
  assert.strictEqual(afterReset.getAllObjects().length, 0);
  assert.strictEqual(afterReset.recognizeLedgerMode().mode, 'inline_only');
  ok('forceResetAfterRecovery 仅 recovery_required 可用：健康/activating 拒绝，recovery 可清回 inline_only');

  // 5c hardening-3 P0-2：triple 态普通 clear 一律 BLOCKED（不删永久信封、不归零序号、不降级）
  const dirC = tmpDir();
  const c0 = buildShadowLib(dirC);
  const genC = c0.getGeneration();
  makeTriple(dirC);
  const tc = new B.JsonFileStorage(dirC);
  assert.strictEqual(tc.recognizeLedgerMode().mode, 'triple_authoritative');
  assert.ok(tc.getAllObjects().length > 0);
  const headC = tc.getLedgerHead();
  const triplesC = tc.getEventTriples().length;
  assert.ok(triplesC > 0);
  expectCode(() => tc.clear(), 'ERR_CAPABILITY_NOT_READY');
  // 同实例：对象/三层/generation/账本头全部不变
  assert.ok(tc.getAllObjects().length > 0, 'BLOCKED 后对象未清空');
  assert.strictEqual(tc.getEventTriples().length, triplesC, 'BLOCKED 后永久信封未删');
  assert.strictEqual(tc.getGeneration(), genC, 'BLOCKED 后 generation 未归零');
  assert.deepStrictEqual(tc.getLedgerHead(), headC, 'BLOCKED 后账本头不变');
  assert.strictEqual(tc.recognizeLedgerMode().mode, 'triple_authoritative');
  // 重建：仍是原 triple 库
  const tcReload = new B.JsonFileStorage(dirC);
  assert.strictEqual(tcReload.recognizeLedgerMode().mode, 'triple_authoritative');
  assert.strictEqual(tcReload.getEventTriples().length, triplesC);
  assert.deepStrictEqual(tcReload.getLedgerHead(), headC);
  ok('triple 普通 clear 被 ERR_CAPABILITY_NOT_READY 阻断：永久信封/序号/激活元组全部保留');

  // 5c-b hardening-3 P0-1：主进程权威便携导出 → 空库重导入回环（renderer 只落盘，不在本地导）
  const dirExp = tmpDir();
  const expStore = new B.JsonFileStorage(dirExp);
  const expSeed = B.buildCreateAction({ title: '导出回环', description: 'd' });
  expStore.commitDomain({ command: 'CreateAction', upsertObjects: [expSeed.object], appendEvents: [expSeed.event] });
  expStore.flush();
  const envBefore = expStore.getEventTriples().length;
  const portable = new B.Kernel({ storage: new B.JsonFileStorage(dirExp) }).exportAll({ mode: 'portable' });
  assert.strictEqual(portable.schema_version, 4);
  assert.strictEqual(portable.export_mode, 'portable');
  assert.strictEqual(portable.event_triples.envelopes.length, envBefore, '导出包信封数=快照时三层数');
  assert.strictEqual(portable.event_triples.bodies.length, 0, 'portable 不携带 present 内容体');
  const dirImp = tmpDir();
  const impStore = new B.JsonFileStorage(dirImp);
  const impSummary = new B.Kernel({ storage: impStore }).importFromExport(portable);
  assert.strictEqual(impSummary.event_parse_failures, 0, 'portable 缺正文不是 parse failure');
  assert.strictEqual(impSummary.content_body_omitted, envBefore, '缺正文计为 omitted_by_export');
  assert.strictEqual(impStore.getEventTriples().length, envBefore, '信封+关联全部恢复');
  impStore.flush();
  const impReload = new B.JsonFileStorage(dirImp); // 销毁重建可加载（不判坏）
  assert.strictEqual(impReload.getEventTriples().length, envBefore);
  // 同源包第二次导入幂等
  const second = new B.Kernel({ storage: impReload }).importFromExport(portable);
  assert.deepStrictEqual(second.object_conflicts, []);
  assert.strictEqual(second.objects_inserted, 0);
  assert.strictEqual(impReload.getEventTriples().length, envBefore, '重放不重复落地');
  ok('主进程权威 portable 导出→空库重导入：信封/关联闭合、正文 omitted、重建可加载、同源重放幂等');

  // 5d hardening-2 P1：triple commitDomain 两条不同事件复用同一幂等键 → 冲突零推进
  const dirI = tmpDir();
  buildShadowLib(dirI);
  makeTriple(dirI);
  const ti = new B.JsonFileStorage(dirI);
  const genI = ti.getGeneration();
  const triplesI = ti.getEventTriples().length;
  const ie1 = B.LedgerEventSchema.parse({
    ...makeRawEvent('updated', 'note', { before: { t: 1 }, after: { t: 2 }, changed_fields: ['t'] }),
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', idempotency_key: 'idem-verify-shared',
  });
  const ie2 = B.LedgerEventSchema.parse({
    ...makeRawEvent('updated', 'note', { before: { t: 2 }, after: { t: 3 }, changed_fields: ['t'] }),
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', idempotency_key: 'idem-verify-shared',
  });
  expectCode(
    () => ti.commitDomain({ command: 'UpdateNote', appendEvents: [ie1, ie2] }),
    'ERR_IDEMPOTENCY_CONFLICT',
  );
  assert.strictEqual(ti.getGeneration(), genI, '冲突不推进 generation');
  assert.strictEqual(ti.getEventTriples().length, triplesI, '冲突不增三层');
  const tiReload = new B.JsonFileStorage(dirI);
  assert.strictEqual(tiReload.getGeneration(), genI);
  assert.strictEqual(tiReload.getEventTriples().length, triplesI);
  ok('事件幂等键跨事件复用被 ERR_IDEMPOTENCY_CONFLICT 拒绝，同实例/重建均零推进');

  // 5e hardening-4 P0-A：FileTransaction 恶意 journal/deleteFiles 零修改拒绝（首个 FS 写之前 fail-closed）
  {
    const crypto = require('crypto');
    const snapshotDir = (d) => {
      const out = {};
      (function walk(rel) {
        const abs = path.join(d, rel);
        for (const name of fs.readdirSync(abs)) {
          const r = rel ? path.join(rel, name) : name;
          const a = path.join(abs, name);
          if (fs.statSync(a).isDirectory()) walk(r);
          else out[r.split(path.sep).join('/')] = crypto.createHash('sha256').update(fs.readFileSync(a)).digest('hex');
        }
      })('');
      return out;
    };
    const dirT = tmpDir();
    writeJson(path.join(dirT, 'raw-materials.json'), { version: 2, data: { sentinel: true } });
    const assertRunNoChange = (label, fn) => {
      const before = snapshotDir(dirT);
      expectCode(fn, 'ERR_STORAGE_CORRUPT');
      assert.deepStrictEqual(snapshotDir(dirT), before, label + ' 必须零修改');
      assert.ok(!fs.existsSync(path.join(dirT, 'txn')), label + ' 不得创建 txn 目录');
    };
    const ft = () => new B.FileTransaction(dirT);
    assertRunNoChange('写目标含 ../', () => ft().run({ '../evil.json': 'x' }, 'tx1'));
    assertRunNoChange('写目标为绝对路径', () => ft().run({ [path.join(dirT, 'evil.json')]: 'x' }, 'tx2'));
    assertRunNoChange('伪 txid（含路径分隔）', () => ft().run({ 'storage-meta.json': 'x' }, 'a/b'));
    assertRunNoChange('非白名单删除目标', () => ft().run({}, 'tx3', ['raw-materials.json']));
    assertRunNoChange('删除目标重复', () => ft().run({}, 'tx4', ['activation-journal.json', 'activation-journal.json']));
    assertRunNoChange('同一文件既写又删', () => ft().run({ 'activation-journal.json': 'x' }, 'tx5', ['activation-journal.json']));
    assertRunNoChange('写内容非字符串', () => ft().run({ 'storage-meta.json': 123 }, 'tx6'));
    // recover：坏 journal fail-closed，且绝不删除/改写坏 journal、不动其他文件
    const validSha = 'sha256:' + crypto.createHash('sha256').update('x').digest('hex');
    const badJournals = [
      ['外层未知字段', 'b1.journal.json', { txid: 'b1', state: 'prepared', targets: [], created_at: 't', updated_at: 't', extra: 1 }],
      ['target 未知字段', 'b2.journal.json', { txid: 'b2', state: 'committing', targets: [{ file: 'storage-meta.json', sha: validSha, extra: 1 }], created_at: 't', updated_at: 't' }],
      ['非法 state', 'b3.journal.json', { txid: 'b3', state: 'finished', targets: [], created_at: 't', updated_at: 't' }],
      ['非法 txid', 'b4.journal.json', { txid: 'a/b', state: 'prepared', targets: [], created_at: 't', updated_at: 't' }],
      ['非法 sha', 'b5.journal.json', { txid: 'b5', state: 'committing', targets: [{ file: 'storage-meta.json', sha: 'not-a-sha' }], created_at: 't', updated_at: 't' }],
      ['非白名单 sha=null 删除', 'b6.journal.json', { txid: 'b6', state: 'committing', targets: [{ file: 'raw-materials.json', sha: null }], created_at: 't', updated_at: 't' }],
      ['文件名与 txid 不一致', 'wrong-name.journal.json', { txid: 'b7', state: 'prepared', targets: [], created_at: 't', updated_at: 't' }],
      ['target 重复', 'b8.journal.json', { txid: 'b8', state: 'committing', targets: [{ file: 'storage-meta.json', sha: validSha }, { file: 'storage-meta.json', sha: validSha }], created_at: 't', updated_at: 't' }],
    ];
    for (const [label, jname, jobj] of badJournals) {
      const txnDir = path.join(dirT, 'txn');
      fs.rmSync(txnDir, { recursive: true, force: true });
      fs.mkdirSync(txnDir, { recursive: true });
      const jpath = path.join(txnDir, jname);
      fs.writeFileSync(jpath, JSON.stringify(jobj, null, 2));
      const before = snapshotDir(dirT);
      expectCode(() => B.FileTransaction.recover(dirT), 'ERR_STORAGE_CORRUPT');
      assert.deepStrictEqual(snapshotDir(dirT), before, label + ' recover 必须零修改');
      assert.ok(fs.existsSync(jpath), label + ' 坏 journal 不得被删除');
    }
    fs.rmSync(path.join(dirT, 'txn'), { recursive: true, force: true });
    // 合法写删仍可成功（白名单未被误伤）
    assert.doesNotThrow(() => new B.FileTransaction(dirT).run({ 'view-cache.json': JSON.stringify({ version: 2, data: {} }) }, 'ok1'));
    assert.ok(fs.existsSync(path.join(dirT, 'view-cache.json')), '合法写成功');
    assert.ok(!fs.existsSync(path.join(dirT, 'txn')), '合法事务收敛后清理 txn');
    ok('hardening-4 P0-A：恶意 journal/deleteFiles（../、绝对路径、伪 txid、重复、未知字段、非法 sha、非白名单 sha=null）全部零修改拒绝，合法事务不受影响');
  }

  // 5f hardening-4 P0-B：triple_authoritative 主进程导出走三层原生领域事务（只 +1 无关联信封，不建 event-ledger）
  {
    const dirX = tmpDir();
    buildShadowLib(dirX);
    makeTriple(dirX);
    const sx = new B.JsonFileStorage(dirX);
    assert.strictEqual(sx.recognizeLedgerMode().mode, 'triple_authoritative');
    const triplesBefore = sx.getEventTriples().length;
    const genBefore = sx.getGeneration();
    const headBefore = sx.getLedgerHead().next_event_seq;
    assert.ok(!fs.existsSync(path.join(dirX, 'event-ledger.json')));
    const pkgX = new B.Kernel({ storage: sx }).exportAll({ mode: 'portable' });
    assert.strictEqual(sx.getEventTriples().length, triplesBefore + 1, '导出恰好 +1 三层信封');
    assert.strictEqual(sx.getGeneration(), genBefore + 1, '导出单事务 generation +1');
    assert.strictEqual(sx.getLedgerHead().next_event_seq, headBefore + 1, 'seq +1');
    assert.ok(!fs.existsSync(path.join(dirX, 'event-ledger.json')), '导出绝不重建 event-ledger');
    assert.strictEqual(sx.getAllEvents().length, 0, '内联事件仍为空');
    const lastEnv = sx.getEventTriples()[sx.getEventTriples().length - 1].envelope;
    assert.strictEqual(lastEnv.has_link_body, false, 'exported 为无关联信封');
    assert.strictEqual(lastEnv.event_type_family, 'export');
    assert.strictEqual(pkgX.event_triples.envelopes.length, triplesBefore, '导出包是导出前快照，不含 exported 自身');
    const sxReload = new B.JsonFileStorage(dirX);
    assert.strictEqual(sxReload.recognizeLedgerMode().mode, 'triple_authoritative', '重建仍 triple');
    assert.strictEqual(sxReload.getEventTriples().length, triplesBefore + 1, '重建后 +1 在位');
    // 导出包可空库重导入
    const dirEmpty = tmpDir();
    const imp = new B.Kernel({ storage: new B.JsonFileStorage(dirEmpty) }).importFromExport(pkgX);
    assert.strictEqual(imp.event_parse_failures, 0);
    assert.deepStrictEqual(imp.object_conflicts, []);
    ok('hardening-4 P0-B：triple 便携导出只新增一条原生三层 exported 信封、不建 event-ledger，包可空库重导入、重建闭合');
  }

  // 5g hardening-4 P0-C：recovery reset 故障注入前预填 view cache/reminder，失败后同实例与销毁重建逐桶不变
  {
    const dirV = tmpDir();
    buildShadowLib(dirV);
    // 预置磁盘缓存/reminder
    writeJson(path.join(dirV, 'view-cache.json'), { version: 2, data: { dash: { kept: true } } });
    writeJson(path.join(dirV, 'reminder-state.json'), { version: 2, data: { dismissed: ['r1'] } });
    // 制造 recovery_required（triple 声明但不补全元组）
    const metaV = readJson(path.join(dirV, 'storage-meta.json'));
    metaV.data.ledger_mode = 'triple_authoritative';
    writeJson(path.join(dirV, 'storage-meta.json'), metaV);
    const sv = new B.JsonFileStorage(dirV);
    assert.strictEqual(sv.recognizeLedgerMode().mode, 'recovery_required');
    sv.setViewCache('inmem', { hello: 1 }); // 仅内存缓存项
    assert.deepStrictEqual(sv.getViewCache('dash'), { kept: true });
    const objBefore = sv.getAllObjects().length;
    const tripleBefore = sv.getEventTriples().length;
    const headBefore = sv.getLedgerHead();
    const crypto = require('crypto');
    const hashDir = (d) => {
      const out = {};
      for (const name of fs.readdirSync(d)) {
        if (fs.statSync(path.join(d, name)).isDirectory()) continue;
        out[name] = crypto.createHash('sha256').update(fs.readFileSync(path.join(d, name))).digest('hex');
      }
      return out;
    };
    const beforeFiles = hashDir(dirV);
    const txn = sv.txn;
    const origRun = txn.run.bind(txn);
    txn.run = () => { throw new B.StorageError('ERR_WRITE_FAILED', 'injected io failure'); };
    expectCode(() => sv.forceResetAfterRecovery(), 'ERR_WRITE_FAILED');
    txn.run = origRun;
    // 同实例：缓存（磁盘项+内存项）、reminder、对象、三层、账本头全不变
    assert.deepStrictEqual(sv.getViewCache('dash'), { kept: true }, '故障后磁盘缓存项保留');
    assert.deepStrictEqual(sv.getViewCache('inmem'), { hello: 1 }, '故障后内存缓存项保留');
    assert.deepStrictEqual(sv.getReminderState(), { dismissed: ['r1'] }, '故障后 reminder 保留');
    assert.strictEqual(sv.getAllObjects().length, objBefore, '故障后对象不变');
    assert.strictEqual(sv.getEventTriples().length, tripleBefore, '故障后三层不变');
    assert.deepStrictEqual(sv.getLedgerHead(), headBefore, '故障后账本头不变');
    assert.deepStrictEqual(hashDir(dirV), beforeFiles, '故障后磁盘逐文件不变');
    // 销毁重建：仍是 recovery_required，缓存/reminder/数据完好
    const sv2 = new B.JsonFileStorage(dirV);
    assert.strictEqual(sv2.recognizeLedgerMode().mode, 'recovery_required');
    assert.deepStrictEqual(sv2.getViewCache('dash'), { kept: true });
    assert.deepStrictEqual(sv2.getReminderState(), { dismissed: ['r1'] });
    assert.strictEqual(sv2.getAllObjects().length, objBefore);
    assert.strictEqual(sv2.getEventTriples().length, tripleBefore);
    ok('hardening-4 P0-C：recovery reset 故障前预填 view cache/reminder，注入失败后同实例与销毁重建逐桶不变');
  }

  // ── 静态门 ──
  const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
  const jf = read('packages/kernel/src/storage/json-file-storage.ts');
  const ms = read('packages/kernel/src/storage/memory-storage.ts');
  const bs = read('apps/web/src/lib/browser-storage.ts');
  const entry = read('scripts/kernel-main-entry.ts');
  const main = read('electron/main.cjs');
  const preload = read('electron/preload.cjs');

  // S1 三后端写门控落点：appendEvent 走内联门；commitDomain 走业务门 + 模式路由
  assert.ok(/appendEvent\([\s\S]{0,400}?assertInlineWritable\(\)/.test(jf), 'json appendEvent 门控');
  assert.ok(/commitDomain\(req[\s\S]{0,700}?assertBusinessWritable\(\)/.test(jf), 'json commitDomain 业务门控');
  assert.ok(/assertInlineWritable\(\)/.test(ms), 'memory 内联门控');
  assert.ok(/assertBusinessWritable\(\)/.test(ms), 'memory 业务门控');
  assert.ok(/assertInlineWritable\(\)/.test(bs), 'browser 内联门控');
  assert.ok(/assertBusinessWritable\(\)/.test(bs), 'browser 业务门控');
  ok('静态 S1：appendEvent 内联门 + commitDomain/各写端口业务门，三后端齐备');

  // S2 文件端原生写入只提交四桶，绝不含 events（允许第二参 work view）；memory/web 恒抛。
  // 只截取 appendTriplesNative 方法体（避免把文件后部 forceReset 的 events 桶误算进来）
  const nativeStart = jf.indexOf('appendTriplesNative(triples: EventTriple[])');
  assert.ok(nativeStart >= 0, '定位 appendTriplesNative 方法');
  const nativeBlock = jf.slice(nativeStart, nativeStart + 4500);
  assert.ok(/commitBuckets\(\['meta', 'envelopes', 'links', 'bodies'\]/.test(nativeBlock),
    '文件端原生写入只落 meta/envelopes/links/bodies');
  assert.ok(!/commitBuckets\([^)]*'events'[^)]*\)/.test(nativeBlock), '原生写入绝不落 events 桶');
  const memNative = ms.slice(ms.indexOf('appendTriplesNative'));
  const webNative = bs.slice(bs.indexOf('appendTriplesNative'));
  assert.ok(/throw new StorageError\('ERR_LEDGER_STATE'/.test(memNative), 'memory 原生写入恒抛');
  assert.ok(/throw new StorageError\('ERR_LEDGER_STATE'/.test(webNative), 'web 原生写入恒抛');
  ok('静态 S2：appendTriplesNative 文件端只落四桶、memory/web 恒抛');

  // S3 原生写入严格 Schema 复校验 + 闭合校验
  assert.ok(/MinimalEventEnvelopeSchema\.parse/.test(nativeBlock));
  assert.ok(/EventLinkBodySchema\.parse/.test(nativeBlock));
  assert.ok(/EventBodySchema\.parse/.test(nativeBlock));
  assert.ok(/validateTripleConsistency/.test(nativeBlock));
  ok('静态 S3：原生写入对三层逐一严格 Schema 复校验并做闭合校验');

  // S4 buildMeta / browser metaValue 透传激活字段，不硬编码清空 null。
  // 负向断言只作用于 buildMeta 方法体（forceResetAfterRecovery 的 emptyMeta 刻意把激活字段置 null，
  // 属于恢复重置语义，不在此约束内）。
  const buildMetaStart = jf.indexOf('private buildMeta(');
  assert.ok(buildMetaStart >= 0, '定位 buildMeta 定义');
  const buildMetaBlock = jf.slice(buildMetaStart, buildMetaStart + 1200);
  assert.ok(/activation_generation_exclusive: a\.activation_generation_exclusive/.test(buildMetaBlock),
    'buildMeta 透传 activation_generation_exclusive');
  assert.ok(!/dual_body_activation_generation:\s*null/.test(buildMetaBlock), 'buildMeta 不再硬清空 dual_body_*');
  assert.ok(/activation_id/.test(bs), 'browser meta 透传激活字段');
  ok('静态 S4：buildMeta/metaValue 透传激活元组，普通 flush 不抹激活代');

  // S5 kernel-main-entry 导出门控函数 + 会话/历史投影
  for (const fn of [
    'INLINE_WRITABLE_MODES', 'TRIPLE_NATIVE_WRITABLE_MODES',
    'isInlineWritableMode', 'isTripleNativeWritableMode', 'inlineWriteBlockCode',
    'BUSINESS_WRITABLE_MODES', 'FROZEN_LEDGER_MODES',
    'isBusinessWritableMode', 'isFrozenLedgerMode', 'businessWriteBlockCode',
    'projectBodyForSession', 'projectLinkForSession', 'projectTripleForSession', 'projectTriplesForSession',
    'projectObjectHistoryRows', 'OBJECT_HISTORY_REASON_MAX_LEN',
  ]) {
    assert.ok(entry.includes(fn), 'entry 导出 ' + fn);
  }
  assert.ok(!entry.includes('projectBodyPayloadForSession'), 'entry 不再导出旧整 payload 投影');
  ok('静态 S5：kernel-main-entry 导出门控谓词与会话 DTO/按对象历史投影');

  // S6 main.cjs session 投影只下发三层 + 候选，且三层经 projectTriplesForSession 脱敏（无 present 正文快照）
  const sessIdx = main.indexOf('gp:data:session');
  assert.ok(sessIdx >= 0);
  const sessBlock = main.slice(sessIdx, sessIdx + 2000);
  assert.ok(/event_triples/.test(sessBlock), 'session 下发 event_triples');
  assert.ok(/proposal_records/.test(sessBlock), 'session 下发 proposal_records');
  assert.ok(/projectTriplesForSession/.test(sessBlock), 'session 三层经主进程白名单脱敏投影');
  assert.ok(!/events:\s*[a-zA-Z_$.]*getAllEvents/.test(sessBlock), 'session 不再下发完整内联 events');
  ok('静态 S6：gp:data:session 经 projectTriplesForSession 脱敏，只下发 objects/event_triples/proposal_records');

  // S7 preload 不暴露三层写入/识别/幂等内部端口；只新增只读 objectHistory（invoke，无 send 写通道）
  assert.ok(!/appendTriplesNative|recognizeLedgerMode|getIdempotencyKeys/.test(preload),
    'preload 不暴露三层写入/识别/幂等内部端口');
  assert.ok(/objectHistory:\s*\(/.test(preload), 'preload 暴露只读 objectHistory 桥');
  assert.ok(/ipcRenderer\.invoke\('gp:data:object-history'/.test(preload), 'objectHistory 走只读 invoke');
  assert.ok(!/ipcRenderer\.send\('gp:data:object-history'/.test(preload), 'objectHistory 不得有 send 写通道');
  // hardening-3：便携导出也是只读 invoke 桥（主进程生成包，renderer 只落盘），无 send 写通道
  assert.ok(/exportPortable:\s*\(\)/.test(preload), 'preload 暴露只读 exportPortable 桥');
  assert.ok(/ipcRenderer\.invoke\('gp:data:export-portable'/.test(preload), 'exportPortable 走只读 invoke');
  assert.ok(!/ipcRenderer\.send\('gp:data:export-portable'/.test(preload), 'exportPortable 不得有 send 写通道');
  ok('静态 S7：preload 无内部写端口，仅新增只读 objectHistory/exportPortable 桥');

  // S8 triple 业务事实源不再用 getAllEvents（白名单：存储实现自身、迁移、测试、显式归档）
  const kernelSrc = read('packages/kernel/src/kernel.ts');
  // rebuildProposals 的 getAllEvents 必须被 inlineEventFallbackAllowed 门保护
  const rebuild = kernelSrc.slice(kernelSrc.indexOf('private rebuildProposals'));
  assert.ok(/inlineEventFallbackAllowed\(\)/.test(rebuild), 'rebuildProposals 回退扫事件受模式门控');
  // exportAll 的 getAllEvents 回退同样受门控
  const exportBlock = kernelSrc.slice(kernelSrc.indexOf('exportAll('));
  assert.ok(/inlineEventFallbackAllowed\(\)/.test(exportBlock), 'exportAll 回退投影受模式门控');
  ok('静态 S8：Kernel 内 getAllEvents 回退路径全部受 inlineEventFallbackAllowed 门控');

  // S9 hardening P0-4：冻结态全局只读——三后端公开写端口挂业务门；持久后端 clear/forceReset 分离
  for (const [name, src, minGates] of [['json-file', jf, 8], ['memory', ms, 6], ['browser', bs, 8]]) {
    const gateCount = (src.match(/assertBusinessWritable\(\)/g) || []).length;
    assert.ok(gateCount >= minGates, name + ' 写端口挂 assertBusinessWritable（实得 ' + gateCount + '，需≥' + minGates + '）');
    // 普通 clear 必须过业务门（不允许借清空绕过冻结）
    const clearBlock = src.slice(src.indexOf('clear()'));
    assert.ok(/clear\(\)[\s\S]{0,240}?assertBusinessWritable\(\)/.test(clearBlock),
      name + ' 普通 clear 挂业务门');
  }
  for (const [name, src] of [['json-file', jf], ['browser', bs]]) {
    assert.ok(/forceResetAfterRecovery/.test(src), name + ' 持久后端提供专用 forceResetAfterRecovery 逃生');
  }
  ok('静态 S9：三后端冻结态写端口全局挂业务门，持久后端 clear/forceResetAfterRecovery 分离');

  // S10 hardening-2 P0-1：会话 DTO 为独立严格 Schema（无 payload/content_sha256/body_id），
  //   reason 改走按对象限域只读历史端口 projectObjectHistoryRows（长度封顶 + 非 UUID fail-closed）
  const layers = read('packages/kernel/src/schema/event-layers.ts');
  assert.ok(/SessionEventBodyDTOSchema[\s\S]{0,400}?\.strict\(\)/.test(layers), 'SessionEventBodyDTO 为 strict Schema');
  assert.ok(/export function projectTripleForSession/.test(layers), 'projectTripleForSession 存在');
  assert.ok(/export function projectObjectHistoryRows/.test(layers), 'projectObjectHistoryRows 存在');
  assert.ok(/OBJECT_HISTORY_REASON_MAX_LEN\s*=\s*280/.test(layers), 'reason 长度封顶 280');
  // 会话 DTO 投影函数体内不得把 payload/content_sha256/body_id 带回 DTO
  const sessFn = layers.slice(layers.indexOf('function projectBodyForSession'), layers.indexOf('function projectBodyForSession') + 900);
  assert.ok(!/content_sha256|body_id|source_schema_version/.test(sessFn), '会话 body 投影不回传哈希/定位符/源版本');
  assert.ok(!/projectBodyPayloadForSession|SESSION_BODY_DISPLAY_KEYS/.test(layers), '旧整 payload 白名单投影已彻底移除');
  ok('静态 S10：会话 DTO strict 且剥离正文/哈希，reason 仅经按对象历史限域端口读取');

  // S11 hardening-3 P0-2/P0-3 静态门：triple clear BLOCKED / forceReset 仅 recovery 且单事务 / abort 仅 activating / 幂等守卫
  // triple clear 必须抛 ERR_CAPABILITY_NOT_READY，且不得再存在已删除的 resetBusinessStateKeepActivation
  const clearBlockJf = jf.slice(jf.indexOf('clear(): void'), jf.indexOf('clear(): void') + 900);
  assert.ok(/ERR_CAPABILITY_NOT_READY/.test(clearBlockJf), 'json triple clear 抛 ERR_CAPABILITY_NOT_READY');
  assert.ok(/triple_authoritative/.test(clearBlockJf), 'json clear 区分 triple 分支');
  assert.ok(!/resetBusinessStateKeepActivation/.test(jf), 'resetBusinessStateKeepActivation 必须已彻底删除');
  // forceResetAfterRecovery 状态门：仅 recovery_required，且清空走 cloneWorkView + 单 FileTransaction（含删除 journal）
  const frBlock = jf.slice(jf.indexOf('forceResetAfterRecovery(): void'), jf.indexOf('forceResetAfterRecovery(): void') + 2800);
  assert.ok(/mode !== 'recovery_required'/.test(frBlock), 'json forceReset 仅 recovery_required');
  assert.ok(/ERR_LEDGER_STATE/.test(frBlock), 'json forceReset 状态门抛 ERR_LEDGER_STATE');
  assert.ok(/cloneWorkView\(\)/.test(frBlock), 'forceReset 在克隆工作视图上清空（失败零污染）');
  assert.ok(/ACTIVATION_JOURNAL_FILE/.test(frBlock), 'journal 删除纳入同一恢复事务');
  // FileTransaction.run 支持删除清单（第三参 deleteFiles，sha=null 提交点 unlink）
  const txnSrc = read('packages/kernel/src/storage/transaction.ts');
  assert.ok(/run\(fileTexts: Record<string, string>, txid: string, deleteFiles: string\[\] = \[\]\)/.test(txnSrc),
    'FileTransaction.run 第三参 deleteFiles');
  assert.ok(/sha: string \| null/.test(txnSrc), 'JournalTarget.sha 允许 null（删除目标）');
  const frBlockWeb = bs.slice(bs.indexOf('forceResetAfterRecovery(): void'), bs.indexOf('forceResetAfterRecovery(): void') + 700);
  assert.ok(/mode === 'recovery_required'|recognizeFailed/.test(frBlockWeb), 'browser forceReset 仅 recovery/识别失败');
  // abortActivation：两持久后端都有，且核对 phase=prepared + activation_id
  for (const [name, src] of [['json', jf], ['browser', bs]]) {
    const ab = src.slice(src.indexOf('abortActivation('));
    assert.ok(/!== 'activating'/.test(ab), name + ' abort 仅 activating');
    assert.ok(/phase === 'committed'/.test(ab), name + ' abort 拒绝 committed');
    assert.ok(/phase !== 'prepared'/.test(ab), name + ' abort 要求 prepared');
    assert.ok(/activation_id !== activationId/.test(ab), name + ' abort 核对 activation_id');
  }
  // P1：commitDomain 事件循环用 claimEventIdemKey 守卫，不直接静默 set
  assert.ok(/claimEventIdemKey/.test(jf), 'json commitDomain 幂等索引守卫');
  assert.ok(/claimEventIdemKey/.test(bs), 'browser commitDomain 幂等索引守卫');
  ok('静态 S11：triple clear 保激活、forceReset 仅 recovery、abort 仅 activating 且核对身份、幂等索引守卫齐备');

  // S12 hardening-2 P0-1：main.cjs 新增只读 gp:data:object-history（isTrustedSender 门 + UUID 校验），无写通道
  const histIdx = main.indexOf("ipcMain.handle('gp:data:object-history'");
  assert.ok(histIdx >= 0, 'main.cjs 注册 object-history handler');
  const histBlock = main.slice(histIdx, histIdx + 1400);
  assert.ok(/isTrustedSender/.test(histBlock), 'object-history 过 isTrustedSender');
  assert.ok(/projectObjectHistoryRows/.test(histBlock), 'object-history 经限域投影');
  assert.ok(/0-9a-f/.test(histBlock), 'object-history 校验对象 UUID');
  assert.ok(!/handle\('gp:data:object-history'[\s\S]{0,200}?(writeFile|rmSync|unlinkSync|commitDomain)/.test(histBlock),
    'object-history 只读、无任何写操作');
  ok('静态 S12：gp:data:object-history 为只读限域端口（可信发送方 + UUID 校验），无写通道');

  // S13 hardening-3 P0-1/P1：主进程权威便携导出 IPC + 会话关联 DTO 裁剪 + MainProcessAdapter 无伪三层
  const expIdx = main.indexOf("ipcMain.handle('gp:data:export-portable'");
  assert.ok(expIdx >= 0, 'main.cjs 注册 export-portable handler');
  const expBlock = main.slice(expIdx, expIdx + 1200);
  assert.ok(/isTrustedSender/.test(expBlock), 'export-portable 过 isTrustedSender');
  assert.ok(/new bundle\.Kernel\(\{ storage: store \}\)/.test(expBlock), '导出在主进程对权威存储构造 Kernel');
  assert.ok(/mode: 'portable'/.test(expBlock), '公共通道强制 portable（不暴露 full_audit）');
  assert.ok(/enqueue\(/.test(expBlock), 'exported 事件经 enqueue 串行领域写');
  assert.ok(!/exportAll\(\{\s*mode:\s*'full_audit'\s*\}\)/.test(expBlock), '公共导出 IPC 不调用 full_audit 导出');
  // SessionEventLinkDTO 为 strict Schema，且 projectLinkForSession 剥离治理关系
  assert.ok(/SessionEventLinkDTOSchema[\s\S]{0,600}?\.strict\(\)/.test(layers), 'SessionEventLinkDTO 为 strict Schema');
  assert.ok(/export function projectLinkForSession/.test(layers), 'projectLinkForSession 存在');
  const linkDtoFn = layers.slice(layers.indexOf('function projectLinkForSession'), layers.indexOf('function projectLinkForSession') + 1400);
  for (const banned of ['subject_ref', 'scope_ref', 'decision', 'data_categories', 'classification_reason', 'governance_kind']) {
    assert.ok(!linkDtoFn.includes(banned), 'projectLinkForSession 函数体不回传治理关系 ' + banned);
  }
  // MainProcessAdapter 刻意不实现 getEventTriples（不得把会话 DTO 强转回完整三层）
  const mp = read('apps/web/src/lib/mp-storage.ts');
  assert.ok(!/getEventTriples(ByObject)?\s*\([^)]*\)\s*[:{]/.test(mp), 'MainProcessAdapter 不再定义伪 getEventTriples 方法');
  assert.ok(!/as unknown as EventTriple/.test(mp), 'MainProcessAdapter 不再强转 EventTriple');
  assert.ok(/getSessionEventViews\s*\(/.test(mp), 'MainProcessAdapter 只提供会话视图端口');
  // AppearancePanel file 模式导出走 IPC
  const appear = read('apps/web/src/components/AppearancePanel.tsx');
  assert.ok(/exportPortable/.test(appear), 'AppearancePanel file 模式走主进程导出 IPC');
  ok('静态 S13：主进程权威 portable 导出 IPC、会话关联 DTO 裁剪治理关系、renderer 无伪三层强转');

  console.log('\nD3a-3-2 ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });

function makeRawEvent(eventType, objectType, payload) {
  return {
    id: require('crypto').randomUUID(),
    event_type: eventType,
    object_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    timestamp: '2026-09-13T08:00:00.000Z',
    actor: 'user',
    source: 'user',
    object_type: objectType,
    payload,
  };
}
