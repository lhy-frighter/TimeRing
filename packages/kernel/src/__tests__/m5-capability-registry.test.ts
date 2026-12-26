import { describe, expect, it } from 'vitest';

import {
  BUILTIN_CAPABILITY_MANIFESTS,
  CapabilityManifestSchema,
  createCapabilityRegistry,
  normalizeNetworkDomain,
  type CapabilityManifestInput,
} from '../services/capability-registry';

function makeManifest(over: Partial<CapabilityManifestInput> = {}): CapabilityManifestInput {
  return {
    capability_id: 'cap.test',
    name: '测试能力',
    category: 'transform',
    source_projects: [],
    offline_behavior: '失败时返回错误，不伪装成功',
    data_retention: '仅会话内存',
    uninstall_residue: '无残留',
    license: 'N/A（产品内置实现）',
    version: '1.0.0',
    rollback_strategy: '注销即失效',
    ...over,
  };
}

describe('M5A CapabilityManifest schema 固化', () => {
  it('缺省值 fail-closed：不联网、不读、不写、默认 active（写范围无缺省授权）', () => {
    const manifest = CapabilityManifestSchema.parse(makeManifest());
    expect(manifest.network_access.enabled).toBe(false);
    expect(manifest.network_access.allowlist).toEqual([]);
    expect(manifest.write_scopes).toEqual([]);
    expect(manifest.read_scopes).toEqual([]);
    expect(manifest.status).toBe('active');
    expect(manifest.secret_requirements).toEqual([]);
    expect(manifest.model_requirements).toEqual({ required: false, mode: 'none' });
    expect(manifest.account_access).toEqual({ required: false });
  });

  it('scope none 只能单独出现', () => {
    expect(() => CapabilityManifestSchema.parse(makeManifest({ read_scopes: ['none'] }))).not.toThrow();
    expect(() =>
      CapabilityManifestSchema.parse(makeManifest({ read_scopes: ['none', 'knowledge'] })),
    ).toThrow();
  });

  it('联网白名单双向 fail-closed：未启用不得配白名单，启用必须显式给白名单', () => {
    expect(() =>
      CapabilityManifestSchema.parse(
        makeManifest({ network_access: { enabled: false, allowlist: ['example.com'] } }),
      ),
    ).toThrow();
    expect(() =>
      CapabilityManifestSchema.parse(makeManifest({ network_access: { enabled: true, allowlist: [] } })),
    ).toThrow();
    expect(() =>
      CapabilityManifestSchema.parse(
        makeManifest({ network_access: { enabled: true, allowlist: ['example.com'] } }),
      ),
    ).not.toThrow();
  });

  it('模型依赖声明自洽：required 与 mode 必须一致', () => {
    expect(() =>
      CapabilityManifestSchema.parse(makeManifest({ model_requirements: { required: true, mode: 'none' } })),
    ).toThrow();
    expect(() =>
      CapabilityManifestSchema.parse(makeManifest({ model_requirements: { required: false, mode: 'cloud' } })),
    ).toThrow();
    expect(() =>
      CapabilityManifestSchema.parse(makeManifest({ model_requirements: { required: true, mode: 'local' } })),
    ).not.toThrow();
  });

  it('非法 capability_id / 未知 category / 未知 scope 一律拒绝', () => {
    expect(() => CapabilityManifestSchema.parse(makeManifest({ capability_id: 'Bad Id' }))).toThrow();
    expect(() => CapabilityManifestSchema.parse(makeManifest({ category: 'magic' as never }))).toThrow();
    expect(() => CapabilityManifestSchema.parse(makeManifest({ read_scopes: ['kernel_all'] as never }))).toThrow();
  });
});

