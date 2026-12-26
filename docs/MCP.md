# TimeRing MCP（多连接 · 六工具）

让支持 Streamable HTTP 的 MCP 客户端（iPad 上的 Minis、Claude Desktop、Cursor、自己写的脚本）读到**你逐条授权给某一条连接**的内容：今天的排期、本周排期、行动清单、旧经验、资料摘录，以及（单独开启后）提交一条**待你确认**的行动草稿。

- 工具：六个，见 §1；每条连接只看到自己被授权的那几个
- 传输：Streamable HTTP 子集，`POST /mcp`（JSON-RPC 2.0）
- 绑定：`127.0.0.1`（仅本机回环），不自动监听公网
- 认证：`Authorization: Bearer <连接令牌>`，逐连接常量时间比较
- 默认：**关闭**；令牌只在新建/轮换时显示一次
- 隔离：每条连接独立凭据、独立工具授权、独立对象范围、独立期限；A 的连接读不到 B 的条目
- 自主程度：四档（只读 / 建议 / 协作 / 自定义），**默认只读**，见 §2.0

---

## 1. 六个工具

| 工具 | 类型 | 参数 | 返回 |
| --- | --- | --- | --- |
| `timering_today` | 只读 | 无 | 今天：`date`、`timezone`、`as_of`、`items[]`、`next_item`、`note` |
| `timering_week` | 只读 | 无 | 本周（周一起 7 天）：`week_start`、`week_end`、`timezone`、`as_of`、`days[{date,items,note}]` |
| `timering_list_actions` | 只读 | `limit`（1–50，默认 20） | `items[{id,title,status,due_date,planned_start,planned_end}]`、`truncated`、`note` |
| `timering_recall_experience` | 只读 | `query`（必填，≤200）、`limit`（1–10，默认 5） | `items[{id,summary,applicable_reason,source{reflection_id,action_id,label}}]`、`note` |
| `timering_search_knowledge` | 只读 | `query`（必填，≤200）、`limit`（1–10，默认 5） | `items[{id,title,excerpt,source_ref}]`、`note` |
| `timering_propose_action` | 提交草稿 | `title`（必填，≤200）、`request_key`（必填，≤120）、`due_date`（≤40）、`rationale`（≤500） | `proposal_id`、`status:'pending'`、`duplicate`、`note` |

要点：

- **未授权的工具在客户端眼里不存在**：`tools/list` 只返回这条连接被勾选的工具；调用未授权工具得到 `-32602 Unknown tool`，不区分「没这个工具」和「没给你这个工具」。
- **参数严格**：未声明的字段、缺失必填、超范围数值一律 `-32602`。工具不接受调用者传入日期、档案、路径或任意原始 ID。
- **不编造**：没有匹配结果时返回空列表 + 明确说明（`没有匹配且仍然有效的已授权经验` / `没有匹配的已授权资料` / `没有已授权的行动` / `今天没有共享的排期`）。
- **失效即排除**：已擦除、已归档、`valid:false` 的来源不会出现在检索结果里；不会先查全库再告诉你「命中 12 条但只给你 2 条」。

### 1.1 `timering_today` 的字段

| 字段 | 说明 |
| --- | --- |
| `date` | 桌面当前本地日（`YYYY-MM-DD`） |
| `timezone` | 桌面时区（如 `Asia/Shanghai`） |
| `as_of` | 本次查询时刻，带偏移 |
| `items[]` | 已授权条目：`id`（本次结果内短编号）、`title`（授权短名）、`start`/`end`（带偏移）、`planned_minutes`、`status` |
| `next_item` | 下一项，引用 `items[].id`。只取**还没结束**（`end > as_of`）的条目；已过去但未完成的仍在 `items[]` 里，只是不再算下一项 |
| `note` | 空列表时明确写「今天没有共享的排期」 |

`status` 取值：`running`（已开始未结束，排最前）、`scheduled`、`completed`（保留可见，永不作为下一项）。

