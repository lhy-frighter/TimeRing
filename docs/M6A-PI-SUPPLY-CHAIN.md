# M6A · Pi AgentRuntime 供应链事实卡（P0）

- **核验日期**：2026-11-19（Asia/Shanghai）
- **核验人**：执行 Agent（Little Code Sauce），依据 M6A 开工卡第三节要求逐项执行
- **结论**：✅ 全部核验通过，未触发任何停线条件；允许进入精确版本安装与 A1 适配器实现

## 1. 锁定对象

| 项 | 值 |
|---|---|
| npm 包 | `@earendil-works/pi-agent-core` |
| 精确版本 | **1.5.2**（npm `latest` tag；发布于 2026-11-10 前后，64 个版本中的最新） |
| 官方仓库 | `github.com/earendil-works/pi`（monorepo，`packages/agent`） |
| 锁定 tag | **`v1.5.2`** |
| 锁定 commit SHA | **`b4afdddf44e059c67ccf5097e5317d913521b470`** |
| 版本↔源码映射证明 | tag `v1.5.2` 与 `main` 的 `packages/agent/package.json` 为**同一 git blob** `82a42a4074d59cb2016248842c63836cea1ad318`，`"version": "1.5.2"` 与 npm `1.5.2` 一致；npm 发布由 GitHub Actions OIDC 可信发布（`trustedPublisher.id=github`），registry 提供 SLSA `provenance/v1` attestation |
| 安装口径 | `npm install --save-exact --ignore-scripts`（禁止 `^`/`~`/`latest`） |

## 2. tarball 完整性（npm pack --ignore-scripts + registry 直链双源核验）

| 包 | registry dist.integrity（SHA-512, base64） | tarball SHA-256（hex） | 字节数 | integrity_match |
|---|---|---|---|---|
| `pi-agent-core@1.5.2` | `sha512-ie5mejS7mGfXt//9As7i3LfxVXdktZvF1JP4EQsUXTp4mU437h23MNGx7wXZ5VYs3YiG/Qnj3e7OZ2HC069OMw==` | `ae1ffb2b628f191e708fbbefc6f6639de75d9da46ef23eed5fb7aebcb1a4b66d` | 63,177 | ✅（npm pack 与 registry 直链逐字节相同） |
| `pi-ai@1.5.2`（传递依赖） | `sha512-2tWPSnV3qzfiDIY3aWluBag3vC++Vs+VsXt/UquSU5onPMohPih72FUhIhaqmDdMYubOgB3Byl9uF4Vk40JLvQ==` | `d5715efa834c23bfdf10a042b49df4ee169cc99000bf16d7998fab2d533b45f8` | 888,452 | ✅ |
| `pi-schema@1.5.2`（传递依赖） | `sha512-hJoyCXWUhsSrXY5wJo2Q4kHXUsR51pNhkJHAMkWRwVMLDRtMDPkKNaa+JlVRVqTw1hjdSxcVVaFLSDbKlaTXEQ==` | `5f351297ff74bec1ed4c6a974475ae41f194e023c14f0cf61a427e4fa17cf76a` | 145,231 | ✅ |

- shasum：agent-core `c353fdcb19645ad22a32c830b92a1e9f3ff20951`；pi-ai `448dd234fdea6e09c3e2b39e2960c008a4b83728`；pi-schema `89b1aacfdb9023177026a3d7796d399fff840f31`
- tarball URL：`https://registry.npmjs.org/@earendil-works/pi-agent-core/-/pi-agent-core-1.5.2.tgz`（另两个同构）
- 验证方法：`npm pack --ignore-scripts <pkg>@1.5.2` 下载 → Node `crypto` 对文件计算 SHA-512(base64)/SHA-256(hex) → 与 registry `dist.integrity` 比对；另用 `fetch()` 直连 registry URL 再验一次（status 200，字节一致）

## 3. 许可证与作者

- 三个包均为 **MIT**；agent-core/pi-ai 作者 Mario Zechner（badlogic），maintainers：mitsuhiko、badlogic、rwachtler
- pi-ai 传递依赖的许可证清单在精确安装后随 SBOM 一并记录（openai / @anthropic-ai/sdk / @google/genai / @aws-sdk/client-bedrock-runtime 等均为各上游许可，安装时用 `--ignore-scripts`，不执行任何包脚本）

## 4. 依赖树（top-level 实测）

