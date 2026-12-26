'use strict';

/**
 * M5C 世界视野舱连接器（closeout 裁决 m04527：官方公开一手来源，免凭据）。
 *
 * 数据源（全部经 NetworkGateway，出站仅 export.arxiv.org 与 api.github.com）：
 * 1. GET {arxiv}/api/query?search_query=...&sortBy=submittedDate&sortOrder=descending
 *    → arXiv 官方 Atom API（研究信号，含 published 时间戳）
 * 2. GET {github}/search/repositories?q=topic:artificial-intelligence+created:>...&sort=stars
 *    → GitHub 官方公开搜索 API（技术项目趋势，含 created_at 时间戳）
 *
 * World Monitor 已按 closeout 降级为设计参照（其 Hosted API 受独立 EULA 管辖，
 * 匿名 wms_ 令牌路径退出产品）；本连接器不持有任何凭据、不缓存任何跨场景状态。
 *
 * 输出：WorldSignal[]（kernel WorldSignalSchema 形状，freshness_basis 一律 published_at）。
 * 原始响应只进内存，不写日志、不写 Receipt、不持久化。
 * 任一端点失败 → 稳定错误码 fail-closed，不产部分候选。
 */

const crypto = require('crypto');

const ARXIV_BASE_DEFAULT = 'https://export.arxiv.org';
const GITHUB_BASE_DEFAULT = 'https://api.github.com';
const ARXIV_QUERY = 'artificial intelligence'; // 固定主题「AI 与技术变化」的官方检索词
const GITHUB_TOPIC = 'artificial-intelligence';
const FRESHNESS_RANK = { fresh: 0, recent: 1, stale: 2 };

