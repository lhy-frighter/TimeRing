# 08 · OpenMAIC 互动学习能力参照（M5B 事实卡）

> 本文件是 M5B-1「OpenMAIC 互动学习室真实 PoC」的 P0 事实卡，全部字段来自 2026-11-17 对官方仓库的实机核验（GitHub API + 本地隔离克隆检查）。
> 运行期准入由 M5A `registerReferenceCard` + `CapabilityManifest` 强制：缺卡、commit SHA 漂移、许可不清均 fail-closed。

## 一、项目身份

| 项 | 值 |
| --- | --- |
| canonical URL | https://github.com/THU-MAIC/OpenMAIC |
| project_id | `openmaic` |
| pinned commit_sha | `2da5a456e4f0330fe0963fbd0da22869c6fb9870`（40 位，main 分支，2026-11-17 核验，v1.5.0-rc.3） |
| 主语言 | TypeScript（Next.js 16 / React 19 monorepo，pnpm workspace） |
| 运行时要求 | Node >= 22.19，pnpm >= 10；PostgreSQL 16 仅服务器模式需要（本片不使用） |
| 维护状态快照 | 活跃维护（43803 stars；发布 v1.5.0-rc.3） |

## 二、许可证边界

- **根许可证：MIT**（整仓默认）。
- 第三方/例外组件：`packages/mathml2omml` 为 **LGPL-3.0-or-later**；`packages/pptxgenjs` 为 MIT。两者均**不在**本片最小组件依赖闭包内，禁止吸收。
- 结论：MIT 允许隔离目录 vendored 使用；本片不复制任何 OpenMAIC 源码进产品仓库，运行时经环境变量指向仓外隔离目录。

## 三、实际运行形态

- 完整产品（`apps/`）是 Next.js 服务器应用，需要 PostgreSQL、AI SDK 密钥与网络——**不采用**。
- **本片最小组件：`packages/@openmaic/generation`**（纯 TypeScript、ESM、MIT）：
  - 入口：`dist/index.js`（构建后）；
  - 关键 API：`generateSceneOutlinesFromRequirements(requirements, pdfText, pdfImages, aiCall, options)`；
  - 模型依赖经 `aiCall(systemPrompt, userPrompt, images?) => Promise<string>` 注入——本片由主进程注入**确定性模型双**（卡片 §五明确允许），OpenMAIC 的提示词构建、JSON 解析、大纲富化、媒体去重等流水线代码真实执行；
  - workspace 依赖：`@openmaic/dsl`、`@openmaic/geometry`（同 MIT）；npm 依赖：jsonrepair、katex、nanoid、parse5、partial-json、es-module-lexer、postcss（均 MIT/ISC 级宽松许可）；
  - 无 AI SDK、无数据库、无遥测依赖。
- 构建：`pnpm install --filter @openmaic/generation...` + workspace 构建（`@openmaic/dsl` → `@openmaic/geometry` → `@openmaic/generation`）。
- 仓库 root `postinstall` 按序构建 workspace 包并执行 3 个本地 sync 脚本；**无联网 postinstall、无动态下载**。

## 四、运行依赖与权限

| 维度 | 事实 |
| --- | --- |
| 模型 | 需要文本生成能力 → 本片经 `aiCall` 注入确定性双（真实接线走 ModelGateway 代理，Worker 永远拿不到 Key） |
| 网络 | 最小组件不需要；Worker 环境变量剥离代理/密钥，网络默认关闭 |
| 账户/密钥 | 不需要 |
| Shell/容器/浏览器 | 不需要（playwright/puppeteer 下载已在安装期显式跳过） |
| 读取路径 | 仅 vendor 隔离目录内自身包文件（提示词模板相对包路径读取）+ 独立临时工作目录 |
| 写入路径 | 仅独立临时工作目录（用后清理） |
| postinstall/遥测 | root postinstall 为本地构建脚本；最小组件无遥测、无隐式联网 |
| 动态下载 | 无（安装期已固定） |

## 五、接入等级（L0–L6）

**L3 —— 隔离 vendored 依赖（本片）**：固定 commit、仓外隔离目录、独立子进程执行、最小环境变量、网络关闭、密钥不落地。
（L0 观摩 / L1 文档引用 / L2 片段借阅均不满足"真实执行"验收；L4+ 涉及更深集成，留后续里程碑评估。）

## 六、禁采清单（违反即 fail-closed）

- 自动长期记忆 / 学习者画像持久化；
- Persona 与多 Agent 权威替用户判断（Pi 导演循环、`lib/chat/pi/`、`lib/server/agent-runtime/`）；
- 自动目标、成长评分、人格判断；
- 完整服务器应用（`apps/`）、PostgreSQL、render-service；
- 任何运行时动态 clone / 动态下载 / 遥测上报。

## 七、本片适配层

- 适配器版本：`m5b-adapter-v1`；
- 执行形态：独立子进程（`process.execPath` + `ELECTRON_RUN_AS_NODE=1`），独立临时目录，最小环境变量；
- 输出：`SceneWorkerResult` → 主进程映射为至多 2 条 `CandidateEnvelope`（`learning_outline` + 可选 `action_step`），来源引用必须是 Context Package 显式选择子集；
- 事实卡与 Manifest 登记见 `packages/kernel/src/services/scene-protocol.ts`（`OPENMAIC_PROJECT_REFERENCE_CARD` / `OPENMAIC_CAPABILITY_MANIFEST`），由 M5A 注册中心在运行期强制核验。
