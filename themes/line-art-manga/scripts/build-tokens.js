/**
 * 令牌构建脚本：从 DTCG 格式 tokens.json 生成 CSS variables。
 * 单一来源：tokens.json → tokens.css（浅色 :root + 深色 .dark）
 *
 * 用法：node themes/line-art-manga/scripts/build-tokens.js
 */
import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const tokensPath = resolve(__dirname, '../tokens/tokens.json');
const outputPath = resolve(__dirname, '../../../apps/web/src/styles/tokens.css');

const raw = JSON.parse(readFileSync(tokensPath, 'utf-8'));

/**
 * 递归展平 DTCG 令牌树为 { "css-var-name": value } 映射。
 * 节点含 $value 时为叶子；$type 决定值的格式化方式。
 */
function flatten(obj, prefix = '') {
  const result = {};
  for (const [key, node] of Object.entries(obj)) {
    if (key.startsWith('$')) continue;
    const path = prefix ? `${prefix}-${kebab(key)}` : kebab(key);
    if (node && typeof node === 'object' && '$value' in node) {
      result[path] = formatValue(node.$value, node.$type);
    } else if (node && typeof node === 'object') {
      Object.assign(result, flatten(node, path));
    }
  }
  return result;
}

function kebab(s) {
  return s.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase();
}

function formatValue(value, type) {
  if (Array.isArray(value)) {
    // cubicBezier 数组
    return value.join(', ');
  }
  return String(value);
}

// 浅色令牌：color 节点（排除 color-dark）
const lightTokens = {};
for (const [key, node] of Object.entries(raw)) {
  if (key === 'color-dark') continue;
  if (key.startsWith('$')) continue;
  Object.assign(lightTokens, flatten({ [key]: node }));
}

// 深色令牌：color-dark → color 命名空间
const darkTokens = flatten(raw['color-dark'] || {}, 'color');

// 深色模式下非颜色令牌保持不变（字体、间距、动效等不随主题变）
// 但需要把 darkTokens 合并进去覆盖颜色
const darkAll = { ...lightTokens, ...darkTokens };

function toCssVars(tokens, indent = '  ') {
  return Object.entries(tokens)
    .map(([k, v]) => `${indent}--${k}: ${v};`)
    .join('\n');
}

const css = `/*
 * 成长合伙人 · 线稿漫画风主题令牌
 * 由 themes/line-art-manga/scripts/build-tokens.js 自动生成。
 * 单一来源：themes/line-art-manga/tokens/tokens.json
 * 请勿手动编辑此文件——修改 tokens.json 后重新运行 npm run tokens:build。
 */

:root {
${toCssVars(lightTokens)}
}

.dark {
${toCssVars(darkAll)}
}

/* 减少动效：跟随系统 prefers-reduced-motion + 设置内独立开关 */
@media (prefers-reduced-motion: reduce) {
  :root {
    --motion-duration-draw-on: var(--motion-duration-reduced);
    --motion-duration-panel-wipe: var(--motion-duration-reduced);
    --motion-duration-bubble-pop: var(--motion-duration-reduced);
  }
}

.reduce-motion {
  --motion-duration-draw-on: var(--motion-duration-reduced);
  --motion-duration-panel-wipe: var(--motion-duration-reduced);
  --motion-duration-bubble-pop: var(--motion-duration-reduced);
}
`;

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, css, 'utf-8');
console.log(`[tokens] 浅色令牌 ${Object.keys(lightTokens).length} 条，深色覆盖 ${Object.keys(darkTokens).length} 条`);
console.log(`[tokens] 已写入 ${outputPath}`);
