// @persistence-group: browser_storage
// 持久化归属：Browser 后端（localStorage/IndexedDB），不具 hard-delete 资格。
// 复判裁决：Browser 持久化整组豁免，逐写点不接入 PersistenceGate。

import { lazy, Suspense, useState, useEffect, useRef, useMemo } from 'react';
import { KernelProvider } from './lib/kernel-context';
import { Sidebar, type PageKey } from './components/Sidebar';
import { GlobalSearch } from './components/GlobalSearch';
import type { SearchDoc } from './lib/global-search';
import { ConfirmationCenterPage } from './pages/ConfirmationCenterPage';
import { useKernel } from './lib/kernel-context';
import { TopBar } from './components/TopBar';
import { Mascot } from './components/Mascot';
import { AssistantPanel } from './components/AssistantPanel';
import { CrossSceneTaskDialog } from './components/CrossSceneTaskDialog';
import type { CrossScenePlanSource } from './lib/cross-scene-plan';
import { WorkspacePage } from './components/WorkspacePage';
import { ChatPanel, type ChatMode } from './components/ChatPanel';
import type { ChatWorkbenchSeed } from './components/WorkbenchPlanEditor';
import { QuickRecord } from './components/QuickRecord';
import { CommitmentWizard } from './components/CommitmentWizard';
import { loadSettings } from './lib/themes';
import { type AppearanceSettings } from './components/AppearancePanel';
import { AppearancePopover } from './components/AppearancePopover';
import { ProfilePage } from './pages/ProfilePage';
import { DocumentImport, type ScheduleIntake } from './components/DocumentImport';
import { DocumentLibrary } from './components/DocumentLibrary';
import { WeeklyReview } from './components/WeeklyReview';
import { SyllabusCandidates } from './components/SyllabusCandidates';
import { LocalErasureConverge } from './components/LocalErasureConverge';
import { McpSharingPublisher } from './components/McpSharingPublisher';
import { AgentRunQueueTicker } from './components/AgentRunQueueTicker';
import { NowPage } from './pages/NowPage';
import { GrowthPage } from './pages/GrowthPage';
import { KnowledgeWorkbench } from './pages/KnowledgeWorkbench';
import { ScenarioWorkbench } from './pages/ScenarioWorkbench';
import { createWorkbenchSession, getWorkbenchSession, listWorkbenchSessions } from './lib/workbench-session';
import { KEYS, matchKey } from './lib/keyboard';
import { OPEN_ARCHIVE_EVENT } from './lib/open-archive';
import type { OrbShape } from './components/Orb';

/* 主视觉沙漏（D-05）：App 级背景层，懒加载；morphTarget 随页面切换（此刻=沙漏 ⧗ ↔ 成长=沙聚成旋） */
const HourglassHero = lazy(() => import('./components/hourglass/HourglassHero'));
/* 工作面粒子云（此刻 / 成长 之外的九页）：与设计校样同一套场函数，只铺背景画布 */

/* 长期场景实例页（P2-2）：懒加载——它底部嵌着 M4E 原型，原型依赖 .cjs 双，vite dev 不转换，仅生产构建可用 */
const SceneInstancesPage = lazy(() => import('./pages/SceneInstancesPage').then((m) => ({ default: m.SceneInstancesPage })));
const KnowledgeMapPage = lazy(() => import('./pages/KnowledgeMapPage').then((m) => ({ default: m.KnowledgeMapPage })));

/* 外部 Skill 接入页（P11）：懒加载，只在用户进入「能力」时加载 */
const ExternalSkillsPage = lazy(() =>
  import('./pages/ExternalSkillsPage').then((m) => ({ default: m.ExternalSkillsPage })),
);

/* 能力证据页（P5）：懒加载，只在用户进入「证据」时加载 */
const CapabilityEvidencePage = lazy(() =>
  import('./pages/CapabilityEvidencePage').then((m) => ({ default: m.CapabilityEvidencePage })),
);

/* 跨场景多视角汇总页（P8）：懒加载，只在用户进入「汇总」时加载 */
const SceneSynthesisPage = lazy(() =>
  import('./pages/SceneSynthesisPage').then((m) => ({ default: m.SceneSynthesisPage })),
);

