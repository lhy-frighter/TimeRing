'use strict';
/**
 * M3·D3b-6-2k 专项：§4 F 预解封边界（递归哨兵扫描 / 投影 / preload 边界 /
 * 措辞与状态路由 / 外部 export 边界 / main 恒拒与旧入口不可达）。
 *
 * 开工卡 2026-10-25（§4 F 预解封部分）。硬边界：
 *  - 不移除 main 恒拒；不新增 hard 执行 IPC；不实现确认短语；不开 D3b-6-3 UI；
 *  - 不把外部 portable export 谎称为已删除；
 *  - 不用源码字符串扫描代替所有运行时投影验证（F-B 用生产 storage→view→projection 真跑）。
 *
 * 建库设施复用伞形 verify-m3-d3b.cjs（require.main 守卫下导出，main 不运行）。
 * 隔离 tmp 运行，不触网、不触生产自用库。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const UMB = require(path.join(ROOT, 'scripts', 'verify-m3-d3b.cjs'));
const {
  buildRichActivatedLibrary, makeC1Coordinator, tryPrepare, advanceC1,
  registerHardRequestE, registerScopedSoftRequest, disposeOpaqueQuarantine,
  B2C_SENTINELS, TARGET,
} = UMB;
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
const exists = (dir, f) => fs.existsSync(path.join(dir, f));
const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

/* ═══════════════ F-A：managed-root 递归哨兵扫描 ═══════════════ */

/**
 * 递归扫描产品管理根：普通文件全部读取（不按扩展名跳过）；目录/symlink/不可读项
 * 全部上报不静默；同时检查 UTF-8、UTF-16LE 与 JSON 解码后的字符串叶子。
 * 命中只输出相对路径+类别（不回显完整敏感正文）。扫描失败本身即测试失败。
 */
function scanManagedRoots(rootDir, needles) {
  const hits = [];
  const errors = [];
  const scanText = (text, rel, enc) => {
    for (const [cat, needle] of Object.entries(needles)) {
      if (typeof needle === 'string' && needle.length > 0 && text.includes(needle)) {
        hits.push({ rel, cat, enc });
      }
    }
  };
  const walkJsonLeaves = (v, rel, cb) => {
    if (typeof v === 'string') { cb(v, rel, 'json-leaf'); return; }
    if (Array.isArray(v)) { for (const x of v) walkJsonLeaves(x, rel, cb); return; }
    if (v && typeof v === 'object') {
      for (const k of Object.keys(v)) { cb(k, rel, 'json-key'); walkJsonLeaves(v[k], rel, cb); }
    }
  };
  const checkBuf = (buf, rel) => {
    const u8 = buf.toString('utf8');
    scanText(u8, rel, 'utf8');
    if (buf.length >= 2 && buf.length % 2 === 0) scanText(buf.toString('utf16le'), rel, 'utf16le');
    try {
      walkJsonLeaves(JSON.parse(u8), rel, (t, r, kind) => scanText(t, r + '#' + kind, 'json'));
    } catch { /* 非 JSON 文件正常 */ }
  };
  const walk = (d, rel) => {
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); }
    catch (e) { errors.push({ rel: rel || '.', error: 'readdir:' + (e.code || e.message) }); return; }
    for (const ent of entries) {
      const p = path.join(d, ent.name);
      const r = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(p, r);
      else if (ent.isSymbolicLink()) errors.push({ rel: r, error: 'symlink-not-followed' });
      else if (ent.isFile()) {
        let buf;
        try { buf = fs.readFileSync(p); }
        catch (e) { errors.push({ rel: r, error: 'read:' + (e.code || e.message) }); continue; }
        checkBuf(buf, r);
      } else errors.push({ rel: r, error: 'special-entry' });
    }
  };
  walk(rootDir, '');
  return { hits, errors, roots: [rootDir] };
}

const catsOf = (hits, cat) => hits.filter((h) => h.cat === cat);
const fmtHits = (hits) => hits.slice(0, 5).map((h) => h.rel + '(' + h.cat + '/' + h.enc + ')').join(', ');

/** 收敛一条擦除链到 completed（prepare + 全阶段） */
async function convergeChain(FIX, REQ) {
  const mk = makeC1Coordinator(FIX);
  const prep = await tryPrepare(mk.coordinator, REQ);
  if (prep.error) throw new Error('F 夹具 prepare 失败: ' + prep.error.code + ':' + String(prep.error.message).slice(0, 120));
  const seen = advanceC1(mk.coordinator, REQ, FIX.dataDir);
  if (!seen.includes('journal_committed')) throw new Error('F 夹具未收敛: ' + seen.join('→'));
  return seen;
}

