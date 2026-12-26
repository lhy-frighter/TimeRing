/**
 * M0.5 密钥泄漏断言（真实用户 profile）。
 * 扫描 %APPDATA%\growth-partner 下所有文件（LevelDB 内部文件除外——已知限制见演练记录）：
 *   1. 不得出现字符串 "deepseekApiKey"（localStorage 配置键名，明文密钥时代的痕迹）
 *   2. 不得出现任何 "sk-" 开头的 ASCII 密钥样式串
 * 退出码：0 = 干净；1 = 发现泄漏。
 */
const fs = require('fs');
const path = require('path');

const root = path.join(process.env.APPDATA, 'growth-partner');
const SKIP_DIRS = ['Local Storage', 'Session Storage'];
const results = [];
let leaks = 0;

function walk(dir) {
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = path.relative(root, full);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.includes(name)) walk(full);
      continue;
    }
    if (st.size > 30 * 1024 * 1024) { results.push(`SKIP(large) ${rel}`); continue; }
    const buf = fs.readFileSync(full);
    const hasCfgKey = buf.includes(Buffer.from('deepseekApiKey', 'utf-8'));
    const skMatches = [];
    const text = buf.toString('latin1');
    let idx = text.indexOf('sk-');
    while (idx !== -1 && skMatches.length < 3) {
      const frag = text.slice(idx, idx + 24).replace(/[^\x21-\x7e]/g, '');
      skMatches.push(frag);
      idx = text.indexOf('sk-', idx + 1);
    }
    if (hasCfgKey || skMatches.length > 0) {
      leaks++;
      results.push(`LEAK ${rel} cfgKeyName=${hasCfgKey} skLike=${JSON.stringify(skMatches)}`);
    } else {
      results.push(`clean ${rel} (${st.size}B)`);
    }
  }
}

walk(root);
console.log(results.join('\n'));
console.log(`\nLEVELDB CAVEAT: 'Local Storage'/'Session Storage' 内部文件已跳过——旧明文可能残留在 leveldb 页中直到压缩；语义层（getItem）已由 e2e 用例 3 断言清除。`);
process.exit(leaks > 0 ? 1 : 0);
