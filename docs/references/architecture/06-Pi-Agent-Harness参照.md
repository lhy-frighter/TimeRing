# 参考卡 06 · Pi Agent（earendil-works/pi）Harness 参照

> 取证时间：2026-09-02。用途：为决策日志 0015（Harness Port 与候选排序）提供经原文核实的事实底稿。
> 所有事实均来自仓库原文（README / packages/agent/README / coding-agent containerization 文档），观察时最新 release v0.75.5（2026-05-23）、main HEAD 26f1e00（2026-05-27）。
> 许可证：**MIT**（允许复用/修改/分发，复用实质代码须保留版权与许可声明）。
> 原 `badlogic/pi-mono` 已迁移更名为 `earendil-works/pi`，npm scope 为 `@earendil-works/*`，锁版本与调研以新仓库为准。

## 〇、M6A A1 锁定信息（2026-11-20 随 A1 落地更新）

| 项 | 值 |
| --- | --- |
| 锁定包 | `@earendil-works/pi-agent-core@1.5.2`（`--save-exact`，npm latest） |
| 上游 tag / commit | `v1.5.2` / `b4afdddf44e059c67ccf5097e5317d913521b470` |
| 完整性 | `sha512-ie5mejS7mGfXt//9As7i3LfxVXdktZvF1JP4EQsUXTp4mU437h23MNGx7wXZ5VYs3YiG/Qnj3e7OZ2HC069OMw==`（tarball sha256 `ae1ffb2b…`，全量见 `electron/vendor/pi-agent-engine-manifest.json` 与 kernel `AGENT_RUNTIME_PINNED`） |
| 适配器 | `m6a-adapter-v2`（closeout 升版：kernel 请求强制 `tool_allowlist`、引擎逐文件 SHA-256 验真、取消 PID 级收敛、错误/清理状态保真；Worker 进程内运行；`streamFn` 由宿主注入确定性 ModelGateway 双；`beforeToolCall` 落授权八要素门；Node `--permission` + 入口层拆网三重隔离） |
| 运行门槛 | Node `>=22.19.0`（实测 standalone v24.20.0 / Electron 41 内置 v24.15.0 均满足） |

> 本节以上信息为**当前生效**的锁定事实；下文 v0.75.5 / 26f1e00 等为 2026-09-02 取证时点的历史观察，仅作调研过程记录，不构成当前版本依据。

## 〇-2、M6A A2 落地注记（2026-11-20 随 A2 落地更新）

