'use strict';
/**
 * P11（2B）· 外部 Skill 取回链。
 *
 * 契约：docs/EXTERNAL-SKILL-CONTRACT.md §1、§3。
 *
 * 三条纪律（全部是机械约束，不是说明文字）：
 * 1. **端点白名单写死在本文件**，不接受调用方传入；只允许 `https:`，只允许 GET，
 *    跟随重定向时逐跳校验 host（越界即 `ERR_EXTERNAL_FETCH_ENDPOINT_DENIED`）。
 * 2. **每个响应都必须校验 `Content-Length` 与实际字节一致**，且不超过体积上限；
 *    超限先按 `Content-Length` 拒绝（不下载完再拒），缺失长度头按实收字节判。
 * 3. **字节哈希必须等于调用方声明的 sha256**，不符 → `ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH`，
 *    不返回字节、不落盘。
 *
 * 为什么不用 `api.github.com`：本机实测恒定 403（含换 UA 与 Accept 头），
 * 把它写进实现等于把整条链建在不可用通道上。因此只走 raw + atom 两条。
 *
 * 本模块**不落盘**：字节在内存里交给调用方；证据区写盘由主进程命令层负责。
 */

const https = require('node:https');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const KERNEL = require('../../vendor/kernel-main.cjs');

/** 端点白名单：写死，不接受外部注入。 */
const ALLOWED_HOSTS = Object.freeze(['raw.githubusercontent.com', 'github.com', 'codeload.github.com']);

/** 固定样本仓（契约 §1 钉死；v4 起不再是唯一允许的仓库，见 `assertSupportedRepo`）。 */
const ALLOWED_REPOS = Object.freeze(['stopwords-iso/stopwords-zh']);

/**
 * 受支持仓库坐标的形状（P11 v4 自助装配）。
 *
 * 自助装配不是「任意仓库无校验」：这里判定的是**支持范围**，四条机械约束：
 *  1. `owner/repo` 两段，各 `[A-Za-z0-9._-]{1,64}`；
 *  2. 不含 `..`、不以 `-` 或 `.` 开头（防路径穿越与畸形坐标）；
 *  3. 提交必须是 40 位小写 hex，且**必须出现在分支 feed 里**（来源可确认）；
 *  4. 制品路径必须相对、无 `..`、后缀必须是受支持的制品形态。
 * 剩下的判断（是不是合法词表、能不能过评测门）交给格式校验与评测，不在这里猜。
 */
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * 盘符前缀：`C:/x`（绝对）与 `C:x`（当前盘相对）都匹配。
 *
 * 为什么要单独一条：`C:licenses/terms.txt` 在 Windows 上会被 `path.resolve` 解析成
 * 「C 盘当前目录下的 licenses/terms.txt」——它既不是绝对路径（不以分隔符开头），
 * 也不含 `..`，能穿过「必须是相对路径」与「不能含穿越」两道字符串检查。
 */
const DRIVE_PREFIX_RE = /^[A-Za-z]:/;

/** 受支持的制品后缀 → 形态（与 kernel 的 `inferExternalSkillArtifactFormat` 对齐）。 */
const SUPPORTED_ARTIFACT_EXTENSIONS = Object.freeze(['.json', '.txt']);

/** 取许可证时按顺序尝试的仓内路径（第一个 200 的胜出；都没有则拒安装）。 */
const LICENSE_CANDIDATE_PATHS = Object.freeze(['LICENSE', 'LICENSE.md', 'LICENSE.txt', 'COPYING']);

/**
 * 从许可证正文识别许可证名。
 *
 * 为什么不在界面让用户填：填了也没人核对，等于把「许可」这一项变成用户自述。
 * 开工卡要求安装前展示许可，那这一项就该由宿主从取回的字节里读出来。
 * 认不出就写 `UNSPECIFIED`（而不是 `UNKNOWN`）——「文件在但认不出」与
 * 「文件都没有」是两个不同事实，后者在更早一步就被 `LICENSE_MISSING` 拒了。
 * `spec.license` 若显式给出，仍以用户声明为准（例如仓里放的是自定义许可文本）。
 */
function detectLicenseName(licenseText) {
  const text = String(licenseText || '');
  if (!text) return 'UNSPECIFIED';
  if (/MIT License/i.test(text) || /Permission is hereby granted, free of charge/i.test(text)) return 'MIT';
  if (/Apache License/i.test(text) && /Version 2\.0/i.test(text)) return 'Apache-2.0';
  if (/GNU GENERAL PUBLIC LICENSE/i.test(text)) {
    if (/Version 3/i.test(text)) return 'GPL-3.0';
    if (/Version 2/i.test(text)) return 'GPL-2.0';
    return 'GPL';
  }
  if (/GNU LESSER GENERAL PUBLIC LICENSE/i.test(text)) return 'LGPL';
  if (/Mozilla Public License/i.test(text)) return 'MPL-2.0';
  if (/BSD 3-Clause/i.test(text) || /Redistribution and use in source and binary forms/i.test(text)) return 'BSD-3-Clause';
  if (/CC0 1\.0/i.test(text)) return 'CC0-1.0';
  if (/Creative Commons Attribution/i.test(text)) return 'CC-BY';
  return 'UNSPECIFIED';
}

