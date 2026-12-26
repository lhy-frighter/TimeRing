# M3·D3b-6-5b-2 设计细化稿：非物化缓存类别的版本化证明（v0.2）

> 状态：**v0.2 编码期决策已落定，可直接开工**
> v0.1 → v0.2 修订来源：用户 2026-10-15 裁决卡（1 项必修 P0 拆为三条 + 三项裁决）
> 前置事实：D3b-6-5b **FROZEN @ `5a501a1`**；D3b-6-5 **FROZEN @ `de6f425`**；
> D3b-6-5c **FROZEN @ `0fc6b29`**；D3b-6-2b Electron E2E 封板债仍开放；
> 生产动态缺组仅 `derived_index_and_cache`；hardDelete 继续 BLOCKED。

---

## 0. v0.2 相对 v0.1 的实质修订

### 0.1 修掉一个 fail-open：`not_materialized` 不得由"未注册"推导（必修 P0-1）

v0.1 用「固定覆盖范围 − 已注册集合」推导 `CACHE_NOT_MATERIALIZED_KINDS`。
**该推导是 fail-open**：

> "未注册"同时兼容两种完全不同的现实——"立法规定不物化"与
> "**新增产生方后忘记注册**"。后者恰恰是最危险的现实，却被自动当作合法缺席。

v0.2 改为 **registry 显式覆盖五类，逐类声明状态**，缺任何一类即 fail-closed：

```
CacheProviderEntry（判别联合，恰五类、无重复、固定 canonical 顺序）
  ├── view_cache            status: 'materialized'        （真实四要素）
  ├── session_projection    status: 'not_materialized'
  ├── derived_index         status: 'not_materialized'
  ├── export_cache          status: 'not_materialized'
  └── coordinator_temp      status: 'not_materialized'
```

`CACHE_NOT_MATERIALIZED_KINDS` **可以**从这份完整 registry 按状态派生
（派生来源从"未注册补集"换成"显式状态声明"），但不得从"未注册"派生。

### 0.2 版本只有一个权威来源（必修 P0-2）

v0.1 同时引入 `CACHE_PROVIDER_REGISTRY_VERSION` 与 `ERASURE_MATRIX_VERSION`，
而证明只绑定后者——前者**没有形成任何安全约束**，只是一个可独立漂移的字面量。

v0.2 **删除 `CACHE_PROVIDER_REGISTRY_VERSION`**，直接以 `ERASURE_MATRIX_VERSION`
作为 registry 版本权威。纪律：

> registry 内容发生语义变化（新增/移除物化类、改变某类状态）⇒
> **必须提升擦除矩阵版本**。不存在"registry 单独升版"的路径。

### 0.3 本片完成非物化类的判据立法（必修 P0-3）

v0.1 明确保证缓存组仍不 complete，等于把产品状态推进推迟到下一个切片。
按裁决：**本片完成豁免立法，不再拆中间片**。

但不能把不存在的端口伪装为 `true`。改为**逐类义务判定**：

| 类状态 | locator | executor | verifier | plan binding | 判据 |
|---|---|---|---|---|---|
| `materialized` | 必须成立 | 必须成立 | 必须成立 | 必须成立 | 真实四要素 |
| `not_materialized` | **N/A** | **N/A 已满足** | **N/A 已满足** | 必须成立 | 显式 registry 声明 + 矩阵版本一致 + 静态产生方门通过 |

"**N/A 已满足**"与"端口存在"是两件不同的事：前者是**义务不存在**，
后者是**义务被满足**。能力报告不得把前者写成后者的形状。

组级报告据此汇总为覆盖完成，证据码用新的准确码
**`mixed_materialized_and_not_materialized`**，**不得谎报 `adapters_complete`**。

---

## 1. 本片范围

### 1.1 范围内

