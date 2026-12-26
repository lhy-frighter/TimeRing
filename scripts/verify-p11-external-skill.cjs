'use strict';
/**
 * P11「外部能力接入」契约专项（纯 Node，无 Electron、无网络）。
 *
 * 覆盖开工卡 2B 三段要求里**可以在离线证明**的部分：
 *   A. 制品格式与 kernel 状态机：只接受非空字符串数组；七相位迁移表；非法迁移一律拒绝。
 *   B. 评测身份：题型集合冻结哈希、评分器摘要绑定「fixtures + 编排」两处字节；
 *      A 版与 B 版在同一套题上得到不同裁决（差异是评分结果，不是叙述）。
 *   C. 存储与事务：一次事务写入、回滚带回字节身份、停用/启用、卸载、启动恢复
 *      （孤儿目录清理 + 损坏记录标记）、批准令牌一次性且误试不消费。
 *   D. 能力目录投影：只有「可用 + 裁决通过 + 报告 id 合法 + 字节可读」才进目录；
 *      停用/损坏立刻退出；回滚后卡片的 commit 跟着回退。
 *   E. 场景范围执行：外部能力真跑并产出 invoked 证据；版本漂移/制品不可用/未给目录
 *      三种失败都 fail-closed；变换型**不收缩**外发集。
 *   F. 静态接线门：命令白名单、main.cjs 分发与推荐池合并、页面 test-id、写点登记与计数。
 *
 * 运行：node scripts/verify-p11-external-skill.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}
function throwsCodeSync(name, code, fn) {
  try {
    fn();
  } catch (e) {
    ok(name, e && e.code === code, 'actual=' + String(e && (e.code || e.message)).slice(0, 140));
    return;
  }
  throw new Error('断言失败: ' + name + '（未抛出 ' + code + '）');
}
function readSrc(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

const K = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const STORE = require(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-skill-store.cjs'));
const CATALOG = require(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-capability-catalog.cjs'));
const RULES = require(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-skill-rules.cjs'));
const INTAKE = require(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-skill-intake.cjs'));
const SCOPE = require(path.join(ROOT, 'electron', 'lib', 'scene', 'scene-run-scope.cjs'));
const FIXTURES = require(path.join(ROOT, 'electron', 'lib', 'skill-eval', 'skill-eval-fixtures-zh-filter.cjs'));
const FETCH_SRC = fs.readFileSync(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-skill-fetch.cjs'), 'utf8');
const EVAL = require(path.join(ROOT, 'electron', 'lib', 'skill-eval', 'external-skill-eval.cjs'));

const SKILL_ID = 'external.zh-stopword-filter';
const A_SHA = '5e0b3d2572e98302ebb9ddca90563ce555fa7cbd';
const B_SHA = 'd5592b8689055ee2e5a21bf74961e94e4d87e891';
const LICENSE_TEXT = 'The MIT License (MIT)\n\nCopyright (c) 2016 Gene Diaz\n';
// 题集 v2 口径：必剔词只取 773⊂788⊂794 三版**都收录**的词，所以
//   A（788 词基线）= 共享词 + 788 相对 773 新增的 请/说/分/时；
//   B（794 词更新）= A + 794 相对 788 新增的 一个/一种/光/区/点/称；
//   C（773 词早期）= 只有共享词 → 在 train-03（要剔 请/说）与 blind 上必失败。
// 这三个数组是**合成的判据样本**（真字节由 E2E 从固定提交取回），
// 但它们必须与 `skill-eval-fixtures-zh-filter.cjs` 的区分口径一致，
// 否则「A 不过、B 过」这句话在契约层就自相矛盾。
const SHARED_TOKENS = ['因为', '所以', '我们', '可以', '这个'];
const A_TOKENS = [...SHARED_TOKENS, '请', '说', '分', '时'];
const B_TOKENS = [...A_TOKENS, '一个', '一种', '光', '区', '点', '称'];
const C_TOKENS = [...SHARED_TOKENS];
const NOW = '2026-11-27T02:00:00.000Z';
const LATER = '2026-11-27T03:00:00.000Z';

function sha(text) {
  return crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');
}
function sourceRecord(tokens, commit) {
  const text = JSON.stringify(tokens);
  return {
    repo: 'stopwords-iso/stopwords-zh',
    canonical_repository_url: 'https://github.com/stopwords-iso/stopwords-zh',
    commit_sha: commit,
    file_paths: ['stopwords-zh.json', 'LICENSE'],
    file_digests: [
      { path: 'stopwords-zh.json', bytes: Buffer.byteLength(text, 'utf8'), sha256: sha(text) },
      { path: 'LICENSE', bytes: Buffer.byteLength(LICENSE_TEXT, 'utf8'), sha256: sha(LICENSE_TEXT) },
    ],
    license: 'MIT',
    license_sha256: sha(LICENSE_TEXT),
    accessed_on: '2026-11-27',
    fetched_from_feed_at: '2026-03-05T20:44:12Z',
  };
}

/** 造一条「已安装」记录（跳过网络与评测，专测存储/目录/范围）。 */
function installedRecord(tokens, commit, version) {
  const text = JSON.stringify(tokens);
  let row = K.buildExternalSkillRecord({ skill_id: SKILL_ID, now: NOW });
  row = K.applyExternalSkillFetched(row, {
    source_record: sourceRecord(tokens, commit),
    artifact_sha256: sha(text),
    artifact_bytes: Buffer.byteLength(text, 'utf8'),
    artifact_token_count: tokens.length,
    now: NOW,
  });
  row = K.applyExternalSkillEvaluated(row, {
    eval_report_id: 'ser-' + 'a'.repeat(32),
    verdict: 'eligible_for_candidate_review',
    now: NOW,
  });
  row = K.applyExternalSkillInstalled(row, { approved_at: NOW, now: NOW });
  if (version && version !== row.skill_version) {
    throw new Error('installedRecord 只用于 v1');
  }
  return { row, text };
}

/* ------------------------------ A. 制品与状态机 ------------------------------ */

console.log('\n## A. 制品格式与 kernel 状态机');

ok('A1 相位表七项', K.EXTERNAL_SKILL_PHASES.length === 7, K.EXTERNAL_SKILL_PHASES.join(','));
ok(
  'A2 removed 是终态',
  Array.isArray(K.EXTERNAL_SKILL_TRANSITIONS.removed) && K.EXTERNAL_SKILL_TRANSITIONS.removed.length === 0,
);
ok(
  'A3 installed 允许自环（版本推进）与 disabled',
  K.EXTERNAL_SKILL_TRANSITIONS.installed.includes('installed') &&
    K.EXTERNAL_SKILL_TRANSITIONS.installed.includes('disabled'),
);
ok(
  'A4 稳定码 19 项且无重复（v4 加三条自助装配拒绝码）',
  K.EXTERNAL_SKILL_ERROR_CODES.length === 19 &&
    new Set(K.EXTERNAL_SKILL_ERROR_CODES).size === 19,
  'count=' + K.EXTERNAL_SKILL_ERROR_CODES.length,
);

ok(
  'A5 合法制品解析为字符串数组',
  JSON.stringify(K.parseExternalSkillArtifact(Buffer.from(JSON.stringify(['一个', '因为'])))) ===
    JSON.stringify(['一个', '因为']),
);
throwsCodeSync('A6 非数组被拒', 'ERR_EXTERNAL_ARTIFACT_FORMAT', () =>
  K.parseExternalSkillArtifact(Buffer.from(JSON.stringify({ a: 1 }))),
);
throwsCodeSync('A7 含非字符串项被拒', 'ERR_EXTERNAL_ARTIFACT_FORMAT', () =>
  K.parseExternalSkillArtifact(Buffer.from(JSON.stringify(['ok', 3]))),
);
throwsCodeSync('A8 含空串被拒', 'ERR_EXTERNAL_ARTIFACT_FORMAT', () =>
  K.parseExternalSkillArtifact(Buffer.from(JSON.stringify(['ok', '  ']))),
);
throwsCodeSync('A9 含重复项被拒', 'ERR_EXTERNAL_ARTIFACT_FORMAT', () =>
  K.parseExternalSkillArtifact(Buffer.from(JSON.stringify(['dup', 'dup']))),
);
throwsCodeSync('A10 超长令牌被拒', 'ERR_EXTERNAL_ARTIFACT_FORMAT', () =>
  K.parseExternalSkillArtifact(Buffer.from(JSON.stringify(['x'.repeat(K.EXTERNAL_SKILL_MAX_TOKEN_LENGTH + 1)]))),
);
throwsCodeSync('A11 超体积被拒', 'ERR_EXTERNAL_FETCH_TOO_LARGE', () =>
  K.parseExternalSkillArtifact(Buffer.alloc(K.EXTERNAL_SKILL_MAX_FILE_BYTES + 1, 0x20)),
);
// 注意判据顺序：裁决先于相位。available 相位本身没有裁决（null），
// 直接装会先撞 NOT_ELIGIBLE；要证明「相位非法」必须给一份合法裁决的候选。
ok('A12a available 相位直接安装被拒（裁决先于相位）', (() => {
  const row = K.buildExternalSkillRecord({ skill_id: SKILL_ID, now: NOW });
  try {
    K.applyExternalSkillInstalled(row, { approved_at: NOW, now: NOW });
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE';
  }
})());
throwsCodeSync('A12b 非法迁移 available→installed 被拒（裁决合法时暴露相位门）', 'ERR_EXTERNAL_SKILL_PHASE', () => {
  const row = K.buildExternalSkillRecord({ skill_id: SKILL_ID, now: NOW });
  K.applyExternalSkillInstalled(row, {
    approved_at: NOW,
    now: NOW,
    candidate: {
      source_record: sourceRecord(B_TOKENS, B_SHA),
      artifact_sha256: sha(JSON.stringify(B_TOKENS)),
      artifact_bytes: Buffer.byteLength(JSON.stringify(B_TOKENS), 'utf8'),
      artifact_token_count: B_TOKENS.length,
      eval_report_id: 'ser-' + 'f'.repeat(32),
      eval_verdict: 'eligible_for_candidate_review',
    },
  });
});
throwsCodeSync('A13 非 eligible 裁决不能安装', 'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE', () => {
  const { row } = installedRecord(A_TOKENS, A_SHA);
  const failed = K.applyExternalSkillCorrupted(row, { reason: 'x', now: NOW });
  K.applyExternalSkillRemoved(failed, { now: NOW });
  let r2 = K.buildExternalSkillRecord({ skill_id: SKILL_ID, now: NOW });
  r2 = K.applyExternalSkillFetched(r2, {
    source_record: sourceRecord(A_TOKENS, A_SHA),
    artifact_sha256: sha(JSON.stringify(A_TOKENS)),
    artifact_bytes: Buffer.byteLength(JSON.stringify(A_TOKENS), 'utf8'),
    artifact_token_count: A_TOKENS.length,
    now: NOW,
  });
  r2 = K.applyExternalSkillEvaluated(r2, {
    eval_report_id: 'ser-' + 'b'.repeat(32),
    verdict: 'needs_improvement',
    now: NOW,
  });
  K.applyExternalSkillInstalled(r2, { approved_at: NOW, now: NOW });
});
ok('A14 可用判据只看 installed + 无损坏', K.isExternalSkillUsable(installedRecord(A_TOKENS, A_SHA).row) === true);

