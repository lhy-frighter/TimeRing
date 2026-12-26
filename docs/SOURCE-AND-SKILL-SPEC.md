# 信息接入与技能生态规范 v0.9（候选协议，2026-08-30 M1B 已签认；纵向样例+两轮自用后升 v1.0）

> 2026-08-30。上位：PRODUCT-CONSTITUTION.md（第 3/6/7/13/16 条）、HUMAN-KERNEL-SPEC.md（§十/§十一/§十二/§十四）、MEMORY-ARCHITECTURE-SPEC.md。
> 来源：第三轮《建议一》（GitHub 生态调研）+ 逐仓核实（references/open-source-cases/）。借鉴 ActivityWatch（Watcher–Bucket–Query）、xopc（用户理解治理与最小上下文）、OwnOrbit（Studio 管线/回滚/预算）、CORE（今日页，仓库未核实）、SiYuan（外部知识源，AGPL 隔离）。**只借结构思想，不搬代码。**
> 实施纪律：本规范在对应 Phase 启动前不产生任何代码文件；落地时原子完成（Schema + union 注册 + 迁移 + 存储 + 视图 + 测试）。

---

## 一、为什么需要中间运行层

现有系统已有：产品宪法、人的内核、十二类对象、事件账本、AI 确认门、方向形成与成长双循环、模型网关雏形。

当前最大的空白不是再增加目标、健康、知识等页面，而是**缺少连接这些页面的运行层**。接入日历、课程表、邮件、GitHub、健康数据之前，必须先补齐七件事：

1. 统一的"信息进入系统"流程（§二）；
2. 证据与人的理解之间的隔离（§三，细则在 MEMORY-SPEC §四A）；
3. 真正的 Context Compiler（§四）；
4. 成长行动与 Agent 任务的区分（§五）；
5. 今日页与"Home 只是投影"（§七）；
6. 技能本身的正式契约（§六）；
7. Builder Studio 的隔离边界（§八）。

## 二、Source Gateway 与 Source Adapter 契约

**原则：连接器只观察，永不解释；外部信息永不直接写入成长内核。**

借鉴 ActivityWatch 的"采集器只写入数据桶、服务端负责存储查询、分析逻辑与采集逻辑分离"——该架构已被大规模验证。

### 接入管线（唯一合法路径）

```
用户/文件/日历/账户/设备/Agent 结果
        │
        ▼
   Source Gateway
   授权 · 同步 · 标准化 · 去重 · 敏感识别
        │
        ▼
    Evidence Vault（原始证据库）
   原始证据 · 来源 · 时间 · 可擦除正文（事件双体结构）
        │
        ▼
候选知识 / 候选事件 / 候选行动（全部带来源与状态=pending）
        │
        ▼
     用户确认（确认门）
        │
        ▼
     才进入成长内核（K 塔或 H 塔，按对象类型）
```

### SourceAdapter 契约（目标接口，Phase I 落地）

```
SourceAdapter {
  sourceId        // 来源类型（local-calendar / ics / activitywatch / local-folder / siyuan-api …）
  accountId       // 同一来源可多账户
  scopes          // 授权范围（只读字段清单）
  syncCursor      // 增量同步游标，可重放
  read()          // 只读拉取原始信号；默认只读，写操作单独授权（OwnOrbit 守卫式连接器）
  normalize()     // 标准化为 SourceItem：来源/时间/类型/正文引用/敏感标记
  revoke()        // 撤销授权并触发该来源数据的四范围清除（HUMAN-KERNEL-SPEC §九）
}
```

规则：
1. 每个 Adapter 独立启停、独立授权、独立清除（数据桶思想）。
2. Adapter 产出一律先落 Evidence Vault，状态 pending；**任何 Adapter 不持有内核对象写权限**。
3. 撤销 = scopes 失效 + syncCursor 作废 + 该来源 SourceItem/Evidence 按四范围清除。
4. 第一批连接器全部只读（Phase I）：本地日历/ICS、课程表、ActivityWatch、本地文件夹——四选一先证明"不手动记录一切"可用，且外部信号不自动变成人格判断。

## 三、证据与理解的隔离（四层推理）

