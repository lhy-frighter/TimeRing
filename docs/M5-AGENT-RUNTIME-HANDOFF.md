# M5 Agent Runtime 交接文档（M4 冻结产物）

本文档冻结 M4 → M5 的交接边界。它不是设计文档，而是约束清单：M5 的任何实现不得违反本文条目。M4 已在 Context Package 交接点封板，本文描述 M5 从哪里接手。

## 0. M4 交付了什么

M4 结束时，系统具备：

- 知识确认链（大纲 → 候选 → 确认 → 知识单元）；
- 来源证据与授权持久化（Evidence Vault 最小方案，v0.2）;
- 本周闭环纵切（行动 → 复盘 → 实践 → 知识回流）；
- 知识枝条（K0~K4：关系候选 / 机会视图 / 情境草案 / 实践证据）；
- **Context Package Preview**（`gp-context-package-v1`）：有界、可解释、带 `selection_commitment` 的交接边界。

M5 从 Context Package 开始，而不是从知识库开始。

## 1. 输入边界：Context Package 是唯一入口

- M5 AgentRuntime 的合法输入，只能是 `GetKnowledgeContextPackagePreview` 产生的 `ContextPackagePreview`（`version: 'gp-context-package-v1'`）经主进程解析后的内部结果；
- Context Package 的语义：`purpose`（deliberation / practice_planning / knowledge_review）、`anchor`、`generation`、`selected_items`（含 reason 与 provenance_ids）、`blocked_items`、`budget.max_items=12`、`selection_commitment`；
- `selection_commitment` 只绑定 version / purpose / anchor / generation / 所选 ID / 类型与顺序（canonical JSON 后 sha256），不含任何正文；M5 不得扩展其语义或引入第二种承诺格式；
- M5 不得绕过该 Schema 自行拼接"上下文"。任何 Agent 输入材料必须能回溯到一个用户显式选择过的 Context Package。

## 2. 禁止事项（硬边界）

- Harness 不得 query 全库：不得调用 `getAllObjects`、`GetKnowledgeWorkbenchSnapshot` 或任何全量对象读取来组装 Agent 上下文；
- Harness 不得直接写 kernel：所有落库必须走既有领域命令通道（CandidateEnvelope → 用户确认 → 领域命令），不得新增旁路写端口；
- Harness 不得直读 Evidence Vault 原文、document 正文、ICS 原始数据、授权凭据；需要引用时只能使用 Context Package 内的 `provenance_ids` 经主进程按需、按授权解析；
- 不允许扩展自动发现：M5 不得自动扫描文件系统、注册表、环境变量、网络服务或用户数据目录来"发现"可用能力；
- 默认无文件、网络、Shell、凭据权限：Agent 进程/端口默认 capability 为空，任何能力必须显式声明、显式授予、可审计、可撤销；
- abort 不得伪装成可无损 resume：中断就是中断，恢复必须重新走用户可见的流程，不得静默续跑或伪造连续性。

## 3. 输出边界：CandidateEnvelope

- Agent 的输出只能形成 **CandidateEnvelope**（候选：建议的新知识、行动、复盘、关系、实践草案等）；
- CandidateEnvelope 必须携带来源（对应 Context Package 的 anchor / selected_items 引用），不得出现无来源的"凭空断言"；
- 用户确认后才能进入领域命令；未经确认的候选永远只是候选，不得影响权威对象、generation 或事件账本；
- 主进程在消费 CandidateEnvelope 时必须重新做活体核验（对象仍存在、未擦除、类型正确），与现有 `AddKnowledgeUnitToCollection` 等命令的守卫一致。

## 4. 网关分离

M5 必须维持三网关分离，不得合并、不得互相持有：

- **ModelGateway**：唯一模型调用出口（现有 `electron/lib/model-gateway.cjs`）。Agent 的所有 LLM 调用经它，provider/model 解析、流式、审计集中在此；
- **ToolGateway**：工具执行出口。每个工具是显式注册的端口，带 capability 声明与调用审计；Agent 不得直接接触 Node API、fs、net、child_process；
- **AgentGateway**：编排出口。负责 Agent 会话生命周期（启动/暂停/终止/恢复）、Context Package 消费、CandidateEnvelope 产出；它调用 ModelGateway 与 ToolGateway，但 Model/Tool 网关不得反向依赖 Agent 网关。