1. 冻结**显式覆盖五类**的 provider registry（判别联合 + 恰五类 + 固定顺序）；
2. 以 `ERASURE_MATRIX_VERSION` 为唯一版本权威，删除第二个版本字面量；
3. 四类 `not_materialized` 的版本化证明（含矩阵版本逐字绑定）；
4. **逐类义务判定 + 组级汇总**，新证据码 `mixed_materialized_and_not_materialized`；
5. 非物化类的 executor/verifier 义务立法为 N/A 已满足；
6. 新增产生方的立法路径（矩阵版本联动 + 能力自检 + 静态门），未满足即 fail-closed。

### 1.2 范围外（不得越界）

- **不新造任何目录、计数器、epoch 产生方**来凑齐四类；
- 不把四类中的任何一类升级为持久权威副本；
- 不给四类写"永远 ok"的 scanner/executor/verifier 端口；
- **不把 N/A 写成端口存在**（不得出现 `executor_present: true` 的伪造布尔）；
- 不改 `electron/main.cjs` 恒拒，不触碰 `ERR_ERASURE_HARD_DELETE_BLOCKED`；
- 不新增任何 IPC 通道、preload 方法或 UI 入口；
- 不升 PlanBody 版本号（新增字段一律 `.optional()`）；
- **不宣称 hardDelete 因此解封**（§4 B–F 与最终 E2E 仍待执行）。

---

## 2. provider registry 形态（v0.2 冻结）

```ts
/**
 * 缓存 provider 注册表（**显式覆盖五类**，判别联合，零 IO）。
 *
 * v0.2 修订（必修 P0-1）：不得由"已注册集合的补集"推导 not_materialized——
 * "未注册"同时兼容"立法不物化"与"新增产生方后忘记注册"，后者是最危险的现实。
 * 本表逐类显式声明状态，缺任何一类即 fail-closed。
 *
 * v0.2 修订（必修 P0-2）：版本权威唯一，直接以 ERASURE_MATRIX_VERSION 绑定，
 * 不维护第二个可独立漂移的版本字面量。
 */
export const CacheProviderEntrySchema = z.discriminatedUnion('status', [
  // materialized：必须有真实四要素（当前仅 view_cache）
  z.object({
    kind: z.literal('view_cache'),
    status: z.literal('materialized'),
    matrix_version: z.literal(ERASURE_MATRIX_VERSION),
  }).strict(),
  // not_materialized ×4：显式声明 + 矩阵版本绑定
  ...['session_projection', 'derived_index', 'export_cache', 'coordinator_temp']
    .map((k) => z.object({
      kind: z.literal(k),
      status: z.literal('not_materialized'),
      matrix_version: z.literal(ERASURE_MATRIX_VERSION),
    }).strict()),
]);

/** 完整注册表：恰五类、无重复、固定 canonical 顺序（顺序源 = CACHE_LOCATOR_KIND_ORDER） */
export const CacheProviderRegistrySchema = z
  .array(CacheProviderEntrySchema)
  .length(CACHE_LOCATOR_KIND_ORDER.length)
  .superRefine(/* 逐位比对固定顺序 */);

/** 由**显式状态声明**派生（不是由"未注册补集"派生） */
export const CACHE_NOT_MATERIALIZED_KINDS = /* registry.filter(status==='not_materialized') */;
export const CACHE_MATERIALIZED_KINDS = /* registry.filter(status==='materialized') */;
```

### 2.1 四条硬约束

1. **显式覆盖**：恰五类、无重复、固定 canonical 顺序；缺任何一类 → fail-closed
   （`CACHE_LOCATOR_KIND_ORDER` 是顺序唯一来源，不写第二份字面量）。
2. **状态与义务绑定**：`materialized` 必须四要素齐备；`not_materialized`
   必须是显式声明 + 矩阵版本一致 + 静态门通过。
3. **版本唯一权威**：`matrix_version` 一律 `z.literal(ERASURE_MATRIX_VERSION)`；
   registry 语义变化 ⇒ 必须提升擦除矩阵版本，无单独升版路径。
