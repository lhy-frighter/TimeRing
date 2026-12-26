'use strict';
/**
 * M3·D3a-2 Web WAL / 三后端三层对齐 / 导出 v4 两档 / 导入往返 命令级验证
 * （不起 Electron、不触外网、不删真实数据；主进程产物只含文件后端，内存/Web 端由 vitest 覆盖）：
 *  - 导出 schema_version=4：portable 只有信封+关联体（事件三层无正文），
 *    full_audit 额外携带 present 内容体；两档 exported 事件 format 仍为 'json'，档位走 export_mode；
 *  - 两个独立文件库对同一数据导出的三层结构一致（投影口径确定性）；
 *  - v4 full_audit 可完整往返且再导一次幂等跳过；portable 信封+link 原生导入、缺内容体计 content_body_omitted；
 *  - v1 raw_materials 仍可导入；同 ID 异内容整包 fail-closed 且不覆盖（boundary-closeout P0-1）；
 *  - 文件端无显式指纹时同键同内容命中、同键异内容冲突（projectedFingerprint 兜底）；
 *  - hardening 静态守卫：browser-storage WAL 严格 Schema/after_checksum/recovery_required、
 *    三后端统一 fingerprintDomainRequest + commitImportBatch、kernel 无逆向拼事件/不序列化 legacy proposals、
 *    AppearancePanel 撤 full_audit 公共按钮；preload 无通用 EventBody 读取/redaction/full_audit 通道。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const B = require('../electron/vendor/kernel-main.cjs');

let n = 0;
function ok(m) { n++; console.log('  PASS ' + n + '. ' + m); }
function tmpDir() { return fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d3a2-')); }
function expectThrow(fn, re) {
  try { fn(); } catch (e) { assert.ok(re.test(String(e && e.message || e)), '期望匹配 ' + re + ' 实际 ' + (e && e.message)); return; }
  throw new Error('期望抛错但未抛');
}

/** 用领域工厂造一条 created/action（对象+事件）落到全新临时文件库 */
function seedFile() {
  const dir = tmpDir();
  const storage = new B.JsonFileStorage(dir);
  const sentinel = 'SENTINEL-D3A2-' + Math.random().toString(36).slice(2);
  const built = B.buildCreateAction({ title: sentinel, description: '唯一正文 ' + sentinel });
  storage.commitDomain({
    command: 'CreateAction', idempotencyKey: 'create-' + sentinel,
    fingerprint: B.checksumOf({ s: sentinel }),
    upsertObjects: [built.object], appendEvents: [built.event],
  });
  storage.flush();
  return { dir, storage, sentinel, built };
}

