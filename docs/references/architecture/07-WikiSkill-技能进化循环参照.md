# 07 · WikiSkill：把执行经验编译为持久 Wiki 与可进化技能（参照卡）

> 性质：**外部能力原料参考卡（L0 概念参考 / L3 隔离 Worker 候选），不是安装许可，也不是人的成长内核组件。**
> 核实日期：2026-09-08。结论仅用于路线排序与机制学习；进入 PoC 前必须再读原仓库锁定 commit SHA 与许可证快照。
> 归属层：**Builder 控制平面 → Skill Evolution Lab（系统能力的成长）**，与"人的成长""知识的成长"三者隔离。

## 1. 两个对象必须分开

| 对象 | 是什么 | 身份 |
|---|---|---|
| 论文 arXiv:2608.27454《WikiSkill: Compiling Agent Experience into Persistent Knowledge for Skill Evolution》 | 机制来源，2026-08-27 提交，作者 Liyan Tang、Cyrus Rashtchian、Chun-Sung Ferng、Andrew Tomkins、Da-Cheng Juan、Tu Vu（Google Research），CC-BY-4.0 | 学术原始来源 |
| 仓库 `ashutoshsinghpr7/wikiskill` | **仓库自述为**对论文 Algorithm 1 的"忠实、工程化实现"（本项目**尚未做代码—论文逐段对照与可复现实验，不称其为"已被确认的忠实复现"**）；MIT；Python≥3.10，PyPI 包 `wikiskill` | 工程参照/候选实现 |

> 用户最初给出的多个 ar.org / arxiv 链接是乱码或异常拼接，正确论文地址为 https://arxiv.org/abs/2608.27454 ，本卡事实以该页与第三方仓库 README 为准。

## 2. 核心机制：Raw / Wiki / Skill 三层彻底分离

论文的关键不是"AI 自己改文件"，而是把三类东西分开，并用**独立 held-out 验证集**决定技能是否更新：

```text
训练任务 → Inference Agent 用当前技能执行 → raw/traces（原始轨迹）
        → Wiki Maintainer 把轨迹蒸馏成规律页（根因、修复）
        → Skill Proposer 读 Wiki+轨迹，只提一个技能改动（新建或补丁）
        → GATE：验证集分数 R_val 严格 > 历史最好 R_best？
             是 → 保留，更新 R_best
             否 → 回滚技能（git reset --hard），但 Wiki 永不回滚
```

