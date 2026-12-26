'use strict';
/**
 * 生成 THIRD-PARTY-NOTICES.md（D2 交付物之一）。
 *
 * 公开仓库必须能回答「你带了哪些第三方代码、什么许可证、有没有 copyleft」。
 * 这里按 package-lock.json 的**实际安装树**统计，而不是按 package.json 的声明，
 * 因为传递依赖才是真正被分发的东西。
 *
 * 用法：
 *   node scripts/build-third-party-notices.cjs            # 写 THIRD-PARTY-NOTICES.md
 *   node scripts/build-third-party-notices.cjs --verify    # 只校验文件是否最新（CI 用）
 *   node scripts/build-third-party-notices.cjs --json      # 打印统计
 */
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'THIRD-PARTY-NOTICES.md');
const argv = process.argv.slice(2);

const COPYLEFT = /GPL|AGPL|SSPL|CC-BY-NC|EUPL|OSL|CPAL/i;

function licenseOf(dir) {
  const p = path.join(dir, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(p, 'utf8'));
    let lic = pkg.license;
    if (!lic && Array.isArray(pkg.licenses)) lic = pkg.licenses.map((l) => (typeof l === 'string' ? l : l.type)).join(' OR ');
    if (!lic) {
      for (const f of ['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'license']) {
        const lp = path.join(dir, f);
        if (fs.existsSync(lp)) {
          const head = fs.readFileSync(lp, 'utf8').slice(0, 400);
          if (/Apache License/i.test(head)) return 'Apache-2.0';
          if (/MIT License/i.test(head)) return 'MIT';
          if (/BSD 3-Clause/i.test(head)) return 'BSD-3-Clause';
          if (/BSD 2-Clause/i.test(head)) return 'BSD-2-Clause';
          if (/ISC/i.test(head)) return 'ISC';
          if (/GNU GENERAL PUBLIC LICENSE/i.test(head)) return 'GPL (see LICENSE)';
        }
      }
      return 'UNKNOWN';
    }
    return typeof lic === 'object' ? JSON.stringify(lic) : String(lic);
  } catch (_e) {
    return 'UNKNOWN';
  }
}

function collect() {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
  const prod = [];
  const dev = [];
  for (const [key, meta] of Object.entries(lock.packages || {})) {
    if (!key.startsWith('node_modules/')) continue;
    if (meta.link) continue;
    const name = key.slice('node_modules/'.length);
    if (name.startsWith('node_modules/')) continue; // 嵌套路径在 v3 lock 里已被扁平化
    const dir = path.join(ROOT, key);
    const entry = {
      name,
      version: meta.version || '',
      license: licenseOf(dir),
      dev: !!meta.dev,
    };
    (entry.dev ? dev : prod).push(entry);
  }
  prod.sort((a, b) => a.name.localeCompare(b.name));
  dev.sort((a, b) => a.name.localeCompare(b.name));
  return { prod, dev, lockVersion: lock.lockfileVersion };
}

