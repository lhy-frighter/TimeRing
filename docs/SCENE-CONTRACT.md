# 场景契约（Scene Contract）

> 状态（0016 签认后分层）：**治理纪律为正式 v1.0**——场景主动进入、退出必有 SceneReceipt 且回执不是评分、统一治理外壳八项不可省、健康/社交禁区；**SceneManifest/SceneSession/SceneReceipt 的具体字段与状态机保持候选 v0.1**，经 M4E 静态原型与两个真实场景 PoC 修订后才升 v1.0。
> 2026-09-06。定义"场景"这一层：SceneManifest（进入前声明）、SceneSession（运行态）、SceneReceipt（退出回执），以及所有场景共享的治理外壳。配套 CAPABILITY-CONTRACT.md。
> **M4E"静态"定义（0016-C3）**：不是截图，而是固定模拟数据、不联网、不装外部项目，但可真实点击、可进入/退出、可看权限说明、可产生模拟 CandidateEnvelope、可生成 SceneReceipt、可验证场景结果如何返回成长内核。
> 定位：**独立 UI 是"不同房间"，统一治理外壳是"同一把房门钥匙"。** 场景承载体验，能力提供手段，人的内核负责方向与最终确认。

## 一、八层目标架构（依赖只能向下）

```
8 表现与主题层   首页/对话/知识书房/世界视野舱/互动学习室（可多主题、多形态）
7 场景编排层     SceneManifest / SceneSession / SceneReceipt（本契约）
6 能力与技能层   Capability Registry / Skill Runtime（CAPABILITY-CONTRACT）
5 Harness/Builder AgentRuntime（供应商无关端口）/ Builder Worker / 审查流水线
4 上下文与知识调度 Context Compiler / K0–K4 / Evidence（最小上下文+回执）
3 人的成长内核   方向/承诺/行动/反馈/反思/校准（自研，最上位）
2 治理与确认层   权限/候选/授权/审计/擦除/回执
1 数据主权底座   单一写入者/文件存储/迁移/备份/恢复（M3）
```

- 允许依赖方向：场景 → 能力 → 治理接口 → 成长内核 → 底座。
- 禁止：外部项目直读数据库；外部项目直写个人模型；Harness 绕过确认门；场景页面自建另一套用户画像。

## 二、SceneManifest（场景进入前的声明）

| 字段 | 含义 |
|---|---|
| scene_id | 场景稳定标识（world-view / learning-room / knowledge-study / health / social / builder-studio） |
| name | 场景名 |
| human_purpose | 它服务于人的什么过程（感知/理解/判断/行动/反馈/复盘/关系/责任），一句话 |
| entry_type | 进入方式：**默认用户主动进入**（信息密集场景不得主动推送/红点/倒计时） |
| composed_capabilities | 组合的 capability_id 列表 |
| allowed_context | 允许读取的上下文类别（最小集合） |
| forbidden_context | 明确禁读（如健康场景禁读社交记录、学习场景禁读完整个人模型） |
| attention_budget | 注意力预算：整合当前焦点为主，破壁为少量可控预算，远域探索需用户主动开启（0013） |
| memory_policy | 本次记忆策略：临时使用 / 候选沉淀 / 允许长期保存（默认临时，长期需确认） |
| candidate_outputs | 会产出的候选类型 |
| available_exits | 退出/处置方式（含"只记录原始信息、不处理候选"的权利） |
| ui_theme | 允许的独立视觉主题 |
| offline_behavior | 离线/无额度降级 |
| risk_level | 风险等级（健康/社交为高敏，后置建设） |

## 三、SceneSession（运行态，不长期化）

- 每次进入生成 scene_session_id；运行期持有被授权的上下文包与能力票据，**退出即收敛**。
- 场景内不形成第二套画像；场景内的一切"系统对你的判断"都是带状态的候选，不是用户事实。
- 浏览≠兴趣、停留≠价值、使用时长≠成长（继承宪法与 0013）。

## 四、SceneReceipt（退出回执：场景与内核的交接凭证，不是评分）

| 字段 | 含义 |
|---|---|
| scene_session_id / scene_id | 对应会话与场景 |
| entered_at / exited_at | 进出时间 |
| entry_intent | 用户进入时的意图 |
| context_used | 实际读取了哪些上下文类别与来源引用（精简引用，不复制敏感正文，同 C1/G3） |
| capabilities_called | 调用了哪些能力、各自次数/结果状态 |
| external_sources | 用到的外部来源 |
| raw_artifacts | 原始产物（留在场景工作空间） |
| candidate_artifacts | 产生的候选（待确认） |
| confirmed_outputs | 本次已被用户确认的输出 |
| rejected_outputs | 被拒绝/忽略的输出 |
| retained_data | 被保留的数据及去向 |
| discarded_data | 退出即丢弃的临时数据 |
| errors_and_degradation | 错误与降级（离线/额度不足/部分失败，如实记录） |

