// M4 步 2：只读 SourceAdapter 契约的纯函数级验收（零 IO、零写口、无存储依赖）。
// 与真机脚本 verify-m3-timering-source-loop-electron.cjs 互补：这里锁定契约语义，
// 真机脚本锁定「真实入口 → 会话态撤销 → 冷重启」的用户可见结果。
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron/vendor/kernel-main.cjs'));

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) { pass += 1; console.log(`[PASS] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
  else { fail += 1; console.log(`[FAIL] ${name}${extra !== undefined ? '  ' + extra : ''}`); }
}
function read(rel) { return fs.readFileSync(path.join(ROOT, rel), 'utf8'); }

// ── A 段：契约形状与纯函数语义 ────────────────────────────────────────────
const D = B.describeLocalIcsSource({ fileName: '数学建模周程.ics', digest: 'abcdef0123456789abcdef', eventCount: 5 });
ok('A1 来源描述带 sourceId/accountId/scopes/version，且不含路径',
  typeof D.sourceId === 'string' && D.sourceId.startsWith('ics:')
  && D.accountId === B.LOCAL_FILE_ACCOUNT_ID
  && Array.isArray(D.scopes) && D.scopes.length > 0
  && D.version === 'abcdef0123456789'
  && !/\\|\//.test(D.sourceId) && D.displayName === '数学建模周程.ics',
  JSON.stringify(D));

const D2 = B.describeLocalIcsSource({ fileName: '数学建模周程.ics', digest: 'abcdef0123456789abcdef', eventCount: 5 });
ok('A2 同一文件同一版本得到完全相同的来源描述（不制造第二份身份）',
  JSON.stringify(D) === JSON.stringify(D2));

const D3 = B.describeLocalIcsSource({ fileName: '另一份.ics', digest: 'ffffffffffffffffffff', eventCount: 3 });
ok('A3 不同来源得到不同 sourceId（可稳定区分两份 ICS）', D3.sourceId !== D.sourceId, `${D.sourceId} vs ${D3.sourceId}`);

// A3b/A3c：摘要可能带算法前缀（主进程传的是 `sha256:<hex>`）。
// 版本号必须只取十六进制主体，否则前缀会占满 16 位、真正的摘要被截掉。
const Dp = B.describeLocalIcsSource({
  fileName: '数学建模周程.ics',
  digest: 'sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  eventCount: 5,
});
ok('A3b 带算法前缀的摘要 → 版本号只取摘要主体（不含 sha256: 前缀）',
  Dp.version === 'abcdef0123456789' && Dp.sourceId === 'ics:abcdef0123456789'
  && !Dp.sourceId.includes('sha256'),
  JSON.stringify({ sourceId: Dp.sourceId, version: Dp.version }));
ok('A3c 前缀不影响身份：同摘要带不带前缀得到同一 sourceId',
  Dp.sourceId === D.sourceId);

const Dbad = B.describeLocalIcsSource({ fileName: '无摘要.ics', digest: '', eventCount: 2 });
const Dbad2 = B.describeLocalIcsSource({ fileName: '另一个无摘要.ics', digest: 'sha256:', eventCount: 2 });
ok('A3d 缺少可信摘要 → 拒绝登记（返回 null），绝不用占位 id 或文件名冒充身份',
  Dbad === null && Dbad2 === null,
  JSON.stringify({ bad: Dbad, bad2: Dbad2 }));
ok('A3e 正常摘要仍能登记（拒绝只针对不可信摘要，不误伤正常来源）',
  D !== null && D2 !== null && D3 !== null);

const EVENTS = [
  { uid: 'e1', title: '数学建模答疑', start: '2026-11-16T21:00:00', end: null, allDay: false, counted: true, unsupportedReason: null },
  { uid: 'e2', title: '已取消的组会', start: '2026-11-17T10:00:00', end: null, allDay: false, counted: false, unsupportedReason: null },
];
const ITEMS = B.normalizeIcsSourceItems(D, EVENTS, '数学建模周程.ics@abcdef0123456789');
ok('A4 规范化条目只带事实：来源/时间/类型/出处，不带解释',
  ITEMS.length === 2
  && ITEMS[0].kind === 'calendar_event'
  && ITEMS[0].sourceId === D.sourceId
  && ITEMS[0].counted === true && ITEMS[1].counted === false
  && ITEMS[0].provenance.fileName === '数学建模周程.ics'
  && !('reason' in ITEMS[0]) && !('inference' in ITEMS[0]),
  JSON.stringify(ITEMS[0].provenance));
ok('A5 条目 id 在同一来源内确定（重复读取得到同一组 id）',
  B.normalizeIcsSourceItems(D, EVENTS, 'x').map((i) => i.itemId).join(',')
  === ITEMS.map((i) => i.itemId).join(','));

// 游标不含读取时间：同一来源同一版本无论何时读，游标都完全一致（可重放）。
const CURSOR = B.buildSyncCursor(D, ITEMS);
const CURSOR2 = B.buildSyncCursor(D, ITEMS);
ok('A6 同一来源同一版本重复读取得到完全相同的游标（可重放，且不含 readAt）',
  JSON.stringify(CURSOR) === JSON.stringify(CURSOR2)
  && CURSOR.contractVersion === B.SOURCE_CONTRACT_VERSION
  && CURSOR.itemCount === 2
  && CURSOR.version === D.version
  && !('readAt' in CURSOR)
  && Object.keys(CURSOR).join(',').includes('version'),
  JSON.stringify(CURSOR));
ok('A7 游标与来源版本一致时匹配，版本变化即不匹配',
  B.cursorMatchesSource(CURSOR, D) === true
  && B.cursorMatchesSource(CURSOR, D3) === false
  && B.cursorMatchesSource(null, D) === false);

const PLAN = B.buildRevokePlan(D, CURSOR);
ok('A8 撤销计划：scopes 全部失效 + 游标作废',
  PLAN.sourceId === D.sourceId
  && PLAN.invalidatedScopes.length === D.scopes.length
  && PLAN.voidedCursor === true,
  JSON.stringify(PLAN.invalidatedScopes));
ok('A9 撤销回执区分「已清理」与「未持久化」，不夸大为已清理持久化副本',
  Array.isArray(PLAN.clearedRanges) && PLAN.clearedRanges.length > 0
  && Array.isArray(PLAN.notPersisted)
  && PLAN.notPersisted.includes('evidence_vault')
  && !PLAN.clearedRanges.includes('evidence_vault'),
  JSON.stringify({ cleared: PLAN.clearedRanges, notPersisted: PLAN.notPersisted }));

// ── B 段：零写口与边界 ────────────────────────────────────────────────────
const adapterSrc = read('packages/kernel/src/services/source-adapter.ts')
  .replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
ok('B1 契约层零写口：无 commitDomain / insertObject / appendEvent / fs / fetch',
  !/commitDomain|insertObject|appendEvent|updateObject\s*\(/.test(adapterSrc)
  && !/require\(['"]fs['"]\)|from ['"]fs['"]|fetch\s*\(|localStorage/.test(adapterSrc));
ok('B2 契约层不产出内核对象，不碰确认门',
  !/ProposalRecord|transitionProposalRecord|createEvent\s*\(/.test(adapterSrc));
ok('B3 契约层声明只读 scopes（无 write 权限声明）',
  B.ICS_SCOPES.length > 0 && B.ICS_SCOPES.every((s) => /\.read$/.test(s)),
  JSON.stringify(B.ICS_SCOPES));

// ── C 段：主进程接线（会话态、不落盘、可撤销）────────────────────────────
const mainSrc = read('electron/main.cjs');
ok('C1 会话解析缓存仍在（sessionSources Map + 重置/记忆/遗忘），登记权威态已持久化',
  /const sessionSources = new Map\(\)/.test(mainSrc)
  && /function resetSessionSources\(\)/.test(mainSrc)
  && /function rememberSessionSource\(/.test(mainSrc)
  && /function forgetSessionSource\(/.test(mainSrc)
  && /buildSourceEvidenceRegistration\(/.test(mainSrc));
ok('C2 撤销通道存在且走持久化撤销 + 触发清理',
  /ipcMain\.handle\('gp:data:source-revoke'/.test(mainSrc)
  && /buildSourceAuthorizationRevocation\(/.test(mainSrc)
  && /cleanupRevokedSource\(/.test(mainSrc));
ok('C3 撤销回执如实回传清理状态（pending=已受理待核验，不冒充完成）',
  /cleanup: 'pending'/.test(mainSrc)
  && /cleanupError/.test(mainSrc));
ok('C4 窗口全关时会话来源一并作废（无需用户额外操作）',
  /window-all-closed[\s\S]{0,400}resetSessionSources\(\)/.test(mainSrc));
ok('C5 读取返回不透明 sourceId 与游标，不下发绝对路径',
  /source: \{\s*sourceId: descriptor\.sourceId/.test(mainSrc)
  && /cursor,/.test(mainSrc)
  && !/source: \{[\s\S]{0,300}filePath/.test(mainSrc));
ok('C6 撤销非法请求有稳定码，不抛原始异常',
  /ERR_SOURCE_REVOKE_INVALID/.test(mainSrc));
ok('C7 已撤销来源再撤销是幂等成功，不重建任何东西',
  /alreadyRevoked: true/.test(mainSrc) && /revoked: false/.test(mainSrc));

// ── D 段：渲染进程只见不透明标识 + 可见撤销入口 ──────────────────────────
const uiSrc = read('apps/web/src/components/UpcomingSchedule.tsx');
ok('D1 界面显示来源标识与授权范围（不透明 id，不是路径）',
  /data-source-id=\{s\.sourceId\}/.test(uiSrc)
  && /\{s\.sourceId\}/.test(uiSrc) && /s\.scopes\.join\(' \/ '\)/.test(uiSrc));
ok('D2 可见撤销入口存在（逐来源，首个保留旧单数 id 兼容）',
  /data-ics-revoke=\{s\.sourceId\}/.test(uiSrc) && /handleRevoke/.test(uiSrc));
ok('D3 撤销后界面即时失效（只移除该来源，A/B 互不影响）',
  /setSources\(\(prev\) => prev\.filter\(\(s\) => s\.sourceId !== sourceId\)\)/.test(uiSrc)
  && /setRevoked\(res\)/.test(uiSrc));
ok('D4 撤销回执在界面显式标注持久化证据清理三态（已完成/已受理/待重试）',
  /id="gp-ics-revoke-ranges"/.test(uiSrc)
  && /持久化证据清理/.test(uiSrc)
  && /已完成（擦除回执核验通过）/.test(uiSrc)
  && /待重试/.test(uiSrc));
ok('D5 桥接要求 sourceRevoke 存在才启用（缺失即不渲染撤销能力，不静默降级）',
  /typeof gp\.sourceRevoke !== 'function'\) return null/.test(uiSrc));

// ── E 段：证据库持久化缺口如实登记 ────────────────────────────────────────
const planDoc = read('docs/M4-EVIDENCE-VAULT-MINIMAL-PLAN.md');
ok('E1 最小方案文档存在并列出四范围覆盖表', /四范围/.test(planDoc) && /notPersisted|未持久化/.test(planDoc));
ok('E2 方案明确复核前不动持久化',
  /在复核结论前不动持久化/.test(planDoc) || /在得到裁决前[\s\S]{0,200}不做/.test(planDoc));
ok('E3 方案列出需裁决的四点', /需要复核裁决的四点/.test(planDoc));
const objsSrc = read('packages/kernel/src/schema/objects.ts');
ok('E4 本轮未擅自扩容对象类型表（source_item / source_registration 均不存在）',
  !/source_item|source_registration/.test(objsSrc));
const erasureSrc = read('packages/kernel/src/schema/domain-erasure.ts');
// 裁决口径更新：source_evidence 已按用户裁决登记进既有 workspace_content 组
// （复用现有擦除管线），而不是新增强制组。本断言据此检查「登记正确 + 未擅自新增组」。
const wsGroup = erasureSrc.match(/workspace_content:\s*\{[\s\S]{0,400}?kinds:\s*\[([^\]]*)\]/);
ok('E5 擦除分组按裁决登记进既有工作空间内容组（未新增强制组）',
  !!wsGroup && wsGroup[1].includes("'source_evidence'") && !/source_evidence:\s*\{/.test(erasureSrc));

console.log(`\nVERIFY_M3_SOURCE_ADAPTER_PASS (${pass} assertions)${fail ? ` FAILED=${fail}` : ''}`);
process.exit(fail === 0 ? 0 : 1);