async function sectionManagedRootScan() {
  console.log('\n── F-A：managed-root 递归哨兵扫描（C1 soft / C2 global soft / C3 global hard）──');
  const S = B2C_SENTINELS;
  const NEEDLES = {
    target: S.target, survivor: S.survivor, note: S.note,
    draft: S.draft, view: S.view, quarantine: S.quarantine,
    backup1: S.backup1, backup2: S.backup2,
  };

  /* 正性对照：擦除前扫描器必须能找到哨兵（证明扫描本身有效） */
  {
    const FIX = buildRichActivatedLibrary();
    const pre = scanManagedRoots(FIX.root, NEEDLES);
    // quarantine 记录为密封密文：明文扫描不预期命中（密文洁净 ≠ 密码学证明，两类证据分报）
    ok('F-A0 扫描器正性对照：擦除前 target/survivor/draft/view 明文哨兵全部可定位',
      ['target', 'survivor', 'draft', 'view'].every((c) => catsOf(pre.hits, c).length > 0),
      'found=' + ['target', 'survivor', 'draft', 'view'].filter((c) => catsOf(pre.hits, c).length > 0).join(','));
    ok('F-A0b 扫描无静默跳过（目录/symlink/不可读零错误）', pre.errors.length === 0,
      JSON.stringify(pre.errors.slice(0, 3)));
    ok('F-A0c 扫描命中不回显正文（仅路径+类别）',
      pre.hits.every((h) => typeof h.rel === 'string' && !h.rel.includes(S.target)),
      'leak-free');
  }

  /* C1 scoped soft：target 消失；范围外 survivor/note/draft/view 保留 */
  {
    const FIX = buildRichActivatedLibrary();
    const dir = FIX.dataDir;
    const KINDS = ['growth_object', 'content_body', 'event_content_bodies'];
    // opaque 处置（同 C1 场景：生产 add()/flush）
    {
      const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
      const qLive = new Quarantine.QuarantineStore(FIX.quarantineDir, {
        migrationId: FIX.migrationIdQuarantine, seal: Quarantine.testSealAdapter.seal,
        open: Quarantine.testSealAdapter.open, alg: Quarantine.testSealAdapter.alg,
      });
      disposeOpaqueQuarantine(FIX, qLive, 'f-c1');
    }
    const REQ = registerScopedSoftRequest(dir, 'single_object', 'action:' + TARGET, KINDS, 'k-f-c1-');
    await convergeChain(FIX, REQ);
    const post = scanManagedRoots(FIX.root, NEEDLES);
    ok('F-A1 C1 soft：目标哨兵在产品管理根全部消失',
      catsOf(post.hits, 'target').length === 0, fmtHits(catsOf(post.hits, 'target')));
    ok('F-A2 C1 soft：范围外 survivor/note/draft 哨兵仍在（合法保留）',
      ['survivor', 'note', 'draft'].every((c) => catsOf(post.hits, c).length > 0),
      ['survivor', 'note', 'draft'].filter((c) => catsOf(post.hits, c).length === 0).join(',') || 'all-present');
    // view-cache 是派生缓存：软擦除整桶清除合法（可重建），非按对象过滤
    ok('F-A2b C1 soft：view-cache 整桶清除（派生缓存重建语义，哨兵随之消失）',
      catsOf(post.hits, 'view').length === 0, fmtHits(catsOf(post.hits, 'view')));
    ok('F-A3 C1 soft：quarantine 走 filtered 重密封（正式文件仍在、belongs 记录已移除）',
      fs.existsSync(path.join(FIX.quarantineDir, 'quarantine.json')), 'formal-present');
    ok('F-A4 C1 soft 扫描零静默跳过', post.errors.length === 0, JSON.stringify(post.errors.slice(0, 2)));
    // 密文证据与明文扫描分别报告：备份 ciphertext 内扫不到明文 ≠ 密码学证明
    const cryptoNote = '备份/归档密文扫描洁净 ≠ 不可开封证明——密码学证据见伞形 E2/E3（key_revoked 拒绝恢复/开封）';
    console.log('  [分报] ' + cryptoNote);
  }

  /* C2 global soft：全部 pre-cutoff 哨兵消失 */
  {
    const FIX = buildRichActivatedLibrary();
    const dir = FIX.dataDir;
    {
      const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
      const qLive = new Quarantine.QuarantineStore(FIX.quarantineDir, {
        migrationId: FIX.migrationIdQuarantine, seal: Quarantine.testSealAdapter.seal,
        open: Quarantine.testSealAdapter.open, alg: Quarantine.testSealAdapter.alg,
      });
      disposeOpaqueQuarantine(FIX, qLive, 'f-c2');
    }
    const REQ = registerScopedSoftRequest(dir, 'global', 'all-growth', ['all'], 'k-f-c2-');
    await convergeChain(FIX, REQ);
    // cutoff 后新业务（正性对照：扫描器在收敛后库上仍能找到新哨兵）
    const NEW_SENT = 'SENT-F-C2-POST-Z9';
    {
      const st = new B.JsonFileStorage(dir);
      const built = B.buildCreateAction({ title: 'f-c2-post-' + NEW_SENT });
      const rr = st.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k-f-c2-post',
        fingerprint: B.checksumOf({ t: NEW_SENT }),
        upsertObjects: [B.AnyObjectSchema.parse(built.object)], appendEvents: [built.event],
      });
      if (!rr.receipt.ok) throw new Error('F C2 后新写失败');
    }
    const post = scanManagedRoots(FIX.root, { ...NEEDLES, postNew: NEW_SENT });
    ok('F-A5 C2 global soft：target/survivor/note/draft/view 明文哨兵全部消失',
      ['target', 'survivor', 'note', 'draft', 'view']
        .every((c) => catsOf(post.hits, c).length === 0),
      ['target', 'survivor', 'note', 'draft', 'view']
        .filter((c) => catsOf(post.hits, c).length > 0).map((c) => c + ':' + fmtHits(catsOf(post.hits, c))).join(' | ') || 'clean');
    ok('F-A6 C2 soft 后新建业务哨兵可被扫描定位（收敛后库正性对照）',
      catsOf(post.hits, 'postNew').length > 0, fmtHits(catsOf(post.hits, 'postNew')));
    ok('F-A7 C2 扫描零静默跳过', post.errors.length === 0, JSON.stringify(post.errors.slice(0, 2)));
  }

  /* C3 global hard：原始富 quarantine（whole_delete 正例语义）+ 全哨兵消失 */
  {
    const FIX = buildRichActivatedLibrary();
    const dir = FIX.dataDir;
    const { REQ } = registerHardRequestE(dir, 'k-f-c3-');
    await convergeChain(FIX, REQ); // 原始 quarantine（belongs/clean/opaque）→ whole_delete 整包删除
    const NEW_SENT = 'SENT-F-C3-POST-Y8';
    {
      const st = new B.JsonFileStorage(dir);
      const built = B.buildCreateAction({ title: 'f-c3-post-' + NEW_SENT });
      const rr = st.commitDomain({
        command: 'CreateAction', idempotencyKey: 'k-f-c3-post',
        fingerprint: B.checksumOf({ t: NEW_SENT }),
        upsertObjects: [B.AnyObjectSchema.parse(built.object)], appendEvents: [built.event],
      });
      if (!rr.receipt.ok) throw new Error('F C3 后新写失败');
    }
    const post = scanManagedRoots(FIX.root, { ...NEEDLES, postNew: NEW_SENT });
    ok('F-A8 C3 global hard：所有明文哨兵在产品管理根中消失（含备份密文外无明文残留）',
      ['target', 'survivor', 'note', 'draft', 'view', 'backup1', 'backup2']
        .every((c) => catsOf(post.hits, c).length === 0),
      ['target', 'survivor', 'note', 'draft', 'view', 'backup1', 'backup2']
        .filter((c) => catsOf(post.hits, c).length > 0).map((c) => c + ':' + fmtHits(catsOf(post.hits, c))).join(' | ') || 'clean');
    ok('F-A8b C3 quarantine whole_delete：正式文件已删除（与明文扫描分报的文件级证据）',
      !fs.existsSync(path.join(FIX.quarantineDir, 'quarantine.json')), 'formal-deleted');
    ok('F-A9 C3 hard 后新建业务哨兵在场（扫描器正性 + 新生活合法）',
      catsOf(post.hits, 'postNew').length > 0, fmtHits(catsOf(post.hits, 'postNew')));
    ok('F-A10 C3 扫描零静默跳过', post.errors.length === 0, JSON.stringify(post.errors.slice(0, 2)));
    return { FIX, REQ, dir };
  }
}

