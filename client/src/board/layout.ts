import type { Edge, Node } from '@xyflow/react';
import type {
  Agent,
  AppConfig,
  Board,
  CostReport,
  CostSummary,
  GitState,
  InboxItem,
  LiveSession,
  Project,
  ProjectColor,
  Session,
  Skill,
  StaffProfile,
  TaskSummary,
} from '../../../shared/model';
import { projectNeeds, staffNeeds, type NeedsYou } from '../inbox/needsYou';
import { pendingOf } from '../inbox/resolved';
import { isTaskAlert } from '../inbox/taskAlerts';
import { liveLines, type LiveLine } from './liveWho';

// Organograma: cada projeto é uma sala com moldura, e as salas formam uma grade (planta do escritório),
// quebrando linha para caber na tela mesmo com muitos projetos.
// - Hierarquia de cima para baixo: a linha sai da base do gestor e entra no topo do subordinado.
// - O que é paralelo fica de lado: agents e skills ao lado do projeto, ligados pela lateral.
//   Quando são muitos, ficam guardados numa "estante" (um nó só, com as contagens) que abre ao clicar.
// - Um funcionário pode ter vários gestores: ele fica uma linha abaixo do mais fundo deles e recebe
//   de cada um a mesma linha de hierarquia (a que vem de longe contorna as fileiras do meio).
// - Vínculos de symlink/junction são curvas tracejadas entre salas.

/**
 * Cabeçalho da sala: a cor da parede, onde sai a linha para a coluna de recursos (px da esquerda),
 * se a sala está dobrada (só o cabeçalho) e quantos agents/skills ela guarda (para o resumo dobrado).
 */
export type HeaderData = { color: ProjectColor | null; sideAt: number | null; collapsed: boolean; resources: number };
export type UserNodeData = { agentCount: number; skillCount: number; header: HeaderData };
export type ProjectNodeData = {
  project: Project;
  live: LiveSession[];
  /** Quem está ao vivo, uma linha por funcionário (o hover de "N conversas ativas"); `live` segue com uma entrada por conversa. */
  liveWho: LiveLine[];
  cost: CostSummary | null;
  archived: boolean;
  /** URL da imagem do projeto (logo ou print), se houver. */
  image: string | null;
  header: HeaderData;
  /** Estado do código (null: não é repositório git ou ainda não foi lido). */
  git: GitState | null;
  /** Tarefas em aberto, quantas esperam revisão e o progresso do kanban (null: nenhuma aberta). */
  tasks: TaskSummary | null;
  /** Funcionários da sala esperando você (ver EmployeeNodeData.needsYou): o contador do cabeçalho. */
  awaiting: number;
  /** O que na sala espera uma decisão sua, pela caixa (selo "precisa de você"); null: nada. */
  needs?: NeedsYou | null;
  /** Funcionários com ficha que o quadro mostra na sala (sem encerrados nem arquivados, a menos que "arquivados" esteja ligado). */
  employees: number;
};
export type EmployeeNodeData = {
  /** A sessão mais recente; null para quem foi contratado e ainda não abriu sessão. */
  session: Session | null;
  /** Ficha, quando contratado pelo Claudio’s Club; null para sessões abertas fora dele. */
  staff: StaffProfile | null;
  projectId: string;
  /** Soma de todas as sessões do funcionário. */
  costUsd: number | null;
  /** Funcionário fantasma: as conversas sem ficha do projeto, num nó só (da mais recente à mais antiga). */
  ghost: Session[] | null;
  archived: boolean;
  /**
   * Esperando você (cartão amarelo): tem item na caixa "precisa de mim" (ver GraphOptions.inbox),
   * ou a sessão viva está esperando resposta em outro lugar.
   */
  needsYou: boolean;
  /** O que deste funcionário espera uma decisão sua, pela caixa (selo "precisa de você", inclui os itens das tarefas dele); null: nada. */
  needs?: NeedsYou | null;
};
export type AgentNodeData = { agent: Agent; cost: { usd: number; runs: number } | null };
export type SkillNodeData = { skill: Skill };
export type SyncedNodeData = { skills: Skill[] };
export type ShelfNodeData = { agents: number; skills: number; expanded: boolean };
/**
 * Moldura da sala: `owner` é o nó do projeto (ou "você"); `members`, os nós dentro dela;
 * `color`, a caneta escolhida para a parede (null = a padrão).
 */
export type RoomNodeData = { owner: string; members: string[]; color: ProjectColor | null };

export type BoardNode =
  | Node<UserNodeData, 'user'>
  | Node<ProjectNodeData, 'project'>
  | Node<EmployeeNodeData, 'employee'>
  | Node<AgentNodeData, 'agent'>
  | Node<SkillNodeData, 'skill'>
  | Node<SyncedNodeData, 'synced'>
  | Node<ShelfNodeData, 'shelf'>
  | Node<RoomNodeData, 'room'>;

export type BoardNodeType = NonNullable<BoardNode['type']>;

/** contains = hierarquia; side = recurso ao lado do projeto; borrow = vínculo entre salas. */
/** `active`: o funcionário na ponta está trabalhando (a linha ganha a bolinha animada). */
/** `detour`: gestor de longe; a linha passa por fora das fileiras do meio. */
/** Vínculo gestor → subordinado entre dois funcionários com ficha (pode ser desfeito no quadro). */
export type StaffLink = { projectId: string; staffId: string; managerId: string };
/**
 * Medidas relativas às pontas da linha, não à planta: assim ela anda junto com os cartões no arraste.
 * `dx`: corredor, a partir da saída do gestor; `dy1`: barra de cima, abaixo da saída do gestor;
 * `dy2`: barra de baixo, acima da entrada do funcionário.
 */
