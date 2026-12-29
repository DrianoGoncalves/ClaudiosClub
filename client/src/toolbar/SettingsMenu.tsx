import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CONTEXT_SWITCHES, type AppConfig, type BoardBackground, type ContextSwitch, type Project, type RetentionPreview, type SendPriority, type UiLevel, type UsageStop, type Workspace } from '../../../shared/model';
import { formatBytes } from '../detail/attachmentFiles';
import { WorkspacesEditor } from '../office/WorkspacesSettings';
import { McpServers } from '../office/McpServers';
import { api, type CodexModelsState } from '../api';
import { bareVersion } from '../format';
import { useTheme, useThemePref, type ThemePref } from '../theme';
import { useChatDetail } from '../chat/chatDetail';
import { LOCALES, locale, setLocale, t, type Locale } from '../i18n';
import { OPEN_SETTINGS_EVENT } from './openSettings';
import { ExtensionControls } from './ExtensionControls';
import { ChromeTokenField } from './ChromeTokenField';
import { ActionsMeterControl } from '../actionsMeter/ActionsMeterControl';
import { PairControls } from './PairControls';
import { useSystemMonitor } from './SystemMonitor';
import { RolesEditor } from './RolesEditor';
import { useServerAction } from './ServerAction';
import { ThemeBackgrounds } from './ThemeBackgrounds';
import { UpdateControls, useUpdateStatus } from './UpdateNotice';
import { PLAYWRIGHT_BRIDGE_URL } from '../staff/codexEngine';
import { installCodex } from './codexSetup';
import { MAX_CHATS_MAX, RAM_GB_MAX, normalizeMaxChats, normalizeRamGb } from './queueGate';
import { RETENTION_DAYS_MAX, normalizeRetentionDays, previewFor, previewTotal, retentionOrderBroken, skippedProjects } from './retention';
import { TURN_MINUTES_MAX, TURN_TOOLS_MAX, normalizeTurnMinutes, normalizeTurnTools } from './turnCap';
import { askConfirm, isInsideDialog } from '../lib/dialogStore';
import { SIMPLE_GROUPS, SettingBadge, SimpleList, simpleInfo, type SimpleInfo } from './SettingsSimple';
import { ProfilePicker } from './ProfilePicker';
import type { ProfileValues } from '../../../shared/configProfiles';

// Configurações do Claudio’s Club, no jeito das do VS Code: busca no topo, grupos à esquerda e cada item
// com título, descrição e o controle logo abaixo. Abre pelo botão "config" ou com Ctrl+,.

interface Props {
  showArchived: boolean;
  onToggleArchived: (v: boolean) => void;
  archivedCount: number;
  animations: boolean;
  onToggleAnimations: (v: boolean) => void;
  usageStop: UsageStop | null;
  onUsageStop: (stop: UsageStop) => Promise<void>;
  sendWhileBusy: SendPriority | null;
  onSendWhileBusy: (p: SendPriority) => Promise<void>;
  uiLevel: UiLevel | null;
  onUiLevel: (level: UiLevel) => Promise<void>;
  /** Salas de projeto no quadro agora (as que podem ganhar orçamento). */
  rooms: Array<{ id: string; name: string }>;
  boardBackground: BoardBackground | null;
  onBoardBackground: (bg: Partial<BoardBackground>) => Promise<void>;
  /** Orçamento por projeto: % da cota de 7 dias. */
  projectBudgets: Record<string, number> | null;
  onProjectBudget: (projectId: string, budget: number | null) => Promise<void>;
  /** Todos os projetos (o demo já existe?). */
  projects: Project[];
  /** Workspaces (abas do quadro) e o de cada projeto. */
  workspaces: Workspace[] | null;
  projectWorkspaces: Record<string, string> | null;
  onConfig: (config: AppConfig) => void;
  /** Abre a sala de um projeto (o demo, depois de criado). */
  onOpenProject: (projectId: string) => void;
  /** Conversa nova quando o assunto fecha. */
  contextSwitch: ContextSwitch | null;
  /** Títulos de conversa gerados por IA; null = config ainda não chegou (ou o servidor é anterior à opção: o item nem aparece). */
  aiTitles: boolean | null;
  /** Retomar sozinho a conversa que cai por falha passageira; null = config ainda não chegou (ou o servidor é anterior à opção: o item nem aparece). */
  autoRetry: boolean | null;
  /** Parar o servidor quando a última aba fechar; null = config ainda não chegou (ou o servidor é anterior à opção: o item nem aparece). */
  stopOnTabClose: boolean | null;
  /** Otimizar assinatura (folga de cota); null = config ainda não chegou. */
  optimizeQuota: boolean | null;
  /** Continuar sozinho quando o limite de uso volta; null = config ainda não chegou. */
  autoContinue: boolean | null;
  /** Sala do escopo do usuário no quadro; null = config ainda não chegou. */
  showUserScope: boolean | null;
  /** Usar o Codex (GPT); null = config ainda não chegou. */
  codexReview: boolean | null;
  /** Modelo do Codex para perguntar ao GPT; vazio = o padrão do Codex. */
  codexModel: string;
  /** Permitir acesso à internet (Claude e GPT pesquisam na web); null = config ainda não chegou. */
  internetAccess: boolean | null;
  /** Permitir que o GPT (Codex) use o Chrome do usuário; null = config ainda não chegou. */
  codexBrowser: boolean | null;
  /** Bloquear a tela do Club no navegador dos funcionários; null = config ainda não chegou. */
  clubGuard: boolean | null;
  /** Medidor de minutos do GitHub Actions; null = config ainda não chegou (ou o servidor é anterior ao medidor: o item nem aparece). */
  actionsMeter: boolean | null;
  /** Dias parado até o Freela ser arquivado sozinho (0 = nunca); null = config ainda não chegou. */
  freelaArchiveDays: number | null;
  /** Gate de recursos da fila (só o início automático); null = config ainda não chegou. */
  queueGate: Pick<AppConfig, 'resourceGate' | 'minFreeRamGb' | 'cpuGate' | 'maxActiveChats'> | null;
  /** Freio de turno em laço (ferramentas e minutos por turno, 0 = desligado); null = config ainda não chegou. */
  turnCap: Pick<AppConfig, 'maxTurnTools' | 'maxTurnMinutes'> | null;
  /** Conversas antigas (arquivar e apagar); null = config ainda não chegou, ou o servidor é anterior à retenção. */
  retention: Pick<AppConfig, 'archiveAfterDays' | 'deleteAfterDays' | 'retentionDeleteEnabledAt'> | null;
}

type GroupId = 'general' | 'board' | 'chat' | 'roles' | 'mcp' | 'usage' | 'queue' | 'credits';

/** Ordem do menu: o dia a dia primeiro, o que gasta cota e a máquina no meio, o que se configura raramente por último. */
const GROUPS: Array<{ id: GroupId; label: string; intro: string }> = [
  { id: 'general', label: t('toolbar.groupGeneral'), intro: t('toolbar.groupGeneralIntro') },
  { id: 'board', label: t('toolbar.groupBoard'), intro: t('toolbar.groupBoardIntro') },
  { id: 'chat', label: t('toolbar.groupChat'), intro: t('toolbar.groupChatIntro') },
  { id: 'usage', label: t('toolbar.groupUsage'), intro: t('toolbar.groupUsageIntro') },
  { id: 'queue', label: t('toolbar.groupQueue'), intro: t('toolbar.groupQueueIntro') },
  { id: 'roles', label: t('toolbar.groupRoles'), intro: t('toolbar.groupRolesIntro') },
  { id: 'mcp', label: t('mcp.group'), intro: t('mcp.groupIntro') },
  { id: 'credits', label: t('toolbar.groupCredits'), intro: t('toolbar.groupCreditsIntro') },
];

