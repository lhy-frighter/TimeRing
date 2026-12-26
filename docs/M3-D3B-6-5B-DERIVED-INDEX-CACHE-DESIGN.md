# M3·D3b-6-5b 设计细化稿：`derived_index_and_cache` 组级证据范式（v0.3）

> 状态：**v0.3 待复签**（仅设计，不编码）
> v0.1 → v0.2 → v0.3 修订来源：D3b-6-2b 复验（三项裁决 + 幂等语义 + helper 收口）
> 前置事实：D3b-6-1 封板（`4cd6dea`）；D3b-6-2b closeout-5（见 HANDOVER），
> Electron E2E 封板债仍开放

---

## 0. v0.3 相对 v0.2 的实质修订

v0.2 已被复验接受方向，但留下三处待裁决 + 一处执行语义缺口。v0.3 全部落定。

### 0.1 五类缓存真实状态（维持 v0.2 结论）

| kind | **v0.3 事实（已核源码）** |
|---|---|
| `view_cache` | **真实副本**：`view-cache.json`，`JsonFileStorage.viewCache`，存储端已有 `clearCachesAndDerivatives` 端口（`json-file-storage.ts:2540`） |
| `session_projection` | **未实现证据源**：无 epoch provider |
| `derived_index` | **未实现证据源**：只有矩阵类别，无可定位生产索引实例、无 rebuild generation |
| `export_cache` | **未发现生产副本**：无 `<userData>/export-cache/` 产生方 |
| `coordinator_temp` | **未发现生产副本**：生产代码只有枚举与注释，无 `<dataDir>/erasure-temp/` 产生方 |

### 0.2 v0.3 核心结论

> **本片只为 `view_cache` 建立完整组级证据；其余四类保持明确缺口。
> `derived_index_and_cache` 组在本片之后仍然不可 complete。**

### 0.3 三项复验裁决的落定

| # | 裁决 | v0.3 落定 |
|---|---|---|
| 1 | 判别 Schema 不用 `z.union(...).superRefine` | 拆成**五个 `kind: z.literal(...)` 分支**，用 `z.discriminatedUnion('kind', [...])`；顶层 `cache_locators` **必须恰含五类、无重复、固定 canonical 顺序**。四类 gap 各自成为明确分支，避免"部分清单"被误作完整盘点（见 §2） |
| 2 | legacy-soft 以 `cache_locators` 字段缺席识别，不新增 `plan_schema_variant` | 接受。**前提**：新 prepare **始终写入完整五类清单**；字段缺席只代表历史计划；hard-delete 缺席一律拒绝。**退场条件改为**："已证明不存在任何仍可续跑、且 PlanBody 缺该字段的 journal/槽现场"后，另行裁决删除兼容分支——**不依赖 `execution_version`**（见 §7） |
| 3 | 固定根唯一 | 确认在可进入 hard-delete 能力模型的 **File/Triple 后端**中，唯一根就是 `<dataDir>/view-cache.json`。`gp:view-cache` 是旧 Browser 存储键，**不构成第二处合格生产根**；Browser/Memory 后端继续不具备 hard-delete 资格（见 §3） |

---

## 1. 本片范围（v0.2）

### 1.1 范围内

1. 为 `view_cache` 建立 **scanner → executor → verifier → PlanBody binding** 四要素；
2. 冻结 `view_cache` 的 prepare 期定位符 Schema（严格判别联合，见 §2）；
3. 冻结前像承诺的域标签 / canonical 输入 / 空态向量 / after commitment（见 §3）；
4. 活体 verifier 在阶段封位与最终终验**两次重读真实现场**；
5. 阶段 5 结果增加逐类可核验证据，但**绝不参与 prepare 的 `plan_bound`**（见 §6）；
6. 为其余四类建立**显式缺口登记**，使 `plan_bound` 保持 false 且理由可读。

### 1.2 范围外（不得越界）

- 不改 `electron/main.cjs` 恒拒分支，不触碰 `ERR_ERASURE_HARD_DELETE_BLOCKED`；
- 不新增任何 IPC 通道、preload 方法或 UI 入口；
- 不触碰另外两组（`workspace_content` / `erasure_maintenance`）；
- **不升 `execution_version` / PlanBody 版本号**——新增字段一律 `.optional()`；
- **不得新造目录/计数器来凑齐五类**（复验明确禁止）。

---

## 2. Locator Schema：五分支判别联合 + 完整清单约束（v0.3 修订）

**复验裁决①**：不用 `z.union(...).superRefine`。拆成五个 `kind: z.literal(...)` 分支，
使用 `z.discriminatedUnion('kind', [...])`。

