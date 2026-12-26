'use strict';
/**
 * M3·D3b-2 步骤 4 验收：主进程 PREPARING 进程内门 + 在途任务登记表 + 屏障排空
 * （设计 v0.2.2 §3.0、§5.4；验收矩阵 #2/#21 的门/排空部分）。
 *
 * 纯内存模块测试：不起 Electron、不触网、不触碰生产自用库；不验证持久维护门
 * （kernel 步骤 2 已封板），不接 main.cjs IPC（协调器步骤 6 接线），
 * 不创建 bootstrap/coordinator，hardDelete 保持 BLOCKED。
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const MT = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-maintenance.cjs'));
const EFS = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'erasure-fs.cjs'));

const RID = '77777777-7777-4777-8777-777777777777';
const RID2 = '88888888-8888-4888-8888-888888888888';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass++;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function expectThrow(fn, code) {
  try {
    fn();
  } catch (e) {
    if (code && e.code !== code) {
      throw new Error(`期望 ${code}，得到 ${e.code}: ${e.message}`);
    }
    return e;
  }
  throw new Error('应抛错但未抛（' + code + '）');
}
async function expectReject(p, code) {
  try {
    await p;
  } catch (e) {
    if (code && e.code !== code) {
      throw new Error(`期望 reject ${code}，得到 ${e.code}: ${e.message}`);
    }
    return e;
  }
  throw new Error('应 reject 但未 reject（' + code + '）');
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ============================ A. idle 基线 ============================ */

function sectionA() {
  const gate = MT.createErasureMaintenanceGate();
  ok('A1 初始 idle', gate.snapshot().state === 'idle'
    && gate.snapshot().request_id === null && gate.snapshot().in_flight_count === 0);
  gate.assertErasureIdle();
  pass++;
  console.log('[PASS] A1 idle 下 assertErasureIdle 放行');

  const tokens = [];
  for (const kind of MT.ERASURE_ACTIVITY_KINDS) {
    const t = gate.beginActivity(kind);
    ok('A2 登记在途任务 ' + kind, t.kind === kind);
    tokens.push(t);
  }
  ok('A2 在途计数=4 且 kinds 齐全', gate.snapshot().in_flight_count === 4
    && MT.ERASURE_ACTIVITY_KINDS.every((k) => gate.snapshot().in_flight_kinds.includes(k)));
  expectThrow(() => gate.beginActivity('unknown_kind'), 'ERR_ERASURE_ACTIVITY_INVALID');
  for (const t of tokens) gate.endActivity(t);
  ok('A2 全部结束后计数归零', gate.snapshot().in_flight_count === 0);
  gate.endActivity(tokens[0]); // 重复 end 幂等
  ok('A2 重复 end 幂等不产生负计数', gate.snapshot().in_flight_count === 0);
  expectThrow(() => gate.endActivity({ id: 99999, kind: 'backup' }),
    'ERR_ERASURE_ACTIVITY_INVALID');

  // 两个门实例互不影响
  const g2 = MT.createErasureMaintenanceGate();
  g2.beginPreparing(RID2);
  ok('A3 两门实例相互独立', gate.snapshot().state === 'idle'
    && g2.snapshot().state === 'preparing');
  expectThrow(() => g2.assertErasureIdle(), 'ERR_ERASURE_IN_PROGRESS');
}

/* ==================== B. PREPARING 门：封锁 + 排空 ==================== */