export type EdgeDetour = { dx: number; dy1: number; dy2: number };
export type BoardEdgeData = { kind: 'contains' | 'side' | 'borrow' | 'delegates'; active?: boolean; /** As bolinhas sobem (subordinado → gestor) em vez de descer. */ reverse?: boolean; link?: StaffLink; detour?: EdgeDetour };
export type BoardEdge = Edge<BoardEdgeData, 'rough'>;

export interface GraphOptions {
  /** Mostra (esmaecidos) projetos e funcionários arquivados. */
  showArchived?: boolean;
  archived?: AppConfig['archived'];
  costs?: CostReport | null;
  /** Estantes abertas (ids `sh:...`). */
  expandedShelves?: string[];
  /** Cor da parede da sala, por id de projeto. */
  projectColors?: AppConfig['projectColors'];
  /** Sala do escopo do usuário (~/.claude); sem ela, o quadro mostra só os projetos. */
  showUserScope?: boolean;
  /** Salas dobradas (ids do cabeçalho: `p:<projeto>` ou `u`): só o cabeçalho aparece. */
  collapsedRooms?: string[];
  /** Estado do código por id de projeto (ver /api/git). */
  git?: Record<string, GitState>;
  /** Tarefas em aberto por id de projeto (ver /api/tasks/summary). */
  tasks?: Record<string, TaskSummary>;
  /** Itens da caixa "precisa de mim" (useInbox): quem tem item fica com o cartão amarelo. */
  inbox?: InboxItem[];
  /**
   * Proporção (largura/altura) da área visível do quadro. Tela deitada: a grade cresce para a
   * direita; em pé: cresce para baixo. Sem ela, a de uma tela larga.
   */
  aspect?: number;
  /**
   * Workspace de cada projeto (id → workspace ou null) e a ordem das abas. Com isso as salas do mesmo
   * workspace formam um bloco na planta (aba "Todos"); sem isso, todas seguem a ordem alfabética.
   */
  groups?: { of: Map<string, string | null>; order: string[] };
  /**
   * Ordem dos projetos (ids) dentro de cada bloco; os que não estão na lista vêm depois, em ordem
   * alfabética. Sem ela, todos seguem a ordem alfabética.
   */
  order?: string[];
}

/**
 * Tamanho fixo de cada tipo de nó. A sala não tem tamanho próprio: envolve os nós dela. Projeto e
 * "você" são o cabeçalho da sala: a largura aqui é a mínima; no layout eles esticam até a sala.
 */
export const SIZES: Record<BoardNodeType, { w: number; h: number }> = {
  user: { w: 300, h: 64 },
  project: { w: 300, h: 64 },
  employee: { w: 220, h: 66 },
  agent: { w: 210, h: 64 },
  skill: { w: 180, h: 54 },
  synced: { w: 210, h: 64 },
  shelf: { w: 210, h: 64 },
  room: { w: 0, h: 0 },
};

const GAP_X = 28;
const LEVEL_GAP = 70;
/** Folga entre a fileira e a linha que a contorna (cabe na folga da moldura da sala). */
const DETOUR_GAP = 18;
const SIDE_GAP = 46;
const SIDE_ROW_GAP = 12;
/** Folga entre a moldura da sala e os nós dela. */
export const ROOM_PAD = 26;
const ROOM_GAP_X = 56;
const ROOM_GAP_Y = 56;
/** Duas salas cujo topo difere menos que isto contam como da mesma linha na ordem de leitura. */
const ROW_TOLERANCE = ROOM_GAP_Y;
/** Folga entre blocos de workspaces: maior que a entre salas, para o bloco se ler como um grupo. */
const GROUP_GAP = ROOM_GAP_X * 2;
/** Proporção (largura/altura) que a grade de salas procura quando a da tela não é informada. */
const GRID_ASPECT = 16 / 10;
/** Limites da proporção da tela: evita uma fila só (ou uma coluna só) em janelas extremas. */
const ASPECT_MIN = 0.4;
const ASPECT_MAX = 4;
/** Até quantos agents/skills ficam soltos ao lado do projeto; acima disso, vão para a estante. */
const SHELF_MAX_LOOSE = 3;
/** Qual conversa do funcionário fantasma o cartão mostra, quando há mais de uma aberta. */
const LIVE_RANK: Record<string, number> = { busy: 4, waiting: 3, idle: 2 };

export const USER_NODE_ID = 'u';
/** Não é um nó: abre o ranking de custo no painel lateral. */
export const RANKING_ID = 'ranking';
/** Não é um nó: abre o RH (todas as fichas da empresa) no painel lateral. */
export const HR_ID = 'hr';
export const SYNCED_NODE_ID = 'sg';
export const projectNodeId = (projectId: string) => `p:${projectId}`;
export const staffNodeId = (projectId: string, staffId: string) => `h:${projectId}:${staffId}`;
/** Não é um nó: o RH editando esta ficha (as abas do funcionário, com o seletor de projeto), em vez da conversa dela. */
export const manageNodeId = (projectId: string, staffId: string) => `m:${projectId}:${staffId}`;
export const ghostNodeId = (projectId: string) => `g:${projectId}`;
/** Chave de arquivamento: a ficha, para contratados; a sessão, para os demais. */
export const archiveKey = (d: { staff: StaffProfile | null; session: Session | null }) =>
  d.staff ? `staff:${d.staff.id}` : d.session!.id;
export const agentNodeId = (agent: Agent) => `a:${agent.id}`;
export const skillNodeId = (skill: Skill) => `s:${skill.id}`;
/** Estante e moldura da sala, pelo nó dono (projeto ou "você"). */
export const shelfNodeId = (ownerId: string) => `sh:${ownerId}`;
export const roomNodeId = (ownerId: string) => `r:${ownerId}`;