4. **自检契约**：新增产生方须通过能力自检（可定位根 / 可清空 / 可活体复读 /
   可算承诺）方可把状态改为 `materialized`；自检不过 → 拒绝注册。

---

## 3. 逐类义务判定（v0.2 核心）

### 3.1 义务模型

```
PerKindDuty(kind):
  materialized    ⇒ { locator: required, executor: required, verifier: required,
                      plan_binding: required }
  not_materialized ⇒ { locator: n/a, executor: n/a_satisfied, verifier: n/a_satisfied,
                       plan_binding: required,
                       proof: [显式 registry 声明, 矩阵版本逐字一致, 静态产生方门通过] }
```

**`n/a_satisfied` 不是 `present: true`。** 能力报告的布尔字段语义必须能表达
"义务不存在"，否则下游无法区分"满足"与"无义务"。

### 3.2 组级汇总与证据码

```
derived_index_and_cache 覆盖完成
  ⇔ 五类逐类义务全部满足
     （view_cache 真实四要素 + 四类 not_materialized 三证齐备）
```

证据码：

- 全部 materialized 且四要素齐备 → `adapters_complete`（既有码，语义不变）；
- **混合（部分 materialized + 部分 not_materialized）且各自义务满足 →
  `mixed_materialized_and_not_materialized`**（v0.2 新码）；
- 任一义务不满足 → 既有缺失码（`scanner_missing` / `executor_missing` /
  `verifier_missing` / `plan_binding_missing` / `not_implemented`）。

**不得**把混合状态写成 `adapters_complete`——那会让"四类其实没有端口"被读成
"四类端口齐备"。

### 3.3 本片之后的预期状态

- `view_cache`：真实四要素核验（不变）；
- 四类：显式、版本化、完整 registry 的非物化证明；
- `derived_index_and_cache`：**动态能力报告可 complete**（裁决明确要求）；
- 不造目录、epoch 或假端口；
- main 恒拒仍保留；hardDelete 仍**不能开放**（§4 B–F 与最终 E2E 未执行）；
- 随后直接回到 D3b-6 §4 B–F 和最终 E2E，**不再为缓存组追加新的语义切片**。

---

## 4. legacy 窄兼容（裁决 1）

**不是一律拒绝，也不是无条件兼容。** 只允许**旧 soft-delete 续跑**，
四个条件必须**同时**满足：

| # | 条件 |
|---|---|
| 1 | `hard_delete=false` |
| 2 | PlanBody 密封与 execution commitment 核验通过 |
| 3 | 四类**恰为**旧的 `no_production_provider` |
| 4 | 五类键集、顺序与其余字段**全部严格合法** |

语义边界：

- 只能**恢复既有 soft 事务**；
- **不得参与 hard-delete 能力证明**（即 legacy 现场的缺口声明不升级为新证据）；
- **旧 hard-delete 现场一律 fail-closed**。

### 4.1 与既有二值变体模型的关系

`cachesClearedResultForPlan` 现按 `hasCacheLocators` 二值裁决 gap 值
（新计划 → `no_production_provider`；legacy → `legacy_soft_no_prepare_locator`）。

v0.2 引入第三个维度后，须改为**三值裁决**：

| 计划形态 | 四类 gap 期望值 | 用途 |
|---|---|---|
| 新计划（`cache_locators` 在场，`not_materialized`） | `not_materialized` | hard-delete 能力证明 |
| legacy-soft 续跑（字段缺席 + `hard_delete=false` + 核验通过） | `legacy_soft_no_prepare_locator` | 仅恢复既有 soft |
| legacy 旧声明（字段在场但四类为 `no_production_provider`） | `no_production_provider` | **仅** soft 续跑，不进能力证明 |

