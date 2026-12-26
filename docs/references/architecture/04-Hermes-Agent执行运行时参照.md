# 参考卡 C5 · 通用 Agent 运行时参照（NousResearch/hermes-agent）

| 字段 | 内容 |
|---|---|
| 资料类型 | 开源工程参考（通用 Agent Runtime / 执行中枢候选） |
| 原始来源 | https://github.com/NousResearch/hermes-agent ；官方文档站 https://hermes-agent.nousresearch.com/docs/ |
| License | **MIT**（`Copyright (c) 2025 Nous Research`，已读 LICENSE 原文）——可使用/修改/分发，**复制或包含实质代码时须保留版权与许可声明**；与 SiYuan/CORE/Khoj（AGPL，源码永不并入）不同，MIT 不构成源码隔离硬门槛，但仍按"先借结构、复用前过安全/数据边界审查"处理 |
| 核实方式 | 2026-08-31 逐份读原文：仓库根目录、LICENSE、`developer-guide/architecture.md`、`guides/work-with-skills.md`、`user-guide/security.md`；观察时版本 v0.17.0（2026-06-19），主语言 Python（pyproject/uv，非 TS） |
| 核心观点 | 【事实·已核】一个较完整的通用 Agent 运行时：多入口（CLI/Gateway/ACP/API/Python 库）→ 单一 AIAgent 循环（Prompt Builder / Provider Resolution / Tool Dispatch / Compression & Caching）→ SQLite+FTS5 会话存储与可插拔 Tool Backends；设计原则含"执行可观察、可中断、松耦合、Profile 隔离、平台无关内核"。 |

## 已核实的关键机制（〔事实〕= 读自原文）

1. **技能三级渐进加载**〔事实，work-with-skills.md〕：`skills_list()`（全部技能的紧凑清单，约 3k token，会话开始加载）→ `skill_view(name)`（单个 SKILL.md 全文，需要时才加载）→ `skill_view(name, file_path)`（该技能下某个 references/templates/scripts 文件，最后才加载）。"技能在真正用到之前不花 token"。技能本体 = Markdown + YAML frontmatter，目录结构 `SKILL.md + references/ + templates/ + scripts/`，丢进 skills 目录即生效、无需注册。
2. **Skills ≠ Memory**〔事实，同文对照表〕：Skill = 程序性知识（"事情怎么做"，按需加载、可很大）；Memory = 事实性知识（"事物是什么"，每次会话自动注入、须精简）。"放得进参考手册的是技能，写在便签上的是记忆。"
3. **Agent 可自建/自改技能**〔事实〕：`skill_manage` 工具让 Agent 在解决复杂问题后把方法沉淀为技能；官方 Tips 明确鼓励"let the agent create skills"。
4. **工具与 Toolset / MCP 动态接入**〔事实，architecture.md〕：中央工具注册表 70+ 工具、约 28 个 toolset，工具文件在 import 时自注册；Tool Backends 含 Terminal（7 种：local/Docker/SSH/Daytona/Modal/Singularity/Vercel Sandbox）、Browser、Web、**MCP（dynamic）**、File/Vision 等。
5. **会话持久化**〔事实〕：SQLite + FTS5 全文检索；会话带 lineage（压缩前后父子谱系）、按平台隔离、原子写与争用处理；上下文超阈值时由 context_compressor 做**有损摘要**（可插拔 ContextEngine，memory provider / context engine 均为单选插件）。
6. **子 Agent 委派**〔事实〕：`tools/delegate_tool.py` + `developer-guide/subagent-lifecycle-api.md`、`guides/delegation-patterns.md`；cron 为"一等公民 Agent 任务"（非 shell 任务，可挂技能/脚本、投递到平台）。
7. **安全/审批模型**〔事实，security.md，八层防御〕：用户授权、危险命令审批、写文件保护、容器隔离、MCP 凭证过滤、上下文文件注入扫描、跨会话隔离、输入净化。审批三模式 **smart（默认，用一个辅助 LLM 判风险，低风险命令对该次自动批准、危险自动拒绝、不确定才问人）/ manual（每次问）/ off（等同 `--yolo` 全放行）**；另有 **YOLO 模式**（CLI flag/`/yolo`/环境变量，绕过全部审批提示）、**永久允许列表**（"always" 写入 config.yaml，以后静默放行）、以及**不可绕过的灾难命令硬阻断清单**（rm -rf /、fork bomb、mkfs 根盘等，连 YOLO/off/headless approve 都拦不住，无 override）。用户还可写 `approvals.deny` 自定义拒则。**容器后端内危险命令检查整体跳过**（"容器本身即边界"）；本地/SSH/宿主挂载 Docker 属"可触达宿主"后端，仍走审批栈。
8. **Profile 隔离**〔事实，architecture 设计原则〕：`hermes -p <name>` 每个 Profile 有独立 HERMES_HOME/config/memory/sessions/gateway PID，可并发。〔推论〕但 local 终端后端以**当前系统用户身份**运行、可触达宿主文件与宿主凭据（security.md"host-reaching backends"表述佐证），因此 Profile 是配置/会话隔离，**不是安全沙箱**；严格隔离要靠容器后端。
9. **SOUL.md**〔事实，文件 `developer-guide/prompt-assembly.md`、`guides/use-soul-with-hermes.md` 存在〕：Profile 可配 SOUL 定义 Agent 的人格与指令；系统提示词按 stable→context→volatile 三层装配（身份/工具/技能 → 上下文文件 → 记忆/Profile/时间戳）。

## 适用于本产品的部分（借结构，不搬代码）