describe('M5A 能力注册中心', () => {
  it('register/get/require/list：list 按 id 稳定排序，重复注册拒绝', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ capability_id: 'cap.b' }));
    registry.register(makeManifest({ capability_id: 'cap.a' }));
    expect(registry.list().map((m) => m.capability_id)).toEqual(['cap.a', 'cap.b']);
    expect(registry.get('cap.a')?.name).toBe('测试能力');
    expect(registry.require('cap.a').capability_id).toBe('cap.a');
    expect(() => registry.require('cap.missing')).toThrow('ERR_CAPABILITY_NOT_REGISTERED');
    expect(() => registry.register(makeManifest({ capability_id: 'cap.a' }))).toThrow(
      'ERR_CAPABILITY_ALREADY_REGISTERED',
    );
  });

  it('未登记能力调用：fail-closed 阻断并留审计', () => {
    const registry = createCapabilityRegistry();
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.ghost', caller: 'scene:test' }),
    ).toThrow('ERR_CAPABILITY_NOT_REGISTERED');
    const log = registry.getAuditLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      capability_id: 'cap.ghost',
      caller: 'scene:test',
      decision: 'denied',
      reason_code: 'ERR_CAPABILITY_NOT_REGISTERED',
    });
  });

  it('缺 caller 的调用：ERR_PAYLOAD 且留审计（无调用方不放行）', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest());
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.test', caller: '' }),
    ).toThrow('ERR_PAYLOAD');
    expect(registry.getAuditLog()[0]).toMatchObject({ decision: 'denied', reason_code: 'ERR_PAYLOAD' });
  });

  it('越权读写：超出 Manifest 声明范围即 ERR_CAPABILITY_SCOPE_DENIED', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ read_scopes: ['knowledge'], write_scopes: ['candidates'] }));
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.test',
        caller: 'scene:test',
        read_scopes: ['weekly'],
      }),
    ).toThrow('ERR_CAPABILITY_SCOPE_DENIED');
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.test',
        caller: 'scene:test',
        write_scopes: ['actions'],
      }),
    ).toThrow('ERR_CAPABILITY_SCOPE_DENIED');
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.test',
        caller: 'scene:test',
        read_scopes: ['knowledge'],
        write_scopes: ['candidates'],
      }),
    ).not.toThrow();
  });

  it('联网闸门：能力未启用网络时请求联网一律拒绝；启用后域名必须在白名单内', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ capability_id: 'cap.offline' }));
    registry.register(
      makeManifest({
        capability_id: 'cap.online',
        network_access: { enabled: true, allowlist: ['api.example.com'] },
      }),
    );
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.offline',
        caller: 'scene:test',
        network: true,
        network_domains: ['example.com'],
      }),
    ).toThrow('ERR_CAPABILITY_NETWORK_DENIED');
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.online',
        caller: 'scene:test',
        network: true,
        network_domains: ['evil.example.net'],
      }),
    ).toThrow('ERR_CAPABILITY_NETWORK_DENIED');
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.online',
        caller: 'scene:test',
        network: true,
        network_domains: ['api.example.com'],
      }),
    ).not.toThrow();
  });

  it('停用能力：调用一律阻断；恢复后放行', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest());
    registry.setStatus('cap.test', 'disabled');
    expect(() => registry.assertInvocation({ capability_id: 'cap.test', caller: 'scene:test' })).toThrow(
      'ERR_CAPABILITY_DISABLED',
    );
    registry.setStatus('cap.test', 'active');
    expect(() => registry.assertInvocation({ capability_id: 'cap.test', caller: 'scene:test' })).not.toThrow();
  });

  it('放行调用返回 Manifest 与审计 id；审计环按上限裁剪、保留最新记录', () => {
    const registry = createCapabilityRegistry({ auditLimit: 3 });
    registry.register(makeManifest());
    for (let i = 0; i < 5; i += 1) {
      const result = registry.assertInvocation({
        capability_id: 'cap.test',
        caller: `scene:${i}`,
        purpose: '单元测试',
      });
      expect(result.manifest.capability_id).toBe('cap.test');
      expect(result.audit_id).toBeGreaterThan(0);
    }
    const log = registry.getAuditLog();
    expect(log).toHaveLength(3);
    expect(log.map((e) => e.caller)).toEqual(['scene:2', 'scene:3', 'scene:4']);
    expect(log.every((e) => e.decision === 'allowed')).toBe(true);
  });

  it('可注入时钟：审计时间戳跟随注入时钟', () => {
    const registry = createCapabilityRegistry({ now: () => new Date('2026-11-17T08:00:00Z') });
    registry.register(makeManifest());
    registry.assertInvocation({ capability_id: 'cap.test', caller: 'scene:test' });
    expect(registry.getAuditLog()[0].at).toBe('2026-11-17T08:00:00.000Z');
  });
});