- `pi-agent-core@1.5.2` → `@earendil-works/pi-ai@1.5.2`（精确）、`@earendil-works/pi-schema@1.5.2`（精确）
- `pi-ai@1.5.2` → `openai@7.19.0`、`@anthropic-ai/sdk@0.129.0`、`@google/genai@2.21.0`、`@aws-sdk/client-bedrock-runtime@3.1127.0`、`@smithy/node-http-handler@4.12.1`、`http-proxy-agent@9.1.0`、`https-proxy-agent@9.1.0`、`partial-json@0.1.7`、`@earendil-works/pi-schema@1.5.2`、`@earendil-works/pi-telemetry@1.5.2`
- `pi-schema@1.5.2` → 无运行时依赖（仅 devDeps）
- 说明：SDK 依赖仅为满足 npm 树完整性而安装；M6A Worker 使用**确定性 ModelGateway 双**注入 `streamFn`，不 import、不执行任何真实 provider SDK，不配置任何 provider

## 5. 引擎与模块形态

- `engines.node`: **>=22.19.0**（三个包一致）；`type: module`（纯 ESM）；exports：`.` → `dist/index.js` + `dist/index.d.ts`（另暴露 `./package.json`；pi-ai 另有 `./providers/*` 等子路径，本 PoC 不使用）
- 本机引擎事实：standalone **Node v24.20.0**（`C:\Program Files\nodejs\node.exe`，满足要求）+ npm 11.19.0；Electron 41.7.1 内置 Node 另行探测。**不得**把 `process.execPath`（可能指向 electron.exe）冒充 Node——Worker Host 启动前用真实 Node 路径做 `process.version` 探测，不满足返回 `ERR_AGENT_RUNTIME_NODE_UNSUPPORTED`
- 仓库根 `engines.node: >=18` 保持不变（不盲目抬升整个应用的 engine）

## 6. 生命周期脚本审计

- 三个包的 `scripts` 仅有 `build` / `test` / `clean` / `prepublishOnly`（及 pi-ai 的模型目录生成脚本）——**均无 `install`/`postinstall`/`preinstall`**；安装一律 `--ignore-scripts`，若未来发现任何包要求执行生命周期脚本，立即停线报告

## 7. 网络隔离口径（如实声明）

- Node 24 Permission Model 可控权限：文件、子进程、Worker、addon 等；**网络不在其受控权限清单中**。因此 M6A 的网络隔离是**入口层能力拆除**（入口即拆除 `net/tls/http/https/dgram/fetch/WebSocket` 等模块与全局构造器），**不是 OS 级网络沙箱**——所有对外表述与 Receipt 均按此口径，不得写成"OS 级断网"

## 8. 与 M6A 架构的接口要点（来自 1.5.2 实测 API）

- `Agent` 类：`prompt()/continue()/abort()/waitForIdle()/subscribe()/steer()/followUp()/reset()`；`state.{model,tools,messages,thinkingLevel}`
- 事件流：`agent_start / turn_start / message_start|update|end / tool_execution_start|update|end / turn_end / agent_end` → 映射为供应商无关事件
- 工具门：`beforeToolCall` 可 `block`（fail-closed 工具策略的挂点）；`afterToolCall` 可改写结果
- 模型接入：`streamFn` 由宿主注入 → 即 ModelGateway 桥；Worker 永不持有 API Key
- 无 checkpoint/resume API；`continue()` 不得包装成 resume（能力分级照实写 hook/unsupported）

## 9. 遗留核验（安装时收口）——A1 已全部收口（2026-11-20）

- [x] `npm install --save-exact --ignore-scripts @earendil-works/pi-agent-core@1.5.2` 后记录真实依赖树（npm ls）、SBOM/许可证汇总、node_modules 包体增量
  - 实测：`npm ls` 在 workspaces 根对子包不返回子树（返回根 manifest），改由 `package-lock.json` BFS 闭包推导；`pi-agent-core` 依赖子树共 **86 包 / 65.9MB / 10941 文件**，逐包 license 已核（MIT / Apache-2.0 / ISC / BSD 系），无生命周期脚本。结果固化于 `electron/vendor/pi-agent-engine-manifest.json`（含 pinned 版本/commit/integrity/tarball sha256 与子树清单）。
- [x] Electron 内置 Node 版本探测值写入 engine manifest
  - 实测：standalone Node **v24.20.0**（`C:\Program Files\nodejs\node.exe`，满足 >=22.19.0）；Electron 41 以 `ELECTRON_RUN_AS_NODE=1 -p process.version` 探测得内置 Node **v24.15.0**（同样满足门槛）。两值均已写入 manifest 的 `standalone_node` / `electron_node` 字段；Worker Host 启动前仍会实时复探，不满足即 `ERR_AGENT_RUNTIME_NODE_UNSUPPORTED`。
- [x] Pi ReferenceCard 更新（版本/commit/integrity 随附），旧版本信息仅作历史
  - `docs/references/architecture/06-Pi-Agent-Harness参照.md` 已补 A1 锁定信息（1.5.2 / v1.5.2 / b4afdddf… / sha512 integrity / m6a-adapter-v1；closeout 后升版 **m6a-adapter-v2**），原 v0.75.5 / 26f1e00 观察记录降级为历史注记。