/**
 * Ids das alças dos nós (ver nodes.tsx). Cada lateral tem uma de entrada e uma de saída: o
 * React Flow só liga a saída de um nó à entrada de outro.
 */
export const HANDLE = {
  top: 't',
  bottom: 'b',
  leftIn: 'li',
  leftOut: 'lo',
  rightIn: 'ri',
  rightOut: 'ro',
  hire: 'hire',
  /** Na base do cabeçalho, alinhada com a coluna de recursos (ver HeaderData.sideAt). */
  side: 'sd',
} as const;

interface Tree {
  node: BoardNode;
  /** Ao lado do nó, empilhados (recursos paralelos). */
  side: BoardNode[];
  children: Tree[];
}

export function buildGraph(
  board: Board,
  opts: GraphOptions,
  images: Record<string, string> = {},
): { nodes: BoardNode[]; edges: BoardEdge[] } {

  const archivedProjects = new Set(opts.archived?.projects ?? []);
  const archivedSessions = new Set(opts.archived?.sessions ?? []);
  const visibleProject = (p: Project) => opts.showArchived || !archivedProjects.has(p.id);
  const liveById = new Map(board.live.map((s) => [s.sessionId, s]));
  const costs = opts.costs ?? null;
  const extraManagers: Array<{ projectId: string; staff: StaffProfile; managerId: string }> = [];
  // A caixa é a fonte única de "precisa de mim": cartão e contador da sala leem o mesmo conjunto.
  // Item de tarefa (bloqueada, dúvida escalada, tarefa parada) não é conversa esperando: o item leva o staffId de quem é dono da tarefa, mas pintar o cartão dele de amarelo diria que a conversa dele espera você.
  // Aviso de erro já resolvido também não: não espera ninguém.
  const inbox = pendingOf(opts.inbox ?? []).filter((i) => !isTaskAlert(i));
  const awaitingSessions = new Set(inbox.map((i) => i.sessionId).filter((id) => id !== ''));
  const awaitingStaff = new Set(inbox.map((i) => i.staffId).filter((id): id is string => id !== null));
  /**
   * Esperando você: item na caixa de alguma das sessões ou da ficha. Sessão viva esperando em outro
   * lugar já vira item no servidor; olhar o status aqui de novo faria o "Dispensar" não apagar o cartão.
   */
  const needsYou = (_live: LiveSession | null | undefined, sessionIds: string[], staffId: string | null): boolean =>
    sessionIds.some((id) => awaitingSessions.has(id)) ||
    (staffId !== null && awaitingStaff.has(staffId));

  const agentNode = (a: Agent): BoardNode => {
    const c = costs?.agents[a.name];
    return node(agentNodeId(a), 'agent', {
      agent: a,
      cost: c ? { usd: c.usd, runs: c.runs } : null,
    });
  };
  const skillNode = (s: Skill): BoardNode => node(skillNodeId(s), 'skill', { skill: s });
  const withLive = (s: Session): Session => ({ ...s, live: liveById.get(s.id) ?? s.live });
  /** A conversa mais viva (trabalhando, esperando, parada, sem processo); no empate fica a primeira, a mais recente. */
  const mostLive = (list: Session[]): Session | null => {
    const rank = (s: Session) => (s.live?.alive ? (LIVE_RANK[s.live.status ?? ''] ?? 1) : 0);
    return list.reduce<Session | null>((best, s) => (!best || rank(s) > rank(best) ? s : best), null);
  };

  const expanded = new Set(opts.expandedShelves ?? []);
  const collapsed = new Set(opts.collapsedRooms ?? []);
  /** Itens guardados numa estante fechada: o empréstimo passa a sair (ou chegar) pela estante. */
  const shelved: Array<{ item: BoardNode; shelfId: string }> = [];
  /** Coluna lateral: poucos itens ficam soltos; muitos vão para a estante (aberta, ela vem antes deles). */
  const sideOf = (ownerId: string, items: BoardNode[]): BoardNode[] => {
    if (items.length <= SHELF_MAX_LOOSE) return items;
    const id = shelfNodeId(ownerId);
    const open = expanded.has(id);
    const shelf = node(id, 'shelf', {
      agents: items.filter((n) => n.type === 'agent').length,
      skills: items.reduce((sum, n) => sum + (n.type === 'skill' ? 1 : n.type === 'synced' ? n.data.skills.length : 0), 0),
      expanded: open,
    });
    if (open) return [shelf, ...items];
    for (const item of items) shelved.push({ item, shelfId: id });
    return [shelf];
  };

  const staffOf = (p: Project): StaffProfile[] => (board.staff ?? []).filter((s) => s.projectId === p.id);
  /** Ficha que aparece no quadro: arquivada (inclui temporário encerrado) só com "arquivados" ligado. */
  const staffShown = (st: StaffProfile): boolean => opts.showArchived || !archivedSessions.has(`staff:${st.id}`);

  /**
   * Funcionários do projeto: cada ficha (com a sessão mais recente dela) e cada sessão aberta
   * fora do Claudio’s Club. Quem reporta a outro funcionário fica pendurado no primeiro gestor.
   */
  const employeeTrees = (p: Project): Tree[] => {
    const sessions = board.sessions[p.id] ?? [];
    const sessionCost = (id: string) => costs?.projects[p.id]?.sessions[id];
    const staff = staffOf(p);
    const ownedBy = new Map<string, StaffProfile>();
    for (const st of staff) for (const s of st.sessions) ownedBy.set(s.id, st);

    const byId = new Map<string, Tree>();
    const trees: Tree[] = [];
    for (const st of staff) {
      const mine = st.sessions.map((s) => s.id);
      // O cartão mostra a conversa mais viva da ficha, não só a última: trabalhar numa antiga também anima.
      // A lista de sessões já vem da mais recente para a mais antiga (o empate fica com a última).
      const session = mostLive(sessions.filter((s) => mine.includes(s.id)).map(withLive));
      const costsOfMine = mine.map(sessionCost).filter((c): c is number => c !== undefined);
      const costUsd = costsOfMine.length ? costsOfMine.reduce((a, b) => a + b, 0) : null;
      const data: EmployeeNodeData = {
        session,
        staff: st,
        projectId: p.id,
        costUsd,
        ghost: null,
        archived: archivedSessions.has(`staff:${st.id}`),
        needsYou: needsYou(session?.live, mine, st.id),
        needs: staffNeeds(opts.inbox ?? [], p.id, st.id, mine),
      };
      if (!staffShown(st)) continue;
      const tree: Tree = { node: node(staffNodeId(p.id, st.id), 'employee', data), side: [], children: [] };
      byId.set(st.id, tree);
      trees.push(tree);
    }
    // Conversas sem ficha: um funcionário fantasma por projeto, em vez de um nó por conversa.
    const loose = sessions.filter((s) => !ownedBy.has(s.id) && (opts.showArchived || !archivedSessions.has(s.id))).map(withLive);
    if (loose.length) {
      const ids = loose.map((s) => s.id);
      const costsOfLoose = ids.map(sessionCost).filter((c): c is number => c !== undefined);
      const costUsd = costsOfLoose.length ? costsOfLoose.reduce((a, b) => a + b, 0) : null;
      // O cartão mostra a conversa mais viva (trabalhando, esperando, parada); sem nenhuma aberta, a mais recente.
      const session = mostLive(loose)!;
      trees.push({
        node: node(ghostNodeId(p.id), 'employee', {
          session,
          staff: null,
          projectId: p.id,
          costUsd,
          ghost: loose,
          archived: ids.every((id) => archivedSessions.has(id)),
          needsYou: needsYou(session.live, ids, null),
          needs: staffNeeds(opts.inbox ?? [], p.id, null, ids),
        }),
        side: [],
        children: [],
      });
    }

    // Hierarquia: quem tem mais de um gestor visível fica pendurado no mais fundo (no empate, o primeiro),
    // uma linha abaixo de todos; os outros gestores ganham a mesma ligação por cima (extraManagers).
    const managersOf = (t: Tree): string[] => {
      const st = (t.node.data as EmployeeNodeData).staff;
      return (st?.reportsTo ?? []).filter((id) => byId.has(id) && id !== st!.id);
    };
    const depth = new Map<string, number>();
    const depthOf = (id: string, path = new Set<string>()): number => {
      const known = depth.get(id);
      if (known !== undefined) return known;
      if (path.has(id)) return 0; // ciclo de gestores: a volta não conta
      path.add(id);
      const above = managersOf(byId.get(id)!).map((m) => depthOf(m, path));
      path.delete(id);
      const d = above.length ? 1 + Math.max(...above) : 0;
      depth.set(id, d);
      return d;
    };
    const roots: Tree[] = [];
    for (const t of trees) {
      const st = (t.node.data as EmployeeNodeData).staff;
      const managers = managersOf(t);
      const primaryId = managers.reduce<string | undefined>((best, m) => (best === undefined || depthOf(m) > depthOf(best) ? m : best), undefined);
      const primary = primaryId ? byId.get(primaryId) : undefined;
      if (primary && !isAncestor(t, primary)) primary.children.push(t);
      else roots.push(t);
      for (const extra of managers.filter((m) => m !== primaryId)) extraManagers.push({ projectId: p.id, staff: st!, managerId: extra });
    }
    return roots;
  };

  const projectTree = (p: Project): Tree => {
    const inv = board.inventories[p.id] ?? { agents: [], skills: [] };
    const id = projectNodeId(p.id);
    const folded = collapsed.has(id);
    const live = liveFor(board.live, p.path);
    return {
      node: node(id, 'project', {
        project: p,
        live,
        liveWho: liveLines(live, staffOf(p)),
        cost: costs?.projects[p.id] ?? null,
        archived: archivedProjects.has(p.id),
        image: images[p.id] ?? null,
        header: { color: opts.projectColors?.[p.id] ?? null, sideAt: null, collapsed: folded, resources: inv.agents.length + inv.skills.length },
        git: opts.git?.[p.id] ?? null,
        tasks: opts.tasks?.[p.id] ?? null,
        // Só as sessões vivas da sala (as que o cabeçalho mostra as bolinhas).
        awaiting: liveFor(board.live, p.path).filter((s) => awaitingSessions.has(s.sessionId)).length,
        needs: projectNeeds(opts.inbox ?? [], p.id),
        employees: staffOf(p).filter(staffShown).length,
      }),
      // Dobrada: só o cabeçalho, com o resumo; nada de equipe nem recursos.
      side: folded ? [] : sideOf(id, [...inv.agents.map(agentNode), ...inv.skills.map(skillNode)]),
      children: folded ? [] : employeeTrees(p),
    };
  };

  const userSkills = board.user.skills.filter((s) => s.scope !== 'synced');
  const synced = board.user.skills.filter((s) => s.scope === 'synced');
  const userFolded = collapsed.has(USER_NODE_ID);
  const userTree: Tree = {
    node: node(USER_NODE_ID, 'user', {
      agentCount: board.user.agents.length,
      skillCount: board.user.skills.length,
      header: { color: null, sideAt: null, collapsed: userFolded, resources: board.user.agents.length + board.user.skills.length },
    }),
    side: userFolded ? [] : sideOf(USER_NODE_ID, [
      ...board.user.agents.map(agentNode),
      ...userSkills.map(skillNode),
      // As skills da conta são muitas e somente leitura: um nó só.
      ...(synced.length ? [node(SYNCED_NODE_ID, 'synced', { skills: synced })] : []),
    ]),
    children: [],
  };

  // Bloco de cada projeto na planta: a sala "você" abre (-1), depois um bloco por workspace na ordem das
  // abas e, por fim, os sem workspace. Sem `groups` todos caem no mesmo bloco.
  const blockOf = (p: Project): number => {
    const i = opts.groups ? opts.groups.order.indexOf(opts.groups.of.get(p.id) ?? '') : -1;
    return i < 0 ? (opts.groups?.order.length ?? 0) : i;
  };
  const rank = new Map((opts.order ?? []).map((id, i) => [id, i] as const));
  const rankOf = (p: Project): number => rank.get(p.id) ?? rank.size;
  const visible = board.projects
    .filter(visibleProject)
    // Worktrees (cópias de trabalho do Claude Code) ficam fora do quadro.
    .filter((p) => !p.worktreeOf)
    // Salas em ordem alfabética do nome (o servidor manda por atividade, que muda a toda hora);
    // o sort é estável: a ordem escolhida (`opts.order`) vem por cima da alfabética, e o bloco por cima das duas.
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR', { sensitivity: 'base', numeric: true }))
    .sort((a, b) => rankOf(a) - rankOf(b))
    .sort((a, b) => blockOf(a) - blockOf(b));
  const rooms = [...(opts.showUserScope ? [userTree] : []), ...visible.map(projectTree)];
  const blocks = [...(opts.showUserScope ? [opts.groups ? -1 : 0] : []), ...visible.map(blockOf)];

  const nodes: BoardNode[] = [];
  const edges: BoardEdge[] = [];
  const frames: BoardNode[] = [];
  const memo = new Map<Tree, Box>();
  const spots = blockSpots(
    rooms.map((r) => {
      const b = measure(r, memo);
      return { w: b.w + ROOM_PAD * 2, h: b.h + ROOM_PAD * 2 };
    }),
    blocks,
    Math.min(ASPECT_MAX, Math.max(ASPECT_MIN, opts.aspect ?? GRID_ASPECT)),
  );
  rooms.forEach((room, i) => {
    const start = nodes.length;
    place(room, spots[i]!.x + ROOM_PAD, spots[i]!.y + ROOM_PAD, memo, nodes, edges);
    const color = room.node.type === 'project' ? (opts.projectColors?.[room.node.data.project.id] ?? null) : null;
    frames.push(roomNode(room.node.id, nodes.slice(start), color));
  });
  edges.push(...managerEdges(extraManagers, nodes));
  edges.push(...borrowEdges(nodes, shelved));
  edges.push(...delegateEdges(nodes, shelved, board.projects));
  markActive(edges, nodes);
  markStaffLinks(edges, nodes);
  // As molduras vêm primeiro: ficam por baixo de tudo.
  return { nodes: [...frames, ...nodes], edges };
}

