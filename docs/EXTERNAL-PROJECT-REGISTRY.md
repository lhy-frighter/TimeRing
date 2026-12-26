# 外部项目名录（External Project Registry）

> 状态：**名录与接入纪律随 Decision 0016 于 2026-09-06 签认（L0–L6 详细判定标准仍为候选 v0.1）。**
> 2026-09-06 初建，依据《外部项目能力提纯与场景重构条约 v1.0》（EXTERNAL-PROJECT-ASSIMILATION-SPEC.md，18 条已转正）。
> 本表只是"待提纯能力原料"的台账，不是安装清单。任何项目进入产品前必须先走 P0–P8 流水线，并以 ProjectReferenceCard 锁定 commit SHA。
> **最低记录纪律（0016 §七）**：完整参考卡可到对应里程碑 P0 再建，但每条至少记录 canonical URL、核实日期、当前许可证、"尚未锁 commit SHA"、"结论仅用于路线排序、不构成代码接入许可"。**名录写了 MIT/AGPL ≠ 已完成完整许可证审计。**
> **三类能力（0016-A，防止过度 Agent 化）**：确定性工具（直连受控 Tool/Connector，不经 Agent）／受控 AI 能力（模型生成、出候选）／Agent 工作流（仅复杂长任务才走 Harness）。
> 事实纪律：许可证/技术栈/能力一栏，凡标注"待 P0 锁定"者，均须在对应里程碑启动时读原仓库核实，不以本表或聊天记录为最终事实；已签认决策（0011/0012/0013/0015/0016）的结论直接引用。

## 一、接入级别词汇表

| 级别 | 含义 | 能否复制代码进主程序 |
|---|---|---|
| L0 仅概念参考 | 只吸收思想/交互范式 | 否 |
| L1 开放格式 | 采用其公开文件/协议格式（Markdown/JSON Canvas/MCP 等） | 格式本身可，代码否 |
| L2 接口调用 | 经 API/MCP/SDK 在隔离边界外调用 | 否（外部进程/服务） |
| L3 独立 Worker | 独立进程/容器承载，结果回候选层 | 否（隔离运行） |
| L4 SDK 适配 | 审核后以依赖形式适配，钉版本+供应链六项 | 可以，但过审查 |
| L5 原生重写 | 按其能力在本仓库重写 | 本仓库自有代码 |
| L6 Fork | 最后手段，分支改造 | 需单独签认 |

## 二、名录总表

| # | 项目 | 类别 | 建议接入级别 | 许可证（待 P0 复核） | 已有参考卡 | 服务场景 |
|---|---|---|---|---|---|---|
| 1 | earendil-works/pi（原 badlogic/pi-mono） | Harness/Worker | L4 候选（M6 PoC，非冻结底座） | MIT（待锁 SHA） | architecture/06-Pi-Agent-Harness参照 | 全部场景的可替换执行循环 |
| 2 | NousResearch/hermes-agent | Harness/Worker（完整 Agent） | L3 候选（更后，外部 Worker） | MIT（待锁 SHA） | architecture/04-Hermes-Agent执行运行时参照 | 长任务/多入口 Worker |
| 3 | DeepSeek Harness（**仓库地址未给**） | Harness 类别占位 | 不定级 | — | 无 | 待用户给准确 URL 后入表 |
| 4 | TencentCloud/TencentDB-Agent-Memory | 记忆 Provider | L2/L4 PoC | 待 P0 锁定（旧链或重定向，记 canonical URL） | architecture/03-Agent记忆分层-TencentDB | 知识/记忆检索（不替代内核 MEMORY 规范） |
| 5 | Obsidian + JSON Canvas（obsidianmd/jsoncanvas） | 开放数据格式 | L1 | 格式开放规范（JSON Canvas 1.0） | open-source-cases/06-Obsidian；0011 已签认 | 知识书房 |
| 6 | siyuan-note/siyuan | 知识工作台参考 | L0/L1（**AGPL 隔离**） | AGPL（待 P0 确认具体版本） | open-source-cases/05-SiYuan-知识工作台与AGPL隔离 | 知识书房（块/双链/文档树交互） |
| 7 | koala73/worldmonitor | 能力引擎/完整场景参考 | L2 优先（MCP/API/独立服务），**不复制 AGPL 源码** | AGPL-3.0-only（用户提供，待 P0 锁 SHA） | architecture/05-多源信息连接与时序知识参照（部分相关，专卡待建） | 世界视野舱 |
| 8 | THU-MAIC/OpenMAIC | 能力引擎/学习场景 | L3 优先（独立 Worker），其次 L4 | 根项目 MIT；SDK/媒体/字体/生成依赖**逐项审计**（专卡待建） | 无 | 互动学习室 |
| 9 | modelcontextprotocol（MCP） | 外部协议 | L1 协议（Server 视为不可信外部能力） | 协议开放（待 P0 取规范版本） | 无专卡（MIGRATION M5 已述） | 工具/资源/数据源接入 |
| 10 | a2aproject/A2A | 外部协议 | **M7 才评估**（需≥2 个真正独立 Agent） | 待 P0 锁定 | 无专卡 | 独立 Agent 间协作 |
| 11 | ashutoshsinghpr7/wikiskill（论文 arXiv:2608.27454，**第三方实现非官方库**） | 技能进化循环（Builder 控制平面） | L0 参考；M6D 才做 L3 隔离 Worker PoC | 实现 MIT；论文 CC-BY-4.0（待锁 SHA/版本） | references/architecture/07-WikiSkill-技能进化循环参照 | 系统能力的自我进化（不碰人的内核） |

