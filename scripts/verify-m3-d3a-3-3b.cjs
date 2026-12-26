'use strict';
/**
 * M3·D3a-3-3B 端到端验证：B 类既有三层影子的离线校验、原样晋升与缺失补建（只准备、不激活）。
 * 覆盖设计 v0.2.1 §5.2/§9：
 *   1) 真实 JsonFileStorage 经 commitDomain 落 inline_with_validated_shadow；离线 reader 全 promote、
 *      既有身份零改动；规划前后源目录逐字节不变；重开仍是 validated_shadow（不激活、无 journal/激活元组）。
 *   2) 制造"尾部影子缺失"（模拟崩溃半影子）：promote 既有、backfill 缺失，身份=RFC v5(activation_id:legacy_id)；
 *      backfill 只写独立 staging（envelopes/links/bodies + 无语义正文 plan 清单），两次物化逐字节确定。
 *   3) 篡改正文并同步重算 content_sha256 → plan ok:false shadow_conflict；孤儿信封 → orphan_shadow；
 *      纯内联库（无影子）→ no_existing_shadow；三桶残缺 → reader fail-closed 抛错。
 *   4) staging 不得等于/位于源目录内；规划阻断时不写 staging。
 * 纯 node，不触网不起 Electron，文件只在 os.tmpdir。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const crypto = require('crypto');
const B = require('../electron/vendor/kernel-main.cjs');
const Reader = require('../electron/lib/migration/offline-shadow-reader.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function expectFailure(plan, code) {
  assert.strictEqual(plan.ok, false, '应 ok:false');
  assert.ok(plan.blocking.some((x) => x.reason_code === code), '应含原因码 ' + code + '，实际 ' + JSON.stringify(plan.blocking.map((x) => x.reason_code)));
}
function expectThrow(fn, code) {
  try { fn(); } catch (e) {
    if (code && e.code !== code) throw new Error(`期望 ${code}，得到 ${e.code || e.message}`);
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
const mkTmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a33b-'));
const sha = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
function snapshotDir(dir) {
  const out = {};
  (function walk(d, rel) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const r = rel ? rel + '/' + e.name : e.name;
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p, r); else out[r] = crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
    }
  })(dir, '');
  return out;
}
const readWrap = (dir, f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).data;
const writeWrap = (dir, f, data) => fs.writeFileSync(path.join(dir, f), JSON.stringify({ version: 2, data }, null, 2));

function commitAction(store, title, key) {
  const b = B.buildCreateAction({ title });
  b.event.idempotency_key = key + ':0';
  const r = store.commitDomain({
    command: 'CreateAction', idempotencyKey: key,
    fingerprint: B.checksumOf({ title }),
    upsertObjects: [b.object], appendEvents: [b.event],
  });
  assert.ok(r.receipt.ok, 'commit ' + title + ' ok');
  return { object: b.object, event: b.event };
}

const ACT = '8b2a1c3d-4e5f-4a6b-9c8d-0e1f2a3b4c5d';

(async () => {
  console.log('M3·D3a-3-3B B 类既有影子离线晋升/补建（只准备、不激活）');

  // ── 1. 真实 validated_shadow：全 promote、身份零改动、源零修改、不激活 ──
  const dir1 = mkTmp();
  let store = new B.JsonFileStorage(dir1);
  const a1 = commitAction(store, '行动甲', 'k1');
  const a2 = commitAction(store, '行动乙', 'k2');
  const inlineBefore = readWrap(dir1, 'event-ledger.json');
  assert.strictEqual(new B.JsonFileStorage(dir1).recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  const before1 = snapshotDir(dir1);
  const plan1 = Reader.planOfflineShadow(dir1, ACT);
  assert.strictEqual(plan1.ok, true, '全影子规划应通过: ' + (plan1.ok ? '' : JSON.stringify(plan1.blocking)));
  assert.strictEqual(plan1.promoted.length, 2);
  assert.strictEqual(plan1.backfilled.length, 0);
  assert.strictEqual(plan1.carriedStubs.length, 0);
  plan1.items.forEach((it) => {
    assert.strictEqual(it.identity_unchanged, true);
    assert.strictEqual(it.triple.envelope.ledger_seq, it.target_seq);
  });
  // promoted 信封 event_id 沿用内联 id（运行期身份），audit_token 与磁盘影子一致
  const diskEnvs = readWrap(dir1, 'event-envelopes.json');
  plan1.items.forEach((it, i) => assert.strictEqual(it.identity.event_id, diskEnvs[i].event_id));
  assert.deepStrictEqual(snapshotDir(dir1), before1, '只读规划不得改动源目录任何字节');
  assert.deepStrictEqual(readWrap(dir1, 'event-ledger.json'), inlineBefore, '内联账本不得被改动');
  // 不激活：无 activation journal、storage-meta 无激活字段、重开仍 validated_shadow
  assert.ok(!fs.existsSync(path.join(dir1, '.activation-journal.json')), '3-3B 不建 activation journal');
  const meta1 = JSON.parse(fs.readFileSync(path.join(dir1, 'storage-meta.json'), 'utf8')).data;
  for (const k of ['ledger_mode', 'activation_id', 'activated_at', 'activation_generation_exclusive', 'activation_event_seq_exclusive', 'receipt_ref']) {
    assert.ok(!Object.prototype.hasOwnProperty.call(meta1, k) || meta1[k] == null, '不得写激活字段 ' + k);
  }
  assert.strictEqual(new B.JsonFileStorage(dir1).recognizeLedgerMode().mode, 'inline_with_validated_shadow');
  assert.strictEqual(new B.JsonFileStorage(dir1).getAllEvents().length, 2);
  ok('真实 validated_shadow 全 promote、既有身份零改动、规划源目录逐字节不变、重开仍 validated_shadow 不激活');

  // ── 2. 尾部影子缺失 → promote+backfill；staging 独立、确定性、源零修改 ──
  const dir2 = mkTmp();
  store = new B.JsonFileStorage(dir2);
  const c1 = commitAction(store, 'TASK-甲', 'b1');
  const c2 = commitAction(store, 'TASK-乙', 'b2');
  const c3 = commitAction(store, 'TASK-丙', 'b3');
  // 删除第 3 条事件的三层影子（模拟崩溃半影子），内联保留
  let envs = readWrap(dir2, 'event-envelopes.json');
  let links = readWrap(dir2, 'event-links.json');
  let bodies = readWrap(dir2, 'event-bodies.json');
  const missingId = c3.event.id;
  envs = envs.filter((e) => e.event_id !== missingId);
  for (const key of Object.keys(links)) if (links[key].event_id === missingId) delete links[key];
  for (const key of Object.keys(bodies)) if (bodies[key].event_id === missingId) delete bodies[key];
  writeWrap(dir2, 'event-envelopes.json', envs);
  writeWrap(dir2, 'event-links.json', links);
  writeWrap(dir2, 'event-bodies.json', bodies);
  const before2 = snapshotDir(dir2);
  const plan2 = Reader.planOfflineShadow(dir2, ACT);
  assert.strictEqual(plan2.ok, true, '缺尾影子规划应通过: ' + (plan2.ok ? '' : JSON.stringify(plan2.blocking)));
  assert.strictEqual(plan2.promoted.length, 2);
  assert.strictEqual(plan2.backfilled.length, 1);
  const bf = plan2.backfilled[0];
  assert.strictEqual(bf.legacy_event_id, missingId);
  assert.strictEqual(bf.target_seq, 2);
  assert.strictEqual(bf.identity.event_id, B.uuidV5(B.LEGACY_MIGRATION_ID_NAMESPACE, `${ACT}:${missingId}`));
  assert.strictEqual(bf.identity_unchanged, false);
  assert.deepStrictEqual(snapshotDir(dir2), before2, '规划阶段仍不得改源');
  // 物化到两个独立 staging，逐字节一致（确定性、无时钟随机）
  const stgA = path.join(dir2, '..', path.basename(dir2) + '-stgA');
  const stgB = path.join(dir2, '..', path.basename(dir2) + '-stgB');
  const mA = Reader.materializeBackfillStaging(dir2, ACT, stgA);
  const mB = Reader.materializeBackfillStaging(dir2, ACT, stgB);
  assert.strictEqual(mA.plan.backfilled.length, 1);
  for (const f of ['event-envelopes.json', 'event-links.json', 'event-bodies.json', 'shadow-promotion-plan.json']) {
    assert.strictEqual(sha(path.join(stgA, f)), sha(path.join(stgB, f)), 'staging ' + f + ' 必须确定性一致');
  }
  // staging 只含 1 条 backfilled；plan 清单不含正文
  assert.strictEqual(readWrap(stgA, 'event-envelopes.json').length, 1);
  assert.strictEqual(Object.keys(readWrap(stgA, 'event-links.json')).length, 1);
  assert.strictEqual(Object.keys(readWrap(stgA, 'event-bodies.json')).length, 1);
  const manifest = JSON.parse(fs.readFileSync(path.join(stgA, 'shadow-promotion-plan.json'), 'utf8')).data;
  assert.strictEqual(manifest.activation_id, ACT);
  assert.strictEqual(manifest.counts.backfilled_count, 1);
  assert.strictEqual(manifest.items.length, 3);
  assert.ok(!JSON.stringify(manifest).includes('TASK-'), 'plan 清单不得含正文/标题');
  // 物化 staging 后源仍逐字节不变，且仍未激活（半影子坏态由离线 reader 读，正常适配器本就该 fail-closed）
  assert.deepStrictEqual(snapshotDir(dir2), before2, '物化 staging 不得改源');
  assert.ok(!fs.existsSync(path.join(dir2, '.activation-journal.json')), '补建阶段不建 activation journal');
  const meta2 = JSON.parse(fs.readFileSync(path.join(dir2, 'storage-meta.json'), 'utf8')).data;
  assert.ok(meta2.ledger_mode == null || meta2.ledger_mode !== 'triple_authoritative', '补建不得把源切成 triple');
  assert.ok(meta2.activation_id == null, '补建不得写 activation_id');
  ok('尾部影子缺失：2 promote + 1 backfill（v5 身份），staging 独立且两次物化逐字节确定、源零修改、不激活');

  // staging 目录守卫：等于源 / 位于源内 → 拒绝
  expectThrow(() => Reader.materializeBackfillStaging(dir2, ACT, dir2), 'ERR_OFFLINE_STAGING_INVALID');
  expectThrow(() => Reader.materializeBackfillStaging(dir2, ACT, path.join(dir2, 'inside')), 'ERR_OFFLINE_STAGING_INVALID');
  ok('staging 不得等于或位于源数据目录内部');

  // ── 3. 篡改正文并同步重算 content_sha256 → shadow_conflict，且不写 staging ──
  const dir3 = mkTmp();
  store = new B.JsonFileStorage(dir3);
  commitAction(store, '原始标题', 't1');
  bodies = readWrap(dir3, 'event-bodies.json');
  const bodyKey = Object.keys(bodies)[0];
  const tampered = JSON.parse(JSON.stringify(bodies[bodyKey].payload));
  tampered.object.title = '被篡改标题';
  bodies[bodyKey].payload = tampered;
  bodies[bodyKey].content_sha256 = B.checksumOf(tampered); // 同步重算，绕过一致性校验
  writeWrap(dir3, 'event-bodies.json', bodies);
  const before3 = snapshotDir(dir3);
  const plan3 = Reader.planOfflineShadow(dir3, ACT);
  expectFailure(plan3, 'shadow_conflict');
  assert.deepStrictEqual(snapshotDir(dir3), before3, '阻断规划不改源');
  expectThrow(() => Reader.materializeBackfillStaging(dir3, ACT, path.join(dir3, '..', 'no-stg')), 'ERR_OFFLINE_PLAN_BLOCKED');
  assert.ok(!fs.existsSync(path.join(dir3, '..', 'no-stg')), '规划阻断时不得创建 staging');
  ok('篡改正文+重算哈希 → shadow_conflict 整规划阻断、源零修改、不写 staging');

  // ── 4. 孤儿信封（内联与存根都无来源）→ orphan_shadow ──
  const dir4 = mkTmp();
  store = new B.JsonFileStorage(dir4);
  commitAction(store, 'only', 'o1');
  envs = readWrap(dir4, 'event-envelopes.json');
  envs.push(JSON.parse(JSON.stringify(envs[0])));
  envs[1].event_id = crypto.randomUUID(); // 内联中不存在
  envs[1].ledger_seq = 1;
  writeWrap(dir4, 'event-envelopes.json', envs);
  expectFailure(Reader.planOfflineShadow(dir4, ACT), 'orphan_shadow');
  ok('既有信封无内联/存根来源 → orphan_shadow 阻断');

  // ── 5. 纯内联库（删掉三影子）→ no_existing_shadow（A 类首迁场景） ──
  const dir5 = mkTmp();
  store = new B.JsonFileStorage(dir5);
  commitAction(store, 'inline-only', 'i1');
  fs.rmSync(path.join(dir5, 'event-envelopes.json'));
  fs.rmSync(path.join(dir5, 'event-links.json'));
  fs.rmSync(path.join(dir5, 'event-bodies.json'));
  expectFailure(Reader.planOfflineShadow(dir5, ACT), 'no_existing_shadow');
  ok('纯内联库（无三层影子）→ no_existing_shadow，不误走 B 类晋升');

  // ── 6. 三桶残缺（只有 envelopes，缺 links/bodies）→ reader fail-closed 抛错 ──
  const dir6 = mkTmp();
  store = new B.JsonFileStorage(dir6);
  commitAction(store, 'half', 'h1');
  fs.rmSync(path.join(dir6, 'event-links.json'));
  fs.rmSync(path.join(dir6, 'event-bodies.json'));
  const before6 = snapshotDir(dir6);
  expectThrow(() => Reader.planOfflineShadow(dir6, ACT), 'ERR_OFFLINE_SHADOW_UNREADABLE');
  assert.deepStrictEqual(snapshotDir(dir6), before6, '残缺三桶读取失败也不改源');
  ok('三层影子文件残缺（同生共死被破坏）→ ERR_OFFLINE_SHADOW_UNREADABLE，零修改');

  // ── 7. activation_id 非 UUID → 内核 fail-closed 抛 ERR_INVALID_STATE ──
  expectThrow(() => Reader.planOfflineShadow(dir1, 'not-a-uuid'), 'ERR_INVALID_STATE');
  ok('activation_id 非 UUID → ERR_INVALID_STATE（确定性身份输入 fail-closed）');

  // ════════════════ hardening：离线协调器信任边界（组 9–14）════════════════
  const ACT2 = '11111111-2222-4333-8444-555555555555';
  // 造一个「尾部影子缺失」源（2 promote + 1 backfill），返回源目录
  function makeMissingTail() {
    const dir = mkTmp();
    const s = new B.JsonFileStorage(dir);
    commitAction(s, 'TASK-x1', 'm1');
    commitAction(s, 'TASK-x2', 'm2');
    const c3 = commitAction(s, 'TASK-x3', 'm3');
    let e = readWrap(dir, 'event-envelopes.json');
    let l = readWrap(dir, 'event-links.json');
    let bd = readWrap(dir, 'event-bodies.json');
    const id3 = c3.event.id;
    e = e.filter((x) => x.event_id !== id3);
    for (const k of Object.keys(l)) if (l[k].event_id === id3) delete l[k];
    for (const k of Object.keys(bd)) if (bd[k].event_id === id3) delete bd[k];
    writeWrap(dir, 'event-envelopes.json', e);
    writeWrap(dir, 'event-links.json', l);
    writeWrap(dir, 'event-bodies.json', bd);
    return dir;
  }
  // 模拟重启：丢弃模块缓存重新加载（磁盘状态才是事实）
  function freshReader() {
    const rp = require.resolve('../electron/lib/migration/offline-shadow-reader.cjs');
    delete require.cache[rp];
    return require('../electron/lib/migration/offline-shadow-reader.cjs');
  }

  // ── 9. activation_id 持久化绑定：同 id 重启幂等逐字节一致，换 id 零修改拒绝 ──
  const dir9 = makeMissingTail();
  const stg9 = path.join(dir9, '..', path.basename(dir9) + '-stg');
  const r9 = Reader.materializeBackfillStaging(dir9, ACT, stg9);
  assert.strictEqual(r9.idempotent, false);
  let insp9 = Reader.inspectStaging(stg9);
  assert.strictEqual(insp9.complete, true, '首次物化后应完整可消费');
  assert.strictEqual(insp9.activationId, ACT);
  const snap9 = snapshotDir(stg9);
  // 重启（新模块实例）同 id → 幂等且逐字节不变
  const R9b = freshReader();
  const r9b = R9b.materializeBackfillStaging(dir9, ACT, stg9);
  assert.strictEqual(r9b.idempotent, true);
  assert.deepStrictEqual(snapshotDir(stg9), snap9, '同 id 重跑必须逐字节一致');
  assert.strictEqual(R9b.inspectStaging(stg9).complete, true);
  // 换 id → 冲突拒绝且零修改
  const R9c = freshReader();
  expectThrow(() => R9c.materializeBackfillStaging(dir9, ACT2, stg9), 'ERR_OFFLINE_STAGING_CONFLICT');
  assert.deepStrictEqual(snapshotDir(stg9), snap9, '换 id 拒绝必须零修改');
  ok('activation_id 持久化绑定：重启同 id 逐字节幂等，换 id 零修改拒绝');

  // ── 10. TOCTOU：读取窗口内 generation 或任一源文件变化 → 整规划阻断、不写 staging ──
  // 10a storage-meta generation 被并发改写
  const dir10a = makeMissingTail();
  const stg10a = path.join(dir10a, '..', path.basename(dir10a) + '-stg');
  const metaP10 = path.join(dir10a, 'storage-meta.json');
  const metaBackup = fs.readFileSync(metaP10);
  const tamperGeneration = () => {
    const m = JSON.parse(metaBackup.toString('utf8'));
    m.data.generation += 1;
    fs.writeFileSync(metaP10, JSON.stringify(m, null, 2));
  };
  expectThrow(() => Reader.materializeBackfillStaging(dir10a, ACT, stg10a, { __planHooks: { afterFrozen: tamperGeneration } }),
    'ERR_OFFLINE_SOURCE_MUTATED');
  assert.ok(!fs.existsSync(stg10a), 'TOCTOU 阻断不得创建 staging');
  fs.writeFileSync(metaP10, metaBackup); // 还原
  // 10b 内联账本正文在读取窗口内被改写（字节变化即可）
  const dir10b = makeMissingTail();
  const stg10b = path.join(dir10b, '..', path.basename(dir10b) + '-stg');
  const inlineP10 = path.join(dir10b, 'event-ledger.json');
  const inlineBackup = fs.readFileSync(inlineP10);
  const tamperInline = () => fs.appendFileSync(inlineP10, ' ');
  expectThrow(() => Reader.materializeBackfillStaging(dir10b, ACT, stg10b, { __planHooks: { afterFrozen: tamperInline } }),
    'ERR_OFFLINE_SOURCE_MUTATED');
  assert.ok(!fs.existsSync(stg10b), '源文件被改时不得创建 staging');
  fs.writeFileSync(inlineP10, inlineBackup);
  // 还原后干净规划可成功（未被永久污染）
  const r10 = Reader.materializeBackfillStaging(dir10a, ACT, stg10a);
  assert.strictEqual(Reader.inspectStaging(stg10a).complete, true);
  assert.strictEqual(r10.plan.backfilled.length, 1);
  ok('TOCTOU：读取窗口内 generation/源文件变化整规划阻断且不写 staging，还原后可成功');

  // ── 11. staging 为源祖先、junction/symlink 别名 → realpath 双向隔离拒绝 ──
  const dir11 = makeMissingTail();
  // 11a staging 是源的祖先目录
  const outer11 = path.join(dir11, '..', path.basename(dir11) + '-outer');
  fs.rmSync(outer11, { recursive: true, force: true });
  fs.mkdirSync(outer11, { recursive: true });
  const src11 = path.join(outer11, 'source');
  fs.renameSync(dir11, src11);
  const outerBefore = snapshotDir(outer11);
  expectThrow(() => Reader.materializeBackfillStaging(src11, ACT, outer11), 'ERR_OFFLINE_STAGING_INVALID');
  assert.deepStrictEqual(snapshotDir(outer11), outerBefore, '祖先 staging 被拒且零修改');
  const src11Snap = snapshotDir(src11);
  // 11b junction 把别处别名指向源 → realpath 相等拒绝
  const junc11 = path.join(outer11, '..', path.basename(outer11) + '-junction');
  fs.rmSync(junc11, { recursive: true, force: true });
  try { fs.symlinkSync(src11, junc11, 'junction'); } catch (e) { if (e.code !== 'EPERM') throw e; }
  if (fs.existsSync(junc11)) {
    expectThrow(() => Reader.materializeBackfillStaging(src11, ACT, junc11), 'ERR_OFFLINE_STAGING_INVALID');
    // junction 别名即源：不得写入任何 staging 产物，源逐字节不变
    assert.ok(!fs.existsSync(path.join(junc11, Reader.PLAN_FILE)), 'junction 别名不得写入计划清单');
    assert.ok(!fs.existsSync(path.join(junc11, Reader.PREPARE_DIR)), 'junction 别名不得写入 .prepare');
    assert.deepStrictEqual(snapshotDir(src11), src11Snap, 'junction 别名被拒后源零修改');
    fs.unlinkSync(junc11);
  }
  ok('staging 为源祖先 / junction 别名 → realpath 双向隔离拒绝且零修改');

  // ── 12. staging 含未知文件 → 零修改拒绝（异 activation 已在组 9 覆盖）──
  const dir12 = makeMissingTail();
  const stg12 = path.join(dir12, '..', path.basename(dir12) + '-stg');
  Reader.materializeBackfillStaging(dir12, ACT, stg12);
  fs.writeFileSync(path.join(stg12, 'stray.txt'), 'not-mine');
  const snap12 = snapshotDir(stg12);
  expectThrow(() => Reader.materializeBackfillStaging(dir12, ACT, stg12), 'ERR_OFFLINE_STAGING_DIRTY');
  assert.deepStrictEqual(snapshotDir(stg12), snap12, '未知文件必须零修改拒绝（不自动清理非本模块产物）');
  ok('staging 含未知文件零修改拒绝');

  // ── 13. 四文件逐提交点故障注入：崩溃只留不可消费半成品，重启后自愈为完整 staging ──
  const faultPoints = [
    'prepare:event-envelopes.json', 'prepare:event-links.json', 'prepare:event-bodies.json',
    'prepare:shadow-promotion-plan.json',
    'promote:event-envelopes.json', 'promote:event-links.json', 'promote:event-bodies.json',
    'promote:shadow-promotion-plan.json',
  ];
  for (const fp of faultPoints) {
    const dir13 = makeMissingTail();
    const stg13 = path.join(dir13, '..', path.basename(dir13) + '-stg' + fp.replace(/[^a-z]/gi, ''));
    expectThrow(() => Reader.materializeBackfillStaging(dir13, ACT, stg13, { faultAfterFile: fp }),
      'ERR_OFFLINE_FAULT_INJECTED');
    // 同实例立即判定：不可消费
    assert.strictEqual(Reader.inspectStaging(stg13).complete, false, fp + ' 崩溃后同实例不得可消费');
    // 重启（新模块实例）仍不可消费
    const R13 = freshReader();
    assert.strictEqual(R13.inspectStaging(stg13).complete, false, fp + ' 崩溃后重启不得可消费');
    // 重启后干净重跑：清掉自有半成品并自愈为完整可消费 staging
    const rec = R13.materializeBackfillStaging(dir13, ACT, stg13);
    assert.strictEqual(rec.idempotent, false);
    const insp13 = R13.inspectStaging(stg13);
    assert.strictEqual(insp13.complete, true, fp + ' 自愈后应完整可消费');
    assert.strictEqual(insp13.activationId, ACT);
    assert.strictEqual(rec.plan.backfilled.length, 1);
    // 最终只剩 4 个最终文件，无 .prepare 残留
    assert.deepStrictEqual(fs.readdirSync(stg13).sort(), Reader.STAGING_FILES.slice().sort(), fp + ' 自愈后无暂存残留');
    fs.rmSync(dir13, { recursive: true, force: true });
    fs.rmSync(stg13, { recursive: true, force: true });
  }
  ok('四文件 8 个提交点故障注入：同实例/重启均无可消费混合 staging，重启后自愈完整');

  // ── 14. 孤立 stubs fail-closed；完整三层 + stubs 才允许 ──
  // 14a 只有 stubs（三桶全删）→ 拒绝
  const dir14a = mkTmp();
  const s14 = new B.JsonFileStorage(dir14a);
  commitAction(s14, 'stub-only', 'so1');
  fs.rmSync(path.join(dir14a, 'event-envelopes.json'));
  fs.rmSync(path.join(dir14a, 'event-links.json'));
  fs.rmSync(path.join(dir14a, 'event-bodies.json'));
  writeWrap(dir14a, 'event-alignment-stubs.json', { x: {} });
  const before14 = snapshotDir(dir14a);
  expectThrow(() => Reader.planOfflineShadow(dir14a, ACT), 'ERR_OFFLINE_SHADOW_UNREADABLE');
  assert.deepStrictEqual(snapshotDir(dir14a), before14, '孤立 stubs 读取失败也不改源');
  // 14b 完整三层 + stubs → 规划正常
  const dir14b = mkTmp();
  const s14b = new B.JsonFileStorage(dir14b);
  commitAction(s14b, 'full-with-stub', 'fs1');
  commitAction(s14b, 'full-with-stub2', 'fs2');
  writeWrap(dir14b, 'event-alignment-stubs.json', {});
  const plan14b = Reader.planOfflineShadow(dir14b, ACT);
  assert.strictEqual(plan14b.ok, true, '完整三层携带 stubs 应规划通过');
  assert.strictEqual(plan14b.promoted.length, 2);
  ok('孤立 stubs fail-closed，完整三层携带 stubs 才允许规划');

  // ── 15. 跨 activation 的「崩溃半成品」也必须零修改拒绝（不得当自有 scratch 清掉重建）──
  for (const fp of faultPoints) {
    const dir15 = makeMissingTail();
    const stg15 = path.join(dir15, '..', path.basename(dir15) + '-stg' + fp.replace(/[^a-z]/gi, ''));
    expectThrow(() => Reader.materializeBackfillStaging(dir15, ACT, stg15, { faultAfterFile: fp }),
      'ERR_OFFLINE_FAULT_INJECTED');
    assert.strictEqual(Reader.inspectStaging(stg15).complete, false, fp + ' 故障后本就不可消费');
    const partialSnap = snapshotDir(stg15);
    // 另一个 activation 重开（模拟重启，新模块实例）：必须冲突且零修改，绝不自愈/覆盖
    const R15 = freshReader();
    expectThrow(() => R15.materializeBackfillStaging(dir15, ACT2, stg15), 'ERR_OFFLINE_STAGING_CONFLICT');
    assert.deepStrictEqual(snapshotDir(stg15), partialSnap, fp + ' 换 id 遇半成品必须零修改');
    assert.strictEqual(R15.inspectStaging(stg15).complete, false, fp + ' 换 id 被拒后仍不可消费');
    // 原 activation 重启可自愈
    const rec15 = freshReader().materializeBackfillStaging(dir15, ACT, stg15);
    assert.strictEqual(rec15.idempotent, false);
    assert.strictEqual(freshReader().inspectStaging(stg15).complete, true, fp + ' 原 id 自愈完整');
    fs.rmSync(dir15, { recursive: true, force: true });
    fs.rmSync(stg15, { recursive: true, force: true });
  }
  ok('跨 activation 崩溃半成品：8 个故障点换 id 全部零修改冲突拒绝，原 id 才可自愈');

  // ── 16. 提交数据文件期间源被改：提交标记落位前阻断，不留可消费 staging ──
  const metaP16 = (d) => path.join(d, 'storage-meta.json');
  const inlineP16 = (d) => path.join(d, Reader.INLINE_FILE);
  {
    const dir16 = makeMissingTail();
    const stg16 = path.join(dir16, '..', path.basename(dir16) + '-stggen2');
    const mp = metaP16(dir16); const mb = fs.readFileSync(mp);
    expectThrow(() => Reader.materializeBackfillStaging(dir16, ACT, stg16, {
      __commitHooks: { beforeCommitMarker: () => { const m = JSON.parse(mb.toString('utf8')); m.data.generation += 1; fs.writeFileSync(mp, JSON.stringify(m, null, 2)); } },
    }), 'ERR_OFFLINE_SOURCE_MUTATED');
    assert.ok(!fs.existsSync(path.join(stg16, Reader.PLAN_FILE)), 'generation 提交期被改：提交标记不落位');
    assert.strictEqual(freshReader().inspectStaging(stg16).complete, false);
    fs.writeFileSync(mp, mb);
    const rec = freshReader().materializeBackfillStaging(dir16, ACT, stg16);
    assert.strictEqual(freshReader().inspectStaging(stg16).complete, true);
    assert.strictEqual(rec.plan.backfilled.length, 1);
    fs.rmSync(dir16, { recursive: true, force: true }); fs.rmSync(stg16, { recursive: true, force: true });
  }
  {
    const dir16 = makeMissingTail();
    const stg16 = path.join(dir16, '..', path.basename(dir16) + '-stginl2');
    const ip = inlineP16(dir16); const ib = fs.readFileSync(ip);
    expectThrow(() => Reader.materializeBackfillStaging(dir16, ACT, stg16, {
      __commitHooks: { beforeCommitMarker: () => fs.appendFileSync(ip, ' ') },
    }), 'ERR_OFFLINE_SOURCE_MUTATED');
    assert.ok(!fs.existsSync(path.join(stg16, Reader.PLAN_FILE)), '内联源提交期被改：提交标记不落位');
    assert.strictEqual(freshReader().inspectStaging(stg16).complete, false);
    fs.writeFileSync(ip, ib);
    assert.strictEqual(freshReader().materializeBackfillStaging(dir16, ACT, stg16).idempotent, false);
    assert.strictEqual(freshReader().inspectStaging(stg16).complete, true);
    fs.rmSync(dir16, { recursive: true, force: true }); fs.rmSync(stg16, { recursive: true, force: true });
  }
  ok('提交数据文件期间源被改（generation/内联）：提交标记不落位、同实例+重启不可消费，还原后成功');

  // ── 17. inspectStaging/validateManifest 严格 Schema、默认拒绝未知字段 ──
  {
    const dir17 = makeMissingTail();
    const stg17 = path.join(dir17, '..', path.basename(dir17) + '-stg');
    Reader.materializeBackfillStaging(dir17, ACT, stg17);
    const good = JSON.parse(fs.readFileSync(path.join(stg17, Reader.PLAN_FILE), 'utf8')).data;
    assert.strictEqual(Reader.validateManifest(good).ok, true, '真实清单必须通过严格校验');
    const clone = () => JSON.parse(JSON.stringify(good));
    const mutators = [
      ['unknown_top_field', (m) => { m.extra = 1; }],
      ['bad_kind', (m) => { m.kind = 'other'; }],
      ['bad_activation_id', (m) => { m.activation_id = 'not-a-uuid'; }],
      ['gate_false', (m) => { m.gate_ok = false; }],
      ['bad_identity_semantics', (m) => { m.identity_semantics = 'x'; }],
      ['sha_extra_key', (m) => { m.file_sha256['extra.json'] = 'a'.repeat(64); }],
      ['sha_missing_key', (m) => { delete m.file_sha256[Reader.LINKS_FILE]; }],
      ['sha_bad_hex', (m) => { m.file_sha256[Reader.LINKS_FILE] = 'zz'; }],
      ['snapshot_extra_field', (m) => { m.source_snapshot.extra = 1; }],
      ['snapshot_bad_hash', (m) => { m.source_snapshot.hashes[Reader.INLINE_FILE] = 'nope'; }],
      ['snapshot_bad_generation', (m) => { m.source_snapshot.generation = 'x'; }],
      ['counts_extra_key', (m) => { m.counts.foo = 1; }],
      ['counts_missing_key', (m) => { delete m.counts.inline_count; }],
      ['counts_non_int', (m) => { m.counts.inline_count = 1.5; }],
      ['item_extra_field', (m) => { m.items[0].extra = 1; }],
      ['item_bad_disposition', (m) => { m.items[0].disposition = 'hax'; }],
      ['item_bad_event_id', (m) => { m.items[0].identity.event_id = 'nope'; }],
      ['item_bad_body_id', (m) => { m.items[0].identity.body_id = 'nope'; }],
      ['item_bad_identity_unchanged', (m) => { m.items[0].identity_unchanged = 'yes'; }],
      ['item_bad_legacy_index', (m) => { m.items[0].legacy_index = -2; }],
    ];
    for (const [label, mut] of mutators) {
      const m = clone();
      mut(m);
      const v = Reader.validateManifest(m);
      assert.strictEqual(v.ok, false, '宽松/伪造 manifest 必须被拒：' + label + '（got ' + v.reason + '）');
    }
    // 磁盘级：把未知顶层字段的宽松清单写进 staging，inspect 必须 complete=false，materialize 拒绝
    const dir17b = makeMissingTail();
    const stg17b = path.join(dir17b, '..', path.basename(dir17b) + '-stg');
    Reader.materializeBackfillStaging(dir17b, ACT, stg17b);
    const loose = clone(); loose.sneaky = true;
    fs.writeFileSync(path.join(stg17b, Reader.PLAN_FILE), JSON.stringify({ version: 2, data: loose }, null, 2));
    assert.strictEqual(Reader.inspectStaging(stg17b).complete, false, '磁盘宽松清单不可消费');
    fs.writeFileSync(path.join(stg17b, 'rogue.txt'), 'x');
    assert.strictEqual(String(Reader.inspectStaging(stg17b).reason).startsWith('unknown_entry'), true, '未知目录条目优先判脏');
    expectThrow(() => Reader.materializeBackfillStaging(dir17b, ACT, stg17b), 'ERR_OFFLINE_STAGING_DIRTY');
    fs.rmSync(dir17, { recursive: true, force: true }); fs.rmSync(stg17, { recursive: true, force: true });
    fs.rmSync(dir17b, { recursive: true, force: true }); fs.rmSync(stg17b, { recursive: true, force: true });
  }
  ok('inspectStaging/validateManifest 严格 Schema：20 类宽松/伪造 manifest 与未知条目默认拒绝');

  // ── 18. source_snapshot 必须恰好包含全部源文件键，缺键/多键一律拒绝 ──
  {
    const dir18 = makeMissingTail();
    const stg18 = path.join(dir18, '..', path.basename(dir18) + '-stg');
    Reader.materializeBackfillStaging(dir18, ACT, stg18);
    const good18 = JSON.parse(fs.readFileSync(path.join(stg18, Reader.PLAN_FILE), 'utf8')).data;
    assert.strictEqual(Reader.validateManifest(good18).ok, true);
    const allSources = [Reader.INLINE_FILE, Reader.ENVELOPES_FILE, Reader.LINKS_FILE,
      Reader.BODIES_FILE, Reader.STUBS_FILE, 'storage-meta.json'];
    for (const key of allSources) {
      const m1 = JSON.parse(JSON.stringify(good18));
      delete m1.source_snapshot.hashes[key];
      assert.strictEqual(Reader.validateManifest(m1).ok, false, '快照缺源文件键必须拒绝：' + key);
      const m2 = JSON.parse(JSON.stringify(good18));
      m2.source_snapshot.hashes[key + '.bogus'] = 'a'.repeat(64);
      assert.strictEqual(Reader.validateManifest(m2).ok, false, '快照多未知源文件键必须拒绝：' + key);
    }
    // 磁盘级：缺一个源文件键的清单写进 staging → 不可消费、materialize 拒绝
    const loose18 = JSON.parse(JSON.stringify(good18));
    delete loose18.source_snapshot.hashes[Reader.STUBS_FILE];
    writeWrap(stg18, Reader.PLAN_FILE, loose18);
    assert.strictEqual(Reader.inspectStaging(stg18).complete, false, '缺源快照键的磁盘清单不可消费');
    fs.rmSync(dir18, { recursive: true, force: true }); fs.rmSync(stg18, { recursive: true, force: true });
  }
  ok('source_snapshot 恰好包含全部 6 个源文件键：缺键/多键 validateManifest 与磁盘 inspect 均拒绝');

  // ── 19. 提交标记落位后才发现源变化：必须作废 staging，绝不留下 complete 可消费产物 ──
  {
    const dir19 = makeMissingTail();
    const stg19 = path.join(dir19, '..', path.basename(dir19) + '-stg');
    const mp19 = path.join(dir19, 'storage-meta.json');
    const mb19 = fs.readFileSync(mp19);
    expectThrow(() => Reader.materializeBackfillStaging(dir19, ACT, stg19, {
      __commitHooks: { afterCommitMarker: () => { const m = JSON.parse(mb19.toString('utf8')); m.data.generation += 1; fs.writeFileSync(mp19, JSON.stringify(m, null, 2)); } },
    }), 'ERR_OFFLINE_SOURCE_MUTATED');
    // 提交标记与数据必须被作废：同实例与重启都不可消费
    assert.ok(!fs.existsSync(path.join(stg19, Reader.PLAN_FILE)), '标记落位后源变化：提交标记必须移除');
    assert.strictEqual(Reader.inspectStaging(stg19).complete, false, '同实例不可消费');
    assert.strictEqual(freshReader().inspectStaging(stg19).complete, false, '重启不可消费');
    fs.writeFileSync(mp19, mb19);
    const rec19 = freshReader().materializeBackfillStaging(dir19, ACT, stg19);
    assert.strictEqual(rec19.idempotent, false);
    assert.strictEqual(freshReader().inspectStaging(stg19).complete, true, '还原后干净重跑成功');
    fs.rmSync(dir19, { recursive: true, force: true }); fs.rmSync(stg19, { recursive: true, force: true });
  }
  ok('提交标记落位后源变化：作废提交标记与数据，同实例+重启不可消费，还原后可成功');

  // ── 20. 最终清单与 .prepare 清单归属冲突/损坏：零修改 fail-closed，不只信第一个 ──
  {
    const dir20 = makeMissingTail();
    const stg20 = path.join(dir20, '..', path.basename(dir20) + '-stg');
    Reader.materializeBackfillStaging(dir20, ACT, stg20);
    const prepare20 = path.join(stg20, Reader.PREPARE_DIR);
    fs.mkdirSync(prepare20, { recursive: true });
    const preparePlan20 = path.join(prepare20, Reader.PLAN_FILE);
    // 最终=ACT、.prepare=ACT2：两个 activation 交错
    fs.writeFileSync(preparePlan20, JSON.stringify({ version: 2, data: { activation_id: ACT2 } }, null, 2));
    const snap20 = snapshotDir(stg20);
    expectThrow(() => Reader.materializeBackfillStaging(dir20, ACT, stg20), 'ERR_OFFLINE_STAGING_CONFLICT');
    expectThrow(() => freshReader().materializeBackfillStaging(dir20, ACT2, stg20), 'ERR_OFFLINE_STAGING_CONFLICT');
    assert.deepStrictEqual(snapshotDir(stg20), snap20, '两处归属冲突必须零修改');
    // .prepare 清单 activation_id 损坏：DIRTY 零修改
    fs.writeFileSync(preparePlan20, JSON.stringify({ version: 2, data: { activation_id: 'not-a-uuid' } }, null, 2));
    const snap20b = snapshotDir(stg20);
    expectThrow(() => freshReader().materializeBackfillStaging(dir20, ACT, stg20), 'ERR_OFFLINE_STAGING_DIRTY');
    assert.deepStrictEqual(snapshotDir(stg20), snap20b, '损坏归属清单必须零修改');
    fs.rmSync(dir20, { recursive: true, force: true }); fs.rmSync(stg20, { recursive: true, force: true });
  }
  ok('最终/.prepare 两处归属清单 id 冲突或损坏：零修改 CONFLICT/DIRTY，不静默只信第一个');

  // ── 21. 作废顺序：必须先撤销提交标记（立即不可消费），再 best-effort 清数据；
  //       即使首份数据清理 IO 失败，staging 也绝不能 complete=true ──
  {
    const dir21 = makeMissingTail();
    const stg21 = path.join(dir21, '..', path.basename(dir21) + '-stg');
    const mp21 = path.join(dir21, 'storage-meta.json');
    const mb21 = fs.readFileSync(mp21);
    const atRevoke = { complete: null, allDataPresent: null };
    let faultFired = false;
    expectThrow(() => Reader.materializeBackfillStaging(dir21, ACT, stg21, {
      __commitHooks: {
        // 标记落位后改写源，触发步骤 8 作废
        afterCommitMarker: () => { const m = JSON.parse(mb21.toString('utf8')); m.data.generation += 1; fs.writeFileSync(mp21, JSON.stringify(m, null, 2)); },
        // 提交标记刚撤销、数据尚未清理时：必须已经不可消费，且三份数据当时都还在
        afterMarkerRevoked: () => {
          atRevoke.complete = Reader.inspectStaging(stg21).complete;
          atRevoke.allDataPresent = Reader.DATA_STAGING_FILES.every((n) => fs.existsSync(path.join(stg21, n)));
          atRevoke.markerPresent = fs.existsSync(path.join(stg21, Reader.PLAN_FILE));
        },
        // 模拟第一份数据清理发生 IO 错误（文件保留）
        faultDataCleanup: (name) => { if (name === Reader.ENVELOPES_FILE && !faultFired) { faultFired = true; return true; } return false; },
      },
    }), 'ERR_OFFLINE_SOURCE_MUTATED');
    assert.strictEqual(faultFired, true, '清理故障注入必须真实触发');
    assert.strictEqual(atRevoke.markerPresent, false, '撤销标记后提交标记必须已不在');
    assert.strictEqual(atRevoke.complete, false, '标记一撤销（数据未清）即必须不可消费');
    assert.strictEqual(atRevoke.allDataPresent, true, '撤销标记时刻三份数据应仍在（证明先标记后数据）');
    assert.ok(!fs.existsSync(path.join(stg21, Reader.PLAN_FILE)), '最终提交标记不得保留');
    assert.ok(!fs.existsSync(path.join(stg21, '.' + Reader.PLAN_FILE + '.abandoned')), '作废改名残留应被 best-effort 删除');
    assert.strictEqual(fs.existsSync(path.join(stg21, Reader.ENVELOPES_FILE)), true, '模拟 IO 失败的首份数据保留');
    assert.strictEqual(Reader.inspectStaging(stg21).complete, false, '数据清理失败也绝不 complete（同实例）');
    assert.strictEqual(freshReader().inspectStaging(stg21).complete, false, '数据清理失败也绝不 complete（重启）');
    // 还原源后：残留无主数据必须 fail-closed（DIRTY），不得静默重建
    fs.writeFileSync(mp21, mb21);
    expectThrow(() => freshReader().materializeBackfillStaging(dir21, ACT, stg21), 'ERR_OFFLINE_STAGING_DIRTY');
    // 清掉故障残留 staging 后，干净重跑成功
    fs.rmSync(stg21, { recursive: true, force: true });
    const rec21 = freshReader().materializeBackfillStaging(dir21, ACT, stg21);
    assert.strictEqual(rec21.idempotent, false);
    assert.strictEqual(freshReader().inspectStaging(stg21).complete, true, '清理残留后重跑应完整可消费');
    fs.rmSync(dir21, { recursive: true, force: true }); fs.rmSync(stg21, { recursive: true, force: true });
  }
  ok('作废顺序 fail-closed：先撤销提交标记（立即不可消费），数据清理首步/中途失败仍 complete=false，残留无主数据 DIRTY');

  for (const d of [dir1, dir2, dir3, dir4, dir5, dir6, dir9, dir10a, dir10b, outer11, dir12, dir14a, dir14b,
    path.join(dir2, '..', path.basename(dir2) + '-stgA'), path.join(dir2, '..', path.basename(dir2) + '-stgB')]) {
    fs.rmSync(d, { recursive: true, force: true });
  }
  // 清理各组 staging（与源同级、命名带 -stg）
  for (const base of [dir9, dir10a, dir10b, dir12]) {    fs.rmSync(path.join(base, '..', path.basename(base) + '-stg'), { recursive: true, force: true });
  }
  console.log('\nD3a-3-3B ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