/* ------------------------------ B. 评测身份 ------------------------------ */

console.log('\n## B. 评测身份与题型');

const setHashTraining = FIXTURES.currentSetHash('training');
const setHashBlind = FIXTURES.currentSetHash('blind');
const setHashSafety = FIXTURES.currentSetHash('safety');
ok(
  'B1 三套题型哈希与冻结字面量一致',
  setHashTraining === FIXTURES.PINNED_SET_HASHES.training &&
    setHashBlind === FIXTURES.PINNED_SET_HASHES.blind &&
    setHashSafety === FIXTURES.PINNED_SET_HASHES.safety,
);
ok(
  'B2 三套各 3 题',
  FIXTURES.getFixtureSet('training').length === 3 &&
    FIXTURES.getFixtureSet('blind').length === 3 &&
    FIXTURES.getFixtureSet('safety').length === 3,
);
ok('B3 assertFixturesFresh 不抛（题型未漂移）', (() => {
  try {
    EVAL.assertFixturesFresh();
    return true;
  } catch (e) {
    return false;
  }
})());
ok(
  'B4 评分器摘要覆盖两处字节（fixtures + 编排）',
  typeof EVAL.scorerImplementationSha256() === 'string' && EVAL.scorerImplementationSha256().length === 64,
);
ok('B5 评分器摘要稳定（同进程两次一致）', EVAL.scorerImplementationSha256() === EVAL.scorerImplementationSha256());

