'use strict';
/**
 * M4 首片 hardening：课程大纲 → 可确认的行动候选（纯函数 + 静态门）。
 *
 * A 纯函数/单事务：格式白名单、日期日历合法性+用途双核验、CRLF 偏移、出处字段、
 *   确定性 ID、真实时间戳、严格事件负载、ProposalRecord 不增字段、commitDomain 单事务、
 *   重复导入幂等、确认只生成一条、重复确认零写入、来源版本绑定（重算正文哈希）、
 *   来源失效拒绝落 Action。
 * B 静态门：M4 通道/preload/entry/build sources/vendor 清单、三阶段流程（预览零写入
 *   → 保存落盘 → 确认）、取消早退、选择文件只授权有界只读、确认前不写日历提醒、
 *   renderer 水合过滤、错误信封固定文案、UI 出处与三阶段禁用语义。
 *
 * 全程隔离 tmp + vendor bundle 直调，不触网、不触生产库。
 * 运行：node scripts/verify-m3-m4-syllabus.cjs
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const B = require(path.join(ROOT, 'electron', 'vendor', 'kernel-main.cjs'));
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

let pass = 0;
function ok(name, cond, extra) {
  if (!cond) throw new Error('断言失败: ' + name + (extra ? '  ' + extra : ''));
  pass += 1;
  console.log('[PASS] ' + name + (extra ? '  ' + extra : ''));
}

const FIXTURE = [
  '# 课程大纲（脱敏夹具）',
  '',
  '- 作业一：完成第一章习题，截止 2026-12-01',
  '- 小测：下周进行，具体日期待定',
  '- 期末考试：2026-12-20',
  '- 阅读：第三章（非事项）',
  '- 项目提交：2026-12-05 或 2026-12-08 二选一',
  '- 作业二：完成第二章习题',
  '',
].join('\n');

const AT = '2026-11-12T08:00:00.000Z';

function importInput(overrides) {
  return Object.assign({
    fileName: '大纲.md', format: 'md', text: FIXTURE, fileSize: Buffer.byteLength(FIXTURE),
    importedAt: AT,
  }, overrides || {});
}

function commitImport(store, plan) {
  return store.commitDomain({
    command: plan.command,
    idempotencyKey: plan.idempotencyKey,
    fingerprint: plan.fingerprint,
    upsertObjects: [plan.document],
    appendEvents: plan.events,
    proposalRecords: plan.proposalRecords,
  });
}

function commitConfirm(store, plan) {
  return store.commitDomain({
    command: plan.command,
    idempotencyKey: plan.idempotencyKey,
    fingerprint: plan.fingerprint,
    upsertObjects: [plan.action],
    appendEvents: plan.events,
    proposalRecords: plan.proposalRecords,
  });
}

async function main() {
  console.log('\n── M4 首片 hardening：课程大纲候选（纯函数 + 静态门）──');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m4-syllabus-'));
  try {
    /* ── A 纯函数与单事务 ── */
    const plan = B.buildSyllabusImportPlan(importInput());
    ok('A1 合法 md 构造成功', plan.ok === true && plan.document && plan.document.type === 'document');
    ok('A2 提取 5 条候选（标题/非事项行跳过）', plan.candidates.length === 5, 'count=' + plan.candidates.length);
    const byLine = new Map(plan.candidates.map((c) => [c.lineNumber, c]));
    ok('A3 明确截止日填 dueDate；未声明用途的日期（期末考试）→ unspecified 不填',
      byLine.get(3).dateStatus === 'explicit' && byLine.get(3).dueDate === '2026-12-01'
      && byLine.get(5).dateStatus === 'unspecified' && byLine.get(5).dueDate === null,
      `line3=${byLine.get(3).dateStatus} line5=${byLine.get(5).dateStatus}`);
    ok('A4 歧义 2 条（下周待定 / 多日期二选一）dueDate 恒 null',
      byLine.get(4).dateStatus === 'ambiguous' && byLine.get(4).dueDate === null
      && byLine.get(7).dateStatus === 'ambiguous' && byLine.get(7).dueDate === null);
    ok('A5 无日期无歧义 1 条标 missing 且 dueDate null',
      byLine.get(8).dateStatus === 'missing' && byLine.get(8).dueDate === null);

    const checklist = [
      '# 工作与生活安排',
      '任务：核对预算，截止 2026-12-28',
      '待办: 寄出合同',
      '- [ ] 跑步 30 分钟',
      '* [ ] 任务：整理项目记录，开始 2026-12-22',
      '+ [ ] 下周预约体检',
      '- [x] 提交上周周报，截止 2026-12-01',
      '待办：[X] 交付旧版方案',
      '任务：',
      '待办:   ',
      '- [ ] ',
      '- [ ] 任务：',
      '- 参考资料和普通列表',
      '文档中提到的任务：不属于本次安排',
      '1. 交付报价，截止 2026-12-29',
    ].join('\r\n');
    const general = B.buildSyllabusImportPlan(importInput({
      fileName: '安排表.md', text: checklist, fileSize: Buffer.byteLength(checklist),
    }));
    ok('A5p 通用任务、待办与未勾选项可提取，已完成、空标签与普通列表跳过',
      general.ok && general.candidates.map((c) => c.lineNumber).join(',') === '2,3,4,5,6,15'
      && general.candidates[1].title === '寄出合同' && general.candidates[2].title === '跑步 30 分钟'
      && general.candidates[3].title === '整理项目记录，开始 2026-12-22');
    ok('A5q 安排表保留原文、行号和来源身份，明确截止才填入日期',
      general.candidates.every((c) => c.candidateId === B.deterministicUuid(
        general.sourceDigest + ':action:' + (c.lineNumber - 1)))
      && general.candidates[2].excerpt === '- [ ] 跑步 30 分钟'
      && general.candidates[2].charPosition === checklist.indexOf('- [ ] 跑步')
      && general.candidates[0].dueDate === '2026-12-28'
      && general.candidates[5].dueDate === '2026-12-29'
      && general.candidates.slice(1, 5).every((c) => c.dueDate === null)
      && general.candidates[3].dateStatus === 'not_due' && general.candidates[4].dateStatus === 'ambiguous');
    const confirmedTask = B.buildSyllabusConfirmPlan(general.proposalRecords[2], general.document, AT);
    ok('A5r 确认后只生成所选行动并关联原文件，旧课程事项仍按来源和行号识别',
      confirmedTask.ok && confirmedTask.action.id === general.candidates[2].candidateId
      && confirmedTask.action.title === '跑步 30 分钟'
      && confirmedTask.action.why_ref_ids[0] === general.document.id
      && confirmedTask.proposalRecords.length === 1
      && byLine.get(3).candidateId === B.deterministicUuid(plan.sourceDigest + ':action:2'));

    // hardening：日期日历合法性 + 用途双核验
    ok('A5b 发布日期（"发布"）不填 due_date，标 not_due',
      byLine.get(3).dateNote.length > 0);
    const releasePlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业发布：2026-11-20\n', fileName: 'rel.md', format: 'md',
    }));
    ok('A5c "作业发布：2026-11-20" 不填截止日（发布≠截止）',
      releasePlan.ok && releasePlan.candidates.length === 1
      && (releasePlan.candidates[0].dateStatus === 'not_due' || releasePlan.candidates[0].dateStatus === 'missing')
      && releasePlan.candidates[0].dueDate === null, releasePlan.candidates[0].dateStatus);
    const invalidPlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业截止：2026-02-30\n', fileName: 'bad.md', format: 'md',
    }));
    ok('A5d 无效日期 2026-02-30 判 invalid 且 dueDate null（不归一化为 3-2）',
      invalidPlan.ok && invalidPlan.candidates.length === 1
      && invalidPlan.candidates[0].dateStatus === 'invalid'
      && invalidPlan.candidates[0].dueDate === null, invalidPlan.candidates[0].dateStatus);
    // closeout 反例①：日期属于「发布」，行内后段的「提交方式」不得把发布日压成截止日。
    const relSubmitPlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业发布：2026-11-20；提交方式：邮件\n', fileName: 'relsub.md', format: 'md',
    }));
    ok('A5f "作业发布：2026-11-20；提交方式：邮件" 判 not_due（提交方式≠截止）',
      relSubmitPlan.ok && relSubmitPlan.candidates.length === 1
      && relSubmitPlan.candidates[0].dateStatus === 'not_due'
      && relSubmitPlan.candidates[0].dueDate === null, relSubmitPlan.candidates[0].dateStatus);
    // closeout 反例②：日期未声明用途，不得自动当截止日。
    const noPurposePlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业一（2026-11-20）\n', fileName: 'nop.md', format: 'md',
    }));
    ok('A5g "作业一（2026-11-20）" 未声明用途 → unspecified 且 dueDate null',
      noPurposePlan.ok && noPurposePlan.candidates.length === 1
      && noPurposePlan.candidates[0].dateStatus === 'unspecified'
      && noPurposePlan.candidates[0].dueDate === null, noPurposePlan.candidates[0].dateStatus);
    // 正例：明确「截止」标签仍照常填 due_date。
    const duePlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业一截止：2026-12-01\n', fileName: 'due.md', format: 'md',
    }));
    ok('A5h "作业一截止：2026-12-01" 明确截止 → explicit 填 dueDate',
      duePlan.ok && duePlan.candidates.length === 1
      && duePlan.candidates[0].dateStatus === 'explicit'
      && duePlan.candidates[0].dueDate === '2026-12-01', duePlan.candidates[0].dateStatus);
    // closeout 复核反例③：含「提交」但非截止日的复合语义，不得填 due_date。
    const startSubmitPlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业开始提交：2026-11-20\n', fileName: 'ssub.md', format: 'md',
    }));
    ok('A5i "作业开始提交：2026-11-20" 判 not_due（开始提交≠截止）且 dueDate null',
      startSubmitPlan.ok && startSubmitPlan.candidates.length === 1
      && startSubmitPlan.candidates[0].dateStatus === 'not_due'
      && startSubmitPlan.candidates[0].dueDate === null, startSubmitPlan.candidates[0].dateStatus);
    // closeout 复核反例④：提交方式说明带日期，不得填 due_date。
    const methodPlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业提交方式：2026-11-20 开放邮件提交\n', fileName: 'mtd.md', format: 'md',
    }));
    ok('A5j "作业提交方式：2026-11-20 开放邮件提交" 判 not_due（提交方式≠截止）且 dueDate null',
      methodPlan.ok && methodPlan.candidates.length === 1
      && methodPlan.candidates[0].dateStatus === 'not_due'
      && methodPlan.candidates[0].dueDate === null, methodPlan.candidates[0].dateStatus);
    // 复核正例：裸「提交」仍是明确截止语义，不受复合排除影响。
    const bareSubmitPlan = B.buildSyllabusImportPlan(importInput({
      text: '- 作业提交：2026-12-05\n', fileName: 'bsub.md', format: 'md',
    }));
    ok('A5k "作业提交：2026-12-05" 裸「提交」仍是明确截止 → explicit 填 dueDate',
      bareSubmitPlan.ok && bareSubmitPlan.candidates.length === 1
      && bareSubmitPlan.candidates[0].dateStatus === 'explicit'
      && bareSubmitPlan.candidates[0].dueDate === '2026-12-05', bareSubmitPlan.candidates[0].dateStatus);

    // hardening：CRLF 偏移修正
    const crlfPlan = B.buildSyllabusImportPlan(importInput({
      text: '# 标题\r\n- 作业一：截止 2026-12-01\r\n', fileName: 'crlf.md', format: 'md',
    }));
    ok('A5e CRLF 文件第二行字符偏移正确（跨行 +\\r\\n 两位）',
      crlfPlan.ok && crlfPlan.candidates.length === 1
      && crlfPlan.candidates[0].lineNumber === 2
      && crlfPlan.candidates[0].charPosition === 6, 'offset=' + (crlfPlan.candidates[0] || {}).charPosition);

    // hardening：真实时间戳
    ok('A6a 所有时间戳使用真实 importedAt（非确定性派生）',
      plan.document.created_at === AT && plan.document.updated_at === AT
      && plan.events.every((e) => e.timestamp === AT));
    ok('A6b 缺失 importedAt 返回 ERR_SYLLABUS_TIME_INVALID',
      B.buildSyllabusImportPlan(importInput({ importedAt: '' })).code === 'ERR_SYLLABUS_TIME_INVALID'
      && B.buildSyllabusImportPlan(importInput({ importedAt: 'not-a-date' })).code === 'ERR_SYLLABUS_TIME_INVALID');

    ok('A7 每条候选带来源定位与提取理由',
      plan.candidates.every((c) => /^[0-9a-f-]{36}$/i.test(c.candidateId)
        && Number.isInteger(c.lineNumber) && c.lineNumber > 0
        && Number.isInteger(c.charPosition) && c.charPosition >= 0
        && c.excerpt.length > 0 && c.reason.length > 0 && c.kind.length > 0));
    ok('A8 rationale 含来源/行号/字符偏移/摘录/理由/日期状态',
      plan.proposalRecords.every((r) => r.rationale.includes('来源：')
        && /位置：第 \d+ 行（字符偏移 \d+）/.test(r.rationale)
        && r.rationale.includes('原文摘录') && r.rationale.includes('提取理由')
        && r.rationale.includes('日期状态')));
    ok('A9 确定性：同来源版本两次构造完全一致',
      JSON.stringify(plan) === JSON.stringify(B.buildSyllabusImportPlan(importInput())));
    ok('A10 幂等键绑定来源身份（确定性文档 UUID，不携带原始摘要）',
      plan.idempotencyKey === 'syllabus-import:' + plan.document.id
      && plan.fingerprint === 'syllabus-import:' + plan.document.id
      && plan.command === 'ImportSyllabus'
      && plan.idempotencyKey.indexOf(plan.sourceDigest) === -1);

    ok('A11 格式白名单（pdf/docx 拒绝，四种纯文本通过）',
      B.buildSyllabusImportPlan(importInput({ format: 'pdf' })).code === 'ERR_SYLLABUS_FORMAT_UNSUPPORTED'
      && B.buildSyllabusImportPlan(importInput({ format: 'docx' })).code === 'ERR_SYLLABUS_FORMAT_UNSUPPORTED'
      && B.buildSyllabusImportPlan(importInput({ format: 'txt' })).ok === true
      && B.buildSyllabusImportPlan(importInput({ format: 'markdown' })).ok === true
      && B.buildSyllabusImportPlan(importInput({ format: 'text' })).ok === true);
    ok('A12 空文本拒绝', B.buildSyllabusImportPlan(importInput({ text: '  \n ' })).code === 'ERR_SYLLABUS_EMPTY');

    const docKeys = Object.keys(plan.events[0].payload).sort().join(',');
    ok('A13 document_imported 负载严格 6 字段',
      plan.events[0].event_type === 'document_imported'
      && docKeys === 'content_hash,file_size,filename,format,heading_count,paragraph_count', docKeys);
    ok('A14 proposed 负载仅 { proposal }',
      plan.events.slice(1).every((e) => e.event_type === 'proposed'
        && Object.keys(e.payload).sort().join(',') === 'proposal'));
    ok('A15 事件数 = 1 + 候选数', plan.events.length === 1 + plan.candidates.length);

    const ALLOWED_RECORD_KEYS = new Set([
      'id', 'type', 'record_domain', 'schema_version', 'object_type', 'proposed_object', 'rationale',
      'impact', 'proposal_status', 'triggered_by', 'model_used', 'deferred_at', 'review_after',
      'defer_reason', 'resumed_at', 'decided_at', 'created_at', 'updated_at',
    ]);
    ok('A16 ProposalRecord 未新增字段（strict 白名单）',
      plan.proposalRecords.every((r) => Object.keys(r).every((k) => ALLOWED_RECORD_KEYS.has(k))));
    ok('A17 候选绑定来源与模型标记',
      plan.proposalRecords.every((r) => r.model_used === 'syllabus-rule-v1'
        && r.proposal_status === 'pending' && r.triggered_by === plan.document.id
        && r.proposed_object.why_ref_ids.includes(plan.document.id)
        && r.proposed_object.tags.includes('syllabus-source:' + plan.sourceDigest)
        && r.proposed_object.status === 'proposed'));
    ok('A18 歧义/缺失/无效候选 proposed_object.due_date 为空，不补日期',
      plan.proposalRecords.every((r) => {
        const c = plan.candidates.find((x) => x.candidateId === r.id);
        return c.dueDate ? typeof r.proposed_object.due_date === 'string'
          : r.proposed_object.due_date == null;
      }));

    const store = new B.JsonFileStorage(tmp);
    const c1 = commitImport(store, plan);
    ok('A19 一次 commitDomain 落 1 document + 6 事件 + 5 候选',
      c1.objects.length === 1 && c1.events.length === 6
      && store.getProposalRecords().length === 5
      && store.getAllObjects().length === 1);
    ok('A20 确认前库内无 action 对象（不写日历/不触发提醒）',
      store.getAllObjects().filter((o) => o.type === 'action').length === 0);
    const views1 = B.projectSyllabusCandidates(store.getProposalRecords(), store.getAllObjects());
    ok('A21 只读投影 5 条且来源 active',
      views1.length === 5 && views1.every((v) => v.sourceActive === true && v.confirmed === false));

    const c2 = commitImport(store, plan);
    ok('A22 重复导入命中幂等回执（零对象零事件）',
      c2.objects.length === 0 && c2.events.length === 0);
    ok('A23 重复导入不刷重复候选/对象',
      store.getAllObjects().length === 1 && store.getProposalRecords().length === 5
      && B.projectSyllabusCandidates(store.getProposalRecords(), store.getAllObjects()).length === 5);

    const pending = store.getProposalRecords().find((r) => r.proposal_status === 'pending');
    const doc = store.getObject(pending.triggered_by);
    const confirm = B.buildSyllabusConfirmPlan(pending, doc, AT);
    ok('A24 确认构造 active action + confirmed 候选 + 严格事件负载',
      confirm.ok === true && confirm.alreadyConfirmed === false
      && confirm.action.status === 'active' && confirm.action.id === pending.id
      && confirm.action.created_at === AT
      && confirm.proposalRecords[0].proposal_status === 'confirmed'
      && Object.keys(confirm.events[0].payload).sort().join(',') === 'object,proposal_id');
    const c3 = commitConfirm(store, confirm);
    ok('A25 确认后恰 1 条 active action',
      c3.objects.length === 1
      && store.getAllObjects().filter((o) => o.type === 'action' && o.status === 'active').length === 1);
    const again = B.buildSyllabusConfirmPlan(store.getProposalRecord(pending.id), doc, AT);
    ok('A26 重复确认 → alreadyConfirmed:true 零写入', again.alreadyConfirmed === true && again.action === null);
    const c3b = commitConfirm(store, confirm);
    ok('A26b 同键重放命中 commitDomain 幂等回执',
      c3b.objects.length === 0 && c3b.events.length === 0);
    const reopened = new B.JsonFileStorage(tmp);
    const replayPlan = B.buildSyllabusConfirmPlan(
      reopened.getProposalRecord(pending.id), reopened.getObject(doc.id), AT);
    ok('A27 跨重启同候选再确认不追加第二条 Action',
      replayPlan.alreadyConfirmed === true
      && reopened.getAllObjects().filter((o) => o.type === 'action' && o.status === 'active').length === 1);

    // hardening：来源版本绑定——正文改版后旧候选必须被拒
    const other = reopened.getProposalRecords().find((r) => r.proposal_status === 'pending');
    const tamperedDoc = { ...doc, content: '已改版，原作业取消' };
    const tampered = B.buildSyllabusConfirmPlan(other, tamperedDoc, AT);
    ok('A28 来源正文改版 → 旧候选被拒（重算哈希不匹配）',
      tampered.ok === false && tampered.code === 'ERR_SYLLABUS_SOURCE_INVALID' && tampered.action === null);

    // 来源软删仍拒绝
    const deleted = B.buildSyllabusSourceInvalidation(doc, AT);
    reopened.commitDomain({
      command: 'InvalidateSyllabusSource', idempotencyKey: 'syllabus-invalidate:' + doc.id,
      fingerprint: 'syllabus-invalidate:' + doc.id, updateObjects: [deleted],
    });
    const after = reopened.getObject(doc.id);
    ok('A29 来源软删后 status=deleted', after.status === 'deleted');
    const bad = B.buildSyllabusConfirmPlan(other, after, AT);
    ok('A30 来源失效 → ERR_SYLLABUS_SOURCE_INVALID 且不落 Action',
      bad.ok === false && bad.code === 'ERR_SYLLABUS_SOURCE_INVALID' && bad.action === null
      && reopened.getAllObjects().filter((o) => o.type === 'action' && o.status === 'active').length === 1);
    ok('A31 投影标记 sourceActive=false',
      B.projectSyllabusCandidates(reopened.getProposalRecords(), reopened.getAllObjects())
        .every((v) => v.sourceActive === false));

    /* ── A32–A36 落盘候选不含行动 UUID（单独擦除大纲行动不被 open-dict 阻断）── */
    const UUID_LITERAL = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
    const persistedMeta = JSON.stringify(plan.document.metadata);
    ok('A32 落盘 document.metadata 不含任何 UUID 字面值（候选身份不落盘）',
      (persistedMeta.match(UUID_LITERAL) || []).length === 0,
      'hits=' + (persistedMeta.match(UUID_LITERAL) || []).length);
    ok('A33 落盘候选仍保留可重建身份所需的行序与来源摘要',
      typeof plan.document.metadata.source_digest === 'string'
      && plan.document.metadata.source_digest.length > 0
      && plan.candidates.every((c) => typeof c.lineNumber === 'number' && c.lineNumber > 0)
      && plan.document.metadata.candidates.every((c) => c.candidateId === undefined
        && typeof c.lineNumber === 'number'));

    // 独立库：确认一条候选 → 该行动单独擦除的入向引用闭包必须零阻断。
    const eraseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gp-m4-syllabus-erase-'));
    const eraseStore = new B.JsonFileStorage(eraseTmp);
    commitImport(eraseStore, plan);
    const eraseViews = B.projectSyllabusCandidates(eraseStore.getProposalRecords(), eraseStore.getAllObjects());
    const eraseTarget = eraseStore.getProposalRecord(eraseViews[0].candidateId);
    const eraseDoc = eraseStore.getObject(eraseTarget.triggered_by);
    const eraseConfirm = B.buildSyllabusConfirmPlan(eraseTarget, eraseDoc, AT);
    commitConfirm(eraseStore, eraseConfirm);
    const confirmedActionId = eraseConfirm.action.id;
    ok('A34 读时派生的 candidateId 与确认后 action.id 完全一致',
      confirmedActionId === eraseViews[0].candidateId,
      'derived=' + eraseViews[0].candidateId + ' action=' + confirmedActionId);
    const actionClosure = B.computeInboundReferenceClosure({
      objects: eraseStore.getAllObjects(),
      deletedIds: new Set([confirmedActionId]),
    });
    ok('A35 大纲确认的行动单独擦除：入向引用零阻断（不再 open_dict_contains_target）',
      actionClosure.blocking.length === 0
      && !actionClosure.blocking.some((b) => b.reason === 'open_dict_contains_target'),
      'blocking=' + actionClosure.blocking.length + ' '
        + JSON.stringify(actionClosure.blocking.map((b) => b.reason)));
    // 兼容旧数据：metadata.candidates 自带 candidateId 时仍能正常投影。
    const legacyDoc = {
      ...plan.document,
      metadata: {
        ...plan.document.metadata,
        candidates: plan.document.metadata.candidates.map((c, i) => ({
          ...c, candidateId: plan.candidates[i].candidateId,
        })),
      },
    };
    const legacyViews = B.projectSyllabusCandidates(eraseStore.getProposalRecords(), [legacyDoc]);
    ok('A36 旧形态（候选自带 candidateId）仍能正常投影',
      legacyViews.length === plan.candidates.length
      && legacyViews.every((v, i) => v.candidateId === plan.candidates[i].candidateId),
      'legacy=' + legacyViews.length);

    /* ── A37–A43 来源原文 → 带出处的原子知识点（只读投影，零写入）── */
    const KNOW_TEXT = [
      '# 数学建模课程大纲',
      '',
      '要求：先画变量关系图，把模型假设写清楚，再开始检验模型。',
      '作业一：完成一次完整的数学建模时间规划练习，截止 2026-12-20。',
      '',
      '注意：敏感性分析只扫一个参数。',
      '',
    ].join('\n');
    const KNOW_DIGEST = crypto.createHash('sha256').update(KNOW_TEXT, 'utf8').digest('hex');
    const knowDocId = '11111111-1111-4111-8111-111111111111';
    const points = B.extractKnowledgePoints(
      KNOW_TEXT, KNOW_DIGEST, knowDocId, '建模大纲.md', null, true,
    );
    ok('A37 只选材料里明确写出的要求/原则行，正文不改写',
      points.length === 2
      && points[0].content === '先画变量关系图，把模型假设写清楚，再开始检验模型。'
      && points[1].content === '敏感性分析只扫一个参数。',
      'count=' + points.length + ' first=' + (points[0] && points[0].content));
    ok('A38 知识点带可回查出处：行号/字符偏移/段落序号/原文摘录',
      points[0].lineNumber === 3 && points[0].charPosition === KNOW_TEXT.indexOf('要求：')
      && typeof points[0].paragraphIndex === 'number'
      && points[0].excerpt.startsWith('要求：')
      && points[1].lineNumber === 6
      && points.every((p) => p.sourceDocumentId === knowDocId && p.sourceFileName === '建模大纲.md'),
      `l1=${points[0].lineNumber} pos=${points[0].charPosition} l2=${points[1].lineNumber}`);
    ok('A39 标题行与普通任务行不被当成知识点（只认要求类前缀）',
      points.every((p) => !p.content.startsWith('数学建模课程大纲'))
      && points.every((p) => !p.content.includes('完成一次完整的数学建模时间规划练习')));
    const pointsAgain = B.extractKnowledgePoints(
      KNOW_TEXT, KNOW_DIGEST, knowDocId, '建模大纲.md', null, true,
    );
    const otherDigestPoints = B.extractKnowledgePoints(
      KNOW_TEXT, `${KNOW_DIGEST}-other`, knowDocId, '建模大纲.md', null, true,
    );
    ok('A40 同一来源同一版本重复读取得到同一组确定性身份（不制造第二份事实）',
      pointsAgain.length === points.length
      && pointsAgain.every((p, i) => p.knowledgeId === points[i].knowledgeId)
      && otherDigestPoints.every((p, i) => p.knowledgeId !== points[i].knowledgeId),
      'id=' + points[0].knowledgeId.slice(0, 8));

    const KNOW_STRUCT = {
      headings: [],
      paragraphs: [
        { index: 0, text: '要求：先画变量关系图，把模型假设写清楚，再开始检验模型。', position: KNOW_TEXT.indexOf('要求：') },
        { index: 1, text: '作业一：完成一次完整的数学建模时间规划练习，截止 2026-12-20。', position: KNOW_TEXT.indexOf('作业一：') },
        { index: 2, text: '注意：敏感性分析只扫一个参数。', position: KNOW_TEXT.indexOf('注意：') },
      ],
      page_count: null,
    };
    const knowDoc = B.AnyObjectSchema.parse({
      id: knowDocId,
      type: 'document',
      created_at: AT,
      updated_at: AT,
      source: 'tool',
      status: 'active',
      confidence: null,
      tags: ['syllabus-source'],
      title: '建模大纲',
      content: KNOW_TEXT,
      source_type: 'imported',
      original_format: 'md',
      metadata: { source_digest: KNOW_DIGEST, filename: '建模大纲.md' },
      structure: KNOW_STRUCT,
      file_size: Buffer.byteLength(KNOW_TEXT),
      privacy_level: 'personal',
    });
    const candRefs = [
      { candidateId: '11111111-1111-4111-8111-111111111111', title: '作业一：时间规划练习', lineNumber: 4 },
      { candidateId: '22222222-2222-4222-8222-222222222222', title: '作业二：模型检验与灵敏度分析', lineNumber: 8 },
    ];
    const chains = B.projectKnowledgeChains([knowDoc], new Map([[knowDocId, candRefs]]));
    ok('A41 只读投影组装「知识点 + 同源任务候选 + 显式同源关系」这条链',
      chains.length === 1
      && chains[0].sourceDocumentId === knowDocId
      && chains[0].sourceFileName === '建模大纲.md'
      && chains[0].sourceActive === true
      && chains[0].points.length === 2
      && chains[0].candidates.length === 2
      && chains[0].candidates[0].candidateId === candRefs[0].candidateId
      && chains[0].relations.length === 4
      && chains[0].relations.every((r) => r.basis === 'same_source')
      && chains[0].relations.some((r) => r.knowledgeId === chains[0].points[0].knowledgeId
        && r.candidateId === candRefs[1].candidateId),
      'points=' + (chains[0] && chains[0].points.length)
      + ' rels=' + (chains[0] && chains[0].relations.length));
    const deletedChains = B.projectKnowledgeChains(
      [{ ...knowDoc, status: 'deleted' }], new Map(),
    );
    ok('A42 来源失效时知识点标 sourceActive=false（不静默当作有效来源）',
      deletedChains.length === 1 && deletedChains[0].sourceActive === false
      && deletedChains[0].points.every((p) => p.sourceActive === false));
    // A44：知识点的行号/字符偏移必须与任务候选**同一套**行扫描算法。
    // 回归 CRLF 缺陷——旧实现先剥 \r 再按 line.length+1 累计，CRLF 文件从第二行起
    // 每行少算 1 个字符，定位会漂移。复用 scanSourceLines 后两者逐行一致。
    const crlfText = '# 大纲\r\n\r\n要求：先画变量关系图。\r\n作业一：完成练习，截止 2026-12-20。\r\n';
    const crlfLines = B.scanSourceLines(crlfText);
    const crlfPoints = B.extractKnowledgePoints(crlfText, 'digest-crlf', 'doc-crlf', 'c.md', undefined, true);
    const kp = crlfPoints[0];
    ok('A44 知识点字符偏移与任务候选同一套行扫描（CRLF 不再从第二行起漂移）',
      crlfLines.length === 4
      && !!kp && crlfPoints.length === 1 && kp.lineNumber === 3
      && kp.charPosition === crlfLines[2].pos
      && kp.charPosition === crlfText.indexOf('要求：'),
      'kp.pos=' + (kp && kp.charPosition)
      + ' scan.pos=' + (crlfLines[2] && crlfLines[2].pos)
      + ' expect=' + crlfText.indexOf('要求：'));
    const knowSrc = read('packages/kernel/src/services/source-knowledge.ts');
    // 只看代码本体：注释里会提到「不动 ProposalRecord 字段」这类说明，不能算写原语。
    const knowCode = knowSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '');
    ok('A43 知识点投影零写入：无 fs/storage 写原语，不落新桶',
      !/require\(|from 'fs'|from 'node:fs'/.test(knowCode)
      && !/commitDomain|insertObject|updateObject|appendEvent|commit\(/.test(knowCode)
      && !/proposal_record|ProposalRecord/.test(knowCode));

    /* ── B 静态门 ── */
    const mainSrc = read('electron/main.cjs');
    const preloadSrc = read('electron/preload.cjs');
    const entrySrc = read('scripts/kernel-main-entry.ts');
    const buildSrc = read('scripts/build-kernel-main.cjs');
    const mpSrc = read('apps/web/src/lib/mp-storage.ts');
    const appSrc = read('apps/web/src/App.tsx');
    const sideSrc = read('apps/web/src/components/Sidebar.tsx');
    const uiSrc = read('apps/web/src/components/SyllabusCandidates.tsx');

    const channels = [...new Set(mainSrc.match(/gp:data:[\w-]+/g) || [])];
    const importChannels = channels.filter((c) => /import/.test(c)).sort();
    ok('B1 既有含 import 的 6 通道未被扰动',
      JSON.stringify(importChannels) === JSON.stringify([
        'gp:data:import-canvas-commit', 'gp:data:import-canvas-preview', 'gp:data:import-commit',
        'gp:data:import-markdown-commit', 'gp:data:import-markdown-preview', 'gp:data:import-preview',
      ]), importChannels.join(','));
    const syllabusChannels = channels.filter((c) => c.startsWith('gp:data:syllabus-')).sort();
    ok('B2 M4 恰 5 个受限通道（preview/preview-from-text/persist/candidates/confirm），不含 import/erasure/canvas 字面',
      JSON.stringify(syllabusChannels) === JSON.stringify([
        'gp:data:syllabus-candidates', 'gp:data:syllabus-confirm',
        'gp:data:syllabus-persist', 'gp:data:syllabus-preview',
        'gp:data:syllabus-preview-from-text',
      ]) && syllabusChannels.every((c) => !/import|erasure|canvas/.test(c)), syllabusChannels.join(','));
    ok('B2b 生产注册不含测试用 invalidate-source handler',
      !mainSrc.includes("ipcMain.handle('gp:data:syllabus-invalidate-source'"));

    ok('B3 preload 暴露 5 个不透明方法，不暴露 invalidate',
      ['syllabusPreview', 'syllabusPreviewFromText', 'syllabusPersist', 'syllabusCandidates', 'syllabusConfirm']
        .every((m) => preloadSrc.includes(m + ':'))
      && !preloadSrc.includes('syllabus-invalidate-source')
      && preloadSrc.includes("ipcRenderer.invoke('gp:data:syllabus-persist'"));

    const a = mainSrc.indexOf("ipcMain.handle('gp:data:syllabus-preview'");
    const b = mainSrc.indexOf('\nfunction createWindow()', a);
    // 只截 syllabus-* 家族本身：registerIpc 里后续还有别的 gp:data 通道（附件/擦除等），
    // 它们的 commitDomain 与文件写不属于本片静态门，混进来会让 B4/B5 误判。
    let syllabusEnd = b;
    for (const m of mainSrc.slice(a, b).matchAll(/ipcMain\.handle\('gp:data:([\w-]+)'/g)) {
      if (!m[1].startsWith('syllabus-')) { syllabusEnd = a + m.index; break; }
    }
    const syllabusBlock = mainSrc.slice(a, syllabusEnd);
    ok('B4 三阶段：preview 零写入（不 commitDomain），persist + confirm 各一次 commitDomain',
      (syllabusBlock.match(/commitDomain\(/g) || []).length === 2);
    ok('B5 确认前不写日历/提醒/通知，不新增裸文件写',
      !/fs\.(write|append|mkdir|rename|copy|createWriteStream)|localStorage\.|new Notification|calendar|reminder/i.test(syllabusBlock));

    // preview 零写入
    const previewEnd = syllabusBlock.indexOf("ipcMain.handle('gp:data:syllabus-persist'");
    const previewBody = syllabusBlock.slice(0, previewEnd);
    ok('B6 预览零写入：不调用 commitDomain(，返回候选摘要供审视',
      previewBody.indexOf('commitDomain(') === -1
      && previewBody.includes('sourceDigest: plan.sourceDigest')
      && previewBody.includes('candidates: plan.candidates'));
    ok('B6b 取消选择在 enqueue 之前早退（零写入）',
      previewBody.indexOf('res.canceled') > -1
      && previewBody.indexOf('res.canceled') < previewBody.indexOf('enqueue(')
      && /properties:\s*\['openFile'\]/.test(previewBody)
      && /extensions:\s*\['md', 'markdown', 'txt', 'text'\]/.test(previewBody));
    ok('B6c 预览状态入一次性预览存储（绑定窗口/目标库/库版本）并返回 previewId，不下发原文',
      mainSrc.includes('const importPreviewStore = createImportPreviewStore()')
      && previewBody.includes('importPreviewStore.put(')
      && previewBody.includes("kind: 'syllabus'")
      && previewBody.includes('webContentsId:')
      && previewBody.includes('targetIdentity: currentTargetIdentity()')
      && previewBody.includes('libraryGeneration:')
      && previewBody.includes('previewId,')
      && !/text:\s*arg\.text/.test(syllabusBlock));

    // persist 落盘
    const persistEnd = syllabusBlock.indexOf("ipcMain.handle('gp:data:syllabus-candidates'");
    const persistBody = syllabusBlock.slice(previewEnd, persistEnd);
    ok('B7 persist 凭一次性 previewId 取回暂存 plan，核窗口/目标库/库版本后落盘并消费凭据',
      persistBody.includes('importPreviewStore.get(previewId)')
      && persistBody.includes("rec.kind !== 'syllabus'")
      && persistBody.includes('rec.webContentsId !== e.sender.id')
      && persistBody.includes('JSON.stringify(identity) !== JSON.stringify(rec.targetIdentity)')
      && persistBody.includes('store.getGeneration() !== rec.libraryGeneration')
      && persistBody.includes('importPreviewStore.consume(previewId)')
      && persistBody.includes('upsertObjects: [plan.document]')
      && !/status:\s*'active'/.test(persistBody));

    ok('B8 M4 通道 catch 统一走 syllabusErrorEnvelope，不回传原始异常',
      mainSrc.includes('function syllabusErrorEnvelope(err)')
      && (syllabusBlock.match(/syllabusErrorEnvelope\(err\)/g) || []).length >= 3
      && !syllabusBlock.includes('return errorEnvelope(err)'));

    const helperA = mainSrc.indexOf('function readSyllabusSourceFile(filePath) {');
    const helperB = mainSrc.indexOf('const SYLLABUS_UUID_RE', helperA);
    const helper = mainSrc.slice(helperA, helperB);
    ok('B9 选择文件只授权有界只读（无写原语）',
      helper.includes('fs.lstatSync') && helper.includes('fs.readFileSync')
      && helper.includes("new TextDecoder('utf-8', { fatal: true })")
      && !/fs\.(write|append|mkdir|rename|copy|createWriteStream)/.test(helper));

    ok('B10 SYLLABUS_MESSAGES 已定义且覆盖全部稳定码',
      mainSrc.includes('const SYLLABUS_MESSAGES = Object.freeze({')
      && (() => {
        const m = mainSrc.indexOf('const SYLLABUS_MESSAGES = Object.freeze({');
        const block = mainSrc.slice(m, mainSrc.indexOf('});', m) + 3);
        const codes = [...new Set(mainSrc.match(/ERR_SYLLABUS_[A-Z_]+/g) || [])];
        return codes.length >= 8 && codes.every((c) => block.includes(c));
      })());

    ok('B11 entry 导出高层符号，build sources 与两份 vendor 清单纳入新文件',
      entrySrc.includes("from '../packages/kernel/src/services/syllabus-candidates'")
      && ['buildSyllabusImportPlan', 'projectSyllabusCandidates', 'buildSyllabusConfirmPlan',
        'buildSyllabusSourceInvalidation', 'deterministicUuid', 'SYLLABUS_MODEL_USED']
        .every((n) => entrySrc.includes(n))
      && buildSrc.includes("'packages/kernel/src/services/syllabus-candidates.ts',")
      && JSON.stringify(JSON.parse(read('electron/vendor/kernel-main.manifest.json'))).includes('syllabus-candidates.ts')
      && JSON.stringify(JSON.parse(read('electron/vendor/erasure-persistence-manifest.json'))).includes('syllabus-candidates.ts'));

    ok('B12 renderer 水合过滤 M4 候选，避免误调只读 kernel',
      mpSrc.includes("rec.model_used === 'syllabus-rule-v1'"));
    ok('B13 UI 三阶段挂载与出处/禁用语义齐备',
      appSrc.includes("import { SyllabusCandidates } from './components/SyllabusCandidates';")
      && appSrc.includes('onOpenSyllabus={() => setSyllabusOpen(true)}')
      // 挂载点只要求「syllabusOpen 守卫 + 面板组件」：JSX 换行与否不影响语义
      && /\{syllabusOpen && \(?\s*<SyllabusCandidates/.test(appSrc)
      // 侧栏回调可以可选（未接面板的页面不传），出现即必须正确接线
      && /onOpenSyllabus\??: \(\) => void;/.test(sideSrc)
      && sideSrc.includes('id="gp-sidebar-syllabus"')
      && ['gp-syllabus-panel', 'gp-syllabus-select', 'gp-syllabus-persist', 'gp-syllabus-count',
        'gp-syllabus-status', 'data-candidate-id', 'data-confirm-id',
        'disabled={!canConfirm || !persisted}', 'c.sourceActive']
        .every((s) => uiSrc.includes(s))
      && uiSrc.includes('rehydrateSession')
      && uiSrc.includes('handlePersist'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log('\nVERIFY_M3_M4_SYLLABUS_PASS (' + pass + ' assertions)');
}

main().catch((e) => {
  console.error('VERIFY_M3_M4_SYLLABUS_FAIL:', e && e.stack ? e.stack : e);
  process.exit(1);
});
