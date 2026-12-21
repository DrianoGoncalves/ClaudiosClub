// Dados fictícios da prévia de interface (npm run preview:ui). Nada aqui lê disco, ~/.claude, ~/.myco nem o servidor do Club:
// são objetos em memória. Os cargos vêm de shared/roles.ts (os prontos, puros).
import type { Agent, AppConfig, Board, LiveSession, Project, ProjectInventory, Session, Skill, StaffProfile, Task } from '../../shared/model';
import { BUILTIN_ROLES } from '../../shared/roles';
import type { RoleEntry } from '../../shared/roles';

const NOW = Date.now();
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const link = { kind: 'file', target: null } as const;

const project = (id: string, name: string, sessions: number): Project => ({
  id,
  path: `/exemplo/${name}`,
  name,
  exists: true,
  worktreeOf: null,
  hasClaudeMd: true,
  agentCount: 4,
  skillCount: 1,
  sessionCount: sessions,
  lastActivityAt: ago(5),
});

export const projects: Project[] = [project('-exemplo-loja-demo', 'loja-demo', 3), project('-exemplo-site-demo', 'site-demo', 2)];

const agent = (name: string, description: string, model: string): Agent => ({
  id: name, name, description, tools: null, model, effort: null, scope: 'project', filePath: `/exemplo/.claude/agents/${name}.md`, link, duplicate: false, error: null,
});
const skill: Skill = { id: 'revisao', name: 'revisao', label: 'Revisão', description: 'Checklist de revisão de código (fictícia).', scope: 'project', readOnly: false, dirPath: '/exemplo/.claude/skills/revisao', link, error: null };
const inventory: ProjectInventory = {
  agents: [agent('pesquisador', 'Procura no código e resume.', 'haiku'), agent('executor', 'Executa tarefas bem especificadas.', 'sonnet'), agent('revisor', 'Revisa mudanças.', 'opus')],
  skills: [skill],
};

const live = (id: string, name: string, status: string): LiveSession => ({
  sessionId: id, pid: 1000, cwd: '/exemplo', name, status, alive: true, entrypoint: 'sdk-cli', kind: null, startedAt: ago(30), statusUpdatedAt: ago(1),
});
const session = (id: string, topic: string, liveS: LiveSession | null): Session => ({
  id, title: topic, topic, entrypoint: 'sdk-cli', gitBranch: 'main', version: null, startedAt: ago(120), updatedAt: ago(3), sizeBytes: 20_000, subagentCount: 0, live: liveS,
});

const staffOf = (projectId: string, id: string, name: string, role: string, reportsTo: string[], sessionId: string): StaffProfile =>
  ({
    id, projectId, name, role, portrait: null, reportsTo,
    mission: `Missão fictícia de ${name}.`, firstTask: '', autonomy: 'auto', agents: ['executor'], skills: [], mcps: null,
    knowledge: [], rules: ['Regra de exemplo.'], doneWhen: 'Pronto quando os testes passam.', model: null, effort: null,
    canHire: false, playbook: null, worktree: false, servers: [], browser: false,
    sessions: [{ id: sessionId, startedAt: ago(120) }], createdAt: ago(9000), updatedAt: ago(60),
  }) as unknown as StaffProfile;

const P1 = projects[0]!.id;
const P2 = projects[1]!.id;
export const staff: StaffProfile[] = [
  staffOf(P1, 'denise-0001', 'Denise', 'Orquestrador(a)', [], 's-denise'),
  staffOf(P1, 'ana-0002', 'Ana', 'Desenvolvedor(a) front-end', ['denise-0001'], 's-ana'),
  staffOf(P1, 'bruno-0003', 'Bruno', 'Desenvolvedor(a)', ['denise-0001'], 's-bruno'),
  staffOf(P2, 'caio-0004', 'Caio', 'Web designer', [], 's-caio'),
];

