# 参考卡 01 · xopc —— 用户理解治理（本轮最接近的架构参考）

> 2026-08-30 建卡。**已核实**：已读 github.com/xopcai/xopc 的 README、`docs/user-understanding.md`、`docs/concepts/loops.md`（任务闭环）、`docs/skills.md` 原文（TypeScript，本地优先，自带模型网关，早期项目；docs 另有 connectors/（github、composio）、gateway/、adr/ 等文档树）。
> 标记约定：〔事实〕= 仓库原文内容；〔转述〕= 二次概括；〔本产品推论〕= 我们自己的转化。

## 核心观点

〔事实〕xopc 维护一个"可复核的用户理解模型"，其文档明确把三样东西分开：

- **原始证据**（发生了什么）
- **候选用户理解**（AI 的推断，未经确认）
- **用户确认后的理解**（才可被稳定使用）

〔事实〕该模型的治理机制包括：

1. **候选状态**：推断先以候选存在，用户确认后才成为可用理解。
2. **证据关联**：每条理解挂回原始证据，可审查"为什么系统这么认为"。
3. **有效期与复查**：理解会过时，到期重审而不是永久成立。
4. **替代关系**：新理解取代旧理解时，旧版本保留、关系可查，不是静默覆盖。
5. **冲突组**：相互矛盾的理解成组管理，提醒用户裁决，而不是系统擅自取舍。
6. **更正优先于再推断**：用户明确更正后，后续推断不得复活已被否定的结论。
7. **披露策略与调用记录**：哪条理解在何时被哪次调用使用过，有记录可查。
8. **写入与读取分开**：理解的产生过程与使用过程是两条路径。
9. **最小上下文发送**：每次只把"相关的那一小部分理解"发给模型，不发送全量。
10. **"不应记住"清单**：有些信息系统主动选择不记住。

〔事实〕其原则表述："AI 有能力执行，不代表 AI 有权限执行。"

## 任务闭环（The Task Loop，loops.md 已读原文）

〔事实〕xopc 唯一面向用户的工作模型是 **Task**，其治理设计：

1. **Task Contract（任务契约）**：objective / acceptance criteria / deliverables / **boundaries（边界）** / **authority（权限）** / **verification plan（验证计划）**——执行前先立契约。
2. **权限阶梯五级**：Observe → Remind → Propose → **Execute after confirmation** → Auto-execute（仅限被明确授权的低风险动作）。原文强调"一个有把握的推断不会自动扩大权限"（a confident inference does not expand authority）。
3. **"活动不等于完成"**：做了很多步骤永远不被当作完成——完成 = 验证计划通过 + 执行回执（evidence + execution receipt）。
4. **单一权威状态机**：只有 Task 是任务状态的权威载体；Home 的"Needs you"是一个**有界的待决队列投影**（tasks moving / recent verified results / failed runs / smallest next action），不是第二份存储。
5. **Learn carefully（谨慎入记忆）**：任务执行中获得的"对用户的持久更正"要经过审慎提案才写入用户理解；**不把每个任务细节变成永久记忆**。
6. **渐进捕获**：不完整的想法可以留在 Notes，只在"连续性有用"时才结构化为 Task。

〔事实〕`docs/skills.md`：Skill 是可复用的指令与资源包；启用前有明确的**信任清单**——读源码、审查申请的工具/包/环境变量/网络、审计、只对需要的 Agent 启用、先用非敏感输入测试。

## 适用于本产品的部分

- 候选/确认/更正/替代/冲突/复查这套**理解生命周期**，与我们的开放个人模型（H2/H3）和确认门完全同构，可直接作为 H2 层语义强化的参照（落实进 MEMORY-ARCHITECTURE-SPEC §四A、§五）。
- "更正优先于再推断"：我们现有 `rebuildProposals`/确认门只保证状态不被改写，还应保证**被拒绝的理解不得由后续推断复活**（接线 Phase F/H 时作为规则引擎约束）。
- 最小上下文发送：正是 Context Compiler 的第一原则（SOURCE-AND-SKILL-SPEC §四）。
- 调用记录：召回可追溯（"为什么这次它想起了这条"）纳入 Context Compiler 的召回理由字段。
- 权限原则原文直接升入宪法第 16 条。
- **任务闭环**（loops.md）：Task Contract 六要素 + 权限阶梯五级 + "活动≠完成"——直接落进 SOURCE-AND-SKILL-SPEC §五（Agent 任务完成判定）与 §六（调用链与 confirmation_policy/human_reserved_level 字段的语义依据）；"Learn carefully"对应 H 塔写入纪律（Agent 执行痕迹不自动成为记忆）；"渐进捕获"支持今日页草稿先于结构化。
- **技能信任清单**（skills.md）：Builder Studio 审查步骤（Phase K）与技能 manifest 校验（Phase J）的现成参照。

## 不适用于本产品的部分

- 〔事实〕xopc 仍以"完成工作"为中心的个人 AI，没有方向形成与成长双循环——**不能借它反推我们的内核**。
- 它是早期项目，代码成熟度与许可证尚未逐文件审查；本轮只借文档表达的结构思想。

## 禁止作出的推论

- 不得因为 xopc 有"用户模型治理"就引入权威 Persona——宪法第 7/8 条与双记忆金字塔"无 Persona"规则不变。
- 不得把"有效性周期"用于 H0（经历不过期）；有效期只作用于理解类条目。

## 与宪法冲突检查

无冲突；第 3/6/7 条（AI 不替人决定、更正与遗忘权、推断不冒充事实）被该参考进一步支持。

## 采用状态

**部分采用**（结构与治理机制层）。落点：宪法第 16 条、MEMORY-ARCHITECTURE-SPEC §四A/§五、SOURCE-AND-SKILL-SPEC §三/§四。