/**
 * Delegação ao vivo: funcionário → agent que está trabalhando para ele agora (orquestrador
 * mandando tarefa ao executor). O agent do próprio projeto (ou do usuário) é procurado pelo nome;
 * guardado numa estante fechada, a linha vai até a estante. Agents embutidos (Explore,
 * general-purpose) não têm nó: aparecem só no cartão do funcionário.
 */
function delegateEdges(nodes: BoardNode[], shelved: Array<{ item: BoardNode; shelfId: string }>, projects: Project[]): BoardEdge[] {
  const projectPath = new Map(projects.map((p) => [p.id, pathKey(p.path)]));
  const agents = [...nodes.map((n) => ({ item: n, id: n.id })), ...shelved.map((s) => ({ item: s.item, id: s.shelfId }))].filter(
    (x): x is { item: Extract<BoardNode, { type: 'agent' }>; id: string } => x.item.type === 'agent',
  );
  const out: BoardEdge[] = [];
  for (const n of nodes) {
    if (n.type !== 'employee') continue;
    const live = n.data.session?.live;
    if (!live?.alive || !live.activeAgents?.length) continue;
    const root = projectPath.get(n.data.projectId) ?? '';
    for (const type of live.activeAgents) {
      const candidates = agents.filter((a) => a.item.data.agent.name === type);
      // O do projeto vence o do usuário, como no Claude Code.
      const target =
        candidates.find((a) => a.item.data.agent.scope === 'project' && pathKey(a.item.data.agent.filePath).startsWith(`${root}/`)) ??
        candidates.find((a) => a.item.data.agent.scope === 'user');
      if (!target) continue;
      const e = edge(n.id, target.id, 'delegates', HANDLE.rightOut, HANDLE.leftIn);
      out.push({ ...e, id: `d:${n.id}->${target.id}`, data: { kind: 'delegates', active: true } });
    }
  }
  return out;
}