## 五、统一治理外壳（任何场景都必须可见）

返回内核入口；当前读取范围；当前账户；网络与模型状态；本次是否写入长期记忆；候选托盘；暂停与退出；本次操作回执。视觉可随场景变化，这八项治理控制不可省略。

## 六、场景建设顺序与禁区

**顺序**：①知识与学习 → ②世界探索与信息整合 → ③项目与创业 → ④校园机会与公益 → ⑤健康 → ⑥社交与关系。健康/社交后置（高敏、人性边界复杂）。

- **世界视野舱**：把 World Monitor 类能力重构成"用户主动进入的世界探索"，非主页情报流；定位"在日常里照顾自己，在世界视野中发现可能"。
- **互动学习室**：把 OpenMAIC 类能力重构成"信息→理解→练习→带回现实"；课程/测验不自动建目标、不打成长分。
- **健康场景禁区**：自动诊断、医疗权威替代、情绪/健康评分、未授权读取其他成长记录。
- **社交场景禁区**：偷读通信、对他人建人格画像、自动评价关系质量、以社交数量当成长指标。

## 七、第一条跨场景纵向样例（M5D 已交付，2026-11-18）

```
外部世界信号（arXiv / GitHub 官方公开接口；用户主动、只读、少量、带出处与新鲜度）
  → 用户选择其中一条（一次性跨场景 handoff 票据，TTL 10 分钟，可撤销、不可重放）
  → OpenMAIC 学习拆解（独立 Worker，只收到用户选中的那一条）
  → 行动草稿（候选，不自动成承诺；用户可编辑）
  → ConfirmSceneActionDraft 原子晋升：最小引用 document + Action.why_ref_ids
  → 现实实践（既有 StartAction/CompleteAction 生产路径）
  → Reflection（可延后，多条）
```
这是第一条"外部世界—理解—行动—反思"完整纵向样例，用来检验场景层与内核、治理、Harness 的接缝，不代表要一次建完所有场景。

**跨场景 handoff 契约 v1 冻结（随 M5D）**：`SceneHandoffPackage/Ticket/Evidence`
（`gp-scene-handoff-v1`）只携带用户显式选择的信号严格投影；票据由主进程私有保存、
一次消费、来源退出即撤销；交接后目标场景回执记录 `handoff_evidence`（与
worker/connector 证据互斥）。本契约与能力契约字段自 M5D 起升为 **v1.0**。

**M5D closeout（2026-11-19）**：`handoff_evidence` 增加来源回指四字段
（`source_scene_id/source_scene_session_id/source_run_id/source_candidate_id`），
目标回执与来源回执可按 session/run/candidate 精确连接；接受权威唯一为
`SceneDecide(accept)`（第三轮修订：签票不改变接受状态），同一候选仅允许一张未消费票据
（重复点击返回同一张），已裁决候选禁止交接；学习室必须先展示主进程权威预览
（含将发送的完整有界摘要）才允许启动 Worker。

**M5D closeout 第二轮（2026-11-19，复审收紧接受状态机）**：交接的权威接受路径唯一——
候选必须先经 `SceneDecide(accept)` 才能签票（未裁决候选 `ERR_SCENE_CANDIDATE_NOT_ACCEPTED`、
已忽略候选 `ERR_SCENE_CANDIDATE_DECIDED`），签票本身不再改变候选状态；同一候选仍只允许
一张未消费票据（重复点击原样返回，消费后拒绝再签）。来源场景退出时，未消费票据自动撤销，
对应候选的 accepted 状态与 `candidates_accepted` 计数精确回滚——来源 Receipt 只统计真实
被学习室消费的候选；确认命令的幂等台账登记窗口+草稿归属，跨窗口重放/冲突一律掩蔽为
`ERR_SCENE_DRAFT_UNKNOWN`，并发双确认（同代次、不同键）恰有一次成功。

**M5D closeout 第三轮（2026-11-19，复审收敛预览与接受计数）**：交接预览仅在票据未撤销、
未消费、未过期且来源会话 active 时返回正文；来源场景退出即清除 broker 内交接包正文
（只留最小票据墓碑/审计字段），持旧票据无法再读回标题、摘要或 URL。世界舱 accept 只登记
决策，来源 Receipt `candidates_accepted` 在票据成功消费时恰加一次（未消费从不计数，
`accept→直接退出` 与 `accept→签票未消费→退出` 均为 0）。幂等台账遇 erased 墓碑一律
掩蔽为 `ERR_SCENE_DRAFT_UNKNOWN`（墓碑不携带归属元数据，不泄露键的存在性）。
