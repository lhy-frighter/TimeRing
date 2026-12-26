# 贡献与许可

欢迎反馈问题和建议。提交代码前请先与维护者确认贡献条款。涉及商业再授权的贡献须另行取得贡献者的明确许可，提交 PR 本身不代表同意商业再授权。见[项目许可](LICENSE)。

# 贡献与协作约定

这个仓库是单人自用项目，但长期由"人 + AI 工程师"接力维护。下面这些约定是为了让下一个接手的人（或模型）不用先踩一遍坑。

---

## 1. 动手之前

1. 先读 [README.md](README.md) 摸清形态，再读 [docs/DEMO.md](docs/DEMO.md) 与 [docs/PUBLICATION-REVIEW.md](docs/PUBLICATION-REVIEW.md)（哪些文件不公开、为什么）。
2. 涉及产品判断的改动，先看 [docs/PRODUCT-CONSTITUTION.md](docs/PRODUCT-CONSTITUTION.md)。宪法与已批准决策优先于任何实现便利。
3. 代码事实优先于文档：文档与 `electron/main.cjs` 冲突时以运行时行为 + 主进程实现为准，并顺手把文档改对。

> 内部交接记录（`docs/HANDOVER.md`、`docs/DEVIATIONS.md`、`docs/CURRENT-SYSTEM.md`、`docs/DECISION-LOG/` 等）**不在公开快照里**，本文件提到它们只是因为仓库作者本机存在这些文件；公开读者可以忽略相关引用。

## 2. 硬性禁令

- **不要 `git commit` 或 `git push`，除非用户明确要求。** 默认只在工作区改动并报告。
- **不要动业务 schema、确认门流程、导航架构**，除非任务本身要求；这三样是产品承诺的载体。
- **不要为了让测试变绿而放宽断言**。断言失败时先判断是实现错还是断言错；断言错要写清理由再改。
- **不要在验收脚本里写真实用户档案路径**。所有 Electron 验收必须用隔离目录：`--gp-user-data=<tmp>`。
- **不要删除或改写 `docs/DECISION-LOG/` 里的历史决策**；新决定追加，旧决定标失效原因。

## 3. 改动节奏

1. 定位 → 读现有实现（`grep`/`read`，别猜）→ 最小改动。
2. 展示层改动：跑 `npx tsc --noEmit -p apps/web/tsconfig.json` + `npm run build`。
3. 主进程或内核改动：跑受影响模块的 `verify-*.cjs`，并在提交说明里列出实际断言数。
4. 收尾复跑顺序（约 25 分钟，全部应 EXIT=0）：

```bash
node scripts/verify-design-tokens.cjs            # 4（静态，先跑，最快）
node scripts/verify-mcp-clients.cjs              # 51
node scripts/verify-mcp-today-core.cjs           # 26
node scripts/verify-mcp-scope-electron.cjs       # 26
node scripts/verify-mcp-electron.cjs             # 44
node scripts/verify-mcp-tailscale-mapping.cjs    # 18
node scripts/verify-go-schedule-electron.cjs     # 13
node scripts/verify-confirm-defer-mcp-legacy-electron.cjs  # 19
node scripts/verify-t1-time-plan-electron.cjs    # 66
node scripts/verify-u-continuous-electron.cjs    # 19
node scripts/verify-b-profile-electron.cjs       # 18
node scripts/verify-w2-action-backflow.cjs       # 51
node scripts/verify-w2-backflow-electron.cjs     # 35
node scripts/verify-w3-desktop-polish.cjs        # 24
node scripts/verify-m3-d2-m1-migration-desktop.cjs  # 25
node scripts/verify-m4e-scene-electron.cjs       # 26
node scripts/verify-m5b-scene-electron.cjs       # 24
node scripts/verify-m5c-scene-electron.cjs       # 23
node scripts/verify-m5d-scene-electron.cjs       # 86
node scripts/verify-p5-capability-evidence-electron.cjs    # 55
node scripts/verify-scenario-workbench.cjs       # 65
node scripts/verify-w4-workbench-session.cjs     # 59
node scripts/verify-m3-m4-weekly-loop-electron.cjs         # 85
```

> Electron 套件必须**串行**跑。两条以上同时启动会抢焦点，`locator.check()` 曾出现「点击后状态没变」的假失败（用基线提交对照可证明不是回归）。

> PowerShell 提示：`command | Select-Object -Last N` 会让 `$LASTEXITCODE` 报 1，即使命令本身成功。要判退出码就重定向到文件，再读 `$LASTEXITCODE`。

## 4. 提交粒度

一次提交只讲一件事，前缀沿用现有风格：

- `feat(mcp): …` / `fix(mcp): …` / `test(mcp): …`
- `feat(ui): …` / `fix(ui): …` / `docs(…): …`
- `chore(build): …`

信息体里写清：改动动机、影响面、跑过哪些验收（带断言数）、有没有未验证部分。

## 5. 界面改动

- 只改展示层，保留协议名、状态码、日志字段、命令名、测试标识（`data-page` / `data-testid` / `gp-*` class）。
- 文案要求：标题 4–12 字；说明 ≤28 字一句；按钮用具体动词；已有标题下方不重复解释；空态只显示当前下一步。
- 主流程不得出现工程术语：`legacy`、`scope_mode`、`IPC`、`renderer`、主进程、落盘、投影、幂等键、白名单、回执 ID、测试编号。
- 不新增弹窗/卡片/问号；不折叠关键风险（外发对象、工具、期限、不可逆后果必须在决策处可见）。
- 视觉一律走语义令牌；`var(--color-rule)`、`var(--color-ink-muted)`、`var(--fg-*)` 这类**未定义变量**会让边框和灰阶层级静默失效 —— 用 `apps/web/src/styles/tokens.css` 里的定义集做一次差集检查。
- 组件零硬编码视觉值；粒子系统与墨金/沙材方向不许改。

## 6. 文档

- 新增验收脚本时同步更新 [docs/ACCEPTANCE-MCP.md](docs/ACCEPTANCE-MCP.md)（命令 + 断言数）。
- 改了用户可见行为，同步改 README / docs/DEMO.md 里对应描述，避免文档说谎。
- 交接时在内部交接文档（`docs/HANDOVER.md`，**不入公开快照**）末尾追加一节：日期、基线 commit、提交清单、关键事实、回归表、停点、未验证项。

## 7. 安全与隐私

- 新增加解密、监听端口、外发请求，必须同时更新 [SECURITY.md](SECURITY.md) 与 [docs/PRIVACY-REVIEW.md](docs/PRIVACY-REVIEW.md)。
- 本地端口默认只绑 `127.0.0.1`；凭据用常量时间比较；令牌不写日志、不进备份。
- 破坏性操作只在隔离档案里演练。

## 8. 环境

- Windows 10/11 x64，Node ≥ 22.19（仓库用 **npm workspaces**，`npm ci` / `npm run *` 直接跑即可）。
- 干净克隆能不能构建，用一条命令验证：`node scripts/verify-clean-clone-build.cjs`（克隆当前 HEAD → `npm ci` → `build` → `test`，并逐字节比对三份产物）。
- 打包产物可能被本机 Application Control 拦截，这属于机器策略，不是应用缺陷；开发时用 `npm run electron:dev`。
- Playwright 启动前必须 `if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;`，否则 `_electron.launch()` 失败。