## 三、逐项边界（提纯什么 / 禁止什么）

### 1. Pi（earendil-works/pi）
- **提纯**：`pi-agent-core` 的模型抽象、工具循环、事件流、`beforeToolCall/afterToolCall` 钩子、abort/steer/逐步停。
- **边界（0015 已签认）**：只是 M6（本指令重排后）首个拿去对照验证的薄 Harness 候选，不是冻结底座；必须与"极小自研循环""外部 Worker"三方对照，按证据选型。**Pi 不提供文件/进程/网络/凭据沙箱，钩子不是安全边界**；禁自动扫描全局/项目扩展，默认关闭全部内置工具。不成为人的内核、不持完整知识库、不直连成长数据。

### 2. Hermes Agent
- **提纯**：技能渐进加载、Toolset/MCP 动态接入、Profile 隔离思想、可观察可中断执行、Builder 基础能力。
- **禁止吸收**：自动生成并相信 Persona；未确认即改长期记忆；自我改进直接落正式产品；把 Agent 对用户的理解当用户自我认识。**Hermes 的"自我成长"是 Agent 能力成长，与人的成长隔离。**

### 3. DeepSeek Harness
- 仓库地址未冻结前**只保留为"Agent 工作流类别"占位**，不写参考事实、不加依赖；给出准确 GitHub URL 后，按统一 Harness 检查表与 Pi/Hermes 对照。

### 4. TencentDB-Agent-Memory
- **允许吸收**：原始记录/结构化记忆分层、检索带来源、SQLite FTS+向量混合检索、大上下文符号化卸载、记忆调试可观察。
- **禁止照搬**：自动从对话生成稳定 Persona、抽取结果直升用户事实、缺确认/纠正/遗忘入口、原始记录与向量库非原子双写。必须保留"原始证据→AI 提取候选→用户确认→可纠正记忆→可撤销认识"。

### 5. Obsidian / JSON Canvas
- 采用 Markdown、YAML frontmatter（只承载可迁移元数据子集）、JSON Canvas 作为思维图**交换格式之一**（非唯一内部关系模型）。原稿原生保留、转换不覆盖原稿（0011 已签认）。不以 Obsidian 为宿主、不插件优先、不复制其专有代码。

### 6. 思源 siyuan
- 学块引用、双链、文档树、知识图谱的**交互与数据组织**；核心 AGPL，按 AGPL 隔离纪律：默认只参考架构/走独立服务，不直接复制代码进可能分发的主程序。

### 7. World Monitor（世界视野舱能力原料）
- **允许吸收**：多源标准化、来源/新鲜度/数据状态、事件聚类去重、跨信号关系、地图/时间线/图层/专题面板、一套能力底座供多场景。
- **必须重构**：实时情报流 → 用户主动进入的世界探索场景 → 用户控制过滤 → 事实/观点/推断分离 → 整合或破壁候选 → 用户选择是否进入学习/行动。
- **不能**：把实时新闻流放成长主页；按停留/点击自动建兴趣画像；把国家/市场风险评分迁移成人的评分；自动把外部事件写成用户目标。源码 AGPL-3.0-only，优先 MCP/API/独立服务，不拷源码。

### 8. OpenMAIC（互动学习室能力原料，优先第一个场景化 PoC）
- **提纯**：把选中主题/文档变成互动学习过程——课程结构、幻灯片、测验、白板、模拟、项目式学习；重点研究 DSL/renderer/importer/导出。
- **接入优先级**：独立外部 Worker → 授权材料导出与学习包导回 → SDK 适配 → 最后才原生重写部分渲染。
- **禁止**：自动决定学什么；课程生成即自动建目标/承诺；测验成绩变人格/成长分；多 Agent 以权威口吻替用户做价值判断；为展示多 Agent 制造嘈杂。根 MIT 但子依赖逐项审。