```ts
/** ① view_cache：唯一有真实副本的类（File/Triple 后端，根 = <dataDir>/view-cache.json） */
const ViewCacheLocatorSchema = z.object({
  kind: z.literal('view_cache'),
  entries: z.array(z.object({
    rel: z.string().max(260),             // 固定根相对名，禁 / \ ..
    before_sha256: Hex64,
  })).max(10000),
  before_commitment: z.string().length(64),
}).strict();

/** ②~⑤ 四类 gap 分支：各自成为明确分支，避免"部分清单"被误作完整盘点 */
const SessionProjectionGapSchema = z.object({
  kind: z.literal('session_projection'),
  evidence_gap: z.literal('no_production_provider'),
}).strict();

const DerivedIndexGapSchema = z.object({
  kind: z.literal('derived_index'),
  evidence_gap: z.literal('no_production_provider'),
}).strict();

const ExportCacheGapSchema = z.object({
  kind: z.literal('export_cache'),
  evidence_gap: z.literal('no_production_provider'),
}).strict();

const CoordinatorTempGapSchema = z.object({
  kind: z.literal('coordinator_temp'),
  evidence_gap: z.literal('no_production_provider'),
}).strict();

export const ErasureCacheLocatorSchema = z.discriminatedUnion('kind', [
  ViewCacheLocatorSchema,
  SessionProjectionGapSchema,
  DerivedIndexGapSchema,
  ExportCacheGapSchema,
  CoordinatorTempGapSchema,
]);

/** 顶层：恰含五类、无重复、固定 canonical 顺序 */
export const ErasureCacheLocatorsSchema = z
  .array(ErasureCacheLocatorSchema)
  .length(5)
  .superRefine((v, ctx) => {
    const kinds = v.map((x) => x.kind);
    const expected = [
      'view_cache', 'session_projection', 'derived_index', 'export_cache', 'coordinator_temp',
    ];
    for (let i = 0; i < expected.length; i += 1) {
      if (kinds[i] !== expected[i]) {
        ctx.addIssue({
          code: 'custom',
          message: 'cache_locators 必须按固定 canonical 顺序恰含五类（第 ' + i + ' 位应为 ' + expected[i] + '）',
        });
      }
    }
  });
```

约束：
- **恰含五类**（`.length(5)`）+ **无重复** + **固定 canonical 顺序**（上表顺序 =
  `ErasureClearedCacheKindEnum` 声明顺序）；
- 四类 gap 各自是**明确分支**，不是可选字段——"部分清单"在 Schema 层即被拒；
- `view_cache` 的 `entries: []` 表示**已扫描且为空**（可信空集），与"无 locator 对象"
  （历史 legacy-soft 计划）严格区分；
- 未实现四类**不得**为了通过能力门而被赋予伪造 `entries` 或 `epoch`。

---

## 3. 每类 commitment 的冻结定义 + 固定根（v0.3 含裁决③）

### 3.1 固定根（复验裁决③：已确认唯一）

| 后端 | hard-delete 资格 | view cache 根 |
|---|---|---|
| **File / Triple** | **具备** | `<dataDir>/view-cache.json`（**唯一合格生产根**） |
| Browser | 不具备 | `gp:view-cache` 是旧 Browser 存储键，**不构成第二处合格生产根** |
| Memory | 不具备 | 无 |

因此 scanner 只需覆盖 `<dataDir>/view-cache.json` 单文件；不存在第二处需要盘点的落点。

### 3.2 commitment 四要素（`view_cache`）

| 项 | 定义 |
|---|---|
| **域标签** | `erasure-cache-locator/view-cache/v1`（独立域，防跨用途承诺混淆） |
| **canonical 输入** | `canonicalJson({domain, rel, before_sha256})` 逐条目排序后拼接 |
| **空态向量** | 扫描器已运行且 `view-cache.json` 不存在或内容为空 → `entries: []`，`before_commitment = sha256(canonicalJson({domain, entries: []}))` |
| **after commitment** | 执行后重算同一域标签下的承诺；verifier 要求与空态向量**相等**（见 §4.1 幂等语义） |

对未实现四类：**不定义 commitment**（无证据源即无承诺对象），`plan_bound=false`。

---

## 4. executor：逐类端口，废除布尔端口（v0.2 保留并加强）

废除 `deps.clearRuntimeCaches: () => string[]`（无参布尔端口，返回字符串数组即宣称四类已清）。

替换为：

```ts
deps.clearCacheKind: (kind, locator) => ({
  cleared: boolean,          // 本类是否确已清空
  after_commitment: string,  // 与 §3 同域重算
});
```