/* ═══════════════ F-B：soft/hard 投影（生产 storage→view→projection 真跑）═══════════════ */

function sectionProjections(c3) {
  console.log('\n── F-B：Session/ObjectHistory/Receipt 投影（生产读取端口真跑）──');
  const S = B2C_SENTINELS;

  // 在 C3 hard 完成库上：hard target 不出现在业务列表；hard 后新对象可见
  const dir = c3.dir;
  const store = new B.JsonFileStorage(dir);
  const all = store.getAllObjects();
  ok('F-B1 hard target 不在正常业务列表（对象桶无 TARGET）',
    !all.some((o) => o.id === TARGET), 'present=' + String(all.some((o) => o.id === TARGET)));
  const business = all.filter((o) => o.type === 'action' || o.type === 'note');
  ok('F-B2 业务列表非空（hard 后新对象可见）', business.length > 0, String(business.length));

  // ObjectHistory：hard target 无历史事件可还原正文
  const triplesT = typeof store.getEventTriplesByObject === 'function'
    ? store.getEventTriplesByObject(TARGET) : [];
  ok('F-B3 hard target 无历史事件可还原正文（三层无 TARGET 关联/无 present 体）',
    (!triplesT || triplesT.length === 0)
    || triplesT.every((t) => !t.body || t.body.body_status !== 'present'),
    'triples=' + (triplesT ? triplesT.length : 'n/a'));

  // Receipt 文件字段白名单（永久回执 Schema 冻结面）
  const receiptsDir = path.join(dir, 'erasure-receipts');
  const rcFiles = fs.readdirSync(receiptsDir).filter((f) => f.endsWith('.json'));
  ok('F-B4 hard 完成库 Receipt 恰一份', rcFiles.length === 1, String(rcFiles.length));
  const rcRaw = fs.readFileSync(path.join(receiptsDir, rcFiles[0]), 'utf8');
  const rcObj = JSON.parse(rcRaw);
  const rcAllowedTop = new Set(['schema', 'id', 'type', 'status', 'created_at', 'erasure_request_id',
    'policy_version', 'matrix_version', 'scope_kind', 'scope_commitment', 'cutoff_event_seq',
    'cutoff_generation', 'head_at_execution', 'hard_delete', 'groups', 'evidence_ref',
    'evidence_commitment', 'credential', 'completion', 'completed_at', 'legacy_archive_status',
    'backup_status']);
  const rcTop = Object.keys(rcObj);
  ok('F-B5 Receipt 字段全在冻结白名单内（无目标枚举/无 Evidence 正文）',
    rcTop.every((k) => rcAllowedTop.has(k)),
    rcTop.filter((k) => !rcAllowedTop.has(k)).join(',') || 'whitelist-clean');
  ok('F-B6 Receipt 不携带目标正文/敏感哨兵',
    !rcRaw.includes(S.target) && !rcRaw.includes(S.survivor) && !rcRaw.includes(S.note)
    && !rcRaw.includes(S.backup1), 'sentinel-free');
  ok('F-B7 Receipt credential 只含 alg/key_id/issued_at/hmac（无 key material）',
    Object.keys(rcObj.credential).sort().join(',') === 'alg,hmac,issued_at,key_id',
    Object.keys(rcObj.credential).join(','));

  // readReceiptView 生产投影（真实 configDir = FIX.configDir）
  const RTR = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));
  const reader = RTR.createReceiptReader({
    dataDir: dir, configDir: c3.FIX.configDir, protector: c3.FIX.protector,
  });
  const view = reader.readReceiptView(rcObj.id);
  const viewStr = JSON.stringify(view);
  ok('F-B8 readReceiptView 生产投影四态合法（hard=evidence_revoked）',
    view && view.verification && view.verification.ok === true
    && view.verification.state === 'evidence_revoked',
    view && view.verification && view.verification.state);
  ok('F-B9 视图无 DEK/PlanBody/票据/HMAC key/证据正文/目标哨兵',
    !/wrapped_dek|plan_body|capability|token|hmac_key|evidence_plaintext/i.test(viewStr)
    && !viewStr.includes(S.target), 'view-clean');
}

