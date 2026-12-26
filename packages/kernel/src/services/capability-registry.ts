/**
 * M5A：能力注册中心（Capability Registry，纯内存、本地、零落盘、零模型调用）。
 *
 * 把 docs/CAPABILITY-CONTRACT.md 的字段候选固化为严格 zod Schema，并提供
 * fail-closed 的能力调用合同预检（调用铁律 §三）：
 *  - 场景/UI 只允许调用**已登记且处于 active** 的能力；未登记/停用一律阻断；
 *  - 能力只能在其 Manifest 声明的 read/write_scopes 与 network 白名单内工作；
 *    越权读写、未声明联网：fail-closed 阻断；
 *  - 无 ProjectReferenceCard 的外部项目不得产出 CapabilityManifest（0016-A）；
 *  - 每一次调用尝试（无论放行或阻断）都追加可审计记录（内存有界审计环）；
 *    审计只记录稳定码与数量，不记录可能含敏感信息的原始输入（域名/用途原文）。
 *
 * ⚠️ 边界（M5A closeout 明确）：assertInvocation 目前是 **Manifest 合同预检**，
 * 不是完整安全授权——caller 还是任意非空字符串，尚未绑定 Scene Registry 签发的
 * 可信会话身份/票据，也没有与实际执行绑定。可信 Scene 身份与执行绑定在 M5B 完成。
 *
 * 边界：不接外部项目、不装 Pi、不联网、不写内核对象；能力本身不是成长数据，
 * 不进入对象存储/擦除管线（内置清单随代码发布，回滚=从注册表注销）。
 */

import { z } from 'zod';

/** 能力类别（CAPABILITY-CONTRACT §二 category 字段的固化枚举）。 */
export const CAPABILITY_CATEGORIES = [
  'retrieval',
  'generation',
  'transform',
  'connect',
  'analysis',
  'render',
  'execute',
] as const;
export type CapabilityCategory = (typeof CAPABILITY_CATEGORIES)[number];

/** 项目建议接入级别（外部项目名录 L0–L6 词汇表）。 */
export const INTEGRATION_LEVELS = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6'] as const;
export type IntegrationLevel = (typeof INTEGRATION_LEVELS)[number];

/**
 * 数据空间范围词（read/write_scopes 的候选词汇表，v0.1）。
 * 'none' 只能单独出现（显式声明"不读/不写"）。
 * 默认全部 fail-closed：read_scopes/write_scopes 缺省为空（不读不写），
 * 需要访问的能力必须**显式声明**每一项范围。
 */
export const CAPABILITY_SCOPE_NAMES = [
  'none',
  'documents',
  'knowledge',
  'actions',
  'weekly',
  'candidates',
  'scene_workspace',
  'export_target',
  'external_public_signals',
] as const;
export type CapabilityScopeName = (typeof CAPABILITY_SCOPE_NAMES)[number];

const scopeNameSchema = z.enum(CAPABILITY_SCOPE_NAMES);

const scopeListSchema = z
  .array(scopeNameSchema)
  .max(16)
  .superRefine((scopes, ctx) => {
    const unique = new Set(scopes);
    if (unique.size !== scopes.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'duplicate scope' });
    }
    if (scopes.includes('none') && scopes.length > 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'scope none must be used alone' });
    }
  });

/** ProjectReferenceCard（P0 事实卡，一个外部项目一张；字段对应 CAPABILITY-CONTRACT §一）。 */
export const ProjectReferenceCardSchema = z
  .object({
    project_id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/),
    name: z.string().min(1).max(120),
    repository_url: z.string().url(),
    canonical_repository_url: z.string().url(),
    commit_sha: z.string().regex(/^[0-9a-f]{40}$/),
    version: z.string().max(80).optional(),
    license: z.string().min(1).max(200),
    technology_stack: z.array(z.string().min(1).max(80)).min(1).max(32),
    capabilities: z.array(z.string().min(1).max(200)).min(1).max(32),
    external_services: z.array(z.string().min(1).max(200)).max(32),
    data_collected: z.array(z.string().min(1).max(200)).max(32),
    security_model: z.string().min(1).max(500),
    maintenance_status: z
      .object({
        summary: z.string().min(1).max(200),
        checked_at: z.string().datetime(),
      })
      .strict(),
    adoptable_parts: z.array(z.string().min(1).max(200)).max(32),
    forbidden_parts: z
      .array(
        z
          .object({
            part: z.string().min(1).max(200),
            reason: z.string().min(1).max(300),
          })
          .strict(),
      )
      .max(32),
    recommended_integration_mode: z.enum(INTEGRATION_LEVELS),
    integration_rationale: z.string().min(1).max(500),
    reviewed_at: z
      .object({
        reviewed_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        reviewer: z.string().min(1).max(80),
      })
      .strict(),
  })
  .strict();