第三行是裁决 1 的"窄兼容"落点：字段在场（不是缺席）但值是旧的
`no_production_provider`。它不得走新计划路径（那要求 `not_materialized`），
也不得走字段缺席路径（字段明明在场），因此**必须显式成为第三分支**，
否则会被误判成新计划而 fail-closed，人为锁死合法 soft 续跑。

> **fail-closed 边界**：上述第三分支若 `hard_delete=true`，一律拒绝
> （旧 hard-delete 现场不得借窄兼容复活）。

### 4.2 `no_production_provider` 的地位

- **不再是新计划的合法值**（v0.1 已定，v0.2 维持）；
- **是 legacy-soft 续跑的合法值**（裁决 1 收窄后的唯一合法用途）；
- 不删除该枚举成员（历史 PlanBody 需解析），但在新计划路径上显式拒绝。

---

## 5. 静态产生方门 N-6（裁决 3）

### 5.1 扫描范围（生产源）

| 纳入 | 排除 |
|---|---|
| `electron/`（排除 `vendor/` 等生成物） | `scripts/`（含全部验证夹具） |
| `packages/*/src/` | 测试、fixture |
| `apps/*/src/` | `docs/` |
| | `dist/`、vendor bundle、生成物、`node_modules/` |

**不能只扫 `electron/lib` 与 kernel**——否则 main、preload、web 或其他
package 新增产生方会漏过。

### 5.2 门的判据

扫描生产源中四类的**新产生方写入点**（目录创建 / 文件写 / 持久化根定义）：

- 若发现某类的产生方，而 registry 仍声明其为 `not_materialized` ⇒ **fail-closed**；
- 合法路径只有一条：把该类的 registry 状态改为 `materialized` + 通过能力自检
  + **提升 `ERASURE_MATRIX_VERSION`**；
- 专项反例使用**明确测试标记**（如 `// ERASURE_TEST_FORGE:` 前缀），不纳入生产扫描。

---

## 6. 负向验收矩阵（v0.2 增补）

在 v0.1 的 N-1～N-8 基础上增补：

### N-9 registry 显式覆盖（必修 P0-1 的固化）

- 正例：恰五类、无重复、固定顺序、逐类有显式状态；
- 反例：缺任何一类 → 拒绝；
- 反例：重复类 → 拒绝；
- 反例：顺序错乱 → 拒绝；
- **决定性反例**：把某类从 registry 中**删掉**（模拟"忘记注册"）⇒
  必须拒绝，**不得**因"未注册"自动当作 `not_materialized` 放行。

### N-10 版本唯一权威（必修 P0-2 的固化）

- 正例：全部条目 `matrix_version === ERASURE_MATRIX_VERSION`；
- 反例：任一条目版本不一致 → 拒绝；
- **决定性反例**：构造一个"registry 版本与矩阵版本不同"的场景 ⇒
  证明不存在第二条可独立漂移的版本路径（源码中不得出现第二个版本字面量，
  静态断言保证）。

### N-11 逐类义务与 N/A 语义（必修 P0-3 的固化）

- `materialized` 类：四要素缺一 → 拒绝；
- `not_materialized` 类：三证（显式声明 / 版本一致 / 静态门）缺一 → 拒绝；
- **决定性反例**：不得出现 `executor_present: true` / `verifier_present: true`
  表示四类的路径（N/A 必须与"端口存在"在报告形状上可区分）；
- 组级：混合且各自义务满足 ⇒ 证据码恰为
  `mixed_materialized_and_not_materialized`，**不得**为 `adapters_complete`；
- 全 materialized 且齐备 ⇒ 仍为 `adapters_complete`（不回归）。

### N-12 legacy 窄兼容（裁决 1 的固化）

- 正例：`hard_delete=false` + 核验通过 + 四类恰为 `no_production_provider`
  + 五类键集顺序严格合法 ⇒ **允许续跑**；