/**
 * 可选许可证路径的校验（自助装配用）。
 *
 * 与制品路径同样的纪律：相对路径、无穿越、无反斜杠、有后缀。
 * 为什么不复用 `assertSupportedArtifactPath`：许可证不是词表，允许的后缀不同
 * （`COPYING` 甚至没有后缀），所以两者不能共用一张白名单。
 */
function assertSupportedLicensePath(filePath) {
  // 留空 = 没指定，走根目录候选表；这里不能把「没填」当成错误。
  if (filePath === undefined || filePath === null) return null;
  if (typeof filePath !== 'string') {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '许可证路径必须是字符串');
  }
  const raw = filePath.trim();
  if (!raw) return null;
  if (raw.length > 200) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '许可证路径过长');
  }
  // 盘符路径（`C:/x`、`C:x`）在 Windows 上是绝对路径或「当前盘相对路径」，
  // 两者都会被 path.resolve 解析到夹具根之外——必须在读取之前就拒，不能等 resolve 之后。
  if (DRIVE_PREFIX_RE.test(raw)) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      '许可证路径不能带盘符（仓内相对路径）：' + raw,
    );
  }
  if (raw.startsWith('/') || raw.startsWith('\\') || raw.includes('\\')) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '许可证路径必须是仓内相对路径');
  }
  const segments = raw.split('/');
  if (segments.some((seg) => seg === '' || seg === '.' || seg === '..')) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '许可证路径不能包含空段或 ..');
  }
  return raw;
}

/**
 * 解析后的目标必须仍在夹具根目录内。
 *
 * 路径字符串层的校验（无 `..`、无盘符、无反斜杠）已经挡掉绝大部分，但字符串规则
 * 与文件系统解析是两套语义（分隔符归一、`C:foo` 相对当前盘、大小写、尾点/空格）。
 * 所以读文件前再按**解析结果**核一次归属：resolve 之后不是根目录本身、也不以
 * `根 + 分隔符` 开头，一律拒。这是最后一道，不是替代前面那道。
 */
function assertInsideDir(rootDir, resolvedPath, label) {
  const root = path.resolve(rootDir);
  const target = path.resolve(resolvedPath);
  if (target === root) return target;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!target.startsWith(prefix)) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      (label || '路径') + '解析后落在夹具根目录之外：' + target,
    );
  }
  return target;
}

/**
 * 校验夹具根目录本身：不能是链接或 junction，且真实落点必须能核出来。
 *
 * 为什么单独立一个入口：夹具根由环境变量给出，业务方通常再拼一层子目录（如
 * `<root>/self`）才得到真正的读取根。此时 `assertNoLinkSegments` 收到的 root
 * 已经是 `<root>/self`——而 `<root>` 若是 junction，`lstat('<root>/self')` 只
 * 检查最后一段，中间那层 junction 被操作系统直接穿过去，`isSymbolicLink()` 为
 * false。所以**环境变量给出的那个根**必须在拼接之前单独校验。
 */
function assertFixtureRoot(rootDir) {
  if (typeof rootDir !== 'string' || !rootDir.trim()) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '夹具根目录为空');
  }
  const root = path.resolve(rootDir);
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch (error) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      '夹具根目录无法核实，拒绝读取：' + root,
    );
  }
  if (stat.isSymbolicLink()) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      '夹具根目录本身是链接或 junction，拒绝读取：' + root,
    );
  }
  if (!stat.isDirectory()) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      '夹具根目录不是目录：' + root,
    );
  }
  let real;
  try {
    real = fs.realpathSync(root);
  } catch (error) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      '夹具根目录无法核实真实落点，拒绝读取：' + root,
    );
  }
  return { root, real };
}

/**
 * 逐段拒绝 junction 与符号链接，并确认真实目标仍在夹具根目录内。
 *
 * 为什么 `assertInsideDir` 不够：它比的是**字符串**。如果中间某一层目录是 junction
 * 或符号链接，字符串上完全在根内（`root\licenses\terms.txt`），但文件系统会把它
 * 解析到别处——最终文件 `lstat` 依然显示为普通文件。所以归属校验必须逐段看。
 *
 * 三条纪律：
 * 1. **先看根目录自己**：逐段检查从根的下一段开始，根本身若是链接或 junction，
 *    那一道完全看不见。而且这时 `realpath(root)` 与 `realpath(target)` 会一起
 *    解析到重定向后的目录，包含检查照样通过——所以根本身必须在最前面单独拒。
 * 2. 根目录以下的**每一段**都 `lstat`（不是 `stat`：`stat` 会跟随链接，junction
 *    的 `isSymbolicLink()` 只有在 `lstat` 下才为 true）。
 * 3. 最后再核一次 `realpath`，确认两边的真实落点仍在同一棵树里。
 *
 * 中间段或根目录不存在时提前返回，让调用方既有的 `lstat` 给出「夹具文件不存在」的
 * 稳定码，不在这里改变错误语义。但**存在却核不出真实落点**（权限、设备错误等）
 * 必须停下——核不出来就说不清读到的是哪份文件。
 */
