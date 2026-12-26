# 目标架构 v2.2（设计稿，不实施）

> 2026-08-30。取代 audit-v2/03 成为目标架构的单一上位文档。变化：v2.1 人的内核七部分、双循环并行化、Schema 实施纪律、事件隐私双体、四范围清除；**v2.2 增补**（依据第三轮《建议一》GitHub 生态调研）：Source Gateway、Evidence Vault、Workflow & Sandbox、Projection UI 四层与"Home 只是投影"原则——运行时契约见 SOURCE-AND-SKILL-SPEC.md。
> 保留不变：React/Vite/Electron 技术栈、kernel 独立包、StorageAdapter 边界、zod、确认门基本思想、来源+置信度、本地降级、事件历史思想、文档与派生制品、当前视觉令牌的大部分基础。

---

## 一、大改什么、不改什么

**领域架构与产品体验的大改**（内核对象语义 / 全局阶段视图 / 成长证据模型 / 价值与个人模型生命周期 / 目标来源与方向假设 / 首页信息架构 / 方向发现体验 / 应用服务层 / ContextCompiler / 隐私与数据擦除 / 模型发送前授权 / 机会推荐治理 / 产品验收指标）。

**技术栈不换**；**暂不改**：MCP、A2A、Harness、多用户账号、多设备同步、图数据库、向量库、微服务、大型组件库。

## 二、人的内核分层（对应 HUMAN-KERNEL-SPEC 七部分）

```
人的主权核心（宪法落点：确认门、四范围清除、不被分析权、拒绝不强制理由）
现实处境模型（角色/责任/经济时间/期待/身心/资源/关系/硬约束——建议必须对照处境）
开放个人模型（事实/假设/价值候选/能力证据/矛盾/经历/未知问题——"暂时认识"措辞）
发展导航（动机识别/可能自我/信息破壁/机会发现/探索实验/方向假设）
外循环：问题→机会→体验→方向假设→阶段承诺（与内循环并行，可从任意点进入）
内循环：承诺→目标→行动→结果→证据→复盘（现有代码服务于此）
整合机制：继续、调整、暂停、退出、重新探索（一等操作，无惩罚）
```

## 三、系统分层

```
Projection UI（今日页 · 探索页 · 行动页 · 知识页 · 成长页 · Studio）
  ——Home 只是投影：页面不自持业务状态，不与内核形成双源数据；今日页"一天一页"+探索三出口+协作三方式
桌面应用壳（Electron，验收标准）
  窗口结构 · 快捷键体系 · 受控 IPC（存储/备份/密钥/模型代理）
UI 层（React）——体验语义层不可换肤（不催促/可退出/来源透明/候选非结论/危险操作确认/可访问性）
应用编排层
  DevelopmentNavigationService（外循环）
  DialogueService / KnowledgeService / ReviewService
  ContextCompiler（最小知识+来源+隐私+权限范围+有效期+反例+预算+召回理由——见 SOURCE-AND-SKILL-SPEC §四）
  Policy / Permission（privacy 必填、preview 路由预判、发送前告知、
    摩擦三分判断、记忆切片裁剪、技能 manifest 校验）
Workflow & Sandbox
  计划 · 确认 · 执行 · 验证 · 回执 · 回滚（Agent 任务与 Builder Studio 的受控执行层）
三网关（互不冒充，编排层调度）
  ModelGateway（现状+WRAP：preview/审计/privacy 必填）
  ToolGateway（MCP/文件/日历/账号——Phase J 起 manifest 管控）
  AgentGateway（A2A——Phase L，出现多个独立 Agent 之前不实现）
AgentHarnessPort 端口（供应商无关的可替换执行引擎；0012 立边界、0015 具体化；M4 只定义接口+Null/Fake 且不暴露任何引擎专属类型，M5 三方对照 PoC，现在不接入/不内嵌）
  接口（第一版，不做 pause/resume）：runTask(事件流)/cancel/requestStopAfterStep/retryFromCheckpoint(检查点自研)/
  requestPermission(授权八要素)/emitCandidate(走 CandidateEnvelope)/getStatus/getExecutionReceipt
  能力分级：runTask/cancel/事件流/beforeToolCall 引擎原生；requestStopAfterStep/getStatus 钩子适配；
  requestPermission/emitCandidate/ExecutionReceipt/检查点回放 本产品自研；工具权限隔离引擎不负责
  DirectModelAdapter（无工具，普通对话/候选，现有 ModelGateway 路线）· 极小自研循环（M5 对照基线）·
  PiHarnessAdapter（pi-agent-core=TS 同栈，M5 首个验证候选、非冻结底座）· ExternalWorker（Hermes/Codex 等外部完整 Agent，更后）
  人的内核只发"限定上下文包 Context Package"（= ContextCompiler 最小字段子集经 Policy 裁剪），
  不开放完整内核；外部运行时工作记忆可过期/可清空/纳入擦除；结果一律 生成差异→确认门→才合并
  两类运行时：普通能力运行时（默认关全部内置工具、显式 ResourceLoader、禁全局/项目扩展自发现、
  只注册审核过的自定义工具、只读授权命名空间、产出只进候选、临时上下文）；
  Builder Worker（唯一在隔离内开读写/命令工具：计划+许可证、diff+测试+迁移、用户批准才合并、不碰内核）
  隔离不等式：Agent Persona≠用户人格；Agent Memory≠人的内核；对话摘要≠人生事实；
  使用频率≠价值取向；工具已注册≠已被授权。授权八要素，拒绝 smart/YOLO/永久放行
  安全红线（0015）：Harness（含 Pi）非 OS 安全边界；三重边界相互独立——代码隔离(worktree/clone 仅回滚、非沙箱)、
  进程与文件系统隔离(容器/VM/受限账户)、网络与凭据隔离(默认断网/域名白名单/密钥代理)，Builder 三者齐备；
  工具/目录/网络白名单、读写分离、超时资源上限、子进程可终止、审计、临时目录、diff 审查、用户确认均在引擎外自建；
  Pi 官方 Gondolin 微 VM 仅 Linux(QEMU)，Windows/Electron 隔离方案 M5 选型，不预设可行
Source Gateway（外部信息唯一入口）
  SourceAdapter 契约：sourceId/accountId/scopes/syncCursor/read/normalize/revoke
  授权 · 同步 · 标准化 · 去重 · 敏感识别；连接器只观察不解释，默认只读
Evidence Vault（原始证据库）
  原始证据 · 来源 · 时间 · 可擦除正文（事件双体）→ 候选知识/事件/行动 → 确认门 → 内核
成长内核（核心机制 KEEP；领域 Schema EVOLVE，见 §四）
知识与记忆底座 = 双记忆金字塔（K0–K4 知识记忆 / H0–H4 成长记忆，
  逐层可溯源、正反并陈、无权威 Persona；四态隔离 + 事件记忆
  + 四层推理隔离（MEMORY-SPEC §四A）
  + 预留：程序性技能/Agent 私有知识）
本地存储 · 事件账本（不可变元数据 + 可擦除内容双体）· 密钥（迁出渲染进程）· 备份 · 审计
  —— 文件底座四层物理分工（原始来源 / 治理与事件 / 可重建派生索引 / 成长内核，各有事实权威）
     与开放格式（原稿原生保留；Markdown/YAML/JSON Canvas 分工，转换不覆盖原稿）见 DECISION-LOG/0011（已签认），随 M3 落地
```