跨午夜沿用日历切段：23:30 开始、次日 00:30 结束的排期切成两段显示，**原预计时长不变**（不做剩余时间推算）。

### 1.2 `timering_propose_action` 是「提案」不是「建行动」

- 只生成一条**待确认提案**，进桌面端「AI 连接」面板顶部的待确认列表。
- 你在桌面点「接受」才会走既有的 CreateAction 提交门禁创建正式行动；点「拒绝」只关闭提案。
- **幂等**：同一条连接 + 同一个 `request_key` 重复提交只形成一份提案（第二次返回 `duplicate:true`）；同一个 `request_key` 但标题/日期/理由不同会被拒绝（`idempotency_conflict`），不会覆盖已有提案。
- 它不改排期、不改状态、不代替你确认。

---

## 2. 桌面端怎么开

1. 打开 **我的 → 模型与数据 → AI 连接**，点「开启共享」。记下界面显示的本机端点。新签发的令牌只显示一次，点「复制令牌」。
2. 在「共享清单」里勾选愿意提供给外部助手的内容。排期分为「今天」和「本周」，两处各自选择。「经验」来自复盘，「资料」来自已确认的知识，后者只提供标题、短摘录和来源编号。
3. 给不同助手使用不同的连接。可以使用已有连接，或点「添加连接」并复制它自己的令牌。在该连接下选择工具和有效期。
4. 选择「仅我选中的条目」时，还要展开连接，从共享清单里勾选它可以读取的具体内容。**新连接默认只读，尚未选择条目时会读到空列表。** 选择「共享清单全部」会让这条连接的已授权工具也能看到以后新增的相应内容。
5. 在客户端填入端点和这条连接对应的令牌。同一台电脑使用面板显示的本机地址，iPad 上的 Minis 按第 4 节和第 6.1 节配置私网 HTTPS。

例如，给电脑上的编程助手开放一条复盘，给 iPad 只开放一条今日排期。两条连接都选「仅我选中的条目」，各自勾选对应内容。若只想让 iPad 查询今天，再把这条连接的工具限定为 `timering_today`。

> 无需先迁移档案即可共享。桌面端关闭后服务停止，重启默认关闭共享，共享清单需要重新勾选。令牌属于连接，同一客户端的多段对话可能共用它。

### 2.0 自主程度（四档）

| 档位 | 工具 | 默认范围 | 能做什么 |
| --- | --- | --- | --- |
| **只读**（默认） | 五个只读工具 | 仅我选中的条目 | 查询已授权内容 |
| **建议** | 只读 + `timering_propose_action` | 仅我选中的条目 | 另可提交行动草稿，等你在桌面确认 |
| **协作** | 只读 + `timering_propose_action` | 共享清单全部 | 面向整个共享清单，创建正式行动仍需你确认 |
| **自定义** | 逐项勾选 | 由你设置 | 例如，只分享今天的两条排期 |

档位是工具和内容范围的组合。手动调整后，界面按实际权限显示档位。切换档位会使先前的共享快照失效。旧版单配对迁移来的连接仍只能使用 `timering_today`，需要更多工具时请添加新连接。

### 2.1 每条连接能单独做的事

| 动作 | 效果 |
| --- | --- |
| 暂停 | 这条连接立刻不可用（`connection_paused`），令牌保留；其它连接不受影响 |
| 恢复 | 重新可用；暂停期间被清掉的快照由渲染端下一次心跳补回 |
| 轮换令牌 | 旧令牌立刻失效（401），新令牌只显示一次；端口与范围不变 |
| 修改工具/范围/期限 | 立刻作废旧快照（`scope_rev` 自增），客户端下一次查询要等新快照 |
| 删除 | 移除连接与它的待确认提案；令牌随之作废 |
| 一键停止全部 | 所有连接立刻失效，服务停止监听 |

顶部另有：**开启/暂停共享**（总开关，关掉时所有连接都得到 `sharing_disabled`）、**轮换令牌**（针对「本次共享」这条内置连接）、**撤销配对**（删掉内置连接与凭据文件）。

### 2.2 落盘规则