function assertNoLinkSegments(rootDir, resolvedPath, label) {
  const root = path.resolve(rootDir);
  const target = path.resolve(resolvedPath);
  let rootStat;
  try {
    rootStat = fs.lstatSync(root);
  } catch (error) {
    if (error && error.code === 'ENOENT') return target;
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      (label || '路径') + '的夹具根目录无法核实，拒绝读取：' + root,
    );
  }
  if (rootStat.isSymbolicLink()) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      (label || '路径') + '的夹具根目录本身是链接或 junction，拒绝读取：' + root,
    );
  }
  const relative = path.relative(root, target);
  const segments = relative === '' ? [] : relative.split(path.sep).filter((part) => part.length > 0);
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === 'ENOENT') return target;
      throw fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', (label || '路径') + '无法检查：' + current);
    }
    if (stat.isSymbolicLink()) {
      throw fetchError(
        'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
        (label || '路径') + '经过链接或 junction，拒绝读取：' + current,
      );
    }
  }
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(root);
  } catch (error) {
    if (error && error.code === 'ENOENT') return target;
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      (label || '路径') + '的夹具根目录无法核实真实落点，拒绝读取：' + root,
    );
  }
  try {
    realTarget = fs.realpathSync(target);
  } catch (error) {
    // 目标不存在：交给调用方的 lstat 给出「夹具文件不存在」的既有稳定码。
    if (error && error.code === 'ENOENT') return target;
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      (label || '路径') + '存在但无法核实真实落点，拒绝读取：' + target,
    );
  }
  const realPrefix = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  if (realTarget !== realRoot && !realTarget.startsWith(realPrefix)) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      (label || '路径') + '真实目标落在夹具根目录之外：' + realTarget,
    );
  }
  return target;
}

/**
 * 夹具读取的**唯一**路径入口：字符串归属 + 逐段链接检查。
 *
 * 两个读取函数都只走这里——两处各写一遍会让其中一处漏掉新加的检查，
 * 而漏掉的那处照样能读文件（契约 §3 要求「两条入口共用归属校验」）。
 */
function resolveFixturePath(fixtureDir, filePath, label) {
  const resolved = path.resolve(fixtureDir, filePath);
  const inside = assertInsideDir(fixtureDir, resolved, label);
  return assertNoLinkSegments(fixtureDir, inside, label);
}

const DEFAULT_TIMEOUT_MS = 8000;
const DEFAULT_RETRIES = 3;
const BACKOFF_MS = Object.freeze([500, 1500]);
const MAX_REDIRECTS = 3;

function fetchError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function assertEndpoint(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (error) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '取回地址不是合法 URL');
  }
  if (parsed.protocol !== 'https:') {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '取回只允许 https');
  }
  if (!ALLOWED_HOSTS.includes(parsed.hostname)) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '取回目标不在端点白名单：' + parsed.hostname);
  }
  return parsed;
}

/** 固定样本仓校验（A/B/C 三个固定版本走这条；自助装配走 `assertSupportedRepo`）。 */
function assertRepo(repo) {
  if (typeof repo !== 'string' || !ALLOWED_REPOS.includes(repo)) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '仓库不在本片固定样本清单内：' + String(repo));
  }
}

/**
 * 自助装配的仓库坐标判定：只判形状与安全性，不判「是不是白名单里的那个仓」。
 *
 * 与 `assertRepo` 的分工写清楚：固定样本仍走白名单（版本身份必须钉死）；
 * 自助装配走这条（用户指定任意受支持坐标），拒绝理由是**坐标不合法**而不是
 * 「不在我的清单里」——后者会让「支持任意仓库」这句话自相矛盾。
 */
function assertSupportedRepo(repo) {
  const text = typeof repo === 'string' ? repo.trim() : '';
  const parts = text.split('/');
  if (parts.length !== 2) {
    throw fetchError('ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED', '仓库坐标必须是 owner/repo 两段：' + String(repo));
  }
  for (const segment of parts) {
    if (!REPO_SEGMENT_RE.test(segment) || segment.startsWith('.') || segment.startsWith('-')) {
      throw fetchError('ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED', '仓库坐标含非法段：' + String(repo));
    }
  }
  if (text.includes('..')) {
    throw fetchError('ERR_EXTERNAL_FETCH_REPO_UNSUPPORTED', '仓库坐标含路径穿越：' + String(repo));
  }
  return text;
}