### 9. MCP
- 内核/Harness 调用工具、资源、数据源的标准接口；MCP Server 一律视为**不可信外部能力**，返回内容过 schema、来源标注与提示注入防护。

### 10. A2A
- 与 MCP 区分：MCP 是 Agent 用工具，A2A 是 Agent 与 Agent 协作。启用前提是出现两个及以上真正独立（权限/生命周期不同）的 Agent；单 Harness+多工具不构成理由。**排到 M7，不进 M3–M6 主线。**外部 AgentCard/A2A 消息一律不可信输入。

### 11. WikiSkill（技能进化循环，归 Builder 控制平面的 Skill Evolution Lab）
- **身份澄清**：论文 arXiv:2608.27454（Google Research，2026-08-27，CC-BY-4.0）是机制来源；ashutoshsinghpr7/wikiskill 是**第三方**实现（**仓库自述为**论文 Algorithm 1 的忠实工程化实现，本项目未做逐段对照、不称已确认复现；MIT，Python≥3.10，PyPI 包 wikiskill），非论文官方仓库。
- **提纯**：Raw/Wiki/Skill 三层分离、Wiki Maintainer/Skill Proposer 分工、held-out 门控（R_val>R_best 否则回滚技能但保留 Wiki）、被拒提案留档、隔离 profile、配对二项检验 compare、跨后端/跨模型技能迁移。
- **定位**：让"系统能力"成长，**不负责人的成长**，不读写人的内核/K0–K4/日常对话/M3；普通执行 Agent 只读已发布技能，Wiki 只对 Maintainer/Proposer 开放。
- **必须本地化**：Raw 改"审计信封+可擦除内容体"、Wiki 版本化可纠错可擦除、多维门控且安全/隐私硬否决（不做单一总分）、git reset --hard 只在隔离技能仓库、当前不安装不运行不接真实数据。第三方实时门控目前多为拒绝/no_action，"提案首次跑赢基线"仍是开放问题，不保证自进化必然正向。
- **不依赖 Hermes**：机制只依赖可隔离 AgentRuntime+Builder+独立 held-out+Skill 版本/回滚；M6 顺序为 M6A AgentRuntime 边界(Pi 首个候选)→M6B Builder→M6C Skill Evaluation Bench→M6D 受控进化→M6E 运行时比较(Pi/Hermes/Codex)。
- **路线**：M6D 受控进化 PoC，从参考卡生成/Markdown 导出/JSON Canvas/构建检查/许可证发现/SourceItem 去重等低风险确定性技能起步；Raw 不采隐藏思维链，规律带证据状态，评测集防污染（详见参考卡 07 §5）；禁止自进化宪法、人生方向、健康、社交、权限擦除规则、长期人格与验证门本身。详见参考卡 07 与 Decision 0017、条约"受控技能进化附录 v0.1"。

## 四、待补的 P0 参考卡（对应里程碑启动时建，不现在写代码）

- `architecture/07-WorldMonitor-世界感知能力参照.md`（M5C 前）
- `architecture/08-OpenMAIC-互动学习能力参照.md`（M5B 前）
- `architecture/09-MCP-外部工具协议参照.md`、`10-A2A-Agent协作协议参照.md`（M5/M7 前）
- Hermes/Pi/TencentDB 卡更新 commit SHA 与许可证快照；DeepSeek Harness 待 URL。
- `references/architecture/07-WikiSkill-技能进化循环参照.md` 已建（2026-09-08，L0）；M6D 启动前补第三方仓库 commit SHA/PyPI 版本/依赖与 LICENSE 快照、复现一次完整循环与一次"有害提案被门控拦下"。

## 五、统一红线（所有项目通用）

1. 许可证先于代码，未完成许可证/品牌/字体/素材/模型/传递依赖审查不得复制代码。
2. 外部项目不得定义"用户是谁、该成为什么人、价值、方向、成长分、自动 Persona"。
3. 外部能力一律经 CapabilityManifest 登记，页面不得直连未登记能力。
4. 外部输出默认是候选，回确认门；最小权限、默认隔离工作空间、可离线降级、可卸载擦除。
5. 供应链可追溯：仓库 URL、commit SHA/tag、许可证、lockfile、构建校验、安装脚本、网络端点、安全公告、升级回滚。