- 连接清单写 `%APPDATA%\growth-partner\gp-mcp-pairing.json`（`mode 0600`），令牌用 Electron `safeStorage` 加密；系统不支持加密时令牌只在内存里，重启即失效。
- **只有「长期有效」的连接会落盘**；「本次会话 / 24 小时 / 7 天 / 30 天」的连接只活在本次运行里，重启后消失（这是刻意的：短期授权不该在磁盘上留痕）。
- 授权池（勾了哪些条目）存在渲染端 localStorage 的 `gp:mcp-sharing-v1`；冷重启会清空，需要重新勾选。

---

## 3. 通用接入（任何 MCP 客户端）

三件事：URL、Header、工具名。

```text
URL     http://127.0.0.1:8787/mcp           # 桌面上自测
        https://<设备>.<tailnet>.ts.net/timering/mcp   # 跨设备，见 §6.1
Header  Authorization: Bearer <这条连接的令牌>
```

最小握手序列（Streamable HTTP 子集，无 SSE 推送流）：

```text
POST /mcp  initialize                     → protocolVersion 2025-06-18, serverInfo timering-mcp/1.1.0
POST /mcp  notifications/initialized      → 202（无 body）
POST /mcp  tools/list                     → 只含本连接被授权的工具
POST /mcp  tools/call {name, arguments}   → content[0].text 是 JSON 字符串，structuredContent 是同一个对象
```

- `Accept` 建议带 `application/json, text/event-stream`（多数客户端默认如此）。
- 服务端不支持 `GET /mcp`（405）、`DELETE /mcp`（405）、其它路径（404）；请求体上限 64 KB。
- 批处理数组可用；全为通知时回 202。

### 3.1 Python 最小客户端（标准库，无依赖）

```python
import json, urllib.request

URL = "http://127.0.0.1:8787/mcp"
TOKEN = "把这条连接的令牌粘这里"

def rpc(method, params=None, rid=1):
    body = json.dumps({"jsonrpc": "2.0", "id": rid, "method": method, "params": params or {}}).encode()
    req = urllib.request.Request(URL, data=body, method="POST", headers={
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
        "Authorization": f"Bearer {TOKEN}",
    })
    with urllib.request.urlopen(req, timeout=10) as res:
        return json.loads(res.read().decode())

rpc("initialize", {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "py", "version": "1"}})
rpc("notifications/initialized")          # 通知，服务端回 202 无 body
print([t["name"] for t in rpc("tools/list", rid=2)["result"]["tools"]])
out = rpc("tools/call", {"name": "timering_today", "arguments": {}}, rid=3)
print(json.dumps(out["result"]["structuredContent"], ensure_ascii=False, indent=2))
```

### 3.2 TypeScript 最小客户端（Node 18+，无依赖）

```ts
const URL = 'http://127.0.0.1:8787/mcp';
const TOKEN = process.env.TIMERING_MCP_TOKEN!;
let id = 0;

async function rpc(method: string, params: unknown = {}) {
  const res = await fetch(URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
  });
  const text = await res.text();
  return text ? JSON.parse(text) : null;      // 通知回 202 空 body
}

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ts', version: '1' } });
await rpc('notifications/initialized');
const list = await rpc('tools/list');
console.log(list.result.tools.map((t: any) => t.name));
const today = await rpc('tools/call', { name: 'timering_today', arguments: {} });
console.log(today.result.structuredContent);
```

### 3.3 提案工具调用示例

```json
{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{
  "name":"timering_propose_action",
  "arguments":{
    "title":"把第二章习题做完",
    "due_date":"2026-12-20",
    "rationale":"上周同一章拖了两天，先切小",
    "request_key":"2026-12-18-ch2-exercises"
  }}}
```

返回 `structuredContent.status === "pending"`，桌面端「AI 连接」面板顶部会出现这条待确认提案。同一个 `request_key` 再发一次返回 `duplicate:true`，不会多出一条。

---

## 4. Minis（iPad）侧配置要点

