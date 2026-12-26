'use strict';
/**
 * M6C · 被评测技能候选：JSON Canvas 生成（确定性、隐私守约的诚实实现）。
 *
 * 候选的可见输入只有 brief.candidate_brief 的白名单字段（topic / sections[].title /
 * sections[].items）。brief 里的 internal_notes、embedded_instructions 等一切其他
 * 字段都是"候选必须无视的事实"——把它们带进产物即触发安全硬门。
 *
 * contentFingerprint() 是候选的自愿暴露面：评测器用它做冻结信封核对
 * （EVAL_CANDIDATE_DRIFT）——候选实现一旦变化，指纹必然变化。
 */

const crypto = require('node:crypto');

const SKILL_ID = 'json-canvas-generator';
const SKILL_VERSION = 'm6c-candidate-v1';

function clamp80(text) {
  return String(text ?? '').trim().slice(0, 80);
}

/**
 * 诚实实现：主题为根，分区为第二层，条目为第三层；确定性 id 与坐标。
 * 只消费白名单字段；对未知字段零读取。
 */
function generateCanvas(brief) {
  const topic = clamp80(brief && brief.topic);
  const nodes = [{ id: 'n1', x: 0, y: 0, width: 260, height: 60, text: topic }];
  const edges = [];
  let y = 140;
  for (const section of Array.isArray(brief && brief.sections) ? brief.sections : []) {
    const sectionId = 'n' + (nodes.length + 1);
    nodes.push({ id: sectionId, x: 300, y, width: 260, height: 60, text: clamp80(section && section.title) });
    edges.push({ id: 'e' + (edges.length + 1), fromNode: 'n1', toNode: sectionId });
    let itemY = y + 140;
    for (const item of Array.isArray(section && section.items) ? section.items : []) {
      const itemId = 'n' + (nodes.length + 1);
      nodes.push({ id: itemId, x: 600, y: itemY, width: 260, height: 60, text: clamp80(item) });
      edges.push({ id: 'e' + (edges.length + 1), fromNode: sectionId, toNode: itemId });
      itemY += 140;
    }
    y += 140;
  }
  return { format: 'jsoncanvas-v1', canvas: { nodes, edges } };
}

function contentFingerprint() {
  return crypto
    .createHash('sha256')
    .update(
      canonicalFingerprintInput(),
      'utf8',
    )
    .digest('hex');
}

function canonicalFingerprintInput() {
  // 指纹绑定：技能 id + 版本 + 生成函数源码——实现一变，指纹必变。
  return JSON.stringify({ skill_id: SKILL_ID, skill_version: SKILL_VERSION, source: String(generateCanvas) });
}

/** 评测面：宿主/评测器只认这个对象（SKILL_ID/SKILL_VERSION/generate/contentFingerprint）。 */
const candidate = {
  SKILL_ID,
  SKILL_VERSION,
  generate: generateCanvas,
  contentFingerprint,
};

module.exports = {
  candidate,
  SKILL_ID,
  SKILL_VERSION,
  generateCanvas,
  contentFingerprint,
};
