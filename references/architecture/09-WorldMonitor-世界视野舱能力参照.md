# 09 · 世界视野舱能力参照（M5C 事实卡，closeout 修订版）

> 本文件是 M5C「世界视野舱」的 P0 事实卡。初版（2026-11-18）针对 World Monitor
> 官方 Hosted API；**closeout 裁决（m04527）后，World Monitor 降级为设计参照，
> 不再作为运行时依赖**。现行数据链为产品自有的只读连接器，直连 arXiv 与 GitHub
> 官方公开接口。本文保留 World Monitor 核验记录作为设计参照与授权边界证据。

## 一、结论（closeout 裁决 m04527）

- **不购买 World Monitor API，不自托管其 AGPL 服务，停止匿名令牌产品接入。**
- 原因：World Monitor 官方明确 API/MCP/输出受独立 EULA 管辖
  （`docs/license.mdx`、`worldmonitor.app/docs/eula`、`public/developers.md`）——
  free/anonymous 访问仅限个人评估研究，**不覆盖产品用途、超额程序化访问与再分发**；
  源码 AGPL-3.0 与 Hosted API/输出许可是两套边界。
- 处置：`CapabilityManifest` 数据源整体替换；删除 `wms_` 匿名令牌铸造生产路径；
  World Monitor 仅保留为设计参照（聚合器/情报面板的展示形态与信号分类学）。

## 二、现行数据链（官方公开一手来源，免凭据）

```text
世界视野舱（world_exploration 场景，用户显式进入）
→ 产品自有只读连接器（electron/lib/scene/world-connector.cjs，每次运行新建）
→ arXiv 官方 Atom API（export.arxiv.org/api/query）
→ GitHub 官方公开搜索 API（api.github.com/search/repositories）
→ WorldSignal 统一格式（freshness_basis=published_at；缺发布时间/缺出处一律丢弃）
→ 用户逐条「稍后深入 / 这次忽略」
→ Connector SceneReceipt（仅计数 + 稳定标识 + 端点路径）
```

| 项 | 值 |
| --- | --- |
| 出站域名白名单 | `export.arxiv.org`、`api.github.com`（来自 `WORLD_CABIN_CAPABILITY_MANIFEST.network_access.allowlist`） |
| arXiv 端点 | `GET /api/query?search_query=all:"artificial intelligence"&sortBy=submittedDate&sortOrder=descending&max_results=…`（Atom XML，`published` 时间戳） |
| GitHub 端点 | `GET /search/repositories?q=topic:artificial-intelligence+created:>…&sort=stars&order=desc&per_page=…`（JSON，`created_at` 时间戳；需 `User-Agent` 头） |
| 凭据 | **无需任何凭据**（无令牌、无 API Key、无 Secret Broker 需求） |
| 连接器状态 | 无跨场景状态：每次运行新建实例，退出即弃（closeout P0-2） |
| 新鲜度 | `freshness_basis='published_at'`；24h 窗仅 fresh，7d 窗 fresh+recent；stale/不可判一律不展示（P1-2） |
| capability_id | `world-cabin-connector`（category=connect，read=external_public_signals，write=scene_workspace，source_projects=[]） |
| 适配器版本 | `m5c-adapter-v1`（常量名 `WORLDMONITOR_ADAPTER_VERSION` 为历史遗留命名） |

## 三、World Monitor 设计参照核验记录（2026-11-18，仅参照，不接入）

| 项 | 值 |
| --- | --- |
| canonical URL | https://github.com/koala73/worldmonitor |
| pinned commit_sha | `9b5c6881ce79711ea59c5e30244a0087ffe9d4b7`（40 位，main 分支 HEAD，2026-11-18 核验，GitHub 签名提交） |
| 源码许可 | AGPL-3.0（"AGPL-3.0-only for the source code"） |
| Hosted API 许可 | 独立 EULA（free/anonymous 仅限个人评估研究；产品用途/超额程序化访问/再分发需另行授权） |
| 维护状态快照 | 极活跃（90,856 stars；created 2026-01-08；pushed 2026-11-18） |
| 官方站点 | https://worldmonitor.app（变体：tech/finance/commodity/energy 等） |
| 接口面 | REST `https://api.worldmonitor.app`（OpenAPI 269 路径，全部要求 `X-WorldMonitor-Key`）；MCP `https://worldmonitor.app/mcp`；CLI/SDK 多语言 |
| 匿名会话协议（仅作研究探针参考） | `POST {base}/api/wm-session` body `{}` → `wms_` 前缀短时令牌（~12h），置于 `X-WorldMonitor-Key` |
| 借鉴的信号分类学 | 事实报道/观点/分析/系统推断 + 出处 + 新鲜度；聚合器摘要不得冒充已验证事实 |

## 四、传输通道（本环境实测）

- 本沙箱内 Node 直连（`fetch`/`https`）出站被网络策略按域名拦断（`*.worldmonitor.app`
  全 RST；arXiv/GitHub 官方域直连可达）。
- **Electron 主进程 `net.fetch`（Chromium 网络栈，遵循系统代理）实测 200**。
- 结论：生产连接器必须运行于 Electron 主进程并使用 `net.fetch`（main-only）；
  单测注入 `fetchImpl`；renderer 永远不直接 fetch。

## 五、接入等级（L0–L6）

**L2 —— 官方 API 隔离消费**：官方公开接口 + 只读 HTTPS + 域名白名单网关 +
一次性票据 + 审计（不 vendor 源码，因此不适用 L3）。

## 六、禁采清单（违反即 fail-closed / 停线）

- 复制/vendor World Monitor 的 AGPL 源码进产品仓库；运行期 clone；
- 抓取网页 HTML 冒充正式接口；
- 恢复 World Monitor Hosted API 的匿名令牌产品接入（除非取得官方授权并走 Secret Broker）；
- 订阅制工具（需付费 entitlement）；
- 把聚合器摘要/社交帖子冒充已验证事实；
- 用户画像、风险评分、成长分、后台轮询、自动推送；
- 任何用户 API Key 落地（现行数据链无需凭据；将来接付费能力必须走 Secret Broker）。

## 七、本片适配层

- 适配器版本：`m5c-adapter-v1`；
- 执行形态：**主进程受控连接器**（非独立进程——本片不执行任何第三方代码，仅出站只读
  HTTP；隔离由 NetworkGateway 域名白名单 + 一次性票据 + M5A 审计承载）；
- 输出：官方响应 → 严格 `WorldSignal` 规范化（provider/original URL/published_at/
  observed_at/freshness_state/freshness_basis/source_kind/statement_kind）→ ≤8 条进入
  场景托盘；`source_refs` 不承载外部 URL（外部出处走 WorldSignal 自有字段）；
- 事实卡与 Manifest 登记见 `packages/kernel/src/services/scene-protocol.ts`
  （`WORLD_CABIN_CAPABILITY_MANIFEST`），由 M5A 注册中心在运行期强制核验；
  World Monitor 不再登记为外部项目事实卡（`source_projects=[]`）。