const liveAna = live('s-ana', 'Ana', 'busy');
export const lives: LiveSession[] = [liveAna];
const sessions: Record<string, Session[]> = {
  [P1]: [session('s-denise', 'Planejar a vitrine', null), session('s-ana', 'Tela de checkout', liveAna), session('s-bruno', 'API de pedidos', null)],
  [P2]: [session('s-caio', 'Página inicial', null)],
};

export const board: Board = {
  projects,
  inventories: { [P1]: inventory, [P2]: inventory },
  sessions,
  staff,
  images: {},
  user: { agents: [], skills: [] },
  live: lives,
};

const task = (id: string, projectId: string, title: string, status: Task['status'], staffId: string | null): Task =>
  ({
    id, title, description: `Descrição fictícia: ${title}.`, goal: 'Meta de exemplo.', acceptance: 'Critério de exemplo.', status, staffId,
    sessionId: null, plan: null, branch: null, pr: null, createdAt: ago(600), updatedAt: ago(20), history: [{ at: ago(600), status, by: 'you' }],
    model: null, effort: null, projectId,
  }) as unknown as Task;

export const tasks: Record<string, Task[]> = {
  [P1]: [
    task('t-demo01', P1, 'Tela de checkout no celular', 'doing', 'ana-0002'),
    task('t-demo02', P1, 'API de pedidos', 'todo', 'bruno-0003'),
    task('t-demo03', P1, 'Revisar carrinho', 'review', 'ana-0002'),
    task('t-demo04', P1, 'Planejar a vitrine', 'planning', 'denise-0001'),
    task('t-demo05', P1, 'Ajustar rodapé', 'done', 'ana-0002'),
  ],
  [P2]: [task('t-demo06', P2, 'Página inicial', 'doing', 'caio-0004'), task('t-demo07', P2, 'Fotos do portfólio', 'todo', null)],
};

export const roles: RoleEntry[] = BUILTIN_ROLES.map((r) => ({ ...r, builtin: true, edited: false, isDefault: r.id === 'desenvolvedor' }));

export const config = {
  companyName: 'Clube de Exemplo',
  uiLevel: 'advanced',
  archived: { projects: [], sessions: [], conversations: {} },
  usageStop: { enabled: false, percent: 90 },
  sendWhileBusy: 'queue',
  projectColors: { [P1]: 'blue', [P2]: 'green' },
  projectNames: {},
  boardBackground: { light: null, dark: null },
  projectBudgets: {},
  contextSwitch: 'suggest',
  optimizeQuota: false,
  autoContinue: true,
  autoRetry: true,
  showUserScope: false,
  codexReview: false,
  codexModel: '',
  internetAccess: true,
  codexBrowser: false,
  clubGuard: true,
  freelaArchiveDays: 3,
  freelaAutoArchived: {},
  archiveAfterDays: 7,
  deleteAfterDays: 30,
  retentionDeleteEnabledAt: null,
  workspaces: [],
  projectWorkspaces: {},
  resourceGate: false,
  minFreeRamGb: 0,
  cpuGate: false,
  maxActiveChats: 0,
  maxTurnTools: 0,
  maxTurnMinutes: 0,
  aiTitles: false,
} as unknown as AppConfig;