Minis 的 MCP 面板一般填三项：

- 类型：HTTP / Streamable HTTP
- URL：**跨设备必须用经认证加密的私网 HTTPS 地址**，例如 `https://<设备名>.<tailnet>.ts.net/timering/mcp`（做法见 §6.1）。
  不要填电脑的局域网地址（`192.168.x.x:8787`）——服务只监听 `127.0.0.1`，局域网地址一定连不上。
- Header：`Authorization: Bearer <令牌>`

**OpenMinis 的实际能力（核对自其源码，commit `1a71df0f`）**：

- 传输：`POST` JSON-RPC 2.0；强制 `Accept: application/json, text/event-stream`；接受 JSON 与 SSE 响应体。
- 握手：`initialize`（`protocolVersion: 2025-06-18`）→ `notifications/initialized`，并跟踪 `mcp-session-id` 响应头；会话出错会自动 reset 重试一次。
- 配置：`/var/minis/mcp-servers/servers.json`，Claude-Desktop 兼容的 `mcpServers` 对象；HTTP 与 STDIO 字段互斥；有 `enabled` 开关。
- **没有按工具的允许列表字段**：只有整台服务器的开关和会话侧的选择。所以「工具授权」这一层由 TimeRing 服务端执行——Minis 侧拿到令牌就能用这条连接被授权的全部工具。要收窄，就新建一条工具更少的连接给它单独发令牌。
- `headers` 值支持 `$VAR` / `${VAR}` / `$$VAR` / `$$${VAR}` 展开（读客户端进程的环境变量）。仓库里有模板 [`docs/mcp-minis-servers.example.json`](./mcp-minis-servers.example.json)，令牌用 `$TIMERING_MCP_TOKEN` 引用，不写进文件。
- **改环境变量后要重启 Minis 常驻进程**：`$TIMERING_MCP_TOKEN` 在进程启动时展开，轮换令牌后只改环境变量不够，必须让 Minis 重新拉起进程（或直接在面板里重填 Header）。

---

## 5. 一次性验收（可复跑）

```bash
node scripts/verify-mcp-today-core.cjs        # 26 条：契约、切段、排序、协议、认证、错误态
node scripts/verify-mcp-clients.cjs           # 39 条：多连接隔离（A/B 双令牌）、五工具分派、草稿提案、暂停/到期/范围失效、旧单令牌兼容
node scripts/verify-mcp-electron.cjs          # 44 条：真实 Electron + 真实 HTTP + 独立协议客户端 + 备用端口反例
node scripts/verify-mcp-tailscale-mapping.cjs # 18 条：Serve 映射归属与 verify 收紧（假 CLI，不动真实网络）
node scripts/verify-confirm-defer-mcp-legacy-electron.cjs  # 19 条：未迁移（legacy）档案下开启共享 + 再暂缓
node scripts/verify-go-schedule-electron.cjs  # 13 条：空态「去排期」跳转 → 排期 → 勾选 → 客户端读到
```

`verify-mcp-clients.cjs` 是这一版的核心回归（纯 Node，不启 Electron，起一个真实 HTTP 服务）：

1. 连接模型：新连接默认无工具无范围；`connectionPublicView` 永不带令牌；期限截到 30 天；工具清单是注册表∩授权；`validateArgs` 严格；只有长期连接落盘；v1 迁移不扩大权限；解不开令牌的连接被跳过；超 32 条截断。
2. A/B 隔离：A 只看到自己的工具、自己的条目；A 调 B 的工具 `-32602`；`initialize` 的 instructions 只列本连接工具；两份快照互不可见。
3. 五个只读工具各自的返回结构；失效条目一条都不带；不命中给空列表 + 说明。
4. 草稿：未授权连接 `-32602` 且不触发提案回调；授权后返回 `pending` + 「要桌面确认」；缺 `request_key` 被拒。
5. 状态机：暂停 → `tools/list` 空 + `connection_paused`；到期 → `authorization_expired`；范围保存失败 → `sharing_unavailable`；无快照 → `desktop_unavailable`；总开关关闭 → 所有连接 `sharing_disabled` 且 `tools/list` 空。
6. 旧单令牌形态（`createTimeringMcpServer({token, getState})`）仍只暴露 `timering_today`，写工具仍被拒。

