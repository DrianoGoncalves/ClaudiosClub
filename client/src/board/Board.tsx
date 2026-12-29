import {
  applyNodeChanges,
  Background,
  BackgroundVariant,
  ControlButton,
  Controls,
  Panel,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  getViewportForBounds,
  type FinalConnectionState,
  type NodeChange,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AppConfig, Board, BoardBackground, CostReport, GitState, InboxItem, SendPriority, TaskSummary, UiLevel, UsageStop } from '../../../shared/model';
import { conversationTitle } from '../detail/conversationTitle';
import { InboxMenu } from '../inbox/InboxMenu';
import type { InboxOpen } from '../inbox/taskAlerts';
import type { InboxView } from '../inbox/useInbox';
import { EdgeActions, edgeTypes } from './edges';
import { buildGraph, HANDLE, HR_ID, readingOrder, roomFrame, type BoardNode, type StaffLink } from './layout';
import { nodeTypes } from './nodes';
import { layoutKey, loadPositions, positionsOf, savePositions, withMoved, withReset, type Positions } from './positions';
import { UsersIcon } from '../icons';
import { SettingsMenu } from '../toolbar/SettingsMenu';
import { AuthBadge, CodexUsageLine, CompanyTitle, UsageMeters, useAccountUsage } from '../toolbar/Toolbar';
import { UpdateNotice } from '../toolbar/UpdateNotice';
import { PendingRestartNotice } from '../toolbar/ServerAction';
import { t } from '../i18n';
import { companyName } from '../format';
import { WorkspaceTabs } from '../office/WorkspaceTabs';
import { hireDrop } from '../staff/directory';
import { inTab, TAB_ALL, TAB_NONE, workspaceByProject } from '../office/workspaces';

/** Estantes abertas e salas dobradas: conveniência por navegador. */
const SHELVES_KEY = 'myco.shelves';
const COLLAPSED_KEY = 'myco.collapsedRooms';

function loadList(key: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]') as string[];
  } catch {
    return [];
  }
}

function saveList(key: string, ids: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(ids));
  } catch {
    // armazenamento indisponível: vale só nesta aba
  }
}

const toggleIn = (list: string[], id: string) => (list.includes(id) ? list.filter((s) => s !== id) : [...list, id]);

interface BoardViewProps {
  board: Board;
  config: AppConfig | null;
  costs: CostReport | null;
  /** Estado do código por projeto, para o cabeçalho das salas. */
  git: Record<string, GitState>;
  /** Tarefas em aberto por projeto (chip no cabeçalho, que abre o quadro de tarefas). */
  tasks: Record<string, Pick<TaskSummary, 'open' | 'review' | 'paused'>>;
  onOpenTasks: (projectId: string) => void;
  /** Botão pausar/retomar do cabeçalho: `paused` é o estado de agora; o App pergunta (ao pausar), grava e relê o resumo. */
  onTogglePause: (projectId: string, paused: boolean) => void;
  /** Selo do git com arquivos sem commit (abre a lista por conversa). */
  onOpenUncommitted: (projectId: string) => void;
  showArchived: boolean;
  onToggleArchived: (value: boolean) => void;
  animations: boolean;
  onToggleAnimations: (value: boolean) => void;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  /** A caixa "precisa de mim" (lida no App, que também mostra as notificações). */
  inbox: InboxView;
  onOpenInbox: InboxOpen;
  onOpenInboxFile?: (item: InboxItem, path: string, line?: number) => void;
  onOpenInboxSheet?: (item: InboxItem) => void;
  onRename: (name: string) => Promise<void>;
  onUsageStop: (stop: UsageStop) => Promise<void>;
  onSendWhileBusy: (p: SendPriority) => Promise<void>;
  onUiLevel: (level: UiLevel) => Promise<void>;
  onBoardBackground: (bg: Partial<BoardBackground>) => Promise<void>;
  onProjectBudget: (projectId: string, budget: number | null) => Promise<void>;
  /** URL da imagem de cada projeto. */
  images: Record<string, string>;
  /** "+" solto no vazio (ou clicado): contratar no projeto, reportando a `managerId` (null = você). */
  onHireFrom: (projectId: string, managerId: string | null) => void;
  /** "+" de um funcionário solto sobre outro: `managerId` passa a também chamar `staffId`. */
  onLink: (projectId: string, staffId: string, managerId: string) => void;
  /** "+" solto sobre funcionário de outro projeto: copiar a ficha dele para `projectId` (pede confirmação). */
  onCopyFrom: (projectId: string, fromProjectId: string, staffId: string, reportsTo: string[]) => void;
  /** Botão na linha entre dois funcionários: `managerId` deixa de chamar `staffId`. */
  onUnlink: (link: StaffLink) => void;
  /** O config mudou por aqui (empresa criada nas abas). */
  onConfig: (config: AppConfig) => void;
  /** Aba de empresa (o App guarda: o fundo do quadro segue a aba). */
  tab: string;
  onTab: (tab: string) => void;
  /** "+ projeto" nas abas: criar ou abrir, já na empresa da aba (null = sem empresa). */
  onNewProject: (workspaceId: string | null) => void;
  /** Um projeto acabou de ser criado (o demo): recarrega o quadro e abre a sala dele. */
  onProjectCreated: (projectId: string) => void;
}