## 三A. Policy / Permission 的三项职责（接口先行的具体化）

1. **隐私路由预判**：preview(request) → {provider, dataScope}，发送前告知实际 provider。
2. **摩擦三分判断**：任何 AI/Agent/自动化调用前判定任务阻力——无意义摩擦（可自动化）/ 成长性摩擦（保留+陪练/脚手架/共创）/ 责任性决定（人保留）。详见 FRICTION-HUMAN-RESERVED-SPEC.md。
3. **记忆切片裁剪**：为每次外部调用输出最小数据范围；全量记忆永不外借；切片不含 sensitive 内容除非用户当次明示授权并记录。

## 三B. 双记忆金字塔

详细分层 K0–K4（知识记忆）/ H0–H4（成长记忆）、AI 权限随塔层递减（H0 不可写、H2 可生成候选、H3/H4 仅用户）、"无 Persona"禁令与映射现状，见 MEMORY-ARCHITECTURE-SPEC.md（结构借鉴 TencentDB-Agent-Memory 逐层溯源；L3 画像不引入）。

## 四、领域 Schema EVOLVE（纪律修订版）

1. **规范阶段只写领域设计文档，不创建任何代码文件**——v2/06 曾提议"schema 文件先建不注册 union"，该做法作废：未注册的半成品对象无法被内核解析且误导后续 Agent。
2. 实施时一次性完成：Schema + discriminatedUnion 注册 + 数据迁移 + 存储适配 + 视图 + 测试，一个提交单元。
3. 过渡需要中间结构时，用 ViewModel 或非持久化 DTO，不冒充内核对象。

字段清单（全部可选默认值，zod 兼容旧数据）：

