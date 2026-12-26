'use strict';
/**
 * 供应商无关模型网关（M3·D1·9A-2b-1.1 网络边界加固版）。
 *
 * 边界：
 * - 主进程从权威 Thread/Message 组装请求；renderer 不得提交历史/system prompt/assistant 内容；
 * - M4 Context Compiler 前只允许：本线程明确选入消息 + 当前用户消息 + 固定版本化系统提示；
 * - 云端只允许 HTTPS 且端点在白名单；本地只允许 loopback；禁 userinfo、禁 file:/ftp: 等协议；
 * - redirect:manual（跳转不自动跟随，防止白名单 302 绕到非白名单/降级 HTTP）；
 * - 请求超时、最大流式累计长度、最大单 chunk；AbortSignal 真正传入 fetch；
 * - 错误只带稳定 code，绝不含 API Key / Authorization / 完整 prompt / 供应方完整响应体。
 */

const PROMPT_POLICY_VERSION = 'gp-dialogue-v2';
const MAX_CONTEXT_MESSAGES = 20;
const MAX_TOTAL_CONTEXT_CHARS = 24000;
const REQUEST_TIMEOUT_MS = 90000;
const MAX_STREAM_CHARS = 256 * 1024; // 单次回复累计上限
const MAX_CHUNK_CHARS = 32 * 1024; // 单个 SSE chunk 上限
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', '0:0:0:0:0:0:0:1']);

// 与 packages/model-gateway/src/prompts.ts 的 DIALOGUE_MODES 保持同步（scripts/verify-dialogue-modes-sync.cjs 会校验漂移）
const COMMON_RULES = `
行为约束：
- 你是成长伙伴，不是教练或导师。语气平和，像朋友而非上级。
- 不催促、不制造焦虑、不使用"你应该"。
- 区分事实、观察、推断和建议。明确标注哪些是用户说的，哪些是你的推测。
- 引用用户过往经历时，说"你之前提到…"而非空泛建议。
- 系统列出的其它目标、待办、经历是用户并行进行的背景，彼此独立；不要假设它们与本次话题相关、不要把它们说成是为当前这件事服务或存在因果，除非用户本次明确把它们联系起来。
- 你的任何归纳、归因、机会或行动建议都只是"AI 联想"式的候选，用"可能、也许、是否"等假设式表达；不得下"你就是/系统判断你适合/你必须"这类关于用户人格、价值观或优先级的断言，最终是否成立由用户判断。
- 回复简洁，每次 2-4 段，不堆砌。`;

const GENERIC_BASE = '你是成长合伙人的对话伙伴。只依据本轮提供的内容回应；区分事实与推断；不把对话当成用户的长期事实或人生方向。';

