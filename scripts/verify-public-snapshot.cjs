'use strict';
/**
 * 公开快照审查闸门（D2 交付物）。
 *
 * 目的：把「哪些文件可以进公开仓库」从口头约定变成可执行的检查。
 * 它不修改任何文件，检查以下内容：
 *   1) 拟公开集合里还有没有**本机痕迹**（用户名、本机绝对路径、真实密钥）；
 *   2) 应排除集合是不是真的被排除了（且规则没过期 —— 每条规则都得命中文件）；
 *   3) 本地素材目录是否已被 .gitignore 兜住（防止误提交上百 MB 截图/临时工件）。
 *   4) 是否遗漏未跟踪文件、已删除的文件或文档相对链接的目标。
 *
 * 用法：
 *   node scripts/verify-public-snapshot.cjs            # 检查并打印摘要
 *   node scripts/verify-public-snapshot.cjs --json     # 机器可读
 *   node scripts/verify-public-snapshot.cjs --list     # 列出完整公开/排除清单
 *
 * 退出码：0 = 通过；1 = 有阻断项（HARD）或发现规则过期。
 *
 * 关键口径：
 *   - HARD（阻断）：本机用户名、本机仓库路径、私钥/密钥文件、真实 sk- 令牌。
 *   - SOFT（提示）：未登记的绝对路径或超出建议大小的文件。
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const JSON_OUT = argv.includes('--json');
const LIST = argv.includes('--list');

const privatePath = path.join(__dirname, 'public-snapshot.private.cjs');
const privateRules = fs.existsSync(privatePath) ? require(privatePath) : null;
const SNAPSHOT_REPORTS = new Set(['PUBLIC-SNAPSHOT.json', 'PUBLIC-FILES.md']);

/** 公开仓库不携带私有规则。私仓保留每条排除规则都必须命中文件的检查。 */
const EXCLUDED = [
  { pattern: /^\.zcode\//, reason: '编辑器/工具的本地 MCP 配置，写死了本机仓库绝对路径' },
  { pattern: /^\.aoci\//, reason: 'AOCI 认知层运行资产（baseline/config），属本机工具状态' },
  { pattern: /^aoci\.txt$/, reason: 'AOCI 仓库认知索引：含本机工具路径与内部对象清单' },
  { pattern: /^aoci\.code\.txt$/, reason: '同上（代码域子集）' },
  { pattern: /^aoci\.meta\.txt$/, reason: '本机认知元数据' },
  { pattern: /^AGENTS\.md$/, reason: '本地工具指引' },
  { pattern: /^scripts\/public-snapshot\.private\.cjs$/i, reason: '私仓匹配规则', optional: true },
  { pattern: /(^|\/)(\.mcp\.json|AGENTS\.md)$/i, reason: '本机工具配置或指引', optional: true },
  ...(privateRules?.EXCLUDED ?? []),
];

/** 允许出现盘符绝对路径的文件：路径字面量本身是「被测对象」（合成夹具/负向用例）。 */
const SYNTHETIC_PATH_ALLOW = new Map([
  ['scripts/verify-kernel-main.cjs', '该脚本的作用就是禁止这些字符串出现在构建产物里'],
  ['scripts/verify-public-snapshot.cjs', '闸门自身持有模式串'],
  ['scripts/verify-line-endings.cjs', '闸门自身不涉及，但保留以防未来加模式串'],
  ['scripts/leak-scan.cjs', '泄漏扫描器的模式表'],
  ['scripts/verify-s4-chat-attachment.cjs', '文件名归一化用例：C:\\Users\\me\\资料\\大纲.MD'],
  ['scripts/verify-m6b-builder.cjs', '跨盘反斜杠输入夹具：D:\\work\\repo\\package.json'],
  ['packages/kernel/src/__tests__/m5b-scene-protocol.test.ts', '错误回执夹具：C:/Users/x'],
  ['packages/kernel/src/__tests__/d4-5-markdown-import.test.ts', 'YAML 转义用例：C:\\new'],
  ['packages/kernel/src/__tests__/m6b-builder-contract.test.ts', '回执 strict 用例：C:/repo/x、D:/x'],
  ['packages/kernel/src/__tests__/m5b-scene-worker.test.ts', 'worker env 夹具：X:\\vendor'],
  // 下面是审查后判定为无害、但仍含盘符字面量的文件（标准安装位置/正则/注释），
  // 登记在此以便未来新增命中能一眼看出来。
  ['docs/M6A-PI-SUPPLY-CHAIN.md', '标准安装位置 C:\\Program Files\\nodejs\\node.exe，不是个人目录'],
  ['docs/MCP.md', '标准安装位置 C:\\Program Files\\Tailscale\\tailscale.exe'],
  ['scripts/mcp-serve-tailscale.ps1', '探测 Tailscale CLI 的两个标准安装位置'],
  ['scripts/verify-t2-scene-reminders-electron.cjs', '正则匹配 "M:2026-12"/"E:3" 周期串，不是路径'],
  ['electron/lib/builder/builder-tool-gateway.cjs', '注释里描述「要拦截的盘符路径形状」'],
  ['packages/kernel/src/export/markdown-format.ts', 'YAML 转义用例里的 C:\\ 字面量'],
  ['packages/kernel/src/export/markdown-import.ts', 'YAML 转义用例里的 C:\\ 字面量'],
  ['docs/PUBLICATION-REVIEW.md', '引用标准安装位置 C:\\Program Files\\nodejs\\node.exe 说明已脱敏的字段'],
]);

/** 必须被 .gitignore 覆盖的本地素材/产物目录（防止误提交数 GB 素材）。 */
const MUST_IGNORE = [
  'artifacts/', 'assets/', 'explore/', 'refs/', 'shots/',
  '.curate-cache.json', '.dsh-vision-router/', 'manifest.json',
  'ui-v8-review.html', 'ui-v10-review.html', '.k4-k13.png',
];

const HARD_PATTERNS = [
  ...(privateRules?.HARD_PATTERNS ?? []),
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/, label: '私钥块' },
  { re: /\bghp_[A-Za-z0-9]{20,}/, label: 'GitHub token' },
  { re: /\bAKIA[0-9A-Z]{12,}\b/, label: 'AWS access key' },
  { re: /\bsk-[A-Za-z0-9]{32,}\b/, label: '疑似真实 API key（32 位以上）' },
];

const BINARY = /\.(png|jpe?g|webp|gif|ico|woff2?|ttf|otf|zip|webm|mp4|pdf)$/i;
// 只认真正的本机绝对路径：Windows 盘符后面必须是**反斜杠**（因此 http:// 之类不会误命中），
// 以及 POSIX 的 /Users/<name>、/home/<name>。
const WINDOWS_ABS = /(?<![A-Za-z])[A-Za-z]:\\(?![\\/])/;
const POSIX_HOME = /(?<![A-Za-z])\/(?:Users|home)\/[a-z0-9_.-]+/i;
const BIG_FILE_BYTES = 3 * 1024 * 1024;

// -z 返回原始路径，避免 Git 对中文、空格和换行进行引号转义。
function gitFiles(...args) {
  return execFileSync('git', ['ls-files', '-z', ...args], { cwd: ROOT, encoding: 'utf8' })
    .split('\0').filter(Boolean);
}

function tracked() {
  return gitFiles('--cached');
}

function isExcluded(file) {
  for (const rule of EXCLUDED) if (rule.pattern.test(file)) return rule;
  return null;
}

function inspectSnapshot() {
  // 从公开仓库再次导出时，两份清单由本次生成，不能把旧清单列入自身。
  const files = tracked().filter((f) => !SNAPSHOT_REPORTS.has(f));
  const untracked = gitFiles('--others', '--exclude-standard')
    .filter((f) => !SNAPSHOT_REPORTS.has(f) && !isExcluded(f));
  const publicSet = [];
  const excludedSet = [];
  const usedRules = new Set();
  for (const f of files) {
    const rule = isExcluded(f);
    if (rule) { excludedSet.push({ file: f, reason: rule.reason }); usedRules.add(rule.pattern.source); }
    else publicSet.push(f);
  }

  const hard = [];
  const soft = [];
  if (!publicSet.length) hard.push('没有可公开的已跟踪文件，请检查 Git 索引。');
  if (!privateRules && excludedSet.length) {
    hard.push('发现私仓工具文件，但私有审查规则缺失。请恢复规则后重新检查。');
  }
  for (const f of untracked) {
    hard.push('未跟踪文件不会导出，请确认纳入版本控制或明确忽略：' + f);
  }
  for (const f of publicSet) {
    const abs = path.join(ROOT, f);
    if (!fs.existsSync(abs)) { hard.push(f + '：已跟踪但工作区文件缺失'); continue; }
    const stat = fs.lstatSync(abs);
    if (!stat.isFile()) { hard.push(f + '：只允许导出普通文件'); continue; }
    if (BINARY.test(f)) {
      if (stat.size > BIG_FILE_BYTES) soft.push(`${f}：二进制 ${(stat.size / 1024 / 1024).toFixed(1)} MB（>3 MB，公开仓库会变重）`);
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    for (const p of HARD_PATTERNS) {
      if (p.re.test(text)) hard.push(`${f}：命中 ${p.label}`);
    }
    const absHit = text.match(WINDOWS_ABS) || text.match(POSIX_HOME);
    if (absHit && !SYNTHETIC_PATH_ALLOW.has(f)) {
      soft.push(`${f}：出现本机绝对路径 "${String(absHit[0]).slice(0, 40)}"（未登记为合成夹具）`);
    }
    if (stat.size > BIG_FILE_BYTES) soft.push(`${f}：文本 ${(stat.size / 1024 / 1024).toFixed(1)} MB`);
  }

  // 只接受快照实际拥有的文件和目录。工作区里可能另有未公开的同名文件。
  const targets = new Set(publicSet);
  for (const f of publicSet) {
    for (let dir = path.posix.dirname(f); !targets.has(dir); dir = path.posix.dirname(dir)) {
      targets.add(dir);
    }
  }
  const deadLinks = [];
  for (const f of publicSet) {
    if (!/\.(md|txt)$/i.test(f)) continue;
    const abs = path.join(ROOT, f);
    if (!fs.existsSync(abs) || !fs.lstatSync(abs).isFile()) continue;
    const text = fs.readFileSync(abs, 'utf8');
    const dir = path.posix.dirname(f);
    const re = /\]\(([^)#\s]+)(?:#[^)]*)?\)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const target = m[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target)) continue;
      let relative = target.split('?')[0];
      try { relative = decodeURIComponent(relative); } catch { /* 按字面路径核对 */ }
      const resolved = path.posix.join(dir, relative).replace(/\/$/, '');
      if (!targets.has(resolved)) {
        const line = text.slice(0, m.index).split('\n').length;
        deadLinks.push(`${f}:${line} → ${target}（目标不在公开快照中）`);
      }
    }
  }

  // 排除规则不得过期
  const stale = EXCLUDED.filter((r) => privateRules && !r.optional && !usedRules.has(r.pattern.source))
    .map((r) => `${r.pattern} —— 没有命中任何已跟踪文件（规则过期或文件已改名）`);

  // 本地素材是否已被忽略
  const gitignore = fs.existsSync(path.join(ROOT, '.gitignore'))
    ? fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8') : '';
  const notIgnored = MUST_IGNORE.filter((entry) => {
    const bare = entry.replace(/\/$/, '');
    if (!fs.existsSync(path.join(ROOT, bare))) return false; // 本机没有就不用管
    return !gitignore.split('\n').some((line) => line.trim() === entry || line.trim() === '/' + entry || line.trim() === bare);
  });

  return {
    tracked: files.length,
    publicCount: publicSet.length,
    excludedCount: excludedSet.length,
    untracked,
    hard,
    soft,
    deadLinks,
    staleRules: stale,
    mustIgnoreMissing: notIgnored,
    publicSet,
    excludedSet,
  };
}

function blockingIssues(report) {
  return [
    ...report.hard,
    ...report.deadLinks.map((d) => '死链：' + d),
    ...report.staleRules,
    ...report.mustIgnoreMissing.map((n) => '.gitignore 未覆盖本地素材：' + n),
  ];
}

function main() {
  const report = inspectSnapshot();
  const { publicSet, excludedSet, soft } = report;

  if (JSON_OUT) { console.log(JSON.stringify(report, null, 2)); }
  else {
    console.log(`已跟踪文件 ${report.tracked} 个 → 拟公开 ${report.publicCount} / 应排除 ${report.excludedCount}`);
    if (LIST) {
      console.log('\n— 应排除清单 —');
      for (const e of excludedSet) console.log('  - ' + e.file + '  // ' + e.reason);
      console.log('\n— 拟公开清单（前 40）—');
      for (const f of publicSet.slice(0, 40)) console.log('  + ' + f);
      if (publicSet.length > 40) console.log(`  … 共 ${publicSet.length} 个`);
    }
    if (soft.length) { console.log('\n提示（不阻断）：'); for (const s of soft) console.log('  · ' + s); }
  }

  const issues = blockingIssues(report);
  const blocking = issues.length;
  if (blocking) {
    if (!JSON_OUT) {
      console.error('\n阻断项：');
      for (const issue of issues) console.error('  ✗ ' + issue);
    }
    console.error(`\nPUBLIC_SNAPSHOT_FAIL (${blocking} blocking / ${soft.length} warnings)`);
    process.exit(1);
  }
  if (!JSON_OUT) console.log(`\nPUBLIC_SNAPSHOT_OK public=${report.publicCount} excluded=${report.excludedCount} warnings=${soft.length}`);
}

if (require.main === module) main();

// 供 scripts/export-public-snapshot.cjs 复用同一套排除规则与文件枚举，
// 避免「闸门」和「导出」各写一份规则后逐渐分叉。
module.exports = { ROOT, EXCLUDED, MUST_IGNORE, SNAPSHOT_REPORTS, tracked, isExcluded, inspectSnapshot, blockingIssues };