/** Bibliotecas que aparecem na interface. O React Flow pede o crédito, e ele mora aqui em vez de no canto do quadro. */
const CREDITS = [
  { name: 'React Flow', license: 'MIT', url: 'https://reactflow.dev' },
  { name: 'Rough.js', license: 'MIT', url: 'https://roughjs.com' },
  { name: 'CodeMirror', license: 'MIT', url: 'https://codemirror.net' },
  { name: 'Caveat', license: 'SIL OFL 1.1', url: 'https://fonts.google.com/specimen/Caveat' },
];

type SectionId = 'workspaces' | 'colors' | 'display' | 'help' | 'ai' | 'extension' | 'system' | 'retention';

/** Blocos com título dentro de um grupo, nesta ordem. Itens sem bloco vêm antes. */
const SECTIONS: Array<{ id: SectionId; group: GroupId; label: string }> = [
  { id: 'help', group: 'general', label: t('toolbar.sectionHelp') },
  { id: 'ai', group: 'general', label: t('toolbar.sectionAi') },
  { id: 'extension', group: 'general', label: t('ext.section') },
  { id: 'system', group: 'general', label: t('toolbar.sectionSystem') },
  { id: 'workspaces', group: 'board', label: t('toolbar.sectionWorkspaces') },
  { id: 'display', group: 'board', label: t('toolbar.sectionDisplay') },
  { id: 'colors', group: 'board', label: t('toolbar.sectionColors') },
  { id: 'retention', group: 'chat', label: t('toolbar.sectionRetention') },
];

interface SettingBase {
  id: string;
  group: GroupId;
  section?: SectionId;
  title: string;
  description: string;
  /** Palavras a mais para a busca (sinônimos, o nome antigo do item). */
  keywords?: string;
  /** Selo ao lado do título (ex.: "em uso agora"). */
  badge?: string;
  badgeHint?: string;
  badgeTone?: 'warn';
  /** Liga/desliga: a descrição vira o rótulo da caixinha, como no VS Code. */
  toggle?: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean };
  control?: ReactNode;
}

/**
 * Uma definição, duas vistas: o item avançado (`advanced`) só aparece na lista técnica; os demais aparecem nas duas e
 * levam o `simple` (tema, título e frase em linguagem comum) que o nível Simples mostra em vez de título e descrição.
 */
type Setting = SettingBase & ({ advanced: true; simple?: undefined } | { advanced?: false; simple: SimpleInfo });

/** Sem acento e sem caixa: "animacoes" acha "Animações". */
const fold = (s: string) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const matches = (text: string, words: string[]) => {
  const t = fold(text);
  return words.every((w) => t.includes(w));
};

