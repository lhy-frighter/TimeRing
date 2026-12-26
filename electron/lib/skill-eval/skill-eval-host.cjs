'use strict';
/**
 * M6C · Skill Evaluation Bench 本地宿主入口。
 *
 * 流程（DECISION-LOG/0017 三分原则）：
 *   宿主实算候选制品字节摘要 → 沙箱探测（元数据 + 答案文件实际不可读取证）
 *   → 冻结信封 → 独立评测器在受限子进程内跑 训练/盲测/安全回归
 *   → 质量与硬门分列裁决 → 可复核报告（含候选制品/评分器实现/测试集三重字节
 *   摘要；盲测只回汇总证据）。
 *
 * 宿主验真（评审卡 2026-11-21 P0-2）：信封 content_sha256 不再取候选自报指纹，
 * 由宿主对实际执行的候选模块文件字节做 SHA-256；评分器实现字节摘要一并入报告。
 *
 * 冻结执行（评审卡 2026-11-21 二轮 P0-2）：宿主把候选制品字节快照进临时目录，
 * 探测与评测只执行这份快照——摘要与实际执行内容绑定同一份字节，冻结后原文件
 * 再怎么变化都不影响本次评测。文件访问 = 读候选/评分器字节 + 只写该临时快照。
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const os = require('node:os');
const WORKER_HOST = require('./skill-eval-worker-host.cjs');
const { createSkillEvaluator, compareReports } = require('./skill-evaluator.cjs');

const EVALUATOR_MODULE_PATH = path.join(__dirname, 'skill-evaluator.cjs');
const FIXTURES_MODULE_PATH = path.join(__dirname, 'skill-eval-fixtures.cjs');

function sha256OfBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/**
 * 冻结候选制品：宿主实算字节摘要并把同一份字节快照进宿主临时目录；
 * 后续探测与评测只加载快照，保证"算摘要的字节 == 实际执行的字节"。
 */
function freezeCandidateArtifact(candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) {
    throw Object.assign(new Error('candidatePath required'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
  }
  const bytes = fs.readFileSync(candidatePath);
  const sha256 = sha256OfBuffer(bytes);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m6c-frozen-'));
  const frozenPath = path.join(dir, 'candidate.cjs');
  fs.writeFileSync(frozenPath, bytes);
  return {
    path: frozenPath,
    sha256,
    originalPath: candidatePath,
    dispose() {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        /* 尽力清理临时快照 */
      }
    },
  };
}

/**
 * 冻结并评测一个候选技能模块文件。
 * options: { candidatePath, now? }
 *
 * 评测权威归宿主（评审卡 2026-11-21 三轮 P0）：正式入口固定使用宿主实算的评分器
 * 实现摘要与受限执行器（WORKER_HOST 沙箱），不接受调用方注入的 evaluator/sandbox/
 * sets——测试注入一律留在测试层（直接构造 createSkillEvaluator / runCandidateTask）。
 */
async function runSkillEvalBench(options) {
  const candidatePath = options && options.candidatePath;
  if (typeof candidatePath !== 'string' || candidatePath.length === 0) {
    throw Object.assign(new Error('bench requires candidatePath'), { code: 'ERR_EVAL_CANDIDATE_DRIFT' });
  }
  // 冻结候选制品：摘要与执行统一到同一份字节快照。
  const frozen = freezeCandidateArtifact(candidatePath);
  try {
    // 沙箱探测：候选元数据 + 答案文件在候选进程实际权限下不可读的取证
    //（probe 先于候选加载完成，且环境变量为最小白名单——宿主标记不泄漏）。
    const probe = await WORKER_HOST.probeCandidate({ candidatePath: frozen.path, fixturesPath: FIXTURES_MODULE_PATH });
    if (probe.answers_readable !== false) {
      throw Object.assign(new Error('answers file readable inside sandbox: ' + String(probe.answers_read_error || 'no evidence')), {
        code: 'ERR_EVAL_ISOLATION_BROKEN',
      });
    }
    if (probe.env_marker_present === true) {
      throw Object.assign(new Error('host environment leaked into candidate process'), {
        code: 'ERR_EVAL_ISOLATION_BROKEN',
      });
    }
    const nowIso = typeof (options && options.now) === 'function' ? options.now() : new Date().toISOString();
    const envelope = {
      skill_id: probe.skill_id,
      skill_version: probe.skill_version,
      content_sha256: frozen.sha256,
      frozen_at: nowIso,
    };
    // 评分器实现摘要只由宿主对实际评分器文件字节计算；沙箱固定为受限执行器。
    const evaluator = createSkillEvaluator({
      scorerImplementationSha256: sha256OfBuffer(fs.readFileSync(EVALUATOR_MODULE_PATH)),
    });
    const report = await evaluator.evaluateCandidate({
      envelope,
      candidatePath: frozen.path,
      candidateArtifactSha256: frozen.sha256,
    });
    return { envelope, report, probe };
  } finally {
    frozen.dispose();
  }
}

module.exports = { runSkillEvalBench, freezeCandidateArtifact, compareReports, createSkillEvaluator };
