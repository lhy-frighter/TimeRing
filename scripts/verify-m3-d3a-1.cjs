'use strict';
/**
 * M3·D3a-1 文件端事件三层 + ProposalRecord 权威桶 + 治理投影 命令级验证
 * （不起 Electron、不触外网、不删真实数据）：
 *  - 激活前并行权威（shadow）：旧库缺三新桶时按内联事件顺序回填三层，与内联账本按序一一对齐；
 *  - 三桶同生共死：缺桶 / 信封与内联数量不一致 → ERR_STORAGE_CORRUPT，不半载；
 *  - 一次提交同时落内联事件与三层；永久信封不含正文（sentinel 只在内容体）；
 *  - 云端授权只认关联体投影：allow 通过、后发 deny 覆盖、过期/撤销/供应商不符拒绝；
 *  - erased-command 墓碑：markCommandErased 后同幂等键重放 ERR_CONTENT_ERASED，不复活；
 *  - 静态守卫：main.cjs 授权改读 authorizeCloudSendFromTriples，不再扫内联 governance payload。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { randomUUID } = require('crypto');
const B = require('../electron/vendor/kernel-main.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a1-')); }
function expectCode(fn, code) {
  try { fn(); } catch (e) { assert.ok(B.isStorageError(e) && e.code === code, '期望 ' + code + ' 实际 ' + (e && e.code)); return; }
  throw new Error('期望抛错 ' + code);
}

/** 用领域工厂造一条 created/action 提交（对象+内联事件），返回 {dir, store, built, sentinel} */
function seedAction() {
  const dir = tmpDir();
  const store = new B.JsonFileStorage(dir);
  const sentinel = 'SENTINEL-TITLE-' + Math.random().toString(36).slice(2);
  const built = B.buildCreateAction({ title: sentinel, description: '正文同样唯一 ' + sentinel });
  const res = store.commitDomain({
    command: 'CreateAction', idempotencyKey: 'create-' + sentinel,
    fingerprint: B.checksumOf({ s: sentinel }),
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  store.flush();
  return { dir, store, built: { objects: [built.object], events: [built.event] }, sentinel, res };
}

(async () => {
  console.log('M3·D3a-1 事件三层/候选权威桶/治理投影 命令级验证');

  // 1 一次提交：内联事件 + 三层桶同生，信封无正文、内容体有正文
  const s1 = seedAction();
  for (const f of ['event-envelopes.json', 'event-links.json', 'event-bodies.json']) {
    assert.ok(fs.existsSync(path.join(s1.dir, f)), f + ' 应随事务落盘');
  }
  const triples1 = s1.store.getEventTriples();
  assert.strictEqual(triples1.length, s1.store.getAllEvents().length, '三层信封数=内联事件数');
  const t0 = triples1[0];
  assert.ok(t0.envelope && t0.link && t0.body, 'created/action 三层齐备');
  assert.strictEqual(t0.envelope.ledger_seq, 0);
  const envRaw = fs.readFileSync(path.join(s1.dir, 'event-envelopes.json'), 'utf-8');
  assert.ok(!envRaw.includes(s1.sentinel), '永久信封不得含行动标题/正文 sentinel');
  const bodyRaw = fs.readFileSync(path.join(s1.dir, 'event-bodies.json'), 'utf-8');
  assert.ok(bodyRaw.includes(s1.sentinel), '正文只应出现在可擦内容体');
  assert.ok(t0.body.content_sha256.startsWith('sha256:'), '内容体带正文 SHA-256');
  assert.strictEqual(s1.store.getEventTriplesByObject(s1.built.objects[0].id).length, 1);
  ok('一次提交同生内联事件与三层；信封无正文、内容体唯一承载正文与哈希');

  // 2 旧库回填：删掉三新桶（模拟 D3a-1 前的库），重开按内联顺序回填
  for (const f of ['event-envelopes.json', 'event-links.json', 'event-bodies.json', 'proposals.json']) {
    fs.rmSync(path.join(s1.dir, f), { force: true });
  }
  const reopenedBackfill = new B.JsonFileStorage(s1.dir);
  const tb = reopenedBackfill.getEventTriples();
  assert.strictEqual(tb.length, reopenedBackfill.getAllEvents().length, '回填后信封数仍=内联事件数');
  assert.ok(tb.every((x) => x.envelope && x.link && x.body), '回填三层齐备');
  reopenedBackfill.flush();
  for (const f of ['event-envelopes.json', 'event-links.json', 'event-bodies.json']) {
    assert.ok(fs.existsSync(path.join(s1.dir, f)), f + ' 回填后应重新落盘');
  }
  ok('旧库（无三新桶）构造时按内联事件顺序回填三层，flush 后补齐文件');

  // 3 三桶同生共死：缺任一桶 → ERR_STORAGE_CORRUPT
  const s3 = seedAction();
  fs.rmSync(path.join(s3.dir, 'event-bodies.json'));
  expectCode(() => new B.JsonFileStorage(s3.dir), 'ERR_STORAGE_CORRUPT');
  ok('三层文件部分缺失（不同生共死）→ ERR_STORAGE_CORRUPT，拒绝半载');

  // 4 信封与内联必须按序一一对齐：内联账本被多加一条 → ERR_STORAGE_CORRUPT
  const s4 = seedAction();
  const ledger = JSON.parse(fs.readFileSync(path.join(s4.dir, 'event-ledger.json'), 'utf-8'));
  const dup = JSON.parse(JSON.stringify(ledger.data[0])); dup.id = randomUUID();
  ledger.data.push(dup);
  fs.writeFileSync(path.join(s4.dir, 'event-ledger.json'), JSON.stringify(ledger, null, 2));
  expectCode(() => new B.JsonFileStorage(s4.dir), 'ERR_STORAGE_CORRUPT');
  ok('内联事件数与三层信封数不一致 → ERR_STORAGE_CORRUPT（shadow 不允许悄悄分叉）');

  // 5 治理投影：allow 通过；后发 deny 覆盖；过期/撤销/供应商不符拒绝
  function consentEvent(over) {
    return B.createGovernanceDecisionEvent({
      governance_kind: 'data_consent',
      subject_ref: 'model:deepseek', scope_ref: 'this-thread',
      decision: 'allow', effective_at: '2026-09-01T00:00:00.000Z',
      policy_version: 'gp-consent-v1', provider: 'deepseek',
      data_categories: ['dialogue_raw', 'context'], ...over,
    });
  }
  function projOf(...evs) {
    const dir = tmpDir(); const s = new B.JsonFileStorage(dir);
    evs.forEach((e) => s.appendEvent(B.LedgerEventSchema.parse(e)));
    return s.getEventTriples();
  }
  const NOW = Date.parse('2026-09-05T00:00:00Z');
  const allow = consentEvent({});
  const vAllow = B.authorizeCloudSendFromTriples(projOf(allow), { provider: 'deepseek', now: NOW });
  assert.ok(vAllow.ok && vAllow.consent_ref === allow.id, 'allow 回 consent_ref=信封 event_id');
  assert.strictEqual(B.authorizeCloudSendFromTriples(
    projOf(allow, consentEvent({ decision: 'deny' })), { provider: 'deepseek', now: NOW }).ok, false, '后发 deny 覆盖先发 allow');
  assert.strictEqual(B.authorizeCloudSendFromTriples(
    projOf(consentEvent({ expires_at: '2026-09-04T00:00:00.000Z' })), { now: NOW }).ok, false, '过期拒绝');
  assert.strictEqual(B.authorizeCloudSendFromTriples(
    projOf(consentEvent({ revoked_at: '2026-09-02T00:00:00.000Z' })), { now: NOW }).ok, false, '撤销拒绝');
  assert.strictEqual(B.authorizeCloudSendFromTriples(
    projOf(consentEvent({ provider: 'openai' })), { provider: 'deepseek', now: NOW }).ok, false, '供应商不符拒绝');
  assert.strictEqual(B.authorizeCloudSendFromTriples(
    projOf(consentEvent({ data_categories: ['chat'] })), { provider: 'deepseek', contextSensitive: true, now: NOW }).ok, false, '情境授权类别不足拒绝');
  ok('云端授权只认关联体投影：allow/deny 覆盖/过期/撤销/供应商/情境类别全部正确');

  // 6 erased-command 墓碑：标记后同键重放 ERR_CONTENT_ERASED
  const s6 = seedAction();
  const arch = B.LedgerEventSchema.parse(
    (() => {
      // archived 事件（无领域工厂，直接用内联结构；存储侧仍走严格投影）
      const e = {
        id: randomUUID(), event_type: 'archived',
        object_id: s6.built.objects[0].id, object_type: 'action',
        timestamp: '2026-09-10T01:00:00.000Z', actor: 'user', source: 'user',
        payload: { previous_status: 'active' }, proposal_id: null, idempotency_key: 'idem-erase-1',
      };
      return e;
    })());
  s6.store.appendEvent(arch, { command: 'ArchiveAction', fingerprint: 'sha256:aaa' });
  s6.store.markCommandErased('idem-erase-1', 'ArchiveAction');
  const replay = JSON.parse(JSON.stringify(arch)); replay.id = randomUUID();
  expectCode(() => s6.store.appendEvent(replay), 'ERR_CONTENT_ERASED');
  ok('markCommandErased 后同幂等键重放抛 ERR_CONTENT_ERASED，旧命令不复活内容');

  // 7 静态守卫：main.cjs 授权路径已改读三层投影，不再内联扫 governance payload
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  const fnIdx = mainSrc.indexOf('function authorizeConversationSend');
  assert.ok(fnIdx >= 0, 'main.cjs 存在 authorizeConversationSend');
  const fnBlock = mainSrc.slice(fnIdx, mainSrc.indexOf('\n}', fnIdx));
  assert.ok(fnBlock.includes('authorizeCloudSendFromTriples'), '授权须调内核投影函数');
  assert.ok(fnBlock.includes('getEventTriples'), '授权输入来自三层 getEventTriples');
  assert.ok(!fnBlock.includes("ev.event_type === 'governance'"), '授权不得再内联扫描事件类型/payload');
  ok('静态守卫：main.cjs 授权改读三层关联体投影，不再扫内联 governance 正文');

  console.log('\nD3a-1 ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