- coordinator 对 PlanBody 冻结的**每一个真实类 locator** 逐一调用；
- `cleared !== true` 或 `after_commitment` 与前像不自洽 → `ERR_ERASURE_BLOCKING`；
- 阶段 5 结果 `cleared` 数组**逐元素来自真实执行回执**，禁止从任何声明式清单合并
  （D3b-6-1 封板卡已确立"可伪造 probe 无效"原则）；
- `view_cache` 仍走 `storage.clearCachesAndDerivatives`（既有端口，soft 兼容），
  但其回执只覆盖 `view_cache` 一类。

### 4.1 幂等语义（v0.3 新增，复验强制）

**事实**：`clearCachesAndDerivatives` 对**已空** view cache 返回
`changed: false, cleared: []`（`json-file-storage.ts:2532-2534`）；且 redaction 阶段
本身也可能先清空它。

**因此 `clearCacheKind` 不得要求"发生了清除"**：

```ts
deps.clearCacheKind: (kind, locator) => ({
  /** 幂等：已空时允许 false；判据是"现在确认为空"，不是"本调用删掉了东西" */
  changed: boolean,
  /** 活体重读结论：现在真实现场确认为空 */
  verified_empty: boolean,       // ← 必须为 true
  after_commitment: string,      // 与 §3 同域重算
});
```

- **通过条件是 `verified_empty === true`**，不是 `changed === true`；
- 允许 `changed=false` 的**幂等重放**（阶段 5 因崩溃 resume 后再次执行不得被误阻断）；
- `after_commitment` 与 §3 空态向量相等作为辅助自洽检查；
- 若 `verified_empty !== true` → `ERR_ERASURE_BLOCKING` fail-closed。

---

## 5. 活体 verifier：两次重读真实现场

```
阶段 5 封位时：verifyCacheKindLive('view_cache') → 重读 view-cache.json 真实现场，
               确认其为 {version:2,data:{}} 空态或文件不存在
最终终验时：  再次重读同一现场（与 backup 组 verifyErasureRevocation 同范式）
```

- verifier 必须**重读现场**，不得只信 executor 回执；
- 任一次重读发现未清空 → 阶段 fail-closed；
- **未实现四类无 verifier**，`plan_bound=false`（不提供"永远返回 ok"的假 verifier）。

---

## 6. `stage_results` 边界（v0.2 保留）

`CachesClearedResultSchema`（`cleared` 数组）**只记录执行结果**。v0.2 增加逐类可核验证据：

```ts
// 阶段 5 结果（增强后）
{
  completed_at: Iso,
  cleared: ['view_cache'],
  per_kind_evidence: {
    view_cache: { after_commitment: Hex64, verified_empty: true }
  }
}
```

但 `per_kind_evidence` **绝不参与**：
- prepare 期 PlanBody 冻结；
- `plan_bound` 判定；
- `buildHardDeleteAvailableGroups` 的任何输入。

静态门新增：`stage_results.caches_and_derivatives_cleared` 不得被
`executionPlanFromPlanBody` / `isGroupPlanBound` 引用。

---

## 7. legacy-soft 恢复路径（v0.2 新增，修 v0.1 的结构性矛盾）

**v0.1 矛盾**：一面要求"直接废除 `clearRuntimeCaches`、不留兼容垫片"，一面允许
"旧 soft PlanBody 缺 `cache_locators` 并继续执行"。已落盘的旧 prepared/committing
计划重启后**既没有新定位符也没有新端口**，直接删旧路径会使其**永久不可续跑**。
`.optional()` 只解决解析兼容，不解决执行兼容。

v0.2 冻结：

| 计划类型 | 识别 | 执行路径 |
|---|---|---|
| **新计划**（PlanBody 含 `cache_locators`） | 字段在场（完整五类清单） | 走逐类端口 `clearCacheKind`；缺 scanner/executor/verifier/定位符任一 → prepare 零写入拒绝 |
| **legacy-soft 计划**（PlanBody 无 `cache_locators`，且 `hard_delete=false`） | 字段缺席 + 软擦除 | **只读识别**：阶段 5 继续走 `storage.clearCachesAndDerivatives` + 旧 `clearRuntimeCaches` 端口；**禁止 hard_delete 使用此路径**（hard-delete 字段缺席一律拒绝） |
| **legacy-hard 计划** | 不存在 | 无需支持（hard_delete 从未开放） |

**前提（复验裁决②）**：新 prepare **始终写入完整五类清单**（§2 的 `.length(5)` +
固定 canonical 顺序在 Schema 层保证）。因此"字段缺席"只能代表历史计划，不可能是
新计划的部分写入。

**退场条件（v0.3 修订，复验裁决②）**：

> **不得依赖 `execution_version`。** 退场判据是——"已证明不存在任何仍可续跑、
> 且 PlanBody 缺 `cache_locators` 字段的 journal/槽现场"——之后另行裁决删除兼容分支。