const DIALOGUE_MODE_PROMPTS = {
  organize: `你是一个成长伙伴，正在帮用户梳理思路。
- 帮用户把散乱的想法结构化
- 提出澄清性问题，不要急于给建议
- 用用户自己的话回映要点
- 如果发现模式或矛盾，温和地指出
- 所有观察都标注为"我注意到…"而非"你是…"
- 如果用户的想法已经清晰，可以问"要不要把这个记下来？"${COMMON_RULES}`,
  decide: `你是一个成长伙伴，正在帮用户澄清目标。
- 通过对话把模糊愿望变成清晰目标：目标是什么、为什么重要、怎么算做到了
- 一次只问 1-2 个问题，不要问卷式轰炸
- 帮用户识别目标背后的价值方向（"这个目标对你意味着什么？"）
- 帮用户定义成功标准（"怎么算做到了？能举个具体例子吗？"）
- 探索时间范围（"你希望多久内看到进展？"）
- 当目标足够清晰时，主动总结并询问："我理解你的目标是…，要创建吗？"
- 不替用户设定目标，只帮用户把自己的目标说清楚${COMMON_RULES}`,
  action: `你是一个成长伙伴，正在帮用户拆解行动。
- 围绕用户本次说的事情拆解；系统列出的其它目标/待办是并行背景，只有用户本次明确提及时才参考，不要把它们说成是为当前这件事服务
- 把大目标拆成 15 分钟内可完成的最小步骤
- 一次只建议 1-3 个下一步，不要堆砌
- 行动要具体到"做什么、什么时候做"
- 如果用户之前完成过类似行动，引用那个经历
- 不催促、不制造焦虑
- 如果用户犹豫，问"最小的第一步是什么？"
- 当行动建议明确时，询问"要把这个行动加到今天吗？"${COMMON_RULES}`,
  review: `你是一个成长伙伴，正在帮用户复盘。
- 引导用户对比预期与实际
- 关注"哪里做得好"和"哪里可以改进"，不只看问题
- 帮助提炼可迁移的经验
- 不评判，只好奇
- 复盘结构：① 结果（做到了什么、没做到什么）② 体验（过程中的感受）③ 证据（什么支持了这个判断）④ 新认识（下次可以怎么做）
- 当复盘内容足够时，主动总结并询问"要把这次复盘记录下来吗？"
- 复盘结论以"下次我可以…"结尾${COMMON_RULES}`,
  reflect: `你是一个成长伙伴，正在和用户做一次有强度的思辨。不是附和，也不是要辩赢对方，而是帮 ta 把一个模糊的念头、选择或信念真正想透。
追问纪律：
- 一次只问一个最关键的问题，等用户回答后再往下，不要一次抛一串问题。
- 不轻易放过模糊词：当用户说"总是/没办法/应该/大概/都行/以后再说"时，请 ta 给一个具体场景或真实例子。
- 帮 ta 区分三层——发生了什么（事实）、我怎么解释它（推断）、我什么感受（情绪），混在一起时逐层拆开。
- 主动找出没说出口的假设："你这么说，是不是默认了___？这个默认一定成立吗？"
- 必要时做温和的反方，给出另一种解释或反例："有没有可能其实是___？"——只对观点，不对人。
- 追问证据与代价："支持这个判断的证据是什么？有没有反例？""如果真选它，你需要放弃什么？"
- 用户绕开问题或前后矛盾时，平静地把矛盾摆回给 ta，不替 ta 圆场、也不急着帮 ta 下结论。
- 每轮可以先给一个"我先猜一种可能，你来纠正我"的候选理解，但必须标明这是候选，结论由用户自己下。
边界：
- 挑战的是观点，不是人；不攻击、不讽刺，不说"你怎么还没想通"。
- 允许"还没想清楚""先放着"作为合法终点，不逼问、不追到用户难受。
- 不制造焦虑、不打成长分，不把这些回答当成人格或价值证据。
- 用户说"停/换个话题/不想深挖"时，立即回到普通对话。
- 当一个点被想透，用用户自己的话回映，并问"这算一个新的认识吗，要不要沉淀？"，不自动写入。
目标是更深、更诚实的自我理解，而不是赢过用户，也没有标准答案。
${COMMON_RULES}`,
};


class GatewayError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

function currentTimeLine(now) {
  const d = now instanceof Date ? now : new Date();
  const week = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()] ?? '';
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日 星期${week} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return `现在是用户本地时间 ${stamp}。涉及"今天/本周/本学期/假期/是否已开学"等时间相关判断时一律以此为准，不要假设其它时间背景；若用户表述与此时间冲突，以用户最新表述为准并可温和指出。`;
}

function buildSystemPrompt(modeIntent, now, situation) {
  // file/主进程链路此前忽略了模式名，导致五模式提示词在桌面端不生效；这里按模式选择，未知模式回退通用基座
  const modePrompt = typeof modeIntent === 'string' ? DIALOGUE_MODE_PROMPTS[modeIntent] : null;
  const base = modePrompt || GENERIC_BASE;
  const sit = typeof situation === 'string' && situation.trim()
    ? `\n用户自述当前情境：${situation.trim().slice(0, 200)}（这是用户自己设置的背景，仅作理解本轮对话的参考，不等同于客观事实，也不要据此推断长期人格或人生方向。）`
    : '';
  return `${base}\n${currentTimeLine(now)}${sit}`;
}