细则已写入 MEMORY-ARCHITECTURE-SPEC §四A。此处只立管线纪律：

- Source Gateway 与 Agent 产出只能停在**事实层/观察层**；
- **解释层**（AI 假设）一律候选态，标注"AI 联想/假设"；
- **主体层**（用户是否认可）只有确认门能写入；
- 禁止跨层坍缩：`连续三次没参加社团活动`（事实）→ `都发生在考试周`（观察）→ `可能是时间冲突，不一定是不喜欢社交`（AI 假设）→ `我仍重视社交，但目前优先完成考试`（用户确认）。**不得直接生成"用户缺乏社交动力"。**

## 四、Context Compiler（上下文编译器）

现状只把几个对象拼成情境摘要；接入大量资料后，这必须成为独立服务。目标输出：**有预算、可追溯的上下文包**。

```
当前任务
+ 用户授权范围
+ 相关知识（K 塔切片）
+ 阶段性个人理解（H 塔切片，H3 需显式标记"已确认"，H2 标记"假设"）
+ 现实限制（处境层）
+ 反例与不确定性
+ 本次允许使用的工具
→ ContextPackage
```

每条被编入的内容必须可回答（xopc 最小上下文发送原则）：

| # | 问题 | 字段 |
|---|---|---|
| 1 | 从哪来 | source（来源 ID + 原文定位） |
| 2 | 可信度 | confidence |
| 3 | 用户确认等级 | confirmation_level（pending/hypothesis/user-confirmed） |
| 4 | 有效期 | valid_until / review_at |
| 5 | 隐私范围 | privacy_level |
| 6 | 能否发给云模型 | cloud_eligible（本地/云分流依据） |
| 7 | 哪些技能可读 | readable_by（技能白名单） |
| 8 | 预算 | token_budget（超预算时的裁剪规则必须透明） |
| 9 | 为什么被召回 | recall_reason（召回理由，可追溯） |
| 10 | 反例 | counter_evidence_ids（不得只给支持证据） |

这是本地模型、云模型、Agent 与外部技能**共享同一内核**的关键。

## 五、成长行动 vs Agent 任务（两类对象不得合并）

解决"AI 把事情做完了，但人没有成长"的问题。二者可连接，但**永不混为一种完成率**。

| | 人的成长行动（Action） | Agent 任务（agent_task，Phase H 目标规范预留） |
|---|---|---|
| 谁经历 | 用户本人真实经历 | 可委托给 AI/技能 |
| 例子 | 和导师交流、参加志愿、完成演讲、尝试项目、修复关系、承担一次决策的结果 | 整理课程资料、分析文档、搜集志愿机会、生成思维导图、搭小工具、比较开源项目 |
| 完成判定 | 现实结果 + 成长证据（复盘认可） | 执行回执（验证计划 + 结果证据），"做了很多步骤"≠完成 |
| 计数 | 出现在成长页（H 塔） | 出现在执行日志/回执（K 塔/证据） |

连接关系（单向）：

```
成长行动
  └─ 可派生若干 Agent 辅助任务
       └─ Agent 返回执行回执（证据）
成长行动仍需用户真实行动
  └─ 用户返回现实结果与成长证据
```

Agent 任务**永不反向派生**成长行动完成；成长行动页不显示任何"AI 代完成"进度。

### 行动契约与行动回执（0007 升级：Task Contract → Action Contract）

每个 Agent 任务/技能调用启动前先立**行动契约**（合并 xopc Task Contract 与第四轮建议三 ActionContract）：

```
ActionContract {
  intentionRef         // 内核意图：来源于哪个问题/目标/承诺（映射 Action.why_ref_ids / commitment_ref_id）
  whyItMatters         // 为什么要做
  owner                // 用户 / AI / 共同承担——与"成长行动 vs Agent 任务"二分对齐
  objective            // 目标（期望结果 expectedOutcome 并入此语义）
  acceptance_criteria  // 完成标准 + successEvidence（用什么证据验收）
  deliverables         // 交付物
  boundaries           // 边界（不做什么）
  authority            // 权限（权限阶梯定级）
  humanReservedSteps   // 必须由人完成的部分（FRICTION-SPEC 人类保留事项的逐行动落地）
  authorizedScope      // 数据和工具权限（与技能 manifest 的 data_scope/filesystem_scope 交集校验）
  verificationPlan     // 验证计划
  stopConditions       // 何时必须停止（越界/异常/用户叫停）
}
```

