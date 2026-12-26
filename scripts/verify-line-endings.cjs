'use strict';
/**
 * D1（干净克隆可构建）：**受控源码换行策略**闸门。
 *
 * 背景事故：本仓库以 LF 存字节（`.gitattributes` 声明 `* text=auto eol=lf`），
 * 持久化写点清单按**文件字节**算 SHA-256。某些编辑器/脚本把工作区若干文件写成
 * CRLF 后，工作区字节与仓库字节不同 —— 但 `text=auto` 让 `git status` 看不出任何
 * 修改。于是：
 *   - 本机构建永远通过（清单是用 CRLF 工作区算的）；
 *   - 别人 `git clone` + `npm ci` + `npm run build` 却在写点清单校验处炸
 *     `MANIFEST_FAIL: 写点清单的文件承诺过期`。
 *
 * 本闸门把这件事变成**本地可见**：逐个已跟踪文本文件核对
 *   ① 仓库内（索引/tree）必须是 LF —— 否则跨平台检出会持续抖动；
 *   ② 工作区必须等于属性期望的换行符（`eol=lf` → LF，`eol=crlf` → CRLF）。
 *
 * 用法：
 *   node scripts/verify-line-endings.cjs          # 只检查，违规即退出码 1
 *   node scripts/verify-line-endings.cjs --fix    # 按属性期望重写工作区文件
 *   node scripts/verify-line-endings.cjs --json   # 机器可读结果（CI 用）
 *
 * 只读检查不改任何文件；`--fix` 只改**工作区**换行符，绝不改动仓库 blob。
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const argv = process.argv.slice(2);
const FIX = argv.includes('--fix');
const JSON_OUT = argv.includes('--json');

/** `git ls-files --eol` 每行：i/<eol>  w/<eol>  attr/<attrs...>  \t<path> */
function listTrackedEol() {
  const out = execFileSync('git', ['ls-files', '--eol', '-z'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const rows = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const meta = rec.slice(0, tab).trim();
    const file = rec.slice(tab + 1);
    const cols = meta.split(/\s+/);
    const idx = cols.find((c) => c.startsWith('i/'));
    const wkt = cols.find((c) => c.startsWith('w/'));
    const attrs = cols.filter((c) => !c.startsWith('i/') && !c.startsWith('w/')).join(' ');
    if (!idx || !wkt) continue;
    rows.push({
      path: file,
      indexEol: idx.slice(2),
      worktreeEol: wkt.slice(2),
      attrs,
    });
  }
  return rows;
}

/** 该路径的期望工作区换行符；返回 null = 不纳入本闸门（二进制 / 显式 -text） */
function expectedEol(attrs) {
  if (/(^|\s)-text(\s|$)/.test(attrs)) return null;
  if (/(^|\s)binary(\s|$)/.test(attrs)) return null;
  if (/(^|\s)eol=crlf(\s|$)/.test(attrs)) return 'crlf';
  if (/(^|\s)eol=lf(\s|$)/.test(attrs)) return 'lf';
  // text=auto 且未指定 eol：本仓库默认 LF（见 .gitattributes 首行）
  return 'lf';
}

function convertTo(abs, target) {
  const buf = fs.readFileSync(abs);
  let text = buf.toString('utf8');
  if (target === 'lf') text = text.replace(/\r\n/g, '\n');
  else text = text.replace(/\r\n/g, '\n').replace(/\n/g, '\r\n');
  const next = Buffer.from(text, 'utf8');
  if (next.equals(buf)) return false;
  fs.writeFileSync(abs, next);
  return true;
}

function main() {
  const rows = listTrackedEol();
  const violations = [];
  let checked = 0;
  let skipped = 0;

  for (const row of rows) {
    const want = expectedEol(row.attrs);
    // `-text` / `none` 表示二进制或未被文本属性覆盖：本闸门不裁决它们的字节
    if (want === null || row.worktreeEol === 'none'
      || row.indexEol === '-text' || row.worktreeEol === '-text') { skipped++; continue; }
    checked++;

    // ① 仓库内必须是 LF（text 文件）
    if (row.indexEol !== 'lf') {
      violations.push({
        path: row.path,
        kind: 'index-not-lf',
        detail: '仓库内存的是 ' + row.indexEol + '，应为 lf（否则跨平台检出持续抖动）',
      });
    }

    // ② 工作区必须等于属性期望
    if (row.worktreeEol !== want) {
      const fixable = FIX && fs.existsSync(path.join(ROOT, row.path));
      if (fixable) {
        const changed = convertTo(path.join(ROOT, row.path), want);
        if (changed) {
          violations.push({
            path: row.path,
            kind: 'worktree-eol',
            detail: '工作区是 ' + row.worktreeEol + '，应为 ' + want + '（已改写为 ' + want + '）',
            fixed: true,
          });
          continue;
        }
      }
      violations.push({
        path: row.path,
        kind: 'worktree-eol',
        detail: '工作区是 ' + row.worktreeEol + '，应为 ' + want
          + (want === 'lf' ? '（CRLF 会让持久化写点清单的字节承诺失效）' : ''),
      });
    }
  }

  const remaining = violations.filter((v) => !v.fixed);
  const result = {
    ok: remaining.length === 0,
    checked,
    skipped,
    fixed: violations.filter((v) => v.fixed).length,
    violations: remaining,
  };

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } else if (result.ok) {
    console.log('LINE_ENDINGS_OK checked=' + checked + ' skipped=' + skipped
      + (result.fixed ? ' repaired=' + result.fixed : ''));
  } else {
    console.error('LINE_ENDINGS_FAIL: ' + remaining.length + ' 个已跟踪文件的换行符不符合受控策略'
      + '（检查 ' + checked + ' 个，跳过 ' + skipped + ' 个二进制/非文本）');
    for (const v of remaining.slice(0, 40)) {
      console.error('  [' + v.kind + '] ' + v.path + '  ' + v.detail);
    }
    if (remaining.length > 40) console.error('  …共 ' + remaining.length + ' 个');
    console.error('  修复：node scripts/verify-line-endings.cjs --fix');
  }
  process.exit(result.ok ? 0 : 1);
}

main();
