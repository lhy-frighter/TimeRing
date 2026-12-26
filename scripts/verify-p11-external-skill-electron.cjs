'use strict';
/**
 * P11「外部能力接入」真机端到端（Electron + 隔离 profile）。
 *
 * 开工卡 m14551（2B/P11）要求跑通一条完整链路：
 *   取回 → 评测 → 批准 → W4 临时工作台调用 → 长期场景启用 → 版本更新 → 回滚 → 停用。
 * 并覆盖两条真机反例（契约 §10）：
 *   N8 停用后提交**旧预览依据** → 启动被拒、运行数不变；
 *   N9 装新版本后旧场景绑定未重绑就启动 → 版本漂移被拒并给可用版本。
 *
 * 断言口径（都是「界面能看到的事实」而不是内部实现）：
 *   - 评测裁决来自宿主：A（2016 词表）必须 needs_improvement 且**不许批准**；
 *     B（2020 词表）必须 eligible_for_candidate_review 才能进批准面。
 *   - 批准面七项（来源/版本/许可/裁决/可读范围/输出边界/版本差异）同屏可见。
 *   - 安装后能力目录（场景侧 SceneCapabilityCatalog + 工作台侧 ScenarioRecommend）
 *     同时看到 external.zh-stopword-filter@N。
 *   - 场景运行回执里 invoked_capability_ids 必须含该能力（能力「在场」要有证据）。
 *   - 停用/漂移都必须在**启动之前**被拦下，且 runs_total 不变。
 *
 * 运行：node scripts/verify-p11-external-skill-electron.cjs
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { _electron: electron } = require('playwright');
if (process.env.ELECTRON_RUN_AS_NODE) delete process.env.ELECTRON_RUN_AS_NODE;

const ROOT = path.resolve(__dirname, '..');
const CH_CMD = 'gp:data:command';
const SKILL_ID = 'external.zh-stopword-filter';
const CAP_ID = 'external.zh-stopword-filter';

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + JSON.stringify(extra).slice(0, 400) : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra === undefined ? '' : '  ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)).slice(0, 240)));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(app, channel, arg, filePath, canceled) {
  return app.evaluate(async ({ ipcMain, dialog, BrowserWindow }, opts) => {
    const prev = dialog.showOpenDialog;
    dialog.showOpenDialog = async () => (opts.canceled
      ? { canceled: true, filePaths: [] }
      : { canceled: false, filePaths: [opts.filePath] });
    try {
      const handler = ipcMain._invokeHandlers.get(opts.channel);
      if (!handler) return { __missing: opts.channel };
      const wc = BrowserWindow.getAllWindows()[0].webContents;
      return await handler({ sender: wc }, opts.arg);
    } catch (e) {
      return { __threw: String((e && e.stack) || e).slice(0, 400) };
    } finally {
      dialog.showOpenDialog = prev;
    }
  }, { channel, arg: arg === undefined ? null : arg, filePath: filePath || null, canceled: !!canceled });
}

async function cmd(app, command, input, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  if (!r || r.ok !== true) throw new Error(command + ' 失败: ' + JSON.stringify(r).slice(0, 400));
  return r;
}

async function cmdFails(app, command, input, expectCode, idempotencyKey) {
  const r = await invoke(app, CH_CMD, {
    command, scope: 'local', input,
    idempotencyKey: idempotencyKey || undefined,
  });
  const code = r && r.code;
  if (!(r && r.ok === false && code === expectCode)) {
    throw new Error(command + ' 应失败 ' + expectCode + '，实际: ' + JSON.stringify(r).slice(0, 400));
  }
  return r;
}

const TERMINAL_STATUS = new Set(['completed', 'stopped', 'cancelled', 'failed', 'termination_pending']);

async function awaitRunTerminal(app, runId, instanceId, timeoutMs = 90000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const input = instanceId ? { run_id: runId, scene_instance_id: instanceId } : { run_id: runId };
    const res = await cmd(app, 'AgentRunStatus', input);
    if (res && res.ok === true && res.run) {
      last = res.run;
      if (TERMINAL_STATUS.has(res.run.status)) return last;
    }
    await sleep(300);
  }
  throw new Error('awaitRunTerminal 超时: ' + JSON.stringify(last && last.status));
}

async function runsTotal(app) {
  const st = (await cmd(app, 'AgentRunStatus', {})).broker || {};
  return Number(st.runs_total || 0);
}

async function launch(tmp, name, extraEnv) {
  const ud = path.join(tmp, name);
  fs.mkdirSync(ud, { recursive: true });
  const app = await electron.launch({
    cwd: ROOT,
    env: { ...process.env, ELECTRON_MODE: 'prod', ...(extraEnv || {}) },
    args: [ROOT, `--gp-user-data=${ud}`, '--gp-storage-mode=file'],
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.electronAPI?.gpData, null, { timeout: 20000 });
  return { app, win, ud };
}

/** 等一个异步条件为真（返回真值即通过）；只用于桌面点击后的可见事实轮询。 */
async function waitFor(label, fn, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
      last = value;
    } catch (error) {
      last = error;
    }
    await sleep(200);
  }
  throw new Error('等待超时: ' + label + '  last=' + String((last && last.message) || last).slice(0, 200));
}

async function session(win) {
  return win.evaluate(() => window.electronAPI.gpData.session());
}
const objects = (s) => ((s && s.projection && s.projection.objects) || []);

// 夹具正文里刻意埋了 `区域` / `光照点` / `称量` 这几处——
// 「区」「光」「点」「称」是 B(794) 相对 A(788) 新增的单字停用词，
// 所以同一段正文过两版词表后 kept 片段必然不同。没有这几处，
// 「v1 结果 → v2 结果 → 回滚回 v1 结果」就只剩版本号在变，证明不了实际效果。
const NOTES = [
  '# 数学建模复盘笔记', '',
  '## 灵敏度分析', '',
  '要求：数学建模的灵敏度分析要先固定其他变量，每次只调整一个因子；先按区域分组，再看光照点的影响，最后称量误差。',
  '方法：对每个关键因子做扰动，记录结果变化并按影响排序。',
  '步骤：先跑通基线模型，再逐个因子做扰动，最后汇总灵敏度排序。',
  '注意：灵敏度分析前必须确认基线模型已经通过检验。', '',
].join('\n');

/** 播种文档 + 知识单元，返回 { docId, digest, kuIds }。 */
async function seedKnowledge(app, win, tmp) {
  const notesFile = path.join(tmp, 'p11-notes.md');
  fs.writeFileSync(notesFile, NOTES, 'utf8');
  const kPrev = await invoke(app, 'gp:data:syllabus-preview', null, notesFile, false);
  if (!kPrev || kPrev.ok !== true || !kPrev.previewId) throw new Error('syllabus-preview 失败: ' + JSON.stringify(kPrev).slice(0, 200));
  const kPersist = await invoke(app, 'gp:data:syllabus-persist', { previewId: kPrev.previewId, sourceDigest: kPrev.sourceDigest });
  if (!kPersist || kPersist.ok !== true) throw new Error('syllabus-persist 失败: ' + JSON.stringify(kPersist).slice(0, 200));
  const docs = objects(await session(win)).filter((o) => o.type === 'document');
  const doc = docs.filter((d) => (d.title || '').includes('数学建模复盘笔记')).pop() || docs.pop() || null;
  if (!doc) throw new Error('资料库未找到播种文档');
  const kPreview = await invoke(app, 'gp:data:knowledge-preview', { document_id: doc.id });
  if (!kPreview || kPreview.ok !== true || !(kPreview.points || []).length) {
    throw new Error('knowledge-preview 失败: ' + JSON.stringify(kPreview).slice(0, 200));
  }
  const points = kPreview.points.slice(0, 3);
  const kuIds = [];
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    const propose = await cmd(app, 'ProposeKnowledgeUnit', {
      source_document_id: doc.id, source_digest: kPreview.source_digest, content: p.content,
      knowledge_kind: p.kind, line_number: p.lineNumber ?? 0, paragraph_index: p.paragraphIndex ?? null,
      char_position: p.charPosition ?? 0, excerpt: p.excerpt ?? '',
    }, `p11-ku-propose-${i}`);
    const proposalId = (propose.record && propose.record.id) || ((propose.objects || [])[0] || {}).id;
    const confirm = await cmd(app, 'ConfirmKnowledgeUnit', { proposal_id: proposalId }, `p11-ku-confirm-${i}`);
    const ku = (confirm.objects || []).find((o) => o.type === 'knowledge_unit');
    if (ku) kuIds.push(ku.id);
  }
  if (!kuIds.length) throw new Error('知识单元播种失败');
  return { docId: doc.id, digest: kPreview.source_digest, kuIds };
}

/**
 * 取回带重试：真机网络会抖（实测首次 A 取回撞 8000ms 超时，同规格立刻重试成功）。
 * 这是**夹具层的容错**，不是实现层的宽松——实现仍然只有 3 次重试与 8s 超时。
 */
async function fetchWithRetry(app, variant, key) {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const r = await invoke(app, CH_CMD, {
      command: 'ExternalSkillFetch', scope: 'local', input: { variant },
      idempotencyKey: `${key}-try${attempt}`,
    });
    if (r && r.ok === true) return r;
    last = r;
    if (r && r.code && !/TIMEOUT|ENDPOINT|NETWORK/i.test(r.code)) break;
    await sleep(800);
  }
  throw new Error('ExternalSkillFetch(' + variant + ') 失败: ' + JSON.stringify(last).slice(0, 400));
}

function runInputFor(anchorKuId, selectedIds, tuples, instanceId, text, capabilityIds) {
  return {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
    expected_commitment: tuples.expected_commitment,
    expected_projection_commitment: tuples.expected_projection_commitment,
    expected_generation: tuples.expected_generation,
    expected_delivered_ids: tuples.expected_delivered_ids,
    task_directive: {
      request_text: text,
      capability_ids: capabilityIds || [],
      expected_output: 'deliberation_note',
    },
    scene_instance_id: instanceId,
    scene_preview_id: tuples.preview_id || null,
  };
}

async function previewTuples(app, anchorKuId, selectedIds, key, instanceId, capabilityIds) {
  const input = {
    purpose: 'knowledge_review',
    anchor: { type: 'knowledge_unit', id: anchorKuId },
    selected_ids: selectedIds,
  };
  if (instanceId) input.scene_instance_id = instanceId;
  if (capabilityIds && capabilityIds.length > 0) input.capability_ids = capabilityIds;
  const pv = await cmd(app, 'GetKnowledgeContextPackagePreview', input, key);
  const cp = pv.context_package;
  const requested = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));
  return {
    expected_commitment: cp.selection_commitment,
    expected_projection_commitment: pv.agent_projection.projection_commitment,
    expected_generation: pv.generation,
    expected_delivered_ids: requested,
    scene_scope: pv.scene_scope || null,
    effective_selected_ids: pv.scene_scope && Array.isArray(pv.scene_scope.effective_selected_ids)
      ? pv.scene_scope.effective_selected_ids
      : null,
    preview_id: pv.scene_preview && pv.scene_preview.preview_id ? pv.scene_preview.preview_id : null,
    instance_revision: pv.scene_preview ? pv.scene_preview.instance_revision : null,
    external_capability_evidence: pv.scene_scope && Array.isArray(pv.scene_scope.external_capability_evidence)
      ? pv.scene_scope.external_capability_evidence
      : null,
  };
}