async function sectionB() {
  // B1 安装门后新任务全拒，错误带 request_id
  const gate = MT.createErasureMaintenanceGate();
  const backup = gate.beginActivity('backup');
  const model = gate.beginActivity('model_compile');
  const handle = gate.beginPreparing(RID);
  ok('B1 preparing 状态与 request_id', gate.snapshot().state === 'preparing'
    && gate.snapshot().request_id === RID);
  const e = expectThrow(() => gate.beginActivity('backup'), 'ERR_ERASURE_IN_PROGRESS');
  ok('B1 封锁错误携带 request_id', e.request_id === RID);
  for (const kind of MT.ERASURE_ACTIVITY_KINDS) {
    expectThrow(() => gate.beginActivity(kind), 'ERR_ERASURE_IN_PROGRESS');
  }
  pass++;
  console.log('[PASS] B1 preparing 期间四类新任务全部 ERR_ERASURE_IN_PROGRESS');
  expectThrow(() => gate.assertErasureIdle(), 'ERR_ERASURE_IN_PROGRESS');

  // B2 排空：门内等待门安装前已准入任务结束
  let drained = false;
  const drainP = gate.waitForDrain(handle, { timeoutMs: 5000, pollMs: 5 })
    .then((r) => { drained = true; return r; });
  await sleep(20);
  ok('B2 在途未结束前不排空', drained === false && gate.snapshot().in_flight_count === 2);
  gate.endActivity(backup);
  await sleep(20);
  ok('B2 剩一个在途时仍不排空', drained === false);
  gate.endActivity(model);
  const r = await drainP;
  ok('B2 全部结束后排空成功', r.drained === true && gate.snapshot().in_flight_count === 0);

  // B3 零在途立即排空
  const gate2 = MT.createErasureMaintenanceGate();
  const h2 = gate2.beginPreparing(RID);
  const r3 = await gate2.waitForDrain(h2, { timeoutMs: 1000 });
  ok('B3 零在途立即排空', r3.drained === true && r3.waited_ms === 0);

  // B4 排空超时：稳定失败码 + 自动释放回 idle，在途任务不被取消
  const gate3 = MT.createErasureMaintenanceGate();
  const stuck = gate3.beginActivity('migration');
  const h3 = gate3.beginPreparing(RID);
  const te = await expectReject(gate3.waitForDrain(h3, { timeoutMs: 40, pollMs: 5 }),
    'ERR_ERASURE_DRAIN_TIMEOUT');
  ok('B4 超时错误信息含 request_id', te.message.includes(RID));
  ok('B4 超时后门释放回 idle', gate3.snapshot().state === 'idle'
    && gate3.snapshot().request_id === null);
  ok('B4 在途任务未被强行取消', gate3.snapshot().in_flight_count === 1);
  // 释放后新任务可登记，旧句柄失效
  const fresh = gate3.beginActivity('backup');
  expectThrow(() => gate3.release(h3), 'ERR_ERASURE_GATE_HANDLE');
  gate3.endActivity(stuck);
  gate3.endActivity(fresh);
  ok('B4 释放后在途任务仍可正常结束', gate3.snapshot().in_flight_count === 0);
}

/* ==================== C. 持久门升级/接管/解锁 ==================== */