/* 页面主标题（demo 已签认文案；随页面切换换场） */
const HERO_COPY: Record<'now' | 'workspace' | 'growth' | 'knowledge' | 'knowledge-map' | 'confirmations' | 'scenes' | 'synthesis' | 'workbench' | 'evidence' | 'skills' | 'profile', { title: string; sub: string }> = {
  profile: { title: '', sub: '' },
  workspace: { title: '', sub: '' },
  now: { title: '', sub: '' },
  growth: { title: '', sub: '' },
  confirmations: { title: '', sub: '' },
  knowledge: {
    title: '',
    sub: '',
  },
  'knowledge-map': {
    title: '',
    sub: '',
  },
  scenes: {
    title: '',
    sub: '',
  },
  synthesis: {
    title: '',
    sub: '',
  },
  workbench: {
    title: '',
    sub: '',
  },
  skills: {
    title: '添加和管理工具',
    sub: '看清来源和权限，再决定要不要使用。',
  },
  evidence: {
    title: '做过的事，看得见',
    sub: '记一次实践和当时的收获，需要时再导出。',
  },
};

function AppShell() {
  const [page, setPage] = useState<PageKey>('now');
  // 「我的」页默认停在知识卡；从「档案还没存到本机」这类入口进来时，直接落到模型与数据（档案位置在那里）。
  const [profileView, setProfileView] = useState<'knowledge' | 'model-data'>('knowledge');
  // B5a：对话是路由级独立全页（page='chat'），不再是浮层；lastNonChat 记录返回落点
  const lastNonChat = useRef<PageKey>('now');
  // 带明确意图进入对话（此刻页"开始思辨/拆步骤/聊聊"）：非 null 时 ChatPanel 挂载即开新空对话并预置该模式；null=普通进入
  const [chatEntryMode, setChatEntryMode] = useState<ChatMode | null>(null);
  // 随意图入口带入的开场文本（问题枝条把问题与选中证据带入思辨），只预填输入框不自动发送
  const [chatEntrySeed, setChatEntrySeed] = useState<string | null>(null);
  // 随意图入口带入的显式情境 id（问题枝条勾选的证据落成 context_input），由主进程判敏感与授权
  const [chatEntryCarry, setChatEntryCarry] = useState<string[] | null>(null);
  // W5：从指定回复创建的工作台与对象深链；同一回复只对应一个 session_id。
  const [workbenchSessionSeed, setWorkbenchSessionSeed] = useState<string | null>(null);
  const workbenchByMessage = useRef<Record<string, string>>({});
  const [workbenchMessageIds, setWorkbenchMessageIds] = useState<string[]>([]);
  const [workbenchOrigin, setWorkbenchOrigin] = useState<{ threadId: string; messageId: string } | null>(null);
  const [chatFocusMessageId, setChatFocusMessageId] = useState<string | null>(null);
  const [sceneInstanceSeed, setSceneInstanceSeed] = useState<string | null>(null);
  // A3：从一条回复（或场景页）发起跨场景任务时的起点文本、来源回复与生成后的汇总 id。
  const [crossSceneSeed, setCrossSceneSeed] = useState<{ text: string; source: CrossScenePlanSource | null } | null>(null);
  const [synthesisSeed, setSynthesisSeed] = useState<string | null>(null);
  const [settings, setSettings] = useState<AppearanceSettings>(loadSettings);
  const [collapsed, setCollapsed] = useState(false);
  const [recordOpen, setRecordOpen] = useState(false);
  const [commitmentOpen, setCommitmentOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [libraryOpen, setLibraryOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [scheduleRequest, setScheduleRequest] = useState<string | null>(null);
  const [syllabusOpen, setSyllabusOpen] = useState(false);
  // S3：从「导入文档 → 提取行动安排」带进大纲面板的已解析文本（不必再选一次文件）
  const [syllabusSeed, setSyllabusSeed] = useState<ScheduleIntake | null>(null);
  const [assistantOpen, setAssistantOpen] = useState(false);
  const [assistantTab, setAssistantTab] = useState<'chat' | 'runs' | 'permissions'>('chat');
  const assistantTriggerRef = useRef<HTMLButtonElement | null>(null);
  // S1 全局搜索：面板由 App 持有，任何页面都能唤起
  const [searchOpen, setSearchOpen] = useState(false);
  const searchTriggerRef = useRef<HTMLElement | null>(null);
  const { kernel, version } = useKernel();

  const dark = settings.dark;

  // 应用主题
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    document.documentElement.setAttribute('data-theme', settings.theme ?? 'ink-journal');
    document.documentElement.style.setProperty('--color-accent', settings.accentColor);
    document.documentElement.style.setProperty('--paper-texture-opacity', settings.paperTexture ? '0.035' : '0');
    document.documentElement.setAttribute('data-reduced-motion', settings.reducedMotion === true ? 'true' : 'false');
    try {
      localStorage.setItem('gp:dark', dark ? '1' : '0');
      localStorage.setItem('gp:appearance', JSON.stringify(settings));
    } catch { /* ignore */ }
  }, [dark, settings]);

  function updateSettings(patch: Partial<AppearanceSettings>) {
    setSettings((s) => ({ ...s, ...patch }));
  }

  // 当前页标记：供 CSS 让位（如待确认药丸在对话全页上移让出输入区）
  useEffect(() => {
    document.documentElement.dataset.gpPage = page;
  }, [page]);

  // 存储门统一入口：任何页面上的「把档案存到本机」都落到同一处（我的 → 模型与数据）。
  useEffect(() => {
    const onOpenArchive = () => {
      setProfileView('model-data');
      navigate('profile');
    };
    window.addEventListener(OPEN_ARCHIVE_EVENT, onOpenArchive);
    return () => window.removeEventListener(OPEN_ARCHIVE_EVENT, onOpenArchive);
  }, [navigate]);

  // 重启后按主进程保存的消息身份恢复“继续工作台”，不依赖 renderer 内存。
  useEffect(() => {
    if (page !== 'chat') return;
    let cancelled = false;
    void listWorkbenchSessions().then((sessions) => {
      if (cancelled) return;
      const ids = new Set<string>();
      for (const session of sessions) {
        if (!session.source_thread_id || !session.source_message_id) continue;
        workbenchByMessage.current[`${session.source_thread_id}:${session.source_message_id}`] = session.session_id;
        ids.add(session.source_message_id);
      }
      setWorkbenchMessageIds([...ids]);
    }).catch(() => { /* 点击时仍会权威重查；读取失败不得据此另建对象 */ });
    return () => { cancelled = true; };
  }, [page]);

  // B5a：对话作为独立路由。打开时记住来源页，关闭/返回时回到来源页
  function openAssistant(tab: 'chat' | 'runs' | 'permissions' = 'chat') {
    assistantTriggerRef.current = document.activeElement as HTMLButtonElement | null;
    setAssistantTab(tab);
    setAssistantOpen(true);
  }
  function closeAssistant() {
    setAssistantOpen(false);
    requestAnimationFrame(() => assistantTriggerRef.current?.focus());
  }

  // S1：搜索面板的开关；关闭时把焦点还给触发它的那个按钮（侧栏搜索 / 快捷键无锚点则跳过）
  function openSearch() {
    searchTriggerRef.current = document.activeElement as HTMLElement | null;
    setSearchOpen(true);
  }
  function closeSearch() {
    setSearchOpen(false);
    const back = searchTriggerRef.current;
    if (back && typeof back.focus === 'function') requestAnimationFrame(() => back.focus());
  }
  /**
   * 打开一条搜索结果。落点规则：
   * - 对话线程 → 进对话页（focusMessageId 不适用线程，故只切页）
   * - 其余按 doc.page 切页；知识/资料都在知识页，行动/承诺/问题/记录在工作空间。
   * 这里不做「页面内深链滚动」——那些页面尚无稳定的按 id 定位协议，
   * 伪造一个滚动位置比停在页面上更让人困惑。
   */
  function openSearchHit(doc: SearchDoc) {
    setSearchOpen(false);
    if (doc.open?.kind === 'thread') {
      openChat();
      return;
    }
    navigate(doc.page);
  }

  // 待确认条数：侧栏徽标用。与 ConfirmationBar 同源（pending + 暂缓到期），
  // 暂缓未到期的不计入——徽标不该变成催促器。
  const pendingCount = useMemo(
    () => kernel.getPendingProposals().length + kernel.getDueDeferredProposals().length,
    [kernel, version],
  );
  function openChat(mode?: ChatMode, seedText?: string, carryContextIds?: string[]) {
    if (mode) setChatEntryMode(mode); else setChatEntryMode(null);
    setChatEntrySeed(seedText ?? null);
    setChatEntryCarry(carryContextIds && carryContextIds.length > 0 ? [...carryContextIds] : null);
    setChatFocusMessageId(null);
    setPage((cur) => { if (cur !== 'chat') lastNonChat.current = cur; return 'chat'; });
  }
  function closeChat() {
    setPage(lastNonChat.current === 'chat' ? 'now' : lastNonChat.current);
  }
  function navigate(p: PageKey) {
    if (p !== 'chat') lastNonChat.current = p;
    setPage(p);
  }

  /**
   * 从「我的 → TimeRing MCP」跳到「此刻」的时间规划卡片并滚到位。
   * 面板在空态时只说「先去排期」，但排期卡片在页面很下面，用户找不到入口——
   * 这里做一次显式定位，让「去排期」真的落到那一栏。
   */
  function focusTimePlan() {
    let tries = 0;
    const tick = () => {
      const el = document.querySelector('[data-testid="gp-time-plan"]');
      if (el) {
        el.scrollIntoView({ block: 'start', behavior: 'smooth' });
        (el as HTMLElement).setAttribute('data-focused', '1');
        window.setTimeout(() => (el as HTMLElement).removeAttribute('data-focused'), 2400);
        return;
      }
      tries += 1;
      if (tries < 40) window.setTimeout(tick, 50);
    };
    window.setTimeout(tick, 0);
  }

  // W5：指定回复的稳定身份贯穿改名、双击、失败重试；只有拿到真实本地回执才离开原讨论。
  async function openWorkbenchFromChat(seed: ChatWorkbenchSeed) {
    const proposalKey = `${seed.threadId}:${seed.messageId}`;
    let existingId = workbenchByMessage.current[proposalKey];
    if (!existingId) {
      const sessions = await listWorkbenchSessions();
      const match = sessions
        .filter((session) => session.source_thread_id === seed.threadId && session.source_message_id === seed.messageId)
        .sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))[0];
      existingId = match?.session_id;
    }
    if (existingId) {
      workbenchByMessage.current[proposalKey] = existingId;
      setWorkbenchMessageIds((ids) => ids.includes(seed.messageId) ? ids : [...ids, seed.messageId]);
      setWorkbenchSessionSeed(existingId);
      setWorkbenchOrigin({ threadId: seed.threadId, messageId: seed.messageId });
      navigate('workbench');
      return;
    }
    const resp = await createWorkbenchSession({
      title: seed.title || '临时工作台',
      requestText: seed.requestText,
      origin: 'chat',
      sourceThreadId: seed.threadId,
      sourceMessageId: seed.messageId,
      idempotencyKey: `chat-workbench:${proposalKey}`,
    });
    const sessionId = resp.session?.session_id;
    if (!sessionId) throw new Error('本地回执缺少工作台标识');
    workbenchByMessage.current[proposalKey] = sessionId;
    setWorkbenchMessageIds((ids) => ids.includes(seed.messageId) ? ids : [...ids, seed.messageId]);
    setWorkbenchSessionSeed(sessionId);
    setWorkbenchOrigin({ threadId: seed.threadId, messageId: seed.messageId });
    navigate('workbench');
  }

  function openWorkspaceItem(kind: 'workbench' | 'scenes', id: string) {
    if (kind === 'workbench') {
      setWorkbenchSessionSeed(id);
      setWorkbenchOrigin(null);
      navigate('workbench');
      void getWorkbenchSession(id).then((session) => {
        if (session?.source_thread_id && session.source_message_id) {
          setWorkbenchOrigin({ threadId: session.source_thread_id, messageId: session.source_message_id });
        }
      }).catch(() => { /* 工作台仍按ID打开；来源不可读时不伪造返回目标 */ });
    } else {
      setSceneInstanceSeed(id);
      navigate('scenes');
    }
  }

  function returnToDiscussion() {
    setChatEntryMode(null);
    setChatEntrySeed(null);
    setChatEntryCarry(null);
    setChatFocusMessageId(workbenchOrigin?.messageId ?? null);
    setPage('chat');
  }

  // 全局快捷键
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (syllabusOpen) return; // 原生对话框接管 Esc
      // 搜索面板开着时，快捷键让位给面板自己的键盘处理（Esc/上下/Enter）
      if (matchKey(e, KEYS.global.search)) {
        e.preventDefault();
        if (searchOpen) closeSearch(); else openSearch();
        return;
      }
      if (matchKey(e, KEYS.global.quickRecord)) {
        e.preventDefault();
        setRecordOpen(true);
      }
      if (matchKey(e, KEYS.global.chat)) {
        e.preventDefault();
        openAssistant();
      }
      if (matchKey(e, KEYS.dialog.close)) {
        if (searchOpen) closeSearch();
        else if (assistantOpen) closeAssistant();
        else if (appearanceOpen) setAppearanceOpen(false);
        else if (commitmentOpen) setCommitmentOpen(false);
        else if (recordOpen) setRecordOpen(false);
        else if (page === 'chat') closeChat();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [recordOpen, page, appearanceOpen, commitmentOpen, assistantOpen, searchOpen, syllabusOpen]);

  const appearanceButtonRef = useRef<HTMLButtonElement>(null);
  const titles: Record<PageKey, string> = {
    now: '此刻',
    workspace: '工作空间',
    growth: '成长',
    knowledge: '知识',
    'knowledge-map': '知识地图',
    confirmations: '待确认',
    scenes: '场景',
    synthesis: '汇总',
    workbench: '工作台',
    evidence: '证据',
    skills: '能力',
    chat: '对话与思考',
    profile: '我的',
  };

  // 旧几何底纹关闭；常驻云场单独承载时间形态。
  return (
    <div
        className="gp-app"
        data-gp-page={page}
        data-time-field="cloud"
        style={{ display: 'flex', minHeight: '100vh', position: 'relative' }}
      >
      {/* 全窗口氛围层（D-21/D-23）：光斑铺满底色，侧栏/主区/对话页共享同一氛围——消除割裂 */}
      <div className="gp-bgfx" aria-hidden="true">
        <span className="gp-bg-orb o1" />
        <span className="gp-bg-orb o2" />
        <span className="gp-bg-orb o3" />
        <span className="gp-glow-ground" />
      </div>

      <Sidebar
        current={page}
        onNavigate={(target) => { if (target === 'workbench') { setWorkbenchSessionSeed(null); setWorkbenchOrigin(null); } navigate(target); }}
        onOpenAssistant={() => openAssistant()}
        onOpenSyllabus={() => setSyllabusOpen(true)}
        onOpenProfile={() => navigate('profile')}
        onOpenSearch={openSearch}
        pendingCount={pendingCount}
        collapsed={collapsed}
        onToggleCollapse={() => setCollapsed((c) => !c)}
      />

      <div className="gp-cloud-host" style={{ flex: 1, display: 'flex', flexDirection: 'column', minWidth: 0, position: 'relative', zIndex: 'var(--z-content)' }}>
        <Suspense fallback={null}>
          <HourglassHero backdrop morphTarget={0} form={page} paused={settings.reducedMotion === true} />
        </Suspense>
        {page === 'chat' ? (
          // B5a：对话与思考——路由级独立全页，铺满主内容列（无遮罩、无半屏弹层）
          <div style={{ flex: 1, position: 'relative', minHeight: 0, overflow: 'hidden' }}>
            <ChatPanel
              pageMode
              open
              entryMode={chatEntryMode}
              entrySeedText={chatEntrySeed}
              entryCarryContextIds={chatEntryCarry}
              focusMessageId={chatFocusMessageId}
              onClose={closeChat}
              onOpenSettings={() => navigate('profile')}
              onStartWorkbench={openWorkbenchFromChat}
              onStartCrossScene={(seed) => setCrossSceneSeed({
                text: seed.text,
                source: {
                  kind: 'chat_reply',
                  conversation_id: seed.conversationId,
                  message_id: seed.messageId,
                  excerpt: seed.excerpt,
                },
              })}
              createdWorkbenchMessageIds={workbenchMessageIds}
              onOpenArchive={() => { setProfileView('model-data'); navigate('profile'); }}
            />
          </div>
        ) : (
          <>
            <TopBar
              title={titles[page]}
              dark={dark}
              appearanceOpen={appearanceOpen}
              appearanceButtonRef={appearanceButtonRef}
              onRecord={() => setRecordOpen(true)}
              onOpenAppearance={() => setAppearanceOpen(true)}
            />

            {/* 主内容区：沙漏背景层（内容浮于其上）+ 可滚动内容列；氛围光斑已上移全窗口 */}
            <div style={{ flex: 1, position: 'relative', minHeight: 0, overflow: 'hidden' }}>
              <div className="gp-content-scroll">
                {HERO_COPY[page].title && <div key={page} className="gp-hero-caption gp-hero-caption--overlay">
                  <strong>{HERO_COPY[page].title}</strong>
                  <span>{HERO_COPY[page].sub}</span>
                </div>}
                <main style={{
                  padding: 'var(--spacing-md) var(--spacing-xl) 120px',
                  maxWidth: 'var(--layout-content-max)',
                  width: '100%',
                  margin: '0 auto',
                }}>
                  <div key={page} className="gp-page-enter" style={{ display: 'flex', flexDirection: 'column', gap: 'var(--spacing-section)' }}>
                    {page === 'workspace' && <WorkspacePage
                      onNewWorkbench={() => { setWorkbenchSessionSeed(null); setWorkbenchOrigin(null); navigate('workbench'); }}
                      onOpenScenes={() => { setSceneInstanceSeed(null); navigate('scenes'); }}
                      onOpenSynthesis={() => navigate('synthesis')}
                      onOpenItem={openWorkspaceItem}
                      onOpenChat={() => openChat('organize')}
                    />}
                    {page === 'now' && <NowPage scheduleRequest={scheduleRequest} onScheduleOpened={() => setScheduleRequest(null)} onOpenSyllabus={() => setSyllabusOpen(true)} onOpenChat={(mode, seedText, carryIds) => openChat(mode ?? 'organize', seedText, carryIds)} onCommitment={() => setCommitmentOpen(true)} onOpenScene={(id) => { setSceneInstanceSeed(id); navigate('scenes'); }} onStartWork={() => { setWorkbenchSessionSeed(null); setWorkbenchOrigin(null); navigate('workbench'); }} />}
                    {page === 'growth' && <GrowthPage onOpenReview={() => setReviewOpen(true)} onCommitment={() => setCommitmentOpen(true)} onOpenEvidence={() => navigate('evidence')} />}
                    {page === 'knowledge' && <KnowledgeWorkbench onOpenChat={(mode, seedText) => openChat(mode, seedText)} onOpenImport={() => setImportOpen(true)} onOpenLibrary={() => setLibraryOpen(true)} onOpenSyllabus={() => setSyllabusOpen(true)} />}
                    {page === 'knowledge-map' && (
                      <Suspense fallback={<div style={{ color: 'var(--color-text-muted)' }}>知识地图加载中…</div>}>
                        <KnowledgeMapPage onOpenArchive={() => { setProfileView('model-data'); navigate('profile'); }} />
                      </Suspense>
                    )}
                    {page === 'confirmations' && <ConfirmationCenterPage
                      onNavigate={navigate}
                      onOpenSyllabus={() => setSyllabusOpen(true)}
                      onOpenScene={(id) => { setSceneInstanceSeed(id); navigate('scenes'); }}
                    />}
                    {page === 'workbench' && <ScenarioWorkbench onNavigate={navigate} initialSessionId={workbenchSessionSeed} onReturnToChat={workbenchOrigin ? returnToDiscussion : undefined} />}
                    {page === 'scenes' && (
                      <Suspense fallback={<div style={{ color: 'var(--color-text-muted)' }}>场景加载中…</div>}>
                        <SceneInstancesPage initialInstanceId={sceneInstanceSeed} onStartCrossScene={(text) => setCrossSceneSeed({ text, source: null })} />
                      </Suspense>
                    )}
                    {page === 'synthesis' && (
                      <Suspense fallback={<div style={{ color: 'var(--color-text-muted)' }}>汇总加载中…</div>}>
                        <SceneSynthesisPage onNavigate={navigate} initialSynthesisId={synthesisSeed} />
                      </Suspense>
                    )}
                    {page === 'profile' && <ProfilePage initialView={profileView} onOpenWeekly={() => setReviewOpen(true)} onNavigate={(target) => { if (target === 'chat') openChat(); else if (target === 'scenes') { setSceneInstanceSeed(null); navigate('scenes'); } else if (target === 'now') { navigate('now'); focusTimePlan(); } }} />}
                    {page === 'evidence' && (
                      <Suspense fallback={<div style={{ color: 'var(--color-text-muted)' }}>证据加载中…</div>}>
                        <CapabilityEvidencePage onNavigate={(next) => setPage(next)} />
                      </Suspense>
                    )}
                    {page === 'skills' && (
                      <Suspense fallback={<div style={{ color: 'var(--color-text-muted)' }}>能力加载中…</div>}>
                        <ExternalSkillsPage />
                      </Suspense>
                    )}
                  </div>
                </main>
              </div>
            </div>
          </>
        )}
      </div>

      {/* 吉祥物：对话全页不显示（D-18）——对话本身就是与它的交流场 */}
      {page !== 'chat' && <Mascot shape={settings.orbShape as OrbShape} onClick={() => openAssistant()} />}
      <AssistantPanel open={assistantOpen} tab={assistantTab} onTabChange={setAssistantTab} onClose={closeAssistant} onOpenScene={(id) => { setAssistantOpen(false); setSceneInstanceSeed(id); navigate('scenes'); }} onNavigate={(target) => { setAssistantOpen(false); if (target === 'chat') openChat(); else navigate(target); }} />
      <CrossSceneTaskDialog
        open={crossSceneSeed !== null}
        seedText={crossSceneSeed?.text ?? ''}
        source={crossSceneSeed?.source ?? null}
        onClose={() => setCrossSceneSeed(null)}
        onCreated={(synthesisId) => {
          setCrossSceneSeed(null);
          setSynthesisSeed(synthesisId);
          navigate('synthesis');
        }}
      />

      <GlobalSearch open={searchOpen} onClose={closeSearch} onOpenHit={openSearchHit} />
      <QuickRecord open={recordOpen} onClose={() => setRecordOpen(false)} />
      <CommitmentWizard open={commitmentOpen} onClose={() => setCommitmentOpen(false)} />
      <AppearancePopover
        open={appearanceOpen}
        settings={settings}
        onChange={updateSettings}
        onClose={() => setAppearanceOpen(false)}
        triggerRef={appearanceButtonRef}
      />
      <DocumentImport
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onExtractSchedule={(intake) => {
          // S3：同一份解析的另一个出口——不存资料，直接进大纲候选
          setSyllabusSeed(intake);
          setSyllabusOpen(true);
        }}
      />
      {libraryOpen && <DocumentLibrary onClose={() => setLibraryOpen(false)} />}
      <WeeklyReview open={reviewOpen} onClose={() => setReviewOpen(false)} />
      {syllabusOpen && (
        <SyllabusCandidates
          seed={syllabusSeed}
          onPlan={(actionId) => {
            setSyllabusOpen(false);
            setSyllabusSeed(null);
            setScheduleRequest(actionId ?? null);
            navigate('now');
            focusTimePlan();
          }}
          onClose={() => {
            setSyllabusOpen(false);
            // 关掉就清掉 seed，避免下次从侧栏打开时又自动预览同一份旧文本
            setSyllabusSeed(null);
          }}
        />
      )}
    </div>
  );
}

export default function App() {
  return (
    <KernelProvider>
      {/* 擦除收敛：正式擦除完成后，把本机排期/默认耗时里的残留清掉（不渲染界面）。 */}
      <LocalErasureConverge />
      {/* TimeRing MCP：把「今天 + 已授权」推到主进程内存（不渲染界面，默认关闭时主进程拒绝）。 */}
      <McpSharingPublisher />
      {/* 队列心跳：应用重载后仍有排队项时继续推进（不代替用户确认）。 */}
      <AgentRunQueueTicker />
      <AppShell />
    </KernelProvider>
  );
}