- **三级渐进加载** → 映射到 SOURCE-AND-SKILL-SPEC 的技能 manifest：场景目录摘要 → 场景契约 → 具体技能/引用资料，避免健康/学业/社交等全部技能同时污染上下文。现状只记录原则，实现归 M5（J 技能系统）。
- **Skill / Memory 二分** → 与本项目双金字塔对齐并再细分：人的内核（什么对我重要）/ 个人知识 K 层（我理解什么）/ 实践记忆 H 层（我做过什么）/ 技能（怎么处理某类问题）/ 场景包（如何在某生活领域组织这些能力）。
- **可观察、可中断、松耦合、平台无关内核** → 与"用户必须驾驶 AI、工具调用可见、可中止"一致，作为未来执行层设计原则。
- **SQLite+FTS5、会话 lineage、有损压缩可插拔** → 支撑 0006 已确定的"SQLite+全文检索起步、不上来就向量+图谱"；同时警示：**有损压缩产生的摘要属于工作记忆，不得回流入成长内核**。
- **硬阻断清单 + 用户拒则 + fail-closed 审批超时（默认拒绝）** → 可借为 Builder Studio 危险操作的"不可绕过地板"设计（M5）。
- **容器后端即隔离边界** → 为 M5 受控 PoC"独立子进程/容器运行外部 Agent"提供实现路径参照。

## 不适用于本产品的部分（明确不照搬）

1. **它的 Memory 不能当人的内核**：Hermes Memory 每会话自动注入、Agent 可据对话自行写记忆。本产品相反——AI 只产 H2 候选，H3/H4 必经确认门由人写入；被删信息不得在摘要/历史复活；人要能看到"记住了什么、为何记、被谁调用"。Hermes 只能收到一份**筛选过的限定上下文包（Context Package）**，不直接读写完整内核。
2. **smart 智能审批 / YOLO / 永久允许列表不照搬**：宪法第 16 条"AI 有能力执行不代表有权限执行"、且"低风险不构成授权、AI 不得替人判断某次摩擦没有成长价值"。因此不采用"辅助 LLM 判低风险即自动放行"，也不提供"本次以后全部静默放行成长相关动作"。本产品授权至少八要素：本次/长期、可访问的目录或知识空间、账户、读/写、结果是否需再确认、授权到期时间、何种条件立即停止、操作回执。
3. **Agent 自改 Skill 不能直接生效**：必须走"方法候选 → 技能修改提案与差异 → 许可证/权限检查 → 隔离测试 → 用户批准 → 版本化 → 可回滚"。允许 Agent 学习，不允许它把学习结果自行晋升为正式能力。
4. **SOUL/Persona 不定义用户是谁**：SOUL 只定义"Agent 怎样说话与工作"。守住四条不等式：Agent Persona≠用户人格；Agent Memory≠人的内核；对话摘要≠人生事实；使用频率≠价值取向。
5. **不把整个 Hermes 塞进 Electron**：它是 Python 平台，整体内嵌会带来 Python 运行时/安装体积、Windows 进程管理、升级、两套会话与记忆、密钥重复管理、桌面打包与故障恢复复杂化。当前 TS/Electron 主线不 fork、不内嵌。
6. **多消息网关/TUI/语音/训练数据导出等**与本产品无关，不参考。

## 可转化的产品机制（均为后置，不在当前里程碑实现）

1. 在目标分层中为"外部执行能力"定义一个**可替换端口 AgentRuntime**（HermesAdapter / CodexAdapter / 本地模型适配器 / 未来其他），人的内核经"受控任务协议 + 限定上下文包"与其交互；引擎可替换，内核与用户数据不动摇。
2. 技能三级渐进加载写为 SOURCE 技能 manifest 的加载纪律（J 阶段实现）。
3. M3 数据主权补"外部运行时数据边界"：可读哪些数据、Context Package 如何生成、临时记忆如何销毁、密钥如何托管、执行日志如何纳入擦除八处、外部 Agent 崩溃如何恢复。
4. M5 Builder 增加一个**隔离 PoC**（九条约束，见 DECISION-LOG/0012），首个实验任务：在隔离分支生成一个"生活节律场景"页面原型+测试+变更说明，但不得修改人的内核 Schema。

## 禁止作出的推论

- 不得因 Hermes 功能齐全就现在接入、内嵌或 fork；不得把它的 Memory/SOUL 当作用户画像来源。
- 不得把"工具已注册/已出现"等同于"已被授权调用"；不得用 smart 审批替代本产品确认门。
- 不得因它 MIT 就跳过安全与数据边界审查直接拷代码；拷贝实质代码须保留其版权许可声明并过隔离审查。
- 不得让其有损上下文压缩的摘要成为成长事实；Profile 不得被宣称为安全沙箱。

## 与产品宪法冲突检查

默认形态存在三处与宪法/红线的**潜在**冲突，但均属"它的默认、我们不采用"即可化解，不构成否决该参照：① Agent 自写 Memory ↔ 宪法确认门（用 Context Package + 结果确认门隔离）；② smart/YOLO 审批 ↔ 第 16 条与摩擦保留（不采用，换八要素授权）；③ Agent 自改技能 ↔ 红线 8（改走提案-批准-版本-回滚）。**无不可化解冲突。**

**采用状态：部分采用（已签认，DECISION-LOG/0012，2026-08-31 用户对 A–E 全部确认）——吸收三级加载、可观察可中断、硬阻断地板、可替换 AgentRuntime 端口与 Context Package 边界等结构原则；任何代码复用与真实接入后置到 M5 九条约束隔离 PoC，由证据决定。**