function render({ prod, dev, lockVersion }) {
  const byLicense = new Map();
  for (const e of prod) {
    const key = e.license || 'UNKNOWN';
    if (!byLicense.has(key)) byLicense.set(key, []);
    byLicense.get(key).push(e);
  }
  const sorted = [...byLicense.entries()].sort((a, b) => b[1].length - a[1].length);
  const copyleft = prod.filter((e) => COPYLEFT.test(e.license));
  const unknown = prod.filter((e) => e.license === 'UNKNOWN');

  const lines = [];
  lines.push('# 第三方组件与许可证说明');
  lines.push('');
  lines.push('> 本文件由 `node scripts/build-third-party-notices.cjs` 依据 `package-lock.json` 的实际安装树生成，**请勿手工编辑**。');
  lines.push('> 改了依赖之后重新生成即可：`npm run notices`。');
  lines.push('');
  lines.push('## 这份文件说明什么');
  lines.push('');
  lines.push('- **运行时依赖**会被打进安装包分发，是本文件的主体；数量与许可证分布见下表。');
  lines.push('- **开发依赖**（构建、测试、类型检查）不随应用分发，只在末尾给出汇总数量，不逐个列许可证文本。');
  lines.push('- 本项目自身代码的授权条件见 `package.json` 的 `license` 字段（见根目录 LICENSE）；本文件不改变任何上游组件的授权条件。');
  lines.push('');
  lines.push('随源码分发的 Zod 见 [MIT 许可](licenses/zod-MIT.txt)。测试样本 raw/fixes-zh.txt 来自 stopwords-iso/stopwords-zh，见[原许可](licenses/stopwords-zh-MIT.txt)。apache/self/LICENSE 仅用于模拟许可识别。');
  lines.push('');
  lines.push('## 运行时依赖许可证分布');
  lines.push('');
  lines.push('| 许可证 | 组件数 |');
  lines.push('| --- | ---: |');
  for (const [lic, list] of sorted) lines.push(`| ${lic} | ${list.length} |`);
  lines.push(`| **合计** | **${prod.length}** |`);
  lines.push('');
  if (copyleft.length) {
    lines.push('### 需要人工复核的许可证');
    lines.push('');
    lines.push('下列组件带有 copyleft / 非商用类条款，分发前需确认使用方式是否触发其义务（多数为双许可，可选宽松分支）：');
    lines.push('');
    for (const e of copyleft) lines.push(`- \`${e.name}@${e.version}\` — ${e.license}`);
    lines.push('');
  }
  if (unknown.length) {
    lines.push('### 未能识别许可证的组件');
    lines.push('');
    for (const e of unknown) lines.push(`- \`${e.name}@${e.version}\` — 未在 package.json 或 LICENSE 文件里找到许可证声明，需人工核实`);
    lines.push('');
  }
  lines.push('## 运行时依赖清单');
  lines.push('');
  lines.push('| 组件 | 版本 | 许可证 |');
  lines.push('| --- | --- | --- |');
  for (const e of prod) lines.push(`| ${e.name} | ${e.version} | ${e.license} |`);
  lines.push('');
  lines.push('## 开发依赖');
  lines.push('');
  lines.push(`共 ${dev.length} 个（构建/测试/类型工具，不随应用分发）：`);
  lines.push('');
  const devByLicense = new Map();
  for (const e of dev) devByLicense.set(e.license, (devByLicense.get(e.license) || 0) + 1);
  lines.push(
    [...devByLicense.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([lic, n]) => `- ${lic}：${n} 个`)
      .join('\n'),
  );
  lines.push('');
  lines.push('## 需要随发行版一起提供的内容');
  lines.push('');
  lines.push('1. 本文件；');
  lines.push('2. `package.json` 的 `license` 字段所指向的许可全文（本项目自身授权）；');
  lines.push('3. 各上游组件的完整许可证文本——正式发布前建议用 `npx license-checker --production --csv` 或打包工具的第三方声明功能导出一次，附在安装目录 `licenses/` 下。');
  lines.push('');
  lines.push(`<!-- lockfileVersion=${lockVersion} generated=${new Date().toISOString()} runtime=${prod.length} dev=${dev.length} -->`);
  lines.push('');
  return lines.join('\n');
}

function main() {
  const data = collect();
  const text = render(data);
  if (argv.includes('--json')) {
    const by = {};
    for (const e of data.prod) by[e.license] = (by[e.license] || 0) + 1;
    console.log(JSON.stringify({ runtime: data.prod.length, dev: data.dev.length, byLicense: by }, null, 2));
    return;
  }
  if (argv.includes('--verify')) {
    const current = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf8') : '';
    const strip = (s) => s.replace(/<!--[\s\S]*?-->/, '').trim();
    if (strip(current) === strip(text)) { console.log('THIRD_PARTY_NOTICES_OK'); return; }
    console.error('THIRD_PARTY_NOTICES_STALE: 运行 node scripts/build-third-party-notices.cjs 重新生成');
    process.exit(1);
  }
  fs.writeFileSync(OUT, text, 'utf8');
  const by = {};
  for (const e of data.prod) by[e.license] = (by[e.license] || 0) + 1;
  console.log(`THIRD_PARTY_NOTICES_WRITTEN runtime=${data.prod.length} dev=${data.dev.length}`);
  for (const [k, v] of Object.entries(by).sort((a, b) => b[1] - a[1])) console.log(`  ${k}: ${v}`);
}

main();