function sha16(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function clamp(text, max) {
  const raw = String(text ?? '');
  return raw.length > max ? raw.slice(0, max - 1) + '…' : raw;
}

function connectorError(code, detail) {
  const error = new Error(code);
  error.code = code;
  error.detail = detail;
  return error;
}

// closeout（第三轮 P0）：arXiv 官方使用条款要求"所有受控机器合计单连接、请求启动间隔≥3 秒"。
// 该约束必须机器化——进程级共享 RateGate（全窗口共用一个实例），不依赖调用方自律。
const ARXIV_MIN_INTERVAL_MS = 3000;

function abortedWhileQueuedError() {
  return connectorError('ERR_SCENE_NETWORK_ABORTED', 'arxiv request cancelled before send');
}

/**
 * 进程级 arXiv RateGate：
 * - 同一进程内所有窗口共享一个实例（模块级单例，见 getSharedArxivGate）；
 * - arXiv 请求同时最多一个（串行化）；
 * - 两次请求开始时间至少间隔 minIntervalMs（默认 3000ms）；
 * - 排队期间取消（signal abort）→ 直接拒绝，绝不发送请求；
 * - 失败不自动重试（调用方决定是否重进场景）。
 */
function createArxivRateGate({ minIntervalMs = ARXIV_MIN_INTERVAL_MS, nowMs = () => Date.now(), delayFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isFinite(minIntervalMs) || minIntervalMs < 0) {
    throw connectorError('ERR_PAYLOAD', 'invalid arxiv rate gate interval');
  }
  let lastStartMs = -Infinity;
  let tail = Promise.resolve();
  return {
    minIntervalMs,
    /**
     * @param {() => Promise<T>} task 实际请求任务
     * @param {AbortSignal} [signal] 场景取消信号（排队期间取消则不执行任务）
     * @template T
     */
    run(task, signal) {
      if (typeof task !== 'function') {
        return Promise.reject(connectorError('ERR_PAYLOAD', 'arxiv rate gate requires a task'));
      }
      const execute = async () => {
        if (signal && signal.aborted) throw abortedWhileQueuedError();
        for (;;) {
          const remainingMs = lastStartMs + minIntervalMs - nowMs();
          if (remainingMs <= 0) break;
          await delayFn(remainingMs);
          if (signal && signal.aborted) throw abortedWhileQueuedError(); // 排队期间取消：不发送
        }
        lastStartMs = nowMs();
        return task();
      };
      // 串行化但不传染：前一个失败不影响下一个的调度
      const result = tail.then(execute, execute);
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
  };
}

let sharedArxivGate = null;

/** 进程级共享实例：所有窗口的所有 Scene 共用（arXiv 条款按"合计"计量）。 */
function getSharedArxivGate() {
  if (!sharedArxivGate) {
    sharedArxivGate = createArxivRateGate();
  }
  return sharedArxivGate;
}

function toIsoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function decodeXmlEntities(text) {
  return String(text)
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&');
}

function collapseWhitespace(text) {
  return String(text).replace(/\s+/g, ' ').trim();
}

/** 极小 Atom 解析：只提取 entry 的 title/summary/published/id（arXiv 官方输出形状固定）。 */
function parseAtomEntries(xmlText) {
  const entries = [];
  const entryPattern = /<entry>([\s\S]*?)<\/entry>/g;
  let match;
  while ((match = entryPattern.exec(xmlText)) !== null) {
    const block = match[1];
    const pick = (tag) => {
      const found = block.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
      return found ? decodeXmlEntities(collapseWhitespace(found[1])) : '';
    };
    const idTag = block.match(/<id>([\s\S]*?)<\/id>/);
    const linkTag = block.match(/<link[^>]*rel="alternate"[^>]*href="([^"]+)"/);
    // arXiv Atom feed emits http:// links; canonicalize to https (officially supported)
    const rawUrl = (linkTag && linkTag[1]) || (idTag ? collapseWhitespace(idTag[1]) : '');
    const url = rawUrl.replace(/^http:\/\//i, 'https://');
    entries.push({
      title: pick('title'),
      summary: pick('summary'),
      published: pick('published'),
      url,
    });
  }
  return entries;
}

function freshnessOf(publishedAtIso, observedAtIso) {
  if (!publishedAtIso) return null; // 无发布时间 → 新鲜度不可判（调用方丢弃该条）
  const age = Date.parse(observedAtIso) - Date.parse(publishedAtIso);
  if (!Number.isFinite(age)) return null;
  const day = 24 * 3600 * 1000;
  if (age <= day) return 'fresh';
  if (age <= 7 * day) return 'recent';
  return 'stale';
}

/**
 * @param {object} options
 * @param {ReturnType<typeof import('./network-gateway').createNetworkGateway>} options.gateway
 * @param {string} [options.arxivBase] arXiv 官方 API 基址。
 * @param {string} [options.githubBase] GitHub 官方 API 基址。
 * @param {() => Date} [options.now] 注入时钟（测试确定性）。
 * @param {ReturnType<typeof createArxivRateGate>} [options.arxivGate] 进程级 arXiv RateGate（默认共享单例；测试可注入）。
 */
function createWorldConnector({ gateway, arxivBase = ARXIV_BASE_DEFAULT, githubBase = GITHUB_BASE_DEFAULT, now = () => new Date(), arxivGate = getSharedArxivGate() }) {
  if (!gateway || typeof gateway.request !== 'function') {
    throw new Error('ERR_PAYLOAD');
  }

  async function fetchText(url, { accept, headers, externalSignal }) {
    const response = await gateway.request({
      url,
      method: 'GET',
      headers,
      accept,
      signal: externalSignal,
    });
    return response.text;
  }

  async function readArxivSignals({ windowStartIso, maxPerSource, externalSignal }) {
    const path = `/api/query?search_query=${encodeURIComponent(`all:"${ARXIV_QUERY}"`)}&sortBy=submittedDate&sortOrder=descending&max_results=${maxPerSource}`;
    // closeout（第三轮 P0）：arXiv 请求必须过进程级 RateGate（单连接 + ≥3s 间隔 + 排队取消不发送）。
    const xmlText = await arxivGate.run(
      () => fetchText(`${arxivBase}${path}`, { accept: ['application/atom+xml'], externalSignal }),
      externalSignal,
    );
    const entries = parseAtomEntries(xmlText);
    return entries.map((entry) => ({
      title: entry.title,
      summary: entry.summary,
      published: entry.published,
      url: entry.url,
      path,
    }));
  }

  async function readGithubSignals({ windowStartIso, maxPerSource, externalSignal }) {
    const createdAfter = windowStartIso.slice(0, 10);
    const path = `/search/repositories?q=topic:${GITHUB_TOPIC}+created:%3E${createdAfter}&sort=stars&order=desc&per_page=${maxPerSource}`;
    const headers = {
      // GitHub 未认证请求允许读公开数据，但有总量与更严的 search 限额；
      // 403/429（含 Retry-After）时 gateway 非 2xx 一律抛错 → 整体 fail-closed，绝不重试/续打。
      'User-Agent': 'growth-partner-world-cabin',
      Accept: 'application/vnd.github+json',
    };
    const jsonText = await fetchText(`${githubBase}${path}`, { accept: ['application/json'], headers, externalSignal });
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw connectorError('ERR_SCENE_CONNECTOR_BAD_RESPONSE', 'github payload is not JSON');
    }
    const items = parsed && Array.isArray(parsed.items) ? parsed.items : [];
    return items.map((repo) => ({
      fullName: repo && repo.full_name,
      description: repo && repo.description,
      language: repo && repo.language,
      stars: repo && repo.stargazers_count,
      createdAt: repo && repo.created_at,
      url: repo && repo.html_url,
      path,
    }));
  }

  /**
   * 读取一次世界信号（≤maxItems 条；时间窗做客户端新鲜度过滤）。
   * @param {object} req
   * @param {string} req.topic 固定主题（WORLD_TOPIC）。
   * @param {'24h'|'7d'} req.timeWindow
   * @param {number} req.maxItems 读取上限（≤20）。
   * @param {AbortSignal} [req.signal] 场景取消信号。
   * @returns {Promise<{signals: Array, endpoints: string[], provider: string, item_count: number, observed_at: string}>}
   */
  async function readSignals(req) {
    const topic = String((req && req.topic) || '').slice(0, 60);
    const timeWindow = (req && req.timeWindow) === '7d' ? '7d' : '24h';
    const maxItems = Math.max(1, Math.min(20, Number((req && req.maxItems) || 20)));
    const externalSignal = req && req.signal;
    const observedAt = now().toISOString();
    const windowStartMs = Date.parse(observedAt) - (timeWindow === '24h' ? 1 : 7) * 24 * 3600 * 1000;
    const windowStartIso = new Date(windowStartMs).toISOString();
    const endpoints = [];
    const maxPerSource = Math.max(1, Math.min(10, maxItems));

    const arxivEntries = await readArxivSignals({ windowStartIso, maxPerSource, externalSignal });
    const githubRepos = await readGithubSignals({ windowStartIso, maxPerSource, externalSignal });
    endpoints.push('/api/query', '/search/repositories');

    const signals = [];
    for (const entry of arxivEntries) {
      const publishedIso = toIsoOrNull(entry.published);
      if (!entry.url || !publishedIso) continue; // 无出处/无发布时间不采（closeout P1-2）
      signals.push({
        version: 'gp-world-signal-v1',
        signal_id: 'ws-' + sha16(`arxiv|${entry.url}`),
        topic,
        title: clamp(entry.title, 200),
        summary_or_excerpt: clamp(entry.summary, 2000),
        provider: 'arxiv',
        original_source_url: entry.url,
        published_at: publishedIso,
        observed_at: observedAt,
        freshness_state: 'fresh',
        freshness_basis: 'published_at',
        source_kind: 'research',
        statement_kind: 'factual_report',
      });
    }

    for (const repo of githubRepos) {
      const publishedIso = toIsoOrNull(repo.createdAt);
      if (!repo.url || !publishedIso) continue; // 无出处/无发布时间不采（closeout P1-2）
      const detail = [repo.language ? String(repo.language) : null, Number.isFinite(repo.stars) ? `★${repo.stars}` : null]
        .filter(Boolean)
        .join(' · ');
      signals.push({
        version: 'gp-world-signal-v1',
        signal_id: 'ws-' + sha16(`github|${repo.url}`),
        topic,
        title: clamp(repo.fullName, 200),
        summary_or_excerpt: clamp([repo.description, detail].filter(Boolean).join(' — '), 2000),
        provider: 'github',
        original_source_url: repo.url,
        published_at: publishedIso,
        observed_at: observedAt,
        freshness_state: 'fresh',
        freshness_basis: 'published_at',
        source_kind: 'official',
        statement_kind: 'factual_report',
      });
    }

    // 规范化后统一计算新鲜度 + 时间窗过滤（24h=仅 fresh；7d=fresh+recent；stale/不可判一律不展示）
    const allowedFreshness = timeWindow === '24h' ? ['fresh'] : ['fresh', 'recent'];
    const filtered = [];
    for (const signal of signals) {
      const freshness = freshnessOf(signal.published_at, observedAt);
      if (!freshness || !allowedFreshness.includes(freshness)) continue; // 不可判或窗外 → 丢弃
      signal.freshness_state = freshness;
      filtered.push(signal);
    }

    // 去重（确定性）+ 稳定排序（新鲜度 → provider → signal_id）
    const byId = new Map();
    for (const signal of filtered) {
      if (!byId.has(signal.signal_id)) byId.set(signal.signal_id, signal);
    }
    const deduped = [...byId.values()].sort((a, b) => {
      const rank = FRESHNESS_RANK[a.freshness_state] - FRESHNESS_RANK[b.freshness_state];
      if (rank !== 0) return rank;
      if (a.provider !== b.provider) return a.provider < b.provider ? -1 : 1;
      return a.signal_id < b.signal_id ? -1 : 1;
    });
    const limited = deduped.slice(0, maxItems);

    return {
      provider: 'arxiv+github',
      signals: limited,
      endpoints,
      item_count: limited.length,
      observed_at: observedAt,
    };
  }

  return { readSignals, arxivBase, githubBase };
}

module.exports = {
  createWorldConnector,
  createArxivRateGate,
  getSharedArxivGate,
  ARXIV_QUERY,
  ARXIV_MIN_INTERVAL_MS,
};