describe('M5A 内置确定性能力种子清单', () => {
  it('全部清单可过 Schema 且互不重名', () => {
    const ids = new Set<string>();
    for (const manifest of BUILTIN_CAPABILITY_MANIFESTS) {
      const parsed = CapabilityManifestSchema.parse(manifest);
      expect(ids.has(parsed.capability_id)).toBe(false);
      ids.add(parsed.capability_id);
    }
    expect(ids.size).toBe(BUILTIN_CAPABILITY_MANIFESTS.length);
  });

  it('内置能力全部不联网、无密钥、无账户、无模型依赖（0016-A 确定性能力边界）', () => {
    for (const manifest of BUILTIN_CAPABILITY_MANIFESTS) {
      const parsed = CapabilityManifestSchema.parse(manifest);
      expect(parsed.network_access.enabled).toBe(false);
      expect(parsed.secret_requirements).toEqual([]);
      expect(parsed.account_access.required).toBe(false);
      expect(parsed.model_requirements.required).toBe(false);
      expect(parsed.source_projects).toEqual([]);
      expect(parsed.status).toBe('active');
    }
  });

  it('内置能力写范围不触碰内核数据空间（只允许候选层/场景工作空间/导出目录/文档导入）', () => {
    const kernelDataScopes = ['actions', 'weekly'] as const;
    for (const manifest of BUILTIN_CAPABILITY_MANIFESTS) {
      const parsed = CapabilityManifestSchema.parse(manifest);
      for (const scope of kernelDataScopes) {
        expect(parsed.write_scopes).not.toContain(scope);
      }
    }
  });

  it('内置能力读写范围逐项显式声明（closeout：无缺省授权）', () => {
    for (const manifest of BUILTIN_CAPABILITY_MANIFESTS) {
      expect(manifest.read_scopes, manifest.capability_id).toBeDefined();
      expect(manifest.write_scopes, manifest.capability_id).toBeDefined();
    }
  });
});

