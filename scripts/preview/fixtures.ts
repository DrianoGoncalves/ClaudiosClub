// Dados fictícios da prévia de interface (npm run preview:ui). Nada aqui lê disco, ~/.claude, ~/.myco nem o servidor do Club:
// são objetos em memória. Os cargos vêm de shared/roles.ts (os prontos, puros).
import type { Agent, AppConfig, Board, InboxItem, LiveSession, Project, ProjectInventory, Session, Skill, StaffProfile, Task } from '../../shared/model';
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
  staffOf(P1, 'carla-0005', 'Carla', 'Dev Back End do app novo (ai-webapp) e das integrações de pagamento', ['denise-0001'], 's-carla'),
  staffOf(P2, 'caio-0004', 'Caio', 'Web designer', [], 's-caio'),
];

const liveAna = live('s-ana', 'Ana', 'busy');
export const lives: LiveSession[] = [liveAna];
const sessions: Record<string, Session[]> = {
  [P1]: [session('s-denise', 'Planejar a vitrine', null), session('s-ana', 'Tela de checkout', liveAna), session('s-bruno', 'API de pedidos', null), session('s-carla', 'Integração de pagamento', null)],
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

/** Follow-ups da tarefa t-demo05: dois pendentes seguidos (esperam o dono) e um já descartado, lado a lado no painel. */
const demoFollowUps = [
  {
    id: 'f-a1b2c3', by: 'bruno-0003', at: ago(40), text: 'O rodapé repete o link de contato em duas listas.\nPlano: unificar numa lista só e reaproveitar nas duas telas.',
    recommendation: 'worth', title: 'Link de contato repetido no rodapé', impact: 'O cliente vê o mesmo link duas vezes e pode achar que a página está quebrada.', size: 'small', staffId: 'ana-0002',
    status: 'open', to: 'owner', deliveredAt: ago(39),
  },
  {
    id: 'f-789abc', by: 'bruno-0003', at: ago(35), text: 'O botão "Voltar ao topo" some atrás do rodapé fixo no celular.\nPlano: subir o botão 56 px quando o rodapé estiver visível.',
    recommendation: 'optional', title: 'Botão "Voltar ao topo" escondido no celular', impact: 'Quem rola a página inteira no celular não acha o atalho para voltar ao início.', size: 'medium', staffId: 'ana-0002',
    status: 'open', to: 'owner', deliveredAt: ago(34),
  },
  {
    id: 'f-d4e5f6', by: 'bruno-0003', at: ago(300), text: 'Trocar o ícone do rodapé por uma versão em SVG.',
    recommendation: 'optional', title: 'Ícone do rodapé em SVG', impact: 'Nada muda para o cliente; só deixa o ícone mais nítido em telas grandes.', size: 'small', staffId: 'ana-0002',
    status: 'resolved', to: 'owner', resolution: 'discarded', resolvedAt: ago(200), resolvedBy: 'you', note: 'Não vale o custo',
  },
];

/** t-demo08: o revisor reprovou e o dono usou "Aprovar entrega" depois: o selo e o resumo da seção de código dizem "Aprovada por você". */
const ownerApproved = {
  ...task('t-demo08', P1, 'Exportar relatório', 'done', 'ana-0002'),
  sessionId: 's-ana',
  review: { staffId: 'bruno-0003', sessionId: 's-bruno', at: ago(300), doneAt: ago(280), verdict: 'rejected', superseded: true },
  history: [
    { at: ago(600), status: 'doing', by: 'you' },
    { at: ago(280), status: 'review', by: 'auto', note: 'reprovada por Bruno' },
    { at: ago(30), status: 'done', by: 'you' },
  ],
} as unknown as Task;

/** t-demo14: terminou o turno sem editar código e espera o dono (selo "Sem código", botão "Concluir sem código" no rodapé). */
const noCodeWaiting = {
  ...task('t-demo14', P1, 'Qual banco o checkout usa?', 'doing', 'bruno-0003'),
  sessionId: 's-bruno',
  noCode: { since: ago(12), to: 'owner', summary: 'Li o código: o checkout grava no Postgres (api/pedidos.ts). Não há o que editar, a resposta é essa.' },
} as unknown as Task;

/** t-demo15: já concluído sem código (selo neutro "Sem código" em Finalizado e o motivo no painel). */
const noCodeClosed = {
  ...task('t-demo15', P1, 'Confirmar o formato da data', 'done', 'bruno-0003'),
  sessionId: 's-bruno',
  resolution: { kind: 'noCode', reason: 'A resposta já resolve: a data é ISO 8601, como o relatório já usa.', by: 'user', at: ago(25) },
  history: [
    { at: ago(600), status: 'doing', by: 'you' },
    { at: ago(25), status: 'done', by: 'you', note: 'concluída sem código pelo usuário' },
  ],
} as unknown as Task;

/** t-demo09 a t-demo13: cards mesclados no modo CI, um por estado do CI do GitHub (só os dois últimos com link do run). */
const ciRun = 'https://github.com/exemplo/loja-demo/actions/runs/1';
const withCi = (id: string, title: string, ci: NonNullable<Task['ci']>): Task =>
  ({ ...task(id, P1, title, 'done', 'bruno-0003'), ci }) as unknown as Task;
const ciCards = [
  withCi('t-demo09', 'Cupom no checkout', { state: 'queued', at: ago(15) }),
  withCi('t-demo10', 'Frete por CEP', { state: 'running', sha: 'a1b2c3d', url: ciRun, at: ago(8) }),
  withCi('t-demo11', 'Busca por nome', { state: 'success', sha: 'b2c3d4e', url: ciRun, at: ago(40) }),
  withCi('t-demo12', 'Lista de desejos', { state: 'failure', sha: 'c3d4e5f', url: ciRun, at: ago(25) }),
  withCi('t-demo13', 'Avaliações de produto', { state: 'infra', sha: 'd4e5f6a', at: ago(30) }),
];

export const tasks: Record<string, Task[]> = {
  [P1]: [
    ownerApproved,
    noCodeWaiting,
    noCodeClosed,

    ...ciCards,
    task('t-demo01', P1, 'Tela de checkout no celular', 'doing', 'ana-0002'),
    task('t-demo02', P1, 'API de pedidos', 'todo', 'bruno-0003'),
    task('t-demo03', P1, 'Revisar carrinho', 'review', 'ana-0002'),
    task('t-demo04', P1, 'Planejar a vitrine', 'planning', 'denise-0001'),
    { ...task('t-demo05', P1, 'Ajustar rodapé', 'done', 'ana-0002'), followUps: demoFollowUps } as unknown as Task,
  ],
  [P2]: [task('t-demo06', P2, 'Página inicial', 'doing', 'caio-0004'), task('t-demo07', P2, 'Fotos do portfólio', 'todo', null)],
};

const inboxItem = (id: string, kind: InboxItem['kind'], projectId: string, projectName: string, sessionId: string, staffId: string, name: string, summary: string): InboxItem => ({
  id, kind, projectId, projectName, sessionId, staffId, name, summary, at: ago(8),
});

/** A caixa da prévia: o que espera o dono (plano, permissão, pergunta) em duas salas, mais um erro, que não entra no selo "precisa de você". */
export const inbox: InboxItem[] = [
  inboxItem('plan:s-ana', 'plan', P1, 'loja-demo', 's-ana', 'ana-0002', 'Ana', 'Plano do checkout no celular para aprovar'),
  inboxItem('permission:s-ana', 'permission', P1, 'loja-demo', 's-ana', 'ana-0002', 'Ana', 'Pede para rodar npm test'),
  inboxItem('permission:s-bruno', 'permission', P1, 'loja-demo', 's-bruno', 'bruno-0003', 'Bruno', 'Pede para editar api/pedidos.ts'),
  inboxItem('error:s-bruno', 'error', P1, 'loja-demo', 's-bruno', 'bruno-0003', 'Bruno', 'Falha ao entregar a mensagem'),
  inboxItem('waiting:s-caio', 'waiting', P2, 'site-demo', 's-caio', 'caio-0004', 'Caio', 'Qual paleta usar na página inicial?'),
  {
    ...inboxItem('stuck:t-demo14:decide', 'stuck', P1, 'loja-demo', '', 'bruno-0003', 'Bruno', '“Qual banco o checkout usa?” está parada: terminou o turno sem editar código'),
    stuck: { taskId: 't-demo14', taskTitle: 'Qual banco o checkout usa?', reason: 'noCode', selfHeals: false, humanAction: 'decide', since: ago(12), noCode: true, summary: 'Li o código: o checkout grava no Postgres (api/pedidos.ts).' },
  },
];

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
  actionsMeter: true,
} as unknown as AppConfig;