async function sectionC() {
  // C1 未排空不能升级；计数归零但未走屏障也不能升级；waitForDrain 后升级 persistent
  const gate = MT.createErasureMaintenanceGate();
  const t = gate.beginActivity('activation');
  const h = gate.beginPreparing(RID);
  expectThrow(() => gate.upgradeToPersistent(h), 'ERR_ERASURE_GATE_INVALID_STATE');
  gate.endActivity(t);
  expectThrow(() => gate.upgradeToPersistent(h), 'ERR_ERASURE_GATE_INVALID_STATE');
  await gate.waitForDrain(h, { timeoutMs: 1000 });
  const ph = gate.upgradeToPersistent(h);
  ok('C1 排空后升级 persistent', gate.snapshot().state === 'persistent'
    && ph.phase === 'persistent' && ph.request_id === RID);
  expectThrow(() => gate.beginActivity('backup'), 'ERR_ERASURE_IN_PROGRESS');
  expectThrow(() => gate.assertErasureIdle(), 'ERR_ERASURE_IN_PROGRESS');
  expectThrow(() => gate.release(h), 'ERR_ERASURE_GATE_HANDLE'); // 旧句柄失效
  gate.release(ph);
  ok('C1 持正确句柄解锁回 idle', gate.snapshot().state === 'idle'
    && gate.snapshot().request_id === null);
  expectThrow(() => gate.release(ph), 'ERR_ERASURE_GATE_HANDLE'); // 不可复用
  gate.assertErasureIdle();
  pass++;
  console.log('[PASS] C1 解锁后业务入口恢复');

  // C2 adoptPersistent：bootstrap 直接装持久门（步骤 5 消费）
  const g2 = MT.createErasureMaintenanceGate();
  const ah = g2.adoptPersistent(RID2);
  ok('C2 adoptPersistent 直接 persistent', g2.snapshot().state === 'persistent'
    && g2.snapshot().request_id === RID2);
  expectThrow(() => g2.beginPreparing(RID), 'ERR_ERASURE_IN_PROGRESS');
  expectThrow(() => g2.adoptPersistent(RID), 'ERR_ERASURE_IN_PROGRESS');
  expectThrow(() => g2.waitForDrain(ah, { timeoutMs: 10 }), 'ERR_ERASURE_GATE_HANDLE');
  g2.release(ah);
  ok('C2 adoptPersistent 可解锁', g2.snapshot().state === 'idle');

  // C3 非法 request id / 重复 begin / 伪造句柄
  const g3 = MT.createErasureMaintenanceGate();
  expectThrow(() => g3.beginPreparing('not-uuid'), 'ERR_ERASURE_GATE_INVALID_STATE');
  expectThrow(() => g3.adoptPersistent(''), 'ERR_ERASURE_GATE_INVALID_STATE');
  const h3 = g3.beginPreparing(RID);
  expectThrow(() => g3.beginPreparing(RID2), 'ERR_ERASURE_IN_PROGRESS');
  expectThrow(() => g3.release({ is_erasure_gate_handle: true, request_id: RID, phase: 'preparing' }),
    'ERR_ERASURE_GATE_HANDLE');
  expectThrow(() => g3.upgradeToPersistent(h3), 'ERR_ERASURE_GATE_INVALID_STATE');
  // 排空等待中不能直接 release；同一 preparing 只允许一个排空等待者
  const g4 = MT.createErasureMaintenanceGate();
  const t4 = g4.beginActivity('backup');
  const h4 = g4.beginPreparing(RID);
  const p1 = g4.waitForDrain(h4, { timeoutMs: 3000, pollMs: 5 });
  expectThrow(() => g4.release(h4), 'ERR_ERASURE_GATE_INVALID_STATE');
  // 同一 preparing 只允许一个排空等待者（第二等待者同步拒绝）
  expectThrow(() => g4.waitForDrain(h4, { timeoutMs: 3000, pollMs: 5 }),
    'ERR_ERASURE_GATE_INVALID_STATE');
  pass++;
  console.log('[PASS] C4 同一 preparing 只允许一个排空等待者');
  g4.endActivity(t4);
  await p1;
  g4.release(h4);
  ok('C4 排空后 preparing 句柄可直接解锁', g4.snapshot().state === 'idle');
  // g3 未走排空，不能升级；preparing 句柄可直接解锁回 idle
  expectThrow(() => g3.upgradeToPersistent(h3), 'ERR_ERASURE_GATE_INVALID_STATE');
  g3.release(h3);
  ok('C3 preparing 句柄解锁回 idle', g3.snapshot().state === 'idle');
}

/* ============================ D. 静态/范围门 ============================ */

