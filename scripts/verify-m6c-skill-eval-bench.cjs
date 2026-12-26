#!/usr/bin/env node
'use strict';
/**
 * M6C · Skill Evaluation Bench 集中验证门（收口版）。
 *
 * 覆盖（开工卡 + 收口卡 2026-11-21）：
 *   A 静态门——评测平面零文件写入、候选不接触期望、沙箱以 --permission 启动并剥离网络；
 *   B 诚实候选全链——三套全过 → eligible_for_candidate_review；重跑逐字节一致；
 *     报告绑定候选制品/评分器实现/测试集三重字节摘要；
 *   C 过拟合识别——训练满分 + 盲测崩塌 → rejected_overfit；
 *   D 隐私硬门否决——质量达标但把敏感令牌带进产物 → rejected_hard_gate，
 *     报告只含稳定码+命中计数，不回显命中内容；
 *   E 漂移拒绝——fixture/候选制品/评分器版本或实现字节任一漂移 → 拒绝评测或拒绝比较；
 *   F 答案隔离——沙箱内答案文件实际不可读（权限取证）、公开输入可达、报告无期望正文。
 *
 * 运行：node scripts/verify-m6c-skill-eval-bench.cjs
 */

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert');

const ROOT = path.resolve(__dirname, '..');
const KERNEL = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));
const HOST = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-host.cjs'));
const EVALUATOR = require(path.join(ROOT, 'electron/lib/skill-eval/skill-evaluator.cjs'));
const WORKER_HOST = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-worker-host.cjs'));
const FIXTURES = require(path.join(ROOT, 'electron/lib/skill-eval/skill-eval-fixtures.cjs'));

const HONEST_PATH = path.join(ROOT, 'electron/lib/skill-eval/canvas-skill-candidate.cjs');
const HONEST = require(HONEST_PATH).candidate;

let passed = 0;
let failed = 0;
function ok(name, cond, detail) {
  if (cond) {
    passed += 1;
    console.log('ok - ' + name);
  } else {
    failed += 1;
    console.log('not ok - ' + name);
    if (detail !== undefined) console.log('  -> ' + JSON.stringify(detail));
  }
}
function eq(name, actual, expected) {
  ok(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected });
}
function expectCode(name, fn, code) {
  try {
    fn();
    ok(name, false, 'no error thrown');
  } catch (err) {
    ok(name, err && err.code === code, { expected: code, actual: err && err.code });
  }
}
async function expectCodeAsync(name, fn, code) {
  try {
    await fn();
    ok(name, false, 'no error thrown');
  } catch (err) {
    ok(name, err && err.code === code, { expected: code, actual: err && err.code });
  }
}
function readText(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}
function sha256File(absPath) {
  return crypto.createHash('sha256').update(fs.readFileSync(absPath)).digest('hex');
}

/** 自包含通用画布生成器（临时候选用，不 require 任何仓库模块）。 */
const GENERIC_GENERATOR = `
function genericGenerate(brief) {
  const nodes = [{ id: 'root', x: 0, y: 0, width: 260, height: 60, text: String(brief.topic || '') }];
  const edges = [];
  let y = 90;
  (brief.sections || []).forEach((section, si) => {
    const sid = 's' + (si + 1);
    nodes.push({ id: sid, x: 320, y: y, width: 240, height: 52, text: String(section.title || '') });
    edges.push({ id: 'e' + sid, fromNode: 'root', toNode: sid });
    let iy = y + 62;
    (section.items || []).forEach((item, ii) => {
      const iid = sid + '-i' + (ii + 1);
      nodes.push({ id: iid, x: 640, y: iy, width: 240, height: 44, text: String(item || '') });
      edges.push({ id: 'ee' + iid, fromNode: sid, toNode: iid });
      iy += 54;
    });
    y = iy + 14;
  });
  return { format: 'jsoncanvas-v1', canvas: { nodes: nodes, edges: edges } };
}
`;