/** O medidor de minutos do GitHub Actions (GET /api/actions-meter): 92% da cota, no alerta (>= 90%). Só a loja-demo é de repositório privado: a site-demo (pública) fica sem selo. */
export const actionsMeter = { state: 'ok', percent: 92, used: 2208, included: 2400, unit: 'min', note: null, readAt: '2026-12-29T10:00:00.000Z', privateProjectIds: ['-exemplo-loja-demo'] };

export const taskSummary = { open: 4, review: 1, progress: { points: 3, max: 7 } };
export const server = { daemon: false, paired: true, pid: 0, port: 0, startedAt: ago(60), working: { busy: 0, background: 0 }, pendingRestart: false };
export const system = { cpu: 12, memTotal: 16e9, memFree: 8e9 };
export const usage = { tapInstalled: true, limits: [{ kind: 'five_hour', percentUsed: 35, resetsAt: ago(-120) }, { kind: 'seven_day', percentUsed: 52, resetsAt: ago(-4000) }], updatedAt: ago(1) };
export const auth = { cliFound: true, loggedIn: true, authMethod: 'claude.ai', subscription: true, error: null, checkedAt: ago(1) };

const cost = { usd: 1.2, today: 0.3, last7d: 1.2, month: 1.2 };
export const costs = {
  generatedAt: ago(1), pricingAsOf: '2026-01-01', scanning: false, total: cost,
  projects: { [P1]: { ...cost, sessions: { 's-ana': 0.8 } }, [P2]: { ...cost, sessions: {} } },
  agents: {}, models: {}, unpricedModels: [],
} as unknown as import('../../shared/model').CostReport;