describe('M5A closeout 收紧（裁决 m01221）', () => {
  const baseCard = {
    project_id: 'openmaic',
    name: 'OpenMAIC',
    repository_url: 'https://github.com/example/openmaic',
    canonical_repository_url: 'https://github.com/example/openmaic',
    commit_sha: 'a'.repeat(40),
    license: 'MIT',
    technology_stack: ['typescript'],
    capabilities: ['学习场景引擎'],
    external_services: [],
    data_collected: [],
    security_model: '本地运行，无遥测',
    maintenance_status: { summary: '活跃', checked_at: '2026-11-17T00:00:00.000Z' },
    adoptable_parts: [],
    forbidden_parts: [],
    recommended_integration_mode: 'L3' as const,
    integration_rationale: 'M5B 学习场景候选',
    reviewed_at: { reviewed_on: '2026-11-17', reviewer: 'YG' },
  };

  it('反例一（幽灵项目）：Manifest 引用未登记项目 → ERR_CAPABILITY_PROJECT_NOT_REGISTERED；登记事实卡后放行', () => {
    const registry = createCapabilityRegistry();
    expect(() => registry.register(makeManifest({ capability_id: 'cap.ext', source_projects: ['ghost-project'] }))).toThrow(
      'ERR_CAPABILITY_PROJECT_NOT_REGISTERED',
    );
    registry.registerReferenceCard(baseCard);
    expect(() => registry.register(makeManifest({ capability_id: 'cap.ext', source_projects: ['openmaic'] }))).not.toThrow();
    expect(registry.getReferenceCard('openmaic')?.commit_sha).toBe(baseCard.commit_sha);
  });

  it('反例一（重复项目 / commit SHA 漂移）：同项目重复登记 fail-closed，漂移单独识别', () => {
    const registry = createCapabilityRegistry();
    registry.registerReferenceCard(baseCard);
    expect(() => registry.registerReferenceCard({ ...baseCard })).toThrow('ERR_CAPABILITY_ALREADY_REGISTERED');
    expect(() =>
      registry.registerReferenceCard({ ...baseCard, commit_sha: 'b'.repeat(40) }),
    ).toThrow('ERR_CAPABILITY_PROJECT_DRIFT');
  });

  it('反例二（返回值篡改）：get/require/list/getAuditLog 返回深冻结对象，篡改抛 TypeError 且内部状态不变', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ capability_id: 'cap.frozen', read_scopes: ['knowledge'] }));
    const manifest = registry.get('cap.frozen')!;
    expect(() => {
      (manifest as { status: string }).status = 'disabled';
    }).toThrow(TypeError);
    expect(() => {
      (manifest.read_scopes as string[]).push('weekly');
    }).toThrow(TypeError);
    expect(() => {
      (manifest.network_access.allowlist as string[]).push('evil.com');
    }).toThrow(TypeError);
    const listed = registry.list();
    expect(() => (listed as CapabilityManifestInput[]).pop()).toThrow(TypeError);
    const log = registry.getAuditLog();
    expect(() => (log as unknown as { length: number }).length = 0).toThrow(TypeError);
    // 内部状态未被波及
    expect(registry.require('cap.frozen').status).toBe('active');
    expect(registry.require('cap.frozen').read_scopes).toEqual(['knowledge']);
  });

  it('反例三（假关闭联网却带域名）：network=false 携带 domains → ERR_PAYLOAD；network=true 缺 domains → ERR_PAYLOAD；域名严格规范化', () => {
    const registry = createCapabilityRegistry();
    registry.register(
      makeManifest({ capability_id: 'cap.net', network_access: { enabled: true, allowlist: ['api.example.com'] } }),
    );
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.net', caller: 'scene:test', network: false, network_domains: ['evil.com'] }),
    ).toThrow('ERR_PAYLOAD');
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.net', caller: 'scene:test', network: true }),
    ).toThrow('ERR_PAYLOAD');
    // 规范化：大小写/首尾空白/结尾点被接受并归一；scheme/port/path 拒绝
    expect(normalizeNetworkDomain('  API.Example.COM. ')).toBe('api.example.com');
    expect(() => normalizeNetworkDomain('http://evil.com')).toThrow('ERR_PAYLOAD');
    expect(() => normalizeNetworkDomain('evil.com:443')).toThrow('ERR_PAYLOAD');
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.net',
        caller: 'scene:test',
        network: true,
        network_domains: ['  API.Example.COM. '],
      }),
    ).not.toThrow();
  });

  it('反例四（缺省写范围）：未显式声明 write_scopes 的能力，写候选层也被拒绝', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ capability_id: 'cap.nowrite' })); // 未声明任何 write_scopes
    expect(CapabilityManifestSchema.parse(makeManifest()).write_scopes).toEqual([]);
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.nowrite', caller: 'scene:test', write_scopes: ['candidates'] }),
    ).toThrow('ERR_CAPABILITY_SCOPE_DENIED');
    expect(() => registry.assertInvocation({ capability_id: 'cap.nowrite', caller: 'scene:test' })).not.toThrow();
  });

  it('审计卫生：阻断与放行记录只含稳定码与数量，不泄漏原始域名/用途文本', () => {
    const registry = createCapabilityRegistry();
    registry.register(
      makeManifest({
        capability_id: 'cap.audit',
        network_access: { enabled: true, allowlist: ['allowed.example.net'] },
      }),
    );
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.audit',
        caller: 'scene:test',
        network: true,
        network_domains: ['secret-domain.example.net'],
      }),
    ).toThrow('ERR_CAPABILITY_NETWORK_DENIED');
    registry.assertInvocation({ capability_id: 'cap.audit', caller: 'scene:test', purpose: '含敏感信息的用途原文' });
    const log = registry.getAuditLog();
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain('secret-domain.example.net');
    expect(serialized).not.toContain('含敏感信息的用途原文');
    expect(log[0].detail).toBe('requested_domains=1 outside_allowlist=1');
    expect(log[0].reason_code).toBe('ERR_CAPABILITY_NETWORK_DENIED');
    expect(log[1].decision).toBe('allowed');
    // 放行审计现在携带申报范围的稳定码（P0-2 收紧：审计可核对实际申报的 read/write scopes），
    // 仍不得包含 purpose 原文或域名等敏感文本（上方 serialized 断言已覆盖）。
    expect(log[1].detail).toBe('read_scopes= write_scopes=');
  });

  it('调用请求格式收紧：caller 格式/长度、purpose 长度与控制字符、未知字段一律 ERR_PAYLOAD', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ capability_id: 'cap.fmt' }));
    expect(() => registry.assertInvocation({ capability_id: 'cap.fmt', caller: 'bad caller!' })).toThrow('ERR_PAYLOAD');
    expect(() => registry.assertInvocation({ capability_id: 'cap.fmt', caller: '-starts-with-dash' })).toThrow('ERR_PAYLOAD');
    expect(() => registry.assertInvocation({ capability_id: 'cap.fmt', caller: 'x'.repeat(121) })).toThrow('ERR_PAYLOAD');
    expect(() => registry.assertInvocation({ capability_id: 'cap.fmt', caller: 'scene:test', purpose: 'x'.repeat(301) })).toThrow(
      'ERR_PAYLOAD',
    );
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.fmt', caller: 'scene:test', purpose: 'bad\u0007bell' } as never),
    ).toThrow('ERR_PAYLOAD');
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.fmt', caller: 'scene:test', evil_extra: 1 } as never),
    ).toThrow('ERR_PAYLOAD');
    expect(() => registry.assertInvocation({ capability_id: 'cap.fmt', caller: 'scene:test', purpose: 'ok' })).not.toThrow();
  });
});

