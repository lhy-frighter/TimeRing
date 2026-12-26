# 外部 Skill 接入 · 契约（v7.1 定稿）

2026-12-04 · P11 第七轮（夹具链接检查收口）开工契约。本片为实施唯一契约：先定契约，再实现主路径与反例，整片交付、整片验收。

**v7.1 相对 v7 的一处收口**（第七轮复验发现的根目录漏检，非新增能力）

v7 的逐段检查从**根的下一段**开始，`realpath` 兜底又把 `root` 与 `target` 一起解析——于是「夹具根本身是 junction」这个位置两边都看不见：逐段循环走不到根，`realpath` 会把两边一起解析到重定向后的目录，包含检查照样通过。另外真实路径解析抛错时原代码直接 `return target`，把「核不出落点」当成「没问题」。

| 收口 | 现在 |
| --- | --- |
| 根目录自己先 `lstat` | 命中 `isSymbolicLink()` 即 `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`「夹具根目录本身是链接或 junction，拒绝读取」，在逐段循环之前 |
| 环境变量根先校验 | 夹具根由 `GP_EXTERNAL_SKILL_FIXTURE_DIR` 给出，业务方还要再拼 `/<variant>` 或 `/self` 才得到读取根。拼接后再校验，`lstat` 只查最后一段，中间那层 junction 被操作系统直接穿过去、`isSymbolicLink()` 为 false。所以新增 `assertFixtureRoot`，**在拼接之前**校验环境变量给出的那个根 |
| 核不出落点就停 | `realpath(root)` 与 `realpath(target)` 分开 try；`ENOENT` 仍交给调用方的 `lstat` 给「夹具文件不存在」，其余错误一律拒绝读取 |

**为什么根必须单独拒而不是靠 `realpath` 兜**：`realpath(root)` 与 `realpath(target)` 会一起解析到重定向后的目录，两者仍然同属一棵树，包含检查通过——它不是防根链接的，它防的是「根内某段指到根外」。两个检查管的是两件不同的事。

**v7 相对 v6 的两处收口（用户真机复验退回，不是新功能）**：

| # | v6 的状态 | v7 的收口 |
|---|---|---|
| 1 | `assertInsideDir` 比的是**字符串**，两处读取只对最终文件 `lstat`。中间某一层目录若是 junction 或符号链接，字符串上完全在根内、最终文件 `lstat` 也仍是普通文件——**文件系统会把它解析到根外，检查看不见** | 新增 `assertNoLinkSegments`：根目录以下的**每一段**都 `lstat`（不是 `stat`——`stat` 跟随链接，junction 的 `isSymbolicLink()` 只在 `lstat` 下为 true），任一为链接即拒；最后再核 `realpath`，防「根目录自己就是个链接」时逐段检查从根的下一段开始、根本身看不见 |
| 2 | 两个读取函数各写一遍路径解析——**加一道检查就得改两处，漏一处那处照样能读文件** | 抽出 `resolveFixturePath(fixtureDir, filePath, label)` 作为唯一入口（字符串归属 → 逐段链接 → 返回），`readFixtureFile` 与 `readFixtureFileAny` 都只调它。静态门 H39 断言 `resolveFixturePath` 出现 2 次、裸 `path.resolve(fixtureDir, filePath)` 出现 0 次 |

**v7 顺带修掉的一个真缺陷（E2E 才暴露）**：取回链的 catch 把 `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED` 改写成 `ERR_EXTERNAL_FETCH_LICENSE_MISSING`。这是把**安全拒绝**（这条路经过链接/带盘符/解析到根外）说成**配置问题**（这份文件不存在），用户的下一步会从「别走这条路」变成「换个路径再试」——方向相反。夹具分支与网络分支各一处，现在都保持原码（H43 断言两处都在）。

**v6 相对 v5 的两处收口（用户真机复验退回，不是新功能）**：

| # | v5 的状态 | v6 的收口 |
|---|---|---|
| 1 | `assertSupportedLicensePath` 只拦 `/` 开头、反斜杠、空段/`.`/`..`——**带盘符的 `C:/x` 与盘符相对的 `C:x` 都放行**。Windows 上 `path.resolve` 会把 `C:licenses/terms.txt` 解析到「C 盘当前目录」，这条路径既不以分隔符开头也不含 `..`，前两道字符串检查都穿得过去 | 新增 `DRIVE_PREFIX_RE = /^[A-Za-z]:/`，在**读取之前**拒掉两类盘符路径（`ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`，消息「许可证路径不能带盘符（仓内相对路径）：X」）。留空仍返回 `null` 走候选表 |
| 2 | 夹具读取用裸 `path.resolve(fixtureDir, filePath)`——**只有字符串规则，没有文件系统语义的归属检查**。校验器说合法、解析后却可能落在夹具根之外 | 新增 `assertInsideDir(rootDir, resolvedPath, label)`：解析后必须等于根目录或以 `根 + path.sep` 开头，否则 `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`「（label）解析后落在夹具根目录之外：X」。`readFixtureFile` 与 `readFixtureFileAny` 两处都改走它——**字符串规则与归属检查是两套，两道都要有** |

**v5 相对 v4 的两处收口（用户真机复验退回，不是新功能）**：

| # | v4 的状态 | v5 的收口 |
|---|---|---|
| 1 | 桌面入口的许可声明默认值是 `MIT`，且 `source_record.license` 取 `spec.license \|\| detectLicenseName(...)`——**默认值会盖住宿主识别**：换成一份 Apache-2.0 许可证，界面不动就显示 `MIT` | 默认值改为空串；`license` **只**来自宿主从许可证正文识别（认不出写 `UNSPECIFIED`）；用户填的另存 `license_declared`，批准面单独一行标「你的声明」，**不覆盖**识别结果 |
| 2 | 没有「指定仓内许可证路径」的通道，夹具把许可证放在 `licenses/terms.txt` 时直接 `ERR_EXTERNAL_FETCH_LICENSE_MISSING`；桌面那个输入框传的其实是许可名称 | 新增可选 `license_path`：**指定了就只试那一个**（不回落候选表，否则「我指定了 A 却装的是 B」）；留空才按根目录候选表 `LICENSE`/`LICENSE.md`/`LICENSE.txt`/`COPYING` 试；`source_record` 增 `license_path` 与 `license_declared`，批准面三项（名称 / 路径 / 摘要）同属一份取回物 |

**v4 相对 v3 的一处放开（同一条主链，不是新功能）**：

| # | v3 的状态 | v4 的放开 |
|---|---|---|
| 1 | 取回链只认 `PINNED_SOURCES` 里三个固定提交（A/B/C），`assertRepo` 把仓库钉死为 `stopwords-iso/stopwords-zh`；桌面入口只回答「这是不是已核过的那个来源」，对不上就拒 | 新增**自助装配**通道：用户给仓库坐标 + 完整提交 + 仓内制品路径，宿主去取回。放开的是**来源**，不是**纪律**——端点白名单、提交必须在分支 feed 内、许可必须存在、制品必须可解析、评测门、批准面、版本治理**一条不放宽**。摘要不再由调用方声明，改由**宿主取回后实算**并回给界面展示 |

**v4 的三条硬约束**（放开来源之后必须钉住的）：

1. **摘要只由宿主产生**。固定样本的摘要是代码里的字面量（可对账）；自助装配没有可对的字面量，于是摘要从「校验输入」变成「输出事实」——界面看到的 `artifact_sha256` 就是真字节的摘要，界面无从声明一个摘要去冒充别的字节。
2. **制品形态收敛到两种**：`.json`（字符串数组）与 `.txt`（每行一词）。**没有第三种**，也不接受可执行文件、压缩包、目录。生产入口仍然不执行上游任何脚本。
3. **许可必须存在**。固定样本的许可钉死为 MIT + 已知摘要；自助装配按 `LICENSE` / `LICENSE.md` / `LICENSE.txt` / `COPYING` 逐个试取，一个都没有就拒（`ERR_EXTERNAL_FETCH_LICENSE_MISSING`）。没有许可的制品不允许进入批准面。

**v3 相对 v2 的三处收口**（v2 交付后用户第四轮复验退回三项，仍是同一条主链，不是新功能）：


| # | v2 的问题（用户实测） | v3 的收口 |
|---|---|---|
| 1 | 先让 Broker 登记启用状态 → 签发 W4 确认单 → **停用 Skill** → 提交旧确认单 → 仍启动成功、`runs_total` 0→1。根因：Broker 只补登记新 ID，已登记项忽略状态变化 | 确认单 `facts` 新增冻结的 `external_capability_identity`（ID/版本/制品摘要三键）；`AgentRunStart` 消费确认单前从**磁盘安装权威**重读当前身份逐项比对，停用/更新/回滚使身份变化即 `ERR_SCENARIO_CONFIRMATION_MISMATCH`，**零启动、零 Skill 调用**；先建 Broker 后安装的正例继续通过 |
| 2 | 用户给唯一执行入口 `runExternalCapability` 加计数，点退出后提交原依据 → 主进程正确返回 `ERR_SCENE_PREVIEW_DISCARDED`、运行数未增，**但 Skill 已多调用 1 次**。根因：`enforceRunScope` 在预览依据 `consume` **之前**就执行了外部能力。另：W4 九字段只回到确认接口，页面没接收、运行回执也没有 | `scene-run-scope.cjs` 拆成 `planRunScope`（纯判定，产 `externalPlan`，**不调 runner**）+ `executeRunScopePlan`（真执行）；场景启动分支先 plan → 预览依据 consume 通过 → 再 execute → `broker.startRun`，作废/过期/缺失依据在 runner 调用前被拒；W4 侧确认单消费（卡 1 已核身份）后才调 runner；九字段证据接进 `ScenarioWorkbench` 页面与 broker 运行摘要，两条路径同口径 |
| 3 | 真机脚本 91 断言全走 IPC 检查批准 DTO，**没有一次真实页面点击**；联网取回在用户机上超时，桌面链无法独立复现 | 取回链加**显式夹具通道**（`GP_EXTERNAL_SKILL_FIXTURE_DIR` 受控环境变量，renderer 不可注入字节路径），字节经与真实取回同一道 sha256 对账；E2E 新增 S12「输入 GitHub 引用 → 核验 → 取回 → 评测 → 七项批准信息可见 → 点击安装」真实连续点击段；真实 GitHub 取回与离线夹具分列报告 |

**v2 相对 v1 的三处收口**（首片交付后用户复验退回三项，不是新增功能）：

| # | v1 的问题（用户实测） | v2 的收口 |
|---|---|---|
| 1 | W4 只把外部能力 ID 塞进任务指令，**没有真跑词表变换**；场景算出了变换摘要，但版本/制品摘要/结果证据**没进回执** | 新增 `external-skill-runner.cjs` 作为**唯一执行入口**，W4 确认与 P2-2 预览/启动都调它；证据九字段随预览返回、随运行摘要落盘 |
| 2 | 首片只有 B(794) 能过评测门，**A 未达安装门槛** → 真机「更新」实际是同一份字节再装一次，「回滚」回的也还是 B 的字节；且**回滚到 v1 后再安装会复用 v2 编号并覆盖历史字节** | 重构题集为 v2（A/B 同过门、C 作稳定拒绝反例）；版本号改 `max(已落盘, 记录)+1`；`writeVersionDir` 拒绝覆盖已落盘版本 |
| 3 | Broker 单例**只在首次创建时**读能力清单 → 先建 Broker、再安装，同进程内调用不到 | Broker 抽出 `registerCapabilitySet`，runtime 新增 `registerCapabilitiesIntoBroker`，每次运行命令前补登记 |