- **Worker 双模协议**：`pi-worker-entry.cjs` 按 stdin 首行判别——A1 legacy 单帧（确定性内置双）或 A2 brokered duplex（`init` 帧 → `model_request`/`model_response` 帧泵，`pi-worker-protocol.cjs` 定义帧 Schema 与 fail-closed 读取器）。
- **父进程模型桥**：`pi-model-bridge.cjs` 提供确定性双（三轮脚本：合法候选→越权探针→文本收束）与真实模式（`createGatewayModelBridge`，经注入的 invokeModel 只收发脱敏文本）。**API Key/endpoint/代理永留父进程，Worker 零凭据零网络。** P0-5：每次运行独立 AbortController，cancel/关窗同步 abort 父进程模型请求；迟到响应一律丢弃（`late_discarded`），不得进入 Worker。
- **Trusted AgentRun Broker**：`agent-run-broker.cjs` 主进程唯一编排——权威重算 Context Package、**四重 CAS**（generation/commitment/delivered_ids/**投影承诺**，P0-1：`expected_projection_commitment` 绑定知识正文，正文变即 `ERR_AGENT_PROJECTION_STALE`）、Capability Registry 预检（`pi-deliberation-runtime`）、一次性运行票据、A1 冻结 harness 执行、候选九检准入（恒 pending，`accepted=0`；终局复读 generation，权威变化整批作废）。renderer 只能提交选择意图（purpose/anchor/selected_ids/expected_*），走私的白名单/模型路由一律忽略。
- **取消与回执实证**（P0-2/P0-3）：`AgentRunStart` 立即返回 `running`，`AgentRunStatus(run_id)` 轮询至终态；UI 运行期可「立即取消」，取消传播到 Worker（SIGKILL+看门狗）与父进程模型桥；回执的 worker_pid/temp_dir_cleaned/engine/权限消费只采信宿主验真证据，未知写 null/false，不签理想值。
- **IPC 命令**：`AgentRunStart/AgentRunStatus/AgentRunCancel`（`RENDERER_DOMAIN_COMMANDS` 白名单内）；UI 入口=知识工作台「受控思辨（实验）」；窗口/webContents 销毁自动接 `closeWindow`。
- **真实模型口径（P1-2）**：父进程 ModelGateway 桥**协议已落地**；产品默认仍使用**确定性双**，真实 provider **尚未开放**——不得表述为真实模型产品链已可用。
- **FINAL closeout 增补（2026-11-20，m02422 裁决卡）**：①投影区分 **requested_ids / projected_ids**——blocked 对象与 `knowledge_collection` 容器不产生投影条目，票据 `delivered_ids`、Worker 来源门、候选来源子集与 Receipt `delivered_count` 一律以 **projected_ids** 为唯一依据；②终验读取失败 **fail-closed**——`getGeneration()`/`getObject()` 在终验抛错时整批候选判 `authority_unavailable`、运行 `failed`（`ERR_AGENT_AUTHORITY_UNAVAILABLE`），回执照常生成、窗口槽释放，绝不把存储不可读解释为"没有变化"；③预览接口投影构建失败返回 `ERR_AGENT_PROJECTION_UNAVAILABLE`，不再以 `agent_projection:null` 伪装成功；④Receipt 增 `engine_verified`——仅当宿主验真证据在场才为 `true`，否则 pinned 常量只代表"计划使用的引擎"。
- **零投影边界（2026-11-20，m02685 裁决）**：Worker 来源门与确定性桥的权限判据是「**是否存在 projection**」，**不是** `entries.length`——`projection` 存在但 `entries=[]`（锚点为 `knowledge_collection`、或全部选择超预算）时权限集必须为**空**，任何回退到 `anchor ∪ selected_items` 的做法都会把容器/blocked 对象重新授权，等于绕过执行前授权门（Broker 事后拒绝候选无法补救）。只有 **A1 legacy 请求完全无 projection 字段**才允许旧口径回退。投影 DTO 内 `requested_ids`（原始请求集，CAS 口径）与 `delivered_ids`（= `entries[].object_id`，实际送达）显式分离，`projection_commitment` 覆盖两者。
- **验证门**（closeout 终态）：`scripts/verify-m6a-a2-broker.cjs`（**129 断言**：静态门 17/桥与协议滥用/票据/CAS·能力门·决定性反例/准入·收敛·回执实证，含零投影边界双反例 E34/E34b/E35/E35b）+ `scripts/verify-m6a-a2-electron.cjs`（真机 **33 断言**，含慢桥 UI 真点取消全链）；A1 冻结面回归 `verify-m6a-pi-adapter.cjs` **80 断言**保持 PASS；全量 vitest 98 文件/1764 测试与全仓 `npm run build` 均绿。

## 一、它是什么（一句话）

一个 **TypeScript 单仓库（monorepo）形态的 Agent Harness**：把"多模型调用 + 工具调用循环 + 状态/事件流"做成可嵌入的库，而不是一套必须整体采用的成品 Agent 产品。这是它与 Hermes（Python、自带记忆/网关/定时/多平台的完整平台）最根本的区别。

## 二、包结构（与本项目相关的四个核心包；monorepo 另有 telemetry 等包，不穷举）

> star/tag 等会随时间变化、不构成架构适配依据，仅作 2026-09-02 抓取快照：观察时最新 release v0.75.5。

| 包 | 职责 | 对本产品的相关度 |
| --- | --- | --- |
| `@earendil-works/pi-ai` | 统一多提供商 LLM API（OpenAI/Anthropic/Google…），`createModels/setProvider/getModel/streamSimple` | 中：未来或作为 ModelGateway 的一个可替换后端，但**不替代**现有 ModelGateway 的 preview/审计/privacy 包装 |
| `@earendil-works/pi-agent-core` | 有状态 Agent：工具执行循环 + 事件流，构建于 pi-ai 之上 | **高：首选只取这一层做 Harness 候选** |
| `@earendil-works/pi-coding-agent` | 完整交互式编码 Agent CLI、会话、扩展/Skills、SDK | 中：未来 Builder Worker 的候选执行器，**不整体内嵌** |
| `@earendil-works/pi-tui` | 终端差分渲染库 | 低：不需要（本产品 UI 是 Electron/React） |

## 三、pi-agent-core 经核实的关键机制（Harness Port 对接点）

1. **`Agent` 类可注入一切**：`initialState{systemPrompt,model,tools,messages}`、`streamFn`（模型可换）、`convertToLlm`（自定义消息→LLM 消息的过滤转换）、`transformContext`（每轮调用前裁剪/注入上下文）。→ 正好对应本产品"限定上下文包、不开放完整内核"：可在 transformContext/convertToLlm 处只放入经 Policy 裁剪的 Context Package。
2. **工具是自定义注册的 `AgentTool`**：`{name,label,description,parameters(Typebox schema),executionMode,execute(id,params,signal,onUpdate)}`；工具失败要求**抛错**而非返回错误文本。→ 本产品只注册包装过的受控工具（read_selected_source / search_authorized_knowledge / create_*_candidate 等），不注册它的内置 bash/write/edit。
3. **`beforeToolCall` 钩子（核心拦截点）**：在参数解析校验后、执行前运行，**可 block 并附 `terminate:true` 阻止执行**；`afterToolCall` 在结果落定前可改写/打审计标记（如 `audited:true`）或 terminate。→ 对标本产品"工具调用前拦截→授权判断/用户确认"。
4. **中止与排队（注意不是无损暂停/恢复）**：`agent.abort()` 取消当前运行；`steer()`（运行中插话改向）、`followUp()`（结束后排队）、`continue()`（从已有上下文继续，最后一条须为 user/toolResult）、`clearSteeringQueue/clearFollowUpQueue/clearAllQueues`；`shouldStopAfterTurn` 在一轮结束后优雅停轮（第二参数给 AbortSignal）。→ 对应 cancel / requestStopAfterStep；**Pi 没有"暂停任意在执行工具并冻结现场、随后无损恢复"的能力，abort+continue 不等于 pause/resume；检查点回放需本产品自研。**
5. **执行模式**：工具可 `parallel`（默认，预检串行、执行并发、结果按源顺序落账）或 `sequential`；任一工具标 sequential 则整批串行。→ 涉及写/有副作用的受控工具强制 sequential。
6. **事件流（回执来源）**：`agent.subscribe(event=>…)`，事件序列 agent_start/turn_start/message_*/tool_execution_start/update/end/turn_end/agent_end；`agent_end` 的订阅者会被 await（可在此落执行回执）；`waitForIdle()`。→ 对应 getExecutionReceipt 与"操作对用户可见"。
7. **低层 API**：`agentLoop/agentLoopContinue` 异步流，偏观察、不保证处理成为屏障；需要"消息处理作为工具预检屏障"时用 `Agent` 类。→ 本产品用 Agent 类，不用裸 loop。
8. **代理场景**：`streamProxy` 支持浏览器端把模型调用代理到后端。→ 与本产品"密钥只在 Electron 主进程、渲染层无明文"方向一致（模型流量走主进程代理）。

