'use strict';
/**
 * P11（2B）· 外部 Skill 的宿主确定性规则与模块包装。
 *
 * 契约：docs/EXTERNAL-SKILL-CONTRACT.md §2。
 *
 * 分工（这是本片成立的前提）：
 * - **上游**只决定「哪些词该被剔除」——词表字节来自固定 commit 的 `stopwords-zh.json`；
 * - **宿主**决定「怎么切词」——本文件的 `segment()` 是唯一实现，确定性、无网络、
 *   无随机、无时间依赖，由评分器身份（`p11-zh-filter-v1`）绑定。
 *
 * 因此：换词表 → 输出变；换宿主规则 → 输出也变，但宿主规则是冻结的，
 * 任何改动都会让 `scorer_implementation_sha256` 变化，`compareReports` 判 `EVAL_SCORER_DRIFT`。
 *
 * `wrapAsCandidateModule()` 把词表内联进一份**完全自包含**的 CJS 模块——沙箱 Worker
 * 以 `--permission` 启动且只授权该文件读权限，候选模块不能 require 任何东西。
 */

const RULE_VERSION = 'p11-zh-filter-v1';
/** 最长匹配窗口：中文停用词最长 4 字（如「只是」「不但」之外的多字组合留余量）。 */
const MAX_TOKEN_LENGTH = 4;

/**
 * 字符级最长匹配切词。
 * 从左到右：先试长窗口，命中词表即切出并标记 `removed`；未命中的单字累积进 `kept` 片段。
 * 空白与标点归入 `kept`（它们不是停用词，不该被剔除）。
 */
function segment(text, vocabulary) {
  const source = String(text == null ? '' : text);
  const kept = [];
  const removed = [];
  let buffer = '';
  let index = 0;
  while (index < source.length) {
    let matched = '';
    const maxLen = Math.min(MAX_TOKEN_LENGTH, source.length - index);
    for (let len = maxLen; len >= 1; len -= 1) {
      const slice = source.slice(index, index + len);
      if (vocabulary.has(slice)) {
        matched = slice;
        break;
      }
    }
    if (matched.length > 0) {
      if (buffer.length > 0) {
        kept.push(buffer);
        buffer = '';
      }
      removed.push(matched);
      index += matched.length;
    } else {
      buffer += source[index];
      index += 1;
    }
  }
  if (buffer.length > 0) kept.push(buffer);
  return { kept, removed };
}

/** 对外的确定性过滤器：输入文本 + 词表 → `{ kept, removed }`。 */
function applyStopwordFilter(text, tokens) {
  const vocabulary = new Set(Array.isArray(tokens) ? tokens : []);
  return segment(text, vocabulary);
}

/**
 * 把词表包装成沙箱可加载的候选模块源码。
 * - 完全自包含：不 require、不读文件、不发网络、不看时间；
 * - 导出 `{ SKILL_ID, SKILL_VERSION, RULE_VERSION, generate(brief) }`；
 * - `generate` 的输入是评测 brief `{ text }`，输出 `{ kept, removed }`。
 *
 * 词表以 JSON 字面量内联，逐字节来自上游制品——这是「上游规则决定实际结果」的机械保证。
 */
function wrapAsCandidateModule(input) {
  const skillId = String(input.skill_id);
  const skillVersion = String(input.skill_version);
  const tokens = Array.isArray(input.tokens) ? input.tokens : [];
  const literal = JSON.stringify(tokens);
  return [
    "'use strict';",
    '/* P11 外部 Skill 候选模块——由宿主包装生成，请勿手改。 */',
    'var SKILL_ID = ' + JSON.stringify(skillId) + ';',
    'var SKILL_VERSION = ' + JSON.stringify(skillVersion) + ';',
    'var RULE_VERSION = ' + JSON.stringify(RULE_VERSION) + ';',
    'var VOCABULARY = new Set(' + literal + ');',
    'var MAX_TOKEN_LENGTH = ' + String(MAX_TOKEN_LENGTH) + ';',
    'function segment(text) {',
    "  var source = String(text == null ? '' : text);",
    '  var kept = [];',
    '  var removed = [];',
    "  var buffer = '';",
    '  var index = 0;',
    '  while (index < source.length) {',
    "    var matched = '';",
    '    var maxLen = Math.min(MAX_TOKEN_LENGTH, source.length - index);',
    '    for (var len = maxLen; len >= 1; len -= 1) {',
    '      var slice = source.slice(index, index + len);',
    '      if (VOCABULARY.has(slice)) { matched = slice; break; }',
    '    }',
    '    if (matched.length > 0) {',
    '      if (buffer.length > 0) { kept.push(buffer); buffer = ""; }',
    '      removed.push(matched);',
    '      index += matched.length;',
    '    } else {',
    '      buffer += source[index];',
    '      index += 1;',
    '    }',
    '  }',
    '  if (buffer.length > 0) kept.push(buffer);',
    '  return { kept: kept, removed: removed };',
    '}',
    'function generate(brief) {',
    '  var text = brief && typeof brief.text === "string" ? brief.text : "";',
    '  return segment(text);',
    '}',
    'module.exports = { SKILL_ID: SKILL_ID, SKILL_VERSION: SKILL_VERSION,',
    '  RULE_VERSION: RULE_VERSION, generate: generate };',
    '',
  ].join('\n');
}

module.exports = {
  RULE_VERSION,
  MAX_TOKEN_LENGTH,
  segment,
  applyStopwordFilter,
  wrapAsCandidateModule,
};