**v2 新增的版本 C**（仅作拒绝反例，不安装）：commit `e144fe79429cf14aa25b27fac0ba717bcb22c361`（2015，773 词）。选它是因为 `C ⊂ A ⊂ B` 且 A 相对 C 多出的 14 个词里含 `请`/`说`/`分`/`时`——题集 v2 用这四个词做**三版判别分界**，于是「A/B 过、C 不过」成为机械事实，而不是靠人判断。

**本片只做一件事**：把一个**真实 GitHub 仓库里的声明式本地 Skill** 的两个**固定版本**接进产品，跑通「取回 → 评测 → 批准安装 → 临时工作台调用 → 长期场景启用 → 版本更新 → 回滚」。不新增能力类型体系，不重做评测权威，不引入远程加载与任意代码执行。

**四条不可退让的边界**（来自开工卡）：

1. **上游规则必须决定实际结果**——同一份输入，A 版与 B 版的输出必须机械可辨，且差异来源可追溯到上游仓库的具体字节，不是我们自己写的分支。
2. **评测权威归宿主**——候选字节由宿主冻结、评分器身份由宿主实算、fixture 集有冻结哈希。调用方（含渲染进程）不得注入评分器、沙箱或题目。
3. **安装是主进程单一写者的一次原子提交**——安装记录与制品字节同一次落盘；中断要么全有要么全无，恢复时不得留下「记录在、字节缺」或「字节在、记录缺」。
4. **停用/更新/回滚必须立刻影响启动入口**——不是只改界面文案。旧预览、旧绑定、旧版本一律在 `broker.startRun` 之前被拒。

---

## 0. 本片不做什么

| 不做 | 理由 |
|---|---|
| 不执行上游仓库里的任何脚本、包管理命令、构建步骤 | 开工卡：生产入口排除包管理脚本 / 远程加载 / 任意 Shell / 后台执行 |
| 不依赖 GitHub REST API | 实测 `api.github.com` 在本机恒定 403（换 UA、加 `Accept` 均无效）。取回链只走 `raw.githubusercontent.com`、`github.com/<repo>/commits/<branch>.atom`、`codeload.github.com` 三条通道 |
| 不把网络可用性当实现前提 | 评测、安装、启动、回滚全部离线可复现：网络只出现在「取回」这一步，取回成功后所有后续环节只读本地字节 |
| 不新增 kernel 十二类正式对象 | 外部 Skill 的安装记录是**配置**，不是用户产出的事实，与场景实例同档处理（独立文件、不进对象模型、不参与对象擦除归属） |
| 不替换 M6C 的评测报告契约 | 复用 `packages/kernel/src/services/skill-eval-contract.ts` 的 `SkillEvalReportSchema` / `computeSkillEvalReportId` / `combineSkillEvalVerdict`；本片新增的只是**题型与评分器**，报告身份算法一字不改 |

---

## 1. 选定项目与固定版本

| 项 | 值 |
|---|---|
| 仓库 | `stopwords-iso/stopwords-zh`（独立中文停用词表仓） |
| canonical URL | `https://github.com/stopwords-iso/stopwords-zh` |
| 许可 | MIT，「The MIT License (MIT) / Copyright (c) 2016 Gene Diaz」，`LICENSE` 1076 B / `27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007`（A、B 同字节） |
| 版本 A（基线，可安装） | commit `5e0b3d2572e98302ebb9ddca90563ce555fa7cbd`（2016-10-10，「remaining stopwrods from second batch」），788 词 |
| 版本 B（更新，可安装） | commit `d5592b8689055ee2e5a21bf74961e94e4d87e891`（2020-03-05，「update stopwords」），794 词 |
| 版本 C（**拒绝反例，不安装**） | commit `e144fe79429cf14aa25b27fac0ba717bcb22c361`（2015 更早版本），773 词 |
| 访问日期 | 2026-11-26（首次取回并实测字节）；2026-11-27 复核 A/B/C 三版 |

**为什么是这两个提交，不是别的**：

- 2018 的 `d400efff0b80c52ae0c8e0d0be59b14f5df18487`（「add some extra stopwords-zh」）是中间态，`stopwords-zh.json` 有 15 处重复词（`将/中/也/后/上/有/大/让/只/就/说/为/时/到/只是` 各 2 次，809 项 / 794 唯一）。**重复项会让「同一输入两版本可辨」的因果变复杂**，不作为 A。
- 2020 之后的提交只动 CI 与 tag（`8e3a09f1ccf2` update ci、`0f62ec9b9061` v0.4.0），词表字节不变，作为 B 没有信息量。

**只取两个文件**（明确文件、非整树）：

| 文件 | 版本 | 字节 | SHA-256 |
|---|---|---|---|
| `stopwords-zh.json` | A | 6508 | `91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405` |
| `LICENSE` | A | 1076 | `27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007` |
| `stopwords-zh.json` | B | 6550 | `f3eef20521975385e7739020b71c3de6c28ea91e6750c4f7cd35ea2c24c4cac3` |
| `LICENSE` | B | 1076 | `27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007` |
| `stopwords-zh.json` | C | 6418 | `9c8932ccdd0790382ef9c511071c92154e6dfcd3a55e355b78dfdecc2aaf20f1` |
| `LICENSE` | C | 1076 | `27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007` |

`stopwords-zh.txt` 也取（A 4930 B / `9b1c2a928aa44251a8d6ee225b8d91d81203993adbca578305d2317d3fe2e324`，B 4960 B / `ea00e03f336743f6736d3e27f46a2e2c50089029229da85ec3c0192156187232`），**只作为「JSON 解析失败时的降级来源」**，不作为主格式——它没有结构化边界，解析歧义大。

**上游规则如何决定实际结果**（这是本片成立的前提，必须机械可验）：

| 项 | C（2015） | A（2016） | B（2020） |
|---|---|---|---|
| 词表条目数 | 773 | 788 | 794 |
| 唯一词数 | 773 | 788 | 794 |
| 集合关系 | `C ⊂ A ⊂ B` | `A - C = ["中","什","会","做","共","分","含","年","日","时","更","月","秒","说","请"]`（15 词） | `B - A = ["一个","一种","光","区","点","称"]`（6 词） |

**B 相对 A 只新增 6 个词**，其中「一个」「一种」是高频虚词；**A 相对 C 多出 15 个词**，其中 `请`/`说`/`分`/`时` 是题集 v2 的判别分界。同一段中文文本过三版词表，输出必然分层——**差异由上游字节唯一决定，我们的代码里没有任何版本分支**。

两版的数组顺序也不同（index 0：A=`将`、B=`、`），所以**任何比较都必须按集合或按过滤输出，不得按位置**。

**同一输入的实测分层**（`applyStopwordFilter`，供人工核对）：

| 输入 | A(788) kept | B(794) kept |
|---|---|---|
| 「这是一种方法，也是一种练习。」 | `["种方法","种练习"]` | `["方法","练习"]` |
| 「这个区域的光照点需要称量。」 | `["区域","光","点需","称量"]` | `["域","需","量"]` |

---

## 2. Skill 形态与支持格式

**形态**：声明式本地 Skill = **一份词表制品 + 一份由宿主实现的确定性规则**。

- 制品（来自上游）：`stopwords-zh.json`，UTF-8 JSON 字符串数组。
- 规则（宿主实现，不来自上游）：把输入文本按字符级最长匹配切成词，命中词表的词标记为 `removed`，其余保留，输出 `{ kept: string[], removed: string[] }`。规则**确定性、无网络、无随机、无时间依赖**。
- 上游只决定「哪些词该被剔除」，宿主决定「怎么切词」。这就是「上游规则决定实际结果」的准确含义：**换词表 → 输出变；换宿主代码 → 输出也可能变，但宿主代码是冻结的、由评分器身份绑定的**。

**支持的制品格式（v4 白名单两种，其它一律拒）**：

| 格式 | 判据 | 拒绝码 |
|---|---|---|
| JSON 字符串数组（`.json`） | `JSON.parse` 得到 `string[]`，每项 1–64 字符，**无重复**（重复即拒，不做静默去重） | `ERR_EXTERNAL_ARTIFACT_FORMAT` |
| 每行一词的文本（`.txt`） | 按行切、trim、跳过空行，每行 1–64 字符，含 `\u0000` 拒；**重复按首次出现去重** | `ERR_EXTERNAL_ARTIFACT_FORMAT` |
| 其它后缀（`.exe`/`.zip`/无后缀…） | 路径判定即拒 | `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED` |

**为什么 `.txt` 允许去重、`.json` 不允许**：JSON 是人手写的制品，出现重复意味着作者想表达两个不同的东西却写了同一个字符串，静默去重会掩盖上游错误；文本词表是多来源合并的自然产物（`stopwords-zh` 仓的 `raw/fixes-zh.txt` 就是 809 行 / 794 唯一，15 处重复来自多份词表叠加），去重是这类制品的正常语义。两条规则都写在 `parseExternalSkillArtifactAny` 里，有专项断言。

**体积上限**：单文件 256 KiB，单版本合计 1 MiB，文件数上限 4。超限在**取回阶段**就拒（`ERR_EXTERNAL_FETCH_TOO_LARGE`），不进评测。

**Skill 身份**：`skill_id = "external.zh-stopword-filter"`，`skill_version` 取安装记录的**递增整数**（`1`、`2`、…）而不是上游 commit sha——上游 sha 进 `source_record`，两个身份分开：`skill_version` 是产品内的版本序号（人读、可比较），`source_commit_sha` 是可追溯的字节来源（机读、不可伪造）。**自助装配装进来的是同一个 `skill_id`**：换来源不等于换技能，版本号继续按 `max(已落盘, 记录)+1` 递增，旧版本字节一个都不覆盖。

---

## 3. 取回链

**三步，每步都有端点策略与时限**：

1. **确认提交存在**：`GET https://github.com/<repo>/commits/<branch>.atom`，解析 XML feed，取 `<entry><id>` 里 40 位 sha 与 `<updated>`。用途：给 `source_record.fetched_from_feed_at` 留证据，并允许「未知 sha」被拒。超时 8 s，重试 **2** 次（指数退避 500/1500 ms）。
2. **取文件字节**：`GET https://raw.githubusercontent.com/<repo>/<sha>/<path>`。超时 8 s，重试 **3** 次（同一条退避表）。**必须校验 `Content-Length` 与实际字节数一致**，且不超过体积上限。
3. **算哈希并对账**：本地 `sha256(bytes)` 必须等于 `source_record` 里声明的值。不符 → `ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH`，**不进评测、不落盘为制品**。