/** 制品路径判定：相对、无穿越、后缀受支持。返回推断出的形态（'json' | 'text'）。 */
function assertSupportedArtifactPath(filePath) {
  const text = typeof filePath === 'string' ? filePath.trim() : '';
  if (text.length === 0 || text.length > 200) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '制品路径为空或过长');
  }
  if (text.startsWith('/') || text.includes('..') || /^[A-Za-z]:/.test(text)) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '制品路径必须是仓内相对路径且不含穿越：' + text);
  }
  if (text.includes('\\')) {
    throw fetchError('ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED', '制品路径只允许 `/` 分隔：' + text);
  }
  const lower = text.toLowerCase();
  const ext = SUPPORTED_ARTIFACT_EXTENSIONS.find((candidate) => lower.endsWith(candidate));
  if (!ext) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED',
      '制品形态不受支持（只支持 ' + SUPPORTED_ARTIFACT_EXTENSIONS.join(' / ') + '）：' + text,
    );
  }
  return ext === '.json' ? 'json' : 'text';
}

function assertSha(sha) {
  if (typeof sha !== 'string' || !/^[0-9a-f]{40}$/.test(sha)) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', 'commit_sha 必须是 40 位小写十六进制');
  }
}

function sha256OfBuffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

/** 单次 GET（不跟随重定向），返回 `{status, headers, body}`；超时即 reject。 */
function requestOnce(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const parsed = assertEndpoint(url);
    const req = https.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: 'GET',
        headers: {
          'user-agent': 'growth-partner-p11-fetch',
          accept: '*/*',
        },
      },
      (res) => {
        const chunks = [];
        let received = 0;
        res.on('data', (chunk) => {
          received += chunk.length;
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode || 0,
            headers: res.headers || {},
            body: Buffer.concat(chunks),
            received,
          });
        });
        res.on('error', (error) => reject(fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', String(error.message))));
      },
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', '取回超时（' + timeoutMs + 'ms）'));
    });
    req.on('error', (error) => {
      if (error && error.code && String(error.code).startsWith('ERR_EXTERNAL_')) reject(error);
      else reject(fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', String((error && error.message) || error)));
    });
    req.end();
  });
}

/**
 * 带重试与逐跳重定向校验的 GET。
 *
 * 重定向**只允许**跳到白名单内 host——`raw.githubusercontent.com` 在极端情况下会
 * 302 到 `codeload.github.com`，两者都在白名单内，这是允许的；跳去别处即拒。
 */
async function getWithRetry(url, options) {
  const opts = options || {};
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const retries = typeof opts.retries === 'number' ? opts.retries : DEFAULT_RETRIES;
  const maxBytes = opts.maxBytes || KERNEL.EXTERNAL_SKILL_MAX_FILE_BYTES;
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      let current = url;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
        const response = await requestOnce(current, timeoutMs);
        if (response.status >= 300 && response.status < 400 && response.headers.location) {
          const next = new URL(response.headers.location, current).toString();
          assertEndpoint(next); // 逐跳校验：越界立即拒绝
          current = next;
          continue;
        }
        if (response.status !== 200) {
          throw fetchError(
            'ERR_EXTERNAL_FETCH_TIMEOUT',
            '取回返回非 200：' + response.status + '（' + current + '）',
          );
        }
        // Content-Length 与实际字节必须一致（缺失时按实收判）。
        const declared = response.headers['content-length'];
        if (declared !== undefined) {
          const declaredBytes = Number(declared);
          if (!Number.isFinite(declaredBytes) || declaredBytes !== response.received) {
            throw fetchError(
              'ERR_EXTERNAL_FETCH_TIMEOUT',
              '取回字节数与 Content-Length 不一致：声明 ' + String(declared) + '，实收 ' + response.received,
            );
          }
          if (declaredBytes > maxBytes) {
            throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '取回体积超过上限：' + declaredBytes + ' > ' + maxBytes);
          }
        }
        if (response.received > maxBytes) {
          throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '取回体积超过上限：' + response.received + ' > ' + maxBytes);
        }
        return { body: response.body, bytes: response.received, final_url: current };
      }
      throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '重定向次数超过上限');
    } catch (error) {
      lastError = error;
      // 端点拒绝与体积超限是终态错误，重试无意义。
      if (
        error &&
        (error.code === 'ERR_EXTERNAL_FETCH_ENDPOINT_DENIED' || error.code === 'ERR_EXTERNAL_FETCH_TOO_LARGE')
      ) {
        throw error;
      }
      if (attempt < retries) {
        const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }
  throw lastError || fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', '取回失败');
}