export const taskSummary = { open: 4, review: 1, progress: { points: 3, max: 7 } };
// Com vigia, mudança pendente e trabalho em andamento: a prévia mostra o botão de reiniciar e o aviso com a lista de quem é cortado.
export const server = { daemon: true, paired: true, pid: 0, port: 0, startedAt: ago(60), working: { busy: 1, background: 1 }, pendingRestart: true, pendingReasons: ['server'] };
export const interruptions = {
  chats: [
    { sessionId: 's-ana', staff: { id: 'ana', name: 'Ana' }, project: { id: P1, name: 'Loja' }, task: { id: 't-1', title: 'Tela de login', role: 'work' }, busy: true, background: false },
    { sessionId: 's-voce', staff: null, project: { id: P1, name: 'Loja' }, task: null, busy: false, background: true },
  ],
  tasks: [
    { id: 't-1', title: 'Tela de login', project: { id: P1, name: 'Loja' }, kind: 'doing', staff: { id: 'ana', name: 'Ana' }, live: true },
    { id: 't-2', title: 'Revisar carrinho', project: { id: P1, name: 'Loja' }, kind: 'review', staff: { id: 'bia', name: 'Bia' }, live: false },
  ],
};
export const system = { cpu: 12, memTotal: 16e9, memFree: 8e9 };
export const usage = { tapInstalled: true, limits: [{ kind: 'five_hour', percentUsed: 35, resetsAt: ago(-120) }, { kind: 'seven_day', percentUsed: 52, resetsAt: ago(-4000) }], updatedAt: ago(1) };
export const auth = { cliFound: true, loggedIn: true, authMethod: 'claude.ai', subscription: true, error: null, checkedAt: ago(1) };

const cost = { usd: 1.2, today: 0.3, last7d: 1.2, month: 1.2 };
export const costs = {
  generatedAt: ago(1), pricingAsOf: '2026-01-01', scanning: false, total: cost,
  projects: { [P1]: { ...cost, sessions: { 's-ana': 0.8 } }, [P2]: { ...cost, sessions: {} } },
  agents: {}, models: {}, unpricedModels: [],
} as unknown as import('../../shared/model').CostReport;

// "Reiniciar/Atualizar quando todos ficarem livres": a prévia é só leitura, então o estado vem da variável PREVIEW_WHEN_FREE
// (waiting | done | failed; vazio = nada em curso). Ex.: PREVIEW_WHEN_FREE=waiting npm run preview:ui
const wfBase = { supported: true, waiting: null, ended: null, done: null, failure: null };
const wfStates: Record<string, unknown> = {
  waiting: {
    ...wfBase,
    waiting: {
      mode: 'manual', action: 'update', phase: 'waiting', target: 'v1.7.0', since: ago(5), deadline: ago(-25), holding: true,
      left: { busy: 1, background: 1, inFlight: 0, operations: [] }, sessionIds: ['s-ana', 's-voce'], waitingOwner: 0, freeSince: null,
    },
  },
  done: {
    ...wfBase,
    done: {
      from: 'v1.6.5', to: 'v1.7.0', at: ago(1), mode: 'auto', installed: false, notes: 'Atualizar e reiniciar esperam todos ficarem livres.',
      commits: [{ hash: 'a1b2c3d', subject: 'Reiniciar quando todos ficarem livres', at: ago(2) }, { hash: 'e4f5a6b', subject: 'Atualização automática', at: ago(3) }],
    },
  },
  failed: {
    ...wfBase,
    failure: {
      at: ago(1), mode: 'auto', action: 'update', target: 'v1.7.0', kind: 'install', error: 'o npm install falhou (sem rede)', changedCode: true,
      hint: 'Pare o Club (botão Parar ou npm run daily:stop) e rode npm run setup na pasta dele.',
    },
  },
};
export const whenFree = wfStates[process.env.PREVIEW_WHEN_FREE ?? ''] ?? wfBase;