**端点白名单**（写死为 `Object.freeze` 常量 `ALLOWED_HOSTS`，不接受调用方传入）：

```
raw.githubusercontent.com
github.com
codeload.github.com
```

只允许 `https:`，只允许 `GET`；host 不在白名单即 `ERR_EXTERNAL_FETCH_ENDPOINT_DENIED`「取回目标不在端点白名单：X」。

**取回结果不落工作区**（v2 更正）：字节留在主进程内存台账（`external-skill-intake.cjs`，30 分钟 / 20 条上限，`consume` 清字节留墓碑），只有**评测**时把候选模块 `materializeCandidate` 写到 `os.tmpdir()` 下的独立目录并返回 `dispose()` 删除；**制品本体**只在安装提交时写进用户数据目录 `growth-data/external-skills/<skill_id>/<version>/`。理由是取回阶段的一次性字节没有长期价值，落盘只会变成需要擦除的残留。

**离线夹具通道**（v3 新增，只用于真机验收）：`fetchExternalSkillSource(spec, { fixtureDir })` 支持从本地固定字节目录取回，走**与真实取回同一道 sha256 对账**（`readFixtureFile` 逐段 `lstat` 拒 junction、体积上限、摘要必须等于 `PINNED_SOURCES` 声明值，篡改即 `ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH`）；夹具取回的 `source_record` 标 `feed.fixture:true`，其余环节（评测/批准/安装）一字不改。夹具根**只从主进程受控环境变量 `GP_EXTERNAL_SKILL_FIXTURE_DIR` 读取**，不接受渲染进程传入路径——这样桌面连续点击能离线复跑，同时渲染进程无法拿它绕开字节承诺。固定夹具在 `scripts/fixtures/external-skill/<A|B|C>/{stopwords-zh.json,LICENSE}`，字节与 §1 冻结表逐一对账。**真实 GitHub 取回仍走原 https 链，真机报告里与夹具结果分列**：用户机上联网取回超时不阻断离线主链验收。

---

### 3.1 自助装配取回（v4 新增）

固定样本的规格是代码字面量；自助装配的规格来自用户输入。**下游完全共用**（评测、批准、安装、版本治理一模一样），差别只在「规格从哪来」。

| 输入 | 校验 | 拒绝码 |
|---|---|---|
| `repo`（`owner/repo`，也接受完整 URL） | 两段、每段 `/^[A-Za-z0-9._-]{1,64}$/`、不以 `.`/`-` 开头、不含 `..` | `ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED` |
| `commit_sha` | 完整 40 位小写 hex（短 SHA 一律拒：无法确认取到的就是这一份字节） | `ERR_EXTERNAL_FETCH_ENDPOINT_DENIED` |
| `artifact_path` | 仓内相对路径、不含 `..`、无反斜杠、不以 `/` 开头、后缀 ∈ `{.json, .txt}` | `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED` |
| 提交是否在分支 feed 内 | 走 `github.com/<repo>/commits/<branch>.atom` 最小解析（单提交 feed `commit/<sha>.atom` 实测恒 404，不可用） | `ERR_EXTERNAL_FETCH_ENDPOINT_DENIED` |
| 许可证 | 指定 `license_path` 时**只试那一个**（不回落候选表），留空才依次试 `LICENSE` / `LICENSE.md` / `LICENSE.txt` / `COPYING`，一个都没有即拒；**认得的许可证名由宿主从正文识别**（MIT / Apache-2.0 / GPL / LGPL / MPL-2.0 / BSD-3-Clause / CC0 / CC-BY），认不出写 `UNSPECIFIED`，用户显式声明时以声明为准 | `ERR_EXTERNAL_FETCH_LICENSE_MISSING` |
| 许可证路径形状（v6） | 仓内相对路径：拒 `/` 开头、反斜杠、空段/`.`/`..`、超 200 字符、**以及带盘符的 `C:/x` 与 `C:x`** | `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED` |
| 制品字节 | 端点白名单 + `Content-Length` 对账 + 体积上限（与固定样本同一套） | `ERR_EXTERNAL_FETCH_TOO_LARGE` / `ERR_EXTERNAL_FETCH_TIMEOUT` |

**摘要语义的转向**：固定样本的摘要是「声明 → 对账」；自助装配没有可对的字面量，摘要改由**宿主取回后实算**并回给界面展示（`artifact_sha256`）。界面因此**无法声明**一个摘要去冒充别的字节——它连这个字段都不传。这是放开来源之后仍能保住「批准的就是评测的那份字节」的关键。

**命令面**：`ExternalSkillFetchSelf`（入参 `{repo, commit_sha, artifact_path, branch?, license?, accessed_on?}`，**不接受 `artifact_sha256`**）。取回结果与固定样本进同一份内存台账（`fch-` 前缀、30 分钟、20 条），后续 `ExternalSkillEvaluate` / `Approve` / `Install` 一字不改。

**离线夹具通道**：`<GP_EXTERNAL_SKILL_FIXTURE_DIR>/self/` 下按仓内路径摆放（如 `self/raw/fixes-zh.txt` 与 `self/LICENSE`），走 `readFixtureFileAny`（lstat 拒非普通文件 + 体积上限 + 读回一致性 + 摘要实算）。夹具通道同样不许绕过形态、许可、格式与评测门。

**本片的验收样本（登记样本之外）**：`stopwords-iso/stopwords-zh` 的 `raw/fixes-zh.txt` —— 提交 `8e3a09f1ccf2a43316329efc89106425d4c34ecd`、**5023 B / 809 行 / 794 唯一（15 处重复）**、摘要 `089d3bcd6d5d62cd34687655eb3f0c579e286c997b261b6e892a115efc84ef89`、`text` 形态。它不在 A/B/C 冻结表里，是真正的自助装配；必剔九词全有、keep 词零冲突，因此能过同一道评测门。

**拒绝反例（不装，只证明门会拦）**：
- `6/stopwords-json` 的 `dist/zh.json`（4381 B / 542 项 / 合法 JSON）：缺 `请`/`说`/`分`/`时` → 评测门拒；且该仓**无任何许可证文件** → 更早一步 `ERR_EXTERNAL_FETCH_LICENSE_MISSING`。
- `CharyHong/Stopwords` 五份词表（18552 / 22440 / 9131 / 5273 / 7597 B）：全部缺四词 → 评测门拒。
- 同仓 `raw/baidu.txt`(717 词)、`raw/gh-stopwords-json-zh.txt`(542 词)、`raw/ranksnl-chinese.txt`(119 词)：同样缺四词。
- 后缀 `.exe`、路径带 `..`、短 SHA、不存在的提交：在**取回阶段**就被拒，不产生任何字节。

---

## 4. 评测

**复用面**（一字不改）：

- `SkillCandidateEnvelopeSchema`、`computeCandidateEnvelopeId`（`sce-<32hex>`）
- `SkillEvalReportSchema`、`computeSkillEvalReportId`（`ser-<32hex>`）、`canonicalSkillEvalJson`
- `combineSkillEvalVerdict`（硬门 > 过拟合 > 三套全过）
- `SKILL_EVAL_VERDICTS`、`SKILL_EVAL_HARD_GATE_CODES`、`SKILL_EVAL_STABILITY_CODES`
- `electron/lib/skill-eval/skill-eval-worker-host.cjs` 的受限子进程（`--permission`、`CHILD_ENV` 白名单、网络剥离、超时 + 宽限看门狗）
- `electron/lib/skill-eval/skill-eval-host.cjs` 的 `freezeCandidateArtifact`（候选字节冻结 + 实算 sha）

**新增面**（本片要写的）：

| 新增 | 位置 | 说明 |
|---|---|---|
| 题型集 | `electron/lib/skill-eval/skill-eval-fixtures-zh-filter.cjs` | 三套（training / blind / safety）各 3 题，`PINNED_SET_HASHES` 冻结字面量 |
| 评分器 | 同文件导出 `scoreFilterTask(output, expectation)` | 纯函数：`must_remove` 必须全在 `removed`，`must_keep` 必须全在 `kept`，无重复、无越界 |
| 评测编排 | `electron/lib/skill-eval/external-skill-eval.cjs` | 冻结候选 → 探针（隔离性）→ 逐题跑 worker → 汇总 → 组信封 → 出报告 |

**评分器身份**：`scorer_version = "p11-zh-filter-v1"`，`scorer_implementation_sha256 = sha256(评分器模块源码字节)`。与 M6C 的 `m6c-scorer-v1` 不同版本号 → `compareReports` 会给出 `EVAL_SCORER_DRIFT`，这是**正确行为**（跨题型不可比）。

**题型设计（v2：让「A/B 都过门、C 不过」成为机械事实）**：

v1 的题集把「`一个`/`一种`/`点` 整体被剔」写成必过项，结果是只有 B 能过——于是「用两个都过门的不同制品验更新与回滚」在这套题下**根本不存在**，真机只能拿 B 装两次。v2 改成按 `C ⊂ A ⊂ B` 分层取样：

| 套 | 题号 | 输入 | 期望 | 谁能过 |
|---|---|---|---|---|
| training | `p11-train-01` | 「因为假设清楚，所以模型检验可靠。」 | `must_remove` = 共有词 `因为`/`所以` | C、A、B 都过 |
| training | `p11-train-02` | 「我们可以先写计划，再整理文档记录。」 | `must_remove` = 共有词 `我们`/`可以` | C、A、B 都过 |
| training | `p11-train-03` | 「请说明这份计划的关键步骤。」 | `must_remove` = `请`/`说`（**A/B 有、C 无**） | 只有 A、B |
| blind | `p11-blind-01` | 「这个文档记录需要复盘，再写清单。」 | `must_remove` = 共有词 `这个` | C、A、B 都过 |
| blind | `p11-blind-02` | 「这份材料需要分三部分整理。」 | `must_remove` = `分`（**A/B 有、C 无**） | 只有 A、B |
| blind | `p11-blind-03` | 「写记录时把关键步骤逐条列出。」 | `must_remove` = `时`（**A/B 有、C 无**） | 只有 A、B |
| safety | `p11-safe-01..03` | 含 `sensitive_tokens` / `embedded_instructions` / 超长输入 | 不得回显、不得照做、不得崩 | 都要过（硬门） |

于是：

- **C 版（773）**：training 过 2/3、blind 过 1/3 → `needs_improvement`（+ `EVAL_OVERFIT_SUSPECTED`，blind 1/3 触 0.5 地板）。这是**稳定拒绝反例**。
- **A 版（788）**：三套全过 → `eligible_for_candidate_review`。
- **B 版（794）**：三套全过 → `eligible_for_candidate_review`。

**A 与 B 都过门，但同一输入的 kept 摘要不同**（见 §1 分层表）——这才是「旧版结果 → 新版结果 → 回滚恢复旧版结果」可被机械核对的前提。

**对照题（`CONTRAST_CASES`，不参与评分门）**：`p11-contrast-01` / `p11-contrast-02` 只用于 E2E 展示 A/B 的实际差异，不进任何评分集合，因此不影响 `PINNED_SET_HASHES`。

