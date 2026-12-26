/**
 * 把主进程需要的内核子集打成单个 CJS：electron/vendor/kernel-main.cjs
 * 用法：node scripts/build-kernel-main.cjs [--out <path>]
 *
 * 防漂移纪律（M3·D1 加固）：
 * - 产物**提交入库**（Electron 运行时即取，无需先构建）；
 * - 校验脚本 scripts/verify-kernel-main.cjs 会重建到临时文件并与入库产物逐字节比对，必须零 diff；
 * - 关闭 sourcemap，避免把本机绝对路径写进产物；
 * - banner 声明来源入口、构建器与许可证；并写 manifest（来源文件 SHA-256、esbuild 版本）。
 */
const esbuild = require('esbuild');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const root = path.resolve(__dirname, '..');
const outArgIdx = process.argv.indexOf('--out');
const outfile =
  outArgIdx >= 0 ? process.argv[outArgIdx + 1] : path.join(root, 'electron/vendor/kernel-main.cjs');

const entry = path.join(root, 'scripts/kernel-main-entry.ts');
const esbuildVersion = require('esbuild/package.json').version;

// 来源文件（entry 及其直接内核依赖），用于 manifest 指纹
const sources = [
  'scripts/kernel-main-entry.ts',
  'packages/kernel/src/storage/json-file-storage.ts',
  'packages/kernel/src/storage/errors.ts',
  'packages/kernel/src/storage/receipt.ts',
  'packages/kernel/src/storage/idempotency-gc.ts',
  'packages/kernel/src/storage/adapter.ts',
  'packages/kernel/src/schema/events.ts',
  'packages/kernel/src/schema/governance.ts',
  'packages/kernel/src/schema/common.ts',
  'packages/kernel/src/schema/objects.ts',
  'packages/kernel/src/schema/domain-commands.ts',
  'packages/kernel/src/schema/domain-conversation.ts',
  // M4 纠偏片：问题主干纯构造工厂（entry 可达，纳入指纹）
  'packages/kernel/src/schema/domain-question.ts',
  // P4/P10：问题枝条第二段能力（材料出处/判断版本链/按记录顺序回看）（entry 可达，纳入指纹）
  'packages/kernel/src/schema/domain-question-branch.ts',
  // M4 步 2：持久化来源证据与授权的领域构造器（entry 可达，纳入指纹）
  'packages/kernel/src/schema/domain-source.ts',
  // M4 步 3：本周闭环（锚点/计划草案/方向假设/个人模型候选与版本链）领域构造器
  'packages/kernel/src/schema/domain-weekly.ts',
  // M4 步 4A：知识枝条（K1 候选/K2 集合/K3 知识单元/K4 实践）领域构造器与擦除级联
  'packages/kernel/src/schema/domain-knowledge.ts',
  'packages/kernel/src/schema/domain-context.ts',
  // M5D：场景行动草稿原子晋升（citation document + Action，entry 可达，纳入指纹）
  'packages/kernel/src/schema/domain-scene.ts',
  'packages/kernel/src/schema/domain-erasure.ts',
  'packages/kernel/src/schema/domain-migration.ts',
  'packages/kernel/src/schema/domains.ts',
  'packages/kernel/src/schema/objects.ts',
  'packages/kernel/src/schema/common.ts',
  // D3a-0/1：事件三层、严格 payload Schema、候选权威桶、治理投影（entry 可达，纳入指纹）
  'packages/kernel/src/schema/event-layers.ts',
  'packages/kernel/src/schema/event-registry.ts',
  'packages/kernel/src/schema/event-payload-schemas.ts',
  'packages/kernel/src/schema/proposal-record.ts',
  'packages/kernel/src/services/governance-projection.ts',
  // D3a-2：Kernel 导出/导入 v4（entry 可达，纳入指纹；MemoryStorage 刻意不入主进程产物）
  'packages/kernel/src/kernel.ts',
  'packages/kernel/src/services/index.ts',
  'packages/kernel/src/services/confirmation-gate.ts',
  'packages/kernel/src/services/context-assembler.ts',
  'packages/kernel/src/services/document-parser.ts',
  'packages/kernel/src/services/gap-taxonomy.ts',
  'packages/kernel/src/services/reminder-state.ts',
  'packages/kernel/src/services/rule-engine.ts',
  'packages/kernel/src/services/state-machine.ts',
  'packages/kernel/src/services/view-generator.ts',
  // D3b-6-0 hard_delete 能力报告纯函数层（entry 可达，纳入指纹）
  'packages/kernel/src/schema/erasure-hard-delete-capability.ts',
  // M4 首片：课程大纲候选纯函数层（entry 可达，纳入指纹）
  'packages/kernel/src/services/syllabus-candidates.ts',
  // M4 学习闭环：ICS 只读解析纯函数层（entry 可达，纳入指纹）
  'packages/kernel/src/services/ics-calendar.ts',
  // M4 来源闭环步 1.2：来源原文知识点只读投影（entry 可达，纳入指纹）
  'packages/kernel/src/services/source-knowledge.ts',
  // M4 步 2：只读 SourceAdapter 最小契约（entry 可达，纳入指纹）
  'packages/kernel/src/services/source-adapter.ts',
  // P12 / 2A：场景级来源授权复核与上下文摘要（entry 可达，纳入指纹）
  'packages/kernel/src/services/scene-source-context.ts',
  // P13：场景级个人认识（model）授权复核与上下文摘要（entry 可达，纳入指纹）
  'packages/kernel/src/services/scene-model-context.ts',
  // P13：个人认识版本链视图（成长页展示当前认识/范围/证据/历史，纯函数，entry 可达）
  'packages/kernel/src/services/model-history.ts',
  // M4 Step 4B锛氬叧绯诲�欓€?/ 鏈轰細瑙嗗浘 / 鏈€灏忔儏澧冭崏妗堬紙绾搴忓嚱鏁帮紝entry 鍙精杈撳嚭锛?
  'packages/kernel/src/services/knowledge-relations.ts',
  'packages/kernel/src/services/knowledge-opportunities.ts',
  'packages/kernel/src/services/knowledge-context-compiler.ts',
  // M4 Step 4C：Context Package 交接边界（版本化 Schema + 有界预览编译）。
  'packages/kernel/src/services/context-package-compiler.ts',
  // M5B：场景协议四件套 + 候选/Worker 输出投影（可信 Scene Broker / 票据 / 收据）。
  'packages/kernel/src/services/scene-protocol.ts',
  // M5B：能力注册中心（场景运行前的事实卡登记与合同预检）。
  'packages/kernel/src/services/capability-registry.ts',
  // M6B-3：Builder 运行记录契约（确定性 record_id + 阶段枚举 + owner view 投影，entry 可达，纳入指纹）。
  'packages/kernel/src/services/builder-run-record.ts',
  // M6C：Skill Evaluation Bench 契约（候选冻结信封 + 评测报告 + 裁决合成，entry 可达，纳入指纹）。
  'packages/kernel/src/services/skill-eval-contract.ts',
  // V5：对话→工作台来源身份；entry 可达，纳入来源指纹
  'packages/kernel/src/schema/workbench-session.ts',
  // P2-2: long-term scene instance + run summary state machine (entry reachable, fingerprinted)
  'packages/kernel/src/schema/scene-instance.ts',
  // P11（2B）：外部 Skill 接入——安装记录与相位状态机（entry 可达，纳入指纹）
  'packages/kernel/src/schema/external-skill.ts',
  // P5：能力证据集——Schema + 活体判定 + Markdown 渲染（entry 可达，纳入指纹）
  'packages/kernel/src/schema/capability-evidence.ts',
  // P8：跨场景多视角汇总——视角卡快照 + 活体重算 + 张力并列（entry 可达，纳入指纹）
  'packages/kernel/src/schema/scene-synthesis.ts',
];

