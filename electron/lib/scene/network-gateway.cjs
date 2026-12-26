'use strict';

/**
 * M5C NetworkGateway（仅主进程可用的出站网关）。
 *
 * 边界（开工卡 m03195 §5）：
 * - 仅 HTTPS；目标域名必须在能力 Manifest 的显式 allowlist 内（登记与请求同归一化）。
 * - 不跟随重定向：任何 3xx 一律 fail-closed，跨域重定向无法借道。
 * - 连接/总超时用 AbortSignal.timeout（不在场景层自造计时器）；外部取消经 AbortSignal.any 联动。
 * - 响应字节上限：流式读取，超限立即中止并 fail-closed。
 * - Content-Type 必须匹配预期前缀。
 * - 原始响应只进内存：不写日志、不写 Receipt、不持久化。
 * - renderer 永远拿不到本模块（只能走主进程场景命令）。
 */

const ALLOWED_PROTOCOL = 'https:';

/** 与 kernel capability-registry 相同的域名归一化（本地副本，避免 renderer 侧引入 zod）。 */
function normalizeDomain(raw) {
  const domain = String(raw).trim().toLowerCase().replace(/\.$/, '');
  if (domain.length === 0 || domain.length > 253) {
    throw new Error('ERR_PAYLOAD');
  }
  if (!/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$/.test(domain)) {
    throw new Error('ERR_PAYLOAD');
  }
  return domain;
}

function networkError(code, detail) {
  const error = new Error(code);
  error.code = code;
  if (detail !== undefined) {
    error.detail = detail;
  }
  return error;
}

/**
 * @param {object} options
 * @param {(url: string, init: {method: string, redirect: 'manual', signal: AbortSignal, headers: Record<string,string>}) => Promise<any>} options.fetchImpl
 *   生产传 Electron net.fetch（Chromium 栈，走系统代理）；测试注入确定性 double。
 * @param {string[]} options.allowedDomains 出站域名白名单（Manifest 登记值）。
 * @param {number} [options.timeoutMs] 单请求总超时（默认 25s，与官方 CLI 一致）。
 * @param {number} [options.maxBytes] 响应字节上限（默认 8MB）。
 */
function createNetworkGateway({ fetchImpl, allowedDomains, timeoutMs = 25000, maxBytes = 8 * 1024 * 1024 }) {
  if (typeof fetchImpl !== 'function') {
    throw new Error('ERR_PAYLOAD');
  }
  const allowed = new Set(
    (Array.isArray(allowedDomains) ? allowedDomains : []).map((d) => normalizeDomain(d)),
  );
  if (allowed.size === 0) {
    // 没有显式白名单的网关不允许出站（fail-closed）。
    throw new Error('ERR_PAYLOAD');
  }

  /**
   * 执行一次受控请求（GET/POST；POST 仅用于官方会话铸造协议）。
   * @param {object} req
   * @param {string} req.url 绝对 HTTPS URL。
   * @param {'GET'|'POST'} [req.method]
   * @param {string} [req.body] JSON 文本（仅 POST）。
   * @param {Record<string,string>} [req.headers] 附加头（如官方会话令牌；不落日志）。
   * @param {string[]} [req.accept] 允许的 Content-Type 前缀（如 ['application/json']）。
   * @param {AbortSignal} [req.signal] 外部取消信号（场景取消时联动 abort）。
   * @param {number} [req.timeoutMs] 覆盖默认超时。
   * @param {number} [req.maxBytes] 覆盖默认字节上限。
   * @returns {Promise<{status:number, contentType:string, bytes:number, text:string, url:string}>}
   */
  async function request(req) {
    const input = req || {};
    const method = input.method === 'POST' ? 'POST' : 'GET';
    let parsed;
    try {
      parsed = new URL(String(input.url || ''));
    } catch {
      throw networkError('ERR_SCENE_NETWORK_URL');
    }
    if (parsed.protocol !== ALLOWED_PROTOCOL) {
      throw networkError('ERR_SCENE_NETWORK_URL', 'https only');
    }
    let host;
    try {
      host = normalizeDomain(parsed.hostname);
    } catch {
      throw networkError('ERR_SCENE_NETWORK_URL', 'bad hostname');
    }
    if (!allowed.has(host)) {
      throw networkError('ERR_SCENE_NETWORK_DOMAIN', 'hostname outside capability allowlist');
    }
    const effectiveTimeout = Number.isFinite(input.timeoutMs) && input.timeoutMs > 0 ? input.timeoutMs : timeoutMs;
    const effectiveMaxBytes = Number.isFinite(input.maxBytes) && input.maxBytes > 0 ? input.maxBytes : maxBytes;
    const signals = [AbortSignal.timeout(effectiveTimeout)];
    if (input.signal) {
      signals.push(input.signal);
    }
    const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0];
    const headers = { accept: 'application/json, text/*;q=0.8' };
    if (input.headers) {
      for (const [name, value] of Object.entries(input.headers)) {
        headers[name] = String(value);
      }
    }
    if (method === 'POST') {
      headers['content-type'] = 'application/json';
    }
    let response;
    try {
      response = await fetchImpl(parsed.toString(), {
        method,
        redirect: 'manual',
        signal,
        headers,
        body: method === 'POST' ? String(input.body ?? '{}') : undefined,
      });
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
        throw networkError('ERR_SCENE_NETWORK_TIMEOUT');
      }
      throw networkError('ERR_SCENE_NETWORK_UNREACHABLE');
    }
    const status = Number(response && response.status);
    if (status >= 300 && status < 400) {
      throw networkError('ERR_SCENE_NETWORK_REDIRECT', 'redirects are disabled');
    }
    if (status < 200 || status > 299) {
      throw networkError('ERR_SCENE_NETWORK_STATUS', `http ${status}`);
    }
    const contentType = String((response && response.headers && response.headers.get('content-type')) || '');
    const accept = Array.isArray(input.accept) && input.accept.length > 0 ? input.accept : ['application/json'];
    if (!accept.some((prefix) => contentType.toLowerCase().startsWith(prefix.toLowerCase()))) {
      throw networkError('ERR_SCENE_NETWORK_CONTENT_TYPE', contentType.slice(0, 80) || 'missing');
    }
    // 流式读取 + 字节上限：超限立即 abort，不把超限响应完整读进内存。
    const chunks = [];
    let received = 0;
    const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
    if (!reader) {
      const buffer = await response.arrayBuffer();
      if (buffer.byteLength > effectiveMaxBytes) {
        throw networkError('ERR_SCENE_NETWORK_TOO_LARGE', `${buffer.byteLength} > ${effectiveMaxBytes}`);
      }
      chunks.push(new Uint8Array(buffer));
      received = buffer.byteLength;
    } else {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        received += value.byteLength;
        if (received > effectiveMaxBytes) {
          try {
            await reader.cancel();
          } catch {
            // 中止读流即可；不吞请求级异常。
          }
          throw networkError('ERR_SCENE_NETWORK_TOO_LARGE', `${received} > ${effectiveMaxBytes}`);
        }
      }
    }
    const merged = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return {
      status,
      contentType,
      bytes: received,
      text: Buffer.from(merged).toString('utf8'),
      url: parsed.toString(),
    };
  }

  return { request, allowedDomains: [...allowed] };
}

module.exports = { createNetworkGateway, normalizeDomain };