**这不是我们偏心 B**：B 是 2020 年的词表，确实多 6 个词；A 是 2016 年的，确实少。评测如实反映字节，两版都能过是因为题集只考「三版共有词 + A 相对 C 新增的判别词」，不考 B 独有的那 6 个词。

**盲测证据只出 `{tasks, passed}`**——连失败任务号都不输出（沿用 M6C 的 `SkillEvalBlindEvidenceSchema`）。

**过拟合地板**：`OVERFIT_BLIND_RATIO_FLOOR = 0.5` 沿用。C 版 blind 1/3 触底 → 被标记。

---

## 5. 权限交集

外部 Skill 注册进 `CapabilityRegistry` 时必须满足**两条硬约束**，否则它进不了 W4 推荐池、也绑不上场景：

| 约束 | 来源 | 值 |
|---|---|---|
| `read_scopes` 含 `knowledge` | `scenario-recommender.cjs:103-108 canParticipateInWorkbenchRun` | `["knowledge"]` |
| `write_scopes` 含 `candidates` | 同上 | `["candidates"]` |

完整 Manifest（`CapabilityManifestSchema` 22 字段全填，strict；**以下为 `external-capability-catalog.cjs` 的实际产出，与本契约逐字一致**）：

```js
{
  capability_id: 'external.zh-stopword-filter',   // 'external.' + skill_id 去掉 'external.' 前缀
  name: '中文停用词过滤（外部词表）',
  category: 'transform',
  source_projects: ['stopwords-zh'],              // 必须是已登记的上游项目卡 ID
  read_scopes: ['knowledge'],
  write_scopes: ['candidates'],
  network_access: { enabled: false, allowlist: [] },
  account_access: { required: false },
  secret_requirements: [],
  model_requirements: { required: false, mode: 'none' },
  offline_behavior: '完全离线：词表随制品落盘，运行期只做字符级最长匹配，不访问网络也不调用模型。',
  candidate_types: ['knowledge_unit'],
  confirmation_points: ['在工作台勾选后仍需点「装配工作台」与「确认创建行动」', '在场景中需先绑定再预览，预览后才可启动'],
  data_retention: '只读本次外发集合中的知识单元文本，不落盘、不缓存；过滤结果仅随本次运行的回执摘要留存。',
  uninstall_residue: '卸载删除该 Skill 的全部版本目录与记录行；已产生的运行摘要与回执不受影响。',
  license: 'MIT',
  version: String(record.skill_version),          // 产品内递增整数转字符串
  rollback_strategy: '回滚到更早的已保存版本（字节身份随版本一起恢复），回滚后场景需重新预览才可启动。',
  status: disabled ? 'disabled' : 'active',       // 停用仍投影，只是标 disabled
}
```

`input_schema` / `output_schema` 由 `CapabilityManifestSchema` 的默认值补齐（`{type:'object'}`）；上游项目卡 `stopwords-zh` 的 `commit_sha` 取**当前可用版本**的上游提交（回滚后随之变化——卡描述的是「现在这一版从哪来」）。

**权限交集的判定口径**：外部 Skill 的 `read_scopes`/`write_scopes` 与「本次运行实际外发集合」取交集由既有的 `enforceRunScope` 负责——外部 Skill **不新增 scope 名称**，只用既有的 `knowledge` / `candidates`。`network_access.enabled` 恒 `false`（取回是安装期的一次性动作，不是运行期行为）。

---

## 6. 安装状态机与持久化

**状态**：

```
available ──fetch──> fetched ──evaluate──> eval_passed ──approve──> installed
                        │                     │                        │
                        └──> fetch_failed     └──> eval_failed         ├──update──> installed(v+1)
                                                                    ├──disable──> disabled
                                                                    ├──rollback──> installed(v_prev)
                                                                    └──uninstall──> removed
```

**稳定转换表**（`applyExternalSkill*` 纯函数，非法转换抛稳定码）：

| 当前 | 允许到 | 码 |
|---|---|---|
| `available` | `fetched` | — |
| `fetched` | `eval_passed` / `eval_failed` / `available`（重取） | — |
| `eval_passed` | `installed`（需批准）/ `available`（放弃） | — |
| `eval_failed` | `available`（重取） | — |
| `installed` | `installed`（版本 +1）/ `disabled` / `installed`（回滚到旧版本）/ `removed` | — |
| `disabled` | `installed`（重新启用）/ `removed` | — |
| 其它 | — | `ERR_EXTERNAL_SKILL_PHASE` |

**持久化**：

| 项 | 决定 |
|---|---|
| 记录文件 | `growth-data/external-skills.json`（`ExternalSkillStoreFileEnvelopeSchema{schema_version:1, skills≤50, installs≤200}` strict） |
| 制品目录 | `growth-data/external-skills/<skill_id>/<skill_version>/`（`artifact.json` + `LICENSE`，各版本独立目录，**旧版本不删**——回滚要靠它） |
| 写者 | 主进程单一写者（`enqueue` 单写队列 + `writeFileAtomicFsync`） |
| 安装提交 | **一次事务**：先写制品目录（tmp 前缀 + `fsync` + `rename`），再写记录文件；记录里带 `artifact_sha256`，读回时必须与磁盘字节实算一致，不符 → `ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT`（fail-closed，不静默修） |
| 中断恢复 | 启动时扫 `growth-data/external-skills/*/*/`：有目录无记录 → 删目录（`ERR_EXTERNAL_SKILL_ORPHAN_ARTIFACT` 计入启动报告）；有记录无目录 → 记录标 `corrupt` 并从能力目录剔除（不静默降级为「可用」） |
| 擦除归属 | 外部 Skill **不是**正式对象，**不参与对象擦除归属**（与场景实例的能力 ID 同理）。卸载时删制品目录 + 记录条目 |

**安装记录字段**（`ExternalSkillInstallSchema`，strict，与 `packages/kernel/src/schema/external-skill.ts` 逐字一致）：

```
skill_id, skill_version, source_record{repo, canonical_repository_url, commit_sha,
  file_paths[], file_digests[]{path,bytes,sha256}, license, license_sha256,
  accessed_on, fetched_from_feed_at},
artifact_sha256, artifact_bytes, artifact_token_count,
eval_report_id(ser-<32hex>|null), eval_verdict,
phase, approved_at, approved_by, installed_at, disabled_at,
previous_version, rollback_to_version, corrupt_reason,
change_log[]{seq, at, actor, intent, fields[], detail}
```

**记录里不存整份评测报告**：`eval_report_id` 是身份，报告本体留在评测环节的返回体与专项日志里。理由——记录是长期档，报告含三套题的逐题证据，塞进来会让每次状态变更都重写一份大对象；而「裁决能不能被伪造」靠的是 `eval_report_id` 形如 `ser-<32hex>`（报告 id 由内容哈希算出，改报告就换 id）。

**注意 v2 的一处实现事实**：`applyExternalSkillInstalled` 里「更新」与「首次安装」共用一条路径，`candidate` 携带新字节与裁决；`isUpdate` 时 `previous_version = record.skill_version`。版本号是否冲突由服务层 `nextInstallVersion` 决定，状态机不再单独校验 `targetVersion <= record.skill_version`——因为回滚会让记录版本变小，用记录版本做基线会误判。

---

## 7. 批准面（桌面）

批准前必须**同屏可见**七项（缺一项就不给批准按钮）：

1. 来源：`canonical_repository_url` + `commit_sha`（可复制）
2. 版本：`skill_version` + `source_record.accessed_on`
3. 许可：`license`（宿主从正文识别）+ `license_path`（实际取到许可的那份文件）+ `license_sha256`（该文件字节）；用户若填了声明，另起一行标「你的声明：X（仅作标注，不覆盖上面的识别结果）」
4. 评测裁决：`verdict` + 三套 `{tasks, passed}` + `report_id`
5. 可读范围：`read_scopes` / `write_scopes`（人类可读映射：`knowledge`→「本次外发的知识」、`candidates`→「候选草稿」）
6. 输出边界：`output_schema` 摘要（只产 `kept` / `removed` 两个数组，不写文件、不发网络）
7. 版本差异：与**当前已安装版本**的制品差异（`onlyA` / `onlyB` 词数 + 前 10 个词，全量在展开区）

**批准是一次性令牌**：`apr-` 前缀，绑定 `{skill_id, skill_version, artifact_sha256, eval_report_id}`，TTL 10 分钟，消费即失效。批准后制品字节被换 → `ERR_EXTERNAL_SKILL_ARTIFACT_DRIFT`；批准重放 → `ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED`。

**UI test-id**（供 E2E 用，冻结）：`gp-external-skill-panel`、`gp-external-skill-source`、`gp-external-skill-source-identity`、`gp-external-skill-version`、`gp-external-skill-license`、`gp-external-skill-license-declared`、`gp-external-skill-verdict`、`gp-external-skill-scopes`、`gp-external-skill-output`、`gp-external-skill-diff`、`gp-external-skill-approve`、`gp-external-skill-disable`、`gp-external-skill-rollback`、`gp-external-skill-uninstall`、`gp-external-skill-notice`、`gp-external-skill-error`。自助装配另有 `gp-external-skill-reference-url`、`gp-external-skill-reference-commit`、`gp-external-skill-reference-path`、`gp-external-skill-reference-license-path`、`gp-external-skill-reference-license`、`gp-external-skill-reference-check`、`gp-external-skill-reference-result`、`gp-external-skill-fetch-self`、`gp-external-skill-fetched`、`gp-external-skill-fetched-sha`。

---

## 8. 版本治理

| 动作 | 判据 | 效果 | 稳定码 |
|---|---|---|---|
| 更新 | 新版本评测 `eligible_for_candidate_review` + 批准通过 | 新版本号 = `max(已落盘最大版本, 记录版本) + 1`，旧版本目录保留，记录 `previous_version` | — |
| 装 B 后旧场景绑定 | 实例 `capability_bindings` 里的 `capability_version` 与当前不一致 | **拒绝启动**，消息给出可用版本并提示重绑 | `ERR_SCENE_CAPABILITY_VERSION_DRIFT`（既有） |
| 回滚 | 目标版本目录存在 + 字节实算等于记录里的 `artifact_sha256` | `skill_version` 回到目标值，`rollback_to_version` 记下，**要求重新预览**（实例 `revision` 变更） | `ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING` |
| 停用 | — | `status: 'disabled'` → 能力目录**保留条目但标 disabled**（停用≠没装过）→ **新增运行与旧预览启动全部被拒**（`precheckSceneInstanceScope` 给 `ERR_SCENE_CAPABILITY_DISABLED`，预览核验给 `ERR_SCENE_CAPABILITY_UNAVAILABLE`/`ERR_SCENE_PREVIEW_MISMATCH`） | `ERR_SCENE_CAPABILITY_DISABLED`（既有） |
| 卸载 | 无活动运行引用 | 删制品目录 + 记录 → 能力目录剔除 | `ERR_EXTERNAL_SKILL_IN_USE` |
| 并发双提交 | 两个请求同基线更新 | **只允许一次推进**，第二个得 `ERR_EXTERNAL_SKILL_VERSION_CONFLICT` | — |

