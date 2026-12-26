'use strict';
const path = require('path');

/**
 * D3b-6-5b-2 hardening-2：**生产持久化写点分类器**（门绕过检测）。
 *
 * 演进史与判据迁移
 *   v1（旧门）：只匹配两种字面同步写法 ⇒ 复判 P0（漏 12/14 种真实形态）。
 *   v2（hardening-1）：宽口径形态识别 + 按目标归属。先试"文件级 token"，
 *     被复判 P0-2 击穿（文件里有 view-cache.json 就给所有动态写点背书）；
 *     再试"逐写点静态归属"，**实测不可达**——生产写点目标大量来自函数参数、
 *     类成员、跨模块常量，纯静态既不能证明属于 A 也不能证明不属于 B。
 *   v3（hardening-2，本版）：静态侧判据改为**可判定的命题**——
 *     "生产源中不存在绕过 PersistenceGate 的裸持久化写调用"。
 *     归属正确性由运行时的 PersistenceGate 保证（写点自己声明 group/cacheKind，
 *     四类 not_materialized kind 一旦被声明立即 fail-closed）。
 *
 * 为什么这是正确的切分
 *   - 静态能可靠判定：一个调用是不是 fs 写原语、它有没有包在 declare() 里；
 *   - 静态**不能**可靠判定：一个动态 path 属于哪个持久化组；
 *   - 把不能判定的部分交给运行时自证，把能判定的部分用静态门守死，
 *     两侧合起来才构成完整证明。任何一侧单独存在都不够。
 */

/* --------------------------- 1. 裸写形态识别 --------------------------- */

/**
 * 裸持久化写调用（**未经 PersistenceGate** 的 fs 写原语）。
 *
 * 这些形态只允许出现在：
 *   - `persistence-gate.cjs` 自身（它是门的执行端）；
 *   - `erasure-fs.cjs`（底层 fs 原语薄封装，被门与已登记模块调用）；
 *   - 分类器自身（它是这张表）。
 * 其他任何文件出现裸写 ⇒ 未分类 ⇒ 失败。
 */
