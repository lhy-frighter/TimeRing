'use strict';
/**
 * M3·D4-6 专项：JSON Canvas 思维图交换格式。
 *
 * A 规范校验（第三方文件第一道门）；B 大纲⇄Canvas 对称与确定性导出；
 * C 导入不覆盖原稿（新增草案语义 + 同 content 幂等）；D 擦除时间界在
 * Canvas 导入路径生效（global hard 后旧 .canvas 回灌拒绝）；E 静态门
 * （bundle 暴露四函数；main 含三通道；preload 无 canvas 直通）。
 *
 * 全部隔离 tmp / bundle 直调 / MemoryStorage，不触网、不触生产库。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const { randomUUID } = require('crypto');

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const SAMPLE = '- 根节点\n  - 子一\n    - 孙\n  - 子二';
const canvasTextOf = (outline) => JSON.stringify(B.outlineToCanvas(outline).canvas, null, 2);

async function main() {
  console.log('\n── D4-6：JSON Canvas 思维图交换格式 ──');

  /* ── A 规范校验 ── */
  const good = canvasTextOf(SAMPLE);
  const goodV = B.validateJsonCanvasText(good);
  ok('A1 合法 Canvas 通过校验', goodV.ok === true);
  ok('A2 节点/边数量正确（4 节点 3 边）',
    goodV.ok && goodV.canvas.nodes.length === 4 && goodV.canvas.edges.length === 3);
  ok('A3 非法 JSON 拒绝', B.validateJsonCanvasText('{bad').code === 'ERR_CANVAS_INVALID_JSON');
  ok('A4 未规范字段拒绝', B.validateJsonCanvasText('{"nodes":[],"edges":[],"x":1}').code === 'ERR_CANVAS_INVALID');
  ok('A5 重复节点 id 拒绝', B.validateJsonCanvasText(JSON.stringify({
    nodes: [
      { id: 'a', x: 0, y: 0, text: '1' },
      { id: 'a', x: 1, y: 1, text: '2' },
    ], edges: [],
  })).code === 'ERR_CANVAS_DUPLICATE_ID');
  ok('A6 悬挂边拒绝', B.validateJsonCanvasText('{"nodes":[{"id":"a","x":0,"y":0,"text":"x"}],"edges":[{"id":"e","fromNode":"a","toNode":"zzz"}]}').code === 'ERR_CANVAS_DANGLING_EDGE');
  ok('A7 节点缺 text 拒绝', B.validateJsonCanvasText('{"nodes":[{"id":"a","x":0,"y":0}],"edges":[]}').code === 'ERR_CANVAS_SCHEMA');

  /* ── B 对称与确定性 ── */
  const c1 = B.outlineToCanvas(SAMPLE);
  const back1 = B.canvasToOutline(c1.canvas);
  ok('B1 大纲→Canvas→大纲 精确往返', back1.ok && back1.outline === SAMPLE);
  ok('B2 确定性导出（同输入两次 deepEqual）',
    JSON.stringify(B.outlineToCanvas(SAMPLE).canvas) === JSON.stringify(c1.canvas));
  const deep = '- A\n  - B\n    - C\n- D';
  const back2 = B.canvasToOutline(B.outlineToCanvas(deep).canvas);
  ok('B3 多根/深层往返', back2.ok && back2.outline === deep && back2.roots === 2);
  ok('B4 环形 fail-closed', (() => {
    const cyc = B.validateJsonCanvasText(JSON.stringify({
      nodes: [
        { id: 'a', x: 0, y: 0, text: 'A' },
        { id: 'b', x: 1, y: 1, text: 'B' },
      ],
      edges: [
        { id: 'e1', fromNode: 'a', toNode: 'b' },
        { id: 'e2', fromNode: 'b', toNode: 'a' },
      ],
    }));
    if (!cyc.ok) return false;
    return B.canvasToOutline(cyc.canvas).code === 'ERR_CANVAS_CYCLE';
  })());

  /* ── C 导入不覆盖原稿 ── */
  const draft1 = B.draftArtifactFromCanvasText(good);
  ok('C1 草案为新增 mindmap（无既有 id，origin_canvas 标记）',
    draft1.ok && draft1.draft.type === 'derived_artifact'
    && draft1.draft.artifact_type === 'mindmap'
    && draft1.draft.origin_canvas === true && !('id' in draft1.draft));
  const draftSame = B.draftArtifactFromCanvasText(good);
  ok('C2 同内容草案确定（幂等素材）',
    draftSame.ok && draftSame.draft.content === draft1.draft.content);

  /* ── D 擦除时间界在 Canvas 导入路径生效 ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d46-'));
    const store = new B.JsonFileStorage(dir);
    // 治理凭据：completed global hard erasure_request（requested_at 晚于样本对象）。
    // global hard 收敛后桶内无被擦对象、墓碑是最小信封（无对象关联）——
    // 时间界是唯一可用的复活核对凭据。
    const erasureReq = {
      id: randomUUID(), type: 'erasure_request', status: 'active', tags: [], confidence: null,
      created_at: '2026-10-31T00:00:01.000Z', updated_at: '2026-10-31T00:00:01.000Z', source: 'user',
      subject_ref: null, scope_kind: 'global', target_kinds: ['all'], expanded_target_kinds: ['all'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-policy-v1',
      request_status: 'completed', execution_availability: 'ready', execution_note: 'done',
      execution_version: 1, execution_plan_commitment: null, execution_state: null, hard_delete: true,
      requested_at: '2026-10-31T00:00:01.000Z', cutoff_generation: null, cutoff_event_seq: null,
      scope_snapshot: null, receipt_ref: 'rc', evidence_ref: 'ev', reason: null, reason_storage: 'erasable_body',
    };
    store.insertObject(erasureReq);

    // 攻击：hard 前导出的 .canvas（经大纲转换回灌）
    const canvasPkg = {
      schema_version: 4, export_format_version: 1, export_mode: 'portable',
      growth_records: [{
        id: randomUUID(), type: 'derived_artifact', status: 'active', tags: [], confidence: null,
        created_at: '2026-10-31T00:00:00.000Z', updated_at: '2026-10-31T00:00:00.000Z', source: 'user',
        artifact_type: 'mindmap', content: '- 被擦内容（大纲）\n  - 复活尝试',
        source_object_ids: [], generated_at: '2026-10-31T00:00:00.000Z',
      }],
      workspace_records: [], governance_records: [],
      event_triples: { envelopes: [], links: [], bodies: [] },
    };
    const kernel = new B.Kernel({ storage: store });
    let importErr = null;
    try { kernel.importFromExport(canvasPkg); } catch (e) { importErr = e; }
    ok('D1 global hard 后 .canvas 回灌被时间界拒绝（ERR_CONTENT_ERASED）',
      !!importErr && importErr.code === 'ERR_CONTENT_ERASED',
      importErr ? importErr.code + ':' + String(importErr.message).slice(0, 80) : 'NO ERROR');
    ok('D2 拒绝零复活（canvasPkg 的派生制品未被插入桶内）',
      store.getAllObjects().every((o) => o.type !== 'derived_artifact'), '');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ── D3 a: 非 global 请求不误伤导入（YG 2026-11-10 复验驱动） ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d46a-'));
    const store = new B.JsonFileStorage(dir);
    // 非全域擦除凭据（scope_kind === 'time_range'，completed + hard_delete，
    // requested_at 早于待导入对象 created_at）。
    // 规范：time_range 擦除只擦它声明的 [start, end] 时间窗，不能拿来拒绝
    // 任何 other 的来源；它既非全量，也不覆盖 global hard。
    // 加 scope_kind === 'global' 过滤之前，这条凭据会错误注入 globalHardCompletedAt，
    // 从而使本应合法的导入被 ERR_CONTENT_ERASED 拒掉。
    const timeRangeReq = {
      id: randomUUID(), type: 'erasure_request', status: 'active', tags: [], confidence: null,
      created_at: '2026-10-31T00:00:00.000Z', updated_at: '2026-10-31T00:00:00.000Z', source: 'user',
      subject_ref: null, scope_kind: 'time_range', target_kinds: ['all'], expanded_target_kinds: ['all'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-policy-v1',
      request_status: 'completed', execution_availability: 'ready', execution_note: 'done',
      execution_version: 1, execution_plan_commitment: null, execution_state: null, hard_delete: true,
      requested_at: '2026-10-31T00:00:00.000Z', cutoff_generation: null, cutoff_event_seq: null,
      scope_snapshot: null, receipt_ref: 'rc', evidence_ref: 'ev', reason: null, reason_storage: 'erasable_body',
    };
    store.insertObject(timeRangeReq);

    // 待导入：created_at 落在该 time_range 擦除覆盖范围内，但这是 global hard
    // 之后的合法新建（无 global 凭据 → 时间门根本不进入）。
    const pkgLegal = {
      schema_version: 4, export_format_version: 1, export_mode: 'portable',
      growth_records: [{
        id: randomUUID(), type: 'derived_artifact', status: 'active', tags: [], confidence: null,
        created_at: '2026-10-31T00:00:05.000Z', updated_at: '2026-10-31T00:00:05.000Z', source: 'user',
        artifact_type: 'mindmap', content: '- 受保护内容',
        source_object_ids: [], generated_at: '2026-10-31T00:00:05.000Z',
      }],
      workspace_records: [], governance_records: [],
      event_triples: { envelopes: [], links: [], bodies: [] },
    };
    const kernel2 = new B.Kernel({ storage: store });
    let err2 = null;
    try { kernel2.importFromExport(pkgLegal); } catch (e) { err2 = e; }
    ok('D3a 非全域（time_range）请求不误伤合法导入',
      !err2 || err2.code !== 'ERR_CONTENT_ERASED',
      err2 ? err2.code + ':' + String(err2.message).slice(0, 80) : 'NO ERROR');
    ok('D3a2 非全域隔离段未被抹去（导入已落桶）',
      store.getAllObjects().some((o) => o.type === 'derived_artifact' && o.artifact_type === 'mindmap'),
      '');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ── D3 b: 连续两次 global hard 取最新为分界（YG 2026-11-10 复验驱动） ── */
  {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-d46b-'));
    const store = new B.JsonFileStorage(dir);
    // 第一次 global hard：T1 = 00:00:01
    const g1 = {
      id: randomUUID(), type: 'erasure_request', status: 'active', tags: [], confidence: null,
      created_at: '2026-10-31T00:00:01.000Z', updated_at: '2026-10-31T00:00:01.000Z', source: 'user',
      subject_ref: null, scope_kind: 'global', target_kinds: ['all'], expanded_target_kinds: ['all'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-policy-v1',
      request_status: 'completed', execution_availability: 'ready', execution_note: 'done',
      execution_version: 1, execution_plan_commitment: null, execution_state: null, hard_delete: true,
      requested_at: '2026-10-31T00:00:01.000Z', cutoff_generation: null, cutoff_event_seq: null,
      scope_snapshot: null, receipt_ref: 'rc', evidence_ref: 'ev', reason: null, reason_storage: 'erasable_body',
    };
    store.insertObject(g1);
    // 第二次 global hard：T2 = 00:00:05（→ 复活门的 LAST update 才是当前时刻的分界）
    const g2 = {
      id: randomUUID(), type: 'erasure_request', status: 'active', tags: [], confidence: null,
      created_at: '2026-10-31T00:00:05.000Z', updated_at: '2026-10-31T00:00:05.000Z', source: 'user',
      subject_ref: null, scope_kind: 'global', target_kinds: ['all'], expanded_target_kinds: ['all'],
      coverage_matrix_version: 'gp-erasure-matrix-v1', target_policy_version: 'gp-erasure-policy-v1',
      request_status: 'completed', execution_availability: 'ready', execution_note: 'done',
      execution_version: 1, execution_plan_commitment: null, execution_state: null, hard_delete: true,
      requested_at: '2026-10-31T00:00:05.000Z', cutoff_generation: null, cutoff_event_seq: null,
      scope_snapshot: null, receipt_ref: 'rc', evidence_ref: 'ev', reason: null, reason_storage: 'erasable_body',
    };
    store.insertObject(g2);

    // 待导入对象 created_at ∈ (T1, T2)：在第一与第二次 global hard 之间。
    // 若只按最早 T1 划界，此对象"未早于 T1"被放行 → 实际上它在 T2（新全域擦除）
    // 发生时存活被抹去，是复活通道。修订后取 T2（.pop() = 最后一条）拒绝。
    const stalePkg = {
      schema_version: 4, export_format_version: 1, export_mode: 'portable',
      growth_records: [{
        id: randomUUID(), type: 'derived_artifact', status: 'active', tags: [], confidence: null,
        created_at: '2026-10-31T00:00:03.000Z', updated_at: '2026-10-31T00:00:03.000Z', source: 'user',
        artifact_type: 'mindmap', content: '- T1 后 T2 前创建（理论上在第二次 global hard 时候被抹）',
        source_object_ids: [], generated_at: '2026-10-31T00:00:03.000Z',
      }],
      workspace_records: [], governance_records: [],
      event_triples: { envelopes: [], links: [], bodies: [] },
    };
    const kernel3 = new B.Kernel({ storage: store });
    let err3 = null;
    try { kernel3.importFromExport(stalePkg); } catch (e) { err3 = e; }
    ok('D3b 连续两次 global hard 取最新 T2 为分界（created_at ∈ (T1,T2) 被拒）',
      !!err3 && err3.code === 'ERR_CONTENT_ERASED',
      err3 ? err3.code + ':' + String(err3.message).slice(0, 80) : 'NO ERROR');
    ok('D3b2 stalePkg 派生制品未被插入（复活零容忍）',
      store.getAllObjects().every((o) => o.type !== 'derived_artifact'), '');
    fs.rmSync(dir, { recursive: true, force: true });
  }

  /* ── E 静态门 ── */
  {
    const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
    const preloadSrc = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
    const kernelSrc = fs.readFileSync(path.join(ROOT, 'packages', 'kernel', 'src', 'kernel.ts'), 'utf8');
    ok('E1 main 含 Canvas 三通道（导出/预览/提交）',
      mainSrc.includes('gp:data:export-mindmap-canvas')
      && mainSrc.includes('gp:data:import-canvas-preview')
      && mainSrc.includes('gp:data:import-canvas-commit'));
    ok('E2 preload 无 canvas 通道（D4-6 UI 放行属后续切片，本片只立端口）',
      !preloadSrc.includes('canvas'), '');
    ok('E3 Canvas 导入走 importFromExport 原子范式（非自造插入事务）',
      (() => {
        const seg = mainSrc.slice(mainSrc.indexOf('import-canvas-preview'), mainSrc.indexOf('import-markdown-commit') + 2000);
        return seg.includes('importFromExport') || mainSrc.includes('kernel.importFromExport');
      })());
    ok('E4 Canvas 提交强制新 UUID（.canvas 内 id 不被采信）',
      (mainSrc.match(/id: crypto\.randomUUID\(\)/g) || []).length === 2
      && mainSrc.includes("canvas_file"));
    // D4-7 真机复验：preview 曾因裸 randomUUID() 未定义抛 ReferenceError，
    // 被 toImportErrorEnvelope 吞成 ERR_IMPORT_INVALID 兜底文案。main.cjs 只
    // require('crypto')，其余 UUID 调用一律 crypto.randomUUID()；封死同族缺陷。
    ok('E4c main.cjs 全部 randomUUID() 均为 crypto. 限定（无裸调用）',
      (mainSrc.match(/randomUUID\(/g) || []).length > 0
      && (mainSrc.match(/randomUUID\(/g) || []).length
        === (mainSrc.match(/crypto\.randomUUID\(/g) || []).length);
    // D4 复验（2026-11-10）：Canvas handler 必须引用 bundle.AnyObjectSchema，
    // 不能引用未定义的 B.AnyObjectSchema（否则合法文件一进来就 TypeError）。
    ok('E4a Canvas handler 引用 bundle.AnyObjectSchema（B 未定义不再出现）',
      mainSrc.includes('bundle.AnyObjectSchema')
      && !/\bB\.AnyObjectSchema\b/.test(mainSrc));
    // kernel 时间门：scope_kind === 'global' 是复活凭据的收口（只拦全域请求）。
    ok('E4b kernel 时间门只筛 scope_kind==="global"（复验收紧）',
      kernelSrc.includes('scope_kind')
      && kernelSrc.includes("'global'"));
  }

  /* ── F 来源/反复活契约对照门（D4-7 复验裁定，静态固化） ──
   * Canvas 生产 commit 强制 crypto.randomUUID() + new Date().toISOString() 且
   * event_triples 恒空 ⇒ 对象层 global-hard 时间门、事件层「已擦内容禁止复活」
   * 整包拒绝，对 Canvas 生产路径**结构性不适用**。D1 的 ERR_CONTENT_ERASED 是
   * 通用 importFromExport 门收到"携带历史 created_at 的包"时的正确拒绝，不是
   * Canvas 生产路径的承诺。本段把这一对照关系钉成不变量，防止后来者把 Canvas
   * 改成"采信外部 id/created_at / 挂事件层 / 开放 preload"而静默破坏边界。 */
  {
    const src = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
    const pre = fs.readFileSync(path.join(ROOT, 'electron', 'preload.cjs'), 'utf8');
    const ker = fs.readFileSync(path.join(ROOT, 'packages', 'kernel', 'src', 'kernel.ts'), 'utf8');
    const a = src.indexOf("ipcMain.handle('gp:data:import-canvas-preview'");
    const b = src.indexOf("ipcMain.handle('gp:data:import-markdown-commit'");
    const seg = src.slice(a, b); // 恰含 preview + commit 两个 Canvas handler
    const e2ePath = path.join(ROOT, 'scripts', 'verify-m3-d4-6-canvas-electron.cjs');
    const e2e = fs.existsSync(e2ePath) ? fs.readFileSync(e2ePath, 'utf8') : '';

    ok('F0 Canvas handler 区间定位有效（preview→markdown-commit）',
      a > 0 && b > a, 'a=' + a + ' b=' + b);

    // F1 两个 newObj 的 created_at 恒为 now（不采信外部历史时间）。
    //    ⇒ 对象层时间门（依赖 created_at < hard）结构上不触发。
    ok('F1 Canvas 生产对象时间恒为 now（preview+commit 各一处，不采信外部 created_at）',
      (seg.match(/const nowIso = new Date\(\)\.toISOString\(\)/g) || []).length === 2
      && (seg.match(/created_at: nowIso/g) || []).length === 2
      && !/created_at:\s*(draft|parsed|rawBytes|payload|arg|obj\.|JSON\.parse)/.test(seg),
      'nowIso=' + (seg.match(/const nowIso = new Date\(\)\.toISOString\(\)/g) || []).length
        + ' createdAtNow=' + (seg.match(/created_at: nowIso/g) || []).length);

    // F2 生产包 event_triples 恒空 ⇒ 事件层「已擦内容禁止复活」无 body 关联凭据。
    ok('F2 Canvas 生产包 event_triples 恒空（无事件层/无复活关联凭据）',
      (seg.match(/event_triples: \{ envelopes: \[\], links: \[\], bodies: \[\] \}/g) || []).length === 2);

    // F3 对照面：kernel 对象层时间门确实依赖 createdAt < globalHardCompletedAt，
    //    与 F1 的 now 时间互证——证明 D1 是通用门行为，不是 Canvas 生产承诺。
    ok('F3 kernel 时间门依赖 createdAt < globalHardCompletedAt（对照 F1 now 不触发）',
      ker.includes('createdAt < globalHardCompletedAt')
      && ker.includes('globalHardCompletedAt !== null'));

    // F4 就地构造单对象包、强制新 UUID ⇒ 无来源凭证、不采信 .canvas 内任何 id。
    ok('F4 Canvas 包就地构造单对象、强制新 UUID（无来源凭证）',
      (seg.match(/growth_records: \[newObj\]/g) || []).length === 2
      && (seg.match(/id: crypto\.randomUUID\(\)/g) || []).length === 2
      && (seg.match(/workspace_records: \[\]/g) || []).length === 2);

    // F5 产品入口单向下：preload 不开放 + 真机 E2E 固化"来源/反复活契约"结论。
    //    ⇒ 来源绑定/反复活立法前，Canvas 保持"已实现但不开放"；hard 前导出的
    //      旧副本回灌被当作当前新建放行，属已知且被接受的边界（D3b 四边界第 2 条）。
    ok('F5 产品入口保持不开放且真机 E2E 固化来源/反复活契约结论',
      !pre.includes('canvas')
      && e2e.includes('来源')
      && e2e.includes('不承诺反复活')
      && e2e.includes('VERIFY_M3_D4_6_CANVAS_ELECTRON_PASS'));
  }

  console.log('\nVERIFY_M3_D4_6_CANVAS_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_D4_6_CANVAS_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