- **决定性反例**：同现场但 `hard_delete=true` ⇒ **一律 fail-closed**；
- 反例：四类值为其他（如混入 `not_materialized`）⇒ 拒绝（不得跨变体混用）；
- 反例：键集/顺序/字段非法 ⇒ 拒绝；
- 反例：legacy 现场的缺口声明**不得**被计入 hard-delete 能力证明
  （构造一个"把 legacy 声明当新证据"的伪造报告 ⇒ 拒绝）。

### N-13 静态门扫描范围（裁决 3 的固化）

- 扫描覆盖 `electron/`（排除 vendor）、`packages/*/src/`、`apps/*/src/`；
- **不扫描** `scripts/`、测试、fixture、`docs/`、`dist/`、生成物；
- 反例（专项内带测试标记构造）：四类中某类的生产产生方存在但 registry 未升级
  ⇒ 拒绝；
- 正例：`view_cache` 的产生方存在且 registry 为 `materialized` ⇒ 通过。

---

## 7. 交付物清单（v0.2，复签后执行）

| # | 交付物 | 说明 |
|---|---|---|
| 1 | `packages/kernel/src/schema/erasure-closure.ts` | `CacheProviderEntrySchema` / `CacheProviderRegistrySchema`（显式覆盖五类 + 判别联合 + 固定顺序）；派生的 `CACHE_MATERIALIZED_KINDS` / `CACHE_NOT_MATERIALIZED_KINDS`；**删除** `CACHE_PROVIDER_REGISTRY_VERSION` |
| 2 | `packages/kernel/src/schema/erasure-journal.ts` | `cachesClearedResultForPlan` 二值 → **三值变体裁决**（新计划 / legacy-soft 缺席 / legacy 旧声明窄兼容，见 §9.1） |
| 3 | `packages/kernel/src/schema/erasure-hard-delete-capability.ts` | 逐类义务判定；新证据码 `mixed_materialized_and_not_materialized`；`baselineEvidenceCode` 同步（传 group）；`buildHardDeleteAvailableGroups` 的 complete 判定改按证据码集合（见 §9.2） |
| 4 | `electron/lib/erasure/erasure-runtime.cjs` | 维持 view_cache 三端口；**不新增**四类端口；导出 registry 查询（纯函数） |
| 5 | `electron/lib/erasure/erasure-coordinator.cjs` | `probeGroupCapability` 的 `derived_index_and_cache` 分支按逐类义务判定；阶段 5 / 终验 / 收敛重验的白名单同步；legacy 第三分支 |
| 6 | `scripts/kernel-main-entry.ts` | 导出新 Schema 与派生常量 |
| 7 | `scripts/verify-m3-d3b-5b-2.cjs` | 新专项：N-1～N-13 |
| 8 | `scripts/verify-m3-d3b.cjs` | A 段纳入新专项 |
| 9 | 既有冻结脚本同步 | `verify-m3-d3b-5b.cjs`（gap 值演进 + 缺组清单：缓存组退出）、`verify-m3-d3b-6-1.cjs`、`verify-m3-d3b.cjs` G5/H7 |
| 10 | 设计稿 + HANDOVER + AOCI | 收尾 |

---

## 8. 明确不做（防范围蔓延）

- 不为四类新造目录、计数器、epoch 或"永远 ok"端口；
- **不把 N/A 写成端口存在**；
- 不删 `CACHE_LOCATOR_KIND_ORDER` 五类中任何一类；
- 不把任何一类升级为持久权威副本；
- 不提供 `register` 的生产调用点（无第二个真实提供方）；
- 不因本片提前触碰恒拒或 IPC；
- **不宣称 hardDelete 因此解封**——§4 B–F 与最终 E2E 仍待执行。

---

## 9. 编码期决策（v0.2 已落定，可直接开工）

v0.1 的三个问题已由裁决卡落定（`no_production_provider` → 窄兼容；
本片完成豁免立法；N-6 扫描生产源排除夹具）。以下三项为编码期决策，
**均已定案**，不再等待复签：