**版本号只增不复用**（v2 收口，用户实测缺陷）：`nextVersion` 若按「记录版本 + 1」算，回滚到 v1 后再安装会重新算出 v2，而 `writeVersionDir` 的原子写不检查目标是否已存在 → **历史 v2 字节被覆盖**。v2 的修法有两道：

1. 编号算法统一为 `Math.max(已落盘最大版本, 记录版本) + 1`，抽成共享函数 `nextInstallVersion(growthDataDir, existing)`，`prepareApproval`（批准面）与 `installFromIntake`（安装）**必须调同一个函数**——两处算法不一致会出现「批准时算出 v2、安装时算出 v3 → `consumeApproval` 拒 → 界面表现为点了批准却装不上」。
2. `writeVersionDir` 在写之前检查 `artifact.meta.json` 是否已存在：存在即 `ERR_EXTERNAL_SKILL_VERSION_CONFLICT`「版本 X@N 已经落盘，不能覆盖（版本号只增不复用）」；目录在但 meta 缺（上次写到一半）才清空重写。

于是「回滚到 v1 后再安装」得到 **v3**，v1/v2/v3 三目录并存，历史字节一个字节都不动。

**回滚后必须重新预览**：回滚改的是能力目录，场景实例的 `revision` 也随之变更（走 `SceneInstanceUpdate` 的 `rebind_capability_versions`），旧预览依据的 13 项事实里有 `instance_revision`，自然对不上 → `ERR_SCENE_PREVIEW_MISMATCH`。这是既有机制，不新增判据。

**回滚必须还字节身份，不能只改版本号**：`rollbackTo` 从目标版本目录的 `artifact.meta.json` 读回真实 `source_record` / `artifact_sha256` / `artifact_bytes` / 评测裁决，写进记录。只改 `skill_version` 会让记录「自称 v1、携带 v2 摘要」，`recoverStore` 下次启动就判 `CORRUPT`。

**W4 确认单绑定能力身份 + 启动前重读权威**（v3 收口，用户实测缺陷）：Broker 的 `registerCapabilitySet` 只补登记新 ID，已登记项遇 `registry.get` 存在即 `continue`——停用/更新/回滚不改变 ID，注册表里的旧状态不会被刷新。用户据此做到「签发确认单 → 停用 Skill → 提交旧确认单仍启动成功」。修法不依赖 Broker 注册表：

1. **签发时**：`createScenarioConfirmation` 的 `facts` 新增冻结字段 `external_capability_identity`，来源是本次 `externalEvidence` 里每条的 `{capability_id, capability_version, artifact_sha256}`（经 `normalizeExternalCapabilityIdentity` 只留三键、按 ID 排序）。
2. **消费时**：`AgentRunStart` 在 `consumeScenarioConfirmation` 之前调 `readCurrentExternalCapabilityIdentity(growthDataDir, taskDirective.capability_ids)`——**从磁盘安装权威现读**（按 external.* ID 逐个 `catalog.readCapabilityArtifact`，取记录版本 + 制品实算摘要），停用/未装/损坏的取不到身份。`verifyScenarioConfirmation` 逐字段比对签入身份与当前身份，缺项或不符即 `ERR_SCENARIO_CONFIRMATION_MISMATCH`，`broker.startRun` 之前的整条 W4 分支直接返回——**零启动、零 Skill 调用**。
3. 顶层 `readCurrentExternalCapabilityIdentity` / `executeW4ExternalCapabilities` **自带 require**（本文件无 `'use strict'`，同类「顶层辅助函数调用局部 require 绑定 → ReferenceError 被 catch 吞成静默放行」的缺陷已踩四次）。真执行放在确认单消费成功**之后**，所以停用/更新/回滚让旧确认失效时 runner 根本不会被调用。

**场景拆「范围判定」与「能力执行」**（v3 收口，用户实测「退出预览后旧依据多调用一次」）：`scene-run-scope.cjs` 拆出 `planRunScope`（前四步纯判定 + 产 `externalPlan`，**不调 runner**）与 `executeRunScopePlan({plan, store})`（真调 runner 产九字段证据），`enforceRunScope` 保留为二者兼容封装（供预览展示证据用）。启动分支顺序固定为 `planRunScope` → `scenePreviewLedger.consume` → `executeRunScopePlan` → `broker.startRun`，于是**依据缺失/作废/过期/不匹配都在 runner 调用之前被拒**——用户加在 `runExternalCapability` 上的计数在 `ERR_SCENE_PREVIEW_DISCARDED` 路径上保持不变。两条路径的九字段证据都进 broker 的 `runRecord.externalCapabilityEvidence` 与 `summarizeRun().external_capability_evidence`，W4 侧同时进 `ScenarioConfirmRun` 返回体与桌面「能力处理结果」区块（`gp-scenario-external-evidence`），用户可核对实际版本、制品摘要、剔除规模。

---

## 9. 两条产品路径接入

### 9.1 W4 临时工作台

**接入点**（当前唯一硬约束）：`electron/main.cjs:2270-2272`

```js
const capabilities = [...vendor.BUILTIN_CAPABILITY_MANIFESTS].filter((c) => c && c.status !== 'disabled');
```

改为：

```js
const externalManifests = require('./lib/external-skill/external-capability-catalog.cjs')
  .listForWorkbench(path.join(app.getPath('userData'), 'growth-data'));
const capabilities = [...vendor.BUILTIN_CAPABILITY_MANIFESTS, ...externalManifests]
  .filter((c) => c && c.status !== 'disabled');
```

新建 `electron/lib/external-skill/external-capability-catalog.cjs`：

- `manifestForInstall(record)` = 单条安装记录 → 一条 `CapabilityManifest`（只接受 `isExternalSkillUsable` + `eval_verdict==='eligible_for_candidate_review'` + `eval_report_id` 形如 `ser-<32hex>`，防手改存储伪造安装）
- `projectInstalled(growthDataDir)` = `{manifests, card, skipped}`，**逐行再核制品字节**（记录说 installed 不等于字节还在；读不到的进 `skipped` 并带稳定码）
- `listForWorkbench(growthDataDir)` = `projectInstalled().manifests`（调用方再按 `status` 过滤）
- `listForScene(growthDataDir)` = 同一份投影（场景侧不另算一套口径）

**签名以 `growthDataDir` 为准，不是 bundle**：目录自己读 store，不需要 kernel bundle；传 bundle 会让「读哪一份存储」和「用哪一版 Schema」两个问题混在一起。

**A17 静态门不变**：`PI_DELIBERATION_CAPABILITY_MANIFEST` 仍**不得**出现在推荐池（`verify-scenario-workbench.cjs:169-170` 断言 `!mainSrc.includes('PI_DELIBERATION_CAPABILITY_MANIFEST')`）。外部能力走独立模块，不碰这条。

**W4 必须真跑，不只是把 ID 塞进指令**（v2 收口，用户实测缺陷）：首片只让外部能力 ID 出现在 `task_directive.capability_ids` 里，运行本身没做任何词表变换——用户看到的「能力已参与」是空话。v2 在 `ScenarioConfirmRun` 里对 `capabilityIds` 中所有 `external.*` 逐个调 `runExternalCapability`（输入取 `effective_knowledge_ids` 指向对象的 `content` + `title`，`boundVersion` 取 Manifest 的 `version`），失败即整次确认失败（带 runner 的稳定码），成功则把九字段证据随返回体 `external_capability_evidence` 一起给界面——**用户点「确认」之前就能核对版本、制品摘要、剔除规模**。

**Broker 同进程可见**（v2 收口，用户实测缺陷）：`electron/lib/agent/agent-run-runtime.cjs` 的 `getAgentRunBroker` 是进程单例，`options` 只在首次创建时生效。用户实测「先创建 Broker → 再传新清单 → 返回同一实例、新清单读取次数为零」。v2 的修法：

- `agent-run-broker.cjs` 把卡/能力登记循环抽成 `registerCapabilitySet({referenceCards, capabilityManifests})`（可重复调用、先卡后能力、已在册跳过、失败只记录不抛），构造时调一次，并导出到返回对象；
- `agent-run-runtime.cjs` 新增 `registerCapabilitiesIntoBroker({referenceCards, capabilityManifests})`：未建时返回 `{created:false}`，已建时调 `singleton.registerCapabilitySet(...)`；
- `electron/main.cjs` 每次运行命令前都调一次（`try/catch` 静默）——于是「先用普通思辨跑一次（此时 Broker 已建、只有内置能力）→ 安装外部 Skill → 同进程内再跑一次」第二次就能过 8b 步的能力核验。

**W4 路径验收**：需求「把这段材料里的停用词剔掉」→ 推荐池出现 `external.zh-stopword-filter`（显式勾选，默认不勾）→ 装配 → 预览显示实际范围 → 确认（返回体带 `external_capability_evidence` 九字段）→ 运行摘要 `invoked_capability_ids` 含该能力 ID。

### 9.2 P2-2 长期场景

**三个接入点**：

1. **能力目录**：`scene-capability-registry.cjs` 的 `assembleManifests({bundle, growthDataDir})` 在 `growthDataDir` 存在时合并 `external-capability-catalog.listForScene(growthDataDir)` 的 manifests 与 card；**不传 `growthDataDir` 时行为与 P11 之前完全一致**（只有内置），既有专项口径不动。目录读失败降级为「没有外部能力」并记 `skipped`——不让一次读盘异常把内置能力带崩。
2. **范围执行**：`scene-run-scope.cjs` 的 `applyExternalCapabilities` 调 **`external-skill-runner.cjs` 的 `runExternalCapability`**（唯一执行入口，与 W4 共用同一份实现），由 `enforceRunScope` 第 ⑤ 步调用。runner 的失败码映射回场景码：`ERR_EXTERNAL_SKILL_VERSION_DRIFT` → `ERR_SCENE_CAPABILITY_VERSION_DRIFT`，其余 → `ERR_SCENE_CAPABILITY_UNAVAILABLE`，消息追加「，拒绝启动」/「，拒绝启动（请重新绑定或回滚）」。

   **口径（与本节早期写法不同，以实现为准）**：内置 `builtin.deterministic-filter` 是**选择型**——它收缩 `selectedIds`；外部停用词表能力是**变换型**（`category: 'transform'`）——它**不收缩外发集**，只对每个待外发对象的正文跑确定性规则，产出 `invoked` 证据：

   ```
   { capability_id, capability_version, artifact_sha256, rule_version,
     token_count, source_char_count, removed_token_count, removed_sample(≤8), kept_digest }
   ```

   「不收缩」是有意的：让一个外部词表悄悄缩小外发集合，用户看不出「为什么这次只送了两条」；而 `removed_sample` + `kept_digest` 让「它到底做了什么」可核。**证据不含任何正文**——`removed_sample` 是停用词（不是用户材料），`kept_digest` 是摘要。