const BARE_WRITE_PATTERNS = Object.freeze([
  { id: 'fs.writeFileSync', re: /\bfs\s*\.\s*writeFileSync\s*\(/ },
  { id: 'fs.appendFileSync', re: /\bfs\s*\.\s*appendFileSync\s*\(/ },
  { id: 'fs.mkdirSync', re: /\bfs\s*\.\s*mkdirSync\s*\(/ },
  { id: 'fs.renameSync', re: /\bfs\s*\.\s*renameSync\s*\(/ },
  { id: 'fs.copyFileSync', re: /\bfs\s*\.\s*copyFileSync\s*\(/ },
  { id: 'fs.writeFile', re: /\bfs\s*\.\s*writeFile\s*\(/ },
  { id: 'fs.appendFile', re: /\bfs\s*\.\s*appendFile\s*\(/ },
  { id: 'fs.mkdir', re: /\bfs\s*\.\s*mkdir\s*\(/ },
  { id: 'fs.rename', re: /\bfs\s*\.\s*rename\s*\(/ },
  { id: 'fs.copyFile', re: /\bfs\s*\.\s*copyFile\s*\(/ },
  { id: 'fs.createWriteStream', re: /\bfs\s*\.\s*createWriteStream\s*\(/ },
  { id: 'fs.promises.writeFile', re: /\bfs\s*\.\s*promises\s*\.\s*writeFile\s*\(/ },
  { id: 'fs.promises.appendFile', re: /\bfs\s*\.\s*promises\s*\.\s*appendFile\s*\(/ },
  { id: 'fs.promises.mkdir', re: /\bfs\s*\.\s*promises\s*\.\s*mkdir\s*\(/ },
  { id: 'fs.promises.rename', re: /\bfs\s*\.\s*promises\s*\.\s*rename\s*\(/ },
  { id: 'fs.promises.copyFile', re: /\bfs\s*\.\s*promises\s*\.\s*copyFile\s*\(/ },
  { id: 'localStorage.setItem', re: /\blocalStorage\s*\.\s*setItem\s*\(/ },
  { id: 'localStorage.removeItem', re: /\blocalStorage\s*\.\s*removeItem\s*\(/ },
  { id: 'localStorage.clear', re: /\blocalStorage\s*\.\s*clear\s*\(/ },
  { id: 'sessionStorage.setItem', re: /\bsessionStorage\s*\.\s*setItem\s*\(/ },
  { id: 'sessionStorage.removeItem', re: /\bsessionStorage\s*\.\s*removeItem\s*\(/ },
  { id: 'indexedDB.open', re: /\bindexedDB\s*\.\s*open\s*\(/ },
  // 项目自有原子写封装（同样只允许出现在门/原语模块）
  { id: 'efs.writeFileAtomicFsync', re: /\bEfs\s*\.\s*writeFileAtomicFsync\s*\(/ },
  { id: 'efs.removeFileAtomic', re: /\bEfs\s*\.\s*removeFileAtomic\s*\(/ },
  { id: 'efs.renameWithRetry', re: /\bEfs\s*\.\s*renameWithRetry\s*\(/ },
  { id: 'atomicWriteText', re: /\batomicWriteText\s*\(/ },

  /* ── 动态属性写法（复判 P0：`fs['writeFileSync']` 曾被漏检） ──
     方括号访问 + 字符串字面量方法名。也覆盖 `fs[\`writeFileSync\`]`。 */
  { id: 'fs[dynamic].writeFileSync', re: /\bfs\s*\[\s*['"`]writeFileSync['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].appendFileSync', re: /\bfs\s*\[\s*['"`]appendFileSync['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].mkdirSync', re: /\bfs\s*\[\s*['"`]mkdirSync['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].renameSync', re: /\bfs\s*\[\s*['"`]renameSync['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].copyFileSync', re: /\bfs\s*\[\s*['"`]copyFileSync['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].writeFile', re: /\bfs\s*\[\s*['"`]writeFile['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].mkdir', re: /\bfs\s*\[\s*['"`]mkdir['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].rename', re: /\bfs\s*\[\s*['"`]rename['"`]\s*\]\s*\(/ },
  { id: 'fs[dynamic].createWriteStream', re: /\bfs\s*\[\s*['"`]createWriteStream['"`]\s*\]\s*\(/ },

  /* ── 方法引用别名（复判 P0：`const w = fs.writeFileSync; w(...)` 曾被漏检） ──
     任何"取 fs 写方法作为值"的写法都算写点入口——因为它随后必然被调用。 */
  { id: 'fs.writeFileSync(bound)', re: /\bfs\s*\.\s*writeFileSync\b(?!\s*\()/ },
  { id: 'fs.appendFileSync(bound)', re: /\bfs\s*\.\s*appendFileSync\b(?!\s*\()/ },
  { id: 'fs.mkdirSync(bound)', re: /\bfs\s*\.\s*mkdirSync\b(?!\s*\()/ },
  { id: 'fs.renameSync(bound)', re: /\bfs\s*\.\s*renameSync\b(?!\s*\()/ },
  { id: 'fs.writeFile(bound)', re: /\bfs\s*\.\s*writeFile\b(?!\s*\()/ },
  { id: 'fs.rename(bound)', re: /\bfs\s*\.\s*rename\b(?!\s*\()/ },
  { id: 'fs.createWriteStream(bound)', re: /\bfs\s*\.\s*createWriteStream\b(?!\s*\()/ },

  /* ── `fs` 模块别名（`const f = fs; f.writeFileSync(...)`） ──
     无法静态判定别名指向，故任何"从 fs 取模块值"的写法都视为需要人工分类。 */
  { id: 'fs(module-alias)', re: /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*fs\s*;/ },
]);

/**
 * 允许出现裸写的**模块级原语库**（整个文件都是 fs 原语封装，无业务写点）。
 *
 * 收录理由：
 *   - persistence-gate.cjs：门的执行端，它自己就是写原语的调用者；
 *   - erasure-fs.cjs：fs 原语薄封装层（renameWithRetry/fsyncDir/sha256File），
 *     被门与已登记模块调用；它不含目标知识，目标由调用方声明；
 *   - persistence-write-classifier.cjs：分类器自身（它是那张形态表）。
 *
 * **纪律（hardening-2 复判教训）**：不得把含业务写点的文件"洗"进本表——
 * 整文件放行意味着该文件将来新增的业务写点也会被静默放过，等于把门打穿。
 * 混合型文件（既有原语封装、又有业务写点）必须用 `PRIMITIVE_WRAPPERS`
 * 做**逐行**豁免（见下）。
 */
const BARE_WRITE_ALLOWED_MODULES = Object.freeze([
  'persistence-gate.cjs',
  'erasure-fs.cjs',
  'persistence-write-classifier.cjs',
  // kernel 侧持久化原语层（与 erasure-fs 同角色：不含目标知识，目标由调用方声明）。
  // 这两份 atomicWriteText 是 kernel 内各自实现的原子写原语——
  // 已知技术债（两份重复），但它们是"原语层"这一事实不变。
  'transaction.ts',
  'activation-transaction.ts',
  // cutover-manifest.cjs / archive-settlement-store.cjs 只含 mkdirSync 目录准备
  // 原语（同 erasure-fs 的 mkdirP 角色），无业务写点。
  'cutover-manifest.cjs',
  'archive-settlement-store.cjs',
]);

/**
 * **逐行原语豁免**（混合型文件用；避免整文件放行的漏洞）。
 *
 * 判据：该裸写调用位于下表登记的**原语封装函数体内**（模块 + 函数名）。
 * 只有这些函数体内的 fs 调用被豁免，同文件其他位置的写点仍按业务写点判。
 */
const PRIMITIVE_WRAPPERS = Object.freeze([
  { module: 'activation-receipt.cjs', fn: 'renameWithRetry' },
  { module: 'activation-receipt.cjs', fn: 'writeFileAtomicFsync' },
  { module: 'offline-shadow-reader.cjs', fn: 'renameWithRetry' },
  { module: 'finalize-cutover.cjs', fn: 'renameRetry' },
  // main.cjs 的 renameWithRetry 同样是 fs rename 薄封装（与 erasure-fs 同角色）。
  { module: 'main.cjs', fn: 'renameWithRetry' },
  // D4-4：Markdown 导出写盘原语（mkdir/write/rename 的薄封装）。
  // 按**函数**豁免而非整文件放行——main.cjs 是混合型文件，绝不能整文件豁免。
  // 写目标是用户通过原生对话框选择的外部目录，不是内核持久化路径。
  { module: 'main.cjs', fn: 'mdExportFs' },
  // D4-6：Canvas 导出写盘原语（.canvas 交换文件，同写用户选定的外部目录）。
  { module: 'main.cjs', fn: 'canvasExportFs' },
  // M5B closeout P0-3：Scene Worker 沙箱自证探针。runPermissionProbes 在隔离子进程内
  // 故意尝试越权写（目标为宿主下发的白名单外哨兵路径），预期被 permission model 阻断；
  // 它不是持久化路径，而是隔离边界的攻击性验证。按函数豁免（同文件其余写点仍照判）。
  { module: 'openmaic-worker-entry.cjs', fn: 'runPermissionProbes' },
  // M6A closeout P0-3：Pi Worker 沙箱自证探针。runPermissionProbe 与 M5B 同角色：
  // 在隔离子进程内故意尝试白名单外写（tmpdir 逃逸哨兵），预期被 permission model
  // 阻断（ERR_ACCESS_DENIED），是隔离边界的攻击性验证而非持久化路径。按函数豁免。
  { module: 'pi-worker-entry.cjs', fn: 'runPermissionProbe' },
  // M6B-1：Builder 一次性隔离副本的**目录/文件原语**。
  // 这些写点全部落在 os.tmpdir()/gp-builder-runs/<run_id> 这个专用临时根内，
  // 不写任何内核持久化路径（growth-data / 事件三层 / 擦除资产 / Evidence Vault），
  // 且运行结束由 cleanupIsolation 真实删除并复核目录消失。
  // 按「模块 + 函数名」逐行豁免：同文件其他位置的写点仍按业务写点判。
  { module: 'builder-isolation.cjs', fn: 'ensureBuilderRoot' },
  { module: 'builder-isolation.cjs', fn: 'copyTreeSafe' },
  { module: 'builder-isolation.cjs', fn: 'createIsolation' },
  { module: 'builder-tool-gateway.cjs', fn: 'applyPlanAtomically' },
  // M6B-3：Builder 运行记录 owner 的 fs 写点（tmpdir 记录域，非内核持久化路径）。
  { module: 'builder-run-records.cjs', fn: 'ensureRecordsDir' },
  { module: 'builder-run-records.cjs', fn: 'appendRecord' },
  // M6C Skill Evaluation Bench：评测宿主把候选制品冻结为 os.tmpdir() 内的一次性
  // 只读快照再交 --permission 沙箱执行（评测域，不落仓库、不碰内核持久化路径）。
  { module: 'skill-eval-host.cjs', fn: 'freezeCandidateArtifact' },
  // M6D 隔离技能仓准入：种子内容与合入写入都只落在 os.tmpdir()/gp-m6d-skill-repo-*
  // 独立 git 仓内（assertRepoDomain 强制 tmpdir 域包含性 + 拒 reparse point），
  // 宿主写权限永不落在主仓；同文件其余写点仍照判（N-6e8 覆盖）。
  { module: 'skill-repo-gate.cjs', fn: 'seedRepoFiles' },
  { module: 'skill-repo-gate.cjs', fn: 'writeMergedArtifact' },
  // M6D 正片单技能受控进化：受控规则生成的候选/基线制品只落到 os.tmpdir() 的
  // 内容寻址文件，供 M6C 正式入口按路径评测（评测域，不落仓库、不碰内核
  // 持久化路径）。同文件其余写点仍照判（N-6e8 覆盖）。
  { module: 'skill-evolution-loop.cjs', fn: 'writeCandidateArtifact' },
  // P11 外部 Skill 取回件物化：未安装的取回字节**不得**进 growth-data（否则「装了没有」
  // 会有两个真相），但评测沙箱要求真实文件 + 只读授权，所以物化到
  // os.tmpdir()/gp-p11-candidate-* 并在 finally 里 dispose 删除。
  // 同文件其余写点仍照判（N-6e8 覆盖）。
  { module: 'external-skill-intake.cjs', fn: 'materializeCandidate' },
  // P5：能力证据集导出写盘原语（与 mdExportFs / canvasExportFs 同角色）。
  // 写目标是用户通过原生对话框选择的**外部 .md 文件**，不是内核持久化路径；
  // 按函数豁免，同文件其余写点仍照判。
  { module: 'main.cjs', fn: 'evidenceExportFs' },
  // B 包：备份导出/恢复写盘原语。写目标只有两类——用户通过原生对话框选定的外部
  // .json 备份文件，以及 userData 下的待恢复暂存/整目录落位（只在冷启动、任何
  // 存储会话求值之前执行）。恢复前必须通过 schema + 逐文件 sha256 校验，运行期
  // 没有任何写 growth-data 的调用点；按函数豁免，同文件其余写点仍照判。
  { module: 'main.cjs', fn: 'backupFs' },
  // TimeRing MCP：MCP 配对凭据的唯一读写删原语。写目标只有
  // userData/gp-mcp-pairing.json，内容为 safeStorage 加密后的令牌密文（无明文），
  // 不写 growth-data、不写日志、不进模型上下文；按函数豁免，同文件其余写点仍照判。
  { module: 'main.cjs', fn: 'mcpPairingFs' },
]);

/**
 * **已移除：文件头标记整文件豁免**（hardening-3 修复判 P0-3）。
 *
 * 旧实现允许任意生产文件在前 20 行写 `// @persistence-group: browser_storage`，
 * 该文件全部 localStorage/IndexedDB 写即从裸写门消失。复判实证：
 * 只要加一行注释，`apps/web/src/evil.ts` 里的 `localStorage.setItem` 就被放行。
 * 那是**未证明的旁路**，不是"已擦除覆盖"——已删除。
 *
 * 替代口径（用户已裁决）：**证明范围限定**。
 *   N-6 清单只覆盖 file/triple-authoritative 生产路径（`electron/`、`packages/`），
 *   `apps/web`（Browser 后端）**不进入该清单**；Browser 后端由既有的
 *   hardDelete 禁入门保证永不作为执行后端。范围在清单 `scope` 字段中显式记录。
 *
 * 保留本常量仅为让"标记已不再生效"这一事实可被专项断言（防有人重新引入）。
 */
const GROUP_EXEMPTION_MARKER_DEPRECATED = /^\/\/\s*@persistence-group:/;

/** @deprecated hardening-3 起恒返回 false：文件头标记不再豁免任何写点 */
function hasGroupExemption(_source) {
  return false;
}

/**
 * 计算文件中每个裸写行号是否位于**登记的原语封装函数体内**。
 *
 * 简化实现（够用且不猜）：从 `function <name>(` 或 `const <name> = (` 起点，
 * 按大括号配平找到函数结束行；落在此区间内的裸写行即豁免。
 *
 * @param {string} source
 * @param {string} moduleName 文件 basename
 * @returns {Set<number>} 被豁免的行号集合
 */
function primitiveWrapperLines(source, moduleName) {
  const exempt = new Set();
  const wrappers = PRIMITIVE_WRAPPERS.filter((w) => w.module === moduleName);
  if (wrappers.length === 0) return exempt;
  const lines = String(source).split('\n');
  for (const w of wrappers) {
    const startRe = new RegExp('(?:function\\s+' + w.fn + '\\s*\\(|(?:const|let|var)\\s+' + w.fn + '\\s*=\\s*(?:function\\s*)?\\()');
    for (let i = 0; i < lines.length; i += 1) {
      if (!startRe.test(lines[i])) continue;
      // 从该行起配平大括号
      let depth = 0;
      let started = false;
      for (let j = i; j < lines.length; j += 1) {
        for (const ch of lines[j]) {
          if (ch === '{') { depth += 1; started = true; }
          else if (ch === '}') depth -= 1;
        }
        if (started && depth <= 0) {
          for (let k = i; k <= j; k += 1) exempt.add(k + 1);
          break;
        }
      }
      break; // 只取第一个定义（原语封装不应重名）
    }
  }
  return exempt;
}

/* --------------------------- 2. 门绕过检测 --------------------------- */

/**
 * 检测给定源码中是否存在**绕过门的裸写调用**。
 *
 * 判据：出现任一裸写形态，且该文件既不在 BARE_WRITE_ALLOWED_MODULES 白名单，
 * 也不带 `browser_storage` 组级豁免标记。
 *
 * @param {string} source
 * @param {string} label 文件标签（用于白名单比对，取 basename）
 * @returns {{ bare: Array<{id,line,text}>, exempted: boolean }}
 */
function findBareWrites(source, label) {
  const bare = [];
  const base = path.basename(String(label || ''));
  if (BARE_WRITE_ALLOWED_MODULES.includes(base)) return { bare, exempted: true };
  // hardening-3：**不再有文件头标记豁免**（P0-3）。只有模块级原语库与逐行原语豁免。
  const lines = String(source).split('\n');
  const primitiveLines = primitiveWrapperLines(source, base);
  for (let i = 0; i < lines.length; i += 1) {
    // 逐行原语豁免：位于登记的原语封装函数体内的调用不算绕过
    if (primitiveLines.has(i + 1)) continue;
    for (const { id, re } of BARE_WRITE_PATTERNS) {
      if (re.test(lines[i])) bare.push({ id, line: i + 1, text: lines[i].trim().slice(0, 160) });
    }
  }
  return { bare, exempted: false };
}

/**
 * 分类判定：**所有生产单元都不得有绕过门的裸写**。
 *
 * hardening-3：已删除"文件头标记整文件豁免"（P0-3）。扫描范围由调用方限定
 * （清单生成器只扫 electron/ 与 packages/，apps/web 不入清单）。
 *
 * @param {Array<{source:string, label:string}>} units
 * @returns {{ ok:boolean, violations:Array, stats:object }}
 */
function classifySources(units) {
  const violations = [];
  let scanned = 0;
  for (const unit of units) {
    scanned += 1;
    const res = findBareWrites(unit.source, unit.label);
    for (const b of res.bare) violations.push({ label: unit.label, ...b });
  }
  return {
    ok: violations.length === 0,
    violations,
    stats: {
      units: scanned,
      bareWriteViolations: violations.length,
    },
  };
}

module.exports = {
  BARE_WRITE_PATTERNS,
  BARE_WRITE_ALLOWED_MODULES,
  PRIMITIVE_WRAPPERS,
  GROUP_EXEMPTION_MARKER_DEPRECATED,
  findBareWrites,
  hasGroupExemption,
  primitiveWrapperLines,
  classifySources,
};