/**
 * Linhas que chegam a um funcionário trabalhando numa tarefa delegada por outro funcionário: a
 * conversa está passando por elas. Se foi você que pediu no chat, só a borda do cartão anima.
 */
function markActive(edges: BoardEdge[], nodes: BoardNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    if (e.data?.kind !== 'contains') continue;
    const flow = conversationFlow(byId.get(e.source), byId.get(e.target));
    if (flow) e.data = { ...e.data, active: true, ...(flow === 'up' ? { reverse: true } : {}) };
  }
}

/** O trabalho delegado em andamento no funcionário do nó (e quem o pediu, quando o servidor sabe). */
function delegatedWork(n: BoardNode | undefined): { by?: string } | null {
  const live = n?.type === 'employee' ? n.data.session?.live : null;
  return live?.alive && live.status === 'busy' && live.delegated ? { by: live.delegatedBy } : null;
}

/**
 * Sentido da conversa na linha gestor (`from`) → subordinado (`to`), ou null se não há conversa nela:
 * 'down' = o gestor pediu ao subordinado; 'up' = o subordinado mandou ao gestor (o gestor está trabalhando nisso).
 * Sem remetente conhecido (`delegatedBy` ausente) vale o antigo: o subordinado ocupado recebeu do gestor, descendo.
 */