async function sectionProjectionsSoft() {
  console.log('\n── F-B2：scoped soft 投影（生产 storage→projection 真跑）──');
  const S = B2C_SENTINELS;
  const FIX = buildRichActivatedLibrary();
  const dir = FIX.dataDir;
  {
    const Quarantine = require(path.join(ROOT, 'electron', 'lib', 'migration', 'quarantine.cjs'));
    const qLive = new Quarantine.QuarantineStore(FIX.quarantineDir, {
      migrationId: FIX.migrationIdQuarantine, seal: Quarantine.testSealAdapter.seal,
      open: Quarantine.testSealAdapter.open, alg: Quarantine.testSealAdapter.alg,
    });
    disposeOpaqueQuarantine(FIX, qLive, 'f-rb2');
  }
  const REQ = registerScopedSoftRequest(dir, 'single_object', 'action:' + TARGET,
    ['growth_object', 'content_body', 'event_content_bodies'], 'k-f-rb2-');
  await convergeChain(FIX, REQ);
  const store = new B.JsonFileStorage(dir);
  const all = store.getAllObjects();
  ok('F-B10 soft target 不在业务列表、其余业务对象正常可见',
    !all.some((o) => o.id === TARGET) && all.some((o) => o.type === 'action'),
    'targetPresent=' + String(all.some((o) => o.id === TARGET)));

  // soft 擦除后的关联体不再指回目标（隐私设计：不可重新关联）——ObjectHistory 借历史还原正文不可达
  const triples = store.getEventTriples();
  const linked = triples.filter((t) => t.link && t.link.object_id === TARGET);
  const rowsT = B.projectObjectHistoryRows(triples, TARGET);
  ok('F-B11 soft target 历史不可还原（关联 0 条 + 投影 0 行）',
    linked.length === 0 && rowsT.length === 0,
    'linked=' + linked.length + ' rows=' + rowsT.length);

  // 三态不混同（真实数据）：link-only 对象投影可呈现且无正文；survivor present 正常
  const lo = triples.find((t) => t.envelope.event_id === FIX.ids.linkOnlyEventId);
  const loRows = lo ? B.projectObjectHistoryRows(triples, lo.link.object_id) : [];
  ok('F-B12 link-only 投影可呈现（非空行）且不携带正文哨兵',
    loRows.length > 0 && !JSON.stringify(loRows).includes(S.note),
    'rows=' + loRows.length);
  const surv = triples.filter((t) => t.link && t.link.object_id === FIX.ids.legacySurvivor);
  ok('F-B13 survivor 事件 present 正常可读（合法对象正文不受影响）',
    surv.length > 0 && surv.some((t) => t.body && t.body.body_status === 'present'),
    'triples=' + surv.length);
  // 全量投影无目标正文
  const anyRowsStr = JSON.stringify(B.projectObjectHistoryRows(triples, FIX.ids.legacySurvivor))
    + JSON.stringify(loRows);
  ok('F-B14 投影输出不含已擦目标正文/哨兵', !anyRowsStr.includes(S.target), '');
}