理由：`execution_version` 只反映请求推进，不能证明**磁盘上**没有遗留的 legacy 现场；
以版本号为条件会在仍有可续跑 legacy 计划时误删分支，使其永久不可续跑
（v0.1 结构性矛盾的另一种表现形式）。

可续跑 legacy 现场的判定须覆盖：
- 所有 dataDir 下的 erasure journal（`phase ∈ {prepared, committing, committed}`）；
- 所有 PlanBody 槽（a/b）中缺 `cache_locators` 的密封计划；
- 以及它们的收敛哨兵。

---

## 8. provider registry（未实现类的合法化路径，v0.2 新增）

复验指出：若要让"未实现类别"成为**合法 absence 证据**，须另行设计**版本化的
provider registry**，不能仅靠"目录不存在"或静态注释。

v0.2 明确这是**后续独立设计**，不在本片：

```
未来形态（仅登记方向，本片不实现）：
  CacheProviderRegistry（版本化）
    ├── register(kind, provider)         // provider 须通过能力自检
    ├── enumerate() → kind[]             // 已注册且可用的类
    └── absence 证据 = 注册表版本 + 未注册声明（可核验，而非"目录不存在"）
```

本片对未实现四类一律 `plan_bound=false` + `evidence_gap: 'no_production_provider'`。

---

## 9. 交付物清单（复签后执行）

| # | 交付物 | 说明 |
|---|---|---|
| 1 | `packages/kernel/src/schema/erasure-closure.ts` | `ErasureCacheLocatorSchema` 判别结构 + 四类占位 |
| 2 | `packages/kernel/src/schema/erasure-journal.ts` | PlanBody/ExecutionPlan 新增 `cache_locators`（`.optional()`）+ `executionPlanFromPlanBody` 同步 |
| 3 | `scripts/kernel-main-entry.ts` | 导出新 Schema |
| 4 | `electron/lib/erasure/erasure-runtime.cjs` | `listCacheLocators`（仅 view_cache 真实扫描）、`clearCacheKind`、`verifyCacheKindLive`；保留 `clearRuntimeCaches` 仅标 `legacy-soft` |
| 5 | `electron/lib/erasure/erasure-coordinator.cjs` | `probeGroupCapability` 的 `derived_index_and_cache` 分支四项真实化（view_cache 真、四类占位假）；`buildFrozenPlan` 冻结 `cache_locators`；阶段 5 逐类执行 + 封位验证；legacy-soft 分支 |
| 6 | `scripts/verify-m3-d3b-5b.cjs` | 新专项：view_cache 四要素、空集 vs 缺扫描器、逐类 executor、两次活体 verifier、零写入拒绝、`stage_results` 不反向、legacy-soft 续跑、四类缺口诚实保持 |
| 7 | `scripts/verify-m3-d3b.cjs` | A 段纳入新专项 |
| 8 | 设计稿 + HANDOVER + AOCI | 收尾 |

---

## 10. 明确不做（防范围蔓延）

- 不为四类未实现缓存新造目录、计数器或"永远 ok"的假 provider；
- 不删 `ErasureClearedCacheKindEnum` 五类中任何一类（那会改变已冻结 Schema）；
- 不把 `derived_index` 升级为持久权威副本；
- 不给 `clearRuntimeCaches` 打"兼容垫片"让它在新计划中可用——它只服务 legacy-soft；
- 不因本片提前触碰恒拒或 IPC；
- 不宣称本片可把 `derived_index_and_cache` 组推进为 complete。

---

## 11. 待复签问题（v0.3 已全部落定，留编码期确认）

v0.2 的三个问题已由复验裁决落定（§0.3、§2、§3.1、§4.1、§7）。剩余仅为编码期确认项：

1. **canonical 顺序与 `ErasureClearedCacheKindEnum` 声明顺序的绑定**：§2 的固定顺序
   （view_cache, session_projection, derived_index, export_cache, coordinator_temp）
   取自该枚举声明顺序。编码时应由枚举**派生**该顺序常量，避免第二处字面量
   （D3b-6-0 已确立"矩阵版本单一来源"同型纪律）。
2. **`per_kind_evidence` 是否纳入 `ErasureClearedCacheResultSchema`**：该 Schema 当前
   是 `.strict()`，新增字段需同步；且须保证它**不**被 `executionPlanFromPlanBody`
   引用（静态门，见 §6）。
3. **legacy 现场盘点工具**：§7 退场条件要求能枚举"仍可续跑且缺字段的 journal/槽现场"。
   若现有 `erasureBootstrap` 已能分类全部现场，则复用；否则需新增只读盘点函数
   （不得为盘点引入写路径）。