### 9.1 三值变体的实现形状

`cachesClearedResultForPlan` 由 `{ hasCacheLocators }` 二值改为
**`{ variant }` 三值**，由协调器在唯一裁决点判定：

```
variant: 'new'            // cache_locators 在场且四类为 not_materialized
                          //   → gap 期望值 not_materialized
variant: 'legacy_absent'  // cache_locators 字段缺席 + hard_delete=false + 核验通过
                          //   → gap 期望值 legacy_soft_no_prepare_locator
variant: 'legacy_old_gap' // 字段在场但四类恰为 no_production_provider
                          //   → gap 期望值 no_production_provider
                          //     （仅 hard_delete=false 可走；hard_delete=true fail-closed）
```

**裁决点唯一**：`buildFrozenPlan` / 阶段 5 入口按同一 variant 解析，
终验与收敛重验复用同一入口，不得各自判断（D3b-6-5b 已立"单一裁决入口"纪律）。

### 9.2 `n/a_satisfied` 的报告形状（折中方案）

**不新增布尔字段**——能力报告 Schema 是 `.strict()` 五项，新增字段会破坏
既有 Schema 与全部消费方（D3b-6-0 冻结），且引入"可省略字段伪造"的新面。

折中方案：

- 四项布尔对 `not_materialized` 类**如实保持 `false`**（端口确实不存在，
  这是字面事实，不得伪装）；
- **`plan_bound` 可以且应当为真**（非物化声明确实是 prepare 期冻结证据）；
- 义务是否满足由 **`evidence_code` + 组级汇总** 承载：
  混合且各自义务满足 ⇒ `mixed_materialized_and_not_materialized`；
- `buildHardDeleteAvailableGroups` 的 complete 判定改为
  **"evidence_code ∈ {adapters_complete, mixed_materialized_and_not_materialized}"**，
  而不是四项布尔全真。

这样"无义务"与"未满足"在**证据码层面可区分**，而布尔层保持字面诚实。
代价是布尔层不再单独决定可用性——那是必要的语义修正，不是退化。

### 9.3 legacy 第三分支的核验强度

**接受完整核验**（PlanBody 密封 + execution commitment 重算）。

理由：裁决 1 的条件 2 明确要求它，且这是唯一能阻止"把未核验的密封计划
放进续跑路径"的手段。降级为"字段形状合法"会让一个被篡改的 legacy 计划
直接进入执行链，与裁决意图相反。

实现上复用既有解封链（`planBodyStore.openSlot` + 重算承诺 + 逐字比对），
不新增解密原语——legacy-soft 的"只读识别"只用于**字段缺席**分支，
第三分支走完整核验，两者判据强度本就不同，这正是分支存在的理由。

---

## 10. 与既有冻结事实的一致性声明

本设计不改动下列已冻结事实：

- D3b-6-5b：view_cache 四要素、五分支判别联合、恰五类 + 固定顺序、
  `stage_results` 不反向充当定位符、legacy-soft 以字段缺席识别；
- D3b-6-5：workspace_content 独立三件套与 scope 归属判定；
- D3b-6-5c：erasure_maintenance 非副本组立法；
- D3b-6-2b：Electron E2E 封板债仍开放；
- 全局：hardDelete 继续 BLOCKED，main 恒拒不变。

本设计**新增**的冻结事实（若复签）：

- registry 显式覆盖五类，`not_materialized` 不得由"未注册"推导；
- 版本唯一权威为 `ERASURE_MATRIX_VERSION`；
- 非物化类 executor/verifier 义务为 N/A 已满足，混合态证据码为
  `mixed_materialized_and_not_materialized`；
- legacy 窄兼容四条件，旧 hard-delete 现场 fail-closed；
- 静态产生方门扫描生产源（electron 非 vendor / packages/*/src / apps/*/src）。