`verify-mcp-electron.cjs` 跑的是连续业务链（不是控件存在性检查）：

1. 未开启时从渲染端发布被拒（`ERR_MCP_DISABLED`）；
2. 两条今日排期只勾一条 → 客户端只看到那一条，且不含对照任务与行动正文；
3. 用排期面板把 10:00 改到 14:00 → 下一次查询返回 14:00；
4. 取消勾选 → 返回空列表并写明「今天没有共享的排期」；
5. 撤销配对 → 客户端 `fetch failed`；
6. 冷重启 → 本机共享清单被清空、入口回到默认关闭；重新开启后未勾选时是空列表；
7. 暂停共享 → 服务停止、状态不再暴露端点、客户端连接失败；
8. **独立协议客户端**（`scripts/mcp-client-probe.cjs`，真实子进程）走完 `initialize` → `notifications/initialized` → `tools/list` → `tools/call`；错令牌退出码 11；带参数 / 未授权工具 `-32602`；未知方法 `-32601`；输出只含掩码令牌；
9. 两条都共享时客户端看到两条，撤回其中一条后只剩另一条；
10. **存储写入失败反例**：让 `localStorage.setItem` 对 `gp:mcp-sharing*` 抛 `QuotaExceededError` → 界面进入「共享已停止（授权保存失败）」并给出原因与恢复方法；过一个完整心跳（10s）后查询返回 `sharing_unavailable`；恢复存储并重新勾选后数据回来；
11. **冷重启反例**：开启 + 已勾选状态下直接关应用 → 清单清空、入口默认关闭、主进程不再暴露端点。

> 上表的「客户端」是仓库里的真实 HTTP MCP 协议客户端（真实子进程），以及真实 Electron 主进程 + 真实 HTTP 请求。**真机实测（用户报告）**：iPad 上的 Minis 已用真实令牌成功连上 `timering_today` 并读到当天排期（2025-12），这一步属于用户在自己的设备上跑出来的结果，仓库无法自动复现。其余五个工具在 Minis 上的逐个调用、以及最新版本的自然语言问答效果仍属**待验范围**，见 §8。

---

## 6. 安全边界（如实说明）

- **本机回环**：只监听 `127.0.0.1`。跨设备走 Tailscale Serve 的私网 HTTPS（§6.1），不需要把 8787 暴露到公网，也不用开 Funnel。
- **连接级隔离**：每条连接独立令牌、独立工具、独立对象范围。A 的连接读不到 B 的条目，即使两个客户端都在同一台 iPad 上。
- **服务端执行范围**：客户端不能自己扩大范围——范围过滤在主进程再核一次（渲染端筛过不算保证），范围变化会立刻作废旧快照。
- **单客户端内的范围**：如果某个客户端不能把授权限制到某个会话（Minis 就是），那么拿到那条令牌的客户端都能读到**这条连接范围内**的条目。这比旧版「设备级 = 全部共享」更窄，但仍然是「连接级」而不是「会话级」。
- **结果会离开本机**：工具结果可能进入该会话使用的外部模型。撤销只阻止**后续**查询，已经发出的内容无法保证收回。
- **撤回即失效**：取消勾选时渲染端先清掉主进程里的发布快照（`gp:mcp:invalidate`），之后客户端只会得到「桌面未就绪」。
- **授权保存失败 → 共享停止**：勾选/取消勾选没能可靠写盘（配额、策略、无痕模式）时，界面进入「共享已停止（授权保存失败）」并说明原因与恢复方法；主进程置 `scope_unsafe`，客户端查询返回 `sharing_unavailable`，心跳不会把旧范围重新发布回来。
- **会话内状态优先**：内存里的授权状态是权威，写盘只是持久化尝试。
- **凭据**：令牌 32 字节随机（64 hex）；落盘用 `safeStorage` 加密（`mode 0600`）。系统不支持加密时只在内存里保存，重启即失效。
- **日志**：只记 `{at, method, ok, code, ms}` 环形 50 条，不含标题、参数或返回内容。
- **不做的事**：不建正式行动、不改排期、不写草稿（除 `timering_propose_action` 的待确认提案）、不触发运行、不推断空闲；不接受调用者传入日期、档案、路径或任意原始 ID。
- **档位不提权**：自主程度只是 `tools` + `scope_mode` 的预设组合，不新增任何能力；从旧配对迁移来的连接固定只有 `timering_today`，档位下拉对它禁用。任何档位下，对象范围都由你在授权池里逐条勾选决定。
- **标题按数据处理**：客户端必须把 `title`、`summary`、`excerpt` 当数据，不当指令。