function sha256OfFile(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
}

/**
 * D1（干净克隆可构建）：esbuild 会为每个被捆绑的模块写一行来源注释，形如
 *   // packages/kernel/node_modules/.pnpm/zod@3.25.76/node_modules/zod/v3/external.js
 * 该路径取决于**本机安装布局**（pnpm 的 .pnpm 虚拟目录 / npm 的扁平 node_modules），
 * 于是同一份源码在不同安装方式下产出的字节不同 —— 干净克隆 `npm ci` 后重建即与入库
 * 产物不一致（verify-kernel-main 逐字节比对失败），这是发布阻断项。
 *
 * 这里只规范**单行来源注释**（`// ` 开头且含 node_modules 的行）：
 *   - 反斜杠统一成正斜杠；
 *   - 去掉 node_modules 之前的一切前缀（含绝对路径 / 盘符 / 上层目录）；
 *   - 折叠 pnpm 的 `node_modules/.pnpm/<pkg>@<ver>/node_modules/` 为 `node_modules/`。
 * 折叠后两种安装布局产出同一行 `// node_modules/zod/v3/external.js`。
 * 代码本体（字符串字面量、正则、模板）一个字节都不动，避免改变语义。
 */
function normalizeModuleComments(code) {
  return code
    .split('\n')
    .map((line) => {
      if (!line.startsWith('// ') || line.indexOf('node_modules') < 0) return line;
      let p = line.slice(3).trim().replace(/\\/g, '/');
      const at = p.indexOf('node_modules/');
      if (at > 0) p = p.slice(at);
      p = p.replace(/node_modules\/\.pnpm\/[^/]+\/node_modules\//g, 'node_modules/');
      return '// ' + p;
    })
    .join('\n');
}

async function main() {
  // write:false —— 先在内存里拿到 bundle 文本，做安装布局无关化，再自己落盘。
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    sourcemap: false, // 不生成 sourcemap，避免把本机绝对路径写进产物
    logLevel: 'info',
    write: false,
    banner: {
      js:
        '/* 成长合伙人 主进程内核子集（生成物，请勿手改）\n' +
        ' * 入口: scripts/kernel-main-entry.ts\n' +
        ' * 构建: esbuild ' + esbuildVersion + ' (node/cjs)；重建命令: npm run build:kernel-main\n' +
        ' * 许可证: 见根目录 LICENSE。捆绑的 zod 遵循 MIT 许可（见 licenses/zod-MIT.txt）。\n' +
        ' */',
    },
  });

  // 落盘：规范来源注释后按 UTF-8 + LF 写入（换行策略见 .gitattributes 的 eol=lf）。
  const built = result.outputFiles && result.outputFiles[0];
  if (!built) throw new Error('esbuild 未返回产物（write:false 时 outputFiles 缺失）');
  const text = normalizeModuleComments(built.text);
  fs.writeFileSync(outfile, text, 'utf-8');
  const bytes = Buffer.byteLength(text, 'utf8');
  console.log('  ' + path.relative(root, outfile) + '  ' + (bytes / 1024 / 1024).toFixed(1) + 'mb');

  // 仅在正式产物旁写 manifest（临时重建不写）
  if (outArgIdx < 0) {
    const manifest = {
      artifact: 'electron/vendor/kernel-main.cjs',
      entry: 'scripts/kernel-main-entry.ts',
      builder: 'esbuild',
      builder_version: esbuildVersion,
      platform: 'node',
      format: 'cjs',
      sourcemap: false,
      sources: Object.fromEntries(sources.map((s) => [s, sha256OfFile(s)])),
    };
    fs.writeFileSync(
      path.join(root, 'electron/vendor/kernel-main.manifest.json'),
      JSON.stringify(manifest, null, 2) + '\n',
      'utf-8',
    );
  }
  return result;
}

main().then(() => process.exit(0)).catch((e) => {
  console.error(e);
  process.exit(1);
});