(async () => {
  console.log('M3·D3a-2 三后端对齐/导出导入 v4/WAL 静态守卫 命令级验证');

  // 1 portable：schema_version=4，有信封与关联体；present 正文省略（bodies 固定为空数组），事件三层不含正文 sentinel
  const f1 = seedFile();
  const k1 = new B.Kernel({ storage: f1.storage });
  const portable = k1.exportAll();
  assert.strictEqual(portable.schema_version, 4);
  assert.ok(Array.isArray(portable.event_triples.envelopes) && portable.event_triples.envelopes.length >= 1);
  assert.ok(Array.isArray(portable.event_triples.links) && portable.event_triples.links.length >= 1);
  assert.ok(Array.isArray(portable.event_triples.bodies), 'portable 固定携带 bodies 数组');
  assert.strictEqual(portable.event_triples.bodies.length, 0, 'present-only 种子 portable 无 present/墓碑体');
  assert.ok(!JSON.stringify(portable.event_triples).includes(f1.sentinel), 'portable 事件三层不含正文');
  ok('portable 导出：v4、信封/关联体在、present 内容体省略（固定空 bodies）');

  // 2 full_audit：携带 present 内容体（含正文与 SHA-256），exported 事件 format=json + export_mode
  const full = k1.exportAll({ mode: 'full_audit' });
  assert.strictEqual(full.schema_version, 4);
  assert.ok(Array.isArray(full.event_triples.bodies) && full.event_triples.bodies.length >= 1);
  assert.ok(JSON.stringify(full.event_triples).includes(f1.sentinel), 'full_audit 内容体承载正文');
  assert.ok(full.event_triples.bodies.every((b) => b.body_status === 'present' &&
    typeof b.content_sha256 === 'string' && b.content_sha256.startsWith('sha256:')), 'present 内容体带 SHA-256');
  const exportedEvts = f1.storage.getAllEvents().filter((e) => e.event_type === 'exported');
  assert.ok(exportedEvts.length >= 2, '两次导出各一条 exported 事件');
  assert.ok(exportedEvts.every((e) => e.payload.format === 'json'), 'format 枚举保持 json，不发明新值');
  assert.deepStrictEqual(
    [...new Set(exportedEvts.map((e) => e.payload.export_mode))].sort(),
    ['full_audit', 'portable'],
    '档位由 export_mode 表达',
  );
  ok('full_audit 导出：内容体/哈希在；exported 事件 format=json + export_mode 两档');

  // 3 两个独立文件库对同一数据：三层数量与内容体形状一致（投影确定性）
  const a3 = seedFile();
  const dirB = tmpDir();
  const storeB = new B.JsonFileStorage(dirB);
  storeB.commitDomain({
    command: 'CreateAction', idempotencyKey: 'same',
    fingerprint: B.checksumOf({ s: a3.sentinel }),
    upsertObjects: [a3.built.object], appendEvents: [a3.built.event],
  });
  storeB.flush();
  const ea = new B.Kernel({ storage: a3.storage }).exportAll({ mode: 'full_audit' }).event_triples;
  const eb = new B.Kernel({ storage: storeB }).exportAll({ mode: 'full_audit' }).event_triples;
  assert.strictEqual(ea.envelopes.length, eb.envelopes.length);
  assert.strictEqual(ea.links.length, eb.links.length);
  assert.strictEqual(ea.bodies.length, eb.bodies.length);
  const shape = (b) => ({ kind: b.body_kind, status: b.body_status, hasPayload: !!b.payload });
  assert.deepStrictEqual(ea.bodies.map(shape), eb.bodies.map(shape), '两库内容体形状一致');
  ok('独立文件库导出的三层数量与内容体形状一致（投影口径确定）');

  // 4 v4 full_audit 完整往返，再导一次全部幂等跳过
  const src4 = new B.Kernel({ storage: seedFile().storage });
  const data4 = src4.exportAll({ mode: 'full_audit' });
  const dst4 = new B.Kernel({ storage: new B.JsonFileStorage(tmpDir()) });
  const r4a = dst4.importFromExport(data4);
  assert.strictEqual(r4a.objects_inserted, 1);
  assert.ok(r4a.events_appended >= 1, '事件应可完整重建');
  assert.strictEqual(r4a.event_parse_failures, 0);
  const r4b = dst4.importFromExport(data4);
  assert.strictEqual(r4b.objects_inserted, 0);
  assert.strictEqual(r4b.objects_skipped_same, 1);
  assert.strictEqual(r4b.events_appended, 0);
  assert.ok(r4b.events_skipped_same >= 1);
  ok('v4 full_audit 往返：对象/事件完整导入，重复导入幂等跳过');

  // 5 portable 原生三层导入：信封+link 在、缺 present 内容体落 omitted_by_export 占位（非 parse failure）
  const src5 = new B.Kernel({ storage: seedFile().storage });
  const data5 = src5.exportAll();
  assert.ok(Array.isArray(data5.event_triples.bodies) && data5.event_triples.bodies.length === 0);
  const dst5 = new B.Kernel({ storage: new B.JsonFileStorage(tmpDir()) });
  const r5 = dst5.importFromExport(data5);
  assert.strictEqual(r5.objects_inserted, 1);
  assert.ok(r5.events_appended >= 1, 'link-only 事件原生导入（不逆向拼旧事件）');
  assert.strictEqual(r5.event_parse_failures, 0, '缺体不是解析失败');
  assert.ok(r5.content_body_omitted >= 1, 'portable 缺内容体计入 content_body_omitted');
  assert.strictEqual(dst5.queryContext().length, 1, '当前态对象完整可用');
  const triples5 = dst5.storage.getEventTriples();
  assert.ok(triples5.every((tr) => tr.body && tr.body.body_status === 'omitted_by_export'),
    'portable 导入后全部为 omitted 占位，不伪造 present 正文');
  assert.ok(triples5.every((tr) => !tr.body || (tr.body.payload === null && tr.body.content_sha256 === null)),
    'omitted 占位无正文、无内容哈希');
  assert.ok(triples5.some((tr) => tr.link && tr.link.link_kind === 'lifecycle'), 'link-only 生命周期事件保留关联');
  // 销毁实例、同目录重建：占位体不触发 ERR_EVENT_CORRUPT（P0-1 硬验收）
  const dir5 = tmpDir();
  const s5a = new B.JsonFileStorage(dir5);
  new B.Kernel({ storage: s5a }).importFromExport(data5);
  s5a.flush();
  const s5b = new B.JsonFileStorage(dir5);
  assert.ok(s5b.getEventTriples().every((tr) => tr.body && tr.body.body_status === 'omitted_by_export'),
    '重建加载后 omitted 三态保持');
  assert.strictEqual(s5b.getAllEvents().length, 0, '导入事件不进内联账本');
  ok('portable 原生导入：omitted 占位、零 parse failure、销毁重建不损坏、内联账本无导入事件');

  // 6 v1 raw_materials 兼容 + 同 ID 异内容整包 fail-closed（boundary-closeout P0-1，不再计数后继续）
  const seed6 = seedFile();
  const n6 = B.AnyObjectSchema.parse(B.normalizeLegacyObject({
    id: seed6.built.object.id, type: 'action', title: '原版', description: 'd',
    status: 'active', action_status: 'pending', tags: [], confidence: null,
    source: 'user', created_at: '2026-09-10T00:00:00.000Z', updated_at: '2026-09-10T00:00:00.000Z',
  }));
  const dst6 = new B.Kernel({ storage: new B.JsonFileStorage(tmpDir()) });
  const r6a = dst6.importFromExport({ schema_version: 1, raw_materials: [n6] });
  assert.strictEqual(r6a.objects_inserted, 1);
  expectThrow(
    () => dst6.importFromExport({ schema_version: 1, raw_materials: [{ ...n6, title: '被篡改版' }] }),
    /同 id 异内容|冲突/,
  );
  assert.strictEqual(dst6.queryContext()[0].title, '原版', '整包拒绝、不覆盖既有对象');
  ok('v1 raw_materials 兼容导入；同 ID 异内容整包 fail-closed 且不覆盖');

  // 7 文件端 projectedFingerprint 兜底：同键同内容命中 existing；同键异内容抛幂等冲突
  const s7 = new B.JsonFileStorage(tmpDir());
  const ev = B.LedgerEventSchema.parse({
    id: '11111111-1111-4111-8111-111111111111',
    event_type: 'archived', object_id: n6.id, object_type: 'action',
    timestamp: '2026-09-10T01:00:00.000Z', actor: 'user', source: 'user',
    payload: { previous_status: 'active' }, idempotency_key: 'idem-c2',
  });
  s7.appendEvent(ev, { command: 'ArchiveAction', fingerprint: undefined });
  const hit = s7.appendEvent(
    B.LedgerEventSchema.parse({ ...ev, id: '22222222-2222-4222-8222-222222222222' }),
    { command: 'ArchiveAction', fingerprint: undefined },
  );
  assert.strictEqual(hit.existing, true, '无显式指纹时由三层投影兜底，同内容命中');
  expectThrow(
    () => s7.appendEvent(
      B.LedgerEventSchema.parse({ ...ev, id: '33333333-3333-4333-8333-333333333333', payload: { previous_status: 'done' } }),
      { command: 'ArchiveAction', fingerprint: undefined },
    ),
    /幂等|idempot/i,
  );
  ok('文件端 projectedFingerprint：同键同内容命中、同键异内容冲突');

  // 8 静态守卫：browser-storage WAL 严格化/三层/候选键与重置协调器；AppearancePanel 先收敛、撤 full_audit 公共入口；preload 无旁路
  const bs = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'lib', 'browser-storage.ts'), 'utf8');
  for (const key of ['gp:tx-journal', 'gp:event-erasable', 'gp:proposals', 'convergeWalBeforeReset',
    'WalJournalSchema', 'after_checksum', 'recoveryRequired', 'ERR_STORAGE_RECOVERY_REQUIRED',
    'GP_TRANSACTIONAL_KEYS', 'fingerprintDomainRequest', 'commitImportBatch',
    'forceResetAfterRecovery', 'assertAlive', 'stubs']) {
    assert.ok(bs.includes(key), 'browser-storage 应包含 ' + key);
  }
  assert.ok(!/after\[KEYS\.journal\]|after\[['"]gp:tx-journal['"]\]\s*=\s*null/.test(bs), 'clear 的 after 不得包含 journal 自身');
  {
    // P1-2：普通 clear() 必须先过 assertAlive（注释之后、任何清键动作之前）
    const idx = bs.indexOf('clear(): void {');
    assert.ok(idx >= 0, 'browser-storage 存在 clear()');
    const head = bs.slice(idx, idx + 700);
    const aAlive = head.indexOf('this.assertAlive()');
    const aTxn = head.indexOf('transactionalWrite');
    const aRemove = head.indexOf('localStorage.removeItem');
    assert.ok(aAlive >= 0 && (aTxn < 0 || aAlive < aTxn) && (aRemove < 0 || aAlive < aRemove),
      'P1-2：普通 clear() 必须先 assertAlive 再清键');
  }
  const mem = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'storage', 'memory-storage.ts'), 'utf8');
  const jf = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'storage', 'json-file-storage.ts'), 'utf8');
  const layers = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'event-layers.ts'), 'utf8');
  const it = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'import-triple.ts'), 'utf8');
  for (const src of [mem, jf]) {
    assert.ok(src.includes('fingerprintDomainRequest') && src.includes('commitImportBatch'), '后端须统一默认指纹+原子导入端口');
    assert.ok(!/(function|const|let)\s+tripleToInlineSkeleton|tripleToInlineSkeleton\s*\(/.test(src),
      'hardening-2：后端不得再定义或调用三层逆拼骨架函数（注释提及除外）');
    assert.ok(!src.includes('__triple_import_v4'), 'hardening-2：旧导入标记必须移除');
    assert.ok(src.includes('createImportAlignmentStub') && src.includes('envelopeContentEqual'),
      '后端导入走 AlignmentStub + 忽略目标 seq 的信封比较');
    assert.ok(src.includes('classifyBodyTransition') && src.includes('content_bodies_restored'),
      'boundary-closeout：后端共用三态状态机并统计补全数');
  }
  assert.ok(layers.includes('omitted_by_export') && layers.includes('ImportAlignmentStubSchema'),
    '三态 Schema 与导入对齐存根 Schema 齐备');
  assert.ok(!/(function|const|let)\s+tripleToInlineSkeleton|tripleToInlineSkeleton\s*\(/.test(it),
    'import-triple 不再定义/调用骨架逆拼函数（注释提及除外）');
  assert.ok(it.includes('deriveImportOmittedBodyId') && it.includes('createOmittedBody'), 'omitted 占位体工厂齐备');
  const mp = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'lib', 'mp-storage.ts'), 'utf8');
  assert.ok(!mp.includes('commitImportBatch()'), '只读主进程适配器刻意不实现原子导入端口');
  const kernelSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'kernel.ts'), 'utf8');
  assert.ok(!/reassembleLedgerEvent/.test(kernelSrc), 'v4 不得再逆向拼回旧 LedgerEvent');
  assert.ok(!/proposals:\s*Array\.from/.test(kernelSrc), 'v4 导出不再序列化 legacy proposals');
  assert.ok(kernelSrc.includes('validateImportTriplePackage'), 'v4 导入走整包严格校验');
  assert.ok(kernelSrc.includes('envelopeContentEqual') && kernelSrc.includes('classifyBodyTransition'),
    '预检重复判定忽略目标 seq、信封比较 + 三态状态机');
  assert.ok(/import_id/.test(kernelSrc), 'ImportSummary 携带稳定 import_id 包指纹');
  const ap = fs.readFileSync(path.join(__dirname, '..', 'apps', 'web', 'src', 'components', 'AppearancePanel.tsx'), 'utf8');
  assert.ok(ap.includes('convergeWalBeforeReset'), '重置前必须先收敛 WAL');
  assert.ok(/便携导出/.test(ap), '便携导出入口存在');
  assert.ok(!/exportData\('full_audit'\)/.test(ap) && !/完整审计导出/.test(ap),
    'P1-3：加密导出封装前撤掉 full_audit 公共下载按钮');
  const preload = fs.readFileSync(path.join(__dirname, '..', 'electron', 'preload.cjs'), 'utf8');
  assert.ok(!/getEventBody|getEventTriples|redactEvent|fullAuditExport/i.test(preload), 'preload 不得暴露通用 EventBody 读取/redaction/full_audit 通道');
  assert.ok(!/forceResetAfterRecovery/.test(preload), 'forceResetAfterRecovery 不进 preload 公共通道');
  assert.ok(!/getLedgerHead/.test(preload), 'boundary-closeout：getLedgerHead 同样不进 preload 公共通道');
  ok('静态守卫：WAL 严格化与三后端统一指纹/原子导入齐备；full_audit 无公共出口；preload 无旁路');

  // 9 boundary-closeout：权威账本头 / omitted→present 补全 / redacted 不复活 / 主进程切点
  // 9.1 getLedgerHead：内联 + 导入存根混合时，头覆盖三层最后一条（getAllEvents().length 会漏存根）
  const s9 = new B.JsonFileStorage(tmpDir());
  const built9 = B.buildCreateAction({ title: '内联种子9', description: 'd9' });
  s9.commitDomain({
    command: 'CreateAction', idempotencyKey: 'k9-inline',
    upsertObjects: [built9.object], appendEvents: [built9.event],
  });
  const inline9 = s9.getAllEvents().length;
  const k9 = new B.Kernel({ storage: s9 });
  const pkg9 = new B.Kernel({ storage: seedFile().storage }).exportAll({ mode: 'full_audit' });
  k9.importFromExport(pkg9);
  const triples9 = s9.getEventTriples();
  const head9 = s9.getLedgerHead();
  assert.strictEqual(head9.next_event_seq, triples9.length, '账本头 next 覆盖内联+存根全部事件');
  assert.strictEqual(head9.last_event_seq, triples9.length - 1, '账本头 last=next-1');
  assert.strictEqual(s9.getAllEvents().length, inline9, '存根不进内联账本');
  assert.ok(inline9 < triples9.length, '内联数组长度确实小于三层总数，证明旧推断会漏');
  assert.deepStrictEqual(
    new B.JsonFileStorage(tmpDir()).getLedgerHead(),
    { next_event_seq: 0, last_event_seq: null, generation: 0 },
    '空库账本头 0/null/0',
  );
  // 9.2 omitted→present 同源补全：计数推进、不增信封、补后全 present
  const src92 = new B.Kernel({ storage: seedFile().storage });
  const full92 = src92.exportAll({ mode: 'full_audit' });
  const portable92 = {
    ...full92, export_mode: 'portable',
    event_triples: {
      envelopes: full92.event_triples.envelopes,
      links: full92.event_triples.links,
      bodies: [],
    },
  };
  const dst92 = new B.Kernel({ storage: new B.JsonFileStorage(tmpDir()) });
  dst92.importFromExport(portable92);
  const envelopeAfterPortable = dst92.storage.getEventTriples().length;
  const restore92 = dst92.importFromExport(full92);
  assert.ok(restore92.content_bodies_restored >= 1, 'omitted→present 计入 content_bodies_restored');
  assert.strictEqual(restore92.events_appended, 0, '补全不追加信封/存根');
  assert.strictEqual(dst92.storage.getEventTriples().length, envelopeAfterPortable, '补全前后信封数不变');
  assert.ok(
    dst92.storage.getEventTriples().every((tr) => !tr.body || tr.body.body_status === 'present'),
    '补全后全部 present',
  );
  // 9.3 redacted → present 永久拒绝（full_audit 也不能复活已擦内容）
  const redactedPkg = JSON.parse(JSON.stringify(full92));
  redactedPkg.event_triples.bodies = redactedPkg.event_triples.bodies.map((b) => ({
    ...b, body_status: 'redacted', payload: null, content_sha256: null,
    redacted_at: '2026-09-10T01:00:00.000Z',
  }));
  const dst93 = new B.Kernel({ storage: new B.JsonFileStorage(tmpDir()) });
  dst93.importFromExport(redactedPkg);
  expectThrow(() => dst93.importFromExport(full92), /擦除|ERASED/i);
  // 9.4 纯函数与静态守卫
  assert.strictEqual(typeof B.classifyBodyTransition, 'function', '三态状态机纯函数进 bundle');
  for (const src of [mem, jf, bs]) {
    assert.ok(src.includes('getLedgerHead') && src.includes('classifyBodyTransition'),
      '三后端均实现权威账本头并共用状态机');
  }
  assert.ok(kernelSrc.includes('content_bodies_restored'), 'Kernel 汇总透传补全计数');
  assert.ok(!/event_parse_failures\s*\+=\s*1[\s\S]{0,120}continue/.test(kernelSrc),
    'P0-1：Kernel 公开导入不得再计数后 continue 吞掉真冲突');
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'electron', 'main.cjs'), 'utf8');
  assert.ok(mainSrc.includes('getLedgerHead'), 'RequestErasure 切点取权威账本头');
  assert.ok(mainSrc.includes('projectGovernanceCurrentState') && mainSrc.includes('governanceCurrentState'),
    'gp:data:state 治理当前态走三层投影，不再 getAllEvents().filter(governance)');
  const adapterSrc = fs.readFileSync(path.join(__dirname, '..', 'packages', 'kernel', 'src', 'storage', 'adapter.ts'), 'utf8');
  assert.ok(adapterSrc.includes('LedgerHead') && adapterSrc.includes('content_bodies_restored'),
    '适配器端口含 LedgerHead 与补全计数');
  ok('boundary-closeout：权威账本头覆盖存根、omitted→present 补全、redacted 不复活、preload 无 getLedgerHead');

  // 10 final-invariant-fix：present→omitted 三层一致才跳过；meta/分配器/账本头加载期闭合；cutoff 排他
  // 10.1 纯函数：present→omitted 仅在信封与关联体都一致时 skip_downgrade，任一被篡改即 conflict
  const presentBody = { body_status: 'present' };
  const omittedBody = { body_status: 'omitted_by_export' };
  assert.strictEqual(
    B.classifyBodyTransition({
      existingBody: presentBody, incomingBody: omittedBody, envelopeEqual: true, linkEqual: true,
    }).kind, 'skip_downgrade',
  );
  assert.strictEqual(
    B.classifyBodyTransition({
      existingBody: presentBody, incomingBody: omittedBody, envelopeEqual: false, linkEqual: true,
    }).kind, 'conflict', '信封被篡改不得静默跳过',
  );
  assert.strictEqual(
    B.classifyBodyTransition({
      existingBody: presentBody, incomingBody: omittedBody, envelopeEqual: true, linkEqual: false,
    }).kind, 'conflict', '关联体被篡改不得静默跳过',
  );
  // 10.2 文件端：三层已持久化时 meta 缺失/错配必须 fail-closed，不按内联事件数回退
  const dir10 = tmpDir();
  const s10 = new B.JsonFileStorage(dir10);
  new B.Kernel({ storage: s10 }).importFromExport(
    new B.Kernel({ storage: seedFile().storage }).exportAll(),
  );
  s10.flush();
  const tripleCount10 = s10.getEventTriples().length;
  assert.ok(tripleCount10 >= 1);
  fs.unlinkSync(path.join(dir10, 'storage-meta.json'));
  expectThrow(() => new B.JsonFileStorage(dir10), /ERR_STORAGE_CORRUPT|storage-meta/);
  const dir10b = tmpDir();
  const s10b = new B.JsonFileStorage(dir10b);
  new B.Kernel({ storage: s10b }).importFromExport(
    new B.Kernel({ storage: seedFile().storage }).exportAll(),
  );
  s10b.flush();
  const metaPath10 = path.join(dir10b, 'storage-meta.json');
  const metaWrap = JSON.parse(fs.readFileSync(metaPath10, 'utf8'));
  metaWrap.data.nextEventSeq = s10b.getEventTriples().length + 2; // 故意偏大
  fs.writeFileSync(metaPath10, JSON.stringify(metaWrap, null, 2));
  expectThrow(() => new B.JsonFileStorage(dir10b), /ERR_STORAGE_CORRUPT|不一致/);
  // 10.3 静态守卫：两后端加载期交叉验证；import-triple 分支带 envelopeEqual/linkEqual；cutoff 排他写死
  for (const src of [jf, bs]) {
    assert.ok(src.includes('dualPersisted') && src.includes('authoritativeNext'),
      '文件/Web 后端均含 dualPersisted 与 authoritativeNext 闭合逻辑');
    assert.ok(src.includes('eventSeqHead'), '加载后 CommitState.eventSeqHead 与账本头交叉核对');
  }
  assert.ok(/present.*omitted[\s\S]{0,400}envelopeEqual[\s\S]{0,200}linkEqual/.test(it),
    'present→omitted 分支必须先校验信封与关联体一致');
  const erasureSrc = fs.readFileSync(
    path.join(__dirname, '..', 'packages', 'kernel', 'src', 'schema', 'domain-erasure.ts'), 'utf8');
  assert.ok(/排他/.test(erasureSrc) && /ledger_seq < cutoff_event_seq/.test(erasureSrc),
    '擦除 Schema 写死 cutoff 排他边界（严格小于）');
  assert.ok(erasureSrc.includes('generation + 1'), '世代排他切点必须 = generation+1（off-by-one 封板修正）');
  assert.ok(mainSrc.includes('排他上界'), '主进程切点注释写死排他语义');
  assert.ok(mainSrc.includes('bundle.buildErasureCutoffs(ledgerHead)'),
    '主进程必须经 buildErasureCutoffs 冻结切点，不得手算 generation');
  // 10.4 运行时：generation=10 → 世代切点 11（请求前世代在范围内、请求自身排除），event 切点不变；上限保护
  const c10 = B.buildErasureCutoffs({ generation: 10, next_event_seq: 20 });
  assert.deepStrictEqual(c10, { cutoff_event_seq: 20, cutoff_generation: 11 });
  assert.ok(10 < c10.cutoff_generation && !(11 < c10.cutoff_generation));
  expectThrow(() => B.buildErasureCutoffs({ generation: Number.MAX_SAFE_INTEGER, next_event_seq: 0 }), /ERR_INVALID_STATE|上限/);
  ok('final-invariant-fix：present→omitted 篡改即 conflict；meta 缺失/错配 fail-closed；cutoff 排他冻结（generation+1）');

  console.log('\nD3a-2 ALL PASS (' + n + ' 组断言)');
})().catch((e) => { console.error('FAIL:', e && e.stack || e); process.exit(1); });