渲染端只与 AgentGateway 的只读/控制接口交互，不得直连 ModelGateway 或 ToolGateway。

## 5. Pi Agent 的定位

- Pi Agent 只是 **M5A 首个候选实现**，不是冻结底座；
- M5A 的验收标准是"能否在上述边界内完成一次受控执行"，而不是"把 Pi 的架构变成系统架构"；
- Pi 相关依赖、端口、Skill 装配一律放在 M5A 切片内引入；M4 不得（也没有）安装任何 Pi 依赖；
- 若 Pi 不满足边界（例如要求直读全库或自带不可审计的网络能力），必须加适配层收敛到本文约束，否则更换候选。

## 6. 与 M4 冻结事实的对齐

- Context Package 编译器唯一权威在 kernel：`packages/kernel/src/services/context-package-compiler.ts`（`compileContextPackagePreview`，条目核验复用 `knowledge-context-compiler.ts` 的 `compileKnowledgeContext`）；
- 唯一 IPC 通道：`GetKnowledgeContextPackagePreview`（renderer 白名单只读命令，零写入、零模型调用、零 `context_input`）；
- 12 项上限：`CONTEXT_PACKAGE_MAX_ITEMS = 12`，超出进 `blocked_items`（`CONTEXT_DRAFT_LIMIT_EXCEEDED`），不静默省略；
- 失效语义：错型、inactive、已擦除对象一律进 `blocked_items`，不进 `selected_items`；擦除后同窗口重新预览即可观察（M4 E2E CP-10 已证明）；
- 零写入契约：预览前后 generation、ProposalRecord、对象、事件三层与全部存储文件逐字不变（M4 E2E CP-12a~d 已证明）；ModelGateway 调用次数为 0（CP-13 已证明）；
- renderer 伪造的 commitment/package 必须被忽略并重算（CP-14 已证明）——M5 的 AgentGateway 同样只信任主进程重算结果。

## 7. M5A 首切片建议范围（非本文冻结项，仅指路）

1. AgentGateway 最小骨架：加载一个 Context Package，构造受控执行会话；
2. Pi Agent 候选接入：仅 deliberation（深入思辨）一个 purpose 的 PoC，输出 CandidateEnvelope；
3. 能力默认关闭：无文件/网络/Shell/凭据，模型调用走 ModelGateway；
4. UI：只在用户显式发起时运行，展示"正在使用哪些材料（来自 Context Package）"，可中断，中断后不伪装恢复；
5. 验收：复用 M4 的零写入/零模型外溢证明模式，新增 Agent 会话的审计与中断证明。

## 8. 冻结声明

本文档冻结于 M4 总封板（Step 4C）。修改本文任何"禁止事项"或"边界"条目，视为里程碑级变更，需要新的用户裁决与新的交接版本，不得随实现顺手改动。

## 9. 勘误（2026-09-06 签认的 0016 v2.3 + 用户裁决 2026-11-17，优先于本文 §5/§7）

本文 §5「Pi Agent 的定位」与 §7「M5A 首切片建议范围」中「Pi = M5A 首个候选」的表述**作废**。按已签认的 `docs/MIGRATION-PLAN.md` 增补 v2.3（0016-D）与用户裁决：

- **M5A = 能力注册中心**（不是 Pi 接入片）；
- **Pi Harness PoC 后移至 M6A**（沿用 0015 十条与三重隔离，方法为 requestStopAfterStep / resumeFromCheckpoint / retryFromCheckpoint / cancel，不支持返 unsupported，不设虚假 pause/resume）；
- 供应商无关 **HarnessPort + Null/Fake 属于 M4** 交付项（`1e39489`/`f31b644` 已按「M4 HarnessPort + Null/Fake 契约收口」重新归类，见 `docs/M4-STATUS-CORRECTION.md`）；M4E 静态场景原型完成后 M4 才正式 COMPLETE；
- 正确路线：M5A 能力注册中心 → M5B OpenMAIC 学习场景 PoC → M5C World Monitor 世界舱 PoC → M5D 跨场景纵贯 → M6A Pi AgentRuntime 安全边界 PoC。

本文其余边界条款（Context Package 唯一入口、禁止事项、CandidateEnvelope 输出、三网关分离）继续有效。