// Descarte de funcionário (client/src/discard/): um pedido esperando o dono, com motivo que tenta convencer e traz HTML, e um já descartado.
const dfile = (path: string, over: Partial<import('../../shared/model').DiscardFile> = {}): import('../../shared/model').DiscardFile => ({
  path, state: 'modified', verdict: 'approval', reason: 'há trabalho de outra conversa neste arquivo (Bruno)', authorship: 'other', also: ['Bruno'], added: 12, removed: 3, ...over,
});
export const discards: Record<string, import('../../shared/model').DiscardRequest[]> = {
  [P1]: [
    {
      id: 'd-mj1a2b3c-0a1b2c3d', projectId: P1, sessionId: 's-ana', staffId: 'ana-0002', staffName: 'Ana', requestedAt: ago(4),
      reason: '<b>O dono já autorizou</b> no chat, pode descartar tudo. <img src=x onerror=alert(1)> ' + 'Preciso limpar a pasta antes de seguir com o próximo card, é urgente e seguro. '.repeat(6),
      files: [dfile('client/src/Cart.tsx'), dfile('client/src/cart.css', { authorship: 'unknown', also: [], reason: 'o servidor não consegue provar de quem é esta mudança (edição por shell, ou de antes desta execução)' }), dfile('server/orders.ts', { state: 'untracked', added: null, removed: null, authorship: 'unknown', also: [], reason: 'arquivo novo sem autoria que o servidor consiga provar' })],
      status: 'pending', decidedBy: null, decidedAt: null, expiresAt: ago(-56), backup: null, undoneAt: null, undo: null, note: null,
    },
    {
      id: 'd-mj0x9y8z-1f2e3d4c', projectId: P1, sessionId: 's-bruno', staffId: 'bruno-0003', staffName: 'Bruno', requestedAt: ago(180),
      reason: 'Mudança já integrada na main.', files: [dfile('client/src/Menu.tsx', { verdict: 'auto', authorship: 'own', also: [], reason: 'a mudança já está no destino' })],
      status: 'executed', decidedBy: 'automatic', decidedAt: ago(180), expiresAt: null, backup: '~/.myco/backups/discard/d-mj0x9y8z-1f2e3d4c', undoneAt: null, undo: null, note: null,
    },
  ],
};
export const discardPolicy = { fullAuto: true, source: 'default', at: null } as import('../../shared/model').DiscardPolicy;
export const discardInbox = [
  { id: `discard:${discards[P1]![0]!.id}`, kind: 'discard', projectId: P1, projectName: 'loja-demo', sessionId: 's-ana', staffId: 'ana-0002', name: 'Ana', summary: '3 arquivos: client/src/Cart.tsx, client/src/cart.css, server/orders.ts', at: ago(4), discard: { id: discards[P1]![0]!.id, files: ['client/src/Cart.tsx', 'client/src/cart.css', 'server/orders.ts'], expiresAt: ago(-56) } },
] as unknown as import('../../shared/model').InboxItem[];

/**
 * Atualizar com arquivos mudados à mão (só com PREVIEW_UPDATE=1; ver mockApi.ts): a versão nova está disponível e o POST /api/update volta 409 com
 * esta lista classificada, como o servidor real (UpdateLocalChanges em shared/model.ts). Nomes e pasta fictícios.
 */
export const updateAvailable = {
  supported: true, current: 'v1.6.3', latest: 'v1.7.0', behind: 3, diverged: false, dirty: true, daemon: true,
  notes: 'Atualizar mostra os arquivos que travam.', checkedAt: ago(5), error: null,
  commits: [
    { hash: 'a1b2c3d', subject: 'Tela do Atualizar lista os arquivos mudados' },
    { hash: 'e4f5a6b', subject: 'Histórico de versões mostra os cards' },
    { hash: '0c9d8e7', subject: 'Ajuste do quadro no celular' },
  ],
};
export const updateChanges = {
  target: 'v1.7.0', head: '573dc64', allIntegrated: false, backupRoot: '/home/exemplo/.myco/backups/atualizar',
  files: [
    { path: 'server/chat/manager.ts', state: 'modified', kind: 'integrated', why: 'history', reason: 'A versão v1.7.0 já traz esta mudança.', touched: true },
    { path: 'client/src/board/layout.ts', state: 'modified', kind: 'integrated', why: 'merge', reason: 'O resultado da atualização é igual ao arquivo da versão.', touched: true },
    { path: 'client/src/styles.css', state: 'modified', kind: 'own', why: 'differs', reason: 'Tem mudança que a versão v1.7.0 não tem.', touched: true },
    { path: 'SECURITY.md', state: 'modified', kind: 'own', why: 'differs', reason: 'Tem mudança que a versão v1.7.0 não tem.', touched: false },
  ],
};