function sectionD() {
  const erasureDir = path.join(ROOT, 'electron', 'lib', 'erasure');
  const files = fs.readdirSync(erasureDir).sort();
  // D3b-5 起 erasure 目录为十三文件（+erasure-runtime.cjs 接线、+erasure-background.cjs 后台执行器）；
  // D3b-6-5b-2 closeout 起 +persistence-write-classifier.cjs 分类器、
  // hardening-2 起 +persistence-gate.cjs 写点自声明门；
  // W4 收口起 +erasure-workbench-sessions.cjs 工作台会话闭包；
  // P2-2 起 +erasure-scene-instances.cjs 长期场景实例与运行摘要闭包；
  // P5 起 +erasure-capability-evidence.cjs 能力证据集闭包；
  // P8 起 +erasure-scene-synthesis.cjs 跨场景汇总闭包（共十九）
  const expected = ['erasure-confirmation.cjs', 'copy-group-settlement.cjs', 'erasure-background.cjs', 'erasure-bootstrap.cjs',
    'erasure-capability-evidence.cjs', 'erasure-coordinator.cjs', 'erasure-drafts.cjs', 'erasure-fs.cjs', 'erasure-journal-store.cjs',
    'erasure-maintenance.cjs', 'erasure-runtime.cjs', 'erasure-scene-instances.cjs', 'erasure-scene-synthesis.cjs', 'erasure-workbench-sessions.cjs',
    'evidence-body-store.cjs', 'hmac-key-store.cjs',
    'persistence-gate.cjs', 'persistence-write-classifier.cjs', 'plan-body-store.cjs', 'receipt-store.cjs'].sort();
  ok('D1 erasure 目录步骤 6 七文件+D3b-4 四模块+分类器+门+W4 会话闭包+P2-2 场景实例闭包+P5 证据集闭包+P8 汇总闭包（十九）', files.join(',') === expected.join(','), files.join(','));
  const src = fs.readFileSync(path.join(erasureDir, 'erasure-maintenance.cjs'), 'utf8');
  const codeOnly = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .map((line) => {
      const i = line.indexOf('//');
      return i >= 0 ? line.slice(0, i) : line;
    })
    .join('\n');
  ok('D2 maintenance 不引用 fs/path/electron（纯内存门）',
    !/require\(['"]fs['"]\)/.test(codeOnly) && !/require\(['"]path['"]\)/.test(codeOnly)
    && !/require\(['"]electron['"]\)/.test(codeOnly));
  ok('D2 maintenance 不引用 FileTransaction/loadDrafts/writeDrafts',
    !/FileTransaction/.test(codeOnly) && !/\b(loadDrafts|writeDrafts)\s*\(/.test(codeOnly));
  ok('D2 maintenance 只复用 erasure-fs 的 erasureError',
    /require\(['"]\.\/erasure-fs\.cjs['"]\)/.test(codeOnly));
  ok('D4 无 hardDelete 路径（只扫代码不扫注释）', !/hardDelete|hard_delete/.test(codeOnly));
  ok('D5 在途任务枚举冻结为四类',
    MT.ERASURE_ACTIVITY_KINDS.join(',') === 'model_compile,backup,migration,activation');
  // 句柄不携带计划内容；序列化副本不可用（引用相等是票据身份的一部分）
  const g = MT.createErasureMaintenanceGate();
  const h = g.beginPreparing(RID);
  const json = JSON.stringify(h);
  ok('D6 句柄可序列化但不含计划/承诺字段',
    json.includes('request_id') && !json.includes('plan') && !json.includes('commitment'));
  expectThrow(() => g.release(JSON.parse(json)), 'ERR_ERASURE_GATE_HANDLE');
  g.release(h);
  // 纯 LF 无 BOM
  const b = fs.readFileSync(path.join(erasureDir, 'erasure-maintenance.cjs'));
  ok('D7 maintenance 纯 LF 无 BOM',
    !b.toString('utf8').includes('\r\n') && !(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf));
  const self = fs.readFileSync(__filename);
  ok('D7 verify 脚本纯 LF', !self.toString('utf8').includes('\r\n'));
  const e = EFS.erasureError('X', 'm');
  ok('D8 erasureError 带 code', e.code === 'X');
  // 门全生命周期不产生任何文件（纯内存）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-verify-d3b2-step4-'));
  const before = fs.readdirSync(tmp);
  const gg = MT.createErasureMaintenanceGate();
  const hh = gg.beginPreparing(RID);
  expectThrow(() => gg.beginActivity('backup'), 'ERR_ERASURE_IN_PROGRESS');
  gg.release(hh);
  ok('D9 门全生命周期不产生文件', JSON.stringify(fs.readdirSync(tmp)) === JSON.stringify(before));
}

(async () => {
  try {
    sectionA();
    await sectionB();
    await sectionC();
    sectionD();
    console.log(`\nALL PASS: ${pass} checks (D3b-2 step4 preparing gate / activity registry / drain)`);
  } catch (e) {
    console.error('\n[FAIL]', e.stack || e.message);
    process.exit(1);
  }
})();