export function SettingsMenu(props: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState<string>('general');
  const [top, setTop] = useState(64);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const theme = useTheme();
  const queryRef = useRef(query);
  queryRef.current = query;

  // Ctrl+, abre e fecha, como no VS Code.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  // Abre num grupo quando outra parte da tela pede (ver openSettings.ts).
  const [want, setWant] = useState<GroupId | null>(null);
  useEffect(() => {
    const onOpen = (e: Event) => {
      setQuery('');
      setOpen(true);
      setWant(GROUPS.find((g) => g.id === (e as CustomEvent<string>).detail)?.id ?? null);
    };
    window.addEventListener(OPEN_SETTINGS_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, onOpen);
  }, []);
  // O painel acabou de montar (ou já estava aberto): rola até o grupo pedido, sem animar, e esquece o pedido.
  useEffect(() => {
    if (!open || !want) return;
    setActive(want);
    list.current?.querySelector(`[data-group="${want}"]`)?.scrollIntoView({ block: 'start' });
    setWant(null);
  }, [open, want]);

  // Fecha ao clicar fora e com Esc. Só na busca com texto o Esc limpa primeiro, como no VS Code.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (!root.current?.contains(t) && !panel.current?.contains(t) && !isInsideDialog(t)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const inSearch = (e.target as Element | null)?.closest?.('.settings-search');
      if (inSearch && queryRef.current) return setQuery('');
      setOpen(false);
      // O foco volta para a engrenagem, para quem navega pelo teclado não se perder.
      root.current?.querySelector<HTMLButtonElement>('.settings-button')?.focus();
    };
    // Na captura: o quadro (d3-zoom do React Flow) para a propagação do clique no fundo, e sem isso clicar
    // no quadro não fechava o painel.
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  // O topo pode quebrar em duas linhas: o painel abre logo abaixo dele.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const bar = root.current?.closest('.toolbar') ?? root.current;
      if (bar) setTop(Math.round(bar.getBoundingClientRect().bottom + 8));
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  const [updateStatus] = useUpdateStatus();
  const version = updateStatus?.current ?? null;
  const words = fold(query).split(/\s+/).filter(Boolean);
  const chatDetail = useChatDetail();
  const systemMonitor = useSystemMonitor();
  const all = buildSettings(props, theme, () => setOpen(false), words, chatDetail, systemMonitor);
  // No simples, só o essencial, por tema e em linguagem comum (SettingsSimple); o resto continua lá, no avançado.
  const simple = props.uiLevel === 'simple';
  const settings = simple ? all.filter((s) => !s.advanced) : all;
  const hidden = all.length - settings.length;
  const groupLabel = (id: GroupId) => GROUPS.find((g) => g.id === id)!.label;
  const sectionLabel = (id?: SectionId) => SECTIONS.find((x) => x.id === id)?.label ?? '';
  const simpleText = (s: Setting) => (s.simple ? `${SIMPLE_GROUPS.find((g) => g.id === s.simple!.group)?.label ?? ''} ${s.simple.title} ${s.simple.effect}` : '');
  const visible = settings.filter(
    (s) =>
      !words.length ||
      matches(`${groupLabel(s.group)} ${sectionLabel(s.section)} ${s.title} ${s.description} ${s.keywords ?? ''} ${simple ? simpleText(s) : ''}`, words),
  );
  const navGroups: Array<{ id: string; label: string; icon?: ReactNode }> = simple ? SIMPLE_GROUPS : GROUPS;
  const count = (g: string) => visible.filter((s) => (simple && s.simple ? s.simple.group : s.group) === g).length;
  // O grupo marcado à esquerda. No simples, se o da rolagem não existe (o nível acabou de mudar), vale o primeiro que tem item.
  const activeId = simple && !navGroups.some((g) => g.id === active && count(g.id)) ? navGroups.find((g) => count(g.id))?.id : active;
  const hasSimple = (s: Setting): s is Setting & { simple: SimpleInfo } => !!s.simple;
  const noResults = (
    <p className="muted settings-empty">
      {t('toolbar.noResults', { q: query.trim() })}{' '}
      <button type="button" className="link" onClick={() => setQuery('')}>
        {t('toolbar.clearSearch')}
      </button>
    </p>
  );

  const goTo = (g: string) => {
    setActive(g);
    list.current?.querySelector(`[data-group="${g}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  // O grupo marcado à esquerda acompanha a rolagem.
  const onScroll = () => {
    const el = list.current;
    if (!el) return;
    const sections = [...el.querySelectorAll<HTMLElement>('[data-group]')];
    let current = sections[0]?.dataset.group;
    for (const s of sections) if (s.offsetTop <= el.scrollTop + 16) current = s.dataset.group;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) current = sections.at(-1)?.dataset.group;
    if (current && current !== active) setActive(current);
  };

  const menu = (
    <div
      ref={panel}
      className="settings-menu"
      role="dialog"
      aria-label={t('toolbar.settingsDialog')}
      style={{ '--settings-top': `${top}px` } as CSSProperties}
    >
      <div className="settings-search">
        <input
          type="search"
          value={query}
          placeholder={t('toolbar.searchSettings')}
          aria-label={t('toolbar.searchSettings')}
          autoFocus
          onChange={(e) => setQuery(e.target.value)}
        />
        <span className="muted small">
          {words.length
            ? t('toolbar.ofTotal', { n: visible.length, total: settings.length })
            : version
              ? t('toolbar.version', { v: bareVersion(version) })
              : ''}
        </span>
      </div>
      <div className="settings-body">
        <nav className="settings-nav" aria-label={t('toolbar.groupsNav')}>
          {/* No simples, grupos sem nada essencial nem aparecem. */}
          {navGroups
            .filter((g) => !simple || words.length || count(g.id))
            .map((g) => (
              <button
                key={g.id}
                type="button"
                className={`settings-nav-item ${activeId === g.id && count(g.id) ? 'is-active' : ''}`}
                disabled={!count(g.id)}
                onClick={() => goTo(g.id)}
              >
                {g.icon && <span className="ss-nav-icon">{g.icon}</span>}
                {g.label}
                {words.length > 0 && <span className="muted small">{count(g.id)}</span>}
              </button>
            ))}
        </nav>
        <div className="settings-list" ref={list} onScroll={onScroll}>
          {simple ? (
            <SimpleList items={visible.filter(hasSimple)} hidden={hidden} empty={visible.length ? null : noResults} onAdvanced={() => void props.onUiLevel('advanced')} />
          ) : (
            <>
              {GROUPS.filter((g) => count(g.id)).map((g) => (
                <section key={g.id} data-group={g.id} className="settings-group">
                  <h3 className="settings-group-title">{g.label}</h3>
                  <p className="muted small settings-group-intro">{g.intro}</p>
                  {visible
                    .filter((s) => s.group === g.id && !s.section)
                    .map((s) => (
                      <SettingRow key={s.id} setting={s} />
                    ))}
                  {SECTIONS.filter((x) => x.group === g.id).map((x) => {
                    const items = visible.filter((s) => s.section === x.id);
                    return (
                      items.length > 0 && (
                        <div key={x.id} className="settings-section">
                          <h4 className="settings-section-title">{x.label}</h4>
                          {items.map((s) => (
                            <SettingRow key={s.id} setting={s} />
                          ))}
                        </div>
                      )
                    );
                  })}
                </section>
              ))}
              {!visible.length && noResults}
              <p className="muted small settings-about">{t('toolbar.about')}</p>
            </>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div className="settings" ref={root}>
      <button
        className="settings-button toolbar-icon"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={t('toolbar.settingsButton')}
        title={t('toolbar.settingsTitle')}
        onClick={() => setOpen(!open)}
      >
        <GearIcon />
        {props.archivedCount > 0 && props.showArchived && <span className="settings-dot" aria-hidden="true" />}
      </button>
      {/* No body: o painel do topo do React Flow prende o z-index, e o painel lateral cobriria o menu. */}
      {open && createPortal(menu, document.body)}
    </div>
  );
}

function SettingRow({ setting: s }: { setting: Setting }) {
  return (
    <div className="setting" id={`setting-${s.id}`}>
      <div className="setting-title">
        {s.title}
        <SettingBadge item={s} />
      </div>
      {s.toggle ? (
        <>
          <label className="setting-check">
            <input type="checkbox" checked={s.toggle.checked} disabled={s.toggle.disabled} onChange={(e) => s.toggle!.onChange(e.target.checked)} />
            <span className="setting-desc">{s.description}</span>
          </label>
          {s.control && <div className="setting-control">{s.control}</div>}
        </>
      ) : (
        <>
          <p className="setting-desc">{s.description}</p>
          <div className="setting-control">{s.control}</div>
        </>
      )}
    </div>
  );
}

/** Os valores que o perfil de uso ajusta; null enquanto algum ainda não chegou (o item do perfil espera). */
function profileValues(p: Props): ProfileValues | null {
  if (p.aiTitles === null || p.optimizeQuota === null || !p.contextSwitch || !p.usageStop || !p.turnCap || !p.queueGate) return null;
  return {
    aiTitles: p.aiTitles,
    optimizeQuota: p.optimizeQuota,
    contextSwitch: p.contextSwitch,
    usageStop: p.usageStop,
    maxTurnTools: p.turnCap.maxTurnTools,
    maxTurnMinutes: p.turnCap.maxTurnMinutes,
    resourceGate: p.queueGate.resourceGate,
    minFreeRamGb: p.queueGate.minFreeRamGb,
    cpuGate: p.queueGate.cpuGate,
    maxActiveChats: p.queueGate.maxActiveChats,
  };
}

/** A lista de configurações; itens que dependem do config.json só entram depois que ele chega. */
function buildSettings(
  p: Props,
  theme: 'light' | 'dark',
  close: () => void,
  words: string[],
  [chatDetail, setChatDetail]: [boolean, (v: boolean) => void],
  [systemMonitor, setSystemMonitor]: [boolean, (v: boolean) => void],
): Setting[] {
  const out: Setting[] = [
    ...(p.uiLevel
      ? [
          {
            id: 'ui-level',
            group: 'general' as const,
            title: t('toolbar.uiLevelTitle'),
            description: t('toolbar.uiLevelDesc'),
            keywords: t('toolbar.uiLevelKeywords'),
            control: <UiLevelPicker value={p.uiLevel} onChange={p.onUiLevel} />,
            simple: simpleInfo('level', 'uiLevel'),
          },
        ]
      : []),
    // Perfil de uso (economia de tokens, PC leve, máxima qualidade): só depois que todos os itens que ele ajusta chegaram (ver shared/configProfiles.ts).
    ...((): Setting[] => {
      const values = profileValues(p);
      return values
        ? [
            {
              id: 'profile',
              group: 'general',
              title: t('profile.title'),
              description: t('profile.desc'),
              keywords: t('profile.keywords'),
              control: <ProfilePicker values={values} onConfig={p.onConfig} />,
              simple: simpleInfo('level', 'profile', true),
            },
          ]
        : [];
    })(),
    // Idioma: a escolha vale para a página toda e recarrega.
    {
      id: 'language',
      group: 'general',
      title: t('toolbar.languageTitle'),
      description: t('toolbar.languageDesc'),
      keywords: t('toolbar.languageKeywords'),
      simple: simpleInfo('look', 'language'),
      control: (
        <select className="setting-select" value={locale()} aria-label={t('toolbar.languageTitle')} onChange={(e) => setLocale(e.target.value as Locale)}>
          {LOCALES.map((l) => (
            <option key={l.id} value={l.id}>
              {l.label}
            </option>
          ))}
        </select>
      ),
    },
    {
      id: 'theme',
      group: 'general',
      title: t('toolbar.themeTitle'),
      description: t('toolbar.themeDesc'),
      keywords: t('toolbar.themeKeywords'),
      control: <ThemePicker />,
      simple: simpleInfo('look', 'theme'),
    },
    ...(p.workspaces && p.projectWorkspaces
      ? [
          {
            id: 'workspaces',
            group: 'board' as const,
            section: 'workspaces' as const,
            title: t('office.workspacesTitle'),
            description: t('office.workspacesDesc'),
            keywords: t('office.workspacesKeywords'),
            control: (
              <WorkspacesEditor workspaces={p.workspaces} projectWorkspaces={p.projectWorkspaces} background={p.boardBackground} onConfig={p.onConfig} />
            ),
            simple: simpleInfo('board', 'workspaces', true),
          },
        ]
      : []),
    // O manual é um arquivo estático (client/public/manual.html), só em português; abre fora do app.
    {
      id: 'manual',
      group: 'general',
      section: 'help',
      title: t('toolbar.manualTitle'),
      description: t('toolbar.manualDesc'),
      keywords: t('toolbar.manualKeywords'),
      control: (
        <a className="btn-secondary setting-link" href="/manual.html" target="_blank" rel="noopener noreferrer">
          {t('toolbar.manualOpen')}
        </a>
      ),
      simple: simpleInfo('help', 'manual'),
    },
    {
      id: 'archived',
      group: 'board',
      section: 'display',
      title: `${t('toolbar.archivedTitle')}${p.archivedCount > 0 ? ` (${p.archivedCount})` : ''}`,
      description: t('toolbar.archivedDesc'),
      keywords: t('toolbar.archivedKeywords'),
      toggle: { checked: p.showArchived, onChange: p.onToggleArchived },
      simple: simpleInfo('board', 'archived'),
    },
    {
      id: 'animations',
      group: 'board',
      section: 'display',
      title: t('toolbar.animationsTitle'),
      description: t('toolbar.animationsDesc'),
      keywords: t('toolbar.animationsKeywords'),
      toggle: { checked: p.animations, onChange: p.onToggleAnimations },
      simple: simpleInfo('look', 'animations'),
    },
    // O escopo do usuário é o item mais técnico do bloco: por último, e só no avançado (fala em agents, skills e ~/.claude).
    ...(p.showUserScope !== null
      ? [
          {
            id: 'user-scope',
            group: 'board' as const,
            section: 'display' as const,
            title: t('toolbar.userScopeTitle'),
            description: t('toolbar.userScopeDesc'),
            keywords: t('toolbar.userScopeKeywords'),
            toggle: { checked: p.showUserScope, onChange: (v: boolean) => void api.saveConfig({ showUserScope: v }).then(p.onConfig, () => {}) },
            advanced: true as const,
          },
        ]
      : []),
    {
      id: 'extension',
      group: 'general',
      section: 'extension',
      title: t('ext.title'),
      description: t('ext.desc'),
      keywords: t('ext.keywords'),
      control: <ExtensionControls />,
      simple: simpleInfo('web', 'extension', true),
    },
    // Sistema: o pareamento primeiro (sem ele nenhuma ação vale), parar/reiniciar por último.
    {
      id: 'pair',
      group: 'general',
      section: 'system',
      title: t('toolbar.pairTitle'),
      description: t('toolbar.pairDesc'),
      keywords: t('toolbar.pairKeywords'),
      control: <PairControls />,
      simple: simpleInfo('care', 'pair', true),
    },
    {
      id: 'update',
      group: 'general',
      section: 'system',
      title: t('toolbar.updateTitle'),
      description: t('toolbar.updateDesc'),
      keywords: t('toolbar.updateKeywords'),
      control: <UpdateControls />,
      simple: simpleInfo('care', 'update', true),
    },
    {
      id: 'sysmon',
      group: 'general',
      section: 'system',
      title: t('toolbar.sysmonTitle'),
      description: t('toolbar.sysmonDesc'),
      keywords: t('toolbar.sysmonKeywords'),
      toggle: { checked: systemMonitor, onChange: setSystemMonitor },
      advanced: true,
    },
    {
      id: 'server',
      group: 'general',
      section: 'system',
      title: t('toolbar.serverTitle'),
      description: t('toolbar.serverDesc'),
      keywords: t('toolbar.serverKeywords'),
      control: <ServerControls />,
      advanced: true,
    },
  ];

  // Logo abaixo do botão Parar: o servidor para sozinho depois que a última aba fechar (server/tabPresence.ts). Desligado por padrão.
  if (p.stopOnTabClose !== null) {
    out.push({
      id: 'stop-on-tab-close',
      group: 'general',
      section: 'system',
      title: t('toolbar.stopOnTabCloseTitle'),
      description: t('toolbar.stopOnTabCloseDesc'),
      keywords: t('toolbar.stopOnTabCloseKeywords'),
      toggle: { checked: p.stopOnTabClose, onChange: (v) => void api.saveConfig({ stopOnTabClose: v }).then(p.onConfig, () => {}) },
      advanced: true,
    });
  }

  out.push({
    id: 'mcp-servers',
    group: 'mcp',
    title: t('mcp.title'),
    description: t('mcp.desc'),
    keywords: t('mcp.keywords'),
    control: <McpServers projects={p.projects} />,
    advanced: true,
  });

  // Fundo geral: claro e escuro lado a lado, cada um com o padrão de fábrica.
  if (p.boardBackground) {
    out.push({
      id: 'background',
      group: 'board',
      section: 'colors',
      title: t('toolbar.bgTitle'),
      description: t('toolbar.bgDesc'),
      keywords: t('toolbar.bgKeywords'),
      control: <ThemeBackgrounds value={p.boardBackground} current={theme} onChange={(th, hex) => p.onBoardBackground({ [th]: hex })} />,
      advanced: true,
    });
  }

  out.push({
    id: 'credits',
    group: 'credits',
    title: t('toolbar.creditsTitle'),
    description: t('toolbar.creditsDesc'),
    keywords: `${t('toolbar.creditsKeywords')} ${CREDITS.map((c) => c.name).join(' ')}`,
    control: (
      <ul className="room-colors">
        {CREDITS.map((c) => (
          <li key={c.name}>
            <span className="room-colors-name">{c.name}</span>
            <span className="muted small">
              {c.license} ·{' '}
              <a className="credits-link" href={c.url} target="_blank" rel="noopener noreferrer">
                {c.url.replace(/^https:\/\/(www\.)?/, '')}
              </a>
            </span>
          </li>
        ))}
      </ul>
    ),
    simple: simpleInfo('help', 'credits', true),
  });

  out.push({
    id: 'chat-detail',
    group: 'chat',
    title: t('toolbar.chatDetailTitle'),
    description: t('toolbar.chatDetailDesc'),
    keywords: t('toolbar.chatDetailKeywords'),
    toggle: { checked: chatDetail, onChange: setChatDetail },
    simple: simpleInfo('chat', 'chatDetail'),
  });

  if (p.sendWhileBusy) {
    out.push({
      id: 'send-while-busy',
      group: 'chat',
      title: t('toolbar.sendBusyTitle'),
      description: t('toolbar.sendBusyDesc', { how: SEND_HELP[p.sendWhileBusy] }),
      keywords: t('toolbar.sendBusyKeywords'),
      control: <SendWhileBusyEditor value={p.sendWhileBusy} onSave={p.onSendWhileBusy} />,
      advanced: true,
    });
  }

  if (p.contextSwitch) {
    out.push({
      id: 'context-switch',
      group: 'chat',
      title: t('office.ctxTitle'),
      description: t('office.ctxDesc'),
      keywords: t('office.ctxKeywords'),
      control: <ContextSwitchPicker value={p.contextSwitch} onConfig={p.onConfig} />,
      simple: simpleInfo('chat', 'contextSwitch', true),
    });
  }

  // Gera um título curto por conversa (Haiku): gasta um pouco da cota, por isso dá para desligar.
  if (p.aiTitles !== null) {
    out.push({
      id: 'ai-titles',
      group: 'chat',
      title: t('toolbar.aiTitlesTitle'),
      description: t('toolbar.aiTitlesDesc'),
      keywords: t('toolbar.aiTitlesKeywords'),
      toggle: { checked: p.aiTitles, onChange: (v) => void api.saveConfig({ aiTitles: v }).then(p.onConfig, () => {}) },
      simple: simpleInfo('chat', 'aiTitles'),
    });
  }

  // Conversa que cai por falha passageira volta sozinha (server/chat/turnRetry.ts). Só técnico: no Simples a regra fica ligada.
  if (p.autoRetry !== null) {
    out.push({
      id: 'auto-retry',
      group: 'chat',
      title: t('toolbar.autoRetryTitle'),
      description: t('toolbar.autoRetryDesc'),
      keywords: t('toolbar.autoRetryKeywords'),
      toggle: { checked: p.autoRetry, onChange: (v) => void api.saveConfig({ autoRetry: v }).then(p.onConfig, () => {}) },
      advanced: true,
    });
  }

  if (p.freelaArchiveDays !== null) {
    out.push({
      id: 'freela-archive',
      group: 'chat',
      title: t('toolbar.freelaArchiveTitle'),
      description: t('toolbar.freelaArchiveDesc'),
      keywords: t('toolbar.freelaArchiveKeywords'),
      control: <FreelaArchiveInput value={p.freelaArchiveDays} onConfig={p.onConfig} />,
      advanced: true,
    });
  }

  // Conversas antigas: arquivar (some da lista, nada se perde) e apagar (de vez, só as do Club), cada um com o seu prazo.
  if (p.retention) {
    const r = p.retention;
    const orderProblem = (archive: number, del: number) => (retentionOrderBroken(archive, del) ? t('toolbar.retentionOrder') : null);
    out.push(
      {
        id: 'retention-archive',
        group: 'chat',
        section: 'retention',
        title: t('toolbar.retentionArchiveTitle'),
        description: t('toolbar.retentionArchiveDesc'),
        keywords: t('toolbar.retentionArchiveKeywords'),
        control: (
          <ConfigNumberInput
            field="archiveAfterDays"
            value={r.archiveAfterDays}
            normalize={normalizeRetentionDays}
            min={0}
            max={RETENTION_DAYS_MAX}
            step={1}
            unit={t('toolbar.retentionLabel')}
            label={t('toolbar.retentionArchiveTitle')}
            disabled={false}
            check={(n) => orderProblem(n, r.deleteAfterDays)}
            onConfig={p.onConfig}
          />
        ),
        advanced: true,
      },
      {
        id: 'retention-delete',
        group: 'chat',
        section: 'retention',
        title: t('toolbar.retentionDeleteTitle'),
        description: t('toolbar.retentionDeleteDesc'),
        keywords: t('toolbar.retentionDeleteKeywords'),
        control: (
          <ConfigNumberInput
            field="deleteAfterDays"
            value={r.deleteAfterDays}
            normalize={normalizeRetentionDays}
            min={0}
            max={RETENTION_DAYS_MAX}
            step={1}
            unit={t('toolbar.retentionLabel')}
            label={t('toolbar.retentionDeleteTitle')}
            disabled={false}
            check={(n) => orderProblem(r.archiveAfterDays, n)}
            onConfig={p.onConfig}
          />
        ),
        advanced: true,
      },
      {
        id: 'retention-state',
        group: 'chat',
        section: 'retention',
        title: t('toolbar.retentionStateTitle'),
        description: t('toolbar.retentionStateDesc'),
        keywords: t('toolbar.retentionStateKeywords'),
        control: <RetentionDelete deleteAfterDays={r.deleteAfterDays} enabledAt={r.retentionDeleteEnabledAt} onConfig={p.onConfig} />,
        advanced: true,
      },
    );
  }

  out.push({
    id: 'roles',
    group: 'roles',
    title: t('toolbar.rolesTitle'),
    description: t('toolbar.rolesDesc'),
    keywords: t('toolbar.rolesKeywords'),
    control: <RolesEditor />,
    advanced: true,
  });

  if (p.usageStop) {
    const stop = p.usageStop;
    out.push(
      {
        id: 'usage-stop-5h',
        group: 'usage',
        title: t('toolbar.stop5hTitle'),
        description: t('toolbar.stop5hDesc'),
        keywords: t('toolbar.stop5hKeywords'),
        control: <UsageStopInput field="fiveHour" value={stop} onSave={p.onUsageStop} />,
        simple: simpleInfo('usage', 'usageStop5h'),
      },
      {
        id: 'usage-stop-7d',
        group: 'usage',
        title: t('toolbar.stop7dTitle'),
        description: t('toolbar.stop7dDesc'),
        keywords: t('toolbar.stop7dKeywords'),
        control: <UsageStopInput field="sevenDay" value={stop} onSave={p.onUsageStop} />,
        simple: simpleInfo('usage', 'usageStop7d'),
      },
    );
  }

  // O orçamento por projeto é a mesma trava, só que por projeto: fica junto das travas de 5 h e 7 dias.
  if (p.projectBudgets) {
    const budgets = p.projectBudgets;
    const text = t('toolbar.budgetsSearch');
    const rooms = words.length && !matches(text, words) ? p.rooms.filter((r) => matches(r.name, words)) : p.rooms;
    out.push({
      id: 'project-budgets',
      group: 'usage',
      title: t('toolbar.budgetsTitle'),
      description: t('toolbar.budgetsDesc'),
      keywords: `${t('toolbar.budgetsKeywords')} ${p.rooms.map((r) => r.name).join(' ')}`,
      control: rooms.length ? (
        <ul className="room-colors">
          {rooms.map((r) => (
            <li key={r.id}>
              <span className="room-colors-name" title={r.name}>
                {r.name}
              </span>
              <BudgetInput value={budgets[r.id] ?? null} label={t('toolbar.budgetOf', { name: r.name })} onSave={(b) => p.onProjectBudget(r.id, b)} />
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted small">{t('toolbar.noRooms')}</p>
      ),
      advanced: true,
    });
  }

  // Internet e GPT: a internet vale para o Claude também e é a única que aparece no nível simples, então abre o bloco.
  if (p.internetAccess !== null) {
    out.push({
      id: 'internet-access',
      group: 'general',
      section: 'ai',
      title: t('toolbar.internetTitle'),
      description: t('toolbar.internetDesc'),
      keywords: t('toolbar.internetKeywords'),
      toggle: { checked: p.internetAccess, onChange: (v) => void api.saveConfig({ internetAccess: v }).then(p.onConfig, () => {}) },
      simple: simpleInfo('web', 'internet'),
    });
  }

  if (p.codexReview !== null) {
    out.push({
      id: 'codex-review',
      group: 'general',
      section: 'ai',
      title: t('toolbar.codexTitle'),
      description: t('toolbar.codexDesc'),
      keywords: t('toolbar.codexKeywords'),
      // Ligar instala o Codex se faltar (o servidor não roda o npm de quem já tem). Login fica com o usuário, no header.
      toggle: {
        checked: p.codexReview,
        onChange: (v) =>
          void api.saveConfig({ codexReview: v }).then((c) => {
            p.onConfig(c);
            if (v) void installCodex();
          }, () => {}),
      },
      advanced: true,
    });
    // Só com o Codex ligado: o modelo que a pergunta ao GPT usa.
    if (p.codexReview) {
      out.push({
        id: 'codex-model',
        group: 'general',
        section: 'ai',
        title: t('toolbar.codexModelTitle'),
        description: t('toolbar.codexModelDesc'),
        keywords: t('toolbar.codexModelKeywords'),
        control: <CodexModelPicker value={p.codexModel} onConfig={p.onConfig} />,
        advanced: true,
      });
    }
  }

  if (p.codexBrowser !== null) {
    out.push({
      id: 'codex-browser',
      group: 'general',
      section: 'ai',
      title: t('toolbar.codexBrowserTitle'),
      description: t('toolbar.codexBrowserDesc'),
      keywords: t('toolbar.codexBrowserKeywords'),
      toggle: { checked: p.codexBrowser, onChange: (v) => void api.saveConfig({ codexBrowser: v }).then(p.onConfig, () => {}) },
      control: (
        <a className="link small" href={PLAYWRIGHT_BRIDGE_URL} target="_blank" rel="noopener noreferrer">
          {t('toolbar.codexBrowserInstall')}
        </a>
      ),
      advanced: true,
    });
    // Token da extensão: o GPT conecta ao Chrome sem o "Permitir" a cada pedido. Campo só de escrita (o valor fica no cofre do servidor).
    out.push({
      id: 'codex-browser-token',
      group: 'general',
      section: 'ai',
      title: t('toolbar.chromeTokenTitle'),
      description: t('toolbar.chromeTokenDesc'),
      keywords: t('toolbar.chromeTokenKeywords'),
      control: <ChromeTokenField />,
      advanced: true,
    });
  }

  // Bloqueio da tela do Club no navegador dos funcionários: desligar é para quem testa o próprio Club (o agente age com os seus poderes).
  if (p.clubGuard !== null) {
    out.push({
      id: 'club-guard',
      group: 'general',
      title: t('toolbar.clubGuardTitle'),
      description: t('toolbar.clubGuardDesc'),
      keywords: t('toolbar.clubGuardKeywords'),
      toggle: { checked: p.clubGuard, onChange: (v) => void api.saveConfig({ clubGuard: v }).then(p.onConfig, () => {}) },
      advanced: true,
    });
  }

  // Minutos do GitHub Actions: desligado por padrão; ligar faz o servidor pedir o escopo `user` ao gh, e o passo de autorização aparece aqui embaixo.
  if (p.actionsMeter !== null) {
    out.push({
      id: 'actions-meter',
      group: 'usage',
      title: t('toolbar.actionsMeterTitle'),
      description: t('toolbar.actionsMeterDesc'),
      keywords: t('toolbar.actionsMeterKeywords'),
      toggle: { checked: p.actionsMeter, onChange: (v) => void api.saveConfig({ actionsMeter: v }).then(p.onConfig, () => {}) },
      control: p.actionsMeter ? <ActionsMeterControl /> : undefined,
      advanced: true,
    });
  }

  if (p.optimizeQuota !== null) {
    out.push({
      id: 'optimize-quota',
      group: 'usage',
      title: t('toolbar.optimizeTitle'),
      description: t('toolbar.optimizeDesc'),
      keywords: t('toolbar.optimizeKeywords'),
      badge: t('toolbar.betaBadge'),
      badgeHint: t('toolbar.optimizeBetaHint'),
      badgeTone: 'warn',
      toggle: { checked: p.optimizeQuota, onChange: (v) => void api.saveConfig({ optimizeQuota: v }).then(p.onConfig, () => {}) },
      simple: simpleInfo('usage', 'optimizeQuota'),
    });
  }

  if (p.autoContinue !== null) {
    out.push({
      id: 'auto-continue',
      group: 'usage',
      title: t('toolbar.autoContinueTitle'),
      description: t('toolbar.autoContinueDesc'),
      keywords: t('toolbar.autoContinueKeywords'),
      toggle: { checked: p.autoContinue, onChange: (v) => void api.saveConfig({ autoContinue: v }).then(p.onConfig, () => {}) },
      simple: simpleInfo('usage', 'autoContinue'),
    });
  }

  if (p.turnCap) {
    const cap = p.turnCap;
    out.push(
      {
        id: 'turn-cap-tools',
        group: 'usage',
        title: t('toolbar.turnToolsTitle'),
        description: t('toolbar.turnToolsDesc'),
        keywords: t('toolbar.turnToolsKeywords'),
        control: (
          <ConfigNumberInput
            field="maxTurnTools"
            value={cap.maxTurnTools}
            normalize={normalizeTurnTools}
            min={0}
            max={TURN_TOOLS_MAX}
            step={1}
            wide
            unit={t('toolbar.turnToolsUnit')}
            label={t('toolbar.turnToolsTitle')}
            disabled={false}
            onConfig={p.onConfig}
          />
        ),
        advanced: true,
      },
      {
        id: 'turn-cap-minutes',
        group: 'usage',
        title: t('toolbar.turnMinutesTitle'),
        description: t('toolbar.turnMinutesDesc'),
        keywords: t('toolbar.turnMinutesKeywords'),
        control: (
          <ConfigNumberInput
            field="maxTurnMinutes"
            value={cap.maxTurnMinutes}
            normalize={normalizeTurnMinutes}
            min={0}
            max={TURN_MINUTES_MAX}
            step={1}
            wide
            unit={t('toolbar.turnMinutesUnit')}
            label={t('toolbar.turnMinutesTitle')}
            disabled={false}
            onConfig={p.onConfig}
          />
        ),
        advanced: true,
      },
    );
  }

  if (p.queueGate) {
    const gate = p.queueGate;
    const on = gate.resourceGate;
    out.push(
      {
        id: 'queue-gate',
        group: 'queue',
        title: t('toolbar.queueGateTitle'),
        description: t('toolbar.queueGateDesc'),
        keywords: t('toolbar.queueGateKeywords'),
        toggle: { checked: on, onChange: (v) => void api.saveConfig({ resourceGate: v }).then(p.onConfig, () => {}) },
        simple: simpleInfo('usage', 'queueGate'),
      },
      {
        id: 'queue-ram',
        group: 'queue',
        title: t('toolbar.queueRamTitle'),
        description: t('toolbar.queueRamDesc'),
        keywords: t('toolbar.queueRamKeywords'),
        control: (
          <ConfigNumberInput
            field="minFreeRamGb"
            value={gate.minFreeRamGb}
            normalize={normalizeRamGb}
            min={0}
            max={RAM_GB_MAX}
            step={0.5}
            unit={t('toolbar.queueRamUnit')}
            label={t('toolbar.queueRamTitle')}
            disabled={!on}
            onConfig={p.onConfig}
          />
        ),
        advanced: true,
      },
      {
        id: 'queue-cpu',
        group: 'queue',
        title: t('toolbar.queueCpuTitle'),
        description: t('toolbar.queueCpuDesc'),
        keywords: t('toolbar.queueCpuKeywords'),
        toggle: { checked: gate.cpuGate, disabled: !on, onChange: (v) => void api.saveConfig({ cpuGate: v }).then(p.onConfig, () => {}) },
        advanced: true,
      },
      {
        id: 'queue-chats',
        group: 'queue',
        title: t('toolbar.queueChatsTitle'),
        description: t('toolbar.queueChatsDesc'),
        keywords: t('toolbar.queueChatsKeywords'),
        control: (
          <ConfigNumberInput
            field="maxActiveChats"
            value={gate.maxActiveChats}
            normalize={normalizeMaxChats}
            min={0}
            max={MAX_CHATS_MAX}
            step={1}
            unit={t('toolbar.queueChatsUnit')}
            label={t('toolbar.queueChatsTitle')}
            disabled={!on}
            onConfig={p.onConfig}
          />
        ),
        advanced: true,
      },
    );
  }

  return out;
}

/** Modelo do Codex para perguntar ao GPT: o catálogo da conta (`codex debug models`) ou "Padrão do Codex" (vazio). */
function CodexModelPicker({ value, onConfig }: { value: string; onConfig: (c: AppConfig) => void }) {
  const [catalog, setCatalog] = useState<CodexModelsState | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    api.codexModels().then(
      (c) => alive && setCatalog(c),
      (err: Error) => alive && setCatalog({ models: [], reason: err.message }),
    );
    return () => {
      alive = false;
    };
  }, []);
  const models = catalog?.models ?? [];
  // O modelo gravado que a lista não tem (ou a lista que não veio) continua aparecendo: a tela mostra o que vale.
  const unknown = value && !models.some((m) => m.slug === value);
  return (
    <>
      <select
        className="setting-select"
        value={value}
        aria-label={t('toolbar.codexModelTitle')}
        onChange={async (e) => {
          setError(null);
          try {
            onConfig(await api.saveConfig({ codexModel: e.target.value }));
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <option value="">{t('toolbar.codexModelDefault')}</option>
        {unknown && <option value={value}>{value}</option>}
        {models.map((m) => (
          <option key={m.slug} value={m.slug}>
            {m.displayName === m.slug ? m.slug : `${m.displayName} (${m.slug})`}
          </option>
        ))}
      </select>
      {catalog?.reason && <p className="muted small">{catalog.reason}</p>}
      {error && <p className="error small">{error}</p>}
    </>
  );
}

/** Seguir sozinho numa conversa nova quando o assunto fecha, só avisar, ou deixar como está. */
function ContextSwitchPicker({ value, onConfig }: { value: ContextSwitch; onConfig: (c: AppConfig) => void }) {
  const [error, setError] = useState<string | null>(null);
  const labels: Record<ContextSwitch, string> = { auto: t('office.ctxAuto'), suggest: t('office.ctxSuggest'), off: t('office.ctxOff') };
  return (
    <>
      <select
        className="setting-select"
        value={value}
        aria-label={t('office.ctxTitle')}
        onChange={async (e) => {
          setError(null);
          try {
            onConfig(await api.saveConfig({ contextSwitch: e.target.value as ContextSwitch }));
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        {CONTEXT_SWITCHES.map((c) => (
          <option key={c} value={c}>
            {labels[c]}
          </option>
        ))}
      </select>
      {error && <p className="error small">{error}</p>}
    </>
  );
}

function UiLevelPicker({ value, onChange }: { value: UiLevel; onChange: (level: UiLevel) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const pick = async (level: UiLevel) => {
    if (level === value) return;
    setBusy(true);
    try {
      await onChange(level);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="segmented" aria-label={t('toolbar.uiLevelTitle')}>
      {(
        [
          ['simple', t('toolbar.levelSimple')],
          ['advanced', t('toolbar.levelAdvanced')],
        ] as const
      ).map(([level, label]) => (
        <button key={level} type="button" className="btn-secondary btn-toggle" aria-pressed={value === level} disabled={busy} onClick={() => void pick(level)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** Claro, escuro ou o do sistema; vale só neste navegador (ver theme.ts). */
function ThemePicker() {
  const [pref, setPref] = useThemePref();
  return (
    <div className="segmented" role="group" aria-label={t('toolbar.themeTitle')}>
      {(
        [
          ['system', t('toolbar.themeSystem')],
          ['light', t('toolbar.themeLight')],
          ['dark', t('toolbar.themeDark')],
        ] as Array<[ThemePref, string]>
      ).map(([value, label]) => (
        <button key={value} type="button" className="btn-secondary btn-toggle" aria-pressed={pref === value} onClick={() => setPref(value)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** % da cota de 7 dias de um projeto; grava ao sair do campo. */
function BudgetInput({ value, label, onSave }: { value: number | null; label: string; onSave: (b: number | null) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="setting-number">
      <input
        key={String(value)}
        type="number"
        min={1}
        max={100}
        defaultValue={value ?? ''}
        placeholder="—"
        aria-label={label}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        onBlur={async (e) => {
          const raw = e.target.value.trim();
          const n = raw === '' ? null : Math.min(100, Math.max(1, Math.round(Number(raw))));
          if (n !== null && !Number.isFinite(n)) return;
          if (n === value) return;
          setError(null);
          await onSave(n).catch((err: Error) => setError(err.message));
        }}
      />
      %{error && <span className="error small">{error}</span>}
    </span>
  );
}

/** Dias parado até o Freela ser arquivado sozinho, inteiro de 0 (nunca) a 90; grava ao sair do campo. */
function FreelaArchiveInput({ value, onConfig }: { value: number; onConfig: (c: AppConfig) => void }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <span className="setting-number">
      <input
        key={String(value)}
        type="number"
        min={0}
        max={90}
        step={1}
        inputMode="numeric"
        defaultValue={value}
        aria-label={t('toolbar.freelaArchiveTitle')}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        onBlur={async (e) => {
          const n = Number(e.target.value.trim());
          // Vazio ou inválido volta ao valor salvo, em vez de gravar lixo.
          if (e.target.value.trim() === '' || !Number.isFinite(n)) return void (e.target.value = String(value));
          const days = Math.min(90, Math.max(0, Math.round(n)));
          e.target.value = String(days);
          if (days === value) return;
          setError(null);
          try {
            onConfig(await api.saveConfig({ freelaArchiveDays: days }));
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      />
      {t('toolbar.freelaArchiveLabel')}
      {error && <span className="error small">{error}</span>}
    </span>
  );
}

/** Data e hora curtas no idioma da tela. */
const shortWhen = (iso: string) => new Date(iso).toLocaleString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });

/** "3 conversas · 2,1 MB", do motor `engine`. */
const retentionCount = (engine: string, c: { count: number; bytes: number }) =>
  t(c.count === 1 ? 'toolbar.retentionCountOne' : 'toolbar.retentionCountOther', { engine, n: c.count, size: formatBytes(c.bytes, locale()) });

/**
 * Exclusão das conversas antigas: mostra se está ligada, deixa ver o que seria apagado e só liga depois dessa prévia,
 * com confirmação. Desligar vale sempre. A prévia só vale para o prazo com que foi feita (mudou o prazo, vê de novo).
 */
function RetentionDelete({ deleteAfterDays, enabledAt, onConfig }: { deleteAfterDays: number; enabledAt: string | null; onConfig: (c: AppConfig) => void }) {
  const [preview, setPreview] = useState<RetentionPreview | null>(null);
  const [busy, setBusy] = useState<'preview' | 'enable' | 'disable' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ready = previewFor(preview, deleteAfterDays);
  const skipped = ready ? skippedProjects(ready) : [];
  const total = ready ? previewTotal(ready) : null;

  const run = async (what: NonNullable<typeof busy>, job: () => Promise<void>) => {
    setBusy(what);
    setError(null);
    try {
      await job();
    } catch (err) {
      // Sem pareamento a mensagem vem vazia e o aviso do topo da tela já explica.
      setError((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  const enable = async () => {
    if (!ready) return;
    const sum = (c: { count: number; bytes: number }) => `${c.count} (${formatBytes(c.bytes, locale())})`;
    if (!(await askConfirm(t('toolbar.retentionConfirm', { days: ready.deleteAfterDays, claude: sum(ready.claude), codex: sum(ready.codex) })))) return;
    void run('enable', async () => {
      onConfig(await api.retentionEnable());
      setPreview(null);
    });
  };

  return (
    <div className="retention">
      <p className="retention-state">
        <b>{enabledAt ? t('toolbar.retentionOn', { when: shortWhen(enabledAt) }) : t('toolbar.retentionOff')}</b>
      </p>
      {deleteAfterDays === 0 && !enabledAt && <p className="muted small">{t('toolbar.retentionNoDays')}</p>}
      <span className="setting-buttons">
        <button type="button" className="btn-secondary" disabled={busy !== null || deleteAfterDays === 0} onClick={() => void run('preview', async () => setPreview(await api.retentionPreview()))}>
          {busy === 'preview' ? t('toolbar.retentionPreviewing') : t('toolbar.retentionPreviewBtn')}
        </button>
        {ready && !enabledAt && (
          <button type="button" className="btn-secondary is-danger" disabled={busy !== null} onClick={enable}>
            {t('toolbar.retentionEnableBtn')}
          </button>
        )}
        {enabledAt && (
          <button type="button" className="btn-secondary" disabled={busy !== null} onClick={() => void run('disable', async () => onConfig(await api.retentionDisable()))}>
            {t('toolbar.retentionDisableBtn')}
          </button>
        )}
      </span>
      {ready && total && (
        <div className="retention-preview" role="status">
          <p>{t('toolbar.retentionPreviewTitle', { days: ready.deleteAfterDays })}</p>
          {total.count === 0 ? (
            <p className="muted">{t('toolbar.retentionNothing')}</p>
          ) : (
            <>
              <ul>
                <li>{retentionCount('Claude', ready.claude)}</li>
                <li>{retentionCount('Codex', ready.codex)}</li>
              </ul>
              {ready.oldest && <p className="muted">{t('toolbar.retentionOldest', { when: new Date(ready.oldest).toLocaleDateString(locale()) })}</p>}
            </>
          )}
          {skipped.length > 0 && <p className="muted">{t('toolbar.retentionSkipped', { list: skipped.join(', ') })}</p>}
        </div>
      )}
      {error && <span className="error small">{error}</span>}
      <p className="person-note small">{t('toolbar.retentionWarn')}</p>
    </div>
  );
}

/**
 * Número da config (gate da fila: RAM mínima e teto de conversas; teto por turno; prazos das conversas antigas); grava ao sair do campo,
 * inválido volta ao salvo. `wide` = campo de até 6 dígitos. `check` recusa o valor antes de gravar (devolve o aviso; o campo volta ao salvo).
 */
function ConfigNumberInput({
  field,
  value,
  normalize,
  check,
  min,
  max,
  step,
  wide,
  unit,
  label,
  disabled,
  onConfig,
}: {
  field: 'minFreeRamGb' | 'maxActiveChats' | 'maxTurnTools' | 'maxTurnMinutes' | 'archiveAfterDays' | 'deleteAfterDays';
  value: number;
  normalize: (raw: string) => number | null;
  check?: (n: number) => string | null;
  min: number;
  max: number;
  step: number;
  wide?: boolean;
  unit: string;
  label: string;
  disabled: boolean;
  onConfig: (c: AppConfig) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  return (
    <span className={wide ? 'setting-number is-wide' : 'setting-number'}>
      <input
        key={String(value)}
        type="number"
        min={min}
        max={max}
        step={step}
        inputMode={step < 1 ? 'decimal' : 'numeric'}
        defaultValue={value}
        disabled={disabled}
        aria-label={label}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
        onBlur={async (e) => {
          const n = normalize(e.target.value);
          if (n === null) return void (e.target.value = String(value));
          e.target.value = String(n);
          if (n === value) return;
          const problem = check?.(n);
          if (problem) {
            e.target.value = String(value);
            return setError(problem);
          }
          setError(null);
          try {
            onConfig(await api.saveConfig({ [field]: n }));
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      />
      {unit}
      {error && <span className="error small">{error}</span>}
    </span>
  );
}

/** Parar (e, com o vigia, reiniciar) o servidor do Claudio’s Club. Depois, a tela mostra como voltar. */
function ServerControls() {
  const [info, setInfo] = useState<{ daemon: boolean; startedAt: string } | null>(null);
  const { state, error, act, overlay } = useServerAction();
  useEffect(() => {
    api.serverInfo().then(setInfo, () => {});
  }, []);

  return (
    <>
      <span className="setting-buttons">
        {info?.daemon && (
          <button type="button" className="btn-secondary" disabled={state !== 'idle'} onClick={() => void act('restart')}>
            {t('toolbar.restartBtn')}
          </button>
        )}
        <button type="button" className="btn-secondary setting-danger" disabled={state !== 'idle'} onClick={() => void act('stop')}>
          {t('toolbar.stopBtn')}
        </button>
      </span>
      {info && (
        <span className="muted small">
          {info.daemon ? t('toolbar.daemonOn') : t('toolbar.daemonOff')} · {t('toolbar.since')}{' '}
          {new Date(info.startedAt).toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
        </span>
      )}
      {error && <span className="error small">{error}</span>}
      {overlay}
    </>
  );
}

const SEND_HELP: Record<SendPriority, string> = {
  next: t('toolbar.sendNextHelp'),
  later: t('toolbar.sendLaterHelp'),
  now: t('toolbar.sendNowHelp'),
};

/** Mensagem mandada com o funcionário trabalhando: vale para todas as conversas. */
function SendWhileBusyEditor({ value, onSave }: { value: SendPriority; onSave: (p: SendPriority) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  return (
    <>
      <select
        className="setting-select"
        value={value}
        aria-label={t('toolbar.sendBusyTitle')}
        onChange={(e) => {
          setError(null);
          onSave(e.target.value as SendPriority).catch((err: Error) => setError(err.message));
        }}
      >
        <option value="next">{t('toolbar.sendNextLabel')}</option>
        <option value="later">{t('toolbar.sendLaterLabel')}</option>
        <option value="now">{t('toolbar.sendNowLabel')}</option>
      </select>
      {error && <span className="error small">{error}</span>}
    </>
  );
}

/** Linha de parada da empresa: acima dela, o Claudio’s Club pergunta antes de mandar trabalho novo. */
function UsageStopInput({ field, value, onSave }: { field: keyof UsageStop; value: UsageStop; onSave: (stop: UsageStop) => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const save = async (e: React.FocusEvent<HTMLInputElement>) => {
    const raw = e.target.value.trim();
    const n = raw === '' ? null : Math.min(100, Math.max(1, Math.round(Number(raw))));
    if (n !== null && !Number.isFinite(n)) return;
    if (n === value[field]) return;
    setError(null);
    await onSave({ ...value, [field]: n }).catch((err: Error) => setError(err.message));
  };
  return (
    <span className="setting-number">
      <input
        key={String(value[field])}
        type="number"
        min={1}
        max={100}
        defaultValue={value[field] ?? ''}
        placeholder="—"
        aria-label={field === 'fiveHour' ? t('toolbar.stopAria5h') : t('toolbar.stopAria7d')}
        onBlur={save}
        onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
      />
      %{error && <span className="error small">{error}</span>}
    </span>
  );
}

function GearIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}
