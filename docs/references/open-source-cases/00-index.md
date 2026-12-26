# 开源项目参考案例索引（open-source-cases）

> 2026-08-30。依据第三轮《建议一》对 GitHub 个人 AI OS 生态的调研，逐仓访问核实后建卡。
> 隔离纪律：只借结构思想，不搬代码；每卡标注 License 与"不照搬部分"；复用任何代码前过许可证/安全/数据边界审查。

## 项目地图（含核实状态）

| 项目 | 已核实地址 | 最值得参考 | 不照搬 | 核实方式 |
|---|---|---|---|---|
| xopc | [xopcai/xopc](https://github.com/xopcai/xopc)（TS，早期） | 用户理解治理 + **任务闭环（Task Contract/权限阶梯五级/活动≠完成/谨慎入记忆）** + 技能信任清单：候选状态/证据关联/有效期/替代关系/冲突审查/更正优先于再推断/最小上下文发送 | 仍以完成工作为中心，非成长内核 | 已读 README + user-understanding.md + loops.md + skills.md 原文 |
| CORE | [RedPlanetHQ/core](https://github.com/RedPlanetHQ/core) + [docs.getcore.me](https://docs.getcore.me/concepts/scratchpad)（**AGPL-3.0**） | Scratchpad 一天一页（昨日可检索不压迫今天）；两条协作路径分开（勾选=委托任务、@butler=就地问答）；计划批准后才执行 | **AGPL：源码不可并入**；"始终监听"定位；勾选自动变任务并自动认领 | 已读 README + Scratchpad 官方文档原文（2026-08-30 用户提供地址） |
| OwnOrbit AI | [WGJ-Fry/ownorbit-ai](https://github.com/WGJ-Fry/ownorbit-ai)（MIT，v0.1.5-alpha） | Studio 蓝图先行/权限说明/日志/回滚/边界守卫；只读 vault 契约与上下文预算 | 早期 Alpha 不宜作底座；不宣称无人值守自修复 | 已读 README 原文 |
| TencentDB-Agent-Memory | github.com/TencentCloud/TencentDB-Agent-Memory | 分层记忆、渐进展开、证据追溯 | L3 Persona 不引入 | 已卡（architecture/03） |
| ActivityWatch | [ActivityWatch/activitywatch](https://github.com/ActivityWatch/activitywatch)（MIT 系） | Watcher→Bucket→Query 分离架构；本地数据主权；心跳 API | 记录活动 ≠ 识别成长 | 已读 README 原文 |
| SiYuan | [siyuan-note/siyuan](https://github.com/siyuan-note/siyuan)（**AGPLv3**） | 块级知识/双链/API/隐私优先的交互参考、外部知识源 | **AGPL：源码不可并入**；不自研完整编辑器 | 已读 README 原文 |
| Khoj | [khoj-ai/khoj](https://github.com/khoj-ai/khoj)（**AGPL-3.0**，LICENSE 已核） | 文档检索、本地模型、自托管 | **AGPL：源码不可并入**（第三个 AGPL 案例）；主要是问答/第二大脑 | 已读 README + LICENSE 原文 |
| Graphiti | [getzep/graphiti](https://github.com/getzep/graphiti)（Apache-2.0，LICENSE 已核） | 时间化知识图谱：双时间轴/旧事实失效不删除/Episodes 溯源/混合检索 | 图数据库+LLM 抽取对 MVP 过重（思想吸收，实现后置） | 已读 README + LICENSE 原文 |
| Mem0 | [mem0ai/mem0](https://github.com/mem0ai/mem0)（Apache-2.0） | 多层记忆、混合检索（实体/时间/文档多信号） | "Agent 生成事实一等公民"与宪法第 7 条冲突，拒绝 | 已读 README 原文 |
| MCP | [modelcontextprotocol](https://github.com/modelcontextprotocol) | 连接工具/账户/外部数据 | 官方参考服务器明示非生产级安全，不可直接装了就授权 | 见 architecture/02 |
| A2A | a2aproject | Agent 间委托协作 | 自用阶段无必要实现 | 见 architecture/02 |

## 借鉴去向（吸收到哪份规范）

| 借鉴点 | 去向 |
|---|---|
| xopc 用户理解治理（候选/确认/更正优先/冲突审查/最小发送） | 宪法第 16 条 + MEMORY-ARCHITECTURE-SPEC §四A/§五 + SOURCE-AND-SKILL-SPEC §三/§四 |
| 四层推理隔离（事实/观察/解释/主体） | MEMORY-ARCHITECTURE-SPEC §四A |
| ActivityWatch Watcher-Bucket-Query → Source Adapter | SOURCE-AND-SKILL-SPEC.md §二 |
| CORE Daily Scratchpad + 三出口（已核实，AGPL 隔离） | SOURCE-AND-SKILL-SPEC.md §七 |
| 成长行动 vs Agent 任务二分 | SOURCE-AND-SKILL-SPEC.md §五 |
| 技能清单契约（17 字段） | SOURCE-AND-SKILL-SPEC.md §六 |
| OwnOrbit Studio 管线 → Builder Studio | SOURCE-AND-SKILL-SPEC.md §八 + MIGRATION-PLAN Phase K |
| SiYuan → 外部知识源/API（AGPL 隔离） | SOURCE-AND-SKILL-SPEC.md §九 + MIGRATION-PLAN Phase H 注记 |

详细卡：[01 xopc](01-xopc-用户理解治理.md) / [02 CORE](02-CORE-今日页与统一任务.md) / [03 OwnOrbit](03-OwnOrbit-Studio管线与回滚.md) / [04 ActivityWatch](04-ActivityWatch-Watcher-Bucket-Query.md) / [05 SiYuan](05-SiYuan-知识工作台与AGPL隔离.md) / [06 Khoj-Graphiti-Mem0](06-Khoj-Graphiti-Mem0-检索与记忆基础设施.md)
