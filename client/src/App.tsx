import { ReactFlowProvider } from '@xyflow/react';
import { lazy, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type {
  Agent,
  AppConfig,
  Board,
  BoardBackground,
  CostReport,
  GitState,
  InboxItem,
  ProjectColor,
  SendPriority,
  Session,
  Skill,
  StaffProfile,
  TaskSummary,
  UiLevel,
  UsageStop,
} from '../../shared/model';
import { colorCss } from '../../shared/model';
import { api, isPairingError, NEEDS_PAIRING_EVENT, PAIRED_EVENT, withUsageConfirm } from './api';
import { ANIMATIONS_KEY, animationsOn, readAnimationsChoice, systemReducesMotion } from './animations';
import { BoardView } from './board/Board';
import { boardStyle, useBoardBackground } from './board/colors';
import { ServerStoppedBanner } from './lib/ServerStoppedBanner';
import { WhenFreeBanner } from './toolbar/WhenFreeBanner';
import { LazyScreen } from './LazyScreen';
import { startPresence } from './presence';
import { useTheme } from './theme';
import { pollVisible, pollVisibleLoop } from './usePoll';
import { archiveKey, ghostNodeId, HR_ID, manageNodeId, projectNodeId, RANKING_ID, staffNodeId, SYNCED_NODE_ID, USER_NODE_ID, type StaffLink } from './board/layout';
import { seedSeenIdle } from './board/unread';
import { openSettings } from './toolbar/openSettings';
import { PairControls } from './toolbar/PairControls';
import { SystemMonitor } from './toolbar/SystemMonitor';
import { QuickJump } from './toolbar/QuickJump';
import type { TeamRow } from './detail/Detail';
import type { ChatFocus } from './chat/chatFocus';
import { noteStillWorking, runClose } from './chat/closeConversation';
import { type ConversationTitles, conversationTitle } from './detail/conversationTitle';
import { DrawerResize, useDrawerWidth } from './detail/DrawerResize';
import { leftOutByRetention } from './detail/oldConversations';
import { deletedNotice } from './detail/skillAccess';
import { companyName, effortLabel, employeeName } from './format';
import { t } from './i18n';
import { linkItem, parseOpenLink } from './inbox/deepLink';
import { taskIdOf, type InboxOpen } from './inbox/taskAlerts';
import { pendingOf } from './inbox/resolved';
import { useInbox } from './inbox/useInbox';
import { withTaskStaff } from './tasks/followUpNotice';
import { rankingGroups } from './ranking';
import { staffIndex } from './taskCost';
import type { AgentFormTarget } from './staff/AgentForm';
import { readTab, workspaceByProject, writeTab } from './office/workspaces';
import type { StaffFormMode } from './staff/HireForm';
import { directoryPerson } from './staff/directory';
import { UsageWarnings } from './chat/usageWarning';
import { DialogHost } from './lib/DialogHost';
import { Skeleton } from './lib/Skeleton';
import { askConfirm, showAlert } from './lib/dialogStore';
import { changePause } from './tasks/pauseState';

// Telas abertas por ação da pessoa: carregam sob demanda, fora do pacote inicial (o quadro é a única tela do primeiro desenho).
const loadDetail = () => import('./detail/Detail');
const loadChat = () => import('./chat/ChatView');
const AgentPanel = lazy(() => loadDetail().then((m) => ({ default: m.AgentPanel })));
const EmployeePanel = lazy(() => loadDetail().then((m) => ({ default: m.EmployeePanel })));
const PeoplePanel = lazy(() => import('./detail/PeoplePanel').then((m) => ({ default: m.PeoplePanel })));
const ProjectPanel = lazy(() => loadDetail().then((m) => ({ default: m.ProjectPanel })));
const RankingPanel = lazy(() => loadDetail().then((m) => ({ default: m.RankingPanel })));
const SkillPanel = lazy(() => loadDetail().then((m) => ({ default: m.SkillPanel })));
const SyncedPanel = lazy(() => loadDetail().then((m) => ({ default: m.SyncedPanel })));
const TaskCostPanel = lazy(() => import('./detail/TaskCostPanel').then((m) => ({ default: m.TaskCostPanel })));
const UserPanel = lazy(() => loadDetail().then((m) => ({ default: m.UserPanel })));
const AgentForm = lazy(() => import('./staff/AgentForm').then((m) => ({ default: m.AgentForm })));
const FilesBoard = lazy(() => import('./files/FilesBoard').then((m) => ({ default: m.FilesBoard })));
const HrPanel = lazy(() => import('./staff/HrPanel').then((m) => ({ default: m.HrPanel })));
const NewProjectForm = lazy(() => import('./office/NewProjectForm').then((m) => ({ default: m.NewProjectForm })));
const ProjectOffice = lazy(() => import('./office/ProjectOffice').then((m) => ({ default: m.ProjectOffice })));
const SchedulesBoard = lazy(() => import('./schedules/SchedulesBoard').then((m) => ({ default: m.SchedulesBoard })));
const StaffForm = lazy(() => import('./staff/HireForm').then((m) => ({ default: m.StaffForm })));
const TasksBoard = lazy(() => import('./tasks/TasksBoard').then((m) => ({ default: m.TasksBoard })));
const UncommittedPanel = lazy(() => import('./board/UncommittedPanel').then((m) => ({ default: m.UncommittedPanel })));

const ARCHIVED_KEY = 'myco.showArchived';
/** Quanto tempo o aviso de sucesso fica no canto antes de fechar sozinho. */
const NOTICE_MS = 7000;
/** Quanto tempo o alvo de um clique no aviso da caixa fica guardado se o chat não o atender. */
const JUMP_TARGET_MS = 3000;

type Selection =
  | { kind: 'ranking' }
  | { kind: 'hr' }
  | { kind: 'user' }
  | { kind: 'synced'; skills: Skill[] }
  | { kind: 'project'; id: string }
  /** manage: o RH editando a ficha (as abas do funcionário com o seletor de projeto), em vez da conversa. */
  | { kind: 'employee'; session: Session | null; staff: StaffProfile | null; projectId: string; ghost?: Session[]; manage?: true }
  | { kind: 'agent'; agent: Agent; projectId: string | null }
  | { kind: 'skill'; skill: Skill; projectId: string | null };

export function App() {
  const [board, setBoard] = useState<Board | null>(null);
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [costs, setCosts] = useState<CostReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showArchived, setShowArchived] = useState(() => readFlag(ARCHIVED_KEY));
  // Escolha salva (null = nunca escolheu): o padrão depende do nível de uso, que só chega com a config.
  const [animationsChoice, setAnimationsChoice] = useState(readAnimationsChoice);
  const [reduceMotion] = useState(systemReducesMotion);
  const animations = animationsOn(animationsChoice, config?.uiLevel ?? null, reduceMotion);
  const [form, setForm] = useState<{ projectId: string; mode: StaffFormMode } | null>(null);
  // A ficha embutida no "Mais" do funcionário: "Desfazer" relê.
  const [sheetReset, setSheetReset] = useState(0);
  const [agentForm, setAgentForm] = useState<AgentFormTarget | null>(null);
  /** "+ projeto" das abas: a empresa da aba de onde veio. */
  const [newProject, setNewProject] = useState<{ workspaceId: string | null } | null>(null);
  // Aviso no canto: o de sucesso fecha sozinho em 7s; o de erro ("sticky") fica até fechar no ×.
  const [notice, setNoticeState] = useState<{ text: string; sticky: boolean } | null>(null);
  const setNotice = (text: string | null, sticky = false) => setNoticeState(text === null ? null : { text, sticky });
  useEffect(() => {
    if (!notice || notice.sticky) return;
    const timer = setTimeout(() => setNoticeState(null), NOTICE_MS);
    return () => clearTimeout(timer);
  }, [notice]);
  // Navegador não pareado: uma ação recusada por isso mostra um aviso só, que sai quando outra passa. Na abertura não
  // dá para saber: o GET não leva Origin, e sem ele o `paired` de /api/server vem falso até no navegador pareado.
  const [needsPairing, setNeedsPairing] = useState(false);
  useEffect(() => {
    const show = () => setNeedsPairing(true);
    const hide = () => setNeedsPairing(false);
    window.addEventListener(NEEDS_PAIRING_EVENT, show);
    window.addEventListener(PAIRED_EVENT, hide);
    return () => {
      window.removeEventListener(NEEDS_PAIRING_EVENT, show);
      window.removeEventListener(PAIRED_EVENT, hide);
    };
  }, []);
  /** Quadro de tarefas aberto (id do projeto). */
  const [tasksFor, setTasksFor] = useState<string | null>(null);
  const [schedulesFor, setSchedulesFor] = useState<string | null>(null);
  /** Arquivos sem commit por conversa, aberto pelo selo do git (id do projeto). */
  const [uncFor, setUncFor] = useState<string | null>(null);
  /** Arquivos do projeto abertos (id do projeto). */
  const [filesFor, setFilesFor] = useState<string | null>(null);
  /** Arquivo que os Arquivos abrem já no editor (ex.: o guia SPEC.md). */
  const [filesPath, setFilesPath] = useState<string | null>(null);
  /** A linha desse arquivo onde o editor já abre (o "Corrigir" do aviso de segredo); sem ela, no começo. */
  const [filesLine, setFilesLine] = useState<number | null>(null);
  /** Tarefa escolhida no Ctrl+K: o quadro de tarefas abre com ela selecionada. */
  const [jumpTask, setJumpTask] = useState<string | null>(null);
  /** Conversa achada na busca do Ctrl+K (ou a do aviso): o painel do funcionário abre nela. Vale só para a seleção que a pediu. */
  const [jumpConversation, setJumpConversation] = useState<{ node: string; sessionId: string } | null>(null);
  const jumpTo = jumpConversation?.node === selectedId ? jumpConversation.sessionId : null;
  /** Clique num aviso da caixa: o balão da conversa a mostrar (largado quando o chat o atende). */
  const [jumpTarget, setJumpTarget] = useState<ChatFocus | null>(null);
  const jumpNonce = useRef(0);
  /** A seleção que o próprio `openInbox` fez: qualquer outra troca de seleção larga o alvo guardado. */
  const jumpSelection = useRef<string | null>(null);
  const clearJumpTarget = useCallback(() => setJumpTarget(null), []);
  useEffect(() => {
    if (selectedId !== jumpSelection.current) setJumpTarget(null);
    // Fechou o painel ou abriu outro: o próximo clique no cartão abre a conversa mais recente, não a pedida antes.
    setJumpConversation((j) => (j && j.node !== selectedId ? null : j));
  }, [selectedId]);
  // O painel pode nunca atender o alvo (não montou, a conversa não tem o balão): não fica guardado para depois.
  // O prazo só conta depois que o painel e o chat carregaram: em rede lenta eles chegam em dois pedidos seguidos, e contar
  // desde o clique vencia o alvo antes de o chat montar (sem rolar nem piscar). Pedir o chat já aqui também tira um dos pedidos da fila.
  useEffect(() => {
    if (!jumpTarget) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    void Promise.all([loadDetail(), loadChat()])
      .catch(() => {}) // falhou: a tela mostra o aviso de recarregar; o alvo some no prazo normal
      .then(() => {
        if (!cancelled) timer = setTimeout(() => setJumpTarget(null), JUMP_TARGET_MS);
      });
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [jumpTarget]);
  /** Tarefas em aberto por projeto, para o cabeçalho das salas. */
  const [taskSummary, setTaskSummary] = useState<Record<string, TaskSummary>>({});
  const readTaskSummary = useCallback(() => {
    api.taskSummary().then((next) => setTaskSummary((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)), () => {});
  }, []);
  useEffect(() => {
    readTaskSummary();
    return pollVisible(readTaskSummary, 15_000);
  }, [readTaskSummary]);
  /** Pausa o projeto (pergunta antes) ou o retoma; o resumo das salas relê na hora para o selo aparecer sem esperar o ciclo de 15 s. O erro (403, 404) vai num aviso. */
  const togglePause = useCallback(
    async (projectId: string, paused: boolean) => {
      try {
        const name = board?.projects.find((p) => p.id === projectId)?.name ?? projectId;
        if ((await changePause(projectId, name, paused)) !== undefined) readTaskSummary();
      } catch (e) {
        // Mensagem vazia = recusa por pareamento: o aviso do App já explica.
        if ((e as Error).message) void showAlert((e as Error).message);
      }
    },
    [board, readTaskSummary],
  );

  const load = useCallback(() => {
    api.board().then(
      (b) => {
        // Antes de desenhar: na primeira vez neste navegador, quem já está parado não acende a bolinha.
        seedSeenIdle(b.live);
        setBoard(b);
        setError(null);
      },
      (e: Error) => setError(e.message),
    );
  }, []);

  useEffect(() => {
    load();
    api.config().then(setConfig, () => {});
  }, [load]);

  // Sinal de que há uma aba aberta: com "parar ao fechar a aba" ligado, o servidor só para quando nenhuma dá sinal (server/tabPresence.ts).
  useEffect(() => startPresence(), []);

  // Voltando para a aba, relê projetos e fichas do disco: o que mudou fora (terminal, editor) aparece
  // sem botão de atualizar.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === 'visible') load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [load]);

  // A ficha do "Mais" do funcionário foi salva ou voltou a uma versão do histórico.
  const onSheetSaved = (profile: StaffProfile) => {
    setNotice(savedNotice(profile));
    load();
  };

  // Editor do RH: a aba aberta (fica ao trocar de projeto) e se a ficha tem edição sem salvar.
  const [manageTab, setManageTab] = useState('ficha');
  const sheetDirty = useRef(false);
  const onSheetDirty = useCallback((dirty: boolean) => {
    sheetDirty.current = dirty;
  }, []);
  const openManage = (projectId: string, staffId: string, tab = 'ficha') => {
    setManageTab(tab);
    setSelectedId(manageNodeId(projectId, staffId));
  };
  /** Sai do editor do RH (outro projeto, Conversar, voltar à lista): com ficha mexida e não salva, pergunta antes. */
  const leaveManage = async (go: () => void) => {
    if (sheetDirty.current && !(await askConfirm(t('hr.discardAsk')))) return;
    go();
  };
  // Esc fecha o painel lateral (pela confirmação do RH, se a ficha estiver mexida), mas só se nenhum modal, menu ou campo por cima já tratou a tecla.
  const leaveManageRef = useRef(leaveManage);
  leaveManageRef.current = leaveManage;
  useEffect(() => {
    if (!selectedId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (document.querySelector('.modal-backdrop, [role="dialog"], [role="menu"]')) return;
      void leaveManageRef.current(() => setSelectedId(null));
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selectedId]);

  // Uma conversa nova grava o transcript logo depois da primeira resposta.
  const reloadSoon = useCallback(() => {
    setTimeout(load, 2000);
  }, [load]);

  // Clicar num item da caixa (ou na notificação) abre o painel de quem espera.
  const openInbox = useCallback<InboxOpen>((item, opts) => {
    // Aviso de consumo (conta, sem projeto, ou orçamento de um projeto): não há quem abrir; o que se muda é a trava, em Configurações > Consumo.
    if (item.kind === 'usage') return openSettings('usage');
    // Aviso da máquina (sandbox do Codex): sem projeto nem conversa, não há o que abrir; o comando está no próprio aviso (caixa ou balão da conversa do Codex).
    if (item.codexSandbox) return;
    const openCard = (taskId: string) => {
      setSchedulesFor(null);
      setJumpTask(taskId);
      setTasksFor(item.projectId);
    };
    // Sem funcionário nem conversa (aviso do projeto, como chave no .mcp.json): a sala do projeto.
    // Conversa sem ficha: o funcionário fantasma do projeto, já nela.
    // Com conversa: a do aviso (não a mais recente do funcionário), rolada até o que o causou; o contador
    // faz um segundo clique no mesmo aviso rolar de novo.
    const openConversation = (it: InboxItem) => {
      const node = it.staffId ? staffNodeId(it.projectId, it.staffId) : it.sessionId ? ghostNodeId(it.projectId) : projectNodeId(it.projectId);
      jumpSelection.current = node;
      setJumpConversation(it.sessionId ? { node, sessionId: it.sessionId } : null);
      setJumpTarget(
        it.sessionId ? { projectId: it.projectId, staffId: it.staffId, sessionId: it.sessionId, itemId: it.itemId, quote: it.quote, nonce: ++jumpNonce.current } : null,
      );
      setSelectedId(node);
    };
    // Follow-up de tarefa que você pediu: o achado é um balão na conversa de trabalho da tarefa (o `sessionId` do item). O item não leva o funcionário dela (o `staffId` do follow-up é o de
    // quem faria o ajuste), então lê a tarefa; sem ela, ou se a conversa mudou, abre o card, como o follow-up de tarefa sem conversa. "Abrir card" da caixa manda o `taskId` e vai direto ao card.
    if (item.kind === 'followUp' && item.followUp && item.sessionId && !opts?.taskId) {
      const taskId = item.followUp.taskId;
      void api
        .tasks(item.projectId)
        .then((tasks) => withTaskStaff(item, tasks?.find((x) => x.id === taskId)))
        .catch(() => null)
        .then((target) => (target ? openConversation(target) : openCard(taskId)));
      return;
    }
    // Tarefa de que depende outra empacada, cartão esquecido em "a fazer", dúvida escalada ou tarefa parada: não há conversa; abre o quadro
    // de tarefas do projeto já no card (o da ação, quando o link manda para a tarefa que segura esta).
    const taskId = opts?.taskId ?? taskIdOf(item);
    if (taskId) return openCard(taskId);
    openConversation(item);
  }, []);
  const inbox = useInbox(openInbox);

  // A extensão do Chrome abre o Club com `#abrir?…` ao clicar numa notificação (ver inbox/deepLink.ts): com o quadro carregado, vai à tela do
  // aviso e tira o link do endereço (recarregar a página não abre de novo).
  const boardReady = board !== null;
  useEffect(() => {
    if (!boardReady) return;
    const go = () => {
      const link = parseOpenLink(window.location.hash);
      if (!link) return;
      window.history.replaceState(null, '', window.location.pathname + window.location.search);
      if (!link.tasks) return openInbox(linkItem(link));
      setSchedulesFor(null);
      setJumpTask(link.taskId ?? null);
      setTasksFor(link.projectId);
    };
    go();
    window.addEventListener('hashchange', go);
    return () => window.removeEventListener('hashchange', go);
  }, [boardReady, openInbox]);

  // Conversa que acabou de nascer (pedido do guia do projeto): o painel do funcionário abre nela, mesmo antes de o quadro relê-la.
  const openNewConversation = useCallback(
    (projectId: string, staffId: string | null, sessionId: string) => {
      // Sem ficha: o funcionário fantasma (Freela) do projeto, já na conversa.
      const node = staffId ? staffNodeId(projectId, staffId) : ghostNodeId(projectId);
      jumpSelection.current = node;
      setJumpConversation({ node, sessionId });
      setJumpTarget({ projectId, staffId, sessionId, nonce: ++jumpNonce.current });
      setSelectedId(node);
      reloadSoon();
    },
    [reloadSoon],
  );

  // O título da aba traz quantas coisas esperam você: dá para ver sem trazer o Claudio’s Club para a frente.
  useEffect(() => {
    const name = companyName(config?.companyName);
    const pending = pendingOf(inbox.items).length;
    document.title = pending ? `(${pending}) ${name}` : name;
  }, [config?.companyName, inbox.items]);

  // Estado ao vivo por polling (SSE na Fase 3). Só troca o board se algo mudou, para não redesenhar à toa.
  // Sessão viva que o quadro ainda não conhece (conversa nova, que grava o transcript só depois da primeira
  // resposta): relê o quadro, até ela aparecer, para entrar no organograma já "trabalhando", sem F5.
  const boardRef = useRef(board);
  boardRef.current = board;
  useEffect(() => {
    const reloads = new Map<string, number>();
    return pollVisible(() => {
      api.live().then(
        (live) => {
          setBoard((b) => (b && JSON.stringify(b.live) !== JSON.stringify(live) ? { ...b, live } : b));
          const b = boardRef.current;
          if (!b) return;
          const known = new Set(Object.values(b.sessions).flat().map((x) => x.id));
          const missing = live.filter((l) => l.alive && !known.has(l.sessionId) && (reloads.get(l.sessionId) ?? 0) < 10);
          if (!missing.length) return;
          // No máximo 10 releituras por sessão (uma a cada 3 s): uma sessão de outra pasta nunca aparece.
          missing.forEach((l) => reloads.set(l.sessionId, (reloads.get(l.sessionId) ?? 0) + 1));
          load();
        },
        () => {},
      );
    }, 3000);
  }, [load]);

  // Estado do código (branch, sem commit, remoto) no cabeçalho de cada sala; muda devagar.
  const [git, setGit] = useState<Record<string, GitState>>({});
  useEffect(() => {
    const read = () =>
      api.git().then((next) => setGit((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next)), () => {});
    void read();
    return pollVisible(read, 30_000);
  }, []);

  // Custos: a 1ª leitura dos transcripts demora; enquanto isso, consulta mais vezes.
  useEffect(() => {
    return pollVisibleLoop(async () => {
      const next = await api.costs().catch(() => null);
      if (next) setCosts((prev) => (prev && sameCosts(prev, next) ? prev : next));
      return next?.scanning ? 3000 : 30_000;
    });
  }, []);

  const toggle = (key: string, set: (v: boolean) => void) => (value: boolean) => {
    set(value);
    writeFlag(key, value);
  };

  const rename = async (companyName: string) => setConfig(await api.saveConfig({ companyName }));
  const saveUsageStop = async (usageStop: UsageStop) => setConfig(await api.saveConfig({ usageStop }));
  const saveSendWhileBusy = async (sendWhileBusy: SendPriority) => setConfig(await api.saveConfig({ sendWhileBusy }));
  const saveUiLevel = async (uiLevel: UiLevel) => setConfig(await api.saveConfig({ uiLevel }));
  // Simples por padrão, também enquanto o config não chega (sem piscar o avançado).
  const simple = config?.uiLevel !== 'advanced';
  const saveProjectColor = async (projectId: string, color: ProjectColor | null) =>
    setConfig(await api.saveConfig({ projectColors: { [projectId]: color } }));
  // O quadro, as abas e a caixa leem o nome do projeto do snapshot: recarrega junto com a config.
  const saveProjectName = async (projectId: string, name: string | null) => {
    setConfig(await api.saveConfig({ projectNames: { [projectId]: name } }));
    load();
  };
  const saveBoardBackground = async (boardBackground: Partial<BoardBackground>) => setConfig(await api.saveConfig({ boardBackground }));
  const saveProjectBudget = async (projectId: string, budget: number | null) =>
    setConfig(await api.saveConfig({ projectBudgets: { [projectId]: budget } }));
  // Aba de workspace (filtra o quadro) e o fundo dela: cada workspace pode ter o seu, para dar para
  // saber de relance em qual se está; sem escolha, vale o fundo geral.
  const [workspaceTab, setWorkspaceTabState] = useState(readTab);
  const setWorkspaceTab = (tab: string) => {
    setWorkspaceTabState(tab);
    writeTab(tab);
  };
  const tabBackground = config?.workspaces.find((w) => w.id === workspaceTab)?.background;
  useBoardBackground({
    light: tabBackground?.light ?? config?.boardBackground.light ?? null,
    dark: tabBackground?.dark ?? config?.boardBackground.dark ?? null,
  });

  /** Projeto novo (ou o demo): recarrega o quadro e o config (o workspace dele) e abre a sala. */
  const projectCreated = (projectId: string) => {
    load();
    void api.config().then(setConfig, () => {});
    setSelectedId(projectNodeId(projectId));
  };

  // Arquivar fecha o processo: uma sessão solta que trabalha pede a confirmação (`runClose`, que mostra o risco ou o motivo da recusa e devolve null
  // se nada foi arquivado); funcionário e projeto fecham só as paradas, e as que seguem trabalhando são avisadas depois.
  const archive = async (kind: 'project' | 'session', id: string, archived: boolean) => {
    const r = await runClose(false, { working: 'chat.archiveConfirmWorking' }, (confirm) => api.archive(kind, id, archived, confirm));
    if (!r) return;
    setConfig(r.done);
    if (archived && !showArchived) setSelectedId(null);
    await noteStillWorking(r.done.closing);
  };

  // Conversa arquivada só some do seletor do chat: não fecha o painel nem mexe na seleção (por isso não passa pelo `archive`).
  // Quem chama (o seletor) já tratou a confirmação de uma que trabalha: o servidor recusa (409) sem `confirm`, e nada é arquivado.
  const archiveConversation = async (id: string, archived: boolean, confirm = false) => setConfig(await api.archive('conversation', id, archived, confirm));
  // Renomear grava só no config (não no transcript: a data da conversa não muda, então ela não desarquiva).
  const renameConversation = async (id: string, title: string | null) => setConfig(await api.setConversationTitle(id, title));
  // "Mostrar antigas" do seletor: as conversas que a retenção tirou da lista, por projeto (a chave existe = estão sendo mostradas).
  // Vêm só do projeto pedido (`?old=1`), sem reler o quadro todo; o quadro continua com a lista curta.
  const [oldSessions, setOldSessions] = useState<Record<string, Session[]>>({});
  const showOldConversations = async (projectId: string, shown: boolean) => {
    if (!shown) return setOldSessions(({ [projectId]: _drop, ...rest }) => rest);
    const detail = await api.project(projectId, { old: true });
    setOldSessions((prev) => ({ ...prev, [projectId]: detail.sessions }));
  };
  /** A retenção do projeto como o seletor lê: o prazo de arquivar e, se já pediu, as antigas. */
  const retentionOf = (projectId: string) => ({ archiveAfterDays: config?.archiveAfterDays ?? 0, old: oldSessions[projectId] });
  const archivedList = config?.archived.sessions;
  const selection = useMemo(
    () => (board ? resolveSelection(board, selectedId, new Set(archivedList ?? []), showArchived) : null),
    [board, selectedId, archivedList, showArchived],
  );
  // Chat do funcionário no fundo do workspace do projeto dele (não no da aba aberta): a cor diz de
  // quem é a conversa. Sem fundo no workspace, vale o geral; sem geral, o de fábrica.
  const theme = useTheme();
  const chatStyle = useMemo(() => {
    if (!board || selection?.kind !== 'employee') return undefined;
    const wsId = workspaceByProject(board.projects, config).get(selection.projectId);
    const ws = config?.workspaces.find((w) => w.id === wsId);
    const style = boardStyle(ws?.background[theme] ?? config?.boardBackground[theme] ?? null, theme);
    // Véu da cor do projeto por cima (styles.css: .drawer-chat .chat-list); sem cor, só o fundo.
    const color = config?.projectColors[selection.projectId];
    if (color) style['--chat-tint'] = `color-mix(in srgb, ${colorCss(color)} var(--project-tint-mix), transparent)`;
    return style;
  }, [board, selection, config, theme]);
  const [drawerWidth, setDrawerWidth] = useDrawerWidth();
  // Desligar o gestor (o "x" na linha do organograma). O corpo muda a cada render (lê o board atual), mas o que as linhas recebem não: com uma
  // função nova a cada render, o valor de EdgeActions (board/Board.tsx) mudava e todas as linhas do quadro redesenhavam junto com o App.
  const unlinkLatest = useRef<(link: StaffLink) => void>(() => {});
  unlinkLatest.current = ({ projectId, staffId, managerId }) => {
    const who = board?.staff.find((s) => s.projectId === projectId && s.id === staffId);
    const boss = board?.staff.find((s) => s.projectId === projectId && s.id === managerId);
    api.removeManager(projectId, staffId, managerId).then(
      () => {
        setNotice(
          t('app.unlinkDone', {
            boss: boss?.name ?? t('app.fallbackManager'),
            who: who?.name ?? t('app.fallbackEmployee'),
          }),
        );
        load();
      },
      (e: Error) => !isPairingError(e) && setNotice(t('app.unlinkFailed', { error: e.message }), true),
    );
  };
  const onUnlink = useCallback((link: StaffLink) => unlinkLatest.current(link), []);
  const isArchived = (kind: 'project' | 'session', id: string) =>
    (kind === 'project' ? config?.archived.projects : config?.archived.sessions)?.includes(id) ?? false;

  return (
    <div className={`app ${animations ? 'anim-on' : 'anim-off'}`}>
      <ServerStoppedBanner />
      <WhenFreeBanner />
      {!board && <div className="center">{error ? <p className="error">{error}</p> : <Skeleton label={t('app.loadingBoard')} variant="columns" />}</div>}
      {board && (
        <ReactFlowProvider>
          <BoardView
            board={board}
            config={config}
            costs={costs}
            git={git}
            tasks={taskSummary}
            onOpenTasks={setTasksFor}
            onTogglePause={(projectId, paused) => void togglePause(projectId, paused)}
            onOpenUncommitted={setUncFor}
            showArchived={showArchived}
            onToggleArchived={toggle(ARCHIVED_KEY, setShowArchived)}
            animations={animations}
            onToggleAnimations={toggle(ANIMATIONS_KEY, setAnimationsChoice)}
            selectedId={selectedId}
            onSelect={setSelectedId}
            inbox={inbox}
            onOpenInbox={openInbox}
            onOpenInboxFile={(item, path, line) => {
              setFilesPath(path);
              setFilesLine(line ?? null);
              setFilesFor(item.projectId);
            }}
            // Ação barrada: o atalho leva à ficha de quem foi barrado, na aba Projeto (autonomia e servidores); no nível simples essa aba não existe, o projeto vem embaixo da Ficha.
            onOpenInboxSheet={(item) => {
              if (item.staffId) void leaveManage(() => openManage(item.projectId, item.staffId!, simple ? 'ficha' : 'projeto'));
            }}
            onRename={rename}
            onUsageStop={saveUsageStop}
            onSendWhileBusy={saveSendWhileBusy}
            onUiLevel={saveUiLevel}
            onBoardBackground={saveBoardBackground}
            onProjectBudget={saveProjectBudget}
            onConfig={setConfig}
            tab={workspaceTab}
            onTab={setWorkspaceTab}
            onNewProject={(workspaceId) => setNewProject({ workspaceId })}
            onProjectCreated={projectCreated}
            images={board.images}
            onHireFrom={(projectId, managerId) =>
              setForm({ projectId, mode: { kind: 'hire', reportsTo: managerId ? [managerId] : [] } })
            }
            onCopyFrom={(projectId, fromProjectId, staffId, reportsTo) => {
              const who = board.staff.find((s) => s.projectId === fromProjectId && s.id === staffId);
              const from = board.projects.find((p) => p.id === fromProjectId);
              if (who) setForm({ projectId, mode: { kind: 'hire', reportsTo, copy: directoryPerson(who, from?.name ?? fromProjectId) } });
            }}
            onLink={(projectId, staffId, managerId) => {
              const who = board.staff.find((s) => s.projectId === projectId && s.id === staffId);
              const boss = board.staff.find((s) => s.projectId === projectId && s.id === managerId);
              api.addManager(projectId, staffId, managerId).then(
                () => {
                  setNotice(
                    t('app.linkDone', {
                      boss: boss?.name ?? t('app.fallbackManager'),
                      who: who?.name ?? t('app.fallbackEmployee'),
                    }),
                  );
                  load();
                },
                (e: Error) => !isPairingError(e) && setNotice(t('app.linkFailed', { error: e.message }), true),
              );
            }}
            onUnlink={onUnlink}
          />
        </ReactFlowProvider>
      )}
      {board && selection && (
        <aside
          className={`drawer ${selection.kind === 'employee' ? 'drawer-wide drawer-chat' : ''}`}
          style={chatStyle && { ...chatStyle, '--drawer-w': `${drawerWidth}px` } as CSSProperties}
        >
          {selection.kind === 'employee' && <DrawerResize width={drawerWidth} onResize={setDrawerWidth} />}
          <button className="drawer-close" onClick={() => void leaveManage(() => setSelectedId(null))} aria-label={t('app.close')}>
            ×
          </button>
          <LazyScreen>
            {(selection.kind === 'hr' || selection.kind === 'ranking') && (
              <PeoplePanel
                view={selection.kind}
                onView={(view) => setSelectedId(view === 'hr' ? HR_ID : RANKING_ID)}
                hr={
                  <LazyScreen>
                    <HrPanel
                      profiles={board.staff}
                      onEdit={(p) => {
                        // Projeto fora do quadro (arquivado): o painel do funcionário não teria onde abrir.
                        if (board.staff.some((s) => s.projectId === p.projectId && s.id === p.staffId)) openManage(p.projectId, p.staffId);
                        else setNotice(t('hr.openMissing', { project: p.projectName }), true);
                      }}
                      onConfig={setConfig}
                      onChanged={load}
                      onNotice={(text) => setNotice(text)}
                    />
                  </LazyScreen>
                }
                ranking={(tab) => {
                  const openTask = (projectId: string, taskId: string) => {
                    setJumpTask(taskId);
                    setTasksFor(projectId);
                  };
                  // Com o próprio Suspense: na primeira troca de aba só o conteúdo espera, o cabeçalho e as abas do PeoplePanel ficam.
                  return (
                    <LazyScreen>
                      {tab === 'tasks' ? (
                        <TaskCostPanel staff={staffIndex(board)} onOpenTask={openTask} onOpenPerson={(p) => openManage(p.projectId, p.staffId)} />
                      ) : (
                        <RankingPanel
                          tab={tab}
                          groups={rankingGroups(board, config)}
                          agents={Object.entries(costs?.agents ?? {})
                            .map(([type, c]) => ({ type, usd: c.usd, runs: c.runs }))
                            .sort((a, b) => b.usd - a.usd)}
                          system={costs?.system}
                          scanning={costs?.scanning ?? true}
                          onSelect={setSelectedId}
                          onOpenPerson={(p) => openManage(p.projectId, p.staffId)}
                          onOpenTask={openTask}
                        />
                      )}
                    </LazyScreen>
                  );
                }}
              />
            )}
            {selection.kind === 'user' && (
              <UserPanel
                scope={board.user}
                onNewAgent={() => setAgentForm({ scope: 'user', projectId: null })}
                onEditAgent={(name) => setAgentForm({ scope: 'user', projectId: null, name })}
                onSkillsChanged={load}
              />
            )}
            {selection.kind === 'synced' && <SyncedPanel skills={selection.skills} />}
            {selection.kind === 'project' && (
              <ProjectPanel
                onTasks={() => setTasksFor(selection.id)}
                onSchedules={() => setSchedulesFor(selection.id)}
                onFiles={() => {
                  setFilesPath(null);
                  setFilesLine(null);
                  setFilesFor(selection.id);
                }}
                onOpenFile={(path) => {
                  setFilesPath(path);
                  setFilesLine(null);
                  setFilesFor(selection.id);
                }}
                onOpenConversation={(staffId, sessionId) => openNewConversation(selection.id, staffId, sessionId)}
                onTeamImported={load}
                tasks={taskSummary[selection.id] ?? null}
                onTogglePause={() => void togglePause(selection.id, !!taskSummary[selection.id]?.paused)}
                office={
                  <LazyScreen>
                    <ProjectOffice projectId={selection.id} config={config} onConfig={setConfig} />
                  </LazyScreen>
                }
                onNewAgent={() => setAgentForm({ scope: 'project', projectId: selection.id })}
                onEditAgent={(name) => setAgentForm({ scope: 'project', projectId: selection.id, name })}
                onSkillsChanged={load}
                id={selection.id}
                live={board.live}
                {...projectTeam(board, costs, selection.id, retentionOf(selection.id))}
                onOpenStaff={(staffId) => setSelectedId(staffNodeId(selection.id, staffId))}
                onOpenSession={(sessionId) => {
                  // O mesmo painel do cartão fantasma, já nesta conversa (Trazer e Efetivar ficam por lá).
                  const node = ghostNodeId(selection.id);
                  setJumpConversation({ node, sessionId });
                  setSelectedId(node);
                }}
                hiddenSessions={showArchived ? undefined : new Set(archivedList ?? [])}
                conversationTitles={config?.conversationTitles}
                cost={costs?.projects[selection.id] ?? null}
                archived={isArchived('project', selection.id)}
                onArchive={(v) => archive('project', selection.id, v)}
                onHire={() => setForm({ projectId: selection.id, mode: { kind: 'hire', reportsTo: [] } })}
                image={board.images[selection.id] ?? null}
                color={config?.projectColors[selection.id] ?? null}
                onColor={(color) => saveProjectColor(selection.id, color)}
                onName={(name) => saveProjectName(selection.id, name)}
                totalUsd={costs?.total.usd ?? 0}
                onImage={async (dataUrl) => {
                  await api.saveProjectImage(selection.id, dataUrl);
                  load();
                }}
              />
            )}
            {selection.kind === 'employee' && (
              <EmployeePanel
                key={`${selectedId}:${jumpTo ?? ''}`}
                initialConversation={jumpTo}
                focus={jumpTarget}
                onFocusDone={clearJumpTarget}
                onOpenFile={(path, line) => {
                  setFilesPath(path);
                  setFilesLine(line ?? null);
                  setFilesFor(selection.projectId);
                }}
                inbox={inbox.items}
                onDismissAlert={(item) => inbox.dismiss(item)}
                onInboxChanged={inbox.refresh}
                team={board.staff.filter((s) => s.projectId === selection.projectId)}
                session={
                  selection.session && {
                    ...selection.session,
                    live: board.live.find((l) => l.sessionId === selection.session!.id) ?? selection.session.live,
                  }
                }
                live={board.live}
                staff={selection.staff}
                managers={board.staff.filter((s) => s.projectId === selection.projectId && selection.staff?.reportsTo.includes(s.id))}
                project={board.projects.find((p) => p.id === selection.projectId) ?? null}
                costUsd={employeeCost(costs, selection)}
                totalUsd={costs?.total.usd ?? 0}
                ghost={!!selection.ghost}
                manage={manageOf(board, selection, manageTab, setManageTab, leaveManage, setSelectedId)}
                archived={
                  selection.ghost ? selection.ghost.every((s) => isArchived('session', s.id)) : isArchived('session', archiveKey(selection))
                }
                onArchive={async (v) => {
                  // O fantasma arquiva (ou desarquiva) todas as conversas dele.
                  if (selection.ghost) for (const s of selection.ghost) await archive('session', s.id, v);
                  else await archive('session', archiveKey(selection), v);
                }}
                onHireSub={() => setForm({ projectId: selection.projectId, mode: { kind: 'hire', reportsTo: selection.staff ? [selection.staff.id] : [] } })}
                onEdit={(sessionId) => {
                  if (selection.staff) return setForm({ projectId: selection.projectId, mode: { kind: 'edit', profile: selection.staff } });
                  // Sem ficha: a conversa aberta no painel (no fantasma, pode não ser a do cartão).
                  const session = (sessionId && board.sessions[selection.projectId]?.find((s) => s.id === sessionId)) || selection.session;
                  if (session) setForm({ projectId: selection.projectId, mode: { kind: 'adopt', session } });
                }}
                sheetForm={(tab, onTab) =>
                  selection.staff && (
                    // A chave troca quando a ficha muda (salvar, restaurar, rotinas) ou ao desfazer: o formulário relê.
                    <LazyScreen>
                      <StaffForm
                        key={`${selection.staff.id}:${selection.staff.updatedAt}:${sheetReset}`}
                        embedded
                        board={board}
                        projectId={selection.projectId}
                        mode={{ kind: 'edit', profile: selection.staff }}
                        simple={simple}
                        codexReview={config?.codexReview ?? false}
                        codexBrowser={config?.codexBrowser ?? false}
                        tab={tab}
                        onTab={onTab}
                        onDirty={onSheetDirty}
                        onClose={() => setSheetReset((n) => n + 1)}
                        onHired={() => {}}
                        onSaved={onSheetSaved}
                      />
                    </LazyScreen>
                  )
                }
                onRestored={onSheetSaved}
                onSessionStarted={reloadSoon}
                simple={simple}
                onShowAdvanced={() => void saveUiLevel('advanced')}
                conversations={
                  selection.staff
                    ? staffConversations(board, selection.staff, config?.conversationTitles, retentionOf(selection.projectId))
                    : (selection.ghost ?? []).map((s) => ({ id: s.id, title: conversationTitle(s, config?.conversationTitles), updatedAt: s.updatedAt }))
                }
                oldConversations={
                  selection.staff && (config?.archiveAfterDays ?? 0) > 0
                    ? {
                        shown: !!oldSessions[selection.projectId],
                        hidden: leftOutOf(board, selection.staff, retentionOf(selection.projectId)).size,
                        onChange: (shown) => showOldConversations(selection.projectId, shown),
                      }
                    : undefined
                }
                conversationTitles={config?.conversationTitles}
                onRenameConversation={renameConversation}
                archivedConversations={config?.archived.conversations}
                onArchiveConversation={archiveConversation}
                onChanged={() => {
                  load();
                  // Efetivar desarquiva no servidor: os arquivados do config mudam também.
                  void api.config().then(setConfig, () => {});
                }}
              />
            )}
            {selection.kind === 'agent' && (
              <AgentPanel
                onEdit={() =>
                  setAgentForm({
                    scope: selection.agent.scope === 'user' ? 'user' : 'project',
                    projectId: selection.projectId,
                    name: selection.agent.name,
                  })
                }
                agent={selection.agent}
                cost={costs?.agents[selection.agent.name] ?? null}
                agentsUsd={Object.values(costs?.agents ?? {}).reduce((s, a) => s + a.usd, 0)}
              />
            )}
            {selection.kind === 'skill' && (
              <SkillPanel
                skill={selection.skill}
                projectId={selection.projectId}
                onChanged={load}
                onDeleted={(done) => {
                  const { skill } = selection;
                  const { key, hooks, backups } = deletedNotice(done);
                  setSelectedId(null);
                  // O caminho da lixeira (e os backups dos settings, se saíram hooks) ficam no aviso até o ×: é o que a pessoa precisa para recuperar.
                  setNotice(t(key, { name: skill.name, trash: done.trash, dir: skill.dirPath, hooks, backups }), true);
                  load();
                }}
              />
            )}
          </LazyScreen>
        </aside>
      )}
      {newProject && (
        <LazyScreen modal>
          <NewProjectForm
            workspaces={config?.workspaces ?? []}
            workspaceId={newProject.workspaceId}
            onClose={() => setNewProject(null)}
            onCreated={(projectId) => {
              setNewProject(null);
              projectCreated(projectId);
            }}
          />
        </LazyScreen>
      )}
      {agentForm && (
        <LazyScreen modal>
          <AgentForm
            target={agentForm}
            onClose={() => setAgentForm(null)}
            onSaved={(a) => {
              setAgentForm(null);
              const how = [a.model && t('app.modelValue', { value: a.model }), a.effort && t('app.effortValue', { value: effortLabel(a.effort) })]
                .filter(Boolean)
                .join(', ');
              setNotice(t('app.agentSaved', { name: a.name, how: how ? ` (${how})` : '' }));
              load();
            }}
          />
        </LazyScreen>
      )}
      {board && (
        <QuickJump
          board={board}
          taskProjects={Object.keys(taskSummary)}
          titles={config?.conversationTitles}
          onJump={(t) => {
            setSchedulesFor(null);
            if (t.kind === 'task') {
              setJumpTask(t.taskId);
              setTasksFor(t.projectId);
              return;
            }
            setTasksFor(null);
            const node = t.kind === 'staff' ? staffNodeId(t.projectId, t.staffId) : projectNodeId(t.projectId);
            setJumpConversation(t.kind === 'staff' && t.sessionId ? { node, sessionId: t.sessionId } : null);
            setSelectedId(node);
          }}
        />
      )}
      {board && uncFor && (
        <LazyScreen modal>
          <UncommittedPanel
            projectId={uncFor}
            projectName={board.projects.find((p) => p.id === uncFor)?.name ?? uncFor}
            onOpenConversation={(staffId, sessionId) => {
              setUncFor(null);
              openNewConversation(uncFor, staffId, sessionId);
            }}
            onClose={() => setUncFor(null)}
          />
        </LazyScreen>
      )}
      {board && tasksFor && (
        <LazyScreen modal>
          <TasksBoard
            key={`${tasksFor}:${jumpTask ?? ''}`}
            initialTaskId={jumpTask}
            projectId={tasksFor}
            projectName={board.projects.find((p) => p.id === tasksFor)?.name ?? tasksFor}
            staff={board.staff.filter((s) => s.projectId === tasksFor)}
            costs={costs}
            inboxItems={inbox.items}
            onOpenInbox={(item) => {
              // O atalho do pedido de permissão: fecha o quadro e abre a conversa no cartão (como clicar no item da caixa).
              setTasksFor(null);
              setJumpTask(null);
              openInbox(item);
            }}
            onClose={() => {
              setTasksFor(null);
              setJumpTask(null);
            }}
            onOpenStaff={(staffId) => {
              setTasksFor(null);
              setSelectedId(staffNodeId(tasksFor, staffId));
              reloadSoon();
            }}
            onChanged={() => {
              readTaskSummary();
              reloadSoon();
            }}
            onOpenSchedules={() => {
              setSchedulesFor(tasksFor);
              setTasksFor(null);
              setJumpTask(null);
            }}
          />
        </LazyScreen>
      )}
      {board && schedulesFor && (
        <LazyScreen modal>
          <SchedulesBoard
            key={schedulesFor}
            projectId={schedulesFor}
            projectName={board.projects.find((p) => p.id === schedulesFor)?.name ?? schedulesFor}
            staff={board.staff.filter((s) => s.projectId === schedulesFor)}
            onClose={() => setSchedulesFor(null)}
            onOpenConversation={(staffId, sessionId) => {
              setSchedulesFor(null);
              openNewConversation(schedulesFor, staffId, sessionId);
            }}
            onOpenTasks={() => {
              setTasksFor(schedulesFor);
              setSchedulesFor(null);
            }}
            onChanged={reloadSoon}
          />
        </LazyScreen>
      )}
      {board && filesFor && (
        <LazyScreen modal>
          <FilesBoard
            key={filesFor}
            projectId={filesFor}
            projectName={board.projects.find((p) => p.id === filesFor)?.name ?? filesFor}
            openPath={filesPath}
            openLine={filesLine}
            onClose={() => setFilesFor(null)}
          />
        </LazyScreen>
      )}
      {board && form && (
        <LazyScreen modal>
          <StaffForm
            key={form.mode.kind === 'edit' ? form.mode.profile.updatedAt : 'novo'}
            board={board}
            projectId={form.projectId}
            mode={form.mode}
            simple={simple}
            codexReview={config?.codexReview ?? false}
            codexBrowser={config?.codexBrowser ?? false}
            onClose={() => setForm(null)}
            onHired={(profile, launch) => {
              setForm(null);
              setNotice(
                launch === null
                  ? t('app.hiredChat', { name: profile.name })
                  : launch.ok
                    ? t('app.hiredLaunched', { name: profile.name })
                    : t('app.hiredNotLaunched', { name: profile.name, error: String(launch.error) }),
                launch !== null && !launch.ok,
              );
              setSelectedId(staffNodeId(profile.projectId, profile.id));
              load();
              setTimeout(load, 5000);
            }}
            onSaved={(profile) => {
              setForm(null);
              setNotice(savedNotice(profile));
              // Quem ganhou ficha agora muda de nó (sessão solta → funcionário com ficha).
              setSelectedId(staffNodeId(profile.projectId, profile.id));
              load();
            }}
          />
        </LazyScreen>
      )}
      <SystemMonitor />
      <UsageWarnings />
      <DialogHost />
      {needsPairing ? (
        <div className="notice notice-pair" role="alert">
          <strong>{t('toolbar.pairNotice')}</strong>
          <PairControls
            onPaired={() => {
              setNeedsPairing(false);
              setNotice(t('toolbar.pairPaired'));
              // Aberta sem parear, a tela não leu nada (o GET sem o cookie é 401): relê o quadro e a config.
              load();
              api.config().then(setConfig, () => {});
            }}
          />
          <button className="drawer-close" onClick={() => setNeedsPairing(false)} aria-label={t('app.closeNotice')}>
            ×
          </button>
        </div>
      ) : notice && (
        <div className="notice" role="status">
          <span>{notice.text}</span>
          <button className="drawer-close" onClick={() => setNotice(null)} aria-label={t('app.closeNotice')}>
            ×
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Conversas de um funcionário, da mais recente à mais antiga, cada uma pelo título gerado ou, enquanto ele não vem,
 * pelo assunto (a tarefa ou a 1ª mensagem): o título do Claude Code é o nome dele em todas. As da worktree dele ficam
 * noutra pasta do Claude Code; as que ainda não gravaram nada entram pela data de início. O título que o user deu à
 * conversa (`titles`) vale mais que os dois. Retenção (`retention`): as que o quadro não lista por estarem paradas além
 * do prazo ficam de fora, até pedirem "Mostrar antigas" (`old` = as do projeto que o servidor devolveu com `?old=1`).
 */
function staffConversations(board: Board, staff: StaffProfile, titles?: ConversationTitles, retention?: Retention) {
  const known = new Map(Object.values(board.sessions).flat().map((s) => [s.id, s]));
  for (const s of retention?.old ?? []) if (!known.has(s.id)) known.set(s.id, s);
  const out = leftOutOf(board, staff, retention);
  return staff.sessions
    .filter((x) => !out.has(x.id))
    .map((x) => {
      const s = known.get(x.id);
      return { id: x.id, title: conversationTitle({ id: x.id, reviewTask: s?.reviewTask, aiTitle: s?.aiTitle, topic: s?.topic }, titles), updatedAt: s?.updatedAt ?? x.startedAt };
    })
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
}

/** O prazo de arquivar da retenção e as conversas antigas que já foram buscadas (ver `staffConversations`). */
type Retention = { archiveAfterDays: number; old?: Session[] };

/** As conversas da ficha que a retenção deixou fora da lista; vazio com "Mostrar antigas" ligado ou sem prazo. */
function leftOutOf(board: Board, staff: StaffProfile, retention?: Retention): Set<string> {
  if (!retention || retention.old) return new Set();
  const listed = new Set(Object.values(board.sessions).flat().map((s) => s.id));
  return leftOutByRetention(staff.sessions, listed, retention.archiveAfterDays);
}

/** "Ficha salva", contando as cópias que receberam a edição junto (`copiesUpdated`, da resposta do servidor). */
function savedNotice(profile: StaffProfile & { copiesUpdated?: number }): string {
  const n = profile.copiesUpdated ?? 0;
  if (!n) return t('app.profileSaved', { name: profile.name });
  return t(n === 1 ? 'hr.savedCopiesOne' : 'hr.savedCopiesOther', { name: profile.name, n });
}

/** Prioridade do status ao vivo quando o funcionário tem mais de uma conversa aberta. */
const STATUS_RANK: Record<string, number> = { busy: 3, waiting: 2, idle: 1 };

/**
 * A equipe do projeto no painel: uma linha por funcionário (as conversas dele somadas), em vez de
 * uma por conversa. `owned`: as sessões que têm dono, para o painel separar as sem ficha.
 */
function projectTeam(board: Board, costs: CostReport | null, projectId: string, retention?: Retention): { team: TeamRow[]; owned: Set<string> } {
  const staff = board.staff.filter((s) => s.projectId === projectId);
  const bySession = costs?.projects[projectId]?.sessions ?? {};
  const team = staff
    .filter((s) => !s.ended)
    .map((s) => {
      const ids = new Set(s.sessions.map((x) => x.id));
      const live = board.live.filter((l) => l.alive && ids.has(l.sessionId));
      const status = live.map((l) => l.status ?? 'idle').sort((a, b) => (STATUS_RANK[b] ?? 0) - (STATUS_RANK[a] ?? 0))[0] ?? null;
      const conversations = staffConversations(board, s, undefined, retention);
      const spent = [...ids].map((id) => bySession[id]).filter((v): v is number => v !== undefined);
      return {
        staff: s,
        conversations: conversations.length,
        lastAt: conversations[0]?.updatedAt ?? null,
        status,
        costUsd: spent.length ? spent.reduce((a, b) => a + b, 0) : null,
      };
    })
    .sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''));
  return { team, owned: new Set(staff.flatMap((s) => s.sessions.map((x) => x.id))) };
}

/** As fichas da mesma pessoa no quadro (mesmo personId), uma por projeto e em ordem de projeto; a própria sempre entra. */
function personCopies(board: Board, staff: StaffProfile) {
  const same = staff.personId ? board.staff.filter((s) => s.personId === staff.personId) : [staff];
  return same
    .map((s) => ({ projectId: s.projectId, staffId: s.id, projectName: board.projects.find((p) => p.id === s.projectId)?.name ?? s.projectId }))
    .sort((a, b) => a.projectName.localeCompare(b.projectName));
}

/** O que o painel do funcionário precisa para ser o editor do RH (seletor de projeto, Conversar, voltar); undefined na conversa. */
function manageOf(
  board: Board,
  selection: Extract<Selection, { kind: 'employee' }>,
  tab: string,
  onTab: (tab: string) => void,
  leave: (go: () => void) => void,
  select: (id: string) => void,
) {
  const staff = selection.manage && selection.staff;
  if (!staff) return undefined;
  const copies = personCopies(board, staff);
  return {
    copies,
    tab,
    onTab,
    onProject: (projectId: string) => {
      const to = copies.find((c) => c.projectId === projectId);
      if (to) leave(() => select(manageNodeId(to.projectId, to.staffId)));
    },
    onChat: () => leave(() => select(staffNodeId(staff.projectId, staff.id))),
    onBack: () => leave(() => select(HR_ID)),
  };
}

function employeeCost(costs: CostReport | null, sel: { session: Session | null; staff: StaffProfile | null; projectId: string }) {
  const bySession = costs?.projects[sel.projectId]?.sessions;
  if (!bySession) return null;
  const ids = sel.staff ? sel.staff.sessions.map((s) => s.id) : sel.session ? [sel.session.id] : [];
  const found = ids.map((id) => bySession[id]).filter((v): v is number => v !== undefined);
  return found.length ? found.reduce((a, b) => a + b, 0) : null;
}

function resolveSelection(board: Board, id: string | null, archivedSessions: Set<string>, showArchived: boolean): Selection | null {
  if (!id) return null;
  if (id === RANKING_ID) return { kind: 'ranking' };
  if (id === HR_ID) return { kind: 'hr' };
  if (id === USER_NODE_ID) return { kind: 'user' };
  if (id === SYNCED_NODE_ID) return { kind: 'synced', skills: board.user.skills.filter((s) => s.scope === 'synced') };
  if (id.startsWith('p:')) return { kind: 'project', id: id.slice(2) };
  if (id.startsWith('g:')) {
    const projectId = id.slice(2);
    const owned = new Set(board.staff.filter((s) => s.projectId === projectId).flatMap((s) => s.sessions.map((x) => x.id)));
    const loose = (board.sessions[projectId] ?? []).filter((s) => !owned.has(s.id));
    // Todas arquivadas (o ranking mostra o fantasma assim mesmo): abre com elas, em vez de fechar o painel.
    const visible = loose.filter((s) => showArchived || !archivedSessions.has(s.id));
    const ghost = visible.length ? visible : loose;
    return ghost.length ? { kind: 'employee', session: ghost[0]!, staff: null, projectId, ghost } : null;
  }
  if (id.startsWith('h:') || id.startsWith('m:')) {
    const [, projectId, staffId] = id.split(':');
    const staff = board.staff.find((s) => s.projectId === projectId && s.id === staffId);
    if (!staff || !projectId) return null;
    const mine = new Set(staff.sessions.map((s) => s.id));
    const session = (board.sessions[projectId] ?? []).find((s) => mine.has(s.id)) ?? null;
    return { kind: 'employee', session, staff, projectId, ...(id.startsWith('m:') ? { manage: true as const } : {}) };
  }

  if (id.startsWith('a:')) {
    const agentId = id.slice(2);
    const userAgent = board.user.agents.find((a) => a.id === agentId);
    if (userAgent) return { kind: 'agent', agent: userAgent, projectId: null };
    for (const [projectId, inv] of Object.entries(board.inventories)) {
      const agent = inv.agents.find((a) => a.id === agentId);
      if (agent) return { kind: 'agent', agent, projectId };
    }
    return null;
  }
  if (id.startsWith('s:')) {
    const skillId = id.slice(2);
    const userSkill = board.user.skills.find((s) => s.id === skillId);
    if (userSkill) return { kind: 'skill', skill: userSkill, projectId: null };
    for (const [projectId, inv] of Object.entries(board.inventories)) {
      const skill = inv.skills.find((s) => s.id === skillId);
      if (skill) return { kind: 'skill', skill, projectId };
    }
    return null;
  }
  return null;
}

/** Compara sem `generatedAt`, que muda a cada consulta. */
function sameCosts(a: CostReport, b: CostReport): boolean {
  return JSON.stringify({ ...a, generatedAt: '' }) === JSON.stringify({ ...b, generatedAt: '' });
}

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    // sem armazenamento: vale só nesta aba
  }
}