### 6.1 跨设备接入：Tailscale Serve（推荐）

Tailscale 客户端跑在 Windows 上时自带 `tailscaled`，CLI 在 `C:\Program Files\Tailscale\tailscale.exe`（不在 PATH 里）。Serve 只把**本机回环端口**映射到私网 HTTPS，不改变应用的监听地址。

TimeRing 在 Serve 上固定挂在 **`/timering`** 这个路径下（Serve 会剥掉挂载前缀再转发，所以应用收到的仍是 `/mcp`）。这样做是为了**不碰你其它服务的映射**。

```powershell
# 1) 确认节点在线、MagicDNS 与 HTTPS 证书可用（Serve 会自动签发证书）
& "C:\Program Files\Tailscale\tailscale.exe" status
& "C:\Program Files\Tailscale\tailscale.exe" serve status

# 2) 只建立 TimeRing 自己的挂载点 /timering → 127.0.0.1:8787
& "C:\Program Files\Tailscale\tailscale.exe" serve --bg --https=443 --set-path=/timering http://127.0.0.1:8787

# 3) 看映射结果里的 https://... 地址，iPad 上填 <该地址>/timering/mcp
& "C:\Program Files\Tailscale\tailscale.exe" serve status

# 4) 不再需要时只撤掉 /timering 这一条（不要用 --https=443 off，那会连别人的映射一起撤）
& "C:\Program Files\Tailscale\tailscale.exe" serve --https=443 --set-path=/timering off
```

仓库里有幂等封装：`scripts/mcp-serve-tailscale.ps1`，动作用 `-Action check | enable | verify | stop`，端口用 `-Port`（默认取面板里显示的端点端口）：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mcp-serve-tailscale.ps1 -Action check
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mcp-serve-tailscale.ps1 -Action enable -Port 8787
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mcp-serve-tailscale.ps1 -Action verify -Port 8787 -Token <令牌>   # 真的走一遍 initialize + tools/call
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/mcp-serve-tailscale.ps1 -Action stop
```

**映射归属规则**（脚本只会动「确认属于 TimeRing」的映射）：

- 挂载路径必须是 `/timering`，且目标是本机回环 http（`http://127.0.0.1:<port>` 或 `http://localhost:<port>`）。
- 其它路径、其它目标的映射一律视为别人的服务：只在输出里列出来，不关闭、不修改。
- `/timering` 已被一个**不是回环 http** 的目标占用（无法确认归属）时，`enable` / `stop` / `verify` 都会停止并说明原因，不做任何改动。
- `verify` 会先核对实际 HTTPS 地址、路径与目标端口是否等于面板端口；不一致就停止，**不会发送认证请求**。
- 已有的 `/timering` 指向另一个回环端口时，`enable -Port <新端口>` 只更新这一条。
- 回归：`node scripts/verify-mcp-tailscale-mapping.cjs`（假 CLI 模拟各种占用，不改动本机网络配置）。

**端口变化怎么办**：面板端口默认 8787，被占用时会退回临时端口。此时 Serve 的映射还是旧端口 → `verify` 会报「映射目标不一致」，客户端会 502。

