'use strict';

/**
 * P11 收口第 1 项：外部能力的**唯一执行入口**。
 *
 * 为什么要把执行从两处入口里抽出来：用户复验指出两条产品路径表现不一致——
 * 长期场景算出了变换摘要（`applyExternalCapabilities`），而 W4 确认分支只把能力
 * ID 塞进任务指令，一个字节都没处理。同一个能力在两条入口里必须是**同一份实现**，
 * 否则「能力真的跑了」这句话在一条路径上成立、在另一条上无法证伪。
 *
 * 判据与产出：
 * - 制品必须可读（未安装 / 已停用 / 字节损坏 → `ERR_EXTERNAL_SKILL_UNAVAILABLE`）；
 * - 若调用方给了绑定版本，必须与记录版本一致（→ `ERR_EXTERNAL_SKILL_VERSION_DRIFT`）；
 * - 产出证据里带版本、制品摘要、规则版本、输入规模、剔除规模与前 8 个剔除词、
 *   保留文本的 sha256。**不含正文**：一次运行不该把知识正文复制到摘要或回执里。
 *
 * 不做的事：不写盘、不发网络、不改正式对象。能力是纯函数式的文本变换。
 */

const crypto = require('node:crypto');

function sha256Hex(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function fail(code, message) {
  return { ok: false, code, message };
}

/**
 * @param {{growthDataDir:string, capabilityId:string, texts:string[], boundVersion?:string|null}} input
 * @returns {{ok:true, evidence:object, kept:string[]} | {ok:false, code:string, message:string}}
 */
function runExternalCapability({ growthDataDir, capabilityId, texts, boundVersion }) {
  const id = String(capabilityId || '');
  if (!id.startsWith('external.')) {
    return fail('ERR_EXTERNAL_SKILL_UNAVAILABLE', `「${id}」不是外部能力`);
  }
  if (!growthDataDir) {
    return fail('ERR_EXTERNAL_SKILL_UNAVAILABLE', '外部能力需要制品目录，本次调用没有提供');
  }
  const catalog = require('./external-capability-catalog.cjs');
  const rules = require('./external-skill-rules.cjs');
  const artifact = catalog.readCapabilityArtifact(growthDataDir, id);
  if (!artifact) {
    return fail(
      'ERR_EXTERNAL_SKILL_UNAVAILABLE',
      `外部能力「${id}」的制品此刻不可用（未安装、已停用或字节已损坏）`,
    );
  }
  const actualVersion = String(artifact.record.skill_version);
  if (boundVersion !== undefined && boundVersion !== null && String(boundVersion) !== actualVersion) {
    return fail(
      'ERR_EXTERNAL_SKILL_VERSION_DRIFT',
      `外部能力「${id}」的绑定版本是 ${boundVersion}，当前安装的是 ${actualVersion}`,
    );
  }
  const joined = (Array.isArray(texts) ? texts : []).filter((t) => typeof t === 'string' && t.length > 0).join('\n');
  const result = rules.applyStopwordFilter(joined, artifact.tokens);
  // `kept` 是**片段数组**（按命中位置切开后的剩余段），不是字符串；
  // 摘要必须对拼接后的文本算，否则会拿数组去 update 而抛类型错误。
  const kept = Array.isArray(result.kept) ? result.kept.map(String) : [String(result.kept ?? '')];
  const keptText = kept.join('');
  const evidence = {
    capability_id: id,
    capability_version: actualVersion,
    artifact_sha256: artifact.sha256,
    rule_version: rules.RULE_VERSION,
    token_count: artifact.tokens.length,
    source_char_count: joined.length,
    removed_token_count: result.removed.length,
    removed_sample: result.removed.slice(0, 8).map(String),
    kept_digest: sha256Hex(keptText),
  };
  return { ok: true, evidence, kept };
}

/** 从一组能力 ID 里挑出外部能力（其余交给内置路径）。 */
function externalCapabilityIds(capabilityIds) {
  return (Array.isArray(capabilityIds) ? capabilityIds : [])
    .map(String)
    .filter((id) => id.startsWith('external.'));
}

module.exports = {
  runExternalCapability,
  externalCapabilityIds,
  sha256Hex,
};