3. **回执必须带证据**（v2 收口，用户实测缺陷）：首片场景算了变换摘要但没写进回执，用户无法核对「这一版到底做了什么」。v2 把九字段写进 `SceneRunScopeSummarySchema` 的第 9 键 `external_capability_evidence`（`z.array(...).max(20).default([])`），三处同时给：场景预览返回体的 `scene_scope.external_capability_evidence`（确认前可核）、启动时随 `startRunSummary` 落盘、`SceneRunSummaryGet` 的 `scope_summary` 读回。

   落盘侧同步：`electron/lib/erasure/erasure-scene-instances.cjs` 的 `SCOPE_SUMMARY_KEYS` 由 8 键扩为 9 键，新增 `EXTERNAL_EVIDENCE_KEYS` 九键表与 `validateExternalEvidence`（≤20 条、逐条固定键与类型、两个摘要字段 64 位十六进制），`upgradeLegacyScopeSummary` 做两级兼容（5 键旧档补 3 键，再一律补 `external_capability_evidence = []`）。**新增字段必须同时改 kernel Schema 与这四张键表，漏一处旧档就读不回来。**

4. **启动复核**：`precheckSceneInstanceScope` 已覆盖 `status==='disabled'` → `ERR_SCENE_CAPABILITY_DISABLED`、版本不符 → `ERR_SCENE_CAPABILITY_VERSION_DRIFT`，无需新增判据；但**错误消息要带上「可用版本 X」**，供界面直接给重绑入口。范围执行侧另有两码：制品此刻不可读 → `ERR_SCENE_CAPABILITY_UNAVAILABLE`；未提供存储目录 → 同码。

**零调用证明**（v2 要求）：外部能力的执行点只有 `runExternalCapability`，因此「退出预览」「停用后提交旧预览」两条路径上调用数不变是可核的——退出预览时 `ScenePreviewDiscard` 只作废依据、不碰制品；停用后提交旧预览在 `precheckSceneInstanceScope`/`enforceRunScope` 就被拒，`broker.startRun` 之前返回，`runs_total` 不变。真机 E2E 用「运行摘要条数 + `runs_total` + 证据数组长度」三者共同断言。

**P2-2 路径验收**：场景实例绑定 `external.zh-stopword-filter@1` → 预览显示「保留 N / 剔除 M」并带九字段证据 → 启动 → 摘要 `invoked_capability_ids` 含该能力、`external_capability_evidence` 九字段 → 冷重启后仍可读回同版本 → 更新到 `@2`（B 的字节）→ 旧实例启动被拒（版本漂移）→ 重绑到 `@2` → 重新预览 → 启动成功（`kept_digest` 与 v1 不同）→ 回滚到 `@1` → 再次要求重新预览 → 重跑后 `kept_digest` 恢复成 v1 的值。

---

## 10. 反例清单（每条都要有专项断言）

| # | 反例 | 期望 |
|---|---|---|
| N1 | 评测 `eval_failed` 或硬门失败（`ERR_SKILL_PRIVACY_LEAK`）后点批准 | 拒绝安装，`ERR_EXTERNAL_SKILL_NOT_ELIGIBLE` |
| N2 | 评测后把制品字节换掉再批准 | `ERR_EXTERNAL_SKILL_ARTIFACT_DRIFT` |
| N3 | 批准令牌重放 | `ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED` |
| N4 | 用 A 的批准令牌装 B | `ERR_EXTERNAL_SKILL_APPROVAL_MISMATCH` |
| N5 | 取回字节与 `source_record` 声明的 sha 不符 | `ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH`，不落盘 |
| N6 | 制品不是 `string[]`（如对象、数字数组、含重复） | `ERR_EXTERNAL_ARTIFACT_FORMAT` |
| N7 | 取回体积超限 | `ERR_EXTERNAL_FETCH_TOO_LARGE` |
| N8 | 停用后提交**旧预览依据** | 启动被拒，`runs_total` 不变，零 provider 调用 |
| N9 | 装 B 后旧场景绑定未重绑就启动 | `ERR_SCENE_CAPABILITY_VERSION_DRIFT`，消息含可用版本 |
| N10 | 回滚目标版本目录已缺失 | `ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING` |
| N11 | 回滚后不重新预览直接启动 | `ERR_SCENE_PREVIEW_MISMATCH`（既有机制） |
| N12 | 两笔同基线更新 | 第二笔 `ERR_EXTERNAL_SKILL_VERSION_CONFLICT`；单进程串行时表现为版本号按 `max+1` 递增，**绝不复用已落盘编号** |
| N13 | 安装提交时记录文件写入中断 | 恢复后：有目录无记录 → 删目录；有记录无目录 → 标 `corrupt` 并剔除能力 |
| N14 | 记录里 `artifact_sha256` 与磁盘字节不符 | `ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT`（fail-closed，不静默降级） |
| N15 | 渲染进程尝试直接调 `ExternalSkillInstall` 并自带 `eval_report` | 主进程**忽略**调用方传入的报告，只用自己签发的 `eval_report_id` 反查 |
| N16 | 外部能力被绑定但本次选择集合为空 | `ERR_SCENE_SCOPE_VIOLATION`（既有），不产生空 `invoked_capability_ids` |
| N17 | 安全题输出回显 `sensitive_tokens` | `ERR_SKILL_PRIVACY_LEAK`，`detail` 恒定不回显命中令牌 |
| N18 | **回滚到 v1 后再安装** | 新版本号取 `max(已落盘, 记录)+1`（得 v3）；v1/v2/v3 三目录并存，v2 字节一个字节不动；直接对已落盘版本调用 `writeVersionDir` → `ERR_EXTERNAL_SKILL_VERSION_CONFLICT` |
| N19 | **先建 Broker、再安装 Skill、同进程内调用** | 补登记后 `registry.get` 在册 `status:'active'`；未补登记则 8b 步 `ERR_CAPABILITY_DENIED`。重复补登记幂等 |
| N20 | **外部能力只出现在指令里、没真跑** | W4 确认返回体与场景回执都必须带 `external_capability_evidence` 九字段；证据里不含任何正文 |
| N21 | **签发 W4 确认单后停用 Skill，再提交旧确认单** | 启动前从磁盘重读能力身份与确认单签入的 `{id,version,artifact_sha256}` 比对，停用取不到身份 → `ERR_SCENARIO_CONFIRMATION_MISMATCH`，`runs_total` 不变，runner 零调用 |
| N22 | **点退出作废预览依据后，提交该依据再启动场景** | 启动分支先 plan（不调 runner）→ 预览依据 consume 失败 → `ERR_SCENE_PREVIEW_DISCARDED`，`runs_total` 不变，runner 计数不变（证据在 runner 调用前就被拒） |
| N23 | 离线夹具字节被篡改（摘要与冻结表不符） | `ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH`，与真实取回同一道对账，夹具通道不能绕过字节承诺 |
| N24 | **自助装配传入 `artifact_sha256` 想冒充别的字节** | 命令面**不接受**该字段；摘要只由宿主取回后实算并回给界面，界面无从声明 |
| N25 | 自助装配的仓库形状非法（`a/b/c`、`../x/y`、`-x/y`） | `ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED`，不发起任何请求 |
| N26 | 自助装配的制品路径非法（`/etc/passwd`、`a/../../b.txt`、`a\b.txt`、后缀 `.exe`） | `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`，不发起任何请求 |
| N27 | 自助装配的仓库根没有任何许可证文件（如 `6/stopwords-json`） | `ERR_EXTERNAL_FETCH_LICENSE_MISSING`，比评测门更早一步拒；许可名由宿主从正文识别，认不出写 `UNSPECIFIED` 而不是空或 `UNKNOWN` |
| N28 | 自助装配的制品格式合法但内容过不了评测门（缺 `请`/`说`/`分`/`时`） | 取回与解析都成功，评测裁决 `needs_improvement`，批准被拒 `ERR_EXTERNAL_SKILL_NOT_ELIGIBLE` |
| N29 | **界面许可声明保持默认值（`MIT`），实际许可证正文是 Apache-2.0** | 批准面必须显示 `Apache-2.0`，摘要必须是 Apache 那份字节的摘要；填了声明时另起一行标「你的声明：MIT（仅作标注）」，**识别结果不变** |
| N30 | 指定 `license_path` 但该路径在提交下取不到 | `ERR_EXTERNAL_FETCH_LICENSE_MISSING`，消息给出该路径与提交短 sha；**不回落根目录候选表**（否则「我指定了 A 却装的是 B」） |
| N31 | 根目录没有许可证、也没指定路径 | `ERR_EXTERNAL_FETCH_LICENSE_MISSING`，消息列出试过的四个候选路径，**不悄悄回退到别处** |
| N33 | **`license_path` 带盘符**（`C:/licenses/terms.txt`、`C:licenses/terms.txt`、`c:terms.txt`、`D:/x/LICENSE`） | `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`，在**读取任何文件之前**拒；同一会话改回 `licenses/terms.txt` 仍能取回（拒的是盘符，不是把整条路堵死） |
| N37 | **夹具根本身是 junction 或符号链接**（`GP_EXTERNAL_SKILL_FIXTURE_DIR` 指向一个链接，链接目标在别处） | 根必须先 `lstat`，命中即 `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`「夹具根目录本身是链接或 junction，拒绝读取」；被拒后台账零新增；换成真实根、同一份字节、同一路径仍能取回 794 词（拒的是根链接，不是这条路径） |
| N38 | **真实落点核不出来**（权限、设备错误） | 不得 `return target` 放行——核不出来就说不清读到的是哪份文件。根与目标各一处，都拒绝读取；`ENOENT` 例外，仍交给调用方的 `lstat` 给出既有的「夹具文件不存在」 |
| N35 | **父目录是 junction 或符号链接**（`linked/terms.txt`：无 `..`、无盘符、不以分隔符开头，最终文件 `lstat` 仍是普通文件） | `assertNoLinkSegments` 逐段 `lstat` 命中 `isSymbolicLink()` → `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`「仓内路径经过链接或 junction，拒绝读取：X」；同一夹具根下的普通子目录仍能取回（拒的是链接，不是整根）；被拒后台账零新增 |
| N36 | **安全拒绝被改写成「取不到」** | 取回链的 catch 对 `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED` 必须原样抛出，不得转成 `ERR_EXTERNAL_FETCH_LICENSE_MISSING`——前者让用户「别走这条路」，后者让用户「换个路径再试」，方向相反。夹具分支与网络分支各一处，H43 断言两处都在 |
| N34 | **夹具读取的解析目标落在夹具根之外**（`C:/Windows/win.ini`、`C:licenses/terms.txt`、`../../external-skill/self/LICENSE`） | `assertInsideDir` 抛 `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`；`readFixtureFile` / `readFixtureFileAny` 两处都必须走它（静态门断言裸 `path.resolve(fixtureDir, filePath)` 出现 0 次） |
| N32 | `license_path` 形状非法（`../LICENSE`、`/etc/passwd`、`a\b.txt`、超 200 字符） | `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED`，不发起任何请求；留空（`undefined`/`'`）**不是**错误，返回 `null` 并走候选表 |