export function conversationFlow(from: BoardNode | undefined, to: BoardNode | undefined): 'down' | 'up' | null {
  const fromId = from?.type === 'employee' ? from.data.staff?.id : undefined;
  const toId = to?.type === 'employee' ? to.data.staff?.id : undefined;
  const down = delegatedWork(to);
  if (down && (!down.by || down.by === fromId)) return 'down';
  const up = delegatedWork(from);
  if (up?.by && up.by === toId) return 'up';
  return null;
}

/** Linhas de hierarquia entre dois funcionários com ficha: guardam o vínculo, para poder desfazê-lo. */
function markStaffLinks(edges: BoardEdge[], nodes: BoardNode[]) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const e of edges) {
    if (e.data?.kind !== 'contains') continue;
    const from = byId.get(e.source);
    const to = byId.get(e.target);
    if (from?.type !== 'employee' || to?.type !== 'employee' || !from.data.staff || !to.data.staff) continue;
    e.data = { ...e.data, link: { projectId: to.data.projectId, staffId: to.data.staff.id, managerId: from.data.staff.id } };
  }
}

/**
 * Planta do escritório: as salas, na ordem recebida, preenchem linhas até a largura que deixa a
 * grade com a proporção da tela (`aspect` = largura/altura); aí quebram linha.
 */
function gridSpots(boxes: Array<{ w: number; h: number }>, aspect: number, gap = { x: ROOM_GAP_X, y: ROOM_GAP_Y }): Array<{ x: number; y: number }> {
  if (!boxes.length) return [];
  const area = boxes.reduce((s, b) => s + (b.w + gap.x) * (b.h + gap.y), 0);
  const rowLimit = Math.max(...boxes.map((b) => b.w), Math.sqrt(area * aspect));
  const spots: Array<{ x: number; y: number }> = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const b of boxes) {
    if (x > 0 && x + b.w > rowLimit) {
      x = 0;
      y += rowH + gap.y;
      rowH = 0;
    }
    spots.push({ x, y });
    x += b.w + gap.x;
    rowH = Math.max(rowH, b.h);
  }
  return spots;
}

/**
 * Como `gridSpots`, mas as salas do mesmo bloco (`blocks[i]`, seguidos na lista) formam uma grade
 * própria, e os blocos ficam numa fila só, com folga maior: lado a lado na tela deitada, um embaixo
 * do outro na tela em pé (`aspect` < 1, o celular). Um bloco só = a grade simples.
 */
function blockSpots(boxes: Array<{ w: number; h: number }>, blocks: number[], aspect: number): Array<{ x: number; y: number }> {
  const groups: number[][] = [];
  boxes.forEach((_, i) => {
    if (i > 0 && blocks[i] === blocks[i - 1]) groups[groups.length - 1]!.push(i);
    else groups.push([i]);
  });
  if (groups.length <= 1) return gridSpots(boxes, aspect);
  const stacked = aspect < 1;
  // Lado a lado, cada bloco ocupa uma fatia da largura: a grade de dentro é mais estreita (senão a fila
  // sairia N vezes mais larga que a tela). Empilhados, cada bloco já usa a largura toda.
  const innerAspect = stacked ? aspect : Math.max(ASPECT_MIN, aspect / groups.length);
  const inner = groups.map((idx) => {
    const spots = gridSpots(idx.map((i) => boxes[i]!), innerAspect);
    return {
      spots,
      w: Math.max(...idx.map((i, k) => spots[k]!.x + boxes[i]!.w)),
      h: Math.max(...idx.map((i, k) => spots[k]!.y + boxes[i]!.h)),
    };
  });
  let at = 0;
  const outer = inner.map((g) => {
    const spot = stacked ? { x: 0, y: at } : { x: at, y: 0 };
    at += (stacked ? g.h : g.w) + GROUP_GAP;
    return spot;
  });
  const out: Array<{ x: number; y: number }> = [];
  groups.forEach((idx, g) => {
    idx.forEach((i, k) => {
      out[i] = { x: outer[g]!.x + inner[g]!.spots[k]!.x, y: outer[g]!.y + inner[g]!.spots[k]!.y };
    });
  });
  return out;
}

/**
 * Ordem de leitura das salas (de cima para baixo, da esquerda para a direita), por bloco: é a ordem
 * que o "reorganizar" guarda para a grade nova repetir a posição de agora. Salas com o topo quase na
 * mesma altura contam como da mesma linha, senão um arrasto de poucos pixels trocaria a ordem.
 */
export function readingOrder(rooms: Array<{ id: string; block: string; x: number; y: number }>): string[] {
  const byBlock = new Map<string, typeof rooms>();
  for (const r of rooms) byBlock.set(r.block, [...(byBlock.get(r.block) ?? []), r]);
  return [...byBlock.values()].flatMap((list) => {
    const rows: Array<typeof rooms> = [];
    for (const r of [...list].sort((a, b) => a.y - b.y)) {
      const row = rows[rows.length - 1];
      if (row && r.y - row[0]!.y <= ROW_TOLERANCE) row.push(r);
      else rows.push([r]);
    }
    return rows.flatMap((row) => row.sort((a, b) => a.x - b.x).map((r) => r.id));
  });
}

function roomNode(owner: string, members: BoardNode[], color: ProjectColor | null): BoardNode {
  const n = node(roomNodeId(owner), 'room', { owner, members: members.map((m) => m.id), color });
  // Por baixo das linhas e dos cartões; clicar nela seleciona o dono (ver Board.tsx).
  return { ...n, ...roomFrame(members), selectable: false, focusable: false, zIndex: -1 } as BoardNode;
}