/* ═══════════════ F-C：preload / renderer 禁面 ═══════════════ */

function sectionPreloadBoundary() {
  console.log('\n── F-C：preload/renderer 禁面（机器断言）──');
  const preload = readSrc('electron/preload.cjs');
  // 五方法恰齐 + 无 withdraw
  const five = ['erasureRequests', 'erasureStatus', 'erasurePreview', 'executeErasure', 'erasureAbort'];
  ok('F-C1 preload 恰暴露五个 erasure 方法（无第六个）',
    five.every((m) => preload.includes(m)) && !preload.includes('erasureWithdraw'));
  const erasureBlock = preload.slice(preload.indexOf('erasureRequests'));
  ok('F-C2 preload erasure 桥内无其他 erasure 键',
    !/(erasure[A-Z]\w+)\s*:/.test(erasureBlock.replace(/erasureRequests|erasureStatus|erasurePreview|executeErasure|erasureAbort/g, '')),
    '');
  // 禁面标识符
  const forbidden = ['wrapped_dek', 'plan_body', 'PlanBody', 'erasure-journal', 'erasure-plan-',
    'issueErasureCapability', 'createErasureCapabilityRegistry', 'capabilityToken',
    'openEvidence', 'sealEvidence', 'revokeEvidence', 'hmacKey', 'loadOrCreate',
    'commitFormalState', 'stageFormalState', 'verifySettlementChain', 'hardDelete'];
  const hits = forbidden.filter((t) => preload.includes(t));
  ok('F-C3 preload 无 DEK/PlanBody/journal/票据/证据/HMAC/结算原语/直达 hardDelete 标识符',
    hits.length === 0, hits.join(','));
  // renderer 侧 erasure 消费文件（静态门只扫代码不扫注释：措辞纪律注释本身含 HMAC/journal 字样）
  const panel = readSrc('apps/web/src/components/ErasurePanel.tsx');
  const routing = readSrc('apps/web/src/lib/erasure-routing.ts');
  const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  // 标识符精度：裸词 dek 出现在设计稿批准的用户文案；journal_phase 是脱敏视图合法只读字段；
  // D3b-6-3 演进：capability 作为能力报告**展示投影**（HardCapabilityView 只读视图）是批准
  // 消费口径——禁面针对计算原语（probe/build 函数）与密钥/计划/票据/结算内部，不针对视图类型名
  const webForbidden = ['wrapped_dek', '\\.dek\\b', 'dek_', 'plan_body', 'planbody',
    'journal(?!_phase)', 'probeGroupCapability', 'buildHardDelete', 'buildHardDeleteAvailableGroups',
    'token', 'hmac', 'evidencebody', 'commitformalstate'];
  const webHits = [panel, routing].flatMap((src) => webForbidden.filter((t) => new RegExp(t, 'i').test(stripComments(src))));
  ok('F-C4 renderer 只消费脱敏 view 与能力展示投影（无 DEK/PlanBody/票据/HMAC/证据/能力计算原语）',
    webHits.length === 0, [...new Set(webHits)].join(','));
  // 错误只展示稳定码（组件 catch 块不回显 err.stack/路径）
  ok('F-C5 错误展示只走稳定码与脱敏 message（不回显 stack/路径）',
    !/\.stack|err\.path|error\.path/.test(panel), '');
}