/** De onde saiu o "+": projeto (`p:<id>`) ou funcionário com ficha (`h:<projeto>:<ficha>`). */
function parseHireSource(nodeId: string): { projectId: string; staffId: string | null } | null {
  if (nodeId.startsWith('p:')) return { projectId: nodeId.slice(2), staffId: null };
  const m = /^h:([^:]+):(.+)$/.exec(nodeId);
  return m ? { projectId: m[1]!, staffId: m[2]! } : null;
}

export function BoardView(props: BoardViewProps) {
  const { config, costs, git, tasks, showArchived, selectedId, onSelect } = props;
  const usage = useAccountUsage();
  // Aba de empresa: o quadro mostra só as salas dos projetos dela.
  const { tab, onTab: setTab } = props;
  const workspaceOf = useMemo(() => workspaceByProject(props.board.projects, config), [props.board.projects, config]);
  const board = useMemo(
    () => (tab === TAB_ALL ? props.board : { ...props.board, projects: props.board.projects.filter((p) => inTab(tab, workspaceOf.get(p.id), config)) }),
    [props.board, tab, workspaceOf, config],
  );
  // Workspaces com sala no quadro agora (null = sem workspace), com as mesmas regras de buildGraph:
  // arquivado só com "mostrar arquivados"; worktree nunca.
  const inUse = useMemo(() => {
    const archived = new Set(config?.archived.projects ?? []);
    return new Set(
      props.board.projects
        .filter((p) => (showArchived || !archived.has(p.id)) && !p.worktreeOf)
        .map((p) => workspaceOf.get(p.id) ?? null),
    );
  }, [props.board.projects, workspaceOf, config?.archived, showArchived]);
  // Título de cada conversa (o mesmo da lista de conversas do funcionário: manual, gerado ou assunto), para a caixa "precisa de mim".
  const titleOf = useMemo(
    () =>
      new Map(
        Object.values(props.board.sessions)
          .flat()
          .flatMap((s) => {
            const title = conversationTitle({ id: s.id, reviewTask: s.reviewTask, aiTitle: s.aiTitle, topic: s.topic }, config?.conversationTitles);
            return title ? [[s.id, title] as const] : [];
          }),
      ),
    [props.board.sessions, config?.conversationTitles],
  );
  const [shelves, setShelves] = useState(() => loadList(SHELVES_KEY));
  const [collapsed, setCollapsed] = useState(() => loadList(COLLAPSED_KEY));
  // Proporção da tela usada na planta: medida na abertura e a cada "reorganizar" (não a cada
  // redimensionamento, para o quadro não se rearrumar sozinho enquanto você mexe na janela).
  const [aspect, setAspect] = useState(measureAspect);
  // Cada aba tem a sua planta: arrastar ou "reorganizar" numa não mexe nas outras.
  const [store, setStore] = useState(loadPositions);
  const posKey = layoutKey(tab, config);
  // Em "Todos", as salas do mesmo workspace ficam juntas na planta; nas outras abas há um workspace só.
  const groups = useMemo(
    () => (tab === TAB_ALL && config?.workspaces.length ? { of: workspaceOf, order: config.workspaces.map((w) => w.id) } : undefined),
    [tab, workspaceOf, config?.workspaces],
  );
  const graph = useMemo(
    () =>
      buildGraph(
        board,
        {
          showArchived,
          archived: config?.archived,
          costs,
          expandedShelves: shelves,
          projectColors: config?.projectColors,
          showUserScope: config?.showUserScope ?? false,
          collapsedRooms: collapsed,
          git,
          tasks,
          aspect,
          inbox: props.inbox.items,
          groups,
          order: store.order[posKey],
        },
        props.images,
      ),
    [board, showArchived, config?.archived, costs, shelves, props.images, config?.projectColors, collapsed, git, tasks, aspect, props.inbox.items, groups, store.order, posKey],
  );
  // Salas de projeto no quadro agora, na ordem da planta: as que o orçamento por projeto lista.
  const rooms = useMemo(
    () =>
      graph.nodes.flatMap((n) => {
        if (n.type !== 'room' || !n.data.owner.startsWith('p:')) return [];
        const id = n.data.owner.slice(2);
        return [{ id, name: board.projects.find((p) => p.id === id)?.name ?? id }];
      }),
    [graph, board.projects],
  );
  const toggleShelf = (id: string) =>
    setShelves((prev) => {
      const next = toggleIn(prev, id);
      saveList(SHELVES_KEY, next);
      return next;
    });
  const toggleRoom = (id: string) =>
    setCollapsed((prev) => {
      const next = toggleIn(prev, id);
      saveList(COLLAPSED_KEY, next);
      return next;
    });

  /** Fim do último arrasto do "+": o clique que vem logo depois não deve contratar de novo. */
  const connectEndedAt = useRef(0);

  // O "+" é uma alça de conexão: arrastar mostra a linha; soltar decide o que fazer.
  // Solto sobre funcionário de outro projeto = copiar a ficha para cá; o de um funcionário sobre
  // colega do mesmo projeto = vínculo; solto no vazio ou só clicado = opções de contratar (do zero
  // ou da empresa), já subordinado. No celular só existe o toque: dá nas mesmas opções.
  const onConnectEnd = useCallback(
    (event: MouseEvent | TouchEvent, state: FinalConnectionState) => {
      if (state.fromHandle?.id !== HANDLE.hire || !state.fromNode) return;
      const from = parseHireSource(state.fromNode.id);
      if (!from) return;
      const point = 'changedTouches' in event ? event.changedTouches[0] : event;
      // Todos os elementos sob o ponteiro: a linha arrastada ou um rótulo podem estar por cima do cartão.
      const under = point ? document.elementsFromPoint(point.clientX, point.clientY) : [];
      const dropId =
        under
          .map((el) => el.closest('.react-flow__node')?.getAttribute('data-id') ?? null)
          .find((id) => id && id !== state.fromNode!.id && !id.startsWith('r:')) ?? null;
      const onto = dropId ? parseHireSource(dropId) : null;
      connectEndedAt.current = Date.now();
      const drop = hireDrop(from, onto);
      if (drop.kind === 'copy') props.onCopyFrom(from.projectId, drop.fromProjectId, drop.staffId, drop.reportsTo);
      else if (drop.kind === 'link' && from.staffId) props.onLink(from.projectId, drop.staffId, from.staffId);
      else props.onHireFrom(from.projectId, from.staffId);
    },
    [props.onLink, props.onHireFrom, props.onCopyFrom],
  );
  const archivedCount = (config?.archived.projects.length ?? 0) + (config?.archived.sessions.length ?? 0);
  const saved = useMemo(() => positionsOf(store, posKey), [store, posKey]);
  const [nodes, setNodes] = useState<BoardNode[]>(() => fitRooms(withSaved(graph.nodes, saved)));
  const nodesRef = useRef(nodes);
  nodesRef.current = nodes;
  const { getNodes, getNodesBounds, setViewport } = useReactFlow();

  useEffect(() => {
    setNodes(fitRooms(withSaved(graph.nodes, saved)));
  }, [graph, saved]);

  // A grade de salas cabe na tela: enquadra o escritório inteiro.
  const nodesReady = useNodesInitialized();
  // O topo (nome, consumo, menu) fica por cima do quadro: enquadra só na área abaixo dele,
  // senão as salas da primeira linha ficam escondidas atrás.
  const fitStart = useCallback(() => {
    const all = getNodes();
    const container = document.querySelector<HTMLElement>('.react-flow');
    if (!all.length || !container) return;
    const area = container.getBoundingClientRect();
    const toolbar = container.querySelector<HTMLElement>('.toolbar');
    const top = toolbar ? Math.max(0, toolbar.getBoundingClientRect().bottom - area.top) + 8 : 0;
    const vp = getViewportForBounds(getNodesBounds(all), area.width, Math.max(100, area.height - top), 0.1, 1, 0.06);
    void setViewport({ x: vp.x, y: vp.y + top, zoom: vp.zoom }, { duration: 300 });
  }, [getNodes, getNodesBounds, setViewport]);
  // Enquadra uma vez, na abertura. `nodesReady` volta a piscar (false → true) a cada atualização ao
  // vivo e ao abrir uma estante; reenquadrar nessas horas tiraria o zoom de quem está lendo uma sala.
  const fitted = useRef(false);
  useEffect(() => {
    if (!nodesReady || fitted.current) return;
    fitted.current = true;
    fitStart();
  }, [nodesReady, fitStart]);
  // Mostrar/esconder arquivados é um pedido explícito: aí, sim, reenquadra. Trocar de aba também.
  // O enquadre espera os nós novos chegarem ao React Flow (efeito em `nodes`): um timer fixo pegava, em
  // abas com muitas salas, os nós da aba anterior.
  const refit = useRef(false);
  const toggles = useRef({ showArchived, tab });
  useEffect(() => {
    const prev = toggles.current;
    toggles.current = { showArchived, tab };
    if (fitted.current && (prev.showArchived !== showArchived || prev.tab !== tab)) refit.current = true;
  }, [showArchived, tab]);
  useEffect(() => {
    if (!refit.current) return;
    refit.current = false;
    fitStart();
  }, [nodes, fitStart]);

  // A seleção é controlada pelo App (painel lateral); aqui só entram arrastos e medições.
  // Arrastar a sala leva junto tudo que está dentro dela; a moldura sempre se reajusta aos nós.
  const onNodesChange = useCallback((changes: NodeChange<BoardNode>[]) => {
    setNodes((ns) => {
      const byId = new Map(ns.map((n) => [n.id, n]));
      const relevant = changes.filter((c) => c.type === 'position' || c.type === 'dimensions');
      const moved: NodeChange<BoardNode>[] = [];
      for (const c of relevant) {
        const room = c.type === 'position' && c.position ? byId.get(c.id) : undefined;
        if (room?.type !== 'room' || c.type !== 'position' || !c.position) continue;
        const dx = c.position.x - room.position.x;
        const dy = c.position.y - room.position.y;
        for (const id of room.data.members) {
          const m = byId.get(id);
          if (m) moved.push({ type: 'position', id, position: { x: m.position.x + dx, y: m.position.y + dy } });
        }
      }
      return fitRooms(applyNodeChanges([...relevant, ...moved], ns));
    });
  }, []);

  const onNodeDragStop = useCallback(
    (_: unknown, __: BoardNode, dragged: BoardNode[]) => {
      // A sala não tem posição própria: salva a dos nós de dentro.
      const byId = new Map(nodesRef.current.map((n) => [n.id, n]));
      const toSave = dragged.flatMap((n) =>
        n.type === 'room' ? n.data.members.map((id) => byId.get(id)).filter((m): m is BoardNode => !!m) : [n],
      );
      const moved: Positions = {};
      for (const n of toSave) moved[n.id] = n.position;
      setStore((prev) => {
        const next = withMoved(prev, posKey, moved);
        savePositions(next);
        return next;
      });
    },
    [posKey],
  );

  const onNodeClick = (event: React.MouseEvent, n: BoardNode) => {
    // Clique simples no "+" (sem arrastar): o React Flow não chama onConnectEnd, então contrata aqui.
    if ((event.target as Element).closest('.bn-hire')) {
      const from = parseHireSource(n.id);
      if (from && Date.now() - connectEndedAt.current > 300) props.onHireFrom(from.projectId, from.staffId);
      return;
    }
    // Seta do cabeçalho: dobra ou abre a sala, sem abrir o painel do projeto.
    if ((event.target as Element).closest('.bn-collapse')) return toggleRoom(n.id);
    // Selo "precisa de você": abre a caixa filtrada (o próprio botão pede), sem abrir o painel do nó.
    if ((event.target as Element).closest('.needs-badge.is-button')) return;
    // Chip de tarefas do cabeçalho: abre o quadro de tarefas do projeto.
    if ((event.target as Element).closest('.bn-tasks') && n.id.startsWith('p:')) return props.onOpenTasks(n.id.slice(2));
    // Botão "Retomar projeto" do cabeçalho (só aparece com o projeto pausado): retoma, sem abrir nada.
    if ((event.target as Element).closest('.bn-pause') && n.id.startsWith('p:')) return props.onTogglePause(n.id.slice(2), !!props.tasks[n.id.slice(2)]?.paused);
    // Selo do git com sujeira: abre os arquivos sem commit, por conversa.
    if ((event.target as Element).closest('.bn-git-btn') && n.id.startsWith('p:')) return props.onOpenUncommitted(n.id.slice(2));
    if (n.type === 'shelf') toggleShelf(n.id);
    // Clicar na parede da sala é clicar no projeto dela.
    else if (n.type === 'room') onSelect(n.data.owner);
    else onSelect(n.id);
  };

  const resetLayout = () => {
    // A grade nova segue a ordem de agora (cima→baixo, esquerda→direita) dentro de cada workspace; a ordem
    // dos workspaces é a das abas, como sempre.
    const order = readingOrder(
      nodesRef.current.flatMap((n) => {
        if (n.type !== 'room' || !n.data.owner.startsWith('p:')) return [];
        const id = n.data.owner.slice(2);
        return [{ id, block: groups?.of.get(id) ?? '', x: n.position.x, y: n.position.y }];
      }),
    );
    const next = withReset(store, posKey, order);
    savePositions(next);
    setStore(next);
    setAspect(measureAspect());
    refit.current = true;
  };

  const displayNodes = useMemo(
    () => nodes.map((n) => (n.selected === (n.id === selectedId) ? n : { ...n, selected: n.id === selectedId })),
    [nodes, selectedId],
  );

  const edgeActions = useMemo(() => ({ onUnlink: props.onUnlink, animations: props.animations }), [props.onUnlink, props.animations]);

  return (
    <EdgeActions.Provider value={edgeActions}>
    <ReactFlow
      nodes={displayNodes}
      edges={graph.edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      onNodesChange={onNodesChange}
      onNodeDragStop={onNodeDragStop}
      onNodeClick={onNodeClick}
      onPaneClick={() => onSelect(null)}
      // Só o "+" conecta; nenhuma aresta é criada pelo React Flow (o Claudio’s Club decide no onConnectEnd).
      nodesConnectable
      // Clicar no "+" é contratar (ver onNodeClick), não o modo "clique para ligar" do React Flow.
      connectOnClick={false}
      isValidConnection={() => false}
      onConnectEnd={onConnectEnd}
      connectionLineStyle={{ stroke: 'var(--ink-blue)', strokeWidth: 2, strokeDasharray: '6 5' }}
      deleteKeyCode={null}
      minZoom={0.1}
      maxZoom={2}
      colorMode="system"
      // O crédito do React Flow fica em Configurações > Créditos, não no canto do quadro.
      proOptions={{ hideAttribution: true }}
    >
      <Background variant={BackgroundVariant.Dots} gap={28} size={1.2} />
      <Controls showInteractive={false}>
        {/* Logo depois de "enquadrar": desfaz os arrastos e volta à grade de salas. */}
        <ControlButton onClick={resetLayout} title={t('board.resetLayoutTitle')} aria-label={t('board.resetLayout')}>
          <svg viewBox="0 0 32 32" aria-hidden="true">
            <rect x="3" y="3" width="11" height="11" rx="2" />
            <rect x="18" y="3" width="11" height="11" rx="2" />
            <rect x="3" y="18" width="11" height="11" rx="2" />
            <rect x="18" y="18" width="11" height="11" rx="2" />
          </svg>
        </ControlButton>
      </Controls>
      <Panel position="top-left" className="toolbar">
        {/* Opções numa linha e abas embaixo: o topo fica com a largura da maior das duas. */}
        <div className="toolbar-row">
          <CompanyTitle name={companyName(config?.companyName)} onRename={props.onRename} />
          <div className="usage-stack">
            <div className="usage-line">
              <UsageMeters usage={usage} />
              <AuthBadge boost={usage?.boost ?? null} />
            </div>
            {usage?.codex && <CodexUsageLine codex={usage.codex} />}
          </div>
          <UpdateNotice />
          <PendingRestartNotice />
          <span className="toolbar-sep" />
          <InboxMenu inbox={props.inbox} titleOf={titleOf} staff={props.board.staff} onOpen={props.onOpenInbox} onOpenFile={props.onOpenInboxFile} onOpenSheet={props.onOpenInboxSheet} />
          <button className="toolbar-icon" onClick={() => onSelect(HR_ID)} title={t('hr.people')} aria-label={t('hr.people')}>
            <UsersIcon />
          </button>
          <SettingsMenu
            showArchived={showArchived}
            onToggleArchived={props.onToggleArchived}
            archivedCount={archivedCount}
            animations={props.animations}
            onToggleAnimations={props.onToggleAnimations}
            usageStop={config?.usageStop ?? null}
            onUsageStop={props.onUsageStop}
            sendWhileBusy={config?.sendWhileBusy ?? null}
            onSendWhileBusy={props.onSendWhileBusy}
            uiLevel={config?.uiLevel ?? null}
            onUiLevel={props.onUiLevel}
            rooms={rooms}
            boardBackground={config?.boardBackground ?? null}
            onBoardBackground={props.onBoardBackground}
            projectBudgets={config?.projectBudgets ?? null}
            onProjectBudget={props.onProjectBudget}
            projects={props.board.projects}
            workspaces={config?.workspaces ?? null}
            projectWorkspaces={config?.projectWorkspaces ?? null}
            contextSwitch={config?.contextSwitch ?? null}
            aiTitles={typeof config?.aiTitles === 'boolean' ? config.aiTitles : null}
            autoRetry={typeof config?.autoRetry === 'boolean' ? config.autoRetry : null}
            stopOnTabClose={typeof config?.stopOnTabClose === 'boolean' ? config.stopOnTabClose : null}
            optimizeQuota={config?.optimizeQuota ?? null}
            autoContinue={config?.autoContinue ?? null}
            showUserScope={config?.showUserScope ?? null}
            codexReview={config?.codexReview ?? null}
            codexModel={config?.codexModel ?? ''}
            internetAccess={config?.internetAccess ?? null}
            codexBrowser={config?.codexBrowser ?? null}
            clubGuard={config?.clubGuard ?? null}
            actionsMeter={typeof config?.actionsMeter === 'boolean' ? config.actionsMeter : null}
            freelaArchiveDays={config?.freelaArchiveDays ?? null}
            queueGate={
              config
                ? { resourceGate: config.resourceGate, minFreeRamGb: config.minFreeRamGb, cpuGate: config.cpuGate, maxActiveChats: config.maxActiveChats }
                : null
            }
            turnCap={config ? { maxTurnTools: config.maxTurnTools, maxTurnMinutes: config.maxTurnMinutes } : null}
            // Servidor anterior à retenção não manda os prazos: o bloco "Conversas antigas" nem aparece.
            retention={
              config && typeof config.archiveAfterDays === 'number' && typeof config.deleteAfterDays === 'number'
                ? { archiveAfterDays: config.archiveAfterDays, deleteAfterDays: config.deleteAfterDays, retentionDeleteEnabledAt: config.retentionDeleteEnabledAt ?? null }
                : null
            }
            onConfig={props.onConfig}
            // O demo não tem workspace: volta para "Todos", senão a sala dele ficaria escondida.
            onOpenProject={(projectId) => {
              setTab(TAB_ALL);
              props.onProjectCreated(projectId);
            }}
          />
        </div>
        <WorkspaceTabs
          config={config}
          workspaceOf={workspaceOf}
          inUse={inUse}
          inbox={props.inbox.items}
          value={tab}
          onChange={setTab}
          onConfig={props.onConfig}
        />
        {tab !== TAB_ALL && !board.projects.length && <p className="muted small workspace-empty">{t('office.emptyTab')}</p>}
      </Panel>
      {/* Canto de baixo: legenda (aparece no hover) e o novo projeto, discreto até o mouse chegar.
          Os painéis laterais ficam por cima dos dois. */}
      <Panel position="bottom-right" className="board-corner">
        <div className="legend">
          <span className="legend-item legend-project">{t('board.legendProject')}</span>
          <span className="legend-item legend-agent">{t('board.legendEmployee')}</span>
          <span className="legend-item legend-skill">{t('board.skillWord')}</span>
        </div>
        <button
          type="button"
          className="fab"
          title={t('office.newProjectTitle')}
          aria-label={t('office.newProjectTitle')}
          onClick={() => props.onNewProject(tab === TAB_ALL || tab === TAB_NONE ? null : tab)}
        >
          {t('office.newProject')}
        </button>
      </Panel>
    </ReactFlow>
    </EdgeActions.Provider>
  );
}

/**
 * Largura/altura da área livre do quadro: a do React Flow (ou da janela, antes de ele existir),
 * descontado o topo (nome, consumo, menu), que fica por cima.
 */
function measureAspect(): number {
  const container = document.querySelector<HTMLElement>('.react-flow');
  const area = container?.getBoundingClientRect() ?? { width: window.innerWidth, height: window.innerHeight, top: 0 };
  const toolbar = container?.querySelector<HTMLElement>('.toolbar');
  const top = toolbar ? Math.max(0, toolbar.getBoundingClientRect().bottom - area.top) : 60;
  return area.width / Math.max(100, area.height - top);
}

function withSaved(nodes: BoardNode[], saved: Positions): BoardNode[] {
  return nodes.map((n) => (saved[n.id] ? { ...n, position: saved[n.id]! } : n));
}

/** Reajusta cada moldura de sala aos nós dela (depois de arrastos ou posições salvas). */
function fitRooms(nodes: BoardNode[]): BoardNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return nodes.map((n) => {
    if (n.type !== 'room') return n;
    const frame = roomFrame(n.data.members.map((id) => byId.get(id)).filter((m): m is BoardNode => !!m));
    const same = frame.position.x === n.position.x && frame.position.y === n.position.y && frame.width === n.width && frame.height === n.height;
    return same ? n : { ...n, ...frame };
  });
}