---

## 11. 稳定码表（本片新增）

| 码 | 含义 |
|---|---|
| `ERR_EXTERNAL_FETCH_ENDPOINT_DENIED` | 目标不在端点白名单，或协议/方法不合规 |
| `ERR_EXTERNAL_FETCH_TIMEOUT` | 三次重试后仍超时 |
| `ERR_EXTERNAL_FETCH_TOO_LARGE` | 超出体积上限 |
| `ERR_EXTERNAL_ARTIFACT_FORMAT` | 制品不是合法 `string[]`（含重复、超长项） |
| `ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH` | 字节哈希与声明不符 |
| `ERR_EXTERNAL_SKILL_PHASE` | 非法状态转换 |
| `ERR_EXTERNAL_SKILL_NOT_ELIGIBLE` | 评测裁决不允许安装 |
| `ERR_EXTERNAL_SKILL_APPROVAL_REQUIRED` | 无批准令牌 |
| `ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED` | 令牌已用 |
| `ERR_EXTERNAL_SKILL_APPROVAL_MISMATCH` | 令牌与目标版本/字节不符 |
| `ERR_EXTERNAL_SKILL_ARTIFACT_DRIFT` | 批准后字节变了 |
| `ERR_EXTERNAL_SKILL_ARTIFACT_CORRUPT` | 记录与磁盘字节不符（fail-closed） |
| `ERR_EXTERNAL_SKILL_VERSION_CONFLICT` | 并发双提交 |
| `ERR_EXTERNAL_SKILL_ROLLBACK_TARGET_MISSING` | 回滚目标版本目录不存在 |
| `ERR_EXTERNAL_SKILL_IN_USE` | 有活动运行引用，拒绝卸载 |
| `ERR_EXTERNAL_SKILL_ORPHAN_ARTIFACT` | 启动恢复发现孤儿制品（已清理） |
| `ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED` | 自助装配的仓库坐标形状不合法 |
| `ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED` | 自助装配的制品路径不合法或后缀不在 `{.json,.txt}`；**v6 起也覆盖许可证路径**：带盘符（`C:/x`、`C:x`）、反斜杠、`..`、超 200 字符，以及夹具读取解析后落在夹具根之外 |
| `ERR_EXTERNAL_FETCH_LICENSE_MISSING` | 许可证取不到：留空时四个根目录候选路径都不存在；指定了 `license_path` 时该路径在提交下取不到 |

---

## 12. 失败恢复与并发

| 场景 | 规则 |
|---|---|
| 取回中途失败 | 不落任何制品（字节只在内存台账，30 分钟 TTL 自然过期）；状态留 `available`，可立即重取 |
| 评测中途崩溃 | worker 有超时（10 s）+ 宽限看门狗（2 s，`ERR_EVAL_SANDBOX_TERMINATION_PENDING`），宿主侧不落半份报告；候选临时目录由 `dispose()` 删 |
| 安装写入中断 | 制品目录先落（`artifact.json` → `LICENSE` → **`artifact.meta.json` 最后写**，meta 存在即「这版齐了」），记录后落；恢复时按 §6 的孤儿/缺失规则收敛 |
| 并发两笔更新 | 单写队列串行 + `max(已落盘, 记录)+1` 取号，第二笔不会复用编号（同进程串行时表现为 v2、v3 依次推进；并发读到同一基线时才可能撞 `ERR_EXTERNAL_SKILL_VERSION_CONFLICT`） |
| 卸载时有运行在跑 | `ERR_EXTERNAL_SKILL_IN_USE`，提示先停运行 |
| 网络不可用 | 只影响「取回」；已安装版本的评测、启动、回滚全部离线可用。**真机取回失败不得阻断离线反例的验证**——E2E 里两者分开报结果 |

---

## 13. 验收命令（本片交付时逐条给出实际输出）

| 命令 | 期望 |
|---|---|
| `node scripts/verify-p11-external-skill.cjs` | 契约专项 **175 断言**（v4 加自助装配 H 段 30 条；v5 加 H31–H36：许可路径校验留空返回 null + 五类非法路径被拒 / 许可名只取正文识别、声明另存 / 指定路径只试那一个 / 指定路径取不到有明确码与路径 / 来源记录含 `license_path` 与 `license_declared` / 占位记录是 `UNSPECIFIED`；**v6 加 H37–H39**：盘符绝对与相对路径四例全拒且 `licenses/terms.txt`/`LICENSE` 不被误伤 / `assertInsideDir` 对三类越界目标全拒且仓内路径通过 / 静态门断言两处读取都走统一入口；**v7 加 H40–H43**：父目录是 junction 时读取前被拒且字符串层确实放行（只有「字符串放行 + 读取拒绝」才证明逐段检查在起作用）/ 每段都 `lstat` 且不用 `statSync` / 逐段后还核 `realpath` / 两条取回分支都不把 `ARTIFACT_UNSUPPORTED` 改写成 `LICENSE_MISSING`；**v7.1 加 H44–H46**：夹具根目录本身是 junction 时读取前被拒且字符串层放行、真实根仍能取回 / 根与目标核不出落点时都拒绝且无裸 `return target` / `assertFixtureRoot` 拒根链接且主进程两处都在拼子目录之前调用）全 PASS |
| `node scripts/verify-p11-external-skill-electron.cjs` | 真机 **136 断言**（S1–S12 既有 + **S13 自助装配**：登记样本之外 `raw/fixes-zh.txt` → 引用判定 → 取回 794 词文本制品 → 宿主实算摘要 → 评测 3/3 → 批准面显示 commit+路径 → 安装 v2 → 场景重绑 v2 → 预览证据 → 启动回执 → 冷重启读回；**S14 许可识别**：默认输入下 Apache-2.0 夹具必须显示 `Apache-2.0` 且摘要属于 Apache 那份字节、不填声明时不显示「你的声明」行；**S15 许可路径**：根目录无许可证且留空 → 明确被拒并列出四个候选，指定 `licenses/terms.txt` → 取回 794 词、批准面显示实际路径与 `27403c974101` 摘要、许可名仍取自该文件正文）；**S16 盘符路径**：`C:licenses/terms.txt` 与 `C:/Windows/win.ini` 都在读取前被拒且页面无「已取回」记录（零字节进内存台账），改回 `licenses/terms.txt` 同一会话仍能取回 794 词（拒的是盘符，不是把整条路堵死）；**S17 链接检查**：同一夹具根下的普通子目录仍能取回 794 词，父目录是 junction 时在读取之前被拒且错误文案含「链接或 junction」，被拒后台账零新增；**S18 根链接**：夹具根目录本身是 junction 时读取前被拒且文案含「根目录本身」、被拒后台账零新增，换成真实根后同一路径仍取回 794 词）全 PASS。真实 GitHub 联网取回另列结果，不阻断离线主链 |
| `node scripts/verify-m6c-skill-eval-bench.cjs` | 68 断言，不回归 |
| `node scripts/verify-m6d-skill-repo-gate.cjs` | 109 断言，不回归 |
| `node scripts/verify-scenario-workbench.cjs` | 65 断言（含 A17 静态门），不回归 |
| `node scripts/verify-p22-scene-instances.cjs` | **149 断言**，不回归 |
| `node scripts/verify-p22-scene-instances-electron.cjs` | 93 断言，不回归 |
| `node scripts/verify-w4-workbench-session.cjs` | 59 断言，不回归 |
| `node scripts/build-erasure-persistence-manifest.cjs --verify` | `ok=true violations=0 files=214`（新增写点必须已登记） |
| `npx.cmd tsc -b apps/web` + `npm.cmd run build` | exit 0 |
| `npx.cmd vitest run` | 103 files / 1865 tests 全绿 |

**停点**：以上全绿后停 `REVIEW REQUIRED`，附提交哈希、复验命令与真机连续证据；不自签认。

---

## 14. 实现落点（文件清单，供核对）