## 四、安全与隔离（最重要的限制，原文核实）

- **原文原话："Pi runs with all permissions by default"（默认拥有启动用户的全部权限）。Pi 自身不是文件/进程/网络/凭据的安全边界**；`beforeToolCall` 只是**逻辑审批**，不能替代操作系统级沙箱。扩展（extension）可运行任意代码，且扩展运行在 pi 进程所在处。
- 官方给的两条隔离路线：
  1. **整个 pi 进程放进隔离环境**：Plain Docker（API key 会进容器）/ NVIDIA OpenShell（策略受控沙箱，可把原始密钥留在沙箱外、经 inference.local 注入）。
  2. **主机跑 pi、把工具执行路由进隔离环境**：Gondolin 本地**Linux 微 VM**（扩展覆盖 read/write/edit/bash/grep/find/ls，主机 cwd 挂成 /workspace 写穿回主机）。
- **Windows 现实（对本产品关键）**：Gondolin 是 **Linux 微 VM，要求 Node ≥23.6 + QEMU**，无法在本产品的 Windows/Electron 上直接照搬。M5 PoC 的 OS 级隔离必须另行选型：Docker Desktop（依赖 WSL2/Hyper-V）、独立 worktree + 最小权限子进程、或 Windows 沙箱/虚拟机；**这是 M5 才解的开放风险，现在不假设可行**。
- **供应链姿态（值得本产品借鉴）**：直接依赖锁精确版本、`save-exact=true`、`min-release-age=2`（不装当天发布的包）、package-lock 为依赖真相、pre-commit 拦意外锁文件变更、发布 CLI 带 npm-shrinkwrap 钉死传递依赖、安装用 `--ignore-scripts`、定时 `npm audit` + 签名校验、生命周期脚本白名单。→ 本产品若在 M5 引入，照此办理：钉具体 tag/版本、`--ignore-scripts`、过依赖审计。

## 五、不采用的部分（第一步就排除）

pi-tui；自带人格/系统提示；默认会话目录；全局/项目扩展**自动发现与自动加载**（`~/.pi/agent/extensions`、项目 `.pi/extensions`、settings 指定的 npm/Git 包——扩展是任意代码、拥有宿主全部权限，关 bash/write/edit 不等于安全，须用显式 ResourceLoader）；默认开启的内置 bash/write/edit/read 等；从 Git/npm 直接装未经审核的扩展；把它的持久会话/记忆当成人的内核。Skills 在普通运行时只作说明文本，不带可执行脚本。

## 六、与 0012（Hermes）的关系——细化而非推翻

- 0012 的五条隔离不等式、授权八要素、M3 六项数据边界、M5 九条约束 PoC **全部继续生效**，对 Pi 同样适用。
- 变化的只是**候选定位与技术栈匹配度**：Pi(agent-core) 是更薄、TS 同栈、可嵌入的**首选 Harness/Agent-Core 候选**；Hermes 降为"外部完整 Agent Worker / 架构参考"；Codex 等作为可插拔 Builder 执行器。
- 人的内核、AI 控制面（Context Compiler / CandidateEnvelope / 上下文预算 / 模型路由 / 审计撤销）始终自研且在 Harness 之上。

## 七、来源

- 仓库总览：https://github.com/earendil-works/pi
- agent-core：https://github.com/earendil-works/pi/blob/main/packages/agent/README.md
- 隔离/容器：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/containerization.md
- 编码 Agent SDK：https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md（M5 Builder Worker 时再精读）