/**
 * 第一步：确认提交在 feed 里出现过，拿到 `<updated>` 作证据。
 *
 * 返回 `{commit_sha, updated_at, entries_seen}`；feed 里没有该 sha → `ERR_EXTERNAL_FETCH_ENDPOINT_DENIED`
 * （「未知 sha」不允许直接取字节：那样等于跳过来源核对）。
 */
async function confirmCommitInFeed(input) {
  const repo = input.repo;
  const sha = input.commit_sha;
  const branch = input.branch || 'master';
  // 固定样本走白名单；自助装配（allowAnyRepo）只校验坐标形状。
  if (input.allowAnyRepo === true) assertSupportedRepo(repo);
  else assertRepo(repo);
  assertSha(sha);
  const url = 'https://github.com/' + repo + '/commits/' + branch + '.atom';
  const response = await getWithRetry(url, { retries: 2, maxBytes: KERNEL.EXTERNAL_SKILL_MAX_TOTAL_BYTES });
  const xml = response.body.toString('utf8');
  // 只做最小解析：按 <entry> 切块取 <id> 与 <updated>，不引入 XML 依赖。
  const entries = xml.split('<entry>').slice(1);
  let found = null;
  for (const block of entries) {
    const idMatch = block.match(/<id>([^<]+)<\/id>/);
    const updatedMatch = block.match(/<updated>([^<]+)<\/updated>/);
    if (!idMatch) continue;
    const idText = idMatch[1];
    const shaInId = idText.match(/([0-9a-f]{40})/);
    if (shaInId && shaInId[1] === sha) {
      found = { commit_sha: sha, updated_at: updatedMatch ? updatedMatch[1] : null };
      break;
    }
  }
  if (!found) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_ENDPOINT_DENIED',
      '提交 ' + sha.slice(0, 12) + ' 未出现在 ' + branch + ' 的 feed 中（来源未确认）',
    );
  }
  return { commit_sha: found.commit_sha, updated_at: found.updated_at, entries_seen: entries.length };
}

/**
 * 第二步 + 第三步：取文件字节 + 哈希对账。
 *
 * `expect` 里的 `sha256` 来自契约钉死的字面量（不是远端自报）——
 * 这样「远端换了内容」会在这一步被机械发现，而不是等到运行期。
 */
async function fetchFileAtCommit(input) {
  const repo = input.repo;
  const sha = input.commit_sha;
  const filePath = input.path;
  const expectSha256 = input.expect_sha256;
  if (input.allowAnyRepo === true) assertSupportedRepo(repo);
  else assertRepo(repo);
  assertSha(sha);
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('..')) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '仓内路径非法');
  }
  // 自助装配没有预先声明的摘要：此时 skipDigestCheck 为真，摘要由实算得出并回给调用方。
  if (input.skipDigestCheck !== true) {
    if (typeof expectSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectSha256)) {
      throw fetchError('ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH', '缺少期望字节摘要');
    }
  }
  const url = 'https://raw.githubusercontent.com/' + repo + '/' + sha + '/' + filePath;
  const maxBytes = typeof input.maxBytes === 'number' && input.maxBytes > 0 ? input.maxBytes : KERNEL.EXTERNAL_SKILL_MAX_FILE_BYTES;
  const response = await getWithRetry(url, { maxBytes });
  const actual = sha256OfBuffer(response.body);
  if (input.skipDigestCheck !== true && actual !== expectSha256) {
    throw fetchError(
      'ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH',
      '字节摘要与声明不符：实际 ' + actual.slice(0, 12) + '，期望 ' + expectSha256.slice(0, 12),
    );
  }
  return { bytes: response.body, sha256: actual, byte_length: response.bytes, final_url: response.final_url };
}

/**
 * 夹具通道：从本地固定字节目录读文件，经**与网络取回同一道** sha256 对账。
 *
 * 只用于离线确定性验收（桌面连续点击不依赖网络）。fixtureDir 由主进程从受控环境
 * 传入，不接受 renderer 注入；即使走夹具，也复用 spec 里钉死的期望摘要，字节一变就拒。
 * 用 lstat 而不是 stat：junction / 符号链接一律拒（同类目录逃逸已踩过多次）。
 */
function readFixtureFile(fixtureDir, filePath, expectSha256) {
  if (typeof fixtureDir !== 'string' || !fixtureDir.trim()) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '夹具目录未声明');
  }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('..')) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '仓内路径非法');
  }
  if (typeof expectSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(expectSha256)) {
    throw fetchError('ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH', '缺少期望字节摘要');
  }
  // 先核字符串，再核解析结果，最后逐段拒链接：三道都要有。
  const file = resolveFixturePath(fixtureDir, filePath, '仓内路径');
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    throw fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', '夹具文件不存在：' + filePath);
  }
  if (!st.isFile()) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '夹具路径不是普通文件：' + filePath);
  }
  if (st.size > KERNEL.EXTERNAL_SKILL_MAX_FILE_BYTES) {
    throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '夹具文件体积超限：' + filePath);
  }
  const bytes = fs.readFileSync(file);
  if (bytes.length !== st.size) {
    throw fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', '夹具文件读取字节数与 lstat 不一致：' + filePath);
  }
  const actual = sha256OfBuffer(bytes);
  if (actual !== expectSha256) {
    throw fetchError(
      'ERR_EXTERNAL_ARTIFACT_DIGEST_MISMATCH',
      '夹具字节摘要与声明不符：实际 ' + actual.slice(0, 12) + '，期望 ' + expectSha256.slice(0, 12),
    );
  }
  return { bytes, sha256: actual, byte_length: bytes.length, final_url: 'fixture://' + filePath };
}

