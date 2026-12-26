#!/usr/bin/env node
'use strict';
/**
 * M5A · 能力注册中心静态门。
 *
 * 检查项（CAPABILITY-CONTRACT 调用铁律 + 0016 v2.3 边界 + M5A closeout 裁决，静态可证 + 运行时复核）：
 *  1) kernel 服务存在并导出注册中心/双 Schema/调用请求 Schema/内置清单；
 *  2) fail-closed 错误码齐备（未登记/停用/越权/未声明联网/重复注册/缺卡/漂移）；
 *  3) Schema 默认值 fail-closed：不联网、读写范围默认全空、scope 'none' 只能单独出现；
 *  4) ReferenceCard 前置：registerReferenceCard / 缺卡项目 / commit SHA 漂移 fail-closed；
 *  5) 内部状态深冻结（deepFreeze），读取出口不可变；
 *  6) 调用请求 Schema 严格化：caller/purpose 长度与格式、network/domain 自洽、域名规范化；
 *  7) 内置能力零联网（源码不出现 enabled: true）、零外部项目来源、读写范围显式声明；
 *  8) 服务不引入 node 内建/net 模块（纯函数、本地）；
 *  9) services/index.ts 导出本服务；package.json 零 Pi/earendil；
 * 10) 契约文档存在且写明 M5A 固化 zod 与"合同预检"边界；
 * 11) 运行时复核：内置清单可注册、未登记/越权/联网/停用/缺 caller/幽灵项目/篡改/
 *     假关闭联网带域名/缺省写范围全部阻断，审计只含稳定码与数量，审计环按上限裁剪。
 */
const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');

const ROOT = path.resolve(__dirname, '..');
let pass = 0;

function ok(name, cond, extra) {
  if (!cond) {
    throw new Error(`VERIFY FAIL: ${name}${extra ? ' :: ' + extra : ''}`);
  }
  pass += 1;
}

function read(p) {
  return fs.readFileSync(path.join(ROOT, p), 'utf8');
}

const SERVICE = 'packages/kernel/src/services/capability-registry.ts';
const src = read(SERVICE);

// 1) 服务与导出
ok('registry service exists', src.length > 0);
ok('exports createCapabilityRegistry', src.includes('export function createCapabilityRegistry'));
ok('exports CapabilityManifestSchema', src.includes('export const CapabilityManifestSchema'));
ok('exports ProjectReferenceCardSchema', src.includes('export const ProjectReferenceCardSchema'));
ok('exports builtin manifests', src.includes('export const BUILTIN_CAPABILITY_MANIFESTS'));

// 2) fail-closed 错误码
for (const code of [
  'ERR_CAPABILITY_NOT_REGISTERED',
  'ERR_CAPABILITY_DISABLED',
  'ERR_CAPABILITY_SCOPE_DENIED',
  'ERR_CAPABILITY_NETWORK_DENIED',
  'ERR_CAPABILITY_ALREADY_REGISTERED',
  'ERR_CAPABILITY_PROJECT_NOT_REGISTERED',
  'ERR_CAPABILITY_PROJECT_DRIFT',
]) {
  ok(`error code present: ${code}`, src.includes(`'${code}'`));
}

