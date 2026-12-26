![TimeRing · 成长合伙人](docs/brand/banner.png)

[简体中文](README.md) · [Desktop walkthrough](docs/DEMO.md) · [Connect a coding agent or Minis](docs/MCP.md) · [Data and privacy](docs/PRIVACY-REVIEW.md)

# TimeRing

**Build a workspace for one task. Keep what you learned for the next one.**

TimeRing is a local-first Windows app. Turn a conversation into an editable workbench, put the work on your calendar, and save the context you need for recurring projects. When you switch AI assistants, you choose which plans, reference materials and lessons the next one can use.

I built TimeRing to explore how AI tools could adapt to the work. Today you might need a checklist. Tomorrow you might need two projects to cross-check each other. Whatever tool you pick, **the record of what you tried, why you chose it and what happened next should stay with you.**

Windows 10/11 x64 · `1.0.0` source-available preview · Chinese interface · [Free for noncommercial use](LICENSE) · [Commercial licensing](COMMERCIAL.md)

## A workbench for one question

> I left-joined my survey responses to the follow-up records. The row count jumped from 1,248 to 1,307. The report is due tomorrow. Where did those 59 extra rows come from?

A few turns into the conversation, you realize the second reply had the best plan. Go back to it and select **整理成工作台** (Turn into a workbench). Keep three checks, then add a note to preserve the source files and document the join in the report.

![The original discussion alongside a three-step plan you can edit before creating the workbench](docs/evidence/workbench-plan.png)

*Desktop capture using a sample conversation and a simulated local reply. [See the resulting workbench.](docs/evidence/workbench-task.png)*

1. **Shape the task.** Rename it, select or add steps, and pick the sources and tools you need. You can also start directly in the temporary workbench. Creating it sends no materials to a model.
2. **Do the work.** Review what the model would receive, then ask for a draft or write your own. The task appears in Now only after you choose Create action. If you close the app, resume from the original reply or your recent tasks.
3. **Wrap up.** Suppose you find that some people had several valid follow-up visits. Record that finding in a review. Choose **保留并关闭** (Keep and close) to clear the temporary inputs and selections. The action stays in your archive. You choose which related reviews and knowledge items to link to it.

**A month later, you need to join two more tables.** One line from the earlier review might be enough to change what you do next.

> Before deduplicating on person ID, check whether each row represents a person or a visit.

When the next task matches, TimeRing can surface one relevant lesson with a link back to the action and review. Use it, ignore it, or turn reminders off. Archiving a workbench never turns an entire conversation into a judgment about you. Deselecting a link leaves the original record intact.

## One task, a recurring project, or a week of work

| Question | What you can do |
|---|---|
| Where does this fit today? | Import a schedule, review the proposed actions and plan by day, week or month. Check for conflicts against a read-only ICS calendar and drag a task to reschedule it. |
| How long did it take last time? | Start the timer and compare the estimate with the recorded duration when you finish. If 30 minutes turned into 70, use 70 as the next default without changing existing plans. |
| Do I have to explain the project every week? | Create a long-term scene for a recurring job such as a weekly survey audit. Choose its goal, sources, tools and reminder schedule. You decide when to run it. |
| Does the report match the analysis? | Start a cross-scene task from a reply. Ask the data scene to check the sample and the writing scene to check the claims. Confirm assignments for two to four scenes, run them in sequence and compare the evidence side by side. |

A workbench lasts for the task at hand. A scene keeps a setup you expect to reuse. **Scenes can share a question while keeping separate permissions for their sources.**

## Give different agents a way to pick up the same work

Switching coding assistants often means explaining the project, the last decision and the last mistake all over again. TimeRing runs an **MCP server** on your desktop. Coding agents and personal assistants that support Streamable HTTP and bearer tokens can ask about the parts of your work you choose to share.

| Connection | Example access | Example request |
|---|---|---|
| Desktop coding agent | Selected reviews and knowledge excerpts | “Before writing the join, look up the survey review. Why did we get 59 extra rows? List the assumptions to test.” |
| Planning assistant | Shared weekly schedule, selected actions and permission to propose drafts | “Check the plans I shared for this week and propose a task to review the join rules.” |
| Minis on iPad | Selected items from today’s schedule only | “What’s next on the schedule I shared with you?” |

Open **我的 → 模型与数据 → AI 连接** (My profile → Models and data → AI connections). Enable sharing and select items in the shared list. Give each client its own tools, items and expiry. Today and this week have separate selections. A new connection defaults to read-only with no items selected.