结束时返回**行动回执**：

```
ActionReceipt {
  contractId, actualActions, toolsUsed, dataAccessed,
  artifactsProduced, resultEvidence,
  unresolvedIssues, sideEffects, needsHumanJudgment
}
```

由此形成完整回路：

```
内核意图 → 行动契约 → 脚手架执行 → 行动回执 → 对照验收 → 更新知识/行动/方向假设
```

"做了很多步骤"永远不等于完成——完成 = 验证计划通过 + 回执成立。回执与契约的差值正是"知行校准"的输入：`needsHumanJudgment/sideEffects/unresolvedIssues` 非空时必须回到用户。

**边界**：行动契约只管**可委托的执行**（Agent 任务与技能调用）。人的成长行动不契约化——它只用轻量关系字段（why_ref_ids / commitment_ref_id / gap_reason / next_resolution，kernel 已实现），否则"和导师交流"也要先填表格，就成了新的官僚摩擦。

**权限阶梯五级**（"一个有把握的推断不会自动扩大权限"）：

```
Observe（只观察）→ Remind（提醒）→ Propose（提议）
→ Execute after confirmation（确认后执行）
→ Auto-execute（仅限被明确授权的低风险动作）
```

技能的 `confirmation_policy` / `human_reserved_level`（§六 manifest）就是这五级的字段化；默认落在 Propose 及以下，升级须用户明示。

**谨慎入记忆（Learn carefully）**：Agent 执行痕迹（步骤、日志、产物）默认只留在证据层，**不自动变成 H 塔记忆**；只有 AI 审慎提案的"关于用户的持久更正"才作为候选过确认门。

## 六、技能清单契约（Skill Manifest）

三网关（Model/Tool/Agent）之外，技能本身必须有正式契约。每个外部技能安装前声明：

```
id / name / version
capabilities            // 能力清单
input_schema            // 输入 schema
output_schema           // 输出 schema
required_accounts       // 需要哪些账户授权
data_scope              // 可读数据范围
network_access          // 网络访问（本地/域名单/无）
filesystem_scope        // 文件系统范围（路径白名单）
risk_level              // 风险等级
human_reserved_level    // 触碰哪些人类保留事项（FRICTION-SPEC）
confirmation_policy     // 哪些动作需逐次确认
knowledge_scope         // 可触达哪几层 K/H 切片
artifacts_produced      // 产生什么产物
rollback_supported      // 是否支持回滚
health_check            // 健康检查
```

调用链（内核永不直接把知识库交给技能）：

```
内核判断需要
→ Context Compiler 生成最小上下文
→ Permission Engine 检查权限（对照 manifest）
→ ToolGateway 调用 MCP/本地工具
→ 产生执行日志与产物
→ 用户验收
→ 决定是否沉淀为知识（K 塔）或成长证据
```

- MCP 适合连接"工具和数据"；A2A 适合"能独立规划执行的 Agent"，出现多个独立 Agent 之前不实现。
- MCP 官方参考服务器明示示例非生产级安全：**不能看到 GitHub 项目就直接安装并授予全部文件权限**。

## 七、今日页与"Home 只是投影"

### 投影原则（xopc）

**Home 只是投影，不是另一份数据存储。** 页面不得自己排序、自己保存业务状态、与内核形成双源数据。今日页的一切内容 = 内核视图 + 会话级草稿（草稿落账本前只是草稿）。

### 一天一页（CORE，仓库未核实，结构参考）

```
今天发生了什么（今日事件/完成，来自账本投影）
我现在在意什么（自由速记 → 探索三出口）
什么需要我亲自判断（confirmation_gate 待办 + 责任性决定）
什么可以交给 AI（Agent 任务候选）
什么适合一起完成（陪练/共创模式）
今天最小的现实行动（来自 goal(exploring)/commitment 投影）
等待我确认的候选理解（pending proposals）
```

昨日内容可检索，但**不自动滚入今天**（无债务感；宪法第 10 条）。