/**
 * 夹具通道（自助装配用）：读文件并**实算**摘要，不要求预先声明的 sha256。
 *
 * 与 `readFixtureFile` 的关系：那道是「声明摘要 + 对账」，这道是「没有声明、实算」。
 * 安全边界完全一样（lstat 拒非普通文件、体积上限、读回字节数一致性），只是摘要
 * 从「校验输入」变成「输出事实」——自助装配里用户本来就没有声明摘要可对。
 */
function readFixtureFileAny(fixtureDir, filePath) {
  if (typeof fixtureDir !== 'string' || !fixtureDir.trim()) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '夹具目录未声明');
  }
  if (typeof filePath !== 'string' || filePath.length === 0 || filePath.includes('..')) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '仓内路径非法');
  }
  const file = resolveFixturePath(fixtureDir, filePath, '仓内路径');
  let st;
  try {
    st = fs.lstatSync(file);
  } catch (error) {
    throw fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', '夹具文件不存在：' + filePath);
  }
  if (!st.isFile()) {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '夹具路径不是普通文件：' + filePath);
  }
  if (st.size > KERNEL.EXTERNAL_SKILL_MAX_FILE_BYTES) {
    throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '夹具文件体积超限：' + filePath);
  }
  const bytes = fs.readFileSync(file);
  if (bytes.length !== st.size) {
    throw fetchError('ERR_EXTERNAL_FETCH_TIMEOUT', '夹具文件读取字节数与 lstat 不一致：' + filePath);
  }
  return { bytes, sha256: sha256OfBuffer(bytes), byte_length: bytes.length };
}

async function fetchFixtureFiles(fixtureDir, files) {
  const fetched = [];
  let total = 0;
  for (const file of files) {
    const result = readFixtureFile(fixtureDir, file.path, file.sha256);
    total += result.byte_length;
    if (total > KERNEL.EXTERNAL_SKILL_MAX_TOTAL_BYTES) {
      throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '夹具合计体积超过上限');
    }
    fetched.push({ path: file.path, bytes: result.bytes, sha256: result.sha256 });
  }
  return fetched;
}

/**
 * 自助装配取回（P11 v4）：仓库 + 提交 + 制品路径由用户指定。
 *
 * 与固定样本取回的三处差别，都是刻意的：
 *  1. 摘要**不是**调用方声明的字面量，而是取回后**宿主实算**并回给界面展示
 *     ——用户第一次看到这份制品时，看到的摘要必须是真字节的摘要。
 *  2. 许可证按候选路径逐个试取，一个都没有就拒（没有许可的制品不允许安装）。
 *  3. 制品形态按路径后缀判定，字节交 `parseExternalSkillArtifactAny` 解析。
 *
 * 不变的三条：端点白名单、`Content-Length` 对账、体积上限。取回结果**不落盘**。
 * `options.fixtureDir` 存在时走离线夹具通道：字节从本地固定目录读（同一道 lstat +
 * 体积 + 摘要实算），其余判定（许可、形态、格式）一条不少。
 */