/** Moldura que envolve os nós da sala, com folga. Usada no layout e quando um nó é arrastado. */
export function roomFrame(members: BoardNode[]): { position: { x: number; y: number }; width: number; height: number } {
  if (!members.length) return { position: { x: 0, y: 0 }, width: 0, height: 0 };
  // O cabeçalho (projeto ou "você") já é a borda de cima da sala: sem folga em volta dele.
  const pad = (m: BoardNode) => (isHeaderNode(m) ? 0 : ROOM_PAD);
  const xs = members.map((m) => m.position.x - pad(m));
  const ys = members.map((m) => m.position.y - pad(m));
  const x2 = members.map((m) => m.position.x + sizeOf(m).w + pad(m));
  const y2 = members.map((m) => m.position.y + sizeOf(m).h + pad(m));
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { position: { x, y }, width: Math.max(...x2) - x, height: Math.max(...y2) - y };
}

// Tamanho fixo declarado: o React Flow não depende de medir o DOM (que não remede quando o nó é recriado
// a cada atualização ao vivo com o mesmo tamanho).
function node<T extends BoardNodeType>(id: string, type: T, data: Extract<BoardNode, { type?: T }>['data']): BoardNode {
  const { w, h } = SIZES[type];
  return { id, type, data, position: { x: 0, y: 0 }, width: w, height: h } as BoardNode;
}

function isAncestor(candidate: Tree, of: Tree): boolean {
  if (candidate === of) return true;
  return candidate.children.some((c) => isAncestor(c, of));
}

function liveFor(live: LiveSession[], projectPath: string): LiveSession[] {
  const k = pathKey(projectPath);
  return live.filter((s) => s.alive && s.cwd !== null && pathKey(s.cwd) === k);
}

// ---- layout ----

interface Box {
  w: number;
  h: number;
  /** Largura e altura do bloco do próprio nó (nó + coluna lateral). */
  ownW: number;
  ownH: number;
}

/** O tamanho declarado no nó (o cabeçalho do projeto é esticado no layout); senão, o fixo do tipo. */
function sizeOf(n: BoardNode) {
  const s = SIZES[n.type as BoardNodeType];
  return { w: n.width ?? s.w, h: n.height ?? s.h };
}

/**
 * Cabeçalho da sala (projeto ou "você"): colado nas bordas, na largura toda; embaixo, a equipe à
 * esquerda e a coluna de recursos (agents/skills) à direita.
 */
function isHeaderNode(n: BoardNode): boolean {
  return n.type === 'project' || n.type === 'user';
}
const isHeader = (t: Tree) => isHeaderNode(t.node);

function sideBox(side: BoardNode[]) {
  if (!side.length) return { w: 0, h: 0 };
  const sizes = side.map(sizeOf);
  return {
    w: Math.max(...sizes.map((s) => s.w)),
    h: sizes.reduce((sum, s) => sum + s.h, 0) + SIDE_ROW_GAP * (side.length - 1),
  };
}

function measure(t: Tree, memo: Map<Tree, Box>): Box {
  const cached = memo.get(t);
  if (cached) return cached;
  const own = sizeOf(t.node);
  const side = sideBox(t.side);
  const kids = t.children.map((c) => measure(c, memo));
  const rowW = kids.reduce((s, b) => s + b.w, 0) + GAP_X * Math.max(0, kids.length - 1);
  const kidsH = kids.length ? Math.max(...kids.map((b) => b.h)) : 0;
  let box: Box;
  if (isHeader(t)) {
    // Cabeçalho em cima (começa na folga da moldura, por isso o -ROOM_PAD); a coluna de recursos
    // fica à direita da fileira de filhos, na mesma altura.
    const sideW = t.side.length ? side.w + (kids.length ? SIDE_GAP : 0) : 0;
    const w = Math.max(own.w, rowW + sideW);
    const below = Math.max(kidsH, side.h);
    box = { w, h: own.h - ROOM_PAD + (below ? LEVEL_GAP + below : 0), ownW: w, ownH: own.h };
  } else {
    const ownW = own.w + (t.side.length ? SIDE_GAP + side.w : 0);
    const ownH = Math.max(own.h, side.h);
    box = { w: ownW, h: ownH, ownW, ownH };
    if (kids.length) box = { w: Math.max(ownW, rowW), h: ownH + LEVEL_GAP + kidsH, ownW, ownH };
  }
  memo.set(t, box);
  return box;
}