describe('M5A P0 修补（裁决 m01316）', () => {
  it('反例：非法路径 caller 被拒后，审计只记固定占位符，不回显原始输入', () => {
    const registry = createCapabilityRegistry();
    registry.register(makeManifest({ capability_id: 'cap.p0' }));
    expect(() =>
      registry.assertInvocation({ capability_id: 'cap.p0', caller: 'C:\\private\\token.txt' }),
    ).toThrow('ERR_PAYLOAD');
    const log = registry.getAuditLog();
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      capability_id: '(unspecified)',
      caller: '(invalid)',
      decision: 'denied',
      reason_code: 'ERR_PAYLOAD',
    });
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain('token.txt');
    expect(serialized).not.toContain('private');
  });

  it('反例：大小写/尾点不同的同一域名，登记侧与调用侧归一后正常匹配', () => {
    const registry = createCapabilityRegistry();
    const mixed = registry.register(
      makeManifest({
        capability_id: 'cap.case',
        network_access: { enabled: true, allowlist: ['API.Example.COM.'] },
      }),
    );
    // 登记时即完成规范化
    expect(mixed.network_access.allowlist).toEqual(['api.example.com']);
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.case',
        caller: 'scene:test',
        network: true,
        network_domains: ['api.example.com'],
      }),
    ).not.toThrow();
    // 反向：登记小写、请求带大写与尾点，同样命中
    const lower = registry.register(
      makeManifest({
        capability_id: 'cap.case2',
        network_access: { enabled: true, allowlist: ['api.example.com'] },
      }),
    );
    expect(lower.network_access.allowlist).toEqual(['api.example.com']);
    expect(() =>
      registry.assertInvocation({
        capability_id: 'cap.case2',
        caller: 'scene:test',
        network: true,
        network_domains: ['API.Example.COM.'],
      }),
    ).not.toThrow();
  });

  it('白名单登记即规范化：规范化后重复的域名 fail-closed 拒绝', () => {
    const registry = createCapabilityRegistry();
    expect(() =>
      registry.register(
        makeManifest({
          capability_id: 'cap.dup',
          network_access: { enabled: true, allowlist: ['api.example.com', 'API.Example.COM'] },
        }),
      ),
    ).toThrow('ERR_PAYLOAD');
  });
});