export type ProjectReferenceCard = z.infer<typeof ProjectReferenceCardSchema>;

/**
 * 域名严格规范化：trim → 小写 → 去掉单个结尾点。只接受纯 hostname
 * （不含 scheme/port/path/用户信息）；规范化后必须仍匹配 hostname 形状。
 * Manifest 白名单与调用请求共用同一规范化（裁决 m01316 P0-2）。
 */
export function normalizeNetworkDomain(raw: string): string {
  const domain = String(raw)
    .trim()
    .toLowerCase()
    .replace(/\.$/, '');
  if (domain.length === 0 || domain.length > 253) {
    throw new Error('ERR_PAYLOAD');
  }
  if (!/^(?!-)[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})*$/.test(domain)) {
    throw new Error('ERR_PAYLOAD');
  }
  return domain;
}

/** 共享域名 Schema：登记与调用两侧同一规范化，杜绝"登记原文、调用归一"的错配。 */
const normalizedDomainSchema = z
  .string()
  .min(1)
  .max(253)
  .superRefine((raw, ctx) => {
    try {
      normalizeNetworkDomain(raw);
    } catch {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'invalid network domain' });
    }
  })
  .transform((raw) => normalizeNetworkDomain(raw));

/** CapabilityManifest（能力登记，一个可调用能力一张；字段对应 CAPABILITY-CONTRACT §二）。 */
export const CapabilityManifestSchema = z
  .object({
    capability_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    name: z.string().min(1).max(120),
    category: z.enum(CAPABILITY_CATEGORIES),
    /** 引用的外部项目必须已登记 ProjectReferenceCard（无卡项目不得产出 Manifest）。 */
    source_projects: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]{1,63}$/)).max(16),
    input_schema: z.record(z.unknown()).optional(),
    output_schema: z.record(z.unknown()).optional(),
    /** 默认不读（fail-closed）；需要读取的数据空间必须显式声明。 */
    read_scopes: scopeListSchema.default([]),
    /** 默认不写（fail-closed）；需要写入的数据空间必须显式声明。 */
    write_scopes: scopeListSchema.default([]),
    network_access: z
      .object({
        enabled: z.boolean().default(false),
        /** 与调用请求同一规范化 Schema：登记时即归一，规范化后重复项拒绝。 */
        allowlist: z
          .array(normalizedDomainSchema)
          .max(32)
          .default([])
          .superRefine((domains, ctx) => {
            if (new Set(domains).size !== domains.length) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: 'duplicate allowlist domain after normalization',
              });
            }
          }),
      })
      .strict()
      .default({ enabled: false, allowlist: [] })
      .superRefine((network, ctx) => {
        if (!network.enabled && network.allowlist.length > 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'allowlist requires enabled network' });
        }
        if (network.enabled && network.allowlist.length === 0) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'enabled network requires explicit allowlist' });
        }
      }),
    account_access: z
      .object({
        required: z.boolean().default(false),
        description: z.string().max(300).optional(),
      })
      .strict()
      .default({ required: false })
      .superRefine((account, ctx) => {
        if (account.required && !(account.description && account.description.length > 0)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'required account needs description' });
        }
      }),
    secret_requirements: z.array(z.string().min(1).max(120)).max(16).default([]),
    model_requirements: z
      .object({
        required: z.boolean().default(false),
        mode: z.enum(['none', 'local', 'cloud']).default('none'),
        fallback: z.string().max(300).optional(),
      })
      .strict()
      .default({ required: false, mode: 'none' })
      .superRefine((model, ctx) => {
        if (!model.required && model.mode !== 'none') {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'mode requires required model' });
        }
        if (model.required && model.mode === 'none') {
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'required model needs local/cloud mode' });
        }
      }),
    offline_behavior: z.string().min(1).max(300),
    candidate_types: z.array(z.string().min(1).max(80)).max(16).default([]),
    confirmation_points: z.array(z.string().min(1).max(200)).max(16).default([]),
    data_retention: z.string().min(1).max(300),
    uninstall_residue: z.string().min(1).max(300),
    license: z.string().min(1).max(200),
    version: z.string().min(1).max(40),
    rollback_strategy: z.string().min(1).max(300),
    status: z.enum(['active', 'disabled']).default('active'),
  })
  .strict();