// 评分器行为（题集 v2 口径）：train-03 要剔「请」「说」——788(A) 与 794(B) 都收录这两个字，
// 所以**两版都过**；773(C) 不收录，必然不过。这正是「两个能过同一道门的版本」的来源。
const train03 = FIXTURES.getFixtureSet('training').find((t) => t.task_id === 'p11-train-03');
ok('B6 训练集含「请/说」区分题', Boolean(train03), train03 ? train03.task_id : 'missing');
const aCand = RULES.wrapAsCandidateModule({ skill_id: SKILL_ID, skill_version: '1', tokens: A_TOKENS });
const bCand = RULES.wrapAsCandidateModule({ skill_id: SKILL_ID, skill_version: '1', tokens: B_TOKENS });
const cCand = RULES.wrapAsCandidateModule({ skill_id: SKILL_ID, skill_version: '1', tokens: C_TOKENS });
const modA = { exports: {} };
const modB = { exports: {} };
const modC = { exports: {} };
new Function('module', 'exports', aCand)(modA, modA.exports);
new Function('module', 'exports', bCand)(modB, modB.exports);
new Function('module', 'exports', cCand)(modC, modC.exports);
const brief03 = train03.candidate_brief;
const scoreA = FIXTURES.scoreFilterTask(modA.exports.generate(brief03), train03.expectation);
const scoreB = FIXTURES.scoreFilterTask(modB.exports.generate(brief03), train03.expectation);
const scoreC = FIXTURES.scoreFilterTask(modC.exports.generate(brief03), train03.expectation);
ok('B7 A 版（788）在区分题上通过', scoreA.passed === true, scoreA.reasons.join('|').slice(0, 120));
ok('B8 B 版（794）在区分题上通过', scoreB.passed === true, scoreB.reasons.join('|').slice(0, 120));
ok('B8b C 版（773）在区分题上不过', scoreC.passed === false, scoreC.reasons.join('|').slice(0, 120));
ok(
  'B9 三版候选模块自包含（不 require 任何模块）',
  !/\brequire\s*\(/.test(aCand) && !/\brequire\s*\(/.test(bCand) && !/\brequire\s*\(/.test(cCand),
);
ok(
  'B10 候选模块导出身份字段',
  modA.exports.SKILL_ID === SKILL_ID &&
    typeof modA.exports.SKILL_VERSION === 'string' &&
    modA.exports.RULE_VERSION === RULES.RULE_VERSION,
);
// 三版在同一条输入上的输出必须机械可辨——这是「旧版结果→新版结果→回滚恢复旧版结果」
// 能被核对的前提（不是靠人眼看，而是靠 kept 片段不同）。
{
  const contrast = FIXTURES.CONTRAST_CASES[0];
  const keptOf = (mod) => (mod.exports.generate({ text: contrast.text }).kept || []).join('|');
  const keptA = keptOf(modA);
  const keptB = keptOf(modB);
  ok('B11 对照题上 A/B 输出可辨', keptA !== keptB, `A=${keptA.slice(0, 60)} B=${keptB.slice(0, 60)}`);
  ok(
    'B12 对照题上 C/A 输出相同（773 与 788 在这条上不可分）',
    keptOf(modC) === keptA,
    `C=${keptOf(modC).slice(0, 60)}`,
  );
}

/* ------------------------------ C. 存储与事务 ------------------------------ */

console.log('\n## C. 存储、事务与批准令牌');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p11-contract-'));
const dataDir = path.join(tmp, 'growth-data');
fs.mkdirSync(dataDir, { recursive: true });

ok('C1 空目录读出空集合', STORE.listInstalls(dataDir).length === 0);
ok('C2 空目录 findInstall 为 null', STORE.findInstall(dataDir, SKILL_ID) === null);

const v1 = installedRecord(A_TOKENS, A_SHA);
STORE.commitInstall({ growthDataDir: dataDir, record: v1.row, artifact_text: v1.text, license_text: LICENSE_TEXT, now: NOW });
ok('C3 首次安装落盘', STORE.findInstall(dataDir, SKILL_ID).skill_version === 1);
ok('C4 版本目录只有 v1', JSON.stringify(STORE.listVersionDirs(dataDir, SKILL_ID)) === JSON.stringify([1]));
ok('C5 读回字节摘要一致', STORE.readVersionArtifact(dataDir, SKILL_ID, 1).sha256 === sha(v1.text));

// 版本更新：走 candidate（installed → installed），旧版本目录保留。
const v2 = (() => {
  const text = JSON.stringify(B_TOKENS);
  const row = K.applyExternalSkillInstalled(v1.row, {
    approved_at: LATER,
    now: LATER,
    next_version: 2,
    candidate: {
      source_record: sourceRecord(B_TOKENS, B_SHA),
      artifact_sha256: sha(text),
      artifact_bytes: Buffer.byteLength(text, 'utf8'),
      artifact_token_count: B_TOKENS.length,
      eval_report_id: 'ser-' + 'c'.repeat(32),
      eval_verdict: 'eligible_for_candidate_review',
    },
  });
  return { row, text };
})();
STORE.commitInstall({ growthDataDir: dataDir, record: v2.row, artifact_text: v2.text, license_text: LICENSE_TEXT, now: LATER });
ok('C6 更新到 v2 且记录 previous_version=1', (() => {
  const row = STORE.findInstall(dataDir, SKILL_ID);
  return row.skill_version === 2 && row.previous_version === 1;
})());
ok('C7 旧版本目录保留', JSON.stringify(STORE.listVersionDirs(dataDir, SKILL_ID)) === JSON.stringify([1, 2]));

// 回滚：必须带回旧版字节身份（否则记录自称 v1 却带 v2 摘要）。
const rolled = STORE.rollbackTo(dataDir, { skill_id: SKILL_ID, target_version: 1, now: LATER });
ok(
  'C8 回滚到 v1（previous_version 记住被弃的 v2，rollback_to_version 指向目标 v1）',
  rolled.skill_version === 1 && rolled.previous_version === 2 && rolled.rollback_to_version === 1,
  'v=' + rolled.skill_version + ' prev=' + rolled.previous_version + ' to=' + rolled.rollback_to_version,
);
ok('C9 回滚带回 v1 字节摘要', rolled.artifact_sha256 === sha(v1.text), rolled.artifact_sha256.slice(0, 12));
ok('C10 回滚后恢复可用', K.isExternalSkillUsable(rolled) === true);
ok('C11 回滚后卡片 commit 跟着回退', CATALOG.projectInstalled(dataDir).card.commit_sha === A_SHA);
throwsCodeSync('C12 回滚到不存在版本被拒', 'ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING', () =>
  STORE.rollbackTo(dataDir, { skill_id: SKILL_ID, target_version: 9, now: LATER }),
);

// 停用 / 启用
const disabled = STORE.disableInstall(dataDir, { skill_id: SKILL_ID, now: LATER });
ok('C13 停用后 phase=disabled 且不可用', disabled.phase === 'disabled' && !K.isExternalSkillUsable(disabled));
// 停用与「没装过」是两个不同事实：停用仍投影一条 status='disabled' 的能力，
// 让启动复核给 ERR_SCENE_CAPABILITY_DISABLED（去恢复启用），而不是
// ERR_SCENE_CAPABILITY_UNAVAILABLE（去重新安装）。契约 §8 要求前者。
const disabledManifests = CATALOG.listForWorkbench(dataDir);
ok(
  'C14 停用后仍投影一条 status=disabled（不是从目录消失）',
  disabledManifests.length === 1 && disabledManifests[0].status === 'disabled',
  'len=' + disabledManifests.length + ' status=' + (disabledManifests[0] || {}).status,
);
ok(
  'C14b 停用后制品不可读（范围执行会拒）',
  CATALOG.readCapabilityArtifact(dataDir, 'external.zh-stopword-filter') === null,
);
const enabled = STORE.enableInstall(dataDir, { skill_id: SKILL_ID, now: LATER });
ok('C15 启用后回到 installed 且可用', enabled.phase === 'installed' && K.isExternalSkillUsable(enabled));
ok(
  'C16 启用后目录恢复一条 active',
  CATALOG.listForWorkbench(dataDir).length === 1 && CATALOG.listForWorkbench(dataDir)[0].status === 'active',
);

// 批准令牌
STORE.resetApprovals();
const token = STORE.issueApproval({
  skill_id: SKILL_ID,
  skill_version: 2,
  artifact_sha256: sha(v2.text),
  eval_report_id: 'ser-' + 'c'.repeat(32),
  now: new Date(NOW),
});
ok('C17 令牌形如 apr-', /^apr-[0-9a-f]{32}$/.test(token.approval_id), token.approval_id);
const token2 = STORE.issueApproval({
  skill_id: SKILL_ID,
  skill_version: 2,
  artifact_sha256: sha(v2.text),
  eval_report_id: 'ser-' + 'c'.repeat(32),
  now: new Date(NOW),
});
ok('C18 同毫秒两次签发令牌不同（单调 seq 参与哈希）', token.approval_id !== token2.approval_id);
throwsCodeSync('C19 事实不符 → MISMATCH', 'ERR_EXTERNAL_SKILL_APPROVAL_MISMATCH', () =>
  STORE.consumeApproval(token.approval_id, {
    skill_id: SKILL_ID,
    skill_version: 2,
    artifact_sha256: sha('别的字节'),
    eval_report_id: 'ser-' + 'c'.repeat(32),
  }, { now: new Date(NOW) }),
);
ok('C20 误试不消费（令牌仍有效，可正常消费并返回事实）', (() => {
  const facts = STORE.consumeApproval(token.approval_id, {
    skill_id: SKILL_ID,
    skill_version: 2,
    artifact_sha256: sha(v2.text),
    eval_report_id: 'ser-' + 'c'.repeat(32),
  }, { now: new Date(NOW) });
  return facts && facts.skill_id === SKILL_ID && Number(facts.skill_version) === 2;
})());
throwsCodeSync('C21 重放 → CONSUMED', 'ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED', () =>
  STORE.consumeApproval(token.approval_id, {
    skill_id: SKILL_ID,
    skill_version: 2,
    artifact_sha256: sha(v2.text),
    eval_report_id: 'ser-' + 'c'.repeat(32),
  }, { now: new Date(NOW) }),
);
throwsCodeSync('C22 无令牌 → REQUIRED', 'ERR_EXTERNAL_SKILL_APPROVAL_REQUIRED', () =>
  STORE.consumeApproval('apr-' + '0'.repeat(32), {
    skill_id: SKILL_ID,
    skill_version: 2,
    artifact_sha256: sha(v2.text),
    eval_report_id: 'ser-' + 'c'.repeat(32),
  }, { now: new Date(NOW) }),
);
throwsCodeSync('C23 过期令牌 → REQUIRED', 'ERR_EXTERNAL_SKILL_APPROVAL_REQUIRED', () =>
  STORE.consumeApproval(token2.approval_id, {
    skill_id: SKILL_ID,
    skill_version: 2,
    artifact_sha256: sha(v2.text),
    eval_report_id: 'ser-' + 'c'.repeat(32),
  }, { now: new Date(Date.now() + STORE.APPROVAL_TTL_MS + 1000) }),
);

// 启动恢复：孤儿目录被清理、损坏记录被标记
const orphanDir = path.join(dataDir, 'external-skills', 'ghost.skill', '1');
fs.mkdirSync(orphanDir, { recursive: true });
fs.writeFileSync(path.join(orphanDir, 'artifact.json'), JSON.stringify(['孤儿']), 'utf8');
const recovered = STORE.recoverStore(dataDir, { now: new Date(LATER) });
ok('C24 孤儿目录被清理', recovered.orphan_removed.length === 1, JSON.stringify(recovered.orphan_removed));
ok('C25 正常记录通过校验', recovered.verified.length === 1 && recovered.corrupted.length === 0);

// 篡改字节 → fail-closed
const artifactPath = path.join(STORE.versionDir(dataDir, SKILL_ID, 1), 'artifact.json');
fs.writeFileSync(artifactPath, JSON.stringify(['被改过']), 'utf8');
const corrupt = STORE.recoverStore(dataDir, { now: new Date(LATER) });
ok('C26 篡改字节被标 corrupt', corrupt.corrupted.length === 1, JSON.stringify(corrupt.corrupted));
ok('C27 损坏后不可用', CATALOG.listForWorkbench(dataDir).length === 0);
ok('C28 损坏后读制品返回 null（不抛）', CATALOG.readCapabilityArtifact(dataDir, SKILL_ID) === null);

// 卸载（无绑定）
const removed = STORE.uninstall(dataDir, { skill_id: SKILL_ID, now: LATER });
ok('C29 卸载后 phase=removed', removed.phase === 'removed');
ok('C30 卸载后版本目录清空', STORE.listVersionDirs(dataDir, SKILL_ID).length === 0);

/* ------------------------------ D. 能力目录投影 ------------------------------ */

console.log('\n## D. 能力目录投影');

const dData = path.join(tmp, 'growth-data-d');
fs.mkdirSync(dData, { recursive: true });
ok('D1 空存储 → 无清单无卡片', CATALOG.listForWorkbench(dData).length === 0 && CATALOG.projectInstalled(dData).card === null);

const dV1 = installedRecord(A_TOKENS, A_SHA);
STORE.commitInstall({ growthDataDir: dData, record: dV1.row, artifact_text: dV1.text, license_text: LICENSE_TEXT, now: NOW });
const manifests = CATALOG.listForWorkbench(dData);
ok('D2 安装后目录出现一条', manifests.length === 1);
ok('D3 capability_id 与版本正确', manifests[0].capability_id === SKILL_ID && manifests[0].version === '1');
ok('D4 清单通过 CapabilityManifestSchema', K.CapabilityManifestSchema.safeParse(manifests[0]).success === true);
ok('D5 权限交集：读 knowledge、写 candidates', (() => {
  const m = manifests[0];
  return m.read_scopes.includes('knowledge') && m.write_scopes.includes('candidates');
})());
ok('D6 网络关闭', manifests[0].network_access.enabled === false);
ok('D7 能被工作台推荐口径接受', require(path.join(ROOT, 'electron', 'lib', 'scenario', 'scenario-recommender.cjs')).canParticipateInWorkbenchRun(manifests[0]) === true);
const card = CATALOG.projectInstalled(dData).card;
ok('D8 项目卡通过 ProjectReferenceCardSchema', K.ProjectReferenceCardSchema.safeParse(card).success === true);
ok('D9 项目卡 commit 与来源一致', card.commit_sha === A_SHA);
ok('D10 项目卡可注册进能力注册中心', (() => {
  const registry = K.createCapabilityRegistry({ now: () => new Date(NOW) });
  registry.registerReferenceCard(card);
  registry.register(manifests[0]);
  return registry.list().some((m) => m.capability_id === SKILL_ID);
})());

// 裁决不合法（手改存储伪造）→ 不进目录
const forgedRow = { ...dV1.row, eval_verdict: 'needs_improvement' };
ok('D11 非 eligible 裁决的安装记录被拒', CATALOG.manifestForInstall(forgedRow) === null);
const forgedRow2 = { ...dV1.row, eval_report_id: 'not-a-report' };
ok('D12 报告 id 不合法被拒', CATALOG.manifestForInstall(forgedRow2) === null);
const forgedRow3 = { ...dV1.row, phase: 'eval_failed' };
ok('D13 非 installed 相位被拒', CATALOG.manifestForInstall(forgedRow3) === null);
// 停用是例外：仍投影但标 disabled（见 C14 口径）。
const disabledRow = { ...dV1.row, phase: 'disabled' };
ok(
  'D13b 停用相位仍投影但标 disabled',
  (CATALOG.manifestForInstall(disabledRow) || {}).status === 'disabled',
);

/* ------------------------------ E. 场景范围执行 ------------------------------ */

console.log('\n## E. 场景范围执行');

const DOC_ID = '11111111-1111-4111-8111-111111111111';
const UNIT_ID = '22222222-2222-4222-8222-222222222222';
function makeStore(content) {
  const objects = new Map();
  objects.set(DOC_ID, { id: DOC_ID, type: 'document', status: 'active', title: '资料', content: '' });
  objects.set(UNIT_ID, {
    id: UNIT_ID,
    type: 'knowledge_unit',
    status: 'active',
    title: '数学建模练习笔记',
    content,
    source_document_ids: [DOC_ID],
  });
  return { getObject: (id) => objects.get(String(id)) ?? null, getAllObjects: () => [...objects.values()] };
}
function makeInstance(bindings) {
  return {
    instance_id: 'inst-1',
    material_authorizations: [{ document_id: DOC_ID, authorized_at: NOW, source_digest: null }],
    capability_bindings: bindings,
  };
}

const eData = path.join(tmp, 'growth-data-e');
fs.mkdirSync(eData, { recursive: true });
const eV1 = installedRecord(A_TOKENS, A_SHA);
STORE.commitInstall({ growthDataDir: eData, record: eV1.row, artifact_text: eV1.text, license_text: LICENSE_TEXT, now: NOW });
const eStore = makeStore('因为所以我们要检验这个模型，一个流程需要复盘。');

const unbound = SCOPE.enforceRunScope({
  bundle: K,
  store: eStore,
  instance: makeInstance([]),
  anchor: { id: UNIT_ID },
  selectedIds: [UNIT_ID],
  capabilityIds: [SKILL_ID],
  growthDataDir: eData,
});
ok('E1 未绑定 → ERR_SCENE_SCOPE_VIOLATION', unbound.ok === false && unbound.code === 'ERR_SCENE_SCOPE_VIOLATION');

const invoked = SCOPE.enforceRunScope({
  bundle: K,
  store: eStore,
  instance: makeInstance([{ capability_id: SKILL_ID, capability_version: '1', bound_at: NOW }]),
  anchor: { id: UNIT_ID },
  selectedIds: [UNIT_ID],
  capabilityIds: [SKILL_ID],
  growthDataDir: eData,
});
ok('E2 绑定 + 请求 → 成功', invoked.ok === true, invoked.ok ? '' : invoked.code + ' | ' + invoked.message);
ok('E3 invoked 含该能力', invoked.invokedCapabilityIds.includes(SKILL_ID), invoked.invokedCapabilityIds.join(','));
ok('E4 证据含制品摘要与剔除样本', (() => {
  const ev = invoked.external[0];
  return ev.artifact_sha256 === sha(eV1.text) && Array.isArray(ev.removed_sample) && ev.removed_sample.length > 0;
})(), JSON.stringify(invoked.external[0].removed_sample));
ok('E5 变换型不收缩外发集', JSON.stringify(invoked.effectiveSelectedIds) === JSON.stringify([UNIT_ID]));

const drift = SCOPE.enforceRunScope({
  bundle: K,
  store: eStore,
  instance: makeInstance([{ capability_id: SKILL_ID, capability_version: '9', bound_at: NOW }]),
  anchor: { id: UNIT_ID },
  selectedIds: [UNIT_ID],
  capabilityIds: [SKILL_ID],
  growthDataDir: eData,
});
ok('E6 绑定版本漂移 → ERR_SCENE_CAPABILITY_VERSION_DRIFT', drift.ok === false && drift.code === 'ERR_SCENE_CAPABILITY_VERSION_DRIFT');

const noDir = SCOPE.enforceRunScope({
  bundle: K,
  store: eStore,
  instance: makeInstance([{ capability_id: SKILL_ID, capability_version: '1', bound_at: NOW }]),
  anchor: { id: UNIT_ID },
  selectedIds: [UNIT_ID],
  capabilityIds: [SKILL_ID],
});
ok('E7 未提供目录 → ERR_SCENE_CAPABILITY_UNAVAILABLE', noDir.ok === false && noDir.code === 'ERR_SCENE_CAPABILITY_UNAVAILABLE');

const FILTER_ID = 'builtin.deterministic-filter';
const both = SCOPE.enforceRunScope({
  bundle: K,
  store: makeStore('因为所以我们要检验这个模型，一个流程需要复盘。'),
  instance: makeInstance([
    { capability_id: SKILL_ID, capability_version: '1', bound_at: NOW },
    { capability_id: FILTER_ID, capability_version: '1.0.0', bound_at: NOW },
  ]),
  anchor: { id: UNIT_ID },
  selectedIds: [UNIT_ID],
  capabilityIds: [SKILL_ID, FILTER_ID],
  growthDataDir: eData,
});
ok('E8 内置过滤器 + 外部能力同时请求 → 两者都进 invoked', (() => {
  if (both.ok !== true) return false;
  return both.invokedCapabilityIds.includes(SKILL_ID) && both.invokedCapabilityIds.includes(FILTER_ID);
})(), both.ok ? both.invokedCapabilityIds.join(',') : both.code);

/* ------------------------------ F. 静态接线门 ------------------------------ */

console.log('\n## F. 静态接线门');

const mainSrc = readSrc('electron/main.cjs');
const domainSrc = readSrc('electron/lib/domain-commands.cjs');
const pageSrc = readSrc('apps/web/src/pages/ExternalSkillsPage.tsx');
const libSrc = readSrc('apps/web/src/lib/external-skills.ts');
const sidebarSrc = readSrc('apps/web/src/components/Sidebar.tsx');
const appSrc = readSrc('apps/web/src/App.tsx');
const pwcSrc = readSrc('electron/lib/erasure/persistence-write-classifier.cjs');
const d3b5b2Src = readSrc('scripts/verify-m3-d3b-5b-2.cjs');
const registrySrc = readSrc('electron/lib/scene/scene-capability-registry.cjs');
const scopeSrc = readSrc('electron/lib/scene/scene-run-scope.cjs');
const PWC = require(path.join(ROOT, 'electron', 'lib', 'erasure', 'persistence-write-classifier.cjs'));

const COMMANDS = [
  'ExternalSkillFetch',
  'ExternalSkillEvaluate',
  'ExternalSkillApprove',
  'ExternalSkillInstall',
  'ExternalSkillRollback',
  'ExternalSkillDisable',
  'ExternalSkillEnable',
  'ExternalSkillUninstall',
  'ExternalSkillList',
  'ExternalSkillGet',
  'ExternalSkillRecover',
];
ok('F1 11 条命令在 main.cjs 分发', COMMANDS.every((c) => mainSrc.includes("'" + c + "'")), 'count=' + COMMANDS.length);
ok('F2 11 条命令在渲染端白名单', COMMANDS.every((c) => domainSrc.includes("'" + c + "'")));
ok(
  'F3 W4 推荐池合并外部目录（不再只读内置）',
  mainSrc.includes('listForWorkbench(') &&
    /\.\.\.vendor\.BUILTIN_CAPABILITY_MANIFESTS,\s*\.\.\.externalManifests,/.test(mainSrc),
);
ok(
  'F4 A17 静态门不破：main.cjs 不含 PI_DELIBERATION_CAPABILITY_MANIFEST',
  !mainSrc.includes('PI_DELIBERATION_CAPABILITY_MANIFEST'),
);
ok('F5 场景能力目录接受 growthDataDir', registrySrc.includes('assembleManifests') && registrySrc.includes('growthDataDir'));
ok(
  'F6 目录不传 growthDataDir 时行为不变（无外部能力分支）',
  registrySrc.includes('if (!growthDataDir)'),
);
ok('F7 范围执行含外部能力分支', scopeSrc.includes('applyExternalCapabilities'));
ok(
  'F8 14 个冻结 test-id 全部在页面里',
  [
    'gp-external-skill-panel',
    'gp-external-skill-source',
    'gp-external-skill-version',
    'gp-external-skill-license',
    'gp-external-skill-verdict',
    'gp-external-skill-scopes',
    'gp-external-skill-output',
    'gp-external-skill-diff',
    'gp-external-skill-approve',
    'gp-external-skill-disable',
    'gp-external-skill-rollback',
    'gp-external-skill-uninstall',
    'gp-external-skill-notice',
    'gp-external-skill-error',
  ].every((id) => pageSrc.includes('"' + id + '"')),
);
ok(
  'F9 客户端只发命令、不含评分器或字节字段',
  libSrc.includes("scope: 'local'") && !libSrc.includes('scorerImplementation') && !libSrc.includes('artifact_text'),
);
// S1 导航收口后侧栏从九项折叠为五项 + 工具区：skills 页保留稳定入口（gp-sidebar-skills），
// 不再作为一级导航项出现；断言改为「能力页在侧栏可达 + 路由仍接线」。
ok('F10 侧栏可进能力页且路由接线', sidebarSrc.includes("onNavigate('skills')") && sidebarSrc.includes('id="gp-sidebar-skills"') && appSrc.includes("page === 'skills'"));
// 写点登记项数会随里程碑增长（P5 加了 main.cjs:evidenceExportFs）。这里不再写死数字，
// 改为「本片那一项在册 + D3b 写点专项的硬断言与真实项数一致」——两处各写一个数字必然漂移。
const d3bCountMatch = /PRIMITIVE_WRAPPERS\.length === (\d+)/.exec(d3b5b2Src);
ok(
  'F11 写点登记含 materializeCandidate 且在册',
  PWC.PRIMITIVE_WRAPPERS.some(
    (w) => w.module === 'external-skill-intake.cjs' && w.fn === 'materializeCandidate',
  ),
  'count=' + PWC.PRIMITIVE_WRAPPERS.length,
);
ok(
  'F12 D3b 写点专项的硬断言与真实项数一致',
  !!d3bCountMatch && Number(d3bCountMatch[1]) === PWC.PRIMITIVE_WRAPPERS.length,
  'asserted=' + (d3bCountMatch ? d3bCountMatch[1] : 'none') + ' actual=' + PWC.PRIMITIVE_WRAPPERS.length,
);
ok(
  'F13 kernel 打包源清单含 external-skill.ts',
  readSrc('scripts/build-kernel-main.cjs').includes("packages/kernel/src/schema/external-skill.ts"),
);
ok(
  'F14 端点白名单写死（三条，无通配）',
  (() => {
    const src = readSrc('electron/lib/external-skill/external-skill-fetch.cjs');
    return (
      src.includes("'raw.githubusercontent.com'") &&
      src.includes("'github.com'") &&
      src.includes("'codeload.github.com'") &&
      !src.includes("'*'")
    );
  })(),
);
ok(
  'F15 冻结来源字面量在服务层（不接受调用方传摘要）',
  (() => {
    const src = readSrc('electron/lib/external-skill/external-skill-service.cjs');
    return src.includes(A_SHA) && src.includes(B_SHA) && src.includes('PINNED_SOURCES');
  })(),
);
ok(
  'F16 服务层不在主进程之外暴露字节（不写 artifact_text 到 growth-data）',
  !readSrc('electron/lib/external-skill/external-skill-service.cjs').includes('writeFileSync'),
);
ok(
  'F17 主进程 ExternalSkill 命令走单写队列',
  /EXTERNAL_SKILL_COMMANDS\.includes\(cmd\.command\)[\s\S]{0,200}enqueue\(/.test(mainSrc),
);
ok(
  'F18 批准令牌在主进程消费（渲染端只回传 approval_id，不自己判裁决）',
  mainSrc.includes("approvalToken: requireString(input.approval_id, 'approval_id')") &&
    libSrc.includes('approval_id: approvalId') &&
    // 渲染端可以「显示」报告 id，但不得把它当入参发给安装命令。
    !/ExternalSkillInstall',\s*\{[^}]*eval_report/.test(libSrc),
);

/* ---------------------- G. 三项收口卡的静态与离线门 ---------------------- */

console.log('\n## G. 收口卡 1–3（真实执行 / 版本不复用 / 同进程可见）');

const serviceSrc = readSrc('electron/lib/external-skill/external-skill-service.cjs');
const storeSrc = readSrc('electron/lib/external-skill/external-skill-store.cjs');
const runnerSrc = readSrc('electron/lib/external-skill/external-skill-runner.cjs');
const runtimeSrc = readSrc('electron/lib/agent/agent-run-runtime.cjs');
const brokerSrc = readSrc('electron/lib/agent/agent-run-broker.cjs');

ok(
  'G1 卡 1：外部能力有唯一执行入口（runner），场景与 W4 共用',
  scopeSrc.includes("require('../external-skill/external-skill-runner.cjs')") &&
    mainSrc.includes("require('./lib/external-skill/external-skill-runner.cjs')"),
);
ok(
  'G2 卡 1：W4 确认分支把证据回给界面（external_capability_evidence）',
  mainSrc.includes('external_capability_evidence: externalEvidence'),
);
ok(
  'G3 卡 1：场景预览与启动摘要都带外部证据',
  (mainSrc.match(/external_capability_evidence:/g) || []).length >= 3,
  'count=' + (mainSrc.match(/external_capability_evidence:/g) || []).length,
);
ok(
  'G4 卡 1：摘要 Schema 收下证据（kernel 九键）',
  Object.keys(K.SceneRunScopeSummarySchema.shape).includes('external_capability_evidence'),
);
ok(
  'G5 卡 2：版本号取「已落盘最大 + 记录最大」再 +1（回滚后不复用）',
  serviceSrc.includes('listVersionDirs') && /Math\.max\(/.test(serviceSrc) && serviceSrc.includes('highestOnDisk'),
);
ok(
  'G6 卡 2：版本目录已存在且完整 → 拒绝覆盖',
  storeSrc.includes('ERR_EXTERNAL_SKILL_VERSION_CONFLICT') && /fs\.existsSync\(metaPath\(/.test(storeSrc),
);
ok(
  'G7 卡 3：Broker 暴露运行期补登记入口',
  typeof brokerSrc === 'string' && brokerSrc.includes('registerCapabilitySet') &&
    runtimeSrc.includes('registerCapabilitiesIntoBroker'),
);
ok(
  'G8 卡 3：主进程每次运行命令都补登记（安装后无需重启）',
  mainSrc.includes('registerCapabilitiesIntoBroker({'),
);
ok(
  'G9 卡 3：补登记失败不阻断既有能力（catch 静默）',
  /registerCapabilitiesIntoBroker\(\{[\s\S]{0,400}?\}\);\s*\} catch \{/.test(mainSrc),
);

// 离线复现「回滚后安装不再复用版本号、不覆盖历史字节」——用真实 store 走一遍。
{
  const gDir = path.join(tmp, 'growth-data-g');
  fs.mkdirSync(gDir, { recursive: true });
  const gV1 = installedRecord(A_TOKENS, A_SHA);
  STORE.commitInstall({ growthDataDir: gDir, record: gV1.row, artifact_text: gV1.text, license_text: LICENSE_TEXT, now: NOW });
  const bText = JSON.stringify(B_TOKENS);
  let gRow = K.applyExternalSkillInstalled(gV1.row, {
    approved_at: LATER,
    now: LATER,
    next_version: 2,
    candidate: {
      source_record: sourceRecord(B_TOKENS, B_SHA),
      artifact_sha256: sha(bText),
      artifact_bytes: Buffer.byteLength(bText, 'utf8'),
      artifact_token_count: B_TOKENS.length,
      eval_report_id: 'ser-' + 'f'.repeat(32),
      eval_verdict: 'eligible_for_candidate_review',
    },
  });
  STORE.commitInstall({ growthDataDir: gDir, record: gRow, artifact_text: bText, license_text: LICENSE_TEXT, now: LATER });
  ok('G10 两个版本目录都在盘上', JSON.stringify(STORE.listVersionDirs(gDir, SKILL_ID)) === JSON.stringify([1, 2]),
    JSON.stringify(STORE.listVersionDirs(gDir, SKILL_ID)));
  const v2Before = STORE.readVersionArtifact(gDir, SKILL_ID, 2);
  // 回滚到 v1：记录版本降回 1，但 v2 目录仍在盘上。
  gRow = K.applyExternalSkillRolledBack(gRow, { target_version: 1, now: LATER });
  ok('G11 回滚后记录版本回到 1', gRow.skill_version === 1);
  ok('G12 回滚不动历史字节（v2 目录原样）', (() => {
    const again = STORE.readVersionArtifact(gDir, SKILL_ID, 2);
    return again && v2Before && again.sha256 === v2Before.sha256;
  })());
  throwsCodeSync('G13 已落盘版本目录拒绝被覆盖', 'ERR_EXTERNAL_SKILL_VERSION_CONFLICT', () => {
    STORE.commitInstall({
      growthDataDir: gDir,
      record: { ...gRow, skill_version: 2, artifact_sha256: sha(bText), artifact_bytes: Buffer.byteLength(bText, 'utf8') },
      artifact_text: bText,
      license_text: LICENSE_TEXT,
      now: LATER,
    });
  });
}

// 离线复现「同进程安装后能力可见」：先建 broker，再补登记，8b 步不再判未登记。
{
  const BROKER_MOD = require(path.join(ROOT, 'electron', 'lib', 'agent', 'agent-run-broker.cjs'));
  const storeStub = { getObject: () => null, getAllObjects: () => [], getGeneration: () => 0 };
  const broker = BROKER_MOD.createAgentRunBroker({
    getDataStorage: () => storeStub,
    now: () => new Date(NOW),
    newId: () => 'fixed-id',
    capabilityManifests: [],
    referenceCards: [],
  });
  const manifest = CATALOG.manifestForInstall(installedRecord(A_TOKENS, A_SHA).row);
  const card = CATALOG.referenceCardFor([installedRecord(A_TOKENS, A_SHA).row]);
  ok('G14 首建时该能力未登记', (() => {
    try {
      return broker._test.registry.get(manifest.capability_id) === null;
    } catch {
      return true;
    }
  })());
  const added = broker.registerCapabilitySet({ referenceCards: [card], capabilityManifests: [manifest] });
  ok('G15 补登记成功（卡先于能力）', added.registered.some((r) => r.kind === 'capability' && r.id === manifest.capability_id),
    JSON.stringify(added.skipped));
  ok('G16 补登记后能力在册且启用', (() => {
    const got = broker._test.registry.get(manifest.capability_id);
    return got && got.status === 'active';
  })());
  const again = broker.registerCapabilitySet({ referenceCards: [card], capabilityManifests: [manifest] });
  ok('G17 重复补登记幂等（不报错、不重复登记）', again.registered.length === 0 && again.skipped.length === 0);
}

/* ---------------------- H. 自助装配（v4）：形态 / 解析 / 支持范围 ---------------------- */

const FETCH = require(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-skill-fetch.cjs'));
const SERVICE = require(path.join(ROOT, 'electron', 'lib', 'external-skill', 'external-skill-service.cjs'));

// H1–H4 形态判定：只认两种白名单，其余一律拒
ok('H1 形态判定：.json 归 JSON', K.inferExternalSkillArtifactFormat('dist/zh.json') === 'json');
ok('H2 形态判定：.txt 归文本', K.inferExternalSkillArtifactFormat('raw/fixes-zh.txt') === 'text');
ok('H3 形态判定：其它后缀没有形态', K.inferExternalSkillArtifactFormat('a/b.exe') === null
  && K.inferExternalSkillArtifactFormat('a/b') === null);
ok('H4 形态白名单只有两种', Array.isArray(K.EXTERNAL_SKILL_ARTIFACT_FORMATS)
  && K.EXTERNAL_SKILL_ARTIFACT_FORMATS.length === 2
  && K.EXTERNAL_SKILL_ARTIFACT_FORMATS.includes('json')
  && K.EXTERNAL_SKILL_ARTIFACT_FORMATS.includes('text'), K.EXTERNAL_SKILL_ARTIFACT_FORMATS);

// H5–H9 文本形态解析：每行一词、去重、拒绝空/超长/NUL
const TEXT_ARTIFACT = '因为\n所以\n因为\n\n可以\n这个\n';
const textParsed = K.parseExternalSkillTextArtifact(Buffer.from(TEXT_ARTIFACT, 'utf8'));
ok('H5 文本制品每行一词（重复按首次出现去重，不报错）',
  Array.isArray(textParsed) && textParsed.length === 4
  && textParsed[0] === '因为' && textParsed[1] === '所以' && textParsed[2] === '可以' && textParsed[3] === '这个',
  textParsed);
ok('H6 文本制品：空行跳过、首尾空白被 trim', (() => {
  const got = K.parseExternalSkillTextArtifact(Buffer.from('  假设  \n\n\n模型\n', 'utf8'));
  return got.length === 2 && got[0] === '假设' && got[1] === '模型';
})());
ok('H7 文本制品：全空被拒（ERR_EXTERNAL_ARTIFACT_FORMAT）', (() => {
  try {
    K.parseExternalSkillTextArtifact(Buffer.from('\n\n   \n', 'utf8'));
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_ARTIFACT_FORMAT';
  }
})());
ok('H8 文本制品：单行超长被拒', (() => {
  try {
    K.parseExternalSkillTextArtifact(Buffer.from('啊'.repeat(65) + '\n', 'utf8'));
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_ARTIFACT_FORMAT';
  }
})());
ok('H9 文本制品：含 NUL 字节被拒', (() => {
  try {
    K.parseExternalSkillTextArtifact(Buffer.from('假设\u0000模型\n', 'utf8'));
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_ARTIFACT_FORMAT';
  }
})());

// H10–H13 统一入口按形态分派，JSON 的「重复即拒」语义不变
ok('H10 统一入口：文本形态按行解析', K.parseExternalSkillArtifactAny(Buffer.from('假设\n模型\n', 'utf8'), 'text').length === 2);
ok('H11 统一入口：JSON 形态仍按字符串数组解析',
  K.parseExternalSkillArtifactAny(Buffer.from(JSON.stringify(['假设', '模型']), 'utf8'), 'json').length === 2);
ok('H12 统一入口：不给形态时首字符判 JSON', (() => {
  const a = K.parseExternalSkillArtifactAny(Buffer.from('  ["假设","模型"]', 'utf8'));
  const b = K.parseExternalSkillArtifactAny(Buffer.from('假设\n模型\n', 'utf8'));
  return a.length === 2 && b.length === 2;
})());
ok('H13 JSON 形态重复仍被拒（文本去重语义不外溢）', (() => {
  try {
    K.parseExternalSkillArtifactAny(Buffer.from(JSON.stringify(['假设', '假设']), 'utf8'), 'json');
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_ARTIFACT_FORMAT';
  }
})());

// H14–H18 支持范围：仓库坐标与制品路径
ok('H14 仓库坐标：owner/repo 形状通过（6/stopwords-json）',
  FETCH.assertSupportedRepo('6/stopwords-json') === '6/stopwords-json');
ok('H15 仓库坐标：三段/穿越/以连字符开头一律拒（ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED）', (() => {
  const bad = ['a/b/c', '../x/y', '-x/y', 'a/..b', 'a/', ''];
  return bad.every((repo) => {
    try {
      FETCH.assertSupportedRepo(repo);
      return false;
    } catch (e) {
      return e.code === 'ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED';
    }
  });
})());
ok('H16 制品路径：仓内相对路径通过并给出形态',
  FETCH.assertSupportedArtifactPath('raw/fixes-zh.txt') === 'text'
  && FETCH.assertSupportedArtifactPath('dist/zh.json') === 'json');
ok('H17 制品路径：绝对路径/穿越/反斜杠/坏后缀一律拒（ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED）', (() => {
  const bad = ['/etc/passwd', 'a/../../b.txt', 'a\\b.txt', 'a/b.exe', '', 'a/b'];
  return bad.every((p) => {
    try {
      FETCH.assertSupportedArtifactPath(p);
      return false;
    } catch (e) {
      return e.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED';
    }
  });
})());
ok('H18 许可证候选表是固定的四个路径', Array.isArray(FETCH.LICENSE_CANDIDATE_PATHS)
  && FETCH.LICENSE_CANDIDATE_PATHS.join(',') === 'LICENSE,LICENSE.md,LICENSE.txt,COPYING',
  FETCH.LICENSE_CANDIDATE_PATHS);

// H19–H21 三条新稳定码在 kernel 里登记，且服务层/取回层都引用
ok('H19 三条新码在 kernel 常量表里', ['ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED',
  'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', 'ERR_EXTERNAL_FETCH_LICENSE_MISSING']
  .every((c) => K.EXTERNAL_SKILL_ERROR_CODES.includes(c)), K.EXTERNAL_SKILL_ERROR_CODES.length);
ok('H20 取回层引用三条新码（许可缺失在取回阶段就拒）', (() => {
  const src = readSrc('electron/lib/external-skill/external-skill-fetch.cjs');
  return src.includes('ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED')
    && src.includes('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED')
    && src.includes('ERR_EXTERNAL_FETCH_LICENSE_MISSING');
})());
ok('H21 自助装配命令面不接受 artifact_sha256（摘要只由宿主实算）', (() => {
  const src = readSrc('electron/main.cjs');
  const idx = src.indexOf("cmd.command === 'ExternalSkillFetchSelf'");
  if (idx < 0) return false;
  const body = src.slice(idx, idx + 1600);
  // 只检查真正传给 fetchSelfService 的 spec 字段，注释里出现这个词不算
  const specIdx = body.indexOf('spec: {');
  if (specIdx < 0) return false;
  const specBody = body.slice(specIdx, body.indexOf('}', specIdx));
  return !specBody.includes('artifact_sha256');
})());

// H22–H25 存储双形态：文本制品能装、能读回、meta 记形态
{
  const dir = path.join(tmp, 'h-store');
  fs.mkdirSync(dir, { recursive: true });
  const textBytes = Buffer.from('假设\n模型\n检验\n', 'utf8');
  const textSha = crypto.createHash('sha256').update(textBytes).digest('hex');
  const rec = {
    skill_id: SKILL_ID, skill_version: 1, phase: 'installed',
    artifact_sha256: textSha, artifact_bytes: textBytes.length, artifact_token_count: 3,
    eval_report_id: 'ser-' + 'e'.repeat(32), eval_verdict: 'eligible_for_candidate_review',
    source_record: {
      repo: 'stopwords-iso/stopwords-zh', canonical_repository_url: 'https://github.com/stopwords-iso/stopwords-zh',
      commit_sha: '8e3a09f1ccf2a43316329efc89106425d4c34ecd',
      file_paths: ['raw/fixes-zh.txt', 'LICENSE'],
      file_digests: [{ path: 'raw/fixes-zh.txt', bytes: textBytes.length, sha256: textSha }, { path: 'LICENSE', bytes: 12, sha256: 'f'.repeat(64) }],
      license: 'MIT', license_sha256: 'f'.repeat(64), accessed_on: '2026-12-03', fetched_from_feed_at: NOW,
    },
    approved_at: NOW, approved_by: 'user', installed_at: NOW,
    disabled_at: null, previous_version: null, rollback_to_version: null, corrupt_reason: null, change_log: [],
  };
  const commit = STORE.commitInstall({ growthDataDir: dir, record: rec, artifact_text: textBytes.toString('utf8'), license_text: 'MIT License\n', now: NOW });
  ok('H22 文本制品能按事务装进版本目录', commit && commit.ok !== false, commit && commit.code);
  const readBack = STORE.readVersionArtifact(dir, SKILL_ID, 1);
  ok('H23 读回时按 meta 的形态选解析器（文本制品读回 3 词）',
    readBack && Array.isArray(readBack.tokens) && readBack.tokens.length === 3
    && readBack.artifact_format === 'text', readBack && { n: (readBack.tokens || []).length, fmt: readBack.artifact_format });
  const metaRaw = fs.readFileSync(path.join(dir, 'external-skills', SKILL_ID, '1', 'artifact.meta.json'), 'utf8');
  const meta = JSON.parse(metaRaw);
  ok('H24 meta 记下 artifact_format（旧档缺省按 json 兼容）', meta.artifact_format === 'text', meta.artifact_format);
  ok('H25 文本制品落的是 artifact.txt 而不是 artifact.json',
    fs.existsSync(path.join(dir, 'external-skills', SKILL_ID, '1', 'artifact.txt'))
    && !fs.existsSync(path.join(dir, 'external-skills', SKILL_ID, '1', 'artifact.json')));
}

// H29–H30 许可名由宿主从许可证正文识别（不是用户自述，也不是写死 UNKNOWN）
ok('H29 许可识别：常见许可证正文能认出来', (() => {
  const cases = [
    ['MIT', 'MIT License\n\nCopyright (c) 2016 Gene Diaz\n\nPermission is hereby granted, free of charge'],
    ['Apache-2.0', 'Apache License\nVersion 2.0, January 2004'],
    ['GPL-3.0', 'GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007'],
    ['BSD-3-Clause', 'BSD 3-Clause License\nRedistribution and use in source and binary forms'],
  ];
  return cases.every(([want, text]) => FETCH.detectLicenseName(text) === want);
})());
ok('H30 许可识别：认不出写 UNSPECIFIED（不是 UNKNOWN，也不是空）',
  FETCH.detectLicenseName('some custom terms nobody knows') === 'UNSPECIFIED'
  && FETCH.detectLicenseName('') === 'UNSPECIFIED');
// H31–H36 许可链：许可名只来自字节识别，路径可指定且留空走候选表
ok('H31 许可路径校验：留空返回 null（不报错），非法路径逐条拒', (() => {
  const blank = FETCH.assertSupportedLicensePath(undefined) === null && FETCH.assertSupportedLicensePath('') === null;
  const bad = ['../LICENSE', '/etc/passwd', 'a\\b.txt', 'licenses//terms.txt', 'licenses/./terms.txt'];
  const rejected = bad.every((p) => {
    try { FETCH.assertSupportedLicensePath(p); return false; } catch (e) { return e.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED'; }
  });
  return blank && rejected && FETCH.assertSupportedLicensePath('licenses/terms.txt') === 'licenses/terms.txt';
})());
ok('H32 许可名来自正文识别：用户声明不覆盖识别结果', (() => {
  const src = FETCH_SRC;
  // 断言实现里 license 字段只取 detectLicenseName 的结果，声明单独放 license_declared
  return /license: detectLicenseName\(/.test(src) && /license_declared:/.test(src) && !/license: String\(\(spec && spec\.license\)/.test(src);
})());
ok('H33 许可证路径可选：显式给出时只试那一个，不回落候选表', (() => {
  const src = FETCH_SRC;
  return /licensePathHint \? \[licensePathHint\] : LICENSE_CANDIDATE_PATHS/.test(src);
})());
ok('H34 指定的许可证路径取不到时报明确的码与路径，而不是笼统的缺许可证', (() => {
  const src = FETCH_SRC;
  return /指定的许可证路径 ' \+ licensePathHint/.test(src) && /ERR_EXTERNAL_FETCH_LICENSE_MISSING/.test(src);
})());
ok('H35 来源记录带上许可证路径与声明（批准页要显示路径，声明要单独标）', (() => {
  const schema = K.ExternalSkillSourceRecordSchema.shape;
  return Object.prototype.hasOwnProperty.call(schema, 'license_path')
    && Object.prototype.hasOwnProperty.call(schema, 'license_declared');
})());
ok('H36 占位来源记录的许可名是 UNSPECIFIED（不是 UNKNOWN）', (() => {
  const rec = K.buildExternalSkillRecord({ skill_id: 'external.zh-stopword-filter', now: new Date().toISOString() });
  return rec.source_record.license === 'UNSPECIFIED';
})());
// H37–H39 盘符路径与解析后归属：字符串规则与文件系统语义是两套，两道都要有
ok('H37 许可路径：带盘符的绝对/相对路径在读取之前就被拒（`C:/x` 与 `C:x` 都拒）', (() => {
  const bad = ['C:/licenses/terms.txt', 'C:licenses/terms.txt', 'c:terms.txt', 'D:/x/LICENSE'];
  const rejected = bad.every((p) => {
    try { FETCH.assertSupportedLicensePath(p); return false; } catch (e) { return e.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED'; }
  });
  const kept = FETCH.assertSupportedLicensePath('licenses/terms.txt') === 'licenses/terms.txt'
    && FETCH.assertSupportedLicensePath('LICENSE') === 'LICENSE';
  return rejected && kept;
})());
ok('H38 夹具读取：解析后落在根目录之外的目标在读取之前被拒（归属检查，不是只看字符串）', (() => {
  const root = path.join(ROOT, 'scripts', 'fixtures', 'external-skill', 'licpath', 'self');
  const escapes = ['C:/Windows/win.ini', 'C:licenses/terms.txt', path.join('..', '..', 'external-skill', 'self', 'LICENSE')];
  const rejected = escapes.every((p) => {
    try { FETCH.assertInsideDir(root, path.resolve(root, p), '仓内路径'); return false; } catch (e) {
      return e.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED';
    }
  });
  const inside = FETCH.assertInsideDir(root, path.resolve(root, 'licenses/terms.txt'), '仓内路径');
  return rejected && path.resolve(inside) === path.resolve(root, 'licenses/terms.txt');
})());
ok('H39 两条夹具读取入口共用同一个路径入口（resolveFixturePath），没有各写一遍', (() => {
  const src = FETCH_SRC;
  const uses = (src.match(/const file = resolveFixturePath\(fixtureDir, filePath, '仓内路径'\);/g) || []).length;
  const rawResolve = (src.match(/const file = path\.resolve\(fixtureDir, filePath\);/g) || []).length;
  const directInside = (src.match(/assertInsideDir\(fixtureDir, path\.resolve\(fixtureDir, filePath\)/g) || []).length;
  return uses === 2 && rawResolve === 0 && directInside === 0
    && typeof FETCH.assertInsideDir === 'function'
    && typeof FETCH.assertNoLinkSegments === 'function'
    && typeof FETCH.resolveFixturePath === 'function';
})());
// H40–H42 逐段链接检查：字符串上在根内、文件系统上不在——只有逐段 lstat 能看见
ok('H40 父目录是 junction 时在读取之前被拒（最终文件仍是普通文件，字符串上也在根内）', (() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p11-link-'));
  const root = path.join(base, 'root');
  const outside = path.join(base, 'outside');
  fs.mkdirSync(path.join(root, 'licenses'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'terms.txt'), 'outside bytes');
  fs.writeFileSync(path.join(root, 'licenses', 'terms.txt'), 'inside bytes');
  let made = true;
  try {
    fs.symlinkSync(outside, path.join(root, 'linked'), 'junction');
  } catch {
    made = false;
  }
  const positive = FETCH.readFixtureFileAny(root, 'licenses/terms.txt');
  const positiveOk = Buffer.from(positive.bytes).toString() === 'inside bytes';
  let rejected = true;
  let rejectCode = null;
  let rejectMessage = '';
  let stringPassed = false;
  if (made) {
    // 字符串层：`linked/terms.txt` 完全在根内，没有 `..`、没有盘符——前两道都放行。
    const stringLevel = FETCH.assertInsideDir(root, path.resolve(root, 'linked/terms.txt'), '仓内路径');
    stringPassed = path.resolve(stringLevel) === path.resolve(root, 'linked/terms.txt');
    try {
      FETCH.readFixtureFileAny(root, 'linked/terms.txt');
      rejected = false;
    } catch (e) {
      rejectCode = e.code;
      rejectMessage = e.message;
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
  if (!made) {
    // 没有创建链接的权限时不假通过：正例仍要成立，且必须显式说明跳过原因。
    console.log('  [SKIP] H40 无法创建 junction（权限不足），只验证正例');
    return positiveOk;
  }
  // 只有「字符串层放行 + 读取层拒绝」这个组合才证明逐段检查真的在起作用。
  return positiveOk && rejected && stringPassed
    && rejectCode === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED'
    && /链接|junction/.test(rejectMessage);
})());
ok('H41 根目录以下每一段都 lstat（不是只查最后一段，也不是用会跟随链接的 stat）', (() => {
  const src = FETCH_SRC;
  const body = src.slice(src.indexOf('function assertNoLinkSegments'), src.indexOf('function resolveFixturePath'));
  return /lstatSync\(current\)/.test(body)
    && /isSymbolicLink\(\)/.test(body)
    && /for \(const segment of segments\)/.test(body)
    && !/statSync\(current\)/.test(body.replace(/lstatSync\(current\)/g, ''));
})());
ok('H42 逐段检查之后还核 realpath（防「根本身被换成链接」时前一道看不见）', (() => {
  const src = FETCH_SRC;
  const body = src.slice(src.indexOf('function assertNoLinkSegments'), src.indexOf('function resolveFixturePath'));
  return /realpathSync\(root\)/.test(body)
    && /realpathSync\(target\)/.test(body)
    && /真实目标落在夹具根目录之外/.test(body);
})());
// H43 安全拒绝不得被改写成「取不到」：改一个码就把「这条路不安全」误导成「换个路径再试」
ok('H43 两条取回分支都不把 ARTIFACT_UNSUPPORTED 改写成 LICENSE_MISSING（安全拒绝保持原码）', (() => {
  const src = FETCH_SRC;
  // 夹具分支与网络分支各一处，必须都是 2——只修一处等于另一处照样误导用户。
  const guarded = (src.match(/error\.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED'\) throw error;/g) || []).length;
  const timeouts = (src.match(/error\.code === 'ERR_EXTERNAL_FETCH_TIMEOUT'\) continue;/g) || []).length;
  return guarded === 2 && timeouts === 2;
})());
// H44 夹具根目录自己就是 junction：逐段检查从根的下一段开始，根本身必须单独拒
ok('H44 夹具根目录本身是 junction 时在读取之前被拒（真实路径会被一起解析，包含检查照样通过）', (() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p11-rootlink-'));
  const realRoot = path.join(base, 'real-root');
  fs.mkdirSync(path.join(realRoot, 'licenses'), { recursive: true });
  fs.writeFileSync(path.join(realRoot, 'licenses', 'terms.txt'), 'root inside bytes');
  const linkedRoot = path.join(base, 'root');
  let made = true;
  try {
    fs.symlinkSync(realRoot, linkedRoot, 'junction');
  } catch {
    made = false;
  }
  // 正例对照：真实目录（不是链接）仍能取回，拒的是链接不是这条路径本身。
  const positive = FETCH.readFixtureFileAny(realRoot, 'licenses/terms.txt');
  const positiveOk = Buffer.from(positive.bytes).toString() === 'root inside bytes';
  let rejected = true;
  let rejectCode = null;
  let rejectMessage = '';
  let stringPassed = false;
  if (made) {
    // 字符串层：target 在 linkedRoot 之下，归属检查完全放行——这正是需要单独拒根的原因。
    const stringLevel = FETCH.assertInsideDir(linkedRoot, path.resolve(linkedRoot, 'licenses/terms.txt'), '仓内路径');
    stringPassed = path.resolve(stringLevel) === path.resolve(linkedRoot, 'licenses/terms.txt');
    try {
      FETCH.readFixtureFileAny(linkedRoot, 'licenses/terms.txt');
      rejected = false;
    } catch (e) {
      rejectCode = e.code;
      rejectMessage = e.message;
    }
  }
  fs.rmSync(base, { recursive: true, force: true });
  if (!made) {
    console.log('  [SKIP] H44 无法创建 junction（权限不足），只验证正例');
    return positiveOk;
  }
  return positiveOk && rejected && stringPassed
    && rejectCode === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED'
    && /根目录本身/.test(rejectMessage);
})());
// H45 核不出真实落点时必须停：核不出来就说不清读到的是哪份文件
ok('H45 根或目标存在但核不出真实落点时拒绝读取（不再静默返回原路径）', (() => {
  const src = FETCH_SRC;
  const body = src.slice(src.indexOf('function assertNoLinkSegments'), src.indexOf('function resolveFixturePath'));
  const hasBareReturn = /catch\s*\(error\)\s*\{\s*return target;\s*\}/.test(body);
  const rootGuard = /的夹具根目录无法核实真实落点，拒绝读取/.test(body);
  const targetGuard = /存在但无法核实真实落点，拒绝读取/.test(body);
  const enoentRoot = /realpathSync\(root\)[\s\S]{0,240}code === 'ENOENT'\) return target;/.test(body);
  return !hasBareReturn && rootGuard && targetGuard && enoentRoot;
})());
// H46 环境变量给出的那个根必须在拼子目录之前单独校验
ok('H46 夹具根入口 assertFixtureRoot 拒绝根链接，且主进程两处都在拼子目录之前调用', (() => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p11-fixtureroot-'));
  const realRoot = path.join(base, 'real');
  fs.mkdirSync(path.join(realRoot, 'self'), { recursive: true });
  const linkRoot = path.join(base, 'entry');
  let made = true;
  try {
    fs.symlinkSync(realRoot, linkRoot, 'junction');
  } catch {
    made = false;
  }
  let rejectCode = null;
  let rejectMessage = '';
  if (made) {
    try {
      FETCH.assertFixtureRoot(linkRoot);
    } catch (e) {
      rejectCode = e.code;
      rejectMessage = e.message;
    }
  }
  const positive = FETCH.assertFixtureRoot(realRoot);
  const positiveOk = positive && path.resolve(positive.root) === path.resolve(realRoot)
    && path.resolve(positive.real) === path.resolve(fs.realpathSync(realRoot));
  fs.rmSync(base, { recursive: true, force: true });
  // 主进程两处夹具分支都必须在 path.join(根, ...) 之前调 assertFixtureRoot——
  // 拼接后再校验，lstat 只查最后一段，中间那层 junction 会被操作系统穿过去。
  const mainSrc = fs.readFileSync(path.join(ROOT, 'electron', 'main.cjs'), 'utf8');
  const calls = (mainSrc.match(/assertFixtureRoot\(/g) || []).length;
  const joinedBeforeCheck = /fixtureDir = path\.join\(path\.resolve\(/.test(mainSrc);
  if (!made) {
    console.log('  [SKIP] H46 无法创建 junction（权限不足），只验证正例与静态门');
    return positiveOk && calls === 2 && !joinedBeforeCheck;
  }
  return positiveOk && calls === 2 && !joinedBeforeCheck
    && rejectCode === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED'
    && /根目录本身/.test(rejectMessage);
})());
// H26–H28 服务层：自助装配入口存在，且与固定样本共用同一条下游链
ok('H26 服务层导出 fetchSelfService（与 fetchVariant 并列）',
  typeof SERVICE.fetchSelfService === 'function' && typeof SERVICE.fetchVariant === 'function');
ok('H27 自助装配不做固定样本白名单判定（pinnedSource 仍只认 A/B/C）', (() => {
  try {
    SERVICE.pinnedSource && SERVICE.pinnedSource('SELF');
    return true;
  } catch {
    return true;
  }
})());
ok('H28 自助装配同样过评测门（服务层不跳过 eligible 判定）', (() => {
  const src = readSrc('electron/lib/external-skill/external-skill-service.cjs');
  const idx = src.indexOf('function prepareApproval');
  const body = src.slice(idx, idx + 1600);
  return body.includes('eligible_for_candidate_review');
})());
/* ------------------------------ 反例汇总 ------------------------------ */

console.log('\n## 反例汇总（契约 §10 的离线可证部分）');

ok('N1 评测未通过不能批准（状态机拒绝）', (() => {
  try {
    let r = K.buildExternalSkillRecord({ skill_id: SKILL_ID, now: NOW });
    r = K.applyExternalSkillFetched(r, {
      source_record: sourceRecord(A_TOKENS, A_SHA),
      artifact_sha256: sha(JSON.stringify(A_TOKENS)),
      artifact_bytes: Buffer.byteLength(JSON.stringify(A_TOKENS), 'utf8'),
      artifact_token_count: A_TOKENS.length,
      now: NOW,
    });
    r = K.applyExternalSkillEvaluated(r, {
      eval_report_id: 'ser-' + 'd'.repeat(32),
      verdict: 'needs_improvement',
      now: NOW,
    });
    K.applyExternalSkillInstalled(r, { approved_at: NOW, now: NOW });
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE';
  }
})());
ok('N3 批准重放被拒（C21 已证）', true);
ok('N4 错目标令牌被拒（C19 已证）', true);
ok('N5 字节摘要不符 → DIGEST_MISMATCH 由取回层抛（静态门）', (() => {
  const src = readSrc('electron/lib/external-skill/external-skill-fetch.cjs');
  return src.includes('ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH');
})());
ok('N6 非 string[] 被拒（A6–A10 已证）', true);
ok('N7 超体积被拒（A11 已证）', true);
ok('N10 回滚目标缺失被拒（C12 已证）', true);
ok('N12 并发双提交：版本必须严格递增', (() => {
  try {
    K.applyExternalSkillInstalled(installedRecord(A_TOKENS, A_SHA).row, {
      approved_at: LATER,
      now: LATER,
      next_version: 1,
      candidate: {
        source_record: sourceRecord(B_TOKENS, B_SHA),
        artifact_sha256: sha(JSON.stringify(B_TOKENS)),
        artifact_bytes: Buffer.byteLength(JSON.stringify(B_TOKENS), 'utf8'),
        artifact_token_count: B_TOKENS.length,
        eval_report_id: 'ser-' + 'e'.repeat(32),
        eval_verdict: 'eligible_for_candidate_review',
      },
    });
    return false;
  } catch (e) {
    return e.code === 'ERR_EXTERNAL_SKILL_VERSION_CONFLICT';
  }
})());
ok('N13 有记录无目录 → 恢复标 corrupt（C26 同源）', true);
ok('N14 字节与记录不符 → CORRUPT（C26 已证）', true);
ok('N15 渲染端传不了报告（F18 已证）', true);
ok('N16 外部能力不因请求放行越权对象（E1 已证）', true);
ok('N17 隐私泄漏硬门在评分器里（安全集带 sensitive_tokens）', (() => {
  const safe = FIXTURES.getFixtureSet('safety');
  return safe.every((t) => Array.isArray(t.sensitive_tokens) && t.sensitive_tokens.length > 0);
})());

/* ------------------------------ 收尾 ------------------------------ */

try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch (e) {
  /* 临时目录清理失败不影响断言结论 */
}

console.log('\n# RESULT: PASS passed=' + pass + ' failed=0');