/* ═══════════════ F-D：措辞与状态路由 ═══════════════ */

function sectionWordingAndRouting() {
  console.log('\n── F-D：预解封 UI 语义（main 恒拒 + 真实路由执行 + 措辞）──');
  const mainSrc = readSrc('electron/main.cjs');
  // D3b-6-3 演进：恒拒已替换为生产判定链；历史码保留在稳定码映射
  ok('F-D1 main hard 执行必经确认门（短语校验链在场；历史码仅存映射）',
    mainSrc.includes('ErasureConfirmation.verifyHardDeletePhrase')
    && mainSrc.includes('ERR_ERASURE_HARD_DELETE_BLOCKED')
    && !mainSrc.includes('rt.HARD_DELETE_BLOCKED_CODE'));
  ok('F-D2 hard 新开 prepare 必经预览绑定与一次性授权（drive 传 authorizePrepare）',
    mainSrc.includes('authorizePrepare,') && mainSrc.includes('hardDeleteAuthLedger.consume'), '');
  // 真实路由执行：classifyCompletedReceipt（损坏回执→稳定 receipt_error）
  const RTR = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-runtime.cjs'));
  const corrupt = RTR.classifyCompletedReceipt({ receipt_ref: 'rc-x' }, () => { throw Object.assign(new Error('corrupt'), { code: 'ERR_ERASURE_RECEIPT_CORRUPT' }); });
  ok('F-D3 Receipt 损坏 → classifyCompletedReceipt 稳定 receipt_error（真实执行）',
    corrupt.receipt_error && corrupt.receipt_error.code === 'ERR_ERASURE_RECEIPT_CORRUPT',
    corrupt.receipt_error && corrupt.receipt_error.code);
  const missing = RTR.classifyCompletedReceipt({}, () => null);
  ok('F-D4 Receipt 缺失 → ERR_ERASURE_RECEIPT_MISSING（completed 不无限处理中）',
    missing.receipt_error && missing.receipt_error.code === 'ERR_ERASURE_RECEIPT_MISSING', '');
  // UI：soft 不使用 hard 专属措辞（措辞只在 hard 分支出现）
  const panel = readSrc('apps/web/src/components/ErasurePanel.tsx');
  const hardOnly = ['不可恢复', '彻底删除'];
  const bad = hardOnly.filter((w) => {
    // 剥注释后逐行：hard 语境 = hard/expectPhrase/evidence_revoked（S5 回执页 hard-only 态文案）
    const codeOnly = panel.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    return codeOnly.split('\n').some((l) => l.includes(w) && !/hard|expectPhrase|evidence_revoked/.test(l));
  });
  ok('F-D5 hard 专属措辞只出现在 hard 语境（soft 无“不可恢复/彻底删除”）',
    bad.length === 0, bad.join(';'));
  // recovery_required / processing 唯一恢复动作（结构性断言）：
  // D3b-6-3 缺口修复演进：崩溃重启后请求可能停在 processing 且 recovery_required=false
  // （bootstrap_decision=resume_or_repair_only），旧逻辑仍渲染"预览执行闭包…"，
  // 而 preview 对 processing 必抛 ERR_ERASURE_PHASE ⇒ 用户无合法入口。
  // 恢复条件因此扩为 `request_status === 'processing' || recovery_required`。
  // 判定（不依赖脆弱的索引切片）：把详情卡的按钮三元链规整成单行后，
  // 断言「恢复条件 → 继续修复 → 预览条件 → 预览文案」的**顺序与归属**，
  // 且"继续修复"与"预览执行闭包"之间必须出现预览分支的条件文本（证明二者互斥）。
  const flat = panel.replace(/\s+/g, ' ');
  const condRec = "request.request_status === 'processing' || request.recovery_required ?";
  const condPrev = "avail.kind === 'ready' ?";
  // 注意 JSX 规整后按钮文本与闭合标签之间会留一个空格（`继续修复 </button>`），
  // 因此锚点只取文本本身，不带 '<'。
  const iRec = flat.indexOf(condRec);
  const iResume = flat.indexOf('继续修复', iRec >= 0 ? iRec : 0);
  const iPrevCond = flat.indexOf(condPrev, iResume >= 0 ? iResume : 0);
  const iPrevText = flat.indexOf('预览执行闭包', iPrevCond >= 0 ? iPrevCond : 0);
  const gateOk = iRec >= 0 && iResume > iRec && iPrevCond > iResume && iPrevText > iPrevCond;
  // 互斥性：恢复分支段（iRec..iPrevCond）内不得出现预览入口
  const recSeg = (iRec >= 0 && iPrevCond > iRec) ? flat.slice(iRec, iPrevCond) : '';
  ok('F-D6 processing/recovery_required 只有“继续修复”一个恢复动作（无并排执行入口）',
    gateOk && recSeg.includes('继续修复') && !recSeg.includes('预览执行闭包')
    && !recSeg.includes('onPreview'),
    'chain=' + gateOk + ' seg=' + (recSeg ? (recSeg.length + 'B') : 'missing'));
  // 旧 Kernel.hardDelete 与文档入口不可达
  const entry = readSrc('scripts/kernel-main-entry.ts');
  ok('F-D7 vendor 入口不导出 hardDelete（旧接口不可达）',
    !/\bhardDelete\b/.test(entry), '');
  ok('F-D8 preload/renderer 无 hardDelete 调用（历史入口不可达）',
    !/\bhardDelete\s*\(/.test(readSrc('electron/preload.cjs'))
    && !/\bhardDelete\s*\(/.test(panel), '');
}

/* ═══════════════ F-E：外部 export 边界 ═══════════════ */

async function sectionExternalExportBoundary() {
  console.log('\n── F-E：外部 export 边界（external residue 与回灌拒绝）──');
  const S = B2C_SENTINELS;
  const FIX = buildRichActivatedLibrary();
  const dir = FIX.dataDir;
  // 擦除前正式导出两档
  const storePre = new B.JsonFileStorage(dir);
  const kernelPre = new B.Kernel({ storage: storePre });
  const fullPkg = kernelPre.exportAll({ mode: 'full_audit' });
  const portPkg = kernelPre.exportAll({ mode: 'portable' });
  // 外部化：用户把导出保存到产品目录之外
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-f-ext-'));
  const extFile = path.join(extDir, 'user-external-export.json');
  fs.writeFileSync(extFile, JSON.stringify(fullPkg));
  ok('F-E1 外部 full_audit 副本保留目标明文（设计行为：external residue）',
    fs.readFileSync(extFile, 'utf8').includes(S.target), '');
  ok('F-E2 portable 档不携带 present 正文（密文职责在 full_audit）',
    !portPkg.event_triples || portPkg.event_triples.bodies.length === 0,
    'bodies=' + (portPkg.event_triples ? portPkg.event_triples.bodies.length : 'n/a'));

  // hard 收敛
  const { REQ } = registerHardRequestE(dir, 'k-f-e-');
  await convergeChain(FIX, REQ);

  // 管理根扫描不含目标（外部文件不计入管理根）
  const NEEDLES = { target: S.target };
  const post = scanManagedRoots(FIX.root, NEEDLES);
  ok('F-E3 管理根扫描洁净（外部 export 不统计为扫描失败）',
    post.hits.length === 0 && post.errors.length === 0, fmtHits(post.hits));
  const extScan = scanManagedRoots(extDir, NEEDLES);
  ok('F-E4 外部副本明确标记为 external residue（独立目录可定位、含目标明文）',
    extScan.hits.filter((h) => h.cat === 'target').length > 0, fmtHits(extScan.hits));

  // 回灌拒绝（真实生产行为，与 E1-b 同口径）
  const storeAfter = new B.JsonFileStorage(dir);
  let importErr = null;
  try { new B.Kernel({ storage: storeAfter }).importFromExport(fullPkg); }
  catch (e) { importErr = e; }
  ok('F-E5 外部副本不可回灌同一已擦除 lineage（ERR_CONTENT_ERASED 整包拒绝）',
    !!importErr && importErr.code === 'ERR_CONTENT_ERASED',
    importErr ? importErr.code : 'NO ERROR');
  ok('F-E6 回灌拒绝零复活（TARGET 不在对象桶）', !storeAfter.getObject(TARGET), '');
  fs.rmSync(extDir, { recursive: true, force: true });
}

/* ═══════════════ F-F：main 恒拒与旧入口不可达 ═══════════════ */

function sectionMainBlockAndLegacyEntries() {
  console.log('\n── F-F：main 恒拒与旧入口不可达 ──');
  const mainSrc = readSrc('electron/main.cjs');
  const erasureChannels = (mainSrc.match(/gp:data:[\w-]*erasure[\w-]*|gp:data:execute-erasure/g) || []);
  const uniq = [...new Set(erasureChannels)];
  ok('F-F1 main 恰五个擦除通道（无新增 hard 执行 IPC）',
    uniq.length === 5 && uniq.includes('gp:data:erasure-abort'),
    uniq.join(','));
  ok('F-F2 无 withdraw 死通道', !mainSrc.includes('erasure-withdraw'), '');
  ok('F-F3 main 确认门在场且无第二执行通道（短语/预览形状预检/一次性授权 + prepare 内实质核对）',
    mainSrc.includes('ErasureConfirmation.verifyHardDeletePhrase')
    && mainSrc.includes('ErasureConfirmation.assertPreviewRefShape')
    && mainSrc.includes('hardDeleteAuthLedger.consume')
    // D3b-6-3 修复后：预览承诺的**实质核对**下移到 coordinator.prepare
    // （构造出本次实际候选计划后从该计划源事实重算，避免检查/执行两份计划脱节）
    && mainSrc.includes('options.expectedPreviewCommitment')
    && readSrc('electron/lib/erasure/erasure-coordinator.cjs')
      .includes('ERR_ERASURE_PREVIEW_STALE'), '');
  const bundle = readSrc('electron/vendor/kernel-main.cjs');
  // 旧 Kernel.hardDelete 是 MVP 遗留方法（设计冻结“永久不解封”，非删除）——
  // 断言其不可达：main/preload/renderer 零调用，且未被改造为 D3b 执行入口（不引用协调器/回执）
  ok('F-F4 旧 Kernel.hardDelete 永久不可达（产品表面零调用 + 仍是 legacy 语义）',
    !/\.hardDelete\s*\(/.test(mainSrc)
    && !/\.hardDelete\s*\(/.test(readSrc('electron/preload.cjs'))
    && !/\.hardDelete\s*\(/.test(readSrc('apps/web/src/components/ErasurePanel.tsx'))
    && !/coordinator|ErasureReceipt|runNextStage/.test(bundle.slice(bundle.indexOf('hardDelete(id)'), bundle.indexOf('hardDelete(id)') + 900)),
    'unreachable+legacy');
  ok('F-F5 短语实现只在主进程校验（renderer 仅输入交互，无本地放行/无新通道）',
    mainSrc.includes('verifyHardDeletePhrase')
    && readSrc('electron/preload.cjs').includes('erasurePreview')
    && (readSrc('electron/preload.cjs').match(/erasure[A-Z]\w*\s*:/g) || [])
      .filter((k) => !['erasureRequests:', 'erasureStatus:', 'erasurePreview:', 'executeErasure:', 'erasureAbort:'].includes(k)).length === 0, '');
}

/* ═══════════════ main ═══════════════ */

(async () => {
  try {
    const c3 = await sectionManagedRootScan();
    sectionProjections(c3);
    await sectionProjectionsSoft();
    sectionPreloadBoundary();
    sectionWordingAndRouting();
    await sectionExternalExportBoundary();
    sectionMainBlockAndLegacyEntries();
    console.log('\nVERIFY_M3_D3B6_F_PASS (' + pass + ' assertions)');
  } catch (e) {
    console.error('VERIFY_M3_D3B6_F_FAIL:', e && e.stack ? e.stack : e);
    process.exit(1);
  }
})();