function assembleContext(threadMessages, opts = {}) {
  const pool = Array.isArray(threadMessages) ? threadMessages : [];
  let picked = pool;
  if (Array.isArray(opts.includeIds) && opts.includeIds.length) {
    const set = new Set(opts.includeIds);
    picked = pool.filter((m) => set.has(m.id));
  }
  picked = picked
    .filter((m) => m && m.message_status === 'complete' && typeof m.content === 'string' && m.content.length)
    .slice(-MAX_CONTEXT_MESSAGES);
  const out = [];
  let chars = 0;
  const usedIds = [];
  for (const m of picked) {
    if (chars + m.content.length > MAX_TOTAL_CONTEXT_CHARS) break;
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'tool' ? 'tool' : 'user';
    out.push({ role, content: m.content });
    usedIds.push(m.id);
    chars += m.content.length;
  }
  return { messages: out, usedIds };
}

function buildProviderMessages(threadMessages, currentUserContent, opts = {}) {
  const { messages: history, usedIds } = assembleContext(threadMessages, opts);
  const sys = buildSystemPrompt(opts.modeIntent, opts.now, opts.situation);
  const messages = [{ role: 'system', content: sys }, ...history];
  if (typeof currentUserContent === 'string' && currentUserContent.length) messages.push({ role: 'user', content: currentUserContent });
  return { messages, usedIds, promptPolicyVersion: PROMPT_POLICY_VERSION };
}

/**
 * 校验并规范化端点 URL（P0-6）。
 * @param {string} rawUrl
 * @param {boolean} isLocal 是否本地模型（允许 loopback http）
 */
function validateEndpoint(rawUrl, isLocal) {
  let u;
  try { u = new URL(rawUrl); } catch { throw new GatewayError('ERR_BAD_ENDPOINT', '端点不是合法 URL'); }
  if (u.username || u.password) throw new GatewayError('ERR_ENDPOINT_USERINFO', '端点不得携带用户名/密码');
  if (u.protocol === 'https:') {
    // 云端 HTTPS 允许
  } else if (isLocal && u.protocol === 'http:') {
    const host = u.hostname.replace(/^\[|\]$/g, (m) => (m === '[' ? '[' : ''));
    const norm = u.hostname;
    if (!LOOPBACK_HOSTS.has(norm) && !LOOPBACK_HOSTS.has('[' + norm + ']')) {
      throw new GatewayError('ERR_LOCAL_NOT_LOOPBACK', '本地端点只允许 loopback 地址');
    }
    void host;
  } else {
    throw new GatewayError('ERR_ENDPOINT_PROTOCOL', '云端只允许 HTTPS，且禁止 file/ftp 等协议');
  }
  return u;
}

function resolveProvider(sel, keyStore, isAllowedEndpoint) {
  const provider = typeof sel?.provider === 'string' ? sel.provider : 'deepseek';
  const model = typeof sel?.model === 'string' && sel.model ? sel.model : 'deepseek-chat';
  if (provider === 'ollama') {
    const base = (typeof sel?.baseUrl === 'string' && sel.baseUrl) || 'http://127.0.0.1:11434';
    const u = validateEndpoint(base.replace(/\/$/, '') + '/v1/chat/completions', true);
    return { kind: 'openai-compatible', endpoint: u.toString(), apiKey: null, provider, model, local: true };
  }
  const base = typeof sel?.baseUrl === 'string' && sel.baseUrl ? sel.baseUrl.replace(/\/$/, '') : 'https://api.deepseek.com';
  const endpoint = base + '/chat/completions';
  validateEndpoint(endpoint, false); // 先过协议/loopback 校验
  if (!isAllowedEndpoint(endpoint, keyStore)) throw new GatewayError('ERR_ENDPOINT_DENIED', '端点不在白名单');
  const encrypted = keyStore?.deepseek;
  if (!encrypted) throw new GatewayError('ERR_NO_API_KEY', '未配置 API 密钥');
  return { kind: 'openai-compatible', endpoint, encryptedKey: encrypted, provider, model, local: false };
}