### 协作三方式（宪法第 13 条的主页面交互化）

> 命名澄清（M1A v1.1 评审）：**探索三出口**（只记录 / 先完成必要任务 / 愿意探索，HUMAN-KERNEL-SPEC §五）保护"不被分析权"，属于方向探索层；本节的**协作三方式**（自己完成 / 与 AI 协作 / 委托 AI）解决人机执行权分配。两者先后出现、不得混用：

```
写下一件事
  ↓ 探索三出口：是否继续分析？
  ├─ 只记录（不分析）
  ├─ 先完成必要任务
  └─ 愿意探索
        ↓ 若形成行动
协作三方式：如何完成？
  自己完成 / 与 AI 协作 / 委托 AI
```

用户写下任何一件事后，系统提供协作三方式，**不做预判**：

1. **自己完成** → 成长行动（可派生 Agent 辅助任务）；
2. **与 AI 协作** → 脚手架/陪练/共创；
3. **委托 AI** → Agent 任务（需确认执行范围）。

默认不选中任何一项；探索三出口与协作三方式均始终可达（可达性是 D0 验收指标）。

细化（借鉴 CORE Scratchpad 已核实设计，references/open-source-cases/02）：
- "与 AI 协作"内的就地问答与"委托 AI"的委托任务是**两条刻意分开的路径**：前者回答落在原段落上下文里、每段只触发一次（防打扰）；后者先由 AI 起草计划、**计划经用户批准才执行**。
- 与 CORE 的关键差异：CORE 的 `[ ]` 勾选行自动变成任务并自动认领；本产品不做自动拾取——"写下一件事"本身可能就是成长行动的起点，协作三方式由用户显式选择。
- 昨日未结事项仍可检索，但不自动滚入今天（CORE 官方文档对"why a daily page"的论证与本产品一致）。

## 八、Builder Studio（软件自生长，隔离边界）

参考 OwnOrbit Studio：蓝图先行、权限说明、日志、版本回滚、不宣称无人值守自修复。

```
成长内核
  ↓ 提出能力缺口
Builder Studio
  ↓ 搜索/导入开源项目（GitHub 导入）
隔离工作区
  ↓ 许可证、安全、依赖和权限审查（AGPL 等传染性许可证阻断）
Code Agent 适配
  ↓ 自动测试和差异预览
用户验收
  ↓
安装成技能（进入 §六 manifest 管控）
```

**六不可改（0008 修订表述）**：Code Agent **不得直接修改**以下六项——1. 产品宪法；2. 人的内核规则；3. 主数据 Schema；4. 权限系统；5. 审计账本；6. 备份与删除逻辑。**但"不可直接修改"≠"永远不能修改"**：用户批准的核心变更提案，经独立分支、差异审查、迁移测试、回滚验证后可以修改——冻结的是"AI 不能直接改"，不是"永远不能改"。Code Agent 只能在隔离工作区生成技能，经测试和批准后安装；蓝图（要做什么、申请什么权限）先于代码展示给用户。
Builder Studio 验收表述：在明确威胁模型与攻击用例范围内全部阻断、未发现已知绕过，并以系统权限、独立工作目录、网络限制、版本回滚形成多层防护；不以"100% 阻断"绝对表述作为验收。M5 是否启动按证据决定：核心闭环经过至少两轮真实使用且出现真实能力缺口。

## 九、知识底座自研边界

