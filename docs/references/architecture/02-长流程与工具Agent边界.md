# 参考卡 C4 · 长流程编排与工具/Agent 边界（LangGraph / MCP / A2A / OpenHands / Letta）

| 字段 | 内容 |
|---|---|
| 资料类型 | 技术标准与工程参考 |
| 原始来源 | LangGraph（状态图式长流程编排，支持暂停/恢复/人工介入 checkpoint）；MCP（Model Context Protocol，模型-工具连接标准）；A2A（Agent-to-Agent 协作协议草案）；OpenHands、Letta Code（自主软件进化 Agent 与 Harness 实践） |
| 核心观点 | 【事实性描述】长流程需要显式状态图、可暂停恢复与人工确认节点；MCP 把工具暴露为模型可调用的标准化资源；A2A 定义 Agent 间任务委托；自主编码 Agent 依赖隔离执行环境（容器/Harness）+ 快照回滚。 |

## 适用于本产品的部分
- **LangGraph 的"人工介入节点"模式** = 我们的确认门：双循环未来的多步流程（方向发现闭环的"获得机会→选择探索"若由 AI 参与，必须在图上设确认节点）。暂停/恢复语义直接对应暂缓提案的 deferred_at/resumed_at。
- **MCP/A2A 的边界教训** → 三网关分离（ModelGateway 只管模型；ToolGateway 管 MCP/文件/日历/账号；AgentGateway 管 A2A）。编排层决定调谁，网关互不冒充——修正第一轮"MCP 注册进 ModelGateway"的错误设想。
- **OpenHands/Letta 的 Harness 要素** → 软件进化层（I 阶段之后）三要素：隔离执行、测试门槛、快照回滚。当前产品无自修改能力，此卡仅约束未来设计。

## 不适用于本产品的部分
- 现阶段不引入 LangGraph 依赖（我们的双循环用对象状态 + 事件账本表达，复杂度远低于其设计目标）。
- 不实现 MCP 客户端（I 阶段按真实需求接入）。
- 不做 Agent 自主编排产品功能（所有 Agent 动作经确认门）。

## 可转化的产品机制
1. 目标架构应用编排层（DevelopmentService 等）的"图上确认节点"设计原则。
2. ToolGateway/AgentGateway 的未来接口占位（只定义职责边界，不写代码）。
3. 暂缓语义（deferred/resume）与长流程暂停-恢复的模式对齐。

## 禁止作出的推论
- 不因协议存在而提前实现；不把"支持 MCP"当卖点写进当前 UI。
- Harness 语义不得用于绕过确认门（自修改永远在沙箱 + 用户批准之后）。

## 与产品宪法冲突检查
无冲突；其"人工介入节点"实践与主张 1 同构。

**采用状态：部分采用（边界原则与确认节点模式；实现全部后置）**