export type CapabilityManifest = z.infer<typeof CapabilityManifestSchema>;
export type CapabilityManifestInput = z.input<typeof CapabilityManifestSchema>;

/** 一次能力调用尝试的审计记录（放行与阻断都记录；内存有界环）。 */
export type CapabilityInvocationAudit = {
  id: number;
  at: string;
  capability_id: string;
  caller: string;
  decision: 'allowed' | 'denied';
  reason_code?: string;
  /** 只含稳定码与数量（如 requested_domains=2 outside_allowlist=1），绝不含原始输入。 */
  detail?: string;
};

/** 审计环默认上限（超过后丢弃最旧记录；仅内存，不落盘）。 */
export const CAPABILITY_AUDIT_MAX = 500;

/**
 * 严格调用请求 Schema（M5A closeout 新增）：
 *  - caller 必填且格式受限（1..120，字母数字开头，限 `. _ : @ / -`）；
 *  - purpose 可选（1..300，禁止 C0 控制字符与 DEL）；
 *  - network 语义自洽：带 network_domains 必须 network=true；
 *    network=true 必须携带明确 domains；域名严格规范化；
 *  - 未知字段一律拒绝（strict）。
 */
export const CapabilityInvocationRequestSchema = z
  .object({
    capability_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{2,63}$/),
    caller: z
      .string()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._:@/-]*$/, 'caller format invalid'),
    purpose: z
      .string()
      .min(1)
      .max(300)
      .refine((value) => !/[\u0000-\u001F\u007F]/.test(value), 'purpose contains control characters')
      .optional(),
    read_scopes: scopeListSchema.optional(),
    write_scopes: scopeListSchema.optional(),
    network: z.boolean().optional(),
    network_domains: z.array(normalizedDomainSchema).max(32).optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    const domains = request.network_domains ?? [];
    if (domains.length > 0 && request.network !== true) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'network_domains require network=true',
        path: ['network_domains'],
      });
    }
    if (request.network === true && domains.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'network=true requires explicit network_domains',
        path: ['network_domains'],
      });
    }
  });

export type CapabilityInvocationRequest = z.input<typeof CapabilityInvocationRequestSchema>;

export type CapabilityInvocationResult = {
  manifest: CapabilityManifest;
  audit_id: number;
};