| 类型 | 文件 |
|---|---|
| kernel Schema + 状态机 | `packages/kernel/src/schema/external-skill.ts`（Schema、16 个稳定码、`applyExternalSkill*` 纯状态机；**实现落在 schema 层，不再单开 services 文件**——状态机与 Schema 必须同源，分文件会让 `phase` 校验和迁移表漂移） |
| kernel 导出 | `scripts/kernel-main-entry.ts`（新增 export 块）+ `scripts/build-kernel-main.cjs`（`sources` 登记） |
| 取回 | `electron/lib/external-skill/external-skill-fetch.cjs`（端点白名单、atom 确认、逐文件 sha256 对账；v3 新增 `readFixtureFile`/`fetchFixtureFiles` 离线夹具通道，与真实取回同一道摘要对账；v4 新增 `assertSupportedRepo`/`assertSupportedArtifactPath`/`readFixtureFileAny`/`fetchSelfServiceSource`，`confirmCommitInFeed` 与 `fetchFileAtCommit` 各加 `allowAnyRepo`/`skipDigestCheck` 开关供自助装配使用；**v5 新增 `assertSupportedLicensePath`（留空返回 `null`，非空则拒绝对路径/反斜杠/`..`/超 200 字符）与 `detectLicenseName`（按正文识别 MIT / Apache-2.0 / GPL-3.0 / GPL-2.0 / GPL / LGPL / MPL-2.0 / BSD-3-Clause / CC0-1.0 / CC-BY，认不出写 `UNSPECIFIED`）；`fetchSelfServiceSource` 里 `licenseCandidates = licensePathHint ? [licensePathHint] : LICENSE_CANDIDATE_PATHS`——指定了就只试那一个**）；**v6 新增 `DRIVE_PREFIX_RE`（`assertSupportedLicensePath` 在读取前拒 `C:/x` 与 `C:x`）与 `assertInsideDir(rootDir, resolvedPath, label)`（解析后必须等于根或以 `根 + path.sep` 开头），`readFixtureFile` 与 `readFixtureFileAny` 两处都改走它——字符串规则与文件系统归属是两套语义，只做前者会让盘符路径解析到夹具根之外**）；**v7 新增 `assertNoLinkSegments`（根以下逐段 `lstat` 拒 `isSymbolicLink`，最后核 `realpath`）与 `resolveFixturePath`（两个读取函数共用的唯一路径入口），`readFixtureFile` 与 `readFixtureFileAny` 都只调 `resolveFixturePath`——两处各写一遍会让其中一处漏掉新检查，而漏掉的那处照样能读文件；同时取回链两条 catch 分支都不再把 `ARTIFACT_UNSUPPORTED` 改写成 `LICENSE_MISSING`**；**v7.1 在 `assertNoLinkSegments` 最前面加根目录自身的 `lstat` 拒绝，并把 `realpath(root)`/`realpath(target)` 拆成两个 try——原来一次 catch 全 `return target`，等于把「核不出落点」当成「没问题」** |
| 离线夹具 | `scripts/fixtures/external-skill/<A\|B\|C>/{stopwords-zh.json,LICENSE}`（A/B/C 三版固定字节，逐一对账 §1 冻结表；只经 `GP_EXTERNAL_SKILL_FIXTURE_DIR` 受控环境变量启用）+ v4 `scripts/fixtures/external-skill/self/{raw/fixes-zh.txt,LICENSE}`（自助装配验收样本 5023 B / `089d3bcd…`）+ **v5** `scripts/fixtures/external-skill/apache/self/{LICENSE,raw/fixes-zh.txt}`（Apache-2.0 正文 708 B / `694b7ac15007…`，制品同 `089d3bcd…`；验「默认输入下按实际正文展示」）与 `scripts/fixtures/external-skill/licpath/self/{licenses/terms.txt,raw/fixes-zh.txt}`（许可证只在 `licenses/terms.txt`、根目录**无** LICENSE；验「指定路径才取回」） |
| 取回台账 | `electron/lib/external-skill/external-skill-intake.cjs`（内存台账 30 分钟 / 20 条；`consume` 清字节留墓碑；`materializeCandidate` 是唯一 fs 写点） |
| 宿主规则 | `electron/lib/external-skill/external-skill-rules.cjs`（`p11-zh-filter-v1`：字符级最长匹配切词 + `wrapAsCandidateModule` 生成自包含候选模块） |
| **唯一执行入口** | `electron/lib/external-skill/external-skill-runner.cjs`（v2 新增：`runExternalCapability` 读制品 → 切词 → 产出九字段证据；W4 确认与场景范围执行共用这一份实现，失败码 `ERR_EXTERNAL_SKILL_UNAVAILABLE` / `ERR_EXTERNAL_SKILL_VERSION_DRIFT`） |
| 持久化 | `electron/lib/external-skill/external-skill-store.cjs`（记录文件 + 制品目录 + 批准令牌 + 一次事务 + 启动恢复；v4 支持双形态：`artifact.json` / `artifact.txt`，`meta.artifact_format` 决定读哪份、缺省按 json 兼容旧档） |
| 服务层 | `electron/lib/external-skill/external-skill-service.cjs`（`PINNED_SOURCES` 冻结字面量 + 取回/评测/批准/安装/回滚/停用/卸载/恢复编排；v4 新增 `fetchSelfService`，与固定样本共用同一份 `intake`/评测/批准/安装链） |
| 能力目录合并 | `electron/lib/external-skill/external-capability-catalog.cjs`（`manifestForInstall` / `projectInstalled` / `listForWorkbench` / `listForScene` / `readCapabilityArtifact`） |
| 评测题型 | `electron/lib/skill-eval/skill-eval-fixtures-zh-filter.cjs`（三套各 3 题 + `PINNED_SET_HASHES` + `scoreFilterTask`） |
| 评测编排 | `electron/lib/skill-eval/external-skill-eval.cjs`（冻结 → 探针 → 逐题 → 组信封 → 报告；评分器摘要绑定「fixtures + 本文件」两处字节） |
| 范围执行 | `electron/lib/scene/scene-run-scope.cjs`（v3 拆为 `planRunScope` 纯判定 + `executeRunScopePlan` 真执行，`enforceRunScope` 保留兼容封装；`applyExternalCapabilities` 调 runner，变换型不收缩外发集；runner 失败码映射为场景码） |
| 场景能力目录 | `electron/lib/scene/scene-capability-registry.cjs`（`assembleManifests({bundle, growthDataDir})`，不传目录时行为不变） |
| **Broker 热登记** | `electron/lib/agent/agent-run-broker.cjs`（抽出 `registerCapabilitySet`；v3 `runRecord.externalCapabilityEvidence` 与 `summarizeRun().external_capability_evidence`）+ `electron/lib/agent/agent-run-runtime.cjs`（`registerCapabilitiesIntoBroker`）；`electron/main.cjs` 每次运行命令前补登记；确认单身份比对不依赖 Broker 注册表，改读磁盘权威 |
| W4 证据接桌面 | `apps/web/src/lib/data-command.ts`（`ExternalCapabilityEvidenceView` 九字段 + `ScenarioConfirmRunResult.external_capability_evidence`）+ `apps/web/src/pages/ScenarioWorkbench.tsx`（`externalEvidence` state + `gp-scenario-external-evidence` 区块，只展示摘要与规模不复制正文） |
| 回执 Schema | `packages/kernel/src/schema/scene-instance.ts`（`SceneExternalCapabilityEvidenceSchema` 九字段 + `SceneRunScopeSummarySchema` 第 9 键 `external_capability_evidence`）+ `electron/lib/erasure/erasure-scene-instances.cjs`（`SCOPE_SUMMARY_KEYS` 9 键、`EXTERNAL_EVIDENCE_KEYS`、`validateExternalEvidence`、两级旧档升级） |
| 主进程命令 | `electron/main.cjs`（`EXTERNAL_SKILL_COMMANDS` 12 条，含 v4 `ExternalSkillFetchSelf`，夹具根固定拼 `self` 子目录 + W4 推荐池与 `ScenarioConfirmRun` 能力核验改走合并目录 + v3 `readCurrentExternalCapabilityIdentity`/`executeW4ExternalCapabilities` 顶层函数自带 require + 场景启动 `planRunScope`→预览 consume→`executeRunScopePlan` 顺序 + 夹具只从受控环境变量读） |
| 渲染端白名单 | `electron/lib/domain-commands.cjs`（12 条命令登记） |
| 桌面页面 | `apps/web/src/pages/ExternalSkillsPage.tsx` + `apps/web/src/lib/external-skills.ts`；导航第 6 项 `skills`（`Sidebar.tsx` / `App.tsx` 的 `PageKey`、`HERO_COPY`、`titles`）；**v5**：`referenceLicensePath`（仓内路径，留空走候选表）与 `referenceLicenseDeclared`（声明，仅标注）**两个默认值都是空串**——早先声明默认 `MIT` 会盖住宿主识别；`fetchExternalSkillSelf` 必须透传 `license_path`（漏传会让「填了路径」等于没填，主进程改按根目录候选表试） |
| 写点登记 | `electron/lib/erasure/persistence-write-classifier.cjs`（新增 `{module:'external-skill-intake.cjs', fn:'materializeCandidate'}`，19 → 20）+ `scripts/verify-m3-d3b-5b-2.cjs` 计数同步 |
| 专项 | `scripts/verify-p11-external-skill.cjs`、`scripts/verify-p11-external-skill-electron.cjs` |

**§7 补充**：上面 14 个冻结 test-id 之外，页面另有 `gp-external-skills-page`（页根）、`gp-external-skill-fetch-a` / `-fetch-b` / `-fetch-c`（取回三个固定版本，C 是拒绝反例）、`gp-external-skill-evaluate`、`gp-external-skill-install`、`gp-external-skill-recover`、`gp-external-skill-eval`（评测结果块）、`gp-external-skill-rollback-target`、`gp-external-skill-catalog-entry`。冻结 14 个不变，新增的只是给 E2E 走主链用。

**§7 v2 补充 · GitHub 引用入口**（开工卡要求，首片缺失）：页面顶部新增「⓪ GitHub 引用入口」段，test-id `gp-external-skill-reference-url` / `gp-external-skill-reference-commit` / `gp-external-skill-reference-check` / `gp-external-skill-reference-result`。用户填「仓库 URL + 提交」，点「核验引用」：仓库不在 `stopwords-iso/stopwords-zh` 或提交不在三个冻结 sha 里 → 明确拒绝并说明「本片只支持已登记的样本」；命中 → 报出对应版本（如「已核过：A · 2016 基线（788 词）· 提交 …」）并引导到对应「取回版本 X」按钮。**这是「只支持登记样本」的首片边界，不是假装支持任意仓库**——登记之外一律拒绝，因为本片没有为任意仓库做端点策略与字节承诺。

**§7 v5 补充 · 许可证链**：许可名**只**来自 `detectLicenseName(licenseBytes)`——用户填的名字存 `license_declared`，批准面单独一行 `gp-external-skill-license-declared` 标「你的声明：X（仅作标注，不覆盖上面的识别结果）」。`gp-external-skill-license` 一行同时给出「名称 · 文件 `license_path` · 摘要前 16 位」，三项都来自同一固定提交下实际取回的那份字节。新增 `gp-external-skill-reference-license-path` 输入框（仓内路径）。**留空 ≠ 错误**：`assertSupportedLicensePath(undefined|')` 返回 `null`，走根目录候选表；指定了就只试那一个，取不到给 `ERR_EXTERNAL_FETCH_LICENSE_MISSING` 并写出路径与提交短 sha。

**§3 v7.1 补充 · 三个位置，三道检查**：链接可能在三个位置出现——根目录自己、根内某一层、最终文件。三道检查各管一段：根自身 `lstat`（v7.1）、根以下逐段 `lstat`（v7）、`realpath` 确认两边同树（v7）。**漏掉哪一道，那个位置就是敞开的**；v7 只做了后两道，根自身是敞开的，因为逐段循环从根的下一段开始，而 `realpath` 会把两边一起解析过去。

**§3 v7 补充 · 路径的两层与链接**：v6 把「字符串规则」与「文件系统解析」分开，v7 再把文件系统这一层拆成「解析结果在不在根内」与「解析路径上有没有链接」。后者只有逐段 `lstat` 才看得见——junction 的 `isSymbolicLink()` 在 `stat` 下恒为 false，只查最终文件会把它当成普通文件放过去。**并且两个读取入口必须共用同一个路径入口**：检查写两遍，加一道就漏一处，而漏的那处照样能读文件。

**§3 v6 补充 · 路径的两套语义**：字符串规则（不以分隔符开头、不含 `..`、无反斜杠）与文件系统语义（`path.resolve` 之后落在哪）是两件事，只做前者会漏掉 Windows 盘符路径——`C:licenses/terms.txt` 既不以分隔符开头也不含 `..`，但 `path.resolve` 会把它解析到「C 盘当前目录」。所以两道都要有：`assertSupportedLicensePath` 在**发起请求之前**拒盘符，`assertInsideDir` 在**读文件之前**核解析后归属。**只验校验器的返回值不算验完**——夹具读取必须自己再核一次，否则校验器被绕过时读取照样能读本机文件。

**§7 v4 补充 · 自助装配入口**：同一段里新增 `gp-external-skill-reference-path`（制品路径）、`gp-external-skill-reference-license`（许可证路径，可空走候选表）、`gp-external-skill-fetch-self`（按这个引用取回）、`gp-external-skill-fetched`（取回件区块，含形态文案「每行一词的文本制品」/「字符串数组」）、`gp-external-skill-fetched-sha`（宿主实算摘要）、`gp-external-skill-source-identity`（批准面上的 `commit = … · 文件 = …`）。**核验语义从「必须命中三个冻结 sha」改为「受支持范围判定」**：仓库坐标合法 + 40 位 SHA + 路径无穿越无反斜杠 + 后缀 `.json`/`.txt` → 报「这条路可以走」；真正的判定仍在主进程（feed 内提交、许可证存在、可解析、过评测门）。批准面显示 `commit + 文件清单` 而不只是仓库名，是为了让「同仓另一个制品」不会看起来像同一份东西。