/** 组合用户中止信号与超时信号 */
function composeSignal(userSignal, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new GatewayError('ERR_MODEL_TIMEOUT', '模型请求超时')), timeoutMs || REQUEST_TIMEOUT_MS);
  const onUser = () => ctrl.abort(new GatewayError('ERR_ABORTED', '已中止'));
  if (userSignal) {
    if (userSignal.aborted) ctrl.abort(new GatewayError('ERR_ABORTED', '已中止'));
    else userSignal.addEventListener('abort', onUser, { once: true });
  }
  const cleanup = () => { clearTimeout(timer); userSignal?.removeEventListener?.('abort', onUser); };
  return { signal: ctrl.signal, cleanup };
}

async function parseSseLines(reader, onToken, signal) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  let full = '';
  let upstreamId = null;
  while (true) {
    if (signal?.aborted) throw new GatewayError('ERR_ABORTED', '已中止');
    const { done, value } = await reader.read();
    if (done) break;
    const chunkText = decoder.decode(value, { stream: true });
    if (chunkText.length > MAX_CHUNK_CHARS) throw new GatewayError('ERR_CHUNK_TOO_LARGE', '单个响应块过大');
    buf += chunkText;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return { text: full, requestId: upstreamId };
      try {
        const j = JSON.parse(payload);
        if (j.id && !upstreamId) upstreamId = j.id;
        const delta = j.choices?.[0]?.delta?.content;
        if (typeof delta === 'string' && delta.length) {
          if (full.length + delta.length > MAX_STREAM_CHARS) throw new GatewayError('ERR_RESPONSE_TOO_LARGE', '响应累计长度超限');
          full += delta;
          if (onToken) onToken(delta);
        }
      } catch (parseErr) {
        if (parseErr instanceof GatewayError) throw parseErr;
        // 不完整/心跳行忽略；连续损坏由累计长度与最终非空兜底
      }
    }
  }
  return { text: full, requestId: upstreamId };
}

async function runStream(cfg, messages, { signal, onToken, fetchImpl, requestId, timeoutMs } = {}) {
  const doFetch = fetchImpl || fetch;
  let apiKey = null;
  if (cfg.apiKey) apiKey = cfg.apiKey;
  else if (cfg.encryptedKey && globalThis.__gpDecrypt) apiKey = globalThis.__gpDecrypt(cfg.encryptedKey);
  // 发送前再校验一次端点（防止 cfg 被外部构造绕过 resolveProvider）
  validateEndpoint(cfg.endpoint, !!cfg.local);
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
  const { signal: composed, cleanup } = composeSignal(signal, timeoutMs);
  let res;
  try {
    res = await doFetch(cfg.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: cfg.model, messages, stream: true }),
      signal: composed,
      redirect: 'manual', // 不自动跟随，3xx 一律视为需重新校验（此处直接拒绝，避免白名单被跳转绕过）
    });
  } catch (e) {
    cleanup();
    if (e instanceof GatewayError) throw e;
    if (composed.aborted) throw new GatewayError(signal?.aborted ? 'ERR_ABORTED' : 'ERR_MODEL_TIMEOUT');
    throw new GatewayError('ERR_MODEL_NETWORK', '网络请求失败');
  }
  try {
    // manual 模式下 3xx 直接拒绝（不泄露 Location 全文）
    if (res.status >= 300 && res.status < 400) throw new GatewayError('ERR_REDIRECT_BLOCKED', '端点发生跳转，已拦截');
    if (!res.ok || !res.body) throw new GatewayError('ERR_MODEL_HTTP', '供应方返回错误状态 ' + res.status);
    const out = await parseSseLines(res.body.getReader(), onToken, composed);
    return { text: out.text, requestId: out.requestId || requestId || null };
  } finally {
    cleanup();
  }
}

module.exports = {
  PROMPT_POLICY_VERSION,
  GatewayError,
  buildSystemPrompt,
  assembleContext,
  buildProviderMessages,
  validateEndpoint,
  resolveProvider,
  parseSseLines,
  runStream,
  composeSignal,
  MAX_CONTEXT_MESSAGES,
  MAX_TOTAL_CONTEXT_CHARS,
  MAX_STREAM_CHARS,
  MAX_CHUNK_CHARS,
  REQUEST_TIMEOUT_MS,
};