- **Five read tools** cover today, this week, actions, past experience and knowledge excerpts. They cannot see unshared appointments or automatically inspect your editor or repository.
- **One proposal tool** can submit an action draft. Only your approval in the desktop inbox creates the action. An external agent cannot directly edit your calendar.
- **Mobile access currently goes through Minis.** Plan at your desk, then check what’s next on your iPad. I used `timering_today` to read a shared schedule on an iPad. The other five tools and natural-language answers on the current build still need device testing. There is no standalone mobile app yet.

Keep the desktop app running. After a restart, enable sharing and select the items again. The service listens on loopback by default. Use private HTTPS for another device. Permissions apply per connection, which several conversations may share. Results can reach the client's external model. Revoking access stops future requests only.

<details>
<summary>MCP tool reference for developers</summary>

| Tool | What it returns or submits |
|---|---|
| `timering_today` | Shared schedule for today and the next item |
| `timering_week` | Shared schedule by day, Monday through Sunday |
| `timering_list_actions` | Titles, status and dates of selected actions |
| `timering_recall_experience` | Keyword matches from shared reviews, with sources |
| `timering_search_knowledge` | Knowledge titles, excerpts and sources |
| `timering_propose_action` | One draft for approval on the desktop |

</details>

[Six tools and client examples](docs/MCP.md) · [Minis configuration](docs/mcp-minis-servers.example.json) · [MCP checks](docs/ACCEPTANCE-MCP.md)

## What is worth keeping?

- **How you changed your mind.** Track an initial guess, results, counterexamples and revised judgments under one question. Follow the knowledge map back to the sources.
- **How you built a skill.** Collect an actual practice session, the knowledge you applied and the review. Describe when the lesson applies, select what you want to share and preview a Markdown export.
- **What you believe about yourself.** A missed estimate could reflect an extra class or a harder task. Correct or withdraw a proposed interpretation, or simply keep a note without analysis. TimeRing gives you no overall score.

**Why TimeRing?** The hourglass runs whether or not you have anything to show for the day. When an earlier experience leads you to allow another half hour, skip a dead end or change direction, that time has come back into play.

<details>
<summary>View the Now screen</summary>

![TimeRing's Now screen and particle hourglass](docs/brand/now.png)

</details>

## Try it on Windows

Use Node.js 22.19 or later and npm. In PowerShell, run these commands from the project root to start the desktop app with a separate temporary profile.

```powershell
npm ci
npm run build
$demo = Join-Path $env:TEMP ("timering-demo-" + [guid]::NewGuid())
npx electron . --gp-user-data="$demo" --gp-storage-mode=file
```

Try writing one action, scheduling it and recording a review when you finish. This path requires no model key. To reopen the same demo profile, repeat the last command in the same PowerShell window.

- For daily use, `npm run electron:start` opens your default profile. If you have existing browser records, preview migration in My profile → Models and data → Archive location.
- The archive lives on your device. Schedules and some preferences live separately in the app's local storage. Use the built-in backup before changing devices. Model keys stay out of the backup. Pick your ICS file again after a restart.
- Windows packages are unsigned. A packaged build with the new icon still needs launch testing. Internal business use, paid deployment, resale and commercial integration require [prior written permission](COMMERCIAL.md).

<details>
<summary>Development, verification and design notes</summary>

| Directory | Responsibility |
|---|---|
| [apps/web](apps/web) | Desktop interface built with React, TypeScript and Vite |
| [electron](electron) | Local archive, backup and restore, run queue and MCP server |
| [packages/kernel](packages/kernel) | Actions, reviews, knowledge, sources and confirmation rules |
| [packages/model-gateway](packages/model-gateway) | Local Ollama, cloud DeepSeek and rule-based processing |

```bash
npm test
npm run verify:persistence-manifest
node scripts/verify-w4-session-electron.cjs
node scripts/verify-u-continuous-electron.cjs
node scripts/verify-mcp-scope-electron.cjs
```

Run Electron checks one at a time. Use `npm run dev` for the web interface alone. The full archive and workbench experience requires the desktop app.

[Product principles](docs/PRODUCT-CONSTITUTION.md) · [Workbench lifecycle](docs/WORKBENCH-SESSION-CONTRACT.md) · [Experience recall](docs/P7-RECALL-CONTRACT.md) · [Cross-scene comparison](docs/MULTI-SCENE-SYNTHESIS-CONTRACT.md) · [Brand artwork](docs/brand/README.md)

</details>

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Backup and restore](docs/DELIVERY.md) · [Third-party notices](THIRD-PARTY-NOTICES.md)