- MVP 只需：SQLite 存结构化记录 + 本地文件存原稿与派生文件 + 全文检索；向量索引后置；Graphiti 式时间图谱等数据规模证明必要后再考虑。**不要一开始同时上 SQLite、向量库、知识图谱和 Git 版本库。**
- 不自研完整块编辑器：SiYuan 已验证该形态。SiYuan 定位为 UI 参考 + 外部知识源（API/MCP 只读接入）；**AGPL-3.0，源码永不并入**。
- K 塔管线：原稿 → 可定位内容块 → 原子知识点（source_locations）→ 主题聚合 → 摘要/思维图/推荐资料（候选）→ 用户确认 → 经实践验证（K4 关联真实行动）。
- **开放本地知识底座（2026-08-30 增补，DECISION-LOG/0011 已签认；升 v1.0 并入正文）**：①**原稿原生保留**（PDF/图片等保留原生格式或不可变引用，转换稿不覆盖原稿），用户创作与文本派生优先 Markdown，可迁移元数据用 YAML/JSON（仅可公开可迁移子集，确认/权限/隐私/擦除权威在账本），JSON Canvas 仅为思维图交换格式之一、非唯一内部关系模型。②存储按四层分工并各有事实权威：原始来源层（输入事实）/ 治理与事件层（确认授权隐私擦除事实，永久 ID 在此、文件路径不作永久 ID）/ 派生索引层（只检索加速，可删除可重建、永非唯一真相）/ 成长内核层（当前有效方向承诺实践状态）。③双链/标签/相似度/图谱边只表达**关联候选**，不得自动推导人格、价值观、成长阶段或行动优先级；参与推理的关系必须带来源、关系类型、置信状态与用户确认记录，不替代证据链与确认门。"Obsidian 兼容"仅指开放格式互操作，不依赖/不内嵌其专有运行时，详见 references/open-source-cases/06。

## 十、调整后的完整目标架构（总图）

```
用户 / 文件 / 日历 / 账户 / 设备 / Agent 结果
                     │
                     ▼
              Source Gateway
      授权 · 同步 · 标准化 · 去重 · 敏感识别
                     │
                     ▼
               Evidence Vault
         原始证据 · 来源 · 时间 · 可擦除正文
              │                 │
              ▼                 ▼
       知识记忆 K0–K4      成长记忆 H0–H4
              │                 │
              └──────┬──────────┘
                     ▼
              Human Growth Kernel
  主权核心 · 现实处境 · 开放个人模型 · 发展导航
  方向循环 · 行动循环 · 责任形成 · 使命假设
                     │
                     ▼
               Context Compiler
   权限 · 隐私 · 有效期 · 证据 · 反例 · Token 预算
                     │
          ┌──────────┼───────────┐
          ▼          ▼           ▼
   ModelGateway  ToolGateway  AgentGateway
   本地/云模型      MCP       A2A/Code Agent
          └──────────┼───────────┘
                     ▼
             Workflow & Sandbox
       计划 · 确认 · 执行 · 验证 · 回执 · 回滚
                     │
                     ▼
               Projection UI
  今日页 · 探索页 · 行动页 · 知识页 · 成长页 · Studio
```

与 TARGET-ARCHITECTURE v2.2 同步（该文档负责分层权威定义，本文负责运行时契约）。

## 十一、第一条纵向样例（Phase H+I 的验收场景）

```
导入课程大纲与本地日历
→ 生成可追溯的课程知识（K 塔）与时间事件（证据）
→ 用户确认本周必须任务
→ 系统识别一个可探索的方向机会（候选，标注 AI 联想）
→ 用户选择亲自完成的现实行动
→ AI 辅助搜集和整理资料（Agent 任务 + 回执）
→ 用户完成行动并记录结果
→ 周复盘形成方向假设
→ 用户确认是否更新开放个人模型（H2→H3）
```

这条链同时验证：知识库、非文档信息接入、目标与现实任务、AI 辅助、成长性摩擦、行动证据、方向形成、个人模型更新、数据追溯与确认——九项全部命中才算 H/I 完成。

## 十二、验收要点（并入 D0 补充与 Phase H/I/J/K）

1. 任一 Adapter 撤销后，其来源数据按四范围清除，内核对象无残留引用。
2. 外部信号 → 成长内核之间**抽查零直写**（必须经 Evidence Vault + 确认门）。
3. 任一 AI 解释可回溯到事实层与观察层；四层不得坍缩（抽检）。
4. ContextPackage 每条内容能回答 §四的十个问题；超预算裁剪规则可见。
5. 成长行动页出现任何"AI 代完成"进度即为违规。
6. 技能无 manifest 或 manifest 与实际行为不符 → 拒绝安装/运行。
7. Builder Studio 对六不可改清单的写入尝试，在明确威胁模型与攻击用例范围内全部阻断、未发现已知绕过，并以系统权限、独立工作目录、网络限制、版本回滚形成多层防护（0008 统一口径）；阻断尝试留审计。