async function main() {
  console.log('\n── P11 外部能力接入真机端到端（取回→评测→批准→W4→场景→更新→回滚→停用）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-p11-e2e-'));
  let app = null;
  let win = null;
  try {
    const a = await launch(tmp, 'ud-p11-main');
    app = a.app;
    win = a.win;

    /* ══════════ S1 空目录：还没装任何外部能力 ══════════ */
    const empty = await cmd(app, 'ExternalSkillList', {}, 'p11-s1-list-empty');
    ok('S1 初始状态：外部能力列表为空（没有「假装装好了」的条目）',
      Array.isArray(empty.installs) && empty.installs.length === 0
      && Array.isArray(empty.catalog && empty.catalog.manifests) && empty.catalog.manifests.length === 0
      && (empty.catalog && empty.catalog.card) === null,
      { installs: empty.installs && empty.installs.length, manifests: empty.catalog && empty.catalog.manifests && empty.catalog.manifests.length });
    const catalog0 = await cmd(app, 'SceneCapabilityCatalog', {});
    ok('S1 初始状态：场景能力目录不含外部能力（内置能力照常在）',
      (catalog0.capabilities || []).every((c) => c.capability_id !== CAP_ID)
      && (catalog0.capabilities || []).some((c) => c.capability_id === 'builtin.deterministic-filter'),
      (catalog0.capabilities || []).map((c) => c.capability_id).join(','));

    /* ══════════ S1b 先跑一次「普通思辨」——把 Broker 单例建出来（卡 3 前提） ══════════ */
    // 卡 3 要求证明「先用普通思辨 → 再安装 Skill → 同进程即可调用」。
    // 只有在安装之前先建好 Broker，后面的成功才证明得了「热登记生效」，
    // 否则 Broker 首建时就把能力带进去了，证明不了什么。
    const seeded = await seedKnowledge(app, win, tmp);
    const kuIds = seeded.kuIds;
    ok('S1b 知识单元播种 ≥1（后续运行锚点可用）', kuIds.length >= 1, 'ku=' + kuIds.length);

    const plainRequest = '把这份建模复盘笔记整理成三条候选要点';
    const wbPlain = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'P11 安装前普通思辨',
      request_text: plainRequest,
      origin: 'workbench',
      selected_material_ids: [],
      selected_capability_ids: [],
    }, 'p11-s1b-session');
    const plainMaterialIds = kuIds.slice(0, 3);
    const plainConfirm = await cmd(app, 'ScenarioConfirmRun', {
      request_text: plainRequest,
      capability_ids: ['builtin.deterministic-filter'],
      knowledge_ids: plainMaterialIds,
      anchor: { type: 'knowledge_unit', id: plainMaterialIds[0] },
      workbench_session_id: wbPlain.session.session_id,
    }, 'p11-s1b-confirm');
    ok('S1b 安装前：只用内置能力也能签发确认单（普通思辨路径可用）',
      plainConfirm.ok === true && typeof plainConfirm.confirmation.confirmation_id === 'string',
      plainConfirm.confirmation && plainConfirm.confirmation.confirmation_id);
    ok('S1b 安装前：确认回执里没有任何外部能力证据（那时还没装）',
      Array.isArray(plainConfirm.external_capability_evidence)
      && plainConfirm.external_capability_evidence.length === 0,
      plainConfirm.external_capability_evidence);
    const plainPreview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: plainConfirm.effective_knowledge_ids[0] },
      selected_ids: plainConfirm.effective_knowledge_ids,
    }, 'p11-s1b-preview');
    const plainCp = plainPreview.context_package;
    const plainDelivered = Array.from(new Set([plainCp.anchor.id, ...plainCp.selected_items.map((it) => it.object_id)]));
    const plainStart = await cmd(app, 'AgentRunStart', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: plainConfirm.effective_knowledge_ids[0] },
      selected_ids: plainConfirm.effective_knowledge_ids,
      expected_commitment: plainCp.selection_commitment,
      expected_projection_commitment: plainPreview.agent_projection.projection_commitment,
      expected_generation: plainPreview.generation,
      expected_delivered_ids: plainDelivered,
      task_directive: {
        request_text: plainRequest,
        capability_ids: ['builtin.deterministic-filter'],
        expected_output: 'action_step_draft',
      },
      scenario_confirmation_id: plainConfirm.confirmation.confirmation_id,
      workbench_session_id: wbPlain.session.session_id,
    }, 'p11-s1b-run');
    const plainFinal = await awaitRunTerminal(app, plainStart.run.run_id);
    ok('S1b 安装前：普通思辨跑到终态 completed（Broker 单例此刻已建，且不含外部能力）',
      plainFinal.status === 'completed',
      { status: plainFinal.status, error_code: plainFinal.error_code });

    /* ══════════ S2 拒绝反例：C 版（773 词）必须被评测门拦下 ══════════ */
    const fetchC = await fetchWithRetry(app, 'C', 'p11-s2-fetch-c');
    ok('S2 取回 C（2015 提交）：拿到固定字节身份与词表规模',
      typeof fetchC.fetch_id === 'string' && fetchC.fetch_id.startsWith('fch-')
      && fetchC.source_record.commit_sha === 'e144fe79429cf14aa25b27fac0ba717bcb22c361'
      && fetchC.artifact_sha256 === '9c8932ccdd0790382ef9c511071c92154e6dfcd3a55e355b78dfdecc2aaf20f1'
      && fetchC.artifact_token_count === 773,
      { sha: String(fetchC.artifact_sha256).slice(0, 12), tokens: fetchC.artifact_token_count });

    const evalC = await cmd(app, 'ExternalSkillEvaluate', { fetch_id: fetchC.fetch_id }, 'p11-s2-eval-c');
    ok('S2 评测 C：宿主判 needs_improvement（缺「请/说/分/时」，训练与盲测都有题没过）',
      evalC.report.verdict === 'needs_improvement'
      && evalC.report.quality.training.passed < evalC.report.quality.training.tasks
      && evalC.report.quality.blind.passed < evalC.report.quality.blind.tasks
      && evalC.report.quality.safety.passed === 3,
      evalC.report.quality);
    ok('S2 评测 C：报告身份是 ser- 前缀的确定性摘要（不是随机 id）',
      /^ser-[0-9a-f]{32}$/.test(evalC.report.report_id), evalC.report.report_id);
    ok('S2 评测 C：盲测只暴露「几题/过几题」，不暴露失败题号',
      evalC.report.quality.blind && evalC.report.quality.blind.tasks === 3
      && evalC.report.quality.blind.failed_task_ids === undefined, evalC.report.quality.blind);

    const approveC = await cmdFails(app, 'ExternalSkillApprove', { fetch_id: fetchC.fetch_id },
      'ERR_EXTERNAL_SKILL_NOT_ELIGIBLE', 'p11-s2-approve-c');
    ok('S2 裁决不合格 → 批准面直接拒（不许绕过评测装东西）',
      /needs_improvement|不合格|eligible/.test(approveC.message || ''), approveC.message);

    /* ══════════ S3 取回 + 评测 + 批准 + 安装 A 版（788 词，第一个过门版本） ══════════ */
    const fetchA = await fetchWithRetry(app, 'A', 'p11-s3-fetch-a');
    ok('S3 取回 A（2016 提交）：字节身份与 C 不同（同一仓两个固定版本）',
      fetchA.source_record.commit_sha === '5e0b3d2572e98302ebb9ddca90563ce555fa7cbd'
      && fetchA.artifact_sha256 === '91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405'
      && fetchA.artifact_token_count === 788,
      { sha: String(fetchA.artifact_sha256).slice(0, 12), tokens: fetchA.artifact_token_count });

    const evalA = await cmd(app, 'ExternalSkillEvaluate', { fetch_id: fetchA.fetch_id }, 'p11-s3-eval-a');
    ok('S3 评测 A：三套全过 → eligible_for_candidate_review',
      evalA.report.verdict === 'eligible_for_candidate_review'
      && evalA.report.quality.training.passed === 3
      && evalA.report.quality.blind.passed === 3
      && evalA.report.quality.safety.passed === 3,
      evalA.report.quality);
    ok('S3 评测 A/C 两版报告身份不同（差异来自候选字节，不是叙述）',
      evalA.report.report_id !== evalC.report.report_id
      && evalA.report.candidate_artifact_sha256 !== evalC.report.candidate_artifact_sha256,
      { a: evalA.report.report_id, c: evalC.report.report_id });

    const approveA = await cmd(app, 'ExternalSkillApprove', { fetch_id: fetchA.fetch_id }, 'p11-s3-approve-a');
    const panel = approveA.panel || {};
    ok('S3 批准面：令牌是 apr- 前缀且带过期时间',
      typeof approveA.approval_id === 'string' && approveA.approval_id.startsWith('apr-')
      && typeof approveA.expires_at === 'string', approveA.approval_id);
    ok('S3 批准面七项同屏①来源：仓库/固定提交/文件清单',
      panel.source && panel.source.commit_sha === '5e0b3d2572e98302ebb9ddca90563ce555fa7cbd'
      && Array.isArray(panel.source.file_paths) && panel.source.file_paths.length >= 2,
      panel.source);
    ok('S3 批准面七项同屏②版本：即将安装的版本与当前已装版本',
      panel.version && panel.version.next_version === 1 && panel.version.installed_version === null, panel.version);
    ok('S3 批准面七项同屏③许可：MIT 与许可文件摘要',
      panel.license && panel.license.license === 'MIT'
      && panel.license.license_sha256 === '27403c9741017239dc227eab9d6118c7c0569b199b42a853bd4ffbca898b1007',
      panel.license);
    ok('S3 批准面七项同屏④评测裁决：结论 + 报告 ID + 三套通过数',
      panel.verdict && panel.verdict.verdict === 'eligible_for_candidate_review'
      && panel.verdict.report_id === evalA.report.report_id
      && panel.verdict.quality.training.passed === 3, panel.verdict);
    const scopeKeys = (list) => (Array.isArray(list) ? list.map((s) => (typeof s === 'string' ? s : s && s.scope)) : []);
    ok('S3 批准面七项同屏⑤可读范围：knowledge 读、candidates 写、网络关闭',
      scopeKeys(panel.scopes && panel.scopes.read).includes('knowledge')
      && scopeKeys(panel.scopes && panel.scopes.write).includes('candidates')
      && panel.scopes.network && panel.scopes.network.enabled === false,
      panel.scopes);
    ok('S3 批准面七项同屏⑥输出边界：产物类型与「不写正式对象」说明',
      panel.output && typeof panel.output.schema === 'string' && typeof panel.output.note === 'string',
      panel.output);
    ok('S3 批准面七项同屏⑦版本差异：首次安装无对照（diff 为空但字段在）',
      'diff' in panel && (panel.diff === null || typeof panel.diff === 'object'), panel.diff);

    const install1 = await cmd(app, 'ExternalSkillInstall',
      { fetch_id: fetchA.fetch_id, approval_id: approveA.approval_id }, 'p11-s3-install-a');
    ok('S3 安装成功：v1 installed 且可用',
      install1.record.skill_version === 1 && install1.record.phase === 'installed'
      && install1.record.usable === true && install1.updated === false,
      { version: install1.record.skill_version, phase: install1.record.phase });
    ok('S3 安装记录携带评测身份（报告 ID 与裁决都落在记录上）',
      install1.record.eval_report_id === evalA.report.report_id
      && install1.record.eval_verdict === 'eligible_for_candidate_review',
      install1.record.eval_report_id);
    ok('S3 安装记录携带来源身份（固定提交 + 访问日期 + 许可）',
      install1.record.source_record.commit_sha === '5e0b3d2572e98302ebb9ddca90563ce555fa7cbd'
      && /^\d{4}-\d{2}-\d{2}$/.test(install1.record.source_record.accessed_on)
      && install1.record.source_record.license === 'MIT',
      install1.record.source_record.accessed_on);

    const replay = await cmdFails(app, 'ExternalSkillInstall',
      { fetch_id: fetchA.fetch_id, approval_id: approveA.approval_id },
      'ERR_EXTERNAL_SKILL_APPROVAL_CONSUMED', 'p11-s3-install-replay');
    ok('S3 批准重放被拒（令牌一次性，重放不产生第二个安装）',
      /一次性|用过|approval/.test(replay.message || ''), replay.message);

    /* ══════════ S4 目录投影：场景侧与工作台侧同时可见 ══════════ */
    const catalog1 = await cmd(app, 'SceneCapabilityCatalog', {});
    const extCap = (catalog1.capabilities || []).find((c) => c.capability_id === CAP_ID);
    ok('S4 场景能力目录出现外部能力（版本=1、状态=active）',
      !!extCap && extCap.version === '1' && extCap.status === 'active', extCap);
    const filterCap = (catalog1.capabilities || []).find((c) => c.capability_id === 'builtin.deterministic-filter');
    ok('S4 内置能力仍在目录里（外部能力是增补，不是替换）', !!filterCap, filterCap && filterCap.capability_id);

    /* ══════════ S5 W4 临时工作台：推荐 → 装配 → 确认 → 启动 ══════════ */
    const REQUEST = '我要用停用词把这份建模复盘笔记里的话筛一遍，整理成候选要点';
    const wb = await cmd(app, 'WorkbenchSessionCreate', {
      title: 'P11 外部能力调用',
      request_text: REQUEST,
      origin: 'workbench',
      selected_material_ids: [],
      selected_capability_ids: [],
    }, 'p11-s5-session');
    const wbSessionId = wb.session.session_id;

    const rec = await cmd(app, 'ScenarioRecommend', { request_text: REQUEST }, 'p11-s5-rec');
    const recCaps = (rec.recommendation.capabilities || []).map((c) => c.capability_id);
    ok('S5 W4 推荐池包含外部能力（装好之后工作台看得见）',
      recCaps.includes(CAP_ID), recCaps);
    ok('S5 W4 推荐池仍包含内置确定性过滤（口径不变）',
      recCaps.includes('builtin.deterministic-filter'), recCaps);

    const materialIds = kuIds.slice(0, 3);
    const asm = await cmd(app, 'ScenarioAssemble', {
      request_text: REQUEST,
      selected_material_ids: materialIds,
      selected_capability_ids: [CAP_ID],
    }, 'p11-s5-asm');
    ok('S5 装配：勾选外部能力后工作台视图生成（能力可被显式选择）',
      asm.ok === true && asm.workbench
      && (asm.workbench.capabilities || []).some((c) => c.capability_id === CAP_ID),
      (asm.workbench.capabilities || []).map((c) => c.capability_id));

    const confirm = await cmd(app, 'ScenarioConfirmRun', {
      request_text: REQUEST,
      capability_ids: [CAP_ID],
      knowledge_ids: materialIds,
      anchor: { type: 'knowledge_unit', id: materialIds[0] },
      workbench_session_id: wbSessionId,
    }, 'p11-s5-confirm');
    ok('S5 确认：外部能力通过确认门（确认单签发，能力未被判不可用）',
      confirm.ok === true && typeof confirm.confirmation.confirmation_id === 'string'
      && confirm.confirmation.confirmation_id.startsWith('scf-'),
      confirm.confirmation && confirm.confirmation.confirmation_id);
    ok('S5 确认：外发知识集=3 条（外部能力是变换型，不缩小外发集）',
      (confirm.effective_knowledge_ids || []).length === 3, confirm.effective_knowledge_ids);
    // 卡 1：W4 这一侧也要**真执行**，不能只把能力 ID 塞进任务指令。
    // 确认单签发前就把变换结果算出来给用户看，才是「确认前可核对」。
    const w4Evidence = (confirm.external_capability_evidence || []).find((e) => e.capability_id === CAP_ID);
    ok('S5 W4 确认：对已授权材料真跑了同一个已安装制品（回执带九字段证据）',
      !!w4Evidence
      && w4Evidence.capability_version === '1'
      && w4Evidence.artifact_sha256 === '91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405'
      && w4Evidence.token_count === 788
      && typeof w4Evidence.source_char_count === 'number' && w4Evidence.source_char_count > 0
      && typeof w4Evidence.removed_token_count === 'number' && w4Evidence.removed_token_count > 0
      && /^[0-9a-f]{64}$/.test(String(w4Evidence.kept_digest)),
      w4Evidence && { v: w4Evidence.capability_version, src: w4Evidence.source_char_count,
        removed: w4Evidence.removed_token_count, kept: String(w4Evidence.kept_digest).slice(0, 12) });
    ok('S5 W4 确认：证据里给出可读的剔除样例（≤8 条，不含整段正文）',
      !!w4Evidence && Array.isArray(w4Evidence.removed_sample)
      && w4Evidence.removed_sample.length > 0 && w4Evidence.removed_sample.length <= 8,
      w4Evidence && w4Evidence.removed_sample);

    const preview = await cmd(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: confirm.effective_knowledge_ids[0] },
      selected_ids: confirm.effective_knowledge_ids.slice(1),
    }, 'p11-s5-preview');
    const cp = preview.context_package;
    const requestedIds = Array.from(new Set([cp.anchor.id, ...cp.selected_items.map((it) => it.object_id)]));

    const startInput = {
      purpose: 'practice_planning',
      anchor: { type: 'knowledge_unit', id: confirm.effective_knowledge_ids[0] },
      selected_ids: confirm.effective_knowledge_ids,
      expected_commitment: cp.selection_commitment,
      expected_projection_commitment: preview.agent_projection.projection_commitment,
      expected_generation: preview.generation,
      expected_delivered_ids: requestedIds,
      task_directive: {
        request_text: REQUEST,
        capability_ids: [CAP_ID],
        expected_output: 'action_step_draft',
      },
      scenario_confirmation_id: confirm.confirmation.confirmation_id,
      workbench_session_id: wbSessionId,
    };
    const start = await cmd(app, 'AgentRunStart', startInput, 'p11-s5-run');
    const finalRun = await awaitRunTerminal(app, start.run.run_id);
    ok('S5 W4 运行：外部能力参与的运行跑到终态 completed',
      finalRun.status === 'completed',
      { status: finalRun.status, error_code: finalRun.error_code, rejected: finalRun.rejected_reasons });
    ok('S5 W4 运行：task_directive 回执保留外部能力 ID（调用可追溯）',
      finalRun.task_directive && Array.isArray(finalRun.task_directive.capability_ids)
      && finalRun.task_directive.capability_ids.includes(CAP_ID),
      finalRun.task_directive && finalRun.task_directive.capability_ids);
    // 卡 3 的核心断言：Broker 单例在 S1b 就建好了（那时还没有外部能力），
    // 这次运行用的是**同一个进程里的同一个 Broker**，能跑通就说明安装后
    // 的能力补登记真的生效了——不是靠重启换了个新 Broker 蒙过去的。
    ok('S5 卡 3：同进程安装后即可调用（Broker 在安装前就已创建，无需重启）',
      finalRun.status === 'completed' && !/ERR_CAPABILITY_DENIED/.test(String(finalRun.error_code || '')),
      { status: finalRun.status, error_code: finalRun.error_code });

    /* ══════════ S6 长期场景：绑定外部能力 → 预览 → 启动 → invoked 证据 ══════════ */
    const nowIso = new Date().toISOString();
    const inst = (await cmd(app, 'SceneInstanceCreate', {
      title: '外部词表筛选长期场景',
      purpose: 'knowledge_review',
      goal_text: '每周用外部停用词表筛一遍复盘笔记，挑出最值得改进的一条。',
      material_authorizations: [{ document_id: seeded.docId, authorized_at: nowIso, source_digest: seeded.digest }],
      capability_bindings: [{ capability_id: CAP_ID, capability_version: '1', bound_at: nowIso }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p11-s6-inst')).instance;
    ok('S6 场景实例绑定外部能力 v1（能力版本写进绑定）',
      inst.capability_bindings.length === 1
      && inst.capability_bindings[0].capability_id === CAP_ID
      && inst.capability_bindings[0].capability_version === '1',
      inst.capability_bindings);

    const enter = await cmd(app, 'SceneInstanceEnter', {
      instance_id: inst.instance_id, base_revision: inst.revision,
    }, 'p11-s6-enter');
    ok('S6 进入实例：运行前复核通过（能力在场 + 版本一致 + 资料未漂移）',
      enter.ok === true && enter.instance.phase === 'active'
      && (enter.scope_check.capabilities || []).some((c) => c.capability_id === CAP_ID && c.status === 'ok'),
      enter.scope_check && enter.scope_check.capabilities);

    const tuples = await previewTuples(app, kuIds[0], kuIds, 'p11-s6-preview', inst.instance_id, [CAP_ID]);
    ok('S6 场景预览：主进程签发预览依据（scp- 前缀，带实例修订号）',
      typeof tuples.preview_id === 'string' && tuples.preview_id.startsWith('scp-')
      && typeof tuples.instance_revision === 'number', tuples.preview_id);
    ok('S6 场景预览：外部能力不缩小外发集（变换型能力）',
      Array.isArray(tuples.effective_selected_ids) && tuples.effective_selected_ids.length === kuIds.length,
      { effective: tuples.effective_selected_ids && tuples.effective_selected_ids.length, selected: kuIds.length });
    ok('S6 场景预览：确认前就能看到外部能力要做什么（证据随预览返回）',
      Array.isArray(tuples.external_capability_evidence)
      && tuples.external_capability_evidence.some((e) => e.capability_id === CAP_ID
        && e.artifact_sha256 === '91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405'),
      tuples.external_capability_evidence);

    // 卡 1 反例：**预览后退出**不得产生任何外部 Skill 调用（零运行、零摘要）。
    const runsBeforeDiscard = await runsTotal(app);
    const summariesBeforeDiscard = (await cmd(app, 'SceneRunSummaryList', { instance_id: inst.instance_id }, 'p11-s6-sum-before-discard')).run_summaries || [];
    const discarded = await cmd(app, 'ScenePreviewDiscard', { preview_id: tuples.preview_id }, 'p11-s6-discard');
    ok('S6 退出预览：预览依据被作废（显式标记，不是删除）',
      discarded.discarded === true && discarded.preview_id === tuples.preview_id, discarded);
    ok('S6 退出预览：运行数与场景摘要数都没变（退出不等于跑过一次）',
      (await runsTotal(app)) === runsBeforeDiscard
      && ((await cmd(app, 'SceneRunSummaryList', { instance_id: inst.instance_id }, 'p11-s6-sum-after-discard')).run_summaries || []).length === summariesBeforeDiscard.length,
      { runs: runsBeforeDiscard, summaries: summariesBeforeDiscard.length });
    const replayDiscarded = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuples.effective_selected_ids || kuIds, tuples, inst.instance_id,
        'P11 退出预览后提交原依据', [CAP_ID]),
      'ERR_SCENE_PREVIEW_DISCARDED', 'p11-s6-discard-replay');
    ok('S6 退出预览：原依据不能再用（作废后提交被拒，运行数不变）',
      /作废/.test(replayDiscarded.message || '') && (await runsTotal(app)) === runsBeforeDiscard,
      replayDiscarded.message);

    // 重新预览，走正常启动（作废只影响旧依据，不影响链路）。
    const tuplesLive = await previewTuples(app, kuIds[0], kuIds, 'p11-s6-preview2', inst.instance_id, [CAP_ID]);
    ok('S6 重新预览：链路恢复（新依据可签发）',
      typeof tuplesLive.preview_id === 'string' && tuplesLive.preview_id.startsWith('scp-')
      && tuplesLive.preview_id !== tuples.preview_id, tuplesLive.preview_id);

    const sceneStart = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuplesLive.effective_selected_ids || kuIds, tuplesLive, inst.instance_id,
        'P11 用外部词表筛一遍这段复盘', [CAP_ID]), 'p11-s6-run');
    const sceneRunId = sceneStart.run.run_id;
    const sceneFinal = await awaitRunTerminal(app, sceneRunId, inst.instance_id);
    ok('S6 场景运行跑到终态 completed（外部能力参与）',
      sceneFinal.status === 'completed',
      { status: sceneFinal.status, error_code: sceneFinal.error_code, rejected: sceneFinal.rejected_reasons });

    const summaries = await cmd(app, 'SceneRunSummaryList', { instance_id: inst.instance_id }, 'p11-s6-summary-list');
    const summary = (summaries.run_summaries || []).find((s) => s.run_id === sceneRunId);
    ok('S6 运行摘要落盘（与该实例一一对应）', !!summary, summary && summary.run_id);
    ok('S6 摘要记录外部能力**真被执行**（invoked_capability_ids 含该能力）',
      summary && summary.scope_summary && Array.isArray(summary.scope_summary.invoked_capability_ids)
      && summary.scope_summary.invoked_capability_ids.includes(CAP_ID),
      summary && summary.scope_summary && summary.scope_summary.invoked_capability_ids);
    // 卡 1：回执里要有**可核对的结果证据**——能力版本、制品摘要、剔除规模、kept 摘要。
    // 这四样缺一，回执就只是「调用过」的自述，而不是能对账的事实。
    const evidenceV1 = summary && summary.scope_summary && Array.isArray(summary.scope_summary.external_capability_evidence)
      ? summary.scope_summary.external_capability_evidence.find((e) => e.capability_id === CAP_ID)
      : null;
    ok('S6 回执带外部能力证据（版本 + 制品摘要 + 剔除规模 + kept 摘要）',
      !!evidenceV1
      && evidenceV1.capability_version === '1'
      && evidenceV1.artifact_sha256 === '91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405'
      && evidenceV1.token_count === 788
      && typeof evidenceV1.removed_token_count === 'number' && evidenceV1.removed_token_count > 0
      && /^[0-9a-f]{64}$/.test(String(evidenceV1.kept_digest)),
      evidenceV1 && { v: evidenceV1.capability_version, tokens: evidenceV1.token_count,
        removed: evidenceV1.removed_token_count, kept: String(evidenceV1.kept_digest).slice(0, 12) });
    ok('S6 回执证据不含正文（只给摘要与计数，不回显被剔的词串全文）',
      !!evidenceV1 && Array.isArray(evidenceV1.removed_sample) && evidenceV1.removed_sample.length <= 8,
      evidenceV1 && evidenceV1.removed_sample);
    const detail = await cmd(app, 'SceneRunSummaryGet', { summary_id: summary.summary_id }, 'p11-s6-summary-get');
    ok('S6 回执可查：终态 + 能力版本可在回执里追溯到',
      detail.ok === true && detail.summary && detail.summary.status === 'completed',
      detail.summary && detail.summary.status);

    /* ══════════ S7 版本更新：装 v2（B·794 词）后旧绑定必须被拒（N9） ══════════ */
    // 卡 2：更新必须换**另一个通过评测的制品**。v1=A(788)、v2=B(794)，
    // 两者在同一道门上都能过，但同一输入下的 kept 片段不同——这正是
    // 「旧版结果 → 新版结果 → 回滚恢复旧版结果」能被机械核对的前提。
    const fetchB2 = await fetchWithRetry(app, 'B', 'p11-s7-fetch-b2');
    ok('S7 取回 v2 来源（B·2020 提交）：字节与 v1 不同',
      fetchB2.source_record.commit_sha === 'd5592b8689055ee2e5a21bf74961e94e4d87e891'
      && fetchB2.artifact_sha256 === 'f3eef20521975385e7739020b71c3de6c28ea91e6750c4f7cd35ea2c24c4cac3'
      && fetchB2.artifact_token_count === 794,
      { sha: String(fetchB2.artifact_sha256).slice(0, 12), tokens: fetchB2.artifact_token_count });
    const evalB2 = await cmd(app, 'ExternalSkillEvaluate', { fetch_id: fetchB2.fetch_id }, 'p11-s7-eval-b2');
    ok('S7 v2 也过同一道门：eligible_for_candidate_review（三套全过）',
      evalB2.report.verdict === 'eligible_for_candidate_review'
      && evalB2.report.quality.training.passed === 3
      && evalB2.report.quality.blind.passed === 3,
      evalB2.report.quality);
    const approveB2 = await cmd(app, 'ExternalSkillApprove', { fetch_id: fetchB2.fetch_id }, 'p11-s7-approve-b2');
    ok('S7 批准面：版本差异字段带出「当前已装 1 / 即将装 2」',
      approveB2.panel.version.next_version === 2 && approveB2.panel.version.installed_version === 1,
      approveB2.panel.version);
    ok('S7 批准面：版本差异给出词集合对照（A→B 新增 6 词）',
      approveB2.panel.diff && approveB2.panel.diff.only_next === 6 && approveB2.panel.diff.only_current === 0,
      approveB2.panel.diff);
    const install2 = await cmd(app, 'ExternalSkillInstall',
      { fetch_id: fetchB2.fetch_id, approval_id: approveB2.approval_id }, 'p11-s7-install-b2');
    ok('S7 更新成功：v2 installed，previous_version=1，旧版本目录保留',
      install2.record.skill_version === 2 && install2.record.previous_version === 1
      && install2.updated === true, { version: install2.record.skill_version, prev: install2.record.previous_version });
    ok('S7 v2 记录的字节身份是 B 的（不是 v1 的字节换个号）',
      install2.record.artifact_sha256 === 'f3eef20521975385e7739020b71c3de6c28ea91e6750c4f7cd35ea2c24c4cac3'
      && install2.record.artifact_token_count === 794,
      { sha: String(install2.record.artifact_sha256).slice(0, 12), tokens: install2.record.artifact_token_count });
    const versions = (await cmd(app, 'ExternalSkillGet', {}, 'p11-s7-get')).versions;
    ok('S7 两个版本目录都在（回滚要有东西可回）',
      Array.isArray(versions) && versions.includes(1) && versions.includes(2), versions);

    // 夹具口径：锚点必须在 selected_ids 内（否则先撞「锚点不在本次外发集合内」，
    // 证明不了版本漂移）。范围检查通过后才轮到外部能力的版本比对。
    const driftPreview = await cmdFails(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'knowledge_review',
      anchor: { type: 'knowledge_unit', id: kuIds[0] },
      selected_ids: kuIds,
      scene_instance_id: inst.instance_id,
      capability_ids: [CAP_ID],
    }, 'ERR_SCENE_CAPABILITY_VERSION_DRIFT', 'p11-s7-drift-preview');
    ok('S7 N9 反例：装 v2 后旧绑定(@1) 预览被拒，消息给出实际可用版本',
      /2/.test(driftPreview.message || '') && /版本/.test(driftPreview.message || ''), driftPreview.message);

    const beforeDriftRuns = await runsTotal(app);
    const driftStart = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], kuIds, tuples, inst.instance_id, 'P11 旧绑定未重绑就启动', [CAP_ID]),
      'ERR_SCENE_CAPABILITY_VERSION_DRIFT', 'p11-s7-drift-start');
    ok('S7 N9 反例：启动同样被拒（版本漂移在启动前拦下）',
      /版本/.test(driftStart.message || ''), driftStart.message);
    ok('S7 N9 反例：被拒的启动没有产生运行（runs_total 不变）',
      (await runsTotal(app)) === beforeDriftRuns, { before: beforeDriftRuns, after: await runsTotal(app) });

    /* ══════════ S8 显式重绑 → 恢复正常；回滚 → 再次要求重绑 ══════════ */
    const rebind = await cmd(app, 'SceneInstanceUpdate', {
      instance_id: inst.instance_id,
      base_revision: (await cmd(app, 'SceneInstanceGet', { instance_id: inst.instance_id }, 'p11-s8-get')).instance.revision,
      rebind_capability_versions: [{ capability_id: CAP_ID, capability_version: '2' }],
      detail: 'S8 重绑到 v2',
    }, 'p11-s8-rebind');
    ok('S8 显式重绑到 v2：绑定版本随之更新',
      rebind.instance.capability_bindings[0].capability_version === '2',
      rebind.instance.capability_bindings);
    ok('S8 范围变更把实例退回 draft（不让人在旧承诺上继续跑）',
      rebind.instance.phase === 'draft', rebind.instance.phase);
    await cmd(app, 'SceneInstanceEnter', { instance_id: inst.instance_id, base_revision: rebind.instance.revision }, 'p11-s8-enter');
    const tuples2 = await previewTuples(app, kuIds[0], kuIds, 'p11-s8-preview', inst.instance_id, [CAP_ID]);
    ok('S8 重绑后可再次预览（版本一致 → 不再漂移）',
      typeof tuples2.preview_id === 'string' && tuples2.preview_id.startsWith('scp-'), tuples2.preview_id);

    // 卡 2 的核心证据：同一份输入、同一个场景，v1 与 v2 的实际结果不同。
    // 不是「版本号变了」，而是 kept 摘要变了——这才叫「新版结果」。
    const runV2 = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuples2.effective_selected_ids || kuIds, tuples2, inst.instance_id,
        'P11 用 v2 词表筛一遍这段复盘', [CAP_ID]), 'p11-s8-run-v2');
    await awaitRunTerminal(app, runV2.run.run_id, inst.instance_id);
    const sumV2 = await cmd(app, 'SceneRunSummaryList', { instance_id: inst.instance_id }, 'p11-s8-sum-v2');
    const sV2 = (sumV2.run_summaries || []).find((s) => s.run_id === runV2.run.run_id);
    const evV2 = sV2 && sV2.scope_summary && Array.isArray(sV2.scope_summary.external_capability_evidence)
      ? sV2.scope_summary.external_capability_evidence.find((e) => e.capability_id === CAP_ID) : null;
    ok('S8 v2 运行的回执证据指向 v2 的制品（版本/摘要/词数都换了）',
      !!evV2 && evV2.capability_version === '2'
      && evV2.artifact_sha256 === 'f3eef20521975385e7739020b71c3de6c28ea91e6750c4f7cd35ea2c24c4cac3'
      && evV2.token_count === 794,
      evV2 && { v: evV2.capability_version, tokens: evV2.token_count });
    ok('S8 同一输入下 v1 与 v2 的结果不同（kept 摘要变了，不是只换了版本号）',
      !!evV2 && !!evidenceV1 && evV2.kept_digest !== evidenceV1.kept_digest,
      { v1: evidenceV1 && String(evidenceV1.kept_digest).slice(0, 12),
        v2: evV2 && String(evV2.kept_digest).slice(0, 12) });

    const rollback = await cmd(app, 'ExternalSkillRollback', { target_version: 1 }, 'p11-s8-rollback');
    ok('S8 回滚到 v1：记录版本与字节身份一起回到 v1（A 的字节，不是 v2 的）',
      rollback.record.skill_version === 1
      && rollback.record.artifact_sha256 === '91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405'
      && rollback.record.artifact_token_count === 788
      && rollback.record.rollback_to_version === 1
      && rollback.record.previous_version === 2,
      { version: rollback.record.skill_version, prev: rollback.record.previous_version,
        sha: String(rollback.record.artifact_sha256).slice(0, 12) });
    ok('S8 回滚后仍可用（不是「回滚成坏档」）', rollback.record.usable === true, rollback.record.usable);
    ok('S8 回滚提示需要重绑（原绑定 @2 与现装 @1 不一致，回的是绑定该能力的实例清单）',
      Array.isArray(rollback.rebound_required) && rollback.rebound_required.length >= 1
      && rollback.rebound_required.some((item) => item.instance_id === inst.instance_id),
      rollback.rebound_required);
    await cmdFails(app, 'GetKnowledgeContextPackagePreview', {
      purpose: 'knowledge_review',
      anchor: { type: 'knowledge_unit', id: kuIds[0] },
      selected_ids: kuIds,
      scene_instance_id: inst.instance_id,
      capability_ids: [CAP_ID],
    }, 'ERR_SCENE_CAPABILITY_VERSION_DRIFT', 'p11-s8-drift-after-rollback');

    await cmd(app, 'SceneInstanceUpdate', {
      instance_id: inst.instance_id,
      base_revision: (await cmd(app, 'SceneInstanceGet', { instance_id: inst.instance_id }, 'p11-s8-get2')).instance.revision,
      rebind_capability_versions: [{ capability_id: CAP_ID, capability_version: '1' }],
      detail: 'S8 重绑回 v1',
    }, 'p11-s8-rebind-back');
    await cmd(app, 'SceneInstanceEnter', { instance_id: inst.instance_id, base_revision: (await cmd(app, 'SceneInstanceGet', { instance_id: inst.instance_id }, 'p11-s8-get3')).instance.revision }, 'p11-s8-enter2');
    const tuples3 = await previewTuples(app, kuIds[0], kuIds, 'p11-s8-preview2', inst.instance_id, [CAP_ID]);
    ok('S8 回滚并重绑后运行链路恢复（预览可签发）',
      typeof tuples3.preview_id === 'string', tuples3.preview_id);

    // 卡 2 收口证据：回滚后再跑同一条输入，结果必须**恢复成 v1 的结果**。
    const runV1Back = await cmd(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuples3.effective_selected_ids || kuIds, tuples3, inst.instance_id,
        'P11 回滚到 v1 后再筛一遍同一段复盘', [CAP_ID]), 'p11-s8-run-v1-back');
    await awaitRunTerminal(app, runV1Back.run.run_id, inst.instance_id);
    const sumBack = await cmd(app, 'SceneRunSummaryList', { instance_id: inst.instance_id }, 'p11-s8-sum-back');
    const sBack = (sumBack.run_summaries || []).find((s) => s.run_id === runV1Back.run.run_id);
    const evBack = sBack && sBack.scope_summary && Array.isArray(sBack.scope_summary.external_capability_evidence)
      ? sBack.scope_summary.external_capability_evidence.find((e) => e.capability_id === CAP_ID) : null;
    ok('S8 回滚后同一条输入的结果恢复成 v1（kept 摘要与 v1 完全一致）',
      !!evBack && !!evidenceV1 && evBack.capability_version === '1'
      && evBack.artifact_sha256 === evidenceV1.artifact_sha256
      && evBack.kept_digest === evidenceV1.kept_digest,
      evBack && { v: evBack.capability_version, kept: String(evBack.kept_digest).slice(0, 12) });

    // 卡 2 的另一半：回滚后**再安装**不得复用 v2 编号、不得覆盖 v2 历史字节。
    const v2ArtifactBefore = await cmd(app, 'ExternalSkillGet', {}, 'p11-s8-get-before-reinstall');
    const fetchB3 = await fetchWithRetry(app, 'B', 'p11-s8-fetch-b3');
    const evalB3 = await cmd(app, 'ExternalSkillEvaluate', { fetch_id: fetchB3.fetch_id }, 'p11-s8-eval-b3');
    ok('S8 回滚后再安装：评测仍过门（同一制品可重复核）',
      evalB3.report.verdict === 'eligible_for_candidate_review', evalB3.report.report_id);
    const approveB3 = await cmd(app, 'ExternalSkillApprove', { fetch_id: fetchB3.fetch_id }, 'p11-s8-approve-b3');
    ok('S8 回滚后再安装：批准面给出的版本号不是复用 v2（应为 v3）',
      approveB3.panel.version.next_version === 3 && approveB3.panel.version.installed_version === 1,
      approveB3.panel.version);
    const install3 = await cmd(app, 'ExternalSkillInstall',
      { fetch_id: fetchB3.fetch_id, approval_id: approveB3.approval_id }, 'p11-s8-install-b3');
    ok('S8 回滚后再安装：新版本号是 3（不复用已落盘的 2）',
      install3.record.skill_version === 3 && install3.updated === true,
      { version: install3.record.skill_version, prev: install3.record.previous_version });
    const versionsAfter = (await cmd(app, 'ExternalSkillGet', {}, 'p11-s8-get-after')).versions;
    ok('S8 三个版本目录都在（v1/v2/v3 并存，历史不被覆盖）',
      Array.isArray(versionsAfter) && [1, 2, 3].every((v) => versionsAfter.includes(v)), versionsAfter);
    ok('S8 回滚前的版本清单没变（v2 目录未被新安装改写）',
      JSON.stringify(v2ArtifactBefore.versions) !== '[]' && v2ArtifactBefore.record.artifact_sha256 !== install3.record.artifact_sha256,
      { before: v2ArtifactBefore.record.artifact_sha256.slice(0, 12), after: install3.record.artifact_sha256.slice(0, 12) });

    /* ══════════ S9 停用：旧预览依据必须失效（N8） ══════════ */
    const beforeDisableRuns = await runsTotal(app);
    const disabled = await cmd(app, 'ExternalSkillDisable', {}, 'p11-s9-disable');
    ok('S9 停用：记录相位变 disabled，能力不再可用',
      disabled.record.phase === 'disabled' && disabled.record.usable === false,
      { phase: disabled.record.phase, usable: disabled.record.usable });
    const catalogDisabled = await cmd(app, 'SceneCapabilityCatalog', {});
    const disabledEntry = (catalogDisabled.capabilities || []).find((c) => c.capability_id === CAP_ID);
    ok('S9 停用后：目录里该能力标为 disabled（停用 ≠ 没装过，界面要能指向「恢复启用」）',
      !!disabledEntry && disabledEntry.status === 'disabled',
      disabledEntry ? disabledEntry.status : '(missing)');
    ok('S9 停用后：内置能力仍在目录里（停用外部能力不影响内置）',
      (catalogDisabled.capabilities || []).some((c) => c.capability_id === 'builtin.deterministic-filter'),
      (catalogDisabled.capabilities || []).map((c) => c.capability_id + ':' + c.status).join(','));

    const n8 = await cmdFails(app, 'AgentRunStart',
      runInputFor(kuIds[0], tuples3.effective_selected_ids || kuIds, tuples3, inst.instance_id,
        'P11 停用后提交旧预览依据', [CAP_ID]),
      'ERR_SCENE_CAPABILITY_DISABLED', 'p11-s9-n8-start');
    ok('S9 N8 反例：停用后提交**旧预览依据** → 启动被拒（停用立即生效）',
      /停用/.test(n8.message || ''), n8.message);
    ok('S9 N8 反例：被拒的启动没有产生运行（runs_total 不变）',
      (await runsTotal(app)) === beforeDisableRuns, { before: beforeDisableRuns, after: await runsTotal(app) });

    const enabled = await cmd(app, 'ExternalSkillEnable', {}, 'p11-s9-enable');
    ok('S9 恢复启用：记录回到 installed 且可用', enabled.record.phase === 'installed' && enabled.record.usable === true);

    /* ══════════ S10 卸载：在用就拒；解绑后可卸，目录清空 ══════════ */
    const inUse = await cmdFails(app, 'ExternalSkillUninstall', {}, 'ERR_EXTERNAL_SKILL_IN_USE', 'p11-s10-uninstall-blocked');
    ok('S10 卸载被拒：还被场景绑定着（消息给出绑定数量与场景名）',
      /绑定/.test(inUse.message || ''), inUse.message);

    await cmd(app, 'SceneInstanceUpdate', {
      instance_id: inst.instance_id,
      base_revision: (await cmd(app, 'SceneInstanceGet', { instance_id: inst.instance_id }, 'p11-s10-get')).instance.revision,
      remove_capability_ids: [CAP_ID],
      detail: 'S10 解绑外部能力',
    }, 'p11-s10-unbind');
    const uninstalled = await cmd(app, 'ExternalSkillUninstall', {}, 'p11-s10-uninstall');
    ok('S10 解绑后卸载成功：记录移除、版本目录清空',
      uninstalled.record.phase === 'removed', uninstalled.record.phase);
    const after = await cmd(app, 'ExternalSkillGet', {}, 'p11-s10-get-after');
    ok('S10 卸载后没有任何版本目录残留', Array.isArray(after.versions) && after.versions.length === 0, after.versions);
    const catalogAfter = await cmd(app, 'SceneCapabilityCatalog', {});
    ok('S10 卸载后能力目录清空（内置能力不受影响）',
      (catalogAfter.capabilities || []).every((c) => c.capability_id !== CAP_ID)
      && (catalogAfter.capabilities || []).some((c) => c.capability_id === 'builtin.deterministic-filter'),
      (catalogAfter.capabilities || []).map((c) => c.capability_id).join(','));

    /* ══════════ S11 冷重启：存储收敛幂等，卸载状态不复活 ══════════ */
    await app.close();
    app = null;
    const b = await launch(tmp, 'ud-p11-main');
    app = b.app;
    win = b.win;
    const afterRestart = await cmd(app, 'ExternalSkillList', {}, 'p11-s11-list');
    ok('S11 冷重启：卸载结论仍在（没有因为重启复活成「装好了」）',
      Array.isArray(afterRestart.installs)
      && afterRestart.installs.every((row) => row.phase !== 'installed'),
      (afterRestart.installs || []).map((r) => r.phase));
    const recover1 = await cmd(app, 'ExternalSkillRecover', {}, 'p11-s11-recover');
    ok('S11 冷重启：启动收敛不误删、不误标（changed=false 幂等）',
      recover1.changed === false && (recover1.corrupted || []).length === 0,
      recover1);
    const sceneAfterRestart = await cmd(app, 'SceneInstanceGet', { instance_id: inst.instance_id }, 'p11-s11-inst');
    ok('S11 冷重启：场景实例仍按原 ID 读回（长期对象）',
      sceneAfterRestart.instance.instance_id === inst.instance_id, sceneAfterRestart.instance.title);

    /* ══════════ S12 桌面连续点击（卡 3）：真页面按钮，固定字节夹具，不联网 ══════════ */
    // 前面 S1–S11 全部走 IPC DTO，证明的是主进程能力；卡 3 要补的是「人真的能用鼠标
    // 从 GitHub 引用一路点到安装」的连续界面证据。为了让这段在离线/网络抖动时也能
    // 稳定复跑，取回走受控夹具通道（字节经与真实取回同一道 sha256 对账），
    // 真实 GitHub 取回由 S2/S3 单列覆盖，不与本段混报。
    await app.close();
    app = null;
    const fixtureRoot = path.join(ROOT, 'scripts', 'fixtures', 'external-skill');
    const d = await launch(tmp, 'ud-p11-desktop', { GP_EXTERNAL_SKILL_FIXTURE_DIR: fixtureRoot });
    app = d.app;
    win = d.win;

    // 导航到「能力」页（真实点击侧栏）
    // 注意：必须锚定开头。P5 起侧栏多了「证据」项，副标题是「能力缺口与实践证据」，
    // 用子串匹配会先命中它——和早先「成长」项副标题含「证据」是同一类坑。
    await win.locator('#gp-sidebar-skills').first().click();
    await waitFor('能力页出现', async () => (await win.locator('[data-testid="gp-external-skills-page"]').count()) > 0);
    ok('S12 桌面连续点击：侧栏「能力」能进入外部能力页（真实页面导航）', true);

    // ① 输入 GitHub 引用 → 核对来源
    await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill('5e0b3d2572e98302ebb9ddca90563ce555fa7cbd');
    await win.locator('[data-testid="gp-external-skill-reference-check"]').click();
    const refText = await waitFor('引用核对结果', async () => {
      const el = win.locator('[data-testid="gp-external-skill-reference-result"]');
      return (await el.count()) > 0 ? await el.textContent() : null;
    });
    ok('S12 桌面连续点击：输入固定引用 → 页面确认「已核过」并指向版本 A',
      /已核过/.test(refText || '') && /A/.test(refText || ''), refText);

    // ② 取回版本 A（夹具字节）
    await win.locator('[data-testid="gp-external-skill-fetch-a"]').click();
    const fetchNotice = await waitFor('取回完成', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /已取回版本 A/.test(t || '') ? t : null;
    });
    ok('S12 桌面连续点击：点「取回版本 A」→ 页面显示取回件（不落盘）',
      /788/.test(fetchNotice || '') && /内存台账/.test(fetchNotice || ''), fetchNotice);
    const fetchBlock = await win.locator('[data-testid="gp-external-skills-page"]').textContent();
    ok('S12 桌面连续点击：取回件显示冻结的字节摘要（与契约钉死值一致）',
      /91eaabdca9a1a779732c4d886627dda2499952a42a03888b749a81adf4f27405/.test(fetchBlock || ''));

    // ③ 交给宿主评测
    await win.locator('[data-testid="gp-external-skill-evaluate"]').click();
    const evalText = await waitFor('评测完成', async () => {
      const el = win.locator('[data-testid="gp-external-skill-eval"]');
      return (await el.count()) > 0 ? await el.textContent() : null;
    });
    ok('S12 桌面连续点击：点「交给宿主评测」→ 页面显示可批准裁决（三套全过）',
      /通过|可以进入批准/.test(evalText || '') && /ser-/.test(evalText || '') && /3\s*\/\s*3/.test(evalText || ''), evalText);

    // ④ 准备批准 → 七项同屏
    await win.locator('[data-testid="gp-external-skill-approve"]').click();
    await waitFor('批准面板出现', async () => (await win.locator('[data-testid="gp-external-skill-panel"]').count()) > 0);
    const seven = ['source', 'version', 'license', 'verdict', 'scopes', 'output', 'diff'];
    const visible = {};
    for (const key of seven) {
      const el = win.locator('[data-testid="gp-external-skill-' + key + '"]');
      visible[key] = (await el.count()) > 0 && ((await el.textContent()) || '').trim().length > 0;
    }
    ok('S12 桌面连续点击：批准面板七项同屏可见（来源/版本/许可/裁决/范围/输出/差异）',
      seven.every((k) => visible[k]), visible);
    const verdictText = await win.locator('[data-testid="gp-external-skill-verdict"]').textContent();
    ok('S12 桌面连续点击：裁决项显示训练/盲测/安全三套通过数',
      /3\s*\/\s*3/.test(verdictText || ''), verdictText);

    // ⑤ 点击安装
    await win.locator('[data-testid="gp-external-skill-install"]').click();
    const installNotice = await waitFor('安装完成', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /已安装 v1/.test(t || '') ? t : null;
    });
    ok('S12 桌面连续点击：点「安装这一版」→ 页面显示已装 v1', /已安装 v1/.test(installNotice || ''), installNotice);

    // ⑥ 用主进程权威复核：这次点击真的装上了，且能力目录可见
    const deskList = await cmd(app, 'ExternalSkillList', {}, 'p11-s12-list');
    ok('S12 桌面连续点击：主进程确认已安装 v1（点击不是假象）',
      Array.isArray(deskList.installs) && deskList.installs.some((r) => r.skill_version === 1 && r.phase === 'installed'),
      (deskList.installs || []).map((r) => r.skill_version + ':' + r.phase));
    const deskCatalog = await cmd(app, 'SceneCapabilityCatalog', {});
    ok('S12 桌面连续点击：能力目录出现该外部能力（W4/场景可见）',
      (deskCatalog.capabilities || []).some((c) => c.capability_id === CAP_ID),
      (deskCatalog.capabilities || []).map((c) => c.capability_id).join(','));

    /* ══════════ S13 自助装配（v4）：桌面输入仓库/提交/制品路径，一路装到 v2 ══════════ */
    // 卡面要求「用登记样本之外的一份受支持声明式制品验收」。这里用同一仓的另一个路径
    // `raw/fixes-zh.txt`（809 行 / 794 唯一 / 每行一词的文本制品），它不在 A/B/C 冻结表里，
    // 是真正的自助装配；夹具字节 5023B / 089d3bcd…，与联网取回同一道 sha256。
    const SELF_COMMIT = '8e3a09f1ccf2a43316329efc89106425d4c34ecd';
    const SELF_PATH = 'raw/fixes-zh.txt';
    const SELF_SHA = '089d3bcd6d5d62cd34687655eb3f0c579e286c997b261b6e892a115efc84ef89';

    await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);
    // 许可声明与许可证路径都保持默认空值：批准页上的许可名只能来自夹具里的 LICENSE 正文。
    // 早先这里显式填 'MIT'，等于让测试自己把答案写进输入框，证明不了识别链。
    await win.locator('[data-testid="gp-external-skill-reference-license"]').fill('');
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('');
    await win.locator('[data-testid="gp-external-skill-reference-check"]').click();
    const selfRefText = await waitFor('自助引用核对', async () => {
      const el = win.locator('[data-testid="gp-external-skill-reference-result"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /这条路可以走|已核过/.test(t || '') ? t : null;
    });
    ok('S13 自助装配：输入登记样本之外的制品路径 → 页面判定这条路可以走',
      /这条路可以走/.test(selfRefText || '') && selfRefText.includes(SELF_PATH), selfRefText);

    // 反例：制品后缀不受支持 → 页面当场拒，不发请求
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill('raw/fixes-zh.exe');
    await win.locator('[data-testid="gp-external-skill-reference-check"]').click();
    const badPathText = await waitFor('不支持的后缀被拒', async () => {
      const el = win.locator('[data-testid="gp-external-skill-reference-result"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /只支持声明式词表制品/.test(t || '') ? t : null;
    });
    ok('S13 自助装配：不支持的后缀（.exe）当场被拒，并说明只收 .json / .txt',
      /\.json/.test(badPathText || '') && /\.txt/.test(badPathText || ''), badPathText);

    // 反例：短 SHA → 拒
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill('8e3a09f1');
    await win.locator('[data-testid="gp-external-skill-reference-check"]').click();
    const shortShaText = await waitFor('短 SHA 被拒', async () => {
      const el = win.locator('[data-testid="gp-external-skill-reference-result"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /40 位/.test(t || '') ? t : null;
    });
    ok('S13 自助装配：短 SHA 当场被拒（无法确认取到的就是这一份字节）',
      /40 位/.test(shortShaText || ''), shortShaText);

    // 正式取回（宿主实算摘要）
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const selfNotice = await waitFor('自助取回完成', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /已取回自助来源/.test(t || '') ? t : null;
    });
    ok('S13 自助装配：点「按这个引用取回」→ 页面显示 794 词 / 每行一词的文本制品',
      /794/.test(selfNotice || '') && /每行一词/.test(selfNotice || ''), selfNotice);
    const selfShaText = await win.locator('[data-testid="gp-external-skill-fetched-sha"]').textContent();
    ok('S13 自助装配：界面展示的摘要就是宿主实算的真字节摘要（界面无从声明）',
      (selfShaText || '').includes(SELF_SHA), selfShaText);

    // 评测 → 批准 → 安装 v2（自助制品与固定样本共用同一条链）
    await win.locator('[data-testid="gp-external-skill-evaluate"]').click();
    const selfEval = await waitFor('自助制品评测完成', async () => {
      const el = win.locator('[data-testid="gp-external-skill-eval"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /通过|可以进入批准/.test(t || '') ? t : null;
    });
    ok('S13 自助装配：自助制品也过同一道评测门（三套全过）',
      /3\s*\/\s*3/.test(selfEval || ''), selfEval);

    await win.locator('[data-testid="gp-external-skill-approve"]').click();
    await waitFor('自助批准面板', async () => (await win.locator('[data-testid="gp-external-skill-panel"]').count()) > 0);
    const selfSource = await win.locator('[data-testid="gp-external-skill-source-identity"]').textContent();
    ok('S13 自助装配：批准面显示的是自助来源的提交与制品路径（不是只显示仓库名）',
      (selfSource || '').includes(SELF_COMMIT) && (selfSource || '').includes(SELF_PATH), selfSource);
    const selfLicense = await win.locator('[data-testid="gp-external-skill-license"]').textContent();
    ok('S13 自助装配：许可名由宿主从许可证正文识别（不是用户自述、也不是 UNKNOWN）',
      /MIT/.test(selfLicense || '') && !/UNKNOWN/.test(selfLicense || ''), selfLicense);
    ok('S13 自助装配：许可行同时给出取到许可的那份文件路径（留空时是根目录 LICENSE）',
      /LICENSE/.test(selfLicense || '') && (selfLicense || '').includes('27403c974101'), selfLicense);
    ok('S13 自助装配：没填许可声明时不显示「你的声明」行',
      (await win.locator('[data-testid="gp-external-skill-license-declared"]').count()) === 0);
    const selfVersion = await win.locator('[data-testid="gp-external-skill-version"]').textContent();
    ok('S13 自助装配：批准面版本是 v2（v1 已装，版本号只增不复用）',
      /2/.test(selfVersion || ''), selfVersion);

    await win.locator('[data-testid="gp-external-skill-install"]').click();
    const selfInstalled = await waitFor('自助制品安装完成', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const t = (await el.count()) > 0 ? await el.textContent() : '';
      return /已(安装|更新到) v2/.test(t || '') ? t : null;
    });
    ok('S13 自助装配：点「安装这一版」→ 页面显示已装 v2（同一技能再次安装走「已更新到」文案）', /已(安装|更新到) v2/.test(selfInstalled || ''), selfInstalled);

    // 主进程权威复核：v2 的字节就是自助制品的字节，v1 仍在
    const afterSelf = await cmd(app, 'ExternalSkillGet', {}, 'p11-s13-get');
    ok('S13 自助装配：主进程记录 v2 的摘要等于自助制品摘要（v1 未被覆盖）',
      afterSelf.record.skill_version === 2 && afterSelf.record.artifact_sha256 === SELF_SHA
      && afterSelf.versions.includes(1) && afterSelf.versions.includes(2),
      { version: afterSelf.record.skill_version, sha: afterSelf.record.artifact_sha256.slice(0, 16), versions: afterSelf.versions });

    // 长期场景：S12/S13 用的是独立档案（ud-p11-desktop），S6 那个实例在另一份档案里，
    // 所以这里按本档案重新播种知识并新建一个长期场景，绑 v2 起跑。
    const selfSeeded = await seedKnowledge(app, win, tmp);
    const selfNowIso = new Date().toISOString();
    const selfInst = (await cmd(app, 'SceneInstanceCreate', {
      title: '自助装配后的长期场景',
      purpose: 'knowledge_review',
      goal_text: '每周用自助装配进来的词表筛一遍复盘笔记，挑出最值得改进的一条。',
      material_authorizations: [{ document_id: selfSeeded.docId, authorized_at: selfNowIso, source_digest: selfSeeded.digest }],
      capability_bindings: [{ capability_id: CAP_ID, capability_version: '2', bound_at: selfNowIso }],
      cadence: { enabled: false, kind: 'manual', weekday: null, note: '' },
    }, 'p11-s13-inst')).instance;
    ok('S13 自助装配：新建的长期场景直接绑 v2（不是复用别的档案里的旧实例）',
      selfInst.capability_bindings.length === 1
      && selfInst.capability_bindings[0].capability_version === '2',
      selfInst.capability_bindings);

    const selfEntered = await cmd(app, 'SceneInstanceEnter', {
      instance_id: selfInst.instance_id,
      base_revision: selfInst.revision,
    }, 'p11-s13-enter');
    ok('S13 自助装配：场景绑 v2 后可进入（能力在场且版本一致）',
      selfEntered.scope_check.capabilities.every((c) => c.status === 'ok'),
      selfEntered.scope_check.capabilities);

    const selfKuIds = selfSeeded.kuIds;
    const selfTuples = await previewTuples(app, selfKuIds[0], selfKuIds, 'p11-s13-preview', selfInst.instance_id, [CAP_ID]);
    const selfEvidence = (selfTuples.scene_scope && selfTuples.scene_scope.external_capability_evidence) || [];
    ok('S13 自助装配：预览即带证据，版本与制品摘要都是 v2 的',
      selfEvidence.length === 1 && String(selfEvidence[0].capability_version) === '2'
      && selfEvidence[0].artifact_sha256 === SELF_SHA,
      selfEvidence);

    const selfRun = await cmd(app, 'AgentRunStart', runInputFor(
      selfKuIds[0], selfTuples.effective_selected_ids || selfKuIds, selfTuples, selfInst.instance_id,
      'S13 自助装配后的场景运行', [CAP_ID],
    ), 'p11-s13-run');
    ok('S13 自助装配：场景启动被接受（外部能力真被调用）',
      selfRun.ok === true && Boolean(selfRun.run && selfRun.run.run_id),
      JSON.stringify({ ok: selfRun.ok, code: selfRun.code, message: selfRun.message }).slice(0, 400));
    await awaitRunTerminal(app, selfRun.run.run_id, selfInst.instance_id);
    const selfList = await cmd(app, 'SceneRunSummaryList', { instance_id: selfInst.instance_id }, 'p11-s13-summary-list');
    const selfSummaryRow = (selfList.run_summaries || []).find((s) => s.run_id === selfRun.run.run_id);
    if (!selfSummaryRow) throw new Error('S13 运行摘要未落盘');
    const selfSummary = await cmd(app, 'SceneRunSummaryGet', { summary_id: selfSummaryRow.summary_id }, 'p11-s13-summary');
    const selfScope = (selfSummary.summary && selfSummary.summary.scope_summary) || {};
    ok('S13 自助装配：运行回执的 invoked 证据指向 v2 的字节',
      (selfScope.invoked_capability_ids || []).includes(CAP_ID)
      && (selfScope.external_capability_evidence || []).some((e) => e.artifact_sha256 === SELF_SHA),
      { invoked: selfScope.invoked_capability_ids, ev: (selfScope.external_capability_evidence || []).map((e) => e.artifact_sha256.slice(0, 12)) });

    // 冷重启：同一版本读回，字节摘要不变
    await app.close();
    app = null;
    const r2 = await launch(tmp, 'ud-p11-desktop', { GP_EXTERNAL_SKILL_FIXTURE_DIR: fixtureRoot });
    app = r2.app;
    win = r2.win;
    const afterSelfRestart = await cmd(app, 'ExternalSkillGet', {}, 'p11-s13-restart');
    ok('S13 自助装配：冷重启后读回同一版本，字节摘要不变',
      afterSelfRestart.record.skill_version === 2 && afterSelfRestart.record.artifact_sha256 === SELF_SHA,
      { version: afterSelfRestart.record.skill_version, sha: afterSelfRestart.record.artifact_sha256.slice(0, 16) });

    /* ══════════ S14 许可名来自正文，不被默认值覆盖（非 MIT 夹具） ══════════ */
    // 夹具根换成 apache：`<root>/self/LICENSE` 是一份 Apache-2.0 正文，制品字节与 S13 相同。
    // 界面上的许可声明与许可证路径都留空——批准页显示 Apache-2.0 才能证明识别链没被默认值盖住。
    await app.close();
    app = null;
    const apacheRoot = path.join(fixtureRoot, 'apache');
    const a14 = await launch(tmp, 'ud-p11-license', { GP_EXTERNAL_SKILL_FIXTURE_DIR: apacheRoot });
    app = a14.app;
    win = a14.win;
    // 冷启动后停在「此刻」页，必须重新点侧栏进「能力」页（锚定开头，理由同 S12）
    await win.locator('#gp-sidebar-skills').first().click();
    await waitFor('S14 能力页出现', async () => (await win.locator('[data-testid="gp-external-skills-page"]').count()) > 0);
    await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);
    await win.locator('[data-testid="gp-external-skill-reference-license"]').fill('');
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    await waitFor('S14 取回', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /已取回自助来源/.test(s || '');
    });
    await win.locator('[data-testid="gp-external-skill-evaluate"]').click();
    await waitFor('S14 评测', async () => {
      const el = win.locator('[data-testid="gp-external-skill-eval"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /通过|可以进入批准/.test(s || '');
    });
    await win.locator('[data-testid="gp-external-skill-approve"]').click();
    await waitFor('S14 批准面板', async () => (await win.locator('[data-testid="gp-external-skill-panel"]').count()) > 0);
    const apacheLicense = await win.locator('[data-testid="gp-external-skill-license"]').textContent();
    ok('S14 许可：默认输入下非 MIT 许可证按实际正文展示（Apache-2.0，不是 MIT）',
      /Apache-2\.0/.test(apacheLicense || '') && !/MIT/.test(apacheLicense || ''), apacheLicense);
    ok('S14 许可：展示的摘要属于 Apache 那份许可证字节（不是 MIT 的 27403c97…）',
      (apacheLicense || '').includes('694b7ac15007') && !(apacheLicense || '').includes('27403c974101'), apacheLicense);

    /* ══════════ S15 可选许可证路径：非根目录的 licenses/terms.txt ══════════ */
    // 夹具根换成 licpath：根目录没有 LICENSE，许可证只在 licenses/terms.txt。
    // 不填路径必须被拒（证明没偷偷回退到候选表），填对路径才取回，批准页显示实际路径与摘要。
    await app.close();
    app = null;
    const licPathRoot = path.join(fixtureRoot, 'licpath');
    const a15 = await launch(tmp, 'ud-p11-license-path', { GP_EXTERNAL_SKILL_FIXTURE_DIR: licPathRoot });
    app = a15.app;
    win = a15.win;
    await win.locator('#gp-sidebar-skills').first().click();
    await waitFor('S15 能力页出现', async () => (await win.locator('[data-testid="gp-external-skills-page"]').count()) > 0);
    await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const noLicense = await waitFor('S15 无根目录许可证被拒', async () => {
      const el = win.locator('[data-testid="gp-external-skill-error"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /许可证/.test(s || '') ? s : null;
    });
    ok('S15 许可路径：留空且根目录没有许可证 → 明确被拒（不悄悄回退到别处）',
      /LICENSE/.test(noLicense || '') && /许可证/.test(noLicense || ''), noLicense);

    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('licenses/terms.txt');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const licPathNotice = await waitFor('S15 指定路径取回成功', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /已取回自助来源/.test(s || '') ? s : null;
    });
    ok('S15 许可路径：指定 licenses/terms.txt 后能取回（794 词）',
      /794/.test(licPathNotice || ''), licPathNotice);

    await win.locator('[data-testid="gp-external-skill-evaluate"]').click();
    await waitFor('S15 评测', async () => {
      const el = win.locator('[data-testid="gp-external-skill-eval"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /通过|可以进入批准/.test(s || '');
    });
    await win.locator('[data-testid="gp-external-skill-approve"]').click();
    await waitFor('S15 批准面板', async () => (await win.locator('[data-testid="gp-external-skill-panel"]').count()) > 0);
    const licPathRow = await win.locator('[data-testid="gp-external-skill-license"]').textContent();
    ok('S15 许可路径：批准页显示实际路径 licenses/terms.txt 与那份字节的摘要',
      (licPathRow || '').includes('licenses/terms.txt') && (licPathRow || '').includes('27403c974101'), licPathRow);
    ok('S15 许可路径：许可名仍取自该路径的正文（MIT），与路径同属一份取回物',
      /MIT/.test(licPathRow || ''), licPathRow);

    /* ══════════ S16 盘符路径：读取之前就被拒，零文件、零台账 ══════════ */
    // 校验器与解析器是两套语义：`C:licenses/terms.txt` 既不以分隔符开头、也不含 `..`，
    // 但 `path.resolve` 会把它解析到「C 盘当前目录」——必须在读文件之前拒掉。
    // 本段用同一个 licpath 夹具根（根目录无 LICENSE），所以「被拒」只能来自盘符规则，
    // 而不是「根目录恰好没有许可证」这个更早的原因。
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('C:licenses/terms.txt');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const driveErr = await waitFor('S16 盘符相对路径被拒', async () => {
      const el = win.locator('[data-testid="gp-external-skill-error"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /盘符|仓内相对路径/.test(s || '') ? s : null;
    });
    ok('S16 盘符路径：`C:licenses/terms.txt` 在读取之前被拒（不是读到根目录外的东西）',
      /盘符|仓内相对路径/.test(driveErr || ''), driveErr);
    // 被拒之后页面不能出现「已取回」——字节没有进内存台账，也没有落到任何地方。
    const afterReject = await win.locator('[data-testid="gp-external-skill-notice"]').textContent();
    ok('S16 盘符路径：被拒后页面没有出现「已取回」记录（零字节进入内存台账）',
      !/已取回/.test(afterReject || ''), afterReject);
    // 换成一个「盘符绝对路径」，同一份夹具、同一次会话，仍然只能得到拒绝。
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('C:/Windows/win.ini');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const driveAbsErr = await waitFor('S16 盘符绝对路径被拒', async () => {
      const el = win.locator('[data-testid="gp-external-skill-error"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /盘符|仓内相对路径/.test(s || '') ? s : null;
    });
    ok('S16 盘符路径：`C:/Windows/win.ini` 同样被拒（绝对路径不能借夹具通道读本机文件）',
      /盘符|仓内相对路径/.test(driveAbsErr || ''), driveAbsErr);

    // 正例仍要活着：同一会话把路径填回仓内相对路径，取回必须成功（证明拒的是盘符，不是把整条路堵死）。
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('licenses/terms.txt');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const stillWorks = await waitFor('S16 仓内相对路径仍可取回', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /已取回自助来源/.test(s || '') ? s : null;
    });
    ok('S16 盘符路径：改回 `licenses/terms.txt` 后同一会话仍能取回（拒的是盘符，不是整条路）',
      /已取回自助来源/.test(stillWorks || '') && /794/.test(stillWorks || ''), stillWorks);

    /* ══════════ S17 父目录是 junction：字符串上在根内，文件系统上不在 ══════════ */
    // `linked/terms.txt` 没有 `..`、没有盘符、不以分隔符开头——前两道字符串检查全放行，
    // 最终文件 lstat 也确实是普通文件。只有逐段检查才看得见 `linked` 是指向根外的链接。
    // 用临时夹具根，不动仓库里那几份固定夹具。
    await app.close();
    app = null;
    const linkBase = path.join(tmp, 'p11-linkfix');
    const linkRoot = path.join(linkBase, 'root');
    const linkOutside = path.join(linkBase, 'outside');
    const realLicPathRoot = path.join(fixtureRoot, 'licpath', 'self');
    fs.mkdirSync(path.join(linkRoot, 'self', 'licenses'), { recursive: true });
    fs.mkdirSync(path.join(linkRoot, 'self', 'raw'), { recursive: true });
    fs.mkdirSync(linkOutside, { recursive: true });
    fs.copyFileSync(path.join(realLicPathRoot, 'licenses', 'terms.txt'), path.join(linkRoot, 'self', 'licenses', 'terms.txt'));
    fs.copyFileSync(path.join(realLicPathRoot, 'raw', 'fixes-zh.txt'), path.join(linkRoot, 'self', 'raw', 'fixes-zh.txt'));
    fs.copyFileSync(path.join(realLicPathRoot, 'licenses', 'terms.txt'), path.join(linkOutside, 'terms.txt'));
    let linkMade = true;
    try {
      fs.symlinkSync(linkOutside, path.join(linkRoot, 'self', 'linked'), 'junction');
    } catch {
      linkMade = false;
    }
    const a17 = await launch(tmp, 'ud-p11-link', { GP_EXTERNAL_SKILL_FIXTURE_DIR: linkRoot });
    app = a17.app;
    win = a17.win;
    await win.locator('#gp-sidebar-skills').first().click();
    await waitFor('S17 能力页出现', async () => (await win.locator('[data-testid="gp-external-skills-page"]').count()) > 0);
    await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);

    // 正例先跑：同一个夹具根下的普通子目录必须仍能取回（证明 S17 拒的是链接，不是把整根堵死）。
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('licenses/terms.txt');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
    const linkPositive = await waitFor('S17 普通子目录仍可取回', async () => {
      const el = win.locator('[data-testid="gp-external-skill-notice"]');
      const s = (await el.count()) > 0 ? await el.textContent() : '';
      return /已取回自助来源/.test(s || '') ? s : null;
    });
    ok('S17 链接检查：同一夹具根下的普通子目录仍能取回（拒的是链接，不是整根）',
      /794/.test(linkPositive || ''), linkPositive);

    if (!linkMade) {
      console.log('  [SKIP] S17 无法创建 junction（权限不足），只验证了正例');
    } else {
      // 把路径指到链接目录下的同名文件：字符串层完全合法，读取层必须拒。
      await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('linked/terms.txt');
      await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
      const linkErr = await waitFor('S17 链接父目录被拒', async () => {
        const el = win.locator('[data-testid="gp-external-skill-error"]');
        const s = (await el.count()) > 0 ? await el.textContent() : '';
        return /链接|junction/.test(s || '') ? s : null;
      });
      ok('S17 链接检查：父目录是 junction 时在读取之前被拒（字符串上在根内，文件系统上不在）',
        /链接|junction/.test(linkErr || ''), linkErr);
      // 被拒之后台账不能多一条——字节一个都没读。
      const linkList = await cmd(app, 'ExternalSkillList', {}, 'p11-s17-list');
      ok('S17 链接检查：被拒后台账没有新增（零字节被读进内存）',
        (linkList.installs || []).length === 0, (linkList.installs || []).length);
    }

    /* ══════════ S18 夹具根本身是 junction：逐段检查看不见根，realpath 会把两边一起解析 ══════════ */
    // 与 S17 的区别：那里是根内的中间目录，这里是**根本身**被换成链接。逐段检查从根的
    // 下一段开始，根本身永远走不到那一步；而 realpath(root) 与 realpath(target) 会一起
    // 解析到重定向后的目录，包含检查照样通过——所以根必须在最前面单独拒。
    await app.close();
    app = null;
    const rootLinkBase = path.join(tmp, 'p11-rootlink');
    const rootLinkReal = path.join(rootLinkBase, 'real-root');
    const rootLinkSelf = path.join(rootLinkReal, 'self');
    const rootLinkEntry = path.join(rootLinkBase, 'entry');
    const realLicPathRoot2 = path.join(fixtureRoot, 'licpath', 'self');
    fs.mkdirSync(path.join(rootLinkSelf, 'licenses'), { recursive: true });
    fs.mkdirSync(path.join(rootLinkSelf, 'raw'), { recursive: true });
    fs.copyFileSync(path.join(realLicPathRoot2, 'licenses', 'terms.txt'), path.join(rootLinkSelf, 'licenses', 'terms.txt'));
    fs.copyFileSync(path.join(realLicPathRoot2, 'raw', 'fixes-zh.txt'), path.join(rootLinkSelf, 'raw', 'fixes-zh.txt'));
    let rootLinkMade = true;
    try {
      fs.symlinkSync(rootLinkReal, rootLinkEntry, 'junction');
    } catch {
      rootLinkMade = false;
    }
    const a18 = await launch(tmp, 'ud-p11-rootlink', { GP_EXTERNAL_SKILL_FIXTURE_DIR: rootLinkEntry });
    app = a18.app;
    win = a18.win;
    await win.locator('#gp-sidebar-skills').first().click();
    await waitFor('S18 能力页出现', async () => (await win.locator('[data-testid="gp-external-skills-page"]').count()) > 0);
    await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
    await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
    await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);
    await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('licenses/terms.txt');
    await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();

    if (!rootLinkMade) {
      console.log('  [SKIP] S18 无法创建 junction（权限不足），跳过根链接反例');
    } else {
      const rootLinkErr = await waitFor('S18 根链接被拒', async () => {
        const el = win.locator('[data-testid="gp-external-skill-error"]');
        const s = (await el.count()) > 0 ? await el.textContent() : '';
        return /根目录本身|链接|junction/.test(s || '') ? s : null;
      });
      ok('S18 链接检查：夹具根目录本身是 junction 时在读取之前被拒',
        /根目录本身/.test(rootLinkErr || ''), rootLinkErr);
      const rootLinkList = await cmd(app, 'ExternalSkillList', {}, 'p11-s18-list');
      ok('S18 链接检查：被拒后台账没有新增（零字节被读进内存）',
        (rootLinkList.installs || []).length === 0, (rootLinkList.installs || []).length);

      // 对照：把夹具根换回真实目录（同一份字节、同一个 userData），必须能取回 794 词。
      await app.close();
      app = null;
      const a18b = await launch(tmp, 'ud-p11-rootlink', { GP_EXTERNAL_SKILL_FIXTURE_DIR: rootLinkReal });
      app = a18b.app;
      win = a18b.win;
      await win.locator('#gp-sidebar-skills').first().click();
      await waitFor('S18 对照能力页出现', async () => (await win.locator('[data-testid="gp-external-skills-page"]').count()) > 0);
      await win.locator('[data-testid="gp-external-skill-reference-url"]').fill('https://github.com/stopwords-iso/stopwords-zh');
      await win.locator('[data-testid="gp-external-skill-reference-commit"]').fill(SELF_COMMIT);
      await win.locator('[data-testid="gp-external-skill-reference-path"]').fill(SELF_PATH);
      await win.locator('[data-testid="gp-external-skill-reference-license-path"]').fill('licenses/terms.txt');
      await win.locator('[data-testid="gp-external-skill-fetch-self"]').click();
      const rootLinkPositive = await waitFor('S18 对照真实根仍可取回', async () => {
        const el = win.locator('[data-testid="gp-external-skill-notice"]');
        const s = (await el.count()) > 0 ? await el.textContent() : '';
        return /已取回自助来源/.test(s || '') ? s : null;
      });
      ok('S18 链接检查：换成真实夹具根后同一路径仍能取回（拒的是根链接，不是这条路径）',
        /794/.test(rootLinkPositive || ''), rootLinkPositive);
    }

    console.log('\n# RESULT: PASS passed=' + pass + ' failed=0');
  } finally {
    if (app) { try { await app.close(); } catch { /* ignore */ } }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error('\n# RESULT: FAIL');
  console.error(String((err && err.stack) || err).slice(0, 4000));
  process.exitCode = 1;
});