- **Raw 层**：完整会话 JSONL 轨迹，论文设定为不可变。
- **Wiki 层**：git 跟踪的规律/失败模式页（index.md、log.md、skill-impact.md、patterns/*.md），**只增、技能回滚时不回滚**；被拒绝的提案全文进 `skill-impact.md`，避免重复提出。
- **Skill 层**：真正可执行的 SKILL.md 包（frontmatter+指令），初始 S₀=∅，只有通过门的改动才落到这里。
- 消融结论：Wiki 的持续累积对技能进化质量是关键；进化出的技能可跨模型/模型族迁移，**别的模型进化出的技能有时优于自我进化**（与"可替换 Harness"契合）。

## 3. 第三方实现的工程事实（待 M6D P0 锁 SHA）

- 后端无关：Hermes 为参考后端（原生），Claude Code、Codex、GitHub Copilot CLI 内置，OpenCode 在路线图；同一 SKILL.md 可跨后端 `transfer`。**注意：Hermes 只是该实现自带的参考后端，WikiSkill 机制本身不依赖 Hermes——它只依赖"可隔离运行的 AgentRuntime + Builder + 独立 held-out 验证集 + Skill 版本/回滚"，换任何 Harness 都应成立（见 §7 路线）。**
- **隔离 profile**：每个进化工作区独立 HERMES_HOME/CLAUDE_CONFIG_DIR/CODEX_HOME/COPILOT_HOME（关闭内置技能、空记忆、按阶段软链候选技能），保证门控时 Agent 看到的恰好是候选技能集；真实 profile 不被触碰。
- 自带 22 任务自动评分基准（13 训练 / 9 验证，seed=42）；grader：exact / contains / json_field / code_stdout，缺交付物记 0 不崩。
- `compare`：配对精确二项检验（per-task win/loss/tie + 双侧 exact-binomial p 值）回答"技能是否真的更好"。
- **诚实的实时结果（重要）**：截至 README，实时门控跑出来的提案**主要是被拒绝或 no_action**；门已当场拦下过"中性"和"有害（让分数下降）"的提案；"提案在真实模型上首次跑赢基线"仍是开放科学问题。即机制可信，但**不保证自进化一定正向**。
- 其 `git reset --hard` 只发生在**专门创建的隔离工作区**内。

## 4. 对本项目最值得学的五点

1. **一次经验不直接改技能**：单次成败只是证据；要先沉淀为 Wiki 规律，再由 Proposer 出提案，再过独立验证。
2. **被拒提案也是资产**：提出理由、改了什么、是否通过、为何拒绝、以后别重复什么——长期保留脱敏摘要。正好收纳本项目已踩过的坑（PowerShell 写坏中文编码、提交信息文件误入仓库、dist 残留旧 bundle、renderer 与主进程可信链断裂、legacy/file 影子事实源、UI 拦截但 IPC 可绕过）。
3. **提案者不能自己判分**：训练集 / 看不见的 held-out 验证集 / 安全回归三分；验证集、期望输出、评分方式、沙箱都不许提案者临时改。
4. **Wiki 与执行 Agent 隔离读取**：普通执行 Agent 只读"已发布技能"；只有 Wiki Maintainer 读脱敏证据、Skill Proposer 读工程 Wiki；用户对话与人的内核不读工程失败 Wiki。
5. **跨模型/跨 Harness 转移**：SkillManifest 未来加 tested_runtimes / tested_models / model_specific_assumptions / transfer_results。

## 5. 不能照搬、必须本地化改造的五点

| 论文/第三方做法 | 成长合伙人的改法 | 原因 |
|---|---|---|
| Raw traces 不可变、永久保留 | **不可变审计信封 + 可擦除/可过期的轨迹内容体**；只有经授权、脱敏、选择性的证据能进 Lab，且支持撤回，擦除后重算可信度 | 真实轨迹含私人对话/健康/社交/密钥误回显/本机路径，受 M3 数据主权约束 |
| Wiki 长期累积不删 | 规律页**版本化、可纠错、可擦除敏感来源**；证据不足降为"待验证"；只留不含私人正文的拒绝摘要 | 同上，数据主权高于实验便利 |
| 单一任务正确率门控 | **多维门控且安全/隐私为硬否决**：正确性、回归率、权限越界率、隐私泄漏率、可解释、成本、耗时、离线可用、可回滚；**不合并成一个总分**；一旦越权或泄漏，无论正确率多高都一票否决 | 成长类技能无法用单一分数衡量，且治理边界不可被"更聪明"绕过 |
| 在工作区 git reset --hard 回滚 | 只允许在**专门的临时技能仓库/隔离 worktree/容器**内回滚，**永远不对主仓库执行 reset --hard**；主仓库只接收经批准的正常合并 | 防止自进化破坏正式代码与人的内核 |
| 直接 pip install 进主项目 | 当前**不安装、不运行、不接真实数据**；M6D 才在隔离环境 PoC，且从低风险确定性技能起步 | 第三方实现早期、实时接受案例尚未跑通 |

### 5.1 Raw Evidence 采集边界：不采隐藏思维过程

论文 trace 可能含较完整推理轨迹，但本项目**不得要求模型暴露或持久化隐藏 chain-of-thought / 私有思维链**；Maintainer 只依据**可观察证据**总结失败模式，"没保存模型思维过程"不是数据缺失。

- **允许进入 Raw**：任务输入引用；所用 Skill 版本；工具调用名称与结构化参数；权限请求与结果；工具结果的**脱敏摘要**；最终输出；用户明确反馈；自动化测试结果；错误码；执行时间与成本；成功/回滚/中断状态。
- **默认禁止**：隐藏推理与私有思维链；完整系统提示；API Key；未脱敏环境变量；用户私人正文；无关文件内容；全量网络响应。

### 5.2 Wiki 规律必须带证据状态（不是总分）

每条 Wiki Pattern 至少含：`pattern_id / description / supporting_evidence_refs / contradicting_evidence_refs / applicable_scope / known_exceptions / confidence_state / last_verified_at / privacy_dependencies`。
`confidence_state` 取离散值 **observed / repeated / validated / contested / retired**。当支撑证据被用户擦除：不从备份恢复；标记 evidence unavailable；重判依据是否充分，不足则降为 observed/contested；**失去来源的规律不得继续以"已验证事实"指导 Skill**。

### 5.3 验证集防污染（M6C 冻结）

Skill Proposer 不可读 held-out 答案；Wiki Maintainer 不可读验证集期望输出；提案 Agent 不可改 grader；Builder 不可改权限测试与安全硬门；同一验证集反复使用导致过拟合时轮换/新增盲测集；结果记录模型、版本、运行时、Skill 版本与环境。**"高于历史最好"只是进入候选的必要条件，不是自动发布条件。**

## 6. 三种成长严格隔离（不可混）

1. **人的成长**：行动→反馈→反思→方向清晰；归人的内核，任何 Skill 进化都不得写入。
2. **知识的成长**：原稿→摘要→关系→实践→已验证认识；归 K0–K4，需用户确认晋升。
3. **系统能力的成长**：执行轨迹→失败/成功规律→Skill 候选→验证→用户批准发布；归 Builder 控制平面的 Skill Evolution Lab。

> 禁止：因为系统 Skill 更擅长分析，就把它的结论自动写成人的成长认识或长期人格。

## 7. 在本项目的目标形态（候选，待 M6D 落地）

```text
Builder Control Plane
└─ Skill Evolution Lab
   ├─ Raw Evidence（脱敏、可擦除的执行证据，审计信封+内容体）
   ├─ Engineering Wiki（版本化工程规律与失败模式，可纠错）
   ├─ Skill Proposal（一次只提一个技能改动）
   ├─ 隔离验证（held-out + 安全回归 + 多维门控，提案者不可改评测）
   ├─ 安全/隐私/权限复核（硬否决）
   └─ 用户批准发布（不自动发布；被拒方案换名复活须补新证据）
```

- 角色分工：某个**可替换 AgentRuntime**（Pi/Hermes/Codex 之一，不绑定）执行任务产轨迹；WikiSkill 式循环提炼规律与提案；Builder Worker 在隔离分支实施；独立验证器判分；**用户决定是否发布**；人的内核不参与、不被修改。
- **不依赖 Hermes**：Skill Evolution Lab 成立的前提只是"可隔离运行的 AgentRuntime + Builder + 独立 held-out + Skill 版本/回滚"。M6 顺序为 M6A AgentRuntime 安全边界 PoC（Pi 为首个候选）→ M6B Builder Worker → **M6C Skill Evaluation Bench（训练/held-out/安全隐私硬门）** → **M6D WikiSkill 受控进化 PoC** → **M6E 运行时适配比较（Pi/Hermes/Codex/其他横向对比）**；Hermes 只是 M6E 的比较对象与该第三方实现的参考后端，即便最终不采用，Lab 仍成立。
- 首批低风险 PoC 技能（不碰人的成长、不用私人数据）：项目参考卡生成、Markdown 导出、JSON Canvas 生成、Electron 构建检查、许可证文件发现、SourceItem 去重。
- 明确**禁止自进化**：产品宪法、人生方向判断、健康诊断、社交评价、权限与擦除规则、用户长期人格模型、以及"技能自己的验证门/评测标准"。

## 8. 待 P0 补的事实（M6D 启动时）

- 锁定仓库 commit SHA/tag、PyPI 版本与依赖锁、LICENSE 全文与 NOTICE、网络端点、安装脚本行为；
- 通读其 skills/framework（Maintainer/Proposer 提示词）与论文 Appendix E.2/E.3，评估提示注入与越权面；
- 在隔离 profile + 测试任务副本中复现一次完整循环与一次"有害提案被门控拦下"；
- 评估其 state.db / sessions export 与本项目 M3 文件存储、擦除链路如何并存（默认不复用其存储）。