| 对象 | 增量 |
|---|---|
| Question | question_kind(practical/self-understanding/direction/value/relationship/unknown)、related_domain_ids、origin、review_at |
| Goal | goal_origin(necessary/external-expectation/self-chosen/exploratory/unknown)、certainty、commitment_level、related_question_ids、supporting_evidence_ids、counter_evidence_ids、review_at、exit_condition；**状态改 exploring/active/completed/released/revised** |
| Action | action_kind(task/exploration/experiment/conversation/experience)、expected_learning、related_question_ids、estimated_cost、reversibility |
| Reflection | energy/curiosity/meaning/capability/contribution/cost/surprise/alternative_explanation（全可选不强制） |
| Value | value_status(candidate/confirmed/reconsidering/retired)、counter_evidence_ids、confirmed_at、review_at |
| Model | model_status(**hypothesis/accepted/challenged/superseded**)、scope、双证据、valid_from/valid_to |
| Proposal | +deferred 状态、deferred_at/review_after/defer_reason/resumed_at |
| 现实处境 | M1B 候选协议定形态（角色/责任/条件/期待/身心/资源/关系/硬约束——对象还是文档型字段待评审） |
| opportunity / growth_evidence | **仅在领域规范中设计**；实施时原子落地（含 union 注册），不提前建文件。**opportunity 的字段口径 = "成长机会候选 GrowthOpportunityCandidate"（DECISION-LOG/0013 已签认）**：证据定位/信息链条/处境关联理由/成长维度（八维度，禁合成人生总分）/事实-推断分界/收益代价与时效（valid_from·valid_to·review_at·**expires_at·stale_reason**，双时间轴失效不删历史）/最小验证行动草稿/九问+三问/四种处置状态（ignored·saved·exploring·acted·released）/**supersedes·suppressed_cluster（同簇抑制，忽略后不换皮重推）**；收藏仅存候选、不等于认同、不作兴趣/价值证据；只在待确认候选区，不自动生成 Goal/Commitment、不进个人模型、不改优先级 |

## 五、事件账本双体结构（隐私边界）

```
不可变事件元数据：event_type、timestamp、object_id、source、actor、content_hash
可擦除/可加密内容：对象正文、私人反思、文档原稿、模型输出
```
擦除 = 删除可擦除内容，保留"某对象在某时被用户擦除"+原内容哈希。不修改历史、不保留原始正文。Phase G 存储重组时落地；在此之前 hardDelete UI BLOCKED。

## 六、数据清除四范围

清除成长内容 / 清除 AI 配置凭证 / 重置界面偏好 / 擦除全部本地数据和备份——独立按钮、独立确认、前三项清除前自动快照。

## 七、机会推荐治理

九问框架（见 HUMAN-KERNEL-SPEC §六）：来源、推荐理由（关联哪条记录）、商业利益、时间金钱成本、可逆性、认知扩展、**为什么也可以不做**、同类生活方式连续推荐检测、迎合度自检。

**信息—成长链与机会候选（DECISION-LOG/0013 已签认，2026-09-01）**：定位"收回注意力"——不做无限推荐流/信息聚合器，但**不是不推荐**：以当前注意力为**锚点**分三级探索预算——主要预算**整合**已有关注（相关片段成组一次呈现）、少量可控预算**相邻破壁**（相邻/对照方向对冲茧房）、用户主动开启才做**远域探索**；破壁频率四档可配（关闭/偶尔/适中/主动探索时才出现）。链路：杂糅信息→K0/K1（图原语回链来源块）→K2 关系链（仅关联候选）→最小必要上下文（当前问题+主动选择领域+已确认方向/承诺+当次授权经历，全量记忆不外借）→**成长机会候选**（只在待确认候选区）→**机会候选四种处置动作**（忽略/只收藏/继续了解/尝试行动，不叫"出口"；其上是探索三出口、其下"尝试行动"才进协作三方式）→最小验证行动草稿（仍需确认）→现实反馈→K4/H3。"知"五层（来源/关系/处境/机会/边界）是**观察维度非强制阶段、不新增存储层级**。机会八维度（学习能力/身体生活/关系共在/公共参与/创造审美/自我理解/责任使命/创业经济）**禁止合成人生价值总分或给用户打成长分**；允许技术相关度/去重/展示排序，但排序**可解释、用户可改依据、不按点击/停留/连续使用优化**，依据仅=当前问题+主动领域+来源可靠度+时间敏感性+新颖度+破壁预算，只决定先展示什么。opportunity 生命周期含 expires_at/stale_reason、supersedes/suppressed_cluster（同簇抑制、忽略后不换皮重推）；收藏仅存候选、不等于认同不作兴趣证据。反信息套利焦虑（无红点倒计时、无落后话术、时效平静提示、可安心放弃）。来源消歧：用户主动提供/授权源（文档导入/课程大纲/ICS）随 M4，系统主动发现源（新闻流/监控/订阅/自动抓取）后置 M5。工程方法见参考卡 C6（GraphRAG/LightRAG/Graphiti/Promnesia 借结构，Logseq AGPL 不并码；当前不引入图库/向量库/云）。

## 八、桌面优先

Electron 为验收环境；E2E 以桌面加载 dist 为主；窗口与快捷键按桌面设计（快捷键提案见 MIGRATION-PLAN D0 交付物与 README 决策项）；web 仅调试。

## 九、不做什么

不引入路由/状态库/ORM/图库/向量库/微服务；不拆分内核为进程；不提前实现 ToolGateway/AgentGateway/Harness/场景包/主题包；**不创建未注册 Schema 文件**；不给 hardDelete 开 UI（BLOCKED）；候选知识不并入 insight。