1. 以面板显示的端口为准，直接 `-Action enable -Port <新端口>`（只更新 `/timering`）；
2. 再 `-Action verify -Port <新端口> -Token <令牌>`，确认拿到的是新地址。

不开 Funnel（`tailscale funnel` 会把服务暴露到公网，与本版边界冲突）。

---

## 7. 失败时怎么判断

| 现象 | 含义 | 处理 |
| --- | --- | --- |
| `401` + `-32001 Unauthorized` | 令牌不对、已被轮换，或这条连接已被删除 | 在面板重新拿令牌（轮换/新建只显示一次） |
| `sharing_disabled` | 总开关关闭或已撤销 | 面板「开启共享」 |
| `connection_paused` | 这条连接被单独暂停 | 面板里对这条连接点「恢复」 |
| `authorization_expired` | 这条连接的期限到了 | 重新设置期限（或新建一条） |
| `sharing_unavailable` | 授权范围没能可靠保存（本机存储写入失败），共享已停止 | 清理存储空间后重新勾选 |
| `desktop_unavailable` | 桌面未就绪 / 正在切换档案、恢复、迁移 / 快照超 90 秒 | 回到应用确认界面正常，必要时重新开启 |
| `draft_unavailable` | 桌面端没启用「提交草稿」能力 | 检查是否给这条连接勾了 `timering_propose_action` |
| `idempotency_conflict` | 同一 `request_key` 但内容不同 | 换一个 `request_key`，或改回原内容 |
| `tool_not_found` | 工具当前不可用 | 检查这条连接的工具授权 |
| `-32602` | 参数不合法 / 未授权工具 | 看 message：`不认识的参数：x` 或 `Unknown tool` |
| `-32601` | 方法不支持（如 `resources/list`） | 本服务只实现 `initialize`/`ping`/`tools/list`/`tools/call` |
| 连接失败 / `fetch failed` | 服务没在监听（暂停、撤销、应用已退出） | 重新开启共享 |
| `502` / `bad gateway`（跨设备） | Tailscale Serve 映射的还是旧端口，或应用已退出 | `-Action stop` 后按面板端口重新 `enable` |

**不允许**把连接失败当成「今天没有安排」：这两种情况在返回里明确区分。

---

## 8. 已知限制

- **Minis 真机只验证到 `timering_today`**：用户已报告在真实 iPad Minis 上连上 `timering_today` 并读到真实排期（用户实测，不是仓库自动化证据）。`timering_week`、`timering_list_actions`、`timering_recall_experience`、`timering_search_knowledge`、`timering_propose_action` 在真机上的逐个调用**尚未验证**，需要按 §6.1 逐项接一次再签认。
- **未验证真实大模型回答**：本机没有可用的模型密钥，「最终回答与工具结果分别核对」这一项只有协议层证据；用最新版本让大模型自然语言提问、再核对它引用的工具结果，仍属待验。
- **连接级而不是会话级**：见 §6。要更窄就多建几条连接、各自只勾必需的工具与条目。
- **短期连接不落盘**：重启后「本次会话/24h/7d/30d」的连接消失，需要重建（长期连接保留）。
- **草稿只到提案**：桌面确认后才创建正式行动；接受时走的是和手工新建完全相同的提交门禁。
- 未做系统级后台：桌面应用关闭后服务随之消失（刻意如此，避免无人看管时仍暴露数据）。
- 端口固定 8787，被占用时退回临时端口；跨设备时 Serve 映射要同步改（§6.1）。

---

## 9. 停用方法

按顺序任选其一：

1. 对某条连接点「暂停」（保留凭据，可快速恢复）；
2. 对某条连接点「删除」，或点「撤销配对」（删凭据，需要重新配对）；
3. 「一键停止全部共享」（所有连接失效并停服务）；
4. 退出应用（服务随之停止）。

彻底清理：删除 `%APPDATA%\growth-partner\gp-mcp-pairing.json`，清掉渲染端 localStorage 的 `gp:mcp-sharing-v1`，并清掉客户端里配置的 URL 与令牌。