function place(t: Tree, x: number, y: number, memo: Map<Tree, Box>, nodes: BoardNode[], edges: BoardEdge[]) {
  const box = measure(t, memo);
  const own = sizeOf(t.node);
  const kids = t.children.map((c) => measure(c, memo));
  const rowW = kids.reduce((s, b) => s + b.w, 0) + GAP_X * Math.max(0, kids.length - 1);

  if (isHeader(t)) {
    // Cabeçalho colado nas bordas da sala: ocupa a folga da moldura e vai de um lado ao outro.
    const side = sideBox(t.side);
    t.node.width = box.w + ROOM_PAD * 2;
    t.node.position = { x: x - ROOM_PAD, y: y - ROOM_PAD };
    const data = t.node.data as UserNodeData | ProjectNodeData;
    data.header = { ...data.header, sideAt: t.side.length ? box.w + ROOM_PAD - side.w / 2 : null };
    nodes.push(t.node);
    const cy = y - ROOM_PAD + own.h + LEVEL_GAP;
    // Recursos: coluna encostada na borda direita; uma linha tracejada desce do cabeçalho e passa
    // por todos eles (estante aberta primeiro, depois o que está nela).
    let sy = cy;
    let from: { id: string; handle: string } = { id: t.node.id, handle: HANDLE.side };
    for (const s of t.side) {
      s.position = { x: x + box.w - sizeOf(s).w, y: sy };
      nodes.push(s);
      edges.push(edge(from.id, s.id, 'side', from.handle, HANDLE.top));
      from = { id: s.id, handle: HANDLE.bottom };
      sy += sizeOf(s).h + SIDE_ROW_GAP;
    }
    const areaW = box.w - (t.side.length ? side.w + SIDE_GAP : 0);
    let cx = x + (areaW - rowW) / 2;
    t.children.forEach((child, i) => {
      place(child, cx, cy, memo, nodes, edges);
      edges.push(edge(t.node.id, child.node.id, 'contains', HANDLE.bottom, HANDLE.top));
      cx += kids[i]!.w + GAP_X;
    });
    return;
  }

  // O nó fica centrado sobre os filhos; a coluna lateral vai à direita dele.
  const nodeX = t.children.length ? x + (box.w - rowW) / 2 + rowW / 2 - own.w / 2 : x + (box.w - box.ownW) / 2;
  const clampedX = Math.min(Math.max(nodeX, x), x + box.w - box.ownW);
  t.node.position = { x: clampedX, y };
  nodes.push(t.node);

  let sy = y;
  for (const s of t.side) {
    s.position = { x: clampedX + own.w + SIDE_GAP, y: sy };
    nodes.push(s);
    edges.push(edge(t.node.id, s.id, 'side', HANDLE.rightOut, HANDLE.leftIn));
    sy += sizeOf(s).h + SIDE_ROW_GAP;
  }

  let cx = x + (box.w - rowW) / 2;
  const cy = y + box.ownH + LEVEL_GAP;
  t.children.forEach((child, i) => {
    place(child, cx, cy, memo, nodes, edges);
    edges.push(edge(t.node.id, child.node.id, 'contains', HANDLE.bottom, HANDLE.top));
    cx += kids[i]!.w + GAP_X;
  });
}

function edge(source: string, target: string, kind: BoardEdgeData['kind'], sourceHandle: string, targetHandle: string): BoardEdge {
  return { id: `${kind}:${source}->${target}`, source, target, sourceHandle, targetHandle, type: 'rough', data: { kind } };
}

/**
 * Gestores que não penduram o funcionário: a mesma linha de hierarquia, da base do gestor ao topo dele.
 * Se há fileiras no meio (o gestor não é da fileira logo acima), a linha desce por fora delas.
 */
function managerEdges(extra: Array<{ projectId: string; staff: StaffProfile; managerId: string }>, nodes: BoardNode[]): BoardEdge[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out: BoardEdge[] = [];
  for (const { projectId, staff, managerId } of extra) {
    const from = byId.get(staffNodeId(projectId, managerId));
    const to = byId.get(staffNodeId(projectId, staff.id));
    if (!from || !to) continue;
    const e = edge(from.id, to.id, 'contains', HANDLE.bottom, HANDLE.top);
    const between = nodes.filter(
      (n) => n.type === 'employee' && n.data.projectId === projectId && n.position.y > from.position.y && n.position.y < to.position.y,
    );
    if (between.length) {
      const left = Math.min(...between.map((n) => n.position.x)) - DETOUR_GAP;
      const right = Math.max(...between.map((n) => n.position.x + sizeOf(n).w)) + DETOUR_GAP;
      const centerX = (n: BoardNode) => n.position.x + sizeOf(n).w / 2;
      const reach = (x: number) => Math.abs(x - centerX(from)) + Math.abs(x - centerX(to));
      // As barras ficam no meio do vão de cada fileira, onde já correm as dos outros gestores.
      e.data = {
        kind: 'contains',
        detour: {
          dx: (reach(left) <= reach(right) ? left : right) - centerX(from),
          dy1: LEVEL_GAP / 2,
          dy2: LEVEL_GAP / 2,
        },
      };
    }
    out.push(e);
  }
  return out;
}

// ---- vínculos ----

/**
 * Liga a origem de um symlink/junction ao item emprestado, quando a origem também está no quadro.
 * Item guardado em estante fechada é representado pela estante.
 */
function borrowEdges(nodes: BoardNode[], shelved: Array<{ item: BoardNode; shelfId: string }>): BoardEdge[] {
  const items = [...nodes.map((n) => ({ item: n, id: n.id })), ...shelved.map((s) => ({ item: s.item, id: s.shelfId }))];
  const byPath = new Map<string, string>();
  for (const { item, id } of items) {
    const p = itemPath(item);
    if (p) byPath.set(pathKey(p), id);
  }
  const edges = new Map<string, BoardEdge>();
  for (const { item, id } of items) {
    const target = linkTarget(item);
    if (!target) continue;
    const origin = byPath.get(pathKey(target));
    if (!origin || origin === id) continue;
    const eid = `b:${origin}->${id}`;
    edges.set(eid, { ...edge(origin, id, 'borrow', HANDLE.bottom, HANDLE.top), id: eid });
  }
  return [...edges.values()];
}

function itemPath(n: BoardNode): string | null {
  if (n.type === 'agent') return n.data.agent.filePath;
  if (n.type === 'skill') return n.data.skill.dirPath;
  return null;
}

function linkTarget(n: BoardNode): string | null {
  if (n.type === 'agent') return n.data.agent.link.target;
  if (n.type === 'skill') return n.data.skill.link.target;
  return null;
}

/** Comparação de caminhos sem distinção de caixa nem de barra (Windows). */
export function pathKey(p: string): string {
  return p.replace(/[\\/]+/g, '/').replace(/\/$/, '').toLowerCase();
}