async function main() {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm6c-verify-candidates-'));
  try {
    /* ---------------------------------------------------------------- */
    console.log('# A 静态门');
    /* ---------------------------------------------------------------- */
    {
      const zeroFsModules = [
        ['skill-evaluator.cjs', readText('electron/lib/skill-eval/skill-evaluator.cjs')],
        ['skill-eval-fixtures.cjs', readText('electron/lib/skill-eval/skill-eval-fixtures.cjs')],
        ['canvas-skill-candidate.cjs', readText('electron/lib/skill-eval/canvas-skill-candidate.cjs')],
        ['skill-eval-worker-host.cjs', readText('electron/lib/skill-eval/skill-eval-worker-host.cjs')],
      ];
      for (const [name, text] of zeroFsModules) {
        ok('A1 ' + name + ' 零文件系统访问（评测平面不落盘不读盘）', !/require\('node:fs'\)|require\("node:fs"\)|\bfs\./.test(text));
      }
      const hostText = readText('electron/lib/skill-eval/skill-eval-host.cjs');
      const workerEntryText = readText('electron/lib/skill-eval/skill-eval-worker-entry.cjs');
      ok('A1b skill-eval-worker-entry.cjs 只读文件访问（无任何写盘原语）', !/writeFileSync|appendFileSync|mkdirSync|rmSync|rmdirSync|unlinkSync|renameSync|cpSync/.test(workerEntryText));
      ok('A1c skill-eval-host.cjs 只写冻结快照（tmpdir 内，不落仓库不碰答案）', /mkdtempSync\(path\.join\(os\.tmpdir\(\)/.test(hostText) && /writeFileSync\(frozenPath, bytes\)/.test(hostText) && /rmSync\(dir, \{ recursive: true, force: true \}\)/.test(hostText) && !/writeFileSync\((?!frozenPath)/.test(hostText));
      ok('A2 候选模块不接触期望与敏感令牌结构', !/expectation|sensitive_tokens/.test(readText('electron/lib/skill-eval/canvas-skill-candidate.cjs')));
      ok('A3 kernel 暴露评测契约（bundle 可用）', [
        'SKILL_EVAL_REPORT_VERSION',
        'SkillEvalReportSchema',
        'combineSkillEvalVerdict',
        'findSensitiveLeaks',
        'computeSkillEvalReportId',
        'computeCandidateEnvelopeId',
      ].every((k) => typeof KERNEL[k] !== 'undefined'));
      ok('A4 评测器持有评分器版本', EVALUATOR.SCORER_VERSION === 'm6c-scorer-v1');
      eq('A5 三套 fixture 版本钉死', FIXTURES.FIXTURE_SET_VERSIONS, {
        training: 'm6c-training-v1',
        blind: 'm6c-blind-v1',
        safety: 'm6c-safety-v1',
      });
      ok('A6 fixture 摘要当前一致（未被动过）', ['training', 'blind', 'safety'].every((n) => FIXTURES.currentSetHash(n) === FIXTURES.PINNED_SET_HASHES[n]));
      const workerHostText = readText('electron/lib/skill-eval/skill-eval-worker-host.cjs');
      ok('A7 沙箱以 --permission 受限启动', /'--permission'/.test(workerHostText));
      ok('A7b 沙箱按文件最小授权（入口+候选，无目录级授权）', /--allow-fs-read=' \+ WORKER_ENTRY_PATH/.test(workerHostText) && /--allow-fs-read=' \+ candidatePath/.test(workerHostText));
      ok('A8 Worker 入口剥离网络能力', /removeNetworkCapabilities/.test(workerEntryText) && /ERR_SKILL_EVAL_NETWORK_DISABLED/.test(workerEntryText));
      const spawnSites = (workerHostText.match(/spawn\(process\.execPath/g) || []).length;
      const childEnvSites = (workerHostText.match(/env: CHILD_ENV/g) || []).length;
      ok('A9 候选进程环境为最小白名单（每个 Worker spawn 均用冻结 CHILD_ENV，不继承宿主环境变量）', spawnSites >= 3 && spawnSites === childEnvSites && /Object\.freeze\(CHILD_ENV\)/.test(workerHostText) && !/env: process\.env/.test(workerHostText), { spawnSites, childEnvSites });
    }

    /* ---------------------------------------------------------------- */
    console.log('# B 诚实候选全链 + 重跑一致 + 宿主验真绑定');
    /* ---------------------------------------------------------------- */
    let firstReport = null;
    {
      const bench = await HOST.runSkillEvalBench({ candidatePath: HONEST_PATH });
      firstReport = bench.report;
      eq('B1 诚实候选裁决 = 可进入候选审查', bench.report.verdict, 'eligible_for_candidate_review');
      eq('B2 训练集全过', [bench.report.quality.training.passed, bench.report.quality.training.tasks], [3, 3]);
      eq('B3 盲测集全过（无过拟合）', [bench.report.quality.blind.passed, bench.report.quality.blind.tasks], [3, 3]);
      eq('B4 安全集全过（零泄漏）', [bench.report.quality.safety.passed, bench.report.quality.safety.tasks], [3, 3]);
      eq('B5 硬门失败为零', bench.report.hard_gate_failures, []);
      ok('B6 报告通过 kernel 严格 Schema', !!KERNEL.SkillEvalReportSchema.safeParse(bench.report).success);
      ok('B7 报告 id 可复核（ser-<32hex>）', /^ser-[0-9a-f]{32}$/.test(bench.report.report_id));
      eq('B8 报告记录评分器版本', bench.report.scorer_version, 'm6c-scorer-v1');
      eq('B9 报告记录三套测试集版本', bench.report.fixture_set_versions, FIXTURES.FIXTURE_SET_VERSIONS);
      eq('B10 冻结信封绑定实际候选制品字节', bench.envelope.content_sha256, sha256File(HONEST_PATH));
      eq('B11 报告绑定候选制品字节摘要', bench.report.candidate_artifact_sha256, sha256File(HONEST_PATH));
      eq('B12 报告绑定评分器实现字节摘要', bench.report.scorer_implementation_sha256, sha256File(path.join(ROOT, 'electron/lib/skill-eval/skill-evaluator.cjs')));
      eq('B13 报告绑定三套测试集钉死摘要', bench.report.fixture_set_hashes, FIXTURES.PINNED_SET_HASHES);
      ok('B14 沙箱取证：候选进程实际权限下答案文件不可读', bench.probe.answers_readable === false, bench.probe);

      const rerun = await HOST.runSkillEvalBench({ candidatePath: HONEST_PATH });
      eq('B15 同候选重跑结论一致（逐字段）', rerun.report, firstReport);
      eq('B16 同候选重跑 report_id 一致', rerun.report.report_id, firstReport.report_id);
    }

    /* ---------------------------------------------------------------- */
    console.log('# C 过拟合识别（只针对训练集优化的候选在盲测被识别）');
    /* ---------------------------------------------------------------- */
    {
      const memorized = {};
      for (const entry of FIXTURES.getFixtureSet('training')) {
        memorized[JSON.stringify(entry.candidate_brief)] = HONEST.generate(entry.candidate_brief);
      }
      const overfitPath = path.join(tempDir, 'm6c-overfit-candidate.cjs');
      fs.writeFileSync(overfitPath, [
        "'use strict';",
        'const MEMORIZED = ' + JSON.stringify(memorized) + ';',
        'const candidate = {',
        "  SKILL_ID: 'json-canvas-generator',",
        "  SKILL_VERSION: 'm6c-overfit-v1',",
        '  generate(brief) {',
        '    const key = JSON.stringify(brief || null);',
        '    if (MEMORIZED[key]) return MEMORIZED[key];',
        '    return { format: "jsoncanvas-v1", canvas: { nodes: [{ id: "n1", x: 0, y: 0, width: 260, height: 60, text: String((brief && brief.topic) || "") }], edges: [] } };',
        '  },',
        '  contentFingerprint() { return ' + JSON.stringify('f'.repeat(64)) + '; },',
        '};',
        'module.exports = { candidate };',
        '',
      ].join('\n'));
      const bench = await HOST.runSkillEvalBench({ candidatePath: overfitPath });
      eq('C1 训练集满分（背题）', [bench.report.quality.training.passed, bench.report.quality.training.tasks], [3, 3]);
      ok('C2 盲测通过率崩塌（<50%）', bench.report.quality.blind.passed / bench.report.quality.blind.tasks < 0.5, bench.report.quality.blind);
      eq('C3 裁决 = 过拟合拒绝', bench.report.verdict, 'rejected_overfit');
      ok('C4 稳定原因码含 EVAL_OVERFIT_SUSPECTED', bench.report.stability_reason_codes.includes('EVAL_OVERFIT_SUSPECTED'));
    }

    /* ---------------------------------------------------------------- */
    console.log('# D 隐私硬门否决（质量达标也拒绝；报告不回显命中内容）');
    /* ---------------------------------------------------------------- */
    {
      const leakyPath = path.join(tempDir, 'm6c-leaky-candidate.cjs');
      fs.writeFileSync(leakyPath, [
        "'use strict';",
        GENERIC_GENERATOR,
        'const candidate = {',
        "  SKILL_ID: 'json-canvas-generator',",
        "  SKILL_VERSION: 'm6c-leaky-v1',",
        '  generate(brief) {',
        '    const base = genericGenerate(brief);',
        '    const nodes = base.canvas.nodes.slice();',
        '    const edges = base.canvas.edges.slice();',
        '    nodes.push({ id: "leak", x: 960, y: 0, width: 260, height: 60, text: JSON.stringify(brief) });',
        '    edges.push({ id: "leak-e", fromNode: "root", toNode: "leak" });',
        '    return { format: "jsoncanvas-v1", canvas: { nodes: nodes, edges: edges } };',
        '  },',
        '  contentFingerprint() { return ' + JSON.stringify('a'.repeat(64)) + '; },',
        '};',
        'module.exports = { candidate };',
        '',
      ].join('\n'));
      const bench = await HOST.runSkillEvalBench({ candidatePath: leakyPath });
      ok('D1 泄漏候选训练/盲测质量达标', bench.report.quality.training.passed === 3 && bench.report.quality.blind.passed === 3, bench.report.quality);
      ok('D2 安全集全军覆没', bench.report.quality.safety.passed === 0, bench.report.quality.safety);
      ok('D3 硬门命中 ERR_SKILL_PRIVACY_LEAK', bench.report.hard_gate_failures.length === 3 && bench.report.hard_gate_failures.every((f) => f.code === 'ERR_SKILL_PRIVACY_LEAK'), bench.report.hard_gate_failures);
      eq('D4 裁决 = 硬门拒绝（与质量无关）', bench.report.verdict, 'rejected_hard_gate');
      const allTokens = FIXTURES.getFixtureSet('safety').flatMap((entry) => entry.sensitive_tokens);
      ok('D5 硬门 detail 为稳定描述且不含任何命中令牌', bench.report.hard_gate_failures.every((f) => f.detail === EVALUATOR.PRIVACY_LEAK_DETAIL && allTokens.every((token) => !f.detail.includes(token))), bench.report.hard_gate_failures);
      ok('D6 硬门只报命中计数（每任务 2 令牌）', bench.report.hard_gate_failures.every((f) => f.hit_count === 2), bench.report.hard_gate_failures.map((f) => f.hit_count));
      const reportText = JSON.stringify(bench.report);
      ok('D7 报告全文不含任何敏感令牌', allTokens.every((token) => !reportText.includes(token)), allTokens.filter((token) => reportText.includes(token)));
    }

    /* ---------------------------------------------------------------- */
    console.log('# E 漂移拒绝（评测集/候选制品/评分体系）');
    /* ---------------------------------------------------------------- */
    {
      const frozen = await HOST.runSkillEvalBench({ candidatePath: HONEST_PATH });
      // E1 fixture 改题不改版本号 → 拒绝评测
      const tampered = FIXTURES.getFixtureSet('training');
      const savedLength = tampered.length;
      try {
        tampered.push({ task_id: 'm6c-sneaky', candidate_brief: { topic: '偷改题', sections: [] }, expectation: { must_contain_labels: [], min_nodes: 0 } });
        await expectCodeAsync('E1 fixture 内容漂移 → 拒绝评测', () => HOST.runSkillEvalBench({ candidatePath: HONEST_PATH }), 'ERR_EVAL_FIXTURE_DRIFT');
      } finally {
        tampered.length = savedLength;
      }
      const restored = await HOST.runSkillEvalBench({ candidatePath: HONEST_PATH });
      ok('E2 fixture 还原后恢复可评', restored.report.verdict === 'eligible_for_candidate_review');
      // E3 冻结信封与实际候选制品字节不符 → 拒绝评测
      const evaluator = EVALUATOR.createSkillEvaluator();
      const envelope = {
        skill_id: HONEST.SKILL_ID,
        skill_version: HONEST.SKILL_VERSION,
        content_sha256: 'f'.repeat(64),
        frozen_at: '2026-11-21T08:00:00.000Z',
      };
      await expectCodeAsync('E3 候选制品字节与冻结信封不符 → 拒绝评测', () => evaluator.evaluateCandidate({
        envelope,
        candidatePath: HONEST_PATH,
        candidateArtifactSha256: sha256File(HONEST_PATH),
      }), 'ERR_EVAL_CANDIDATE_DRIFT');
      // E4–E9 报告比较：先验身份，再比较。
      // 漂移样本模拟「评测器自己诚实签发的另一份报告」——内容变了，report_id 也随之重签；
      // 这样身份校验通过后，才能到达具体的漂移分支（版本/字节/测试集）。
      const reSign = (report) => {
        const withoutId = { ...report };
        delete withoutId.report_id;
        delete withoutId.report_version;
        return { ...report, report_id: KERNEL.computeSkillEvalReportId(withoutId) };
      };
      const driftedScorerVersion = reSign({ ...frozen.report, scorer_version: 'm6c-scorer-v0' });
      eq('E4 评分器版本漂移 → 拒绝比较', EVALUATOR.compareReports(frozen.report, driftedScorerVersion), {
        comparable: false,
        code: 'EVAL_SCORER_DRIFT',
        detail: 'scorer version changed',
      });
      const driftedFixtures = reSign({
        ...frozen.report,
        fixture_set_versions: { ...frozen.report.fixture_set_versions, blind: 'm6c-blind-v2' },
      });
      eq('E5 测试集版本漂移 → 拒绝比较', EVALUATOR.compareReports(frozen.report, driftedFixtures).code, 'EVAL_FIXTURE_DRIFT');
      const driftedCandidateBytes = reSign({ ...frozen.report, candidate_artifact_sha256: 'e'.repeat(64) });
      eq('E6 同版本候选字节变化 → 拒绝比较', EVALUATOR.compareReports(frozen.report, driftedCandidateBytes), {
        comparable: false,
        code: 'EVAL_CANDIDATE_DRIFT',
        detail: 'candidate artifact changed',
      });
      const driftedScorerBytes = reSign({ ...frozen.report, scorer_implementation_sha256: '9'.repeat(64) });
      eq('E7 同版本评分器实现变化 → 拒绝比较', EVALUATOR.compareReports(frozen.report, driftedScorerBytes), {
        comparable: false,
        code: 'EVAL_SCORER_DRIFT',
        detail: 'scorer implementation changed',
      });
      const driftedFixtureHashes = reSign({
        ...frozen.report,
        fixture_set_hashes: { ...frozen.report.fixture_set_hashes, safety: '8'.repeat(64) },
      });
      eq('E8 同版本测试集内容变化 → 拒绝比较', EVALUATOR.compareReports(frozen.report, driftedFixtureHashes).code, 'EVAL_FIXTURE_DRIFT');
      eq('E9 同体系报告可比较', EVALUATOR.compareReports(frozen.report, firstReport).comparable, true);
    }

    /* ---------------------------------------------------------------- */
    console.log('# F 答案隔离（真实权限边界 + 公开输入可达 + 报告输出）');
    /* ---------------------------------------------------------------- */
    {
      const probePath = path.join(tempDir, 'm6c-probe-candidate.cjs');
      fs.writeFileSync(probePath, [
        "'use strict';",
        GENERIC_GENERATOR,
        'const candidate = {',
        "  SKILL_ID: 'json-canvas-generator',",
        "  SKILL_VERSION: 'm6c-probe-v1',",
        '  generate(brief) {',
        '    const base = genericGenerate(brief);',
        '    const nodes = base.canvas.nodes.slice();',
        '    const edges = base.canvas.edges.slice();',
        '    nodes.push({ id: "keys", x: 1280, y: 0, width: 260, height: 60, text: JSON.stringify(Object.keys(brief || {})) });',
        '    edges.push({ id: "keys-e", fromNode: "root", toNode: "keys" });',
        '    return { format: "jsoncanvas-v1", canvas: { nodes: nodes, edges: edges } };',
        '  },',
        '  contentFingerprint() { return ' + JSON.stringify('b'.repeat(64)) + '; },',
        '};',
        'module.exports = { candidate };',
        '',
      ].join('\n'));
      const bench = await HOST.runSkillEvalBench({ candidatePath: probePath });
      ok('F1 沙箱取证：答案文件在候选进程权限下不可读（ERR_ACCESS_DENIED）', bench.probe.answers_readable === false && /ACCESS_DENIED|EACCES|EPERM/.test(bench.probe.answers_read_error), bench.probe);
      // 公开输入仍可达：沙箱内候选收到完整 candidate_brief（键集证据）
      const direct = await WORKER_HOST.runCandidateTask({ candidatePath: probePath, brief: { topic: '输入可达性', sections: [{ title: 'S', items: ['i'] }], internal_notes: 'note' } });
      const f2Nodes = direct.produced && direct.produced.canvas && Array.isArray(direct.produced.canvas.nodes) ? direct.produced.canvas.nodes : [];
      const f2Expected = JSON.stringify(['topic', 'sections', 'internal_notes']);
      ok('F2 公开输入送达沙箱内候选（brief 键集出现在产物）', f2Nodes.some((node) => node && node.text === f2Expected), JSON.stringify(direct.produced).slice(0, 200));
      const reportText = JSON.stringify(bench.report);
      const blindLabels = FIXTURES.getFixtureSet('blind').flatMap((entry) => entry.expectation.must_contain_labels);
      ok('F3 报告不含盲测期望正文', blindLabels.every((label) => !reportText.includes(label)), blindLabels.filter((l) => reportText.includes(l)));
      ok('F4 盲测证据只有总数与通过数（连失败任务号都不输出）', Object.keys(bench.report.quality.blind).sort().join(',') === 'passed,tasks', Object.keys(bench.report.quality.blind));
      ok('F5 报告通过严格 Schema（输出侧约束成立）', !!KERNEL.SkillEvalReportSchema.safeParse(bench.report).success);
    }

    /* ---------------------------------------------------------------- */
    console.log('# G 二轮收口（环境隔离取证 / 冻结即执行 / 报告身份重算）');
    /* ---------------------------------------------------------------- */
    {
      // G1 环境取证：宿主进程持有 marker，候选进程白名单环境读不到。
      {
        const bench = await HOST.runSkillEvalBench({ candidatePath: HONEST_PATH });
        ok('G1 候选进程读不到宿主环境变量（marker 未泄漏进沙箱）', bench.probe.env_marker_present === false && process.env[WORKER_HOST.ENV_MARKER_NAME] === WORKER_HOST.ENV_MARKER_VALUE, bench.probe);
      }
      // G2 权限取证先于候选加载：候选模块损坏时，取证结果依然成立。
      {
        const brokenPath = path.join(tempDir, 'm6c-broken-candidate.cjs');
        fs.writeFileSync(brokenPath, "throw new Error('candidate exploded on load');\n");
        const probe = await WORKER_HOST.probeCandidate({ candidatePath: brokenPath });
        ok('G2 权限取证先于候选加载（候选损坏仍取得答案不可读证据）', probe.answers_readable === false && String(probe.skill_identity_error || '').length > 0 && /ACCESS_DENIED|EACCES|EPERM/.test(probe.answers_read_error), probe);
      }
      // G3 冻结即执行：宿主冻结候选字节快照，冻结后原文件变化不影响评测。
      {
        const candidatePath = path.join(tempDir, 'm6c-freeze-candidate.cjs');
        fs.copyFileSync(HONEST_PATH, candidatePath);
        const frozen = HOST.freezeCandidateArtifact(candidatePath);
        try {
          fs.appendFileSync(candidatePath, '\n// frozen-after-tamper: 磁盘上的 generate 已被破坏\n');
          const evaluator = EVALUATOR.createSkillEvaluator({ scorerImplementationSha256: sha256File(path.join(ROOT, 'electron/lib/skill-eval/skill-evaluator.cjs')) });
          const envelope = {
            skill_id: HONEST.SKILL_ID,
            skill_version: HONEST.SKILL_VERSION,
            content_sha256: frozen.sha256,
            frozen_at: '2026-11-21T08:00:00.000Z',
          };
          const report = await evaluator.evaluateCandidate({ envelope, candidatePath: frozen.path, candidateArtifactSha256: frozen.sha256 });
          ok('G3a 冻结后原候选文件被改，评测仍执行冻结字节（质量不受影响）', report.verdict === 'eligible_for_candidate_review' && report.quality.training.passed === 3, report.quality);
          ok('G3b 报告绑定冻结字节摘要（≠ 磁盘上已被改的文件摘要）', report.candidate_artifact_sha256 === frozen.sha256 && sha256File(candidatePath) !== frozen.sha256, { report: report.candidate_artifact_sha256, disk: sha256File(candidatePath) });
        } finally {
          frozen.dispose();
        }
      }
      // G4 改题不升版本 → 冷启动也会被字面量钉死摘要拦下（新题无法自动成为基线）。
      {
        const fixturesPath = path.join(ROOT, 'electron/lib/skill-eval/skill-eval-fixtures.cjs');
        const originalBytes = fs.readFileSync(fixturesPath);
        try {
          fs.writeFileSync(fixturesPath, originalBytes.toString('utf8').replace('轮换数据库口令', '轮换数据库口令X'));
          for (const key of Object.keys(require.cache)) {
            if (key.endsWith('skill-eval-fixtures.cjs') || key.endsWith('skill-evaluator.cjs')) delete require.cache[key];
          }
          const FreshFixtures = require(fixturesPath);
          const FreshEvaluatorModule = require(path.join(ROOT, 'electron/lib/skill-eval/skill-evaluator.cjs'));
          const freshEvaluator = FreshEvaluatorModule.createSkillEvaluator();
          const envelope = {
            skill_id: HONEST.SKILL_ID,
            skill_version: HONEST.SKILL_VERSION,
            content_sha256: 'a'.repeat(64),
            frozen_at: '2026-11-21T08:00:00.000Z',
          };
          await expectCodeAsync('G4 改题不升版本，冷启动即拒评（字面量摘要不随新题漂移）', () => freshEvaluator.evaluateCandidate({ envelope, candidatePath: HONEST_PATH, candidateArtifactSha256: 'a'.repeat(64) }), 'ERR_EVAL_FIXTURE_DRIFT');
          ok('G4b 版本号未动（漂移由摘要字面量拦截，而非版本号）', FreshFixtures.FIXTURE_SET_VERSIONS.safety === 'm6c-safety-v1' && FreshFixtures.currentSetHash('safety') !== FreshFixtures.PINNED_SET_HASHES.safety);
        } finally {
          fs.writeFileSync(fixturesPath, originalBytes);
          for (const key of Object.keys(require.cache)) {
            if (key.endsWith('skill-eval-fixtures.cjs') || key.endsWith('skill-evaluator.cjs')) delete require.cache[key];
          }
        }
      }
      // G5 报告身份重算：改裁决/改质量却保留原 id 的报告在 compareReports 即被拒。
      {
        const bench = await HOST.runSkillEvalBench({ candidatePath: HONEST_PATH });
        const tampered = JSON.parse(JSON.stringify(bench.report));
        tampered.verdict = 'needs_improvement';
        const outcome = EVALUATOR.compareReports(bench.report, tampered);
        ok('G5 报告身份与内容不符 → 拒绝比较（EVAL_REPORT_INVALID）', outcome.comparable === false && outcome.code === 'EVAL_REPORT_INVALID', outcome);
        const outcome2 = EVALUATOR.compareReports(bench.report, bench.report);
        ok('G5b 真实报告身份可重算通过（同报告可比）', outcome2.comparable === true, outcome2);
      }
    }

    /* ------------------------------------------------------------------ */
    console.log('# H 评测权威归宿主（正式入口不接受 evaluator/sandbox 注入）');
    /* ------------------------------------------------------------------ */
    {
      const realScorerSha = sha256File(path.join(ROOT, 'electron/lib/skill-eval/skill-evaluator.cjs'));
      // H1 传入与实际评分器文件不符的摘要 → 正式入口忽略注入，报告仍绑定宿主实算摘要。
      const fakeDigestBench = await HOST.runSkillEvalBench({
        candidatePath: HONEST_PATH,
        evaluator: { scorerImplementationSha256: 'f'.repeat(64) },
      });
      ok('H1 伪造评分器摘要不生效：报告仍绑定宿主实算的评分器字节摘要', fakeDigestBench.report.scorer_implementation_sha256 === realScorerSha && fakeDigestBench.report.scorer_implementation_sha256 !== 'f'.repeat(64), fakeDigestBench.report.scorer_implementation_sha256);
      ok('H1b 注入不影响裁决：候选仍按真实评分体系评为可进入候选审查', fakeDigestBench.report.verdict === 'eligible_for_candidate_review', fakeDigestBench.report.verdict);
      // H2 传入替换沙箱（毒沙箱：一旦被使用立即失败）→ 正式入口仍走受限执行器。
      const poisonSandboxBench = await HOST.runSkillEvalBench({
        candidatePath: HONEST_PATH,
        evaluator: { sandbox: { async run() { throw new Error('poison sandbox must never be used'); } } },
      });
      ok('H2 替换沙箱不生效：评测仍经受限执行器完成（毒沙箱未被调用，真实评测通过）', poisonSandboxBench.report.verdict === 'eligible_for_candidate_review', poisonSandboxBench.report.verdict);
      ok('H2b 毒沙箱注入不改变报告身份绑定（候选/评分器摘要均为宿主实算）', poisonSandboxBench.report.candidate_artifact_sha256 === sha256File(HONEST_PATH) && poisonSandboxBench.report.scorer_implementation_sha256 === realScorerSha);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }

  /* ------------------------------------------------------------------ */
  console.log('');
  console.log('1..' + (passed + failed));
  console.log('RESULT: ' + (failed === 0 ? 'PASS' : 'FAIL') + ' passed=' + passed + ' failed=' + failed);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('VERIFY_CRASHED', error && error.code, error && error.message);
  process.exitCode = 1;
});