// 3) Schema 默认值 fail-closed（closeout：读写范围默认全空，无缺省授权）
ok('read scopes default to empty', /read_scopes:\s*scopeListSchema\.default\(\[\]\)/.test(src));
ok('write scopes default to empty (no default grant)', /write_scopes:\s*scopeListSchema\.default\(\[\]\)/.test(src));
ok('write scopes never default to candidates+scene_workspace', !/default\(\[\s*'candidates'/.test(src));
ok('network disabled by default', /enabled:\s*z\.boolean\(\)\.default\(false\)/.test(src));
ok('scope none must stand alone', src.includes('scope none must be used alone'));
ok('enabled network requires allowlist', src.includes('enabled network requires explicit allowlist'));

// 4) ReferenceCard 前置 + 重复/漂移 fail-closed（closeout）
ok('registerReferenceCard exists', src.includes('registerReferenceCard'));
ok('manifest register enforces reference cards', src.includes('ERR_CAPABILITY_PROJECT_NOT_REGISTERED'));
ok('commit sha drift rejected', src.includes('ERR_CAPABILITY_PROJECT_DRIFT'));

// 5) 深冻结 + 严格调用请求 Schema + 域名规范化（closeout）
ok('internal state deep-frozen', src.includes('function deepFreeze'));
ok('strict invocation request schema', src.includes('export const CapabilityInvocationRequestSchema'));
ok('request schema is strict', /CapabilityInvocationRequestSchema = z\s*\n?\s*\.object\(/.test(src) && src.includes('.strict()'));
ok('network_domains require network=true', src.includes('network_domains require network=true'));
ok('network=true requires domains', src.includes('network=true requires explicit network_domains'));
ok('domain normalization helper exported', src.includes('export function normalizeNetworkDomain'));
// M5D closeout（用户裁决 m01320 P0-2）收窄：审计 detail 禁止原始域名列表，
// 但允许"申报范围稳定码"（read_scopes/write_scopes，非域名非用途原文）进入放行审计。
ok('audit hygiene: no raw domain lists in audit detail', !/detail:.*\$\{outside\.join/.test(src) && !/detail:.*(domains?|network)[^=\n]*join\(','\)/.test(src));
ok('audit hygiene: allowed-audit detail carries only declared scope codes', /detail: `read_scopes=\$\{readScopes\.join\(','\)\} write_scopes=\$\{writeScopes\.join\(','\)\}`/.test(src));
ok('audit hygiene: allowed path stores no purpose text', !/detail: typeof request\.purpose/.test(src));

// 5b) P0 修补（裁决 m01316）：解析失败审计只记占位符；Manifest 白名单与请求共用域名规范化
ok('raw-echo helper removed', !src.includes('safeAuditId'));
ok('invalid-caller audit placeholder present', src.includes("'(invalid)'") && src.includes("'(unspecified)'"));
ok('no raw request echo in audit path', !src.includes('raw.capability_id') && !src.includes('raw.caller'));
ok('manifest allowlist uses shared normalized domain schema', /allowlist:\s*z\s*[\r\n\s]*\.array\(normalizedDomainSchema\)/.test(src));
ok('allowlist duplicate-after-normalization rejected', src.includes('duplicate allowlist domain after normalization'));

// 6) 内置能力零联网、零外部来源、读写范围显式声明
ok('no builtin enables network', !src.includes('enabled: true'));
ok('builtin manifests declared', /BUILTIN_CAPABILITY_MANIFESTS: CapabilityManifestInput\[\]\s*=\s*\[/.test(src));

// 5) 纯本地：不引入 node 内建 / net 模块
ok('no node builtin imports', !/from\s+['"]node:/i.test(src));
ok('no net/fs/child_process requires', !/require\(\s*['"](fs|net|http|https|child_process)['"]\s*\)/.test(src));

// 6) services/index.ts 导出 + 零 Pi 依赖
ok('services index re-exports capability-registry', read('packages/kernel/src/services/index.ts').includes("export * from './capability-registry'"));
/* 能力注册中心这条断言守的是「领域层不依赖模型供应方 SDK」。
   根 package.json 现在合法地携带 pi-agent-core（主进程模型桥），所以只查两个包。 */
for (const pf of ['packages/kernel/package.json', 'apps/web/package.json']) {
  ok(pf + ': no pi/earendil dependency', !/pi-agent|earendil/i.test(read(pf)));
}

// 7) 契约文档
const contract = read('docs/CAPABILITY-CONTRACT.md');
ok('capability contract mentions M5A zod freeze', contract.includes('M5A 能力注册中心落地时再固化为 Schema'));
ok('contract doc has no stale default-write wording', !contract.includes('默认只写'));

// 8) 运行时复核（ts.transpileModule 现场转译，zod 解析到仓库依赖）
const transpiled = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
}).outputText;
const holder = new Module(SERVICE);
holder.paths = [path.join(ROOT, 'node_modules'), path.join(ROOT, 'packages/kernel/node_modules')];
holder._compile(transpiled, path.join(ROOT, SERVICE.replace(/\.ts$/, '.js')));
const {
  createCapabilityRegistry,
  BUILTIN_CAPABILITY_MANIFESTS,
} = holder.exports;

const registry = createCapabilityRegistry({ now: () => new Date('2026-11-17T08:00:00Z') });

// 未登记调用：阻断 + 审计
let deniedUnregistered = false;
try {
  registry.assertInvocation({ capability_id: 'cap.ghost', caller: 'gate:check' });
} catch (e) {
  deniedUnregistered = e.message === 'ERR_CAPABILITY_NOT_REGISTERED';
}
ok('unregistered invocation blocked', deniedUnregistered);
ok('denied invocation audited', registry.getAuditLog().some((e) => e.decision === 'denied' && e.capability_id === 'cap.ghost'));

// 内置清单可注册且数量符合预期
for (const manifest of BUILTIN_CAPABILITY_MANIFESTS) {
  registry.register(manifest);
}
ok('builtin manifests registered', registry.list().length === BUILTIN_CAPABILITY_MANIFESTS.length);
ok('builtin list sorted by id', JSON.stringify(registry.list().map((m) => m.capability_id)) === JSON.stringify([...registry.list().map((m) => m.capability_id)].sort()));

// 放行路径：声明范围内调用 + allowed 审计
const allowed = registry.assertInvocation({
  capability_id: 'builtin.knowledge-preview',
  caller: 'gate:check',
  read_scopes: ['documents'],
  purpose: 'static gate positive path',
});
ok('in-scope invocation allowed', allowed.manifest.capability_id === 'builtin.knowledge-preview' && allowed.audit_id > 0);
ok('allowed invocation audited', registry.getAuditLog().some((e) => e.decision === 'allowed' && e.capability_id === 'builtin.knowledge-preview'));

// 越权：知识预览只许读 documents，读 knowledge 必须阻断
let deniedScope = false;
try {
  registry.assertInvocation({ capability_id: 'builtin.knowledge-preview', caller: 'gate:check', read_scopes: ['knowledge'] });
} catch (e) {
  deniedScope = e.message === 'ERR_CAPABILITY_SCOPE_DENIED';
}
ok('out-of-scope read blocked', deniedScope);

// 联网闸门：内置能力全部不联网，请求联网一律阻断
let deniedNetwork = false;
try {
  registry.assertInvocation({ capability_id: 'builtin.local-search', caller: 'gate:check', network: true, network_domains: ['example.com'] });
} catch (e) {
  deniedNetwork = e.message === 'ERR_CAPABILITY_NETWORK_DENIED';
}
ok('network request on offline capability blocked', deniedNetwork);

// 停用闸门
registry.setStatus('builtin.local-search', 'disabled');
let deniedDisabled = false;
try {
  registry.assertInvocation({ capability_id: 'builtin.local-search', caller: 'gate:check' });
} catch (e) {
  deniedDisabled = e.message === 'ERR_CAPABILITY_DISABLED';
}
ok('disabled capability blocked', deniedDisabled);

// 缺 caller：ERR_PAYLOAD
let deniedNoCaller = false;
try {
  registry.assertInvocation({ capability_id: 'builtin.local-search', caller: '' });
} catch (e) {
  deniedNoCaller = e.message === 'ERR_PAYLOAD';
}
ok('missing caller blocked', deniedNoCaller);

// 审计环按上限裁剪
const small = createCapabilityRegistry({ auditLimit: 2 });
small.register(BUILTIN_CAPABILITY_MANIFESTS.find((m) => m.capability_id === 'builtin.local-search'));
for (let i = 0; i < 4; i += 1) {
  small.assertInvocation({ capability_id: 'builtin.local-search', caller: `gate:${i}` });
}
const trimmed = small.getAuditLog();
ok('audit ring trims to limit', trimmed.length === 2 && trimmed[trimmed.length - 1].caller === 'gate:3');

// ---- closeout 运行时复核（裁决 m01221）----

// 幽灵项目：缺卡 Manifest 拒绝；登记事实卡后放行；重复/漂移拒绝
let ghostBlocked = false;
try {
  registry.register({
    capability_id: 'gate.ghost',
    name: '幽灵项目能力',
    category: 'transform',
    source_projects: ['ghost-project'],
    offline_behavior: 'x',
    data_retention: 'x',
    uninstall_residue: 'x',
    license: 'x',
    version: '1.0.0',
    rollback_strategy: 'x',
  });
} catch (e) {
  ghostBlocked = e.message === 'ERR_CAPABILITY_PROJECT_NOT_REGISTERED';
}
ok('ghost project manifest rejected', ghostBlocked);

const card = {
  project_id: 'gate-project',
  name: 'Gate Project',
  repository_url: 'https://github.com/example/gate-project',
  canonical_repository_url: 'https://github.com/example/gate-project',
  commit_sha: 'c'.repeat(40),
  license: 'MIT',
  technology_stack: ['typescript'],
  capabilities: ['测试'],
  external_services: [],
  data_collected: [],
  security_model: '本地',
  maintenance_status: { summary: '活跃', checked_at: '2026-11-17T00:00:00.000Z' },
  adoptable_parts: [],
  forbidden_parts: [],
  recommended_integration_mode: 'L3',
  integration_rationale: '静态门复核',
  reviewed_at: { reviewed_on: '2026-11-17', reviewer: 'gate' },
};
registry.registerReferenceCard(card);
ok('reference card stored', registry.getReferenceCard('gate-project').commit_sha === card.commit_sha);
let driftBlocked = false;
try {
  registry.registerReferenceCard({ ...card, commit_sha: 'd'.repeat(40) });
} catch (e) {
  driftBlocked = e.message === 'ERR_CAPABILITY_PROJECT_DRIFT';
}
ok('commit sha drift rejected', driftBlocked);
let dupeCardBlocked = false;
try {
  registry.registerReferenceCard({ ...card });
} catch (e) {
  dupeCardBlocked = e.message === 'ERR_CAPABILITY_ALREADY_REGISTERED';
}
ok('duplicate reference card rejected', dupeCardBlocked);
registry.register({
  capability_id: 'gate.ext',
  name: '外部项目能力',
  category: 'transform',
  source_projects: ['gate-project'],
  read_scopes: ['knowledge'],
  write_scopes: [],
  offline_behavior: 'x',
  data_retention: 'x',
  uninstall_residue: 'x',
  license: 'MIT',
  version: '1.0.0',
  rollback_strategy: 'x',
});
ok('manifest with registered project accepted', registry.require('gate.ext').capability_id === 'gate.ext');

// 返回值篡改：深冻结对象直接拒写
const frozen = registry.get('gate.ext');
let tamperBlocked = false;
try {
  frozen.status = 'disabled';
} catch (e) {
  tamperBlocked = e instanceof TypeError;
}
ok('manifest mutation rejected (frozen)', tamperBlocked);
let tamperScopesBlocked = false;
try {
  frozen.write_scopes.push('actions');
} catch (e) {
  tamperScopesBlocked = e instanceof TypeError;
}
ok('scope list mutation rejected (frozen)', tamperScopesBlocked);
ok('internal state unchanged after tamper attempts', registry.require('gate.ext').status === 'active' && registry.require('gate.ext').write_scopes.length === 0);

// 假关闭联网却带域名：ERR_PAYLOAD（自洽校验，不再 fail-open）
let fakeOfflineBlocked = false;
try {
  registry.assertInvocation({ capability_id: 'gate.ext', caller: 'gate:check', network: false, network_domains: ['evil.com'] });
} catch (e) {
  fakeOfflineBlocked = e.message === 'ERR_PAYLOAD';
}
ok('network=false with domains rejected', fakeOfflineBlocked);
let networkWithoutDomainsBlocked = false;
try {
  registry.assertInvocation({ capability_id: 'gate.ext', caller: 'gate:check', network: true });
} catch (e) {
  networkWithoutDomainsBlocked = e.message === 'ERR_PAYLOAD';
}
ok('network=true without domains rejected', networkWithoutDomainsBlocked);

// 缺省写范围：未显式声明写能力的能力，写候选层也被拒绝
let defaultWriteDenied = false;
try {
  registry.assertInvocation({ capability_id: 'gate.ext', caller: 'gate:check', write_scopes: ['candidates'] });
} catch (e) {
  defaultWriteDenied = e.message === 'ERR_CAPABILITY_SCOPE_DENIED';
}
ok('default-empty write scopes deny candidates write', defaultWriteDenied);

// 审计卫生：阻断记录只含稳定码与数量，不泄漏原始域名
// （P0 修补后：Schema 未通过的请求审计为 '(unspecified)'，故按"gate.ext 或未规范占位"统计）
const auditAfterCloseout = registry.getAuditLog().filter((e) => e.capability_id === 'gate.ext' || (e.capability_id === '(unspecified)' && e.reason_code === 'ERR_PAYLOAD'));
ok('closeout denials audited', auditAfterCloseout.length >= 3);
ok('audit contains no raw domain input', !JSON.stringify(auditAfterCloseout).includes('evil.com'));
ok('network denial detail is counts only', auditAfterCloseout.every((e) => e.reason_code !== 'ERR_CAPABILITY_NETWORK_DENIED' || /requested_domains=\d+ outside_allowlist=\d+/.test(e.detail || '')));

// ---- P0 修补运行时复核（裁决 m01316）----

// 非法路径 caller：阻断，且审计只记固定占位符，不回显原始输入
let invalidCallerBlocked = false;
try {
  registry.assertInvocation({ capability_id: 'builtin.local-search', caller: 'C:\\private\\token.txt' });
} catch (e) {
  invalidCallerBlocked = e.message === 'ERR_PAYLOAD';
}
ok('illegal path caller blocked', invalidCallerBlocked);
const auditTail = registry.getAuditLog()[registry.getAuditLog().length - 1];
ok('illegal caller audited as fixed placeholder', auditTail.caller === '(invalid)' && auditTail.capability_id === '(unspecified)');
ok('no raw caller leak in audit', !JSON.stringify(registry.getAuditLog()).includes('token.txt'));

// 大小写/尾点不同的同一域名：登记侧与调用侧同一规范化后正常匹配
const caseRegistry = createCapabilityRegistry({ now: () => new Date('2026-11-17T08:00:00Z') });
const offlineBase = BUILTIN_CAPABILITY_MANIFESTS.find((m) => m.capability_id === 'builtin.local-search');
caseRegistry.register({ ...offlineBase, capability_id: 'gate.case', network_access: { enabled: true, allowlist: ['API.Example.COM.'] } });
ok('allowlist normalized at registration', JSON.stringify(caseRegistry.require('gate.case').network_access.allowlist) === '["api.example.com"]');
let caseMatchAllowed = false;
try {
  caseRegistry.assertInvocation({ capability_id: 'gate.case', caller: 'gate:check', network: true, network_domains: ['api.example.com'] });
  caseMatchAllowed = true;
} catch {}
ok('case/trailing-dot domain matches after normalization', caseMatchAllowed);

// 白名单规范化后重复项：登记时 fail-closed 拒绝
let dupAllowlistBlocked = false;
try {
  caseRegistry.register({ ...offlineBase, capability_id: 'gate.dup', network_access: { enabled: true, allowlist: ['api.example.com', 'API.Example.COM'] } });
} catch (e) {
  dupAllowlistBlocked = e.message === 'ERR_PAYLOAD';
}
ok('duplicate normalized allowlist domain rejected', dupAllowlistBlocked);

console.log('VERIFY_M5_CAPABILITY_REGISTRY_PASS (' + pass + ' assertions)');