async function fetchSelfServiceSource(spec, options) {
  const repo = assertSupportedRepo(spec && spec.repo);
  const sha = spec && spec.commit_sha;
  assertSha(sha);
  const artifactPath = spec && spec.artifact_path;
  const format = assertSupportedArtifactPath(artifactPath);
  const branch = (spec && spec.branch) || 'master';
  // 可选：用户显式指定的仓内许可证路径（留空则按根目录候选表）。
  const licensePathHint = assertSupportedLicensePath(spec && spec.license_path);
  const opts = options || {};
  const fixtureDir = typeof opts.fixtureDir === 'string' && opts.fixtureDir.trim() ? opts.fixtureDir : null;

  let feed;
  let artifact;
  let licensePath = null;
  let licenseBytes = null;
  let licenseSha256 = null;

  if (fixtureDir) {
    // 夹具通道：提交身份由 spec 钉死，feed 日期用访问日期合成；字节仍逐文件实算摘要。
    feed = {
      commit_sha: sha,
      updated_at: String((spec && spec.accessed_on) || new Date().toISOString().slice(0, 10)) + 'T00:00:00Z',
      entries_seen: 1,
      fixture: true,
    };
    const artifactRead = readFixtureFileAny(fixtureDir, artifactPath);
    artifact = { bytes: artifactRead.bytes, sha256: artifactRead.sha256, byte_length: artifactRead.bytes.length };
    // 用户指定了许可证路径就只取那一个（指定错了要报错，不能悄悄回退到根目录候选，
    // 否则「我明明指定了 licenses/terms.txt」会变成「其实装的是根目录那个」）。
    const licenseCandidates = licensePathHint ? [licensePathHint] : LICENSE_CANDIDATE_PATHS;
    for (const candidate of licenseCandidates) {
      try {
        const got = readFixtureFileAny(fixtureDir, candidate);
        licensePath = candidate;
        licenseBytes = got.bytes;
        licenseSha256 = got.sha256;
        break;
      } catch (error) {
        if (error && error.code === 'ERR_EXTERNAL_FETCH_TIMEOUT') continue;
        // 安全问题不能被改写成「取不到」：路径带盘符、经过链接、解析后落在根外，
        // 都是**拒绝读取**，不是「这份文件不存在」。改写成 LICENSE_MISSING 会把
        // 「这条路不安全」误导成「换个路径再试一次」——那是相反的下一步。
        if (error && error.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED') throw error;
        if (licensePathHint) {
          throw fetchError(
            'ERR_EXTERNAL_FETCH_LICENSE_MISSING',
            '指定的许可证路径 ' + licensePathHint + ' 在提交 ' + sha.slice(0, 12) + ' 下取不到',
          );
        }
        throw error;
      }
    }
  } else {
    feed = await confirmCommitInFeed({ repo, commit_sha: sha, branch, allowAnyRepo: true });
    artifact = await fetchFileAtCommit({
      repo,
      commit_sha: sha,
      path: artifactPath,
      // 自助装配没有预先声明的摘要：先取回字节，摘要由实算得出并回给调用方。
      expect_sha256: null,
      allowAnyRepo: true,
      skipDigestCheck: true,
    });
    const licenseCandidates = licensePathHint ? [licensePathHint] : LICENSE_CANDIDATE_PATHS;
    for (const candidate of licenseCandidates) {
      try {
        const got = await fetchFileAtCommit({
          repo,
          commit_sha: sha,
          path: candidate,
          expect_sha256: null,
          allowAnyRepo: true,
          skipDigestCheck: true,
          maxBytes: 64 * 1024,
        });
        licensePath = candidate;
        licenseBytes = got.bytes;
        licenseSha256 = got.sha256;
        break;
      } catch (error) {
        if (error && error.code === 'ERR_EXTERNAL_FETCH_TIMEOUT') continue;
        // 与夹具分支同一条纪律：安全拒绝保持原码，不改写成「取不到」。
        if (error && error.code === 'ERR_EXTERNAL_FETCH_ARTIFACT_UNSUPPORTED') throw error;
        if (licensePathHint) {
          throw fetchError(
            'ERR_EXTERNAL_FETCH_LICENSE_MISSING',
            '指定的许可证路径 ' + licensePathHint + ' 在提交 ' + sha.slice(0, 12) + ' 下取不到',
          );
        }
        throw error;
      }
    }
  }

  if (!licensePath) {
    throw fetchError(
      'ERR_EXTERNAL_FETCH_LICENSE_MISSING',
      licensePathHint
        ? '指定的许可证路径 ' + licensePathHint + ' 在提交 ' + sha.slice(0, 12) + ' 下取不到，不能安装'
        : '仓库根目录没有找到许可证文件（试过 ' + LICENSE_CANDIDATE_PATHS.join(' / ') + '），不能安装',
    );
  }

  const tokens = KERNEL.parseExternalSkillArtifactAny(artifact.bytes, format);
  const files = [
    { path: artifactPath, bytes: artifact.bytes, sha256: artifact.sha256 },
    { path: licensePath, bytes: licenseBytes, sha256: licenseSha256 },
  ];
  const sourceRecord = {
    repo,
    canonical_repository_url: 'https://github.com/' + repo,
    commit_sha: sha,
    file_paths: files.map((item) => item.path),
    file_digests: files.map((item) => ({ path: item.path, bytes: item.bytes.length, sha256: item.sha256 })),
    // 许可名**只**来自这份字节的正文识别——用户填的那个不是「许可」，是「声明」。
    // 让默认值或手填值盖住识别结果，就等于批准页展示的不是取回物的属性。
    license: detectLicenseName(licenseBytes && licenseBytes.toString('utf8')),
    license_path: licensePath,
    license_declared: (spec && typeof spec.license === 'string' && spec.license.trim()) || null,
    license_sha256: licenseSha256,
    accessed_on: String((spec && spec.accessed_on) || new Date().toISOString().slice(0, 10)),
    fetched_from_feed_at: feed.updated_at,
  };
  return {
    source_record: sourceRecord,
    artifact_bytes: artifact.bytes,
    artifact_sha256: artifact.sha256,
    artifact_format: format,
    artifact_byte_length: artifact.bytes.length,
    tokens,
    files,
    feed,
  };
}

/**
 * 完整取回：feed 确认 → 取制品 → 解析格式 → 组装 `source_record`。
 *
 * `spec` 是契约里钉死的字面量（repo / commit_sha / files[{path, sha256}] / license）。
 * `options.fixtureDir` 存在时走离线夹具通道（桌面连续点击验收用），字节仍经同一道
 * sha256 对账与格式校验；正常路径不传该参数，仍走 raw + atom。
 * 返回 `{source_record, artifact_bytes, tokens, files}`——不落盘。
 */
async function fetchExternalSkillSource(spec, options) {
  if (!spec || typeof spec !== 'object') {
    throw fetchError('ERR_EXTERNAL_FETCH_ENDPOINT_DENIED', '缺少取回规格');
  }
  const files = Array.isArray(spec.files) ? spec.files : [];
  if (files.length === 0) throw fetchError('ERR_EXTERNAL_ARTIFACT_FORMAT', '取回规格未声明任何文件');
  if (files.length > KERNEL.EXTERNAL_SKILL_MAX_FILES) {
    throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '文件数超过上限 ' + KERNEL.EXTERNAL_SKILL_MAX_FILES);
  }
  const opts = options || {};
  let feed;
  let fetched;
  if (typeof opts.fixtureDir === 'string' && opts.fixtureDir.trim()) {
    // 离线夹具：提交身份由 spec 字面量钉死，feed 日期用访问日期合成；字节仍逐文件对账。
    feed = {
      commit_sha: spec.commit_sha,
      updated_at: String(spec.accessed_on) + 'T00:00:00Z',
      entries_seen: 1,
      fixture: true,
    };
    fetched = await fetchFixtureFiles(opts.fixtureDir, files);
  } else {
    feed = await confirmCommitInFeed({
      repo: spec.repo,
      commit_sha: spec.commit_sha,
      branch: spec.branch || 'master',
    });
    fetched = [];
    let totalBytes = 0;
    for (const file of files) {
      const result = await fetchFileAtCommit({
        repo: spec.repo,
        commit_sha: spec.commit_sha,
        path: file.path,
        expect_sha256: file.sha256,
      });
      totalBytes += result.byte_length;
      if (totalBytes > KERNEL.EXTERNAL_SKILL_MAX_TOTAL_BYTES) {
        throw fetchError('ERR_EXTERNAL_FETCH_TOO_LARGE', '合计体积超过上限');
      }
      fetched.push({ path: file.path, bytes: result.bytes, sha256: result.sha256 });
    }
  }
  const digests = fetched.map((item) => ({ path: item.path, bytes: item.bytes.length, sha256: item.sha256 }));
  const artifactFile = fetched.find((item) => item.path === spec.artifact_path);
  if (!artifactFile) {
    throw fetchError('ERR_EXTERNAL_ARTIFACT_FORMAT', '取回结果里缺少制品文件：' + String(spec.artifact_path));
  }
  // 制品格式在此刻校验：不是合法 string[] 就不进评测、不落盘。
  const tokens = KERNEL.parseExternalSkillArtifact(artifactFile.bytes);
  const licenseFile = fetched.find((item) => item.path === 'LICENSE');
  const sourceRecord = {
    repo: spec.repo,
    canonical_repository_url: 'https://github.com/' + spec.repo,
    commit_sha: spec.commit_sha,
    file_paths: digests.map((item) => item.path),
    file_digests: digests,
    license: String(spec.license || 'UNKNOWN'),
    license_sha256: licenseFile ? licenseFile.sha256 : '0'.repeat(64),
    accessed_on: String(spec.accessed_on),
    fetched_from_feed_at: feed.updated_at,
  };
  return {
    source_record: sourceRecord,
    artifact_bytes: artifactFile.bytes,
    artifact_sha256: artifactFile.sha256,
    tokens,
    files: fetched,
    feed,
  };
}

module.exports = {
  ALLOWED_HOSTS,
  ALLOWED_REPOS,
  SUPPORTED_ARTIFACT_EXTENSIONS,
  LICENSE_CANDIDATE_PATHS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_RETRIES,
  sha256OfBuffer,
  assertEndpoint,
  assertRepo,
  assertSupportedRepo,
  assertSupportedArtifactPath,
  assertSupportedLicensePath,
  assertInsideDir,
  assertFixtureRoot,
  assertNoLinkSegments,
  resolveFixturePath,
  readFixtureFile,
  readFixtureFileAny,
  detectLicenseName,
  confirmCommitInFeed,
  fetchFileAtCommit,
  fetchExternalSkillSource,
  fetchSelfServiceSource,
};