/** 递归深冻结：注册表内部状态对外只读（篡改尝试直接抛 TypeError）。 */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.getOwnPropertyNames(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function toIso(value: Date | number | string): string {
  const date = value instanceof Date ? value : new Date(value);
  const time = date.getTime();
  if (!Number.isFinite(time)) {
    throw new Error('ERR_PAYLOAD');
  }
  return date.toISOString();
}

/**
 * 创建能力注册中心实例。主进程应持有单例；场景/服务只通过本中心查询与闸门调用。
 * @param now  可注入时钟（测试用）；缺省取当前时间
 * @param auditLimit 审计环上限（默认 CAPABILITY_AUDIT_MAX）
 */
export function createCapabilityRegistry({
  now,
  auditLimit = CAPABILITY_AUDIT_MAX,
}: {
  now?: () => Date | number | string;
  auditLimit?: number;
} = {}) {
  if (typeof auditLimit !== 'number' || !Number.isInteger(auditLimit) || auditLimit < 1) {
    throw new Error('ERR_PAYLOAD');
  }
  const referenceCards = new Map<string, ProjectReferenceCard>();
  const manifests = new Map<string, CapabilityManifest>();
  const audit: CapabilityInvocationAudit[] = [];
  let auditSeq = 0;

  function appendAudit(entry: Omit<CapabilityInvocationAudit, 'id' | 'at'>): CapabilityInvocationAudit {
    const record: CapabilityInvocationAudit = { id: ++auditSeq, at: toIso(now ? now() : new Date()), ...entry };
    audit.push(record);
    if (audit.length > auditLimit) {
      audit.splice(0, audit.length - auditLimit);
    }
    return record;
  }

  return {
    /**
     * 登记一张外部项目 P0 事实卡（Manifest 的 source_projects 前置条件）。
     * 重复项目 fail-closed：同 project_id 再次登记一律拒绝——
     * commit_sha 不同视为漂移（ERR_CAPABILITY_PROJECT_DRIFT），相同视为重复
     * （ERR_CAPABILITY_ALREADY_REGISTERED）。更新事实卡必须走显式换版流程（M5B+）。
     */
    registerReferenceCard(input: ProjectReferenceCard): ProjectReferenceCard {
      const parsed = ProjectReferenceCardSchema.safeParse(input);
      if (!parsed.success) {
        throw new Error('ERR_PAYLOAD');
      }
      const card = deepFreeze(parsed.data);
      const existing = referenceCards.get(card.project_id);
      if (existing) {
        throw new Error(
          existing.commit_sha === card.commit_sha
            ? 'ERR_CAPABILITY_ALREADY_REGISTERED'
            : 'ERR_CAPABILITY_PROJECT_DRIFT',
        );
      }
      referenceCards.set(card.project_id, card);
      return card;
    },

    getReferenceCard(projectId: string): ProjectReferenceCard | null {
      return referenceCards.get(projectId) ?? null;
    },

    listReferenceCards(): readonly ProjectReferenceCard[] {
      return Object.freeze([...referenceCards.values()]);
    },

    /**
     * 登记一个能力（重复 id 拒绝；Schema 校验失败抛 ERR_PAYLOAD）。
     * 每个 source_project 必须已登记 ReferenceCard，否则
     * ERR_CAPABILITY_PROJECT_NOT_REGISTERED（缺卡项目 fail-closed）。
     */
    register(input: CapabilityManifestInput): CapabilityManifest {
      const parsed = CapabilityManifestSchema.safeParse(input);
      if (!parsed.success) {
        throw new Error('ERR_PAYLOAD');
      }
      const manifest = deepFreeze(parsed.data);
      if (manifests.has(manifest.capability_id)) {
        throw new Error('ERR_CAPABILITY_ALREADY_REGISTERED');
      }
      for (const projectId of manifest.source_projects) {
        if (!referenceCards.has(projectId)) {
          throw new Error('ERR_CAPABILITY_PROJECT_NOT_REGISTERED');
        }
      }
      manifests.set(manifest.capability_id, manifest);
      return manifest;
    },

    /** 返回深冻结 Manifest——调用方无法篡改 status/范围/联网声明。 */
    get(capabilityId: string): CapabilityManifest | null {
      return manifests.get(capabilityId) ?? null;
    },

    require(capabilityId: string): CapabilityManifest {
      const manifest = manifests.get(capabilityId);
      if (!manifest) {
        throw new Error('ERR_CAPABILITY_NOT_REGISTERED');
      }
      return manifest;
    },

    /** 按 capability_id 排序返回全部已登记能力（冻结数组，稳定顺序，供 UI/审计展示）。 */
    list(): readonly CapabilityManifest[] {
      return Object.freeze([...manifests.values()].sort((a, b) => (a.capability_id < b.capability_id ? -1 : 1)));
    },

    /** 停用/恢复一个能力（停用后调用一律 fail-closed 阻断）。 */
    setStatus(capabilityId: string, status: 'active' | 'disabled'): CapabilityManifest {
      const manifest = manifests.get(capabilityId);
      if (!manifest) {
        throw new Error('ERR_CAPABILITY_NOT_REGISTERED');
      }
      const updated = deepFreeze({ ...manifest, status });
      manifests.set(capabilityId, updated);
      return updated;
    },

    /**
     * 能力调用合同预检（调用铁律的单一权威实现）。
     *
     * ⚠️ M5A 边界：这是 Manifest 合同预检，不是完整安全授权。caller 是
     * 自受限字符串，尚未绑定 Scene Registry 签发的可信会话身份/票据，
     * 也未与实际执行绑定——可信身份与执行绑定在 M5B 落地。
     *
     * 放行与阻断都写审计；阻断抛 Error(code)，code 即 reason_code。
     * 审计只记录稳定码与数量，不记录原始域名/用途文本。
     */
    assertInvocation(request: CapabilityInvocationRequest): CapabilityInvocationResult {
      const parsed = CapabilityInvocationRequestSchema.safeParse(request ?? {});
      if (!parsed.success) {
        // P0（裁决 m01316）：未通过 Schema 的 caller/capability_id 一律不得回显——
        // 审计只记固定占位符，防止路径/令牌形文本进入审计。
        appendAudit({
          capability_id: '(unspecified)',
          caller: '(invalid)',
          decision: 'denied',
          reason_code: 'ERR_PAYLOAD',
          detail: 'invalid invocation request',
        });
        throw new Error('ERR_PAYLOAD');
      }
      const req = parsed.data;
      const manifest = manifests.get(req.capability_id);
      if (!manifest) {
        appendAudit({
          capability_id: req.capability_id,
          caller: req.caller,
          decision: 'denied',
          reason_code: 'ERR_CAPABILITY_NOT_REGISTERED',
          detail: 'capability is not registered',
        });
        throw new Error('ERR_CAPABILITY_NOT_REGISTERED');
      }
      if (manifest.status !== 'active') {
        appendAudit({
          capability_id: req.capability_id,
          caller: req.caller,
          decision: 'denied',
          reason_code: 'ERR_CAPABILITY_DISABLED',
          detail: 'capability is disabled',
        });
        throw new Error('ERR_CAPABILITY_DISABLED');
      }
      const readScopes = req.read_scopes ?? [];
      const writeScopes = req.write_scopes ?? [];
      const readAllowed = new Set(manifest.read_scopes);
      const writeAllowed = new Set(manifest.write_scopes);
      const readDenied = readScopes.filter((scope) => !readAllowed.has(scope));
      const writeDenied = writeScopes.filter((scope) => !writeAllowed.has(scope));
      if (readDenied.length > 0 || writeDenied.length > 0) {
        appendAudit({
          capability_id: req.capability_id,
          caller: req.caller,
          decision: 'denied',
          reason_code: 'ERR_CAPABILITY_SCOPE_DENIED',
          detail: `read_denied=${readDenied.length} write_denied=${writeDenied.length}`,
        });
        throw new Error('ERR_CAPABILITY_SCOPE_DENIED');
      }
      const wantsNetwork = req.network === true;
      const networkDomains = req.network_domains ?? [];
      if (wantsNetwork) {
        const allowlist = new Set(manifest.network_access.allowlist);
        const outside = networkDomains.filter((domain) => !allowlist.has(domain));
        if (!manifest.network_access.enabled || outside.length > 0) {
          appendAudit({
            capability_id: req.capability_id,
            caller: req.caller,
            decision: 'denied',
            reason_code: 'ERR_CAPABILITY_NETWORK_DENIED',
            detail: manifest.network_access.enabled
              ? `requested_domains=${networkDomains.length} outside_allowlist=${outside.length}`
              : 'network disabled for this capability',
          });
          throw new Error('ERR_CAPABILITY_NETWORK_DENIED');
        }
      }
      const record = appendAudit({
        capability_id: req.capability_id,
        caller: req.caller,
        decision: 'allowed',
        // M5D closeout（P0-2）：放行审计必须记录“实际申报”的读写范围（稳定范围码，
        // 非原始域名/用途文本，与上方审计边界一致）。这样审计事实可与 Manifest/用途
        // 交叉核验：若某运行错误申报 ['knowledge']，其审计不构成 external_public_signals
        // 的读取授权记录。
        detail: `read_scopes=${readScopes.join(',')} write_scopes=${writeScopes.join(',')}`,
      });
      return { manifest, audit_id: record.id };
    },

    /** 审计环只读视图（最早 500 条之后的记录被丢弃，仅用于展示/测试）。 */
    getAuditLog(): readonly CapabilityInvocationAudit[] {
      return Object.freeze([...audit]);
    },
  };
}

export type CapabilityRegistry = ReturnType<typeof createCapabilityRegistry>;

/**
 * 内置确定性能力种子清单（0016-A 点名的确定性能力 + M4 已落地的导入/预览）。
 * 全部：不联网、无密钥、无账户、无模型、零外部项目来源；读写范围逐项显式声明
 * （无任何缺省授权）。范围词为保守候选值，待 M5B/M5C 两个真实 PoC 复用契约修订后升版。
 */
export const BUILTIN_CAPABILITY_MANIFESTS: CapabilityManifestInput[] = [
  {
    capability_id: 'builtin.ics-read',
    name: '日历 ICS 读取',
    category: 'connect',
    source_projects: [],
    read_scopes: ['none'],
    write_scopes: ['candidates'],
    offline_behavior: '文件缺失或解析失败时返回错误预览，不产出任何候选，不伪装成功',
    candidate_types: ['schedule_snapshot'],
    confirmation_points: ['导入的日程信息进入长期数据前需用户确认'],
    data_retention: '解析预览仅存于会话内存；确认后的事件数据按内核对象保留策略处理',
    uninstall_residue: '无独立残留；已确认入库的日程对象走内核擦除管线',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；无独立授权与数据残留',
  },
  {
    capability_id: 'builtin.syllabus-import',
    name: '安排表导入',
    category: 'transform',
    source_projects: [],
    read_scopes: ['none'],
    write_scopes: ['documents', 'candidates'],
    offline_behavior: '本地解析 Markdown；失败时返回错误预览，不写任何对象',
    candidate_types: ['knowledge_unit'],
    confirmation_points: ['知识点进入知识库前需逐条用户确认'],
    data_retention: '预览仅会话内存；确认后的文档与知识点为内核对象，可按 M3 管线擦除',
    uninstall_residue: '无独立残留；已入库对象走内核擦除管线',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；已入库对象走内核擦除管线',
  },
  {
    capability_id: 'builtin.knowledge-preview',
    name: '知识提取预览',
    category: 'analysis',
    source_projects: [],
    read_scopes: ['documents'],
    write_scopes: ['none'],
    offline_behavior: '本地规则解析；无文档时返回空预览，不产出候选',
    candidate_types: [],
    confirmation_points: ['预览仅为展示，入库必须经用户确认'],
    data_retention: '预览仅会话内存，不持久化',
    uninstall_residue: '无残留',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；无数据残留',
  },
  {
    capability_id: 'builtin.json-canvas-render',
    name: 'JSON Canvas 生成',
    category: 'render',
    source_projects: [],
    read_scopes: ['knowledge'],
    write_scopes: ['export_target'],
    offline_behavior: '本地生成；无网络依赖，失败时返回错误，不写目标文件',
    candidate_types: [],
    confirmation_points: ['导出目标路径由用户显式选择'],
    data_retention: '生成文件写入用户选择的导出目录；内核不另存副本',
    uninstall_residue: '无内核残留；导出文件由用户自行管理',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；无数据残留',
  },
  {
    capability_id: 'builtin.local-search',
    name: '本地检索',
    category: 'retrieval',
    source_projects: [],
    read_scopes: ['documents', 'knowledge'],
    write_scopes: ['none'],
    offline_behavior: '纯本地索引匹配；无网络依赖',
    candidate_types: [],
    confirmation_points: [],
    data_retention: '检索结果仅会话内存，不持久化',
    uninstall_residue: '无残留',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；无数据残留',
  },
  {
    capability_id: 'builtin.markdown-export',
    name: 'Markdown 导出',
    category: 'render',
    source_projects: [],
    read_scopes: ['documents', 'knowledge', 'actions', 'weekly'],
    write_scopes: ['export_target'],
    offline_behavior: '本地渲染导出；失败时不写目标文件',
    candidate_types: [],
    confirmation_points: ['导出目标路径由用户显式选择'],
    data_retention: '导出文件写入用户选择的目录；内核不另存副本',
    uninstall_residue: '无内核残留；导出文件由用户自行管理',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；无数据残留',
  },
  {
    capability_id: 'builtin.deterministic-filter',
    name: '确定性过滤',
    category: 'transform',
    source_projects: [],
    read_scopes: ['knowledge', 'candidates'],
    write_scopes: ['candidates'],
    offline_behavior: '纯本地规则过滤；无网络依赖',
    candidate_types: [],
    confirmation_points: [],
    data_retention: '过滤结果仅会话内存；候选层数据按候选保留策略处理',
    uninstall_residue: '无残留',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '从注册表注销即失效；无数据残留',
  },
];
