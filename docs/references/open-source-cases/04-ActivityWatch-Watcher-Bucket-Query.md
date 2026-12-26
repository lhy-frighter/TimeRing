# 参考卡 04 · ActivityWatch —— Watcher–Bucket–Query 分离架构

> 2026-08-30 建卡。**已核实**：已读 github.com/ActivityWatch/activitywatch 的 README 原文（MIT 系许可证族，本地运行、数据不出本机的时间追踪框架）。
> 标记约定：〔事实〕= README 原文；〔本产品推论〕= 我们的转化。

## 核心观点

〔事实〕ActivityWatch 记录"你在设备上做了什么"，让用户知道自己时间花在哪。架构三层：

1. **Watcher（采集器）**：只负责观察（窗口/编辑器/浏览器等），把心跳事件写入各自的 bucket；采集器之间互不知晓，可独立启停。
2. **Bucket（数据桶）**：按来源分桶存储原始事件，本机存储，用户拥有数据。
3. **Server + Query API**：集中存储与查询，分析逻辑与采集逻辑完全分离。

〔事实〕强调本地、隐私、数据主权；采集器生态可扩展（自定义 watcher 注册新桶）。官方文档站（docs.activitywatch.net）结构已核实：Architecture（server/watchers/依赖图）、Data model（**Buckets / Events / Heartbeats** 三概念）、REST API（**含 REST Security 章节**）、Writing Your Own Watchers、删除敏感数据与数据加密章节——Phase I 若选它做首个连接器，按这些页面精读 API 契约（心跳模型：连续心跳按脉冲窗口合并为事件段）。

## 适用于本产品的部分

- **采集/存储/分析三分离**直接映射为我们的 Source Gateway 管线：连接器（Adapter）只观察并产出标准化信号，Evidence Vault 存储，候选化与解释由内核管线完成——外部信号永不直接写入成长内核（SOURCE-AND-SKILL-SPEC §二）。
- 数据桶思想：每个来源独立 bucket/syncCursor，可单独授权、暂停、撤销、清除。
- 本地数据主权表述与我们宪法第 6 条一致，可作为 Phase I 只读连接器（本地日历/ActivityWatch/本地文件夹）的落点参照。

## 不适用于本产品的部分

- 〔事实/转述〕记录活动 ≠ 识别成长：ActivityWatch 的量化时间统计是行为观测（H1 现象层），它不解释动机、不形成方向——这个解释动作必须留在我们的四层推理隔离内（观察层之上需用户/确认门参与）。
- 屏幕级全量采集对大学生场景过重；只作为**可选**本地 watcher，不默认开启。

## 禁止作出的推论

- 不得把 ActivityWatch 数据自动转成"你效率低/你分心"的评价（违反第 11/12 条）；只能作为 H1 现象陈述或由用户主动调取。

## 与宪法冲突检查

架构思想无冲突；其"量化自我"的产品叙事不引入。

## 采用状态

**部分采用**（架构模式；量化叙事不采用）。
