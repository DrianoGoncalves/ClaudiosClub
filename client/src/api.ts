import { showAlert } from './lib/dialogStore';
import { noteOffline, noteOnline, offlineMessageKey } from './serverStatus';
import type { StagingView } from './office/remoteRules';
import type { ProjectRepo, RepoDecl } from './office/extraRepoRules';
import type { MeterResponse } from './actionsMeter/meterRules';
import type {
  AccountUsage,
  AnyConnection,
  AppServerInfo,
  AppConfig,
  RetentionPreview,
  AuthStatus,
  Autonomy,
  Board,
  BoardBackground,
  BoardCommitConfig,
  CommitLeftovers,
  CommitLeftoversDone,
  CommitWaitingSummary,
  BoardConfig,
  BoardWriterConfig,
  BrowserStatus,
  ChatAttachment,
  ChatChanges,
  ChatMcp,
  ChatSnapshot,
  ContextSwitch,
  ConversationHit,
  CostReport,
  CostReview,
  CostReviewApplyResult,
  CodexEffort,
  Effort,
  Engine,
  FtpConnection,
  FtpConnectionSaved,
  FtpConnectionInput,
  FollowUpCardResult,
  FollowUpResult,
  RewindPreview,
  GitState,
  UncommittedReport,
  InboxItem,
  LaunchResult,
  LibrarySkill,
  LiveSession,
  McpServerInfo,
  OrchestrationReport,
  Project,
  ProjectAttachment,
  ProjectAttachmentUpload,
  ProjectColor,
  ProjectConnection,
  ProjectDetail,
  ProjectPause,
  StaffQueue,
  Routine,
  RoutineRun,
  RoutineSchedule,
  RunMark,
  SavingsReport,
  SchedulesResponse,
  SendPriority,
  UiLevel,
  QuestionAnnotations,
  QuestionAnswers,
  ServerAccess,
  ServerInfo,
  SystemStats,
  TurnNotice,
  StaffInput,
  StaffProfile,
  Task,
  TaskCode,
  TaskCost,
  TaskCostRanking,
  TaskCreateResult,
  TestRun,
  TaskSummary,
  UsageStop,
  UpdateStatus,
  UsageStopHit,
  UserScope,
} from '../../shared/model';
import type { FlowGates, FlowPolicy, TaskLimits } from '../../shared/model';
import type { ProjectImportPreview, ProjectImportResult } from '../../shared/projectConfig';
import type { StaffUsage } from '../../shared/staffUsage';
import type { RoleEntry, RoleTemplate } from '../../shared/roles';
import type { ReleaseHistory, ReleaseMode, ReleaseView } from '../../shared/release';
import type { CiStatus, GithubCiView, PrCi } from '../../shared/ci';
import type { DeployEnv, DeployInfo, DeployRecord } from '../../shared/deploy';
import { locale, t } from './i18n';
import { askUsageStop } from './chat/usageNotice';
import type { GuideAction } from './detail/guideActions';
import type { RoutineInput } from './schedules/routineDraft';
import type { Schedule } from './schedules/scheduleView';
import type { DepChoice, DepMap } from './tasks/cancelDeps';
import type { AnswerBody } from './tasks/doubtAnswer';
import type { FollowUpDecision } from './tasks/followUp';
import type { CardBody } from './tasks/followUpNotice';
import { taskQuery, type TaskWant } from './tasks/taskWant';
import type { McpSaveBody, McpScope, McpServer } from './office/mcpForm';

/**
 * Um evento do registro de execuções da tarefa (server/taskRuns.ts): `start` abre a tentativa e `end` a fecha, com o
 * mesmo `runId`. Só o `start` traz `trigger`; só o `end` traz `outcome`.
 */
export interface TaskRunEvent {
  ev: 'start' | 'end';
  runId: string;
  taskId: string;
  staffId: string;
  sessionId?: string;
  trigger?: 'queue' | 'manual' | 'resume' | 'adjust' | 'routine';
  outcome?: 'delivered' | 'stopped' | 'limit' | 'cancelled' | 'failed';
  note?: string;
  skills?: Record<string, string>;
  at: string;
}

/** Um MCP pelo endereço: escopo, projeto (nos de projeto) e nome. */
export interface McpRef {
  scope: McpScope;
  projectId?: string;
  name: string;
}

/** Leituras tentam de novo só em erro de rede (servidor reiniciando): 3 tentativas no total. */
const GET_ATTEMPTS = 3;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const offlineError = () => {
  noteOffline();
  return new ApiError(t(offlineMessageKey()), 'offline', null);
};

/** GETs iguais em voo ao mesmo tempo (o quadro, a fila e a busca pedindo a mesma lista) dividem uma ida ao servidor. `gen`: ver `writeGen`. */
const inflight = new Map<string, { gen: number; res: Promise<Response> }>();

/**
 * Sobe no começo e no fim de toda escrita (POST, PUT, upload; ver `asWrite`). Um GET só se junta a outro em voo da mesma geração: a releitura
 * logo depois de gravar nunca recebe a resposta de um GET que saiu antes da gravação (o cartão arrastado "voltaria" até o próximo polling).
 */
let writeGen = 0;

/** Roda a escrita marcando a geração antes e depois (ver `writeGen`). */
async function asWrite<T>(run: () => Promise<T>): Promise<T> {
  writeGen++;
  try {
    return await run();
  } finally {
    writeGen++;
  }
}

/**
 * O `fetch` do GET, dividido entre quem pede a mesma URL enquanto a resposta não chegou (e nenhuma escrita começou ou terminou no meio).
 * Cada um lê a própria cópia (`clone`): o corpo de uma Response só se lê uma vez. Chegou a resposta, a URL sai do mapa: o pedido seguinte vai ao servidor.
 */
async function sharedFetch(url: string, etag?: string): Promise<Response> {
  // Pedido condicional (`If-None-Match`) e comum da mesma URL não se juntam: um pode voltar 304 sem corpo.
  const key = etag ? `${url}\n${etag}` : url;
  let shared = inflight.get(key);
  if (!shared || shared.gen !== writeGen) {
    const mine = { gen: writeGen, res: etag ? fetch(url, { headers: { 'if-none-match': etag } }) : fetch(url) };
    shared = mine;
    inflight.set(key, mine);
    void mine.res
      .finally(() => {
        if (inflight.get(key) === mine) inflight.delete(key);
      })
      .catch(() => {});
  }
  const res = await shared.res;
  return typeof res.clone === 'function' ? res.clone() : res;
}

/** A última resposta de cada GET lido com `stable` (o polling das telas): o texto, para comparar, e o objeto que saiu dele. */
const lastStable = new Map<string, { text: string; value: unknown; etag: string | null }>();

/**
 * O corpo da resposta como JSON. Com `stable`, a resposta igual à anterior (mesmo texto) devolve o MESMO objeto de antes: o `setState` do React
 * recebe a mesma referência e não redesenha nada (o quadro tem centenas de cartões e relê a cada 5 s). Comparar o texto custa bem menos que o parse e
 * o redesenho. Quem recebe não altera o objeto (as telas copiam antes de ordenar).
 */
async function readJson<T>(res: Response, url: string, stable: boolean): Promise<T> {
  if (!stable) return (await res.json()) as T;
  const text = await res.text();
  const prev = lastStable.get(url);
  if (prev && prev.text === text) return prev.value as T;
  const value = JSON.parse(text) as T;
  lastStable.set(url, { text, value, etag: res.headers?.get('etag') ?? null });
  return value;
}

async function get<T>(url: string, stable = false): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    let res: Response;
    try {
      // Leitura estável com ETag guardado: pergunta se mudou. 304 = nada mudou, o mesmo objeto de antes, sem baixar nem refazer o parse.
      res = await sharedFetch(url, (stable && lastStable.get(url)?.etag) || undefined);
      noteOnline();
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
      if (attempt >= GET_ATTEMPTS) throw offlineError();
      // Espera crescente (500 ms, 1 s) com jitter de 0–250 ms.
      await sleep(500 * 2 ** (attempt - 1) + Math.random() * 250);
      continue;
    }
    if (res.status === 401) {
      const refused = await refusedForPairing(res);
      if (refused) throw refused;
    }
    const kept = res.status === 304 ? lastStable.get(url) : undefined;
    if (kept) return kept.value as T;
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    return readJson<T>(res, url, stable);
  }
}

/** GET de navegador não pareado (server/gate.ts): 401 `needs-pairing`. Sobe o aviso de parear; o erro sai sem texto, como o do POST. */
async function refusedForPairing(res: Response): Promise<ApiError | null> {
  const data = (await res.json().catch(() => ({}))) as { code?: string };
  if (data.code !== NEEDS_PAIRING) return null;
  window.dispatchEvent(new Event(NEEDS_PAIRING_EVENT));
  return new ApiError('', NEEDS_PAIRING, null, data, 401);
}

/** Leitura que pode ser recusada com motivo (ex.: exportar equipe com segredo no texto): o erro leva a mensagem do servidor. */
async function getExplained<T>(url: string): Promise<T> {
  let res: Response;
  try {
    res = await sharedFetch(url);
  } catch (err) {
    if (err instanceof TypeError) throw offlineError();
    throw err;
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string };
  if (res.status === 401 && data.code === NEEDS_PAIRING) window.dispatchEvent(new Event(NEEDS_PAIRING_EVENT));
  if (!res.ok) throw new ApiError(errorMessage(data, `${url}: ${res.status}`), data.code ?? null, null, data, res.status);
  return data;
}

/** Ações levam o cabeçalho `x-myco`, que o servidor exige em todo POST. Não repetem: um envio repetido duplicaria a ação (ex.: a mensagem do chat). */
function post<T>(url: string, body: unknown = {}, headers: Record<string, string> = {}): Promise<T> {
  return send<T>('POST', url, body, headers);
}

/** Gravar um recurso inteiro (a memória pessoal): mesmo cabeçalho e mesma recusa por pareamento do POST. */
function put<T>(url: string, body: unknown): Promise<T> {
  return send<T>('PUT', url, body, {});
}

async function send<T>(method: 'POST' | 'PUT', url: string, body: unknown, headers: Record<string, string>): Promise<T> {
  let res: Response;
  try {
    res = await asWrite(() =>
      fetch(url, {
        method,
        headers: { 'content-type': 'application/json', 'x-myco': '1', ...headers },
        body: JSON.stringify(body),
      }),
    );
  } catch (err) {
    if (err instanceof TypeError) throw offlineError();
    throw err;
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string; hit?: UsageStopHit };
  pairingSignal(url, res.ok, data);
  if (!res.ok) throw new ApiError(errorMessage(data, `${url}: ${res.status}`), data.code ?? null, data.hit ?? null, data, res.status);
  return data;
}

/**
 * Pareamento (server/pairing.ts): todo POST de navegador não pareado volta 403 `needs-pairing`. O App mostra um aviso
 * só (NEEDS_PAIRING_EVENT) e o tira quando um POST passa (PAIRED_EVENT). O erro dessa recusa vem sem texto, para não
 * repetir o aviso no lugar (`{error && …}` não mostra nada); alerta e texto montado com o erro conferem `isPairingError`.
 */
export const NEEDS_PAIRING_EVENT = 'myco:needs-pairing';
export const PAIRED_EVENT = 'myco:paired';
const NEEDS_PAIRING = 'needs-pairing';

/** Pedir e buscar o pareamento (/api/pair/…) passam sem o cookie: só contam quando respondem `paired`. */
function pairingSignal(url: string, ok: boolean, data: { code?: string; paired?: unknown }): void {
  if (data.code === NEEDS_PAIRING) window.dispatchEvent(new Event(NEEDS_PAIRING_EVENT));
  else if (ok && (!url.startsWith('/api/pair/') || data.paired === true)) window.dispatchEvent(new Event(PAIRED_EVENT));
}

const errorMessage = (data: { error?: string; code?: string }, fallback: string) =>
  data.code === NEEDS_PAIRING ? '' : (data.error ?? fallback);

export const isPairingError = (e: unknown): boolean => (e instanceof ApiError || e instanceof FileApiError) && e.code === NEEDS_PAIRING;

/** Aviso (modal) com o erro de uma ação; na recusa por pareamento, nada (o aviso do App já explica). */
export function alertError(e: unknown): void {
  if (!isPairingError(e)) void showAlert((e as Error).message);
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly code: string | null,
    readonly hit: UsageStopHit | null,
    /** O corpo da recusa, para campos que só um erro tem (ex.: `openTasks` do `open-tasks`). */
    readonly details: Record<string, unknown> = {},
    /** O status HTTP da recusa (null = o servidor nem respondeu). */
    readonly status: number | null = null,
  ) {
    super(message);
  }
}

/** O que fechar uma conversa fez: `closed` = havia processo e ele saiu; `interrupted` = estava trabalhando (turno cortado, com a confirmação). */
export interface ChatCloseResult {
  ok: boolean;
  closed: boolean;
  interrupted: boolean;
}

/** O que arquivar fechou: quantas conversas saíram e quantas ficaram abertas por estarem trabalhando (só funcionário e projeto deixam). */
export interface ArchiveClosing {
  closed: number;
  working: number;
}

/**
 * Excluir ficha: se o servidor recusar por tarefas abertas no quadro (409 `open-tasks`), pergunta de novo e,
 * confirmado, repete com `force` (as tarefas ficam sem responsável). Recusado, devolve null; outro erro sobe.
 */
export async function deleteStaffConfirm(projectId: string, staffId: string, ask: (openTasks: number) => boolean | Promise<boolean>) {
  try {
    return await api.deleteStaff(projectId, staffId);
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'open-tasks') throw err;
    if (!(await ask(Number(err.details.openTasks) || 0))) return null;
    return api.deleteStaff(projectId, staffId, true);
  }
}

/**
 * Trava de consumo: tenta sem `force`; se o servidor recusar por passar da linha de parada,
 * pergunta no modal do design system (chat/usageWarning.tsx) e, confirmado, repete com `force`. Recusado, devolve null.
 */
export async function withUsageConfirm<T>(run: (force: boolean) => Promise<T>): Promise<T | null> {
  try {
    return await run(false);
  } catch (err) {
    if (!(err instanceof ApiError) || err.code !== 'usage-stop' || !err.hit) throw err;
    const h = err.hit;
    const reset = h.resetsAt
      ? ` ${t('app.usageResets', { when: new Date(h.resetsAt).toLocaleString(locale(), { weekday: 'short', hour: '2-digit', minute: '2-digit' }) })}`
      : '';
    let why: string;
    if (h.kind === 'project_week') {
      why = t('app.usageProjectWeek', {
        project: h.projectName ?? t('app.thisProject'),
        pct: Math.round(h.percentUsed),
        limit: h.limit,
      });
    } else {
      why = t('app.usageAccount', {
        window: h.kind === 'five_hour' ? '5h' : '7d',
        pct: Math.round(h.percentUsed),
        limit: h.limit,
      });
    }
    return (await askUsageStop(`${why}${reset}`)) ? run(true) : null;
  }
}

/** O que a janela de escolher pasta devolve: o caminho escolhido, fechada sem escolher (ou o prazo), ou este computador não abre a janela. */
export type PickFolderResult = { path: string } | { cancelled: true } | { unsupported: true };

/** Um projeto do Claude Code ou do Codex que ainda está fora do quadro. */
export interface ImportableProject {
  id: string;
  name: string;
  path: string;
  lastActivityAt: string | null;
  /** Quem conhece a pasta (as duas, se as duas). Ausente em servidor antigo. */
  sources?: Array<'claude' | 'codex'>;
}

/** Segunda opinião do Codex: ligada nas configurações, e se dá para usar (instalado, com login). */
export interface CodexState {
  enabled: boolean;
  available: boolean;
  reason: string | null;
}

/** Catálogo de modelos do Codex (GET /api/codex/models): vazio com o motivo quando não há CLI, login ou lista. */
export interface CodexModelsState {
  models: Array<{ slug: string; displayName: string; efforts: string[]; defaultEffort: string | null }>;
  reason: string | null;
}

export interface AgentSource {
  name: string;
  description: string | null;
  model: string | null;
  effort: string | null;
  tools: string[] | null;
  prompt: string;
  filePath: string;
  linked: boolean;
}

/** O SKILL.md de uma skill da conta ou do projeto (GET /api/skills/source, POST /api/skills/save). */
export interface SkillSource {
  name: string;
  content: string;
  /** Dá para salvar e excluir (sem link, dentro da pasta de skills do escopo e não sincronizada). */
  editable: boolean;
  /** Destino do link, quando a pasta ou o SKILL.md é um symlink/junction. */
  link: string | null;
}

/** Qual skill: a da conta (`user`) ou a do projeto (`project`, com o id). O servidor monta a pasta; o navegador só manda o nome. */
export interface SkillRef {
  scope: 'project' | 'user';
  projectId: string | null;
  name: string;
}

/** Um hook (arquivo de settings e evento) que aponta para a skill. Nunca leva o comando. */
export interface SkillHook {
  file: string;
  event: string;
}

/** A skill foi para a lixeira (`trash`); com hooks confirmados, vêm também os que saíram e os backups dos settings. */
export interface SkillDeleted {
  trash: string;
  removedHooks?: SkillHook[];
  settingsBackups?: string[];
}

export type SkillDeleteResult = { needsConfirm: true; hooks: SkillHook[] } | SkillDeleted;

/** Skill de um link do GitHub (/api/skills/github/*): onde ela mora é a biblioteca do Club, a conta ou um projeto (o servidor monta a pasta). */
export interface GithubTarget {
  scope: 'library' | 'user' | 'project';
  projectId: string | null;
}

export interface GithubAlert {
  level: 'info' | 'warn' | 'danger';
  code: string;
  message: string;
  file?: string;
}

export interface GithubFile {
  path: string;
  size: number;
  sha256: string;
  binary: boolean;
  executable: boolean;
}

/** A prévia de uma pasta com SKILL.md: nada foi gravado. `source.sha`, `digest` e `source.ref` voltam no Instalar. */
export interface GithubPreview {
  kind: 'preview';
  source: { owner: string; repo: string; ref: string; sha: string; path: string; treeSha: string; url: string };
  name: string;
  skillMd: string;
  frontmatter: Record<string, unknown>;
  files: GithubFile[];
  alerts: GithubAlert[];
  totalBytes: number;
  digest: string;
}

/** O link tem várias skills: escolher uma (o `path` volta na prévia). */
export interface GithubChoose {
  kind: 'choose';
  source: { owner: string; repo: string; ref: string; sha: string };
  skills: Array<{ path: string; name: string; description: string }>;
}

/** Um item do lote (POST /api/skills/github/install-batch): o ref, o sha e o digest da prévia daquela skill. O link é um só, de todas. */
export interface GithubBatchItem {
  path: string;
  ref: string;
  sha: string;
  digest: string;
  name: string;
}

/** O resultado de um item do lote: a falha de um não derruba os outros. `code` só quando a tela age diferente (refazer a prévia, esperar o limite). */
export type GithubBatchResult =
  | { path: string; status: 'installed'; name: string; sha: string; digest: string }
  | { path: string; status: 'error'; error: string; code?: 'changed' | 'modified' | 'rate-limited'; resetAt?: string };

export interface GithubDiffItem {
  path: string;
  status: 'added' | 'removed' | 'changed';
  binary: boolean;
  patch?: string | null;
  tooLarge?: boolean;
  before?: { size: number; sha256: string };
  after?: { size: number; sha256: string };
}

export type GithubCheck =
  | { upToDate: true; sha?: string }
  | {
      upToDate: false;
      name: string;
      source: { url: string; owner: string; repo: string; ref: string; path: string };
      ref: string;
      fromSha: string;
      toSha: string;
      digest: string;
      localModified: boolean;
      diff: GithubDiffItem[];
      frontmatter: Array<{ key: string; before: unknown; after: unknown }>;
      alerts: GithubAlert[];
    };

/** Uma skill com origem no GitHub num escopo: de onde veio, se foi mexida aqui e o que a checagem diária achou (null = ainda não checou). */
export interface GithubSkillStatus {
  name: string;
  origin: { url: string; ref: string; sha: string; installedAt: string };
  modified: boolean;
  update: { available: boolean; latestSha: string; checkedAt: string } | null;
}

/** Vínculo de consulta (GET /api/consult/links): `staffIds` null = todos os funcionários da origem. */
export interface ConsultLinkView {
  from: string;
  to: string;
  staffIds: string[] | null;
  createdAt: string;
}

/** Uma consulta do registro (GET /api/consult/records), sem a pergunta nem a resposta. */
export interface ConsultRecordView {
  id: string;
  state: 'running' | 'answered' | 'delivered' | 'failed' | 'expired' | 'cancelled' | 'undeliverable';
  deadlineAt: string;
  from: { projectId: string; staffId: string };
  to: { projectId: string; staffId: string };
  createdAt: string;
  reason?: string;
}

/** Uma ficha no índice da empresa (GET /api/staff-directory). */
export interface DirectoryPerson {
  projectId: string;
  projectName: string;
  staffId: string;
  name: string;
  role: string;
  mission: string;
  hasPortrait: boolean;
  updatedAt: string;
}

/** A ficha no índice com o que a tela RH usa: cópias da mesma pessoa têm o mesmo `personId` (null = sem vínculo). */
export interface DirectoryStaff extends DirectoryPerson {
  personId: string | null;
  archived: boolean;
  reportsTo: string[];
}

/**
 * A memória pessoal de uma pessoa (GET/PUT /api/people/:personId/memory). `ok`/`empty`: confiável; `fallback`: o arquivo
 * foi mexido por fora e vale a versão anterior; `tampered`: mexido sem versão boa (nada é injetado); `unavailable`: cofre fora.
 */
export interface PersonMemory {
  text: string;
  status: 'ok' | 'empty' | 'fallback' | 'tampered' | 'unavailable';
}

/** Uma sugestão do avaliador de memória (server/staff/memoryReview.ts). `motivo` nunca traz o valor de um segredo; `linha` null = o arquivo inteiro. */
export interface MemorySuggestion {
  arquivo: string;
  linha: number | null;
  tipo: 'limite' | 'segredo' | 'referencia' | 'orfao' | 'git';
  gravidade: 'alta' | 'media' | 'baixa';
  motivo: string;
}

/** Uma ficha num projeto (ligar/desligar cópias). */
export interface StaffRef {
  projectId: string;
  staffId: string;
}

/**
 * Extras da resposta a um pedido de permissão. `answers`/`annotations`: respostas de uma pergunta com opções;
 * `reject`: recusa o plano de vez (não executa e tira a tarefa da fila), sem `message`.
 */
export interface PermissionOpts {
  message?: string;
  reject?: boolean;
  executeAs?: Autonomy;
  remember?: 'session' | 'project';
  answers?: QuestionAnswers;
  annotations?: QuestionAnnotations;
}

/** Um pareamento da extensão do Chrome (server/extension/tokens.ts): só os metadados, nunca o token. */
export interface ExtensionPairing {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

/** GET /api/extension: `available` é falso quando a pasta `extension/` não está nesta versão. */
export interface ExtensionInfo {
  id: string;
  available: boolean;
  pairings: ExtensionPairing[];
}

/** O .zip da extensão: POST com resposta em arquivo (o `post` comum espera JSON). A recusa vem em JSON, como nas outras rotas. */
async function postFile(url: string): Promise<Blob> {
  let res: Response;
  try {
    res = await asWrite(() => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-myco': '1' }, body: '{}' }));
  } catch (err) {
    if (err instanceof TypeError) throw offlineError();
    throw err;
  }
  if (res.ok) return res.blob();
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  pairingSignal(url, false, data);
  throw new ApiError(errorMessage(data, `${url}: ${res.status}`), data.code ?? null, null, data, res.status);
}

export const api = {
  agentSource: (scope: 'project' | 'user', projectId: string | null, name: string) =>
    get<AgentSource>(
      `/api/agents/source?scope=${scope}&name=${encodeURIComponent(name)}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}`,
    ),
  saveAgent: (body: {
    scope: 'project' | 'user';
    projectId: string | null;
    originalName?: string;
    name: string;
    description: string;
    model: string | null;
    effort: Effort | null;
    tools: string[] | null;
    prompt: string;
  }) => post<AgentSource>('/api/agents/save', body),
  /** Erros (400) levam a mensagem do servidor, pronta para mostrar (ex.: link, hook apontando para a skill). */
  skillSource: (ref: SkillRef) =>
    getExplained<SkillSource>(
      `/api/skills/source?scope=${ref.scope}&name=${encodeURIComponent(ref.name)}${ref.projectId ? `&projectId=${encodeURIComponent(ref.projectId)}` : ''}`,
    ),
  /** Grava só o SKILL.md (o servidor guarda a versão anterior em backup). Não renomeia. */
  saveSkill: (ref: SkillRef, content: string) => post<SkillSource>('/api/skills/save', { ...ref, content }),
  /**
   * Manda a pasta inteira para a lixeira do servidor. Com hooks apontando para a skill e sem `removeHooks`, não apaga
   * nada e devolve `needsConfirm` com a lista; reenviar com essa lista tira os hooks (com backup) e depois a skill.
   */
  deleteSkill: (ref: SkillRef, removeHooks?: SkillHook[]) =>
    post<SkillDeleteResult>('/api/skills/delete', removeHooks ? { ...ref, removeHooks } : ref),
  // Skills de um link do GitHub. Erros: 429 leva `details.resetAt` (quando o limite do GitHub volta); 409 leva `code` `changed`
  // (a prévia ficou velha) ou `modified` (a skill foi mexida aqui: confirmar com `overwriteLocal`).
  githubPreview: (url: string, path?: string) => post<GithubPreview | GithubChoose>('/api/skills/github/preview', path === undefined ? { url } : { url, path }),
  githubInstall: (to: GithubTarget, p: { url: string; path: string; ref: string; sha: string; digest: string; name: string }) =>
    post<{ name: string; sha: string; digest: string }>('/api/skills/github/install', { ...to, ...p }),
  githubInstallBatch: (to: GithubTarget, url: string, items: GithubBatchItem[]) =>
    post<{ results: GithubBatchResult[] }>('/api/skills/github/install-batch', { ...to, url, items }),
  githubStatus: (to: GithubTarget) =>
    get<GithubSkillStatus[]>(`/api/skills/github/status?scope=${to.scope}${to.projectId ? `&projectId=${encodeURIComponent(to.projectId)}` : ''}`),
  githubCheck: (to: GithubTarget, name: string) => post<GithubCheck>('/api/skills/github/check', { ...to, name }),
  githubUpdate: (to: GithubTarget, p: { name: string; sha: string; digest: string; overwriteLocal?: boolean }) =>
    post<{ name: string; sha: string; digest: string; backup: string }>('/api/skills/github/update', { ...to, ...p }),
  githubRollback: (to: GithubTarget, name: string) => post<{ name: string; sha: string }>('/api/skills/github/rollback', { ...to, name }),
  /** `old: true` traz também as conversas antigas (arquivadas pela retenção). Sem o parâmetro, a lista segue como antes. */
  // Sem leitura estável de propósito: o quadro relê ao voltar para a aba, e é esse redesenho que atualiza o "há X min" dos nós (board/nodes.tsx).
  board: (opts: { old?: boolean } = {}) => get<Board>(`/api/board${opts.old ? '?old=1' : ''}`),
  projects: () => get<Project[]>('/api/projects'),
  project: (id: string, opts: { old?: boolean } = {}) => get<ProjectDetail>(`/api/projects/${id}${opts.old ? '?old=1' : ''}`),
  user: () => get<UserScope>('/api/user'),
  live: () => get<LiveSession[]>('/api/live'),
  git: () => get<Record<string, GitState>>('/api/git'),
  /** Arquivos sem commit do projeto, por conversa que os editou (só leitura). */
  gitUncommitted: (projectId: string) => get<UncommittedReport>(`/api/projects/${projectId}/git/uncommitted`),
  roles: () => get<RoleEntry[]>('/api/roles'),
  saveRole: (role: Omit<RoleTemplate, 'id'> & { id?: string }) => post<RoleEntry[]>('/api/roles', role),
  deleteRole: (id: string) => post<RoleEntry[]>(`/api/roles/${id}/delete`),
  setDefaultRole: (id: string | null) => post<RoleEntry[]>('/api/roles/default', { id }),
  restoreRoles: () => post<RoleEntry[]>('/api/roles/restore'),
  serverInfo: () => get<AppServerInfo>('/api/server'),
  /** CPU e RAM da máquina, para o monitor do canto. */
  system: () => get<SystemStats>('/api/system'),
  serverAction: (action: 'stop' | 'restart') => post<{ ok: boolean; daemon: boolean }>(`/api/server/${action}`),
  /** "Parear este navegador": `code` é o que a tela mostra para `npm run pair CÓDIGO`; `id` fica só aqui. */
  /** `terminal`: o servidor abriu o terminal de aprovação com o comando pronto. */
  pairRequest: () => post<{ paired: true } | { paired: false; id: string; code: string; terminal: boolean }>('/api/pair/request'),
  /** Aprovado no terminal: a resposta grava o cookie. Expirado: ApiError com code `pair-gone`. */
  pairClaim: (id: string) => post<{ paired: boolean }>('/api/pair/claim', {}, { 'x-pair-request': id }),
  /** Extensão do Chrome (Configurações): os pareamentos, o código de pareamento (vale 5 min), revogar e baixar o .zip. */
  extension: () => get<ExtensionInfo>('/api/extension'),
  extensionPair: (label?: string) => post<{ code: string; expiresAt: string }>('/api/extension/pair', label ? { label } : {}),
  extensionRevoke: (id: string) => post<{ ok: true }>(`/api/extension/pairings/${encodeURIComponent(id)}/revoke`),
  extensionDownload: () => postFile('/api/extension/download'),
  updateStatus: (fresh = false) => get<UpdateStatus>(fresh ? '/api/update?fresh=1' : '/api/update'),
  applyUpdate: () => post<{ from: string; to: string; installed: boolean; restarting: boolean }>('/api/update'),
  /** `fresh`: relê o login do Codex na hora (a tela pede enquanto espera o login). */
  usage: (fresh = false) => get<AccountUsage>(fresh ? '/api/usage?fresh=1' : '/api/usage', true),
  /** Instala o Codex CLI (npm) pelo Claudio’s Club; se já estiver, não faz nada. `error` é o texto curto para o usuário. */
  installCodex: () => post<{ ok: boolean; error: string | null }>('/api/codex/install'),
  /** Abre o terminal do `codex login` (o usuário conclui no navegador). */
  loginCodex: () => post<{ ok: boolean; error: string | null }>('/api/codex/login'),
  browser: (fresh = false) => get<BrowserStatus>(fresh ? '/api/browser?fresh=1' : '/api/browser'),
  auth: (fresh = false) => get<AuthStatus>(fresh ? '/api/auth?fresh=1' : '/api/auth'),
  login: () => post<{ ok: boolean; command: string; error: string | null }>('/api/auth/login'),
  config: () => get<AppConfig>('/api/config'),
  /** Token da extensão do Chrome do GPT: o servidor só diz se está configurado; o valor nunca volta. */
  chromeToken: () => get<{ configured: boolean }>('/api/config/chrome-token'),
  saveChromeToken: (token: string) => post<{ configured: true; vaultWarning?: string }>('/api/config/chrome-token', { token }),
  removeChromeToken: () => post<{ configured: false }>('/api/config/chrome-token/delete'),
  /** Medidor de minutos do GitHub Actions: só o estado guardado pelo servidor (a ida ao GitHub roda por trás, no máximo de 3 em 3 h). */
  actionsMeter: () => get<MeterResponse>('/api/actions-meter'),
  /** Prévia da exclusão da retenção: o que seria apagado agora (só lê). Só a API; a tela não é desta etapa. */
  retentionPreview: () => get<RetentionPreview>('/api/retention/preview'),
  /** Liga a exclusão. Só o navegador liga (agentes recebem erro). Exige dias para apagar > 0. */
  retentionEnable: () => post<AppConfig>('/api/retention/enable'),
  /** Desliga a exclusão (sempre permitido). */
  retentionDisable: () => post<AppConfig>('/api/retention/disable'),
  saveConfig: (patch: {
    companyName?: string;
    uiLevel?: UiLevel;
    usageStop?: UsageStop;
    sendWhileBusy?: SendPriority;
    contextSwitch?: ContextSwitch;
    optimizeQuota?: boolean;
    autoContinue?: boolean;
    /** Retomar sozinho a conversa que caiu por falha passageira (padrão ligado); desligado, ela fica parada até você mandar mensagem. */
    autoRetry?: boolean;
    /** Títulos de conversa gerados por IA (Haiku); desligado, a lista mostra o começo do assunto. */
    aiTitles?: boolean;
    /** Parar o servidor sozinho quando a última aba do Club fechar (padrão desligado; ver AppConfig). */
    stopOnTabClose?: boolean;
    showUserScope?: boolean;
    codexReview?: boolean;
    /** Modelo do Codex para perguntar ao GPT; vazio = o padrão do Codex. */
    codexModel?: string;
    /** Permitir acesso à internet: funcionários (Claude e Codex) e o perguntar_gpt pesquisam na web. */
    internetAccess?: boolean;
    /** "Permitir que o GPT use meu Chrome": o funcionário no Codex usa o Chrome do usuário (só o tipo; a tela é de outra pessoa). */
    codexBrowser?: boolean;
    /** "Bloquear o Claudio’s Club no navegador dos funcionários" (só o tipo; ver AppConfig). */
    clubGuard?: boolean;
    /** Medidor de minutos do GitHub Actions (padrão desligado); ligar pede ao gh o escopo `user` (ver server/actionsMeter.ts). */
    actionsMeter?: boolean;
    /** Dias parado até o Freela (conversa sem ficha) ser arquivado sozinho; 0 = nunca. */
    freelaArchiveDays?: number;
    /** Retenção: dias sem atividade até a conversa sair da lista (0 = desligado). Só o tipo; a tela não é desta etapa. */
    archiveAfterDays?: number;
    /** Retenção: dias sem atividade até apagar as conversas do Club (0 = desligado); tem de passar de archiveAfterDays. */
    deleteAfterDays?: number;
    /** Gate de recursos da fila (só o início automático): liga/desliga, RAM livre mínima em GB (0 ou 0,5–64), CPU, teto de conversas (0–50, 0 = sem). */
    resourceGate?: boolean;
    minFreeRamGb?: number;
    cpuGate?: boolean;
    maxActiveChats?: number;
    /** Freio de turno em laço: ferramentas (0–100000) e minutos (0–1440) por turno; 0 desliga. */
    maxTurnTools?: number;
    maxTurnMinutes?: number;
    /** Só os projetos enviados mudam; null volta à cor padrão. */
    projectColors?: Record<string, ProjectColor | null>;
    /** Só os projetos enviados mudam; vazio ou null volta ao nome da pasta. */
    projectNames?: Record<string, string | null>;
    /** Só o tema enviado muda; null volta ao fundo padrão. */
    boardBackground?: Partial<BoardBackground>;
    /** Só os projetos enviados mudam; null tira o orçamento. */
    projectBudgets?: Record<string, number | null>;
  }) => post<AppConfig>('/api/config', patch),
  /**
   * Arquivar também fecha o processo (`closing`, só ao arquivar): uma conversa que trabalha recusa (409 `working`/`uncertain`) sem `confirm`, e nada é arquivado;
   * funcionário e projeto fecham só as conversas paradas e dizem quantas deixaram trabalhando.
   */
  archive: (kind: 'project' | 'session' | 'conversation', id: string, archived: boolean, confirm = false) =>
    post<AppConfig & { closing?: ArchiveClosing }>('/api/archive', { kind, id, archived, ...(confirm && { confirm: true }) }),
  /** Título da conversa dado pelo user; null (ou vazio) apaga e a lista volta ao último assunto. 409 = teto de títulos cheio. */
  setConversationTitle: (id: string, title: string | null) => post<AppConfig>('/api/conversation-title', { id, title }),
  costs: () => get<CostReport>('/api/costs'),
  orchestration: (sessionId: string) => get<OrchestrationReport>(`/api/sessions/${sessionId}/orchestration`),
  /** Economia por sessão nos últimos `days` dias; null = desde sempre. */
  savings: (days: number | null) => get<SavingsReport>(days === null ? '/api/savings' : `/api/savings?days=${days}`),
  /** Revisão de custo do funcionário nos últimos `days` dias (1 a 3650): regras fixas, sem IA; leva alguns segundos. */
  costReview: (projectId: string, staffId: string, days: number) =>
    get<CostReview>(`/api/projects/${encodeURIComponent(projectId)}/staff/${encodeURIComponent(staffId)}/cost-review?days=${days}`),
  /** Aplica os ajustes dos achados `ids` (o servidor refaz a revisão de `days` dias e aplica só o que ainda dispara). Não repete: tarefa e regra duplicariam. */
  applyCostReview: (projectId: string, staffId: string, ids: string[], days: number) =>
    post<CostReviewApplyResult>(`/api/projects/${encodeURIComponent(projectId)}/staff/${encodeURIComponent(staffId)}/cost-review/apply`, { ids, days }),
  markRun: (sessionId: string, runId: string, mark: RunMark | null) =>
    post<Record<string, RunMark>>(`/api/sessions/${sessionId}/marks`, { runId, mark }),
  mcp: (projectId: string) => get<McpServerInfo[]>(`/api/projects/${projectId}/mcp`),
  servers: (projectId: string) => get<ServerInfo[]>(`/api/projects/${projectId}/servers`),
  // Biblioteca de skills da conta (só quem tem na ficha carrega).
  skillLibrary: () => get<LibrarySkill[]>('/api/skills/library'),
  librarySkill: (name: string) => get<LibrarySkill & { body: string }>(`/api/skills/library/${encodeURIComponent(name)}`),
  saveLibrarySkill: (s: { originalName?: string; name: string; description: string; body: string }) => post<LibrarySkill>('/api/skills/library', s),
  removeLibrarySkill: (name: string) => post<{ ok: boolean }>(`/api/skills/library/${encodeURIComponent(name)}/delete`),
  importSkill: (name: string) => post<LibrarySkill>('/api/skills/library/import', { name }),
  // MCPs da conta e dos projetos (Configurações › MCPs). Valores de env/cabeçalho só vão; a lista traz só a chave e `set`.
  mcpServers: (projectId: string | null) =>
    get<{ servers: McpServer[] }>(`/api/mcp-servers${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ''}`),
  saveMcpServer: (body: McpSaveBody) => post<{ server: McpServer; vaultWarning?: string }>('/api/mcp-servers/save', body),
  deleteMcpServer: (ref: McpRef) => post<{ ok: true }>('/api/mcp-servers/delete', ref),
  testMcpServer: (ref: McpRef) => post<{ ok: boolean; tools: string[]; readOnly?: string[]; error?: string }>('/api/mcp-servers/test', ref),
  serverLog: (projectId: string, staffId: string) => get<ServerAccess[]>(`/api/projects/${projectId}/staff/${staffId}/server-log`),
  // Conexões SSH e FTP do projeto (a lista também é POST: exige a página do Claudio’s Club).
  connections: (projectId: string) => post<AnyConnection[]>(`/api/projects/${projectId}/connections/list`),
  saveConnection: (
    projectId: string,
    c: { name: string; host: string; port: number; user: string; identityFile: string; remoteRoot: string | null; originalName?: string },
  ) => post<ProjectConnection>(`/api/projects/${projectId}/connections`, c),
  // A senha só vai: a resposta traz `hasPassword`, nunca o valor.
  saveFtpConnection: (projectId: string, c: FtpConnectionInput) => post<FtpConnectionSaved>(`/api/projects/${projectId}/connections/ftp`, c),
  removeConnection: (projectId: string, name: string) => post<{ ok: boolean }>(`/api/projects/${projectId}/connections/${encodeURIComponent(name)}/delete`),
  testConnection: (projectId: string, name: string) =>
    post<{ ok: boolean; message: string }>(`/api/projects/${projectId}/connections/${encodeURIComponent(name)}/test`),
  // Workspaces (abas do quadro) e novo projeto.
  saveWorkspace: (w: { id?: string; name: string; background?: Partial<BoardBackground> }) => post<AppConfig>('/api/workspaces', w),
  removeWorkspace: (id: string) => post<AppConfig>(`/api/workspaces/${id}/delete`),
  setProjectWorkspace: (projectId: string, workspaceId: string | null) => post<AppConfig>(`/api/projects/${projectId}/workspace`, { workspaceId }),
  newProjectDefaults: () => get<{ parent: string }>('/api/new-project'),
  newProject: (
    body:
      | { mode: 'create'; parent: string; name: string; git: boolean; workspaceId: string | null; templateId?: string }
      | { mode: 'existing'; path: string; workspaceId: string | null; templateId?: string },
  ) => post<{ created: boolean; projectId: string }>('/api/new-project', body),
  /** Abre a janela de escolher pasta NO COMPUTADOR DO SERVIDOR (sem corpo). Só volta quando a janela fecha; um por vez (409 `busy`). */
  pickFolder: () => post<PickFolderResult>('/api/new-project/pick-folder'),
  /** Projetos do Claude Code que ainda não estão no quadro. */
  importableProjects: () => get<ImportableProject[]>('/api/import-projects'),
  importProjects: (paths: string[], workspaceId: string | null) =>
    post<{ projectIds: string[]; imported: number }>('/api/import-projects', { paths, workspaceId }),
  /** Modelo de equipe num projeto sem funcionário: só as fichas. 409 (`team-exists`) se já houver equipe. */
  applyTeamTemplate: (projectId: string, templateId: string) =>
    post<{ templateId: string; staff: Array<{ id: string; name: string }> }>(`/api/projects/${projectId}/staff/template`, { templateId }),
  hire: (projectId: string, input: StaffInput) =>
    post<{ profile: StaffProfile; launch: LaunchResult | null }>(`/api/projects/${projectId}/staff`, input),
  /** Todas as fichas de todos os projetos (contratar "da empresa"). */
  staffDirectory: () => get<{ people: DirectoryStaff[] }>('/api/staff-directory'),
  /** Consulta entre projetos (server/consult/): vínculos (só a tela grava; `staff: 'all'` ou a lista de ids da origem) e o registro das consultas (sem texto). */
  consultLinks: () => get<{ links: ConsultLinkView[] }>('/api/consult/links'),
  setConsultLink: (fromProjectId: string, toProjectId: string, staff: 'all' | string[]) =>
    post<{ link: ConsultLinkView }>('/api/consult/links', { fromProjectId, toProjectId, staff }),
  revokeConsultLink: (fromProjectId: string, toProjectId: string) =>
    post<{ revoked: boolean; cancelled: number }>('/api/consult/links/revoke', { fromProjectId, toProjectId }),
  consultRecords: (projectId: string) => get<{ consults: ConsultRecordView[] }>(`/api/consult/records?project=${encodeURIComponent(projectId)}`),
  /** Liga duas fichas como cópias da mesma pessoa (as cópias antigas, sem vínculo). */
  linkStaff: (from: StaffRef, to: StaffRef) => post<{ personId: string }>('/api/staff-link', { from, to }),
  unlinkStaff: (ref: StaffRef) => post<{ ok: true }>('/api/staff-unlink', ref),
  /** Apaga ficha, memória, foto e histórico; `orphaned` = subordinados que ficaram sem chefe. 409 se a conversa dele estiver trabalhando. */
  /** `force`: exclui mesmo com tarefas abertas no quadro (ver deleteStaffConfirm). */
  deleteStaff: (projectId: string, staffId: string, force = false) =>
    post<{ ok: true; orphaned: string[] }>(`/api/projects/${projectId}/staff/${staffId}/delete`, force ? { force: true } : {}),
  /** Cópia de uma ficha de outro projeto, com id novo; a memória só vai se pedir; `reportsTo` = chefes daqui. */
  copyStaff: (projectId: string, input: { fromProjectId: string; staffId: string; withMemory: boolean; reportsTo?: string[] }) =>
    post<{ profile: StaffProfile }>(`/api/projects/${projectId}/staff/copy`, input),
  chat: (projectId: string, sessionId: string) => get<ChatSnapshot>(`/api/projects/${projectId}/chat/${sessionId}`),
  /** Modelo, esforço e autonomia desta conversa, na hora (abre a conversa se preciso). */
  chatSettings: (
    projectId: string,
    body: { sessionId: string | null; staffId: string | null; model?: string; effort?: CodexEffort; autonomy?: Autonomy },
  ) => post<{ sessionId: string }>(`/api/projects/${projectId}/chat/settings`, body),
  /** "O que mudou" na conversa (worktree inteira, ou só os arquivos que ele editou nela). */
  chatChanges: (projectId: string, sessionId: string, staffId: string | null) =>
    get<ChatChanges>(`/api/projects/${projectId}/chat/${sessionId}/changes${staffId ? `?staffId=${encodeURIComponent(staffId)}` : ''}`),
  chatTest: (projectId: string, sessionId: string, staffId: string | null) => post<TestRun>(`/api/projects/${projectId}/chat/${sessionId}/test`, { staffId }),
  chatMerge: (projectId: string, sessionId: string, staffId: string | null, skipTests = false) =>
    post<{ sha: string; base: string }>(`/api/projects/${projectId}/chat/${sessionId}/merge`, { staffId, skipTests }),
  /** "Voltar até aqui": `dryRun` só conta o que voltaria. */
  chatRewind: (projectId: string, sessionId: string, staffId: string | null, uuid: string, dryRun: boolean) =>
    post<RewindPreview>(`/api/projects/${projectId}/chat/${sessionId}/rewind`, { staffId, uuid, dryRun }),
  chatFork: (projectId: string, sessionId: string, staffId: string | null) => post<{ sessionId: string }>(`/api/projects/${projectId}/chat/${sessionId}/fork`, { staffId }),
  /** "Trazer": a cópia daqui de uma conversa aberta em outro lugar (a mesma, se já foi trazida). */
  chatBring: (projectId: string, sessionId: string, staffId: string | null) => post<{ sessionId: string }>(`/api/projects/${projectId}/chat/${sessionId}/bring`, { staffId }),
  chatRename: (projectId: string, sessionId: string, title: string) => post<{ ok: boolean }>(`/api/projects/${projectId}/chat/${sessionId}/rename`, { title }),
  chatMcp: (projectId: string, sessionId: string, staffId: string | null) =>
    get<ChatMcp[]>(`/api/projects/${projectId}/chat/${sessionId}/mcp${staffId ? `?staffId=${encodeURIComponent(staffId)}` : ''}`),
  chatMcpToggle: (projectId: string, sessionId: string, staffId: string | null, name: string, enabled: boolean) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/chat/${sessionId}/mcp`, { staffId, name, enabled }),
  /** Cancela o "continue" agendado para quando o limite de uso voltar. */
  chatCancelAutoContinue: (projectId: string, sessionId: string) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/chat/${sessionId}/auto-continue/cancel`),
  /** Cancela o despertador da conversa (o botão do aviso "Volta a olhar em…"). */
  chatCancelWake: (projectId: string, sessionId: string) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/chat/${sessionId}/wake/user-cancel`),
  /**
   * Agendamentos do projeto: despertadores e "continue" do limite de uso (`items`), as rotinas das fichas (`routines`) e as ocorrências delas na
   * janela `[from, to)` (`occurrences`; sem janela, de hoje a 31 dias). Só do navegador pareado (400 com o motivo); servidor velho manda só `items`.
   */
  schedules: (projectId: string, window?: { from: Date; to: Date }) =>
    getExplained<Partial<SchedulesResponse> & { items: Schedule[] }>(
      `/api/projects/${projectId}/schedules${window ? `?from=${encodeURIComponent(window.from.toISOString())}&to=${encodeURIComponent(window.to.toISOString())}` : ''}`,
    ),
  chatStopTask: (sessionId: string, taskId: string) => post<{ ok: boolean }>(`/api/chat/${sessionId}/stop-task`, { taskId }),
  /** Busca nas conversas dos funcionários (a partir de 3 letras). */
  search: (q: string) => get<ConversationHit[]>(`/api/search?q=${encodeURIComponent(q)}`),
  /** "@" no chat: arquivos do projeto que batem com `q`. */
  files: (projectId: string, q: string) => get<string[]>(`/api/projects/${projectId}/files?q=${encodeURIComponent(q)}`),
  chatSend: (
    projectId: string,
    body: {
      sessionId: string | null;
      staffId: string | null;
      text: string;
      force?: boolean;
      priority?: SendPriority;
      images?: string[];
      files?: ChatAttachment[];
    },
  ) =>
    /** `held`: guardada até ele terminar outra tarefa (o motivo). */
    post<{ sessionId: string; held?: string; fallback?: { movedFrom: string | null; engine: Engine; model: string; reason?: 'engine-off' } }>(`/api/projects/${projectId}/chat/send`, body),
  chatCompact: (projectId: string, sessionId: string, staffId: string | null, force = false) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/chat/${sessionId}/compact`, { staffId, force }),
  chatAdopt: (sessionId: string) => post<{ ok: boolean }>(`/api/chat/${sessionId}/adopt`),
  chatTakeOver: (projectId: string, sessionId: string) => post<{ ok: boolean }>(`/api/chat/${sessionId}/takeover`, { projectId }),
  chatPermission: (sessionId: string, requestId: string, allow: boolean, opts: PermissionOpts = {}) =>
    post<{ ok: boolean }>(`/api/chat/${sessionId}/permission`, { requestId, allow, ...opts }),
  inbox: () => get<InboxItem[]>('/api/inbox'),
  /** Quantos avisos de commit parcial esperam outro card fechar (só ciência: não entram na lista da caixa). */
  commitWaiting: () => get<CommitWaitingSummary>('/api/inbox/commit-waiting'),
  /** O que o "refazer o commit das sobras" levaria agora (arquivos, diff e o `digest` que o POST devolve). Só leitura. */
  commitLeftovers: (projectId: string, taskId: string) => getExplained<CommitLeftovers>(`/api/projects/${projectId}/tasks/${taskId}/commit-leftovers`),
  /** Faz o commit complementar das sobras que o dono viu (`digest` do preview). A recusa (409) chega com o motivo em `message`. */
  redoCommitLeftovers: (projectId: string, taskId: string, digest: string) => post<CommitLeftoversDone>(`/api/projects/${projectId}/tasks/${taskId}/commit-leftovers`, { digest }),
  turns: (since: string) => get<TurnNotice[]>(`/api/turns?since=${encodeURIComponent(since)}`),
  dismissSecret: (id: string, notSecret = false) => post<{ ok: boolean }>('/api/secrets/dismiss', { id, notSecret }),
  /** `id` = o do item da caixa: `error:<sessão>` (parou com erro) ou `cap:<sessão>` (parou no teto). */
  dismissError: (id: string) => post<{ ok: boolean }>('/api/errors/dismiss', { id }),
  /** Ignora a ação barrada (`denied:<sessão>:<turno>`, id inteiro): o alerta sai e o resto daquele turno não o traz de volta. */
  dismissDenied: (id: string) => post<{ ok: boolean }>('/api/denied/dismiss', { id }),
  dismissQuestion: (sessionId: string) => post<{ ok: boolean }>('/api/questions/dismiss', { sessionId }),
  dismissWaiting: (sessionId: string) => post<{ ok: boolean }>('/api/waiting/dismiss', { sessionId }),
  dismissRoutineAlert: (id: string) => post<{ ok: boolean }>('/api/routines/alerts/dismiss', { id }),
  routineState: () => get<Record<string, RoutineRun>>('/api/routines/state'),
  taskSummary: () => get<Record<string, TaskSummary>>('/api/tasks/summary'),
  /** Pausa do projeto: `paused` null = rodando. Pausar e retomar são idempotentes e só valem pelo navegador pareado (403 fora dele). */
  projectPause: (projectId: string) => get<{ paused: ProjectPause | null }>(`/api/projects/${projectId}/pause`),
  setProjectPause: (projectId: string, paused: boolean) => post<{ paused: ProjectPause | null }>(`/api/projects/${projectId}/${paused ? 'pause' : 'resume'}`),
  /** Pausa de versão (com prazo, `minutes` de 1 a 120): 409 se o projeto já está em pausa comum ou na de versão de outra pessoa. Só pelo navegador pareado (ou funcionário com `canRelease`, pela API). */
  startVersionPause: (projectId: string, minutes: number) => post<{ paused: ProjectPause }>(`/api/projects/${projectId}/version-pause`, { minutes }),
  /** Encerra a pausa de versão antes do prazo (sem pausa é um nada; em pausa comum, 409). */
  endVersionPause: (projectId: string) => post<{ paused: null }>(`/api/projects/${projectId}/version-pause/end`),
  /** Versão com escopo (ver server/release.ts): o estado e o progresso, de custo fixo (leitura estável: igual = mesmo objeto). */
  release: (projectId: string) => get<ReleaseView>(`/api/projects/${projectId}/release`, true),
  /** As versões fechadas (tags) e o número sugerido. Roda git no servidor: só ao abrir a aba. */
  releaseHistory: (projectId: string) => get<ReleaseHistory>(`/api/projects/${projectId}/releases`),
  openRelease: (projectId: string, body: { version: string; taskIds: string[]; docsStaffId: string | null }) => post<ReleaseView>(`/api/projects/${projectId}/release`, body),
  changeReleaseScope: (projectId: string, body: { add?: string[]; remove?: string[]; hotfix?: string[] }) => post<ReleaseView>(`/api/projects/${projectId}/release/scope`, body),
  /** Quem publica no projeto: o portão `publish` da política de fluxo (só você, o funcionário abre o PR e a tag espera você, ou ele publica tudo). `manual` = desligar já. */
  setPublishGate: (projectId: string, publish: ReleaseMode) => post<FlowPolicy | null>(`/api/projects/${projectId}/flow-policy`, { publish }),
  /** Descarta a versão preparada e não publicada (commit novo que volta o número; a versão volta a ficar aberta). */
  discardRelease: (projectId: string) => post<ReleaseView>(`/api/projects/${projectId}/release/discard`),
  declineReleaseTag: (projectId: string) => post<ReleaseView>(`/api/projects/${projectId}/release/tag/decline`),
  prepareRelease: (projectId: string, skipTests = false) => post<ReleaseView>(`/api/projects/${projectId}/release/prepare`, { skipTests }),
  /** Push do commit da versão e o PR (ação externa: a tela confirma antes). */
  publishRelease: (projectId: string) => post<ReleaseView>(`/api/projects/${projectId}/release/publish`),
  /** A tag da versão no commit da mescla do PR (atualiza as instalações: a tela confirma antes). `force`: com o status do CI indisponível (CI vermelho ou rodando nunca passa). */
  tagRelease: (projectId: string, force = false) => post<ReleaseView>(`/api/projects/${projectId}/release/tag`, { force }),
  /** Status do CI do GitHub (sob demanda; o servidor guarda e consulta no máximo 1x/min por commit enquanto roda). */
  releaseCi: (projectId: string) => get<PrCi>(`/api/projects/${projectId}/release/ci`),
  commitCi: (projectId: string, sha: string) => get<CiStatus>(`/api/projects/${projectId}/ci/commit/${sha}`),
  taskCi: (projectId: string, taskId: string) => get<PrCi | null>(`/api/projects/${projectId}/tasks/${taskId}/ci`),
  cancelRelease: (projectId: string) => post<ReleaseView>(`/api/projects/${projectId}/release/cancel`),
  /** O estado da fila de cada funcionário com card aberto ou entrega em processamento (só leitura). */
  projectQueues: (projectId: string) => get<StaffQueue[]>(`/api/projects/${projectId}/queues`, true),
  taskCode: (projectId: string, taskId: string) => get<TaskCode>(`/api/projects/${projectId}/tasks/${taskId}/code`),
  taskTest: (projectId: string, taskId: string) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/test`),
  /** Segunda opinião do Codex sobre o diff da tarefa (o diff vai para a OpenAI). */
  taskSecondOpinion: (projectId: string, taskId: string) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/second-opinion`),
  codexStatus: () => get<CodexState>('/api/codex'),
  codexModels: (fresh = false) => get<CodexModelsState>(fresh ? '/api/codex/models?fresh=1' : '/api/codex/models'),
  taskMerge: (projectId: string, taskId: string, skipTests = false) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/merge`, { skipTests }),
  taskReview: (projectId: string, taskId: string, staffId: string, force = false) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/review`, { staffId, force }),
  taskDeploy: (projectId: string, taskId: string, staffId: string, force = false) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/deploy`, { staffId, force }),
  /** Deploy como código do cartão (o workflow do projeto com o commit mesclado). Produção pede `confirm` (o seu ok na tela). */
  taskDeployWorkflow: (projectId: string, taskId: string, environment: DeployEnv, confirm: boolean) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/deploy`, { environment, confirm }),
  /** O estado do deploy como código (do projeto, ou do cartão); com deploy rodando, o servidor atualiza do GitHub (no máximo 1x a cada 30 s). */
  deployInfo: (projectId: string, taskId?: string) => get<DeployInfo | null>(taskId ? `/api/projects/${projectId}/tasks/${taskId}/deploys` : `/api/projects/${projectId}/deploys`),
  /** Deploy de uma versão (tag) ou rollback para a anterior. */
  dispatchDeploy: (projectId: string, body: { environment: DeployEnv; tag?: string; rollback?: boolean; confirm: boolean }) => post<DeployRecord>(`/api/projects/${projectId}/deploys`, body),
  // Estáveis (ver `readJson`): o polling do quadro, da fila e das conversas não redesenha nada quando a lista não mudou.
  // Sem `want`, a lista inteira (8 MB num quadro de 700 tarefas): nenhuma tela usa assim. O quadro e a busca pedem `lite` (fechadas com o texto cortado), quem quer tarefas conhecidas pede `ids` e/ou `session`.
  tasks: (projectId: string, want?: TaskWant) => get<Task[] | null>(`/api/projects/${projectId}/tasks${taskQuery(want)}`, true),
  /** Revisão automática do quadro do projeto (`.myco/board.json`). Servidor sem a rota = 404. */
  boardReview: (projectId: string) => get<BoardConfig>(`/api/projects/${projectId}/board-review`),
  /** Grava o estado inteiro: o servidor recusa ligada sem responsável (`reviewerId`). */
  saveBoardReview: (projectId: string, config: BoardConfig) => post<BoardConfig>(`/api/projects/${projectId}/board-review`, config),
  /** Política de fluxo do projeto (portões e preset). Ler é livre; gravar a conclusão só pela tela (403 fora dela). */
  flowPolicy: (projectId: string) => get<FlowPolicy>(`/api/projects/${projectId}/flow-policy`),
  setFlowCompletion: (projectId: string, completion: FlowGates['completion']) => post<FlowPolicy | null>(`/api/projects/${projectId}/flow-policy`, { completion }),
  /** Permissões liberadas e prazo (`permissions`; null volta à espera sem prazo) e tetos acumulados por tarefa (`taskLimits`, 0 desliga). Só pela tela (403 fora dela). */
  setFlowLimits: (projectId: string, body: { permissions?: FlowGates['permissions'] | null; taskLimits?: Partial<TaskLimits> }) => post<FlowPolicy | null>(`/api/projects/${projectId}/flow-policy`, body),
  /** Commit automático do projeto (a chave `autoCommit` do mesmo `.myco/board.json`): um commit local por tarefa pronta, nunca push. Servidor sem a rota = 404. */
  boardCommit: (projectId: string) => get<BoardCommitConfig>(`/api/projects/${projectId}/board-commit`),
  saveBoardCommit: (projectId: string, config: BoardCommitConfig) => post<BoardCommitConfig>(`/api/projects/${projectId}/board-commit`, config),
  /** Um escritor por vez no checkout principal (a chave `singleWriter` do mesmo `.myco/board.json`). Servidor sem a rota = 404; gravar só pela tela (403 fora dela). */
  boardWriter: (projectId: string) => get<BoardWriterConfig>(`/api/projects/${projectId}/board-writer`),
  saveBoardWriter: (projectId: string, config: BoardWriterConfig) => post<BoardWriterConfig>(`/api/projects/${projectId}/board-writer`, config),
  /** A marca "Usar o CI do GitHub" do projeto e o estado do push e do CI. Ler é livre; gravar só pela tela (403 fora dela). */
  githubCi: (projectId: string) => get<GithubCiView>(`/api/projects/${projectId}/github-ci`),
  setGithubCi: (projectId: string, enabled: boolean) => post<GithubCiView>(`/api/projects/${projectId}/github-ci`, { enabled }),
  /** Os repositórios git extras do projeto (clones dentro da pasta dele). Ler é livre; gravar a lista INTEIRA só pela tela (403 fora dela); o servidor confere cada clone e recusa com o motivo. */
  projectRepos: (projectId: string) => get<{ repos: ProjectRepo[] }>(`/api/projects/${projectId}/repos`),
  saveProjectRepos: (projectId: string, repos: RepoDecl[]) => post<{ repos: ProjectRepo[] }>(`/api/projects/${projectId}/repos`, { repos }),
  /** Criar. A resposta é a tarefa gravada, com `warnings` quando há possível duplicata (só aviso: a tarefa foi criada). `repo`: o id de um repo extra declarado. */
  createTask: (
    projectId: string,
    input: { title: string; description: string; staffId: string | null; start?: boolean; goal?: string | null; acceptance?: string | null; blockedBy?: string[]; repo?: string },
  ) => post<TaskCreateResult | null>(`/api/projects/${projectId}/tasks`, input),
  updateTask: (
    projectId: string,
    taskId: string,
    patch: Partial<Pick<Task, 'title' | 'description' | 'staffId' | 'status' | 'pr' | 'branch' | 'waitReason' | 'goal' | 'acceptance' | 'blockedBy'>> & { queued?: false; reason?: string },
  ) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}`, patch),
  /** Começos e fins das execuções da tarefa (null = projeto ou tarefa que não existem). */
  taskRuns: (projectId: string, taskId: string) => get<TaskRunEvent[] | null>(`/api/projects/${projectId}/tasks/${taskId}/runs`),
  /** Custo da tarefa: todas as conversas dela, por papel (fazer, revisar, dúvida), com as voltas de retrabalho. */
  taskCost: (projectId: string, taskId: string) => get<TaskCost>(`/api/projects/${projectId}/tasks/${taskId}/cost`),
  /** Uso do funcionário (tokens e chamadas por conversa e por tarefa). `null`: o projeto não está no quadro. */
  staffUsage: (projectId: string, staffId: string) => get<StaffUsage | null>(`/api/projects/${projectId}/staff/${staffId}/usage`),
  /** Custo por tarefa concluída nos últimos `days` dias (null = desde sempre), por executor e por gestor. */
  taskCosts: (days: number | null) => get<TaskCostRanking>(days === null ? '/api/task-costs' : `/api/task-costs?days=${days}`),
  /** Equipe em arquivo: as fichas de `ids` (sem ids = todas as ativas) e as skills da biblioteca que usam. O JSON vira download. */
  exportTeam: (projectId: string, ids?: string[]) =>
    getExplained<unknown>(`/api/projects/${projectId}/staff/export${ids?.length ? `?ids=${ids.map(encodeURIComponent).join(',')}` : ''}`),
  /** Importar o arquivo de equipe: tudo ou nada. `created` = ids das fichas novas; `warnings` = o que o servidor mudou ou descartou. */
  importTeam: (projectId: string, file: unknown) =>
    post<{ created: string[]; warnings: string[] } | null>(`/api/projects/${projectId}/staff/import`, file),
  /** Configuração do projeto em arquivo (sem tarefas). O servidor recusa, com motivo, se achar segredo no texto. */
  exportProject: (projectId: string) => getExplained<unknown>(`/api/projects/${projectId}/config/export`),
  /** Prévia da importação: o que entra, o que sobrescreve e o que é recusado. Não grava nada. */
  previewProjectImport: (projectId: string, file: unknown) =>
    post<ProjectImportPreview | null>(`/api/projects/${projectId}/config/import/preview`, file),
  /** Aplica o arquivo da prévia; o `planHash` dela garante que o projeto não mudou no meio (409 `config-changed`). */
  importProject: (projectId: string, file: unknown, planHash: string) =>
    post<ProjectImportResult | null>(`/api/projects/${projectId}/config/import`, { file, planHash }),
  /** Efetivar um temporário (contratado por outro funcionário). */
  keepStaff: (projectId: string, staffId: string) => post<StaffProfile>(`/api/projects/${projectId}/staff/${staffId}/keep`),
  /**
   * Muda o lugar do cartão na fila do responsável (só A fazer, na fila). `to`: 'top' ou a posição final (1 = a próxima); `step`: um lugar acima ou
   * abaixo. Do navegador pareado o dono mexe em qualquer cartão; 409 fora da fila ou quando nada muda (já é o primeiro/último).
   */
  reorderTask: (projectId: string, taskId: string, body: { to: 'top' | number } | { step: 'up' | 'down' }) =>
    post<{ ok: true; moved: { from: number; to: number; of: number }; task: Task } | null>(`/api/projects/${projectId}/tasks/${taskId}/order`, body),
  startTask: (projectId: string, taskId: string, force = false) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/start`, { force }),
  /** Apagar. `dependents`: o que fazer com cada tarefa aberta que espera esta (obrigatório para as diretas; sem o mapa completo o servidor recusa com 409). */
  deleteTask: (projectId: string, taskId: string, dependents?: DepMap) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/tasks/${taskId}/delete`, dependents ? { dependents } : {}),
  /** Cancelar: fecha sem entrega. `dependents`: o que fazer com quem espera (sem entrada, segue esperando e aparece na caixa). */
  cancelTask: (projectId: string, taskId: string, body: { reason?: string; dependents?: DepMap } = {}) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/cancel`, body),
  /** Concluir o card sem código (`Task.noCode`): vai a Finalizado com o motivo em `Task.resolution`. 400 sem motivo ou com mais de 500 caracteres; 409 se o card já não está marcado "sem código". */
  closeNoCodeTask: (projectId: string, taskId: string, body: { reason: string }) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/close-no-code`, body),
  /** Decidir o plano que o card entregou (`Task.planWait`): aprovar (com nota opcional) ou recusar (com o motivo). 403 para quem não pediu o card; 409 se o plano já foi decidido. */
  decidePlan: (projectId: string, taskId: string, body: { decision: 'approve'; note?: string } | { decision: 'reject'; reason: string }) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/plan`, body),
  /**
   * O dono reprova a entrega atual da tarefa em Revisão (só pela tela): `deliveryAt` é a entrega que ele viu, `key` torna o pedido idempotente (repetido não grava outra reprovação), `items` são os
   * impedimentos a mais (R1, R2…). 409 com o motivo: entrega velha, fora de Revisão ou revisão automática em curso; a mesma chave com outro conteúdo também é 409.
   */
  ownerRejectTask: (projectId: string, taskId: string, body: { deliveryAt: string | null; key: string; reason: string; items?: Array<{ problem: string; where?: string }> }) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/owner-reject`, body),
  /** O dono marca (done) ou desmarca um item da conferência dele no card aprovado (`Task.ownerChecks`). */
  ownerCheckTask: (projectId: string, taskId: string, item: string, done: boolean) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/owner-check`, { item, done }),
  /** Reabrir a cancelada: volta para "a fazer", fora da fila. */
  reopenTask: (projectId: string, taskId: string) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/reopen`),
  /** O que fazer com `taskId` (a que espera) agora que `blockerId` foi cancelada: liberar, cancelar junto ou continuar esperando. */
  taskBlocker: (projectId: string, taskId: string, blockerId: string, action: DepChoice) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/blocker`, { blockerId, action }),
  /** Responder a dúvida escalada da tarefa. A mesma rota do gestor; do navegador pareado a resposta vale como sua e chega ao funcionário. */
  answerTaskQuestion: (projectId: string, taskId: string, body: AnswerBody) =>
    post<{ ok: boolean; task: Task | null }>(`/api/projects/${projectId}/tasks/${taskId}/answer`, body),
  /** Reenviar o ajuste guardado que não chegou (item `stuck` com `resend`): zera as falhas e tenta já. Só do navegador pareado (403); 409 se encerrada ou sem ajuste guardado. */
  resendHeld: (projectId: string, taskId: string) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/resend-held`),
  /** "Continuar" do aviso do teto de minutos do turno: retoma a tarefa parada (Aguardar) na mesma conversa. Só do navegador pareado (403); 409 com o motivo se não está parada por minutos ou as `TURN_CONTINUE_MAX` continuações acabaram. */
  continueCapped: (projectId: string, taskId: string) => post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/continue`),
  /** Excluir a mensagem guardada `heldId` (o id do item `h:<heldId>` do chat). Só do navegador pareado (403); 409 se já foi enviada, já foi excluída ou é resposta a uma dúvida. */
  discardHeld: (projectId: string, taskId: string, heldId: string) =>
    post<Task | null>(`/api/projects/${projectId}/tasks/${taskId}/held/${heldId}/discard`),
  /** Decidir o follow-up de uma tarefa: virou card (`cardId` opcional) ou descartado (`reason` opcional). Só você pela tela; decidido uma vez, 409 (ver `TaskService.resolveFollowUp`). */
  resolveFollowUp: (projectId: string, taskId: string, followUpId: string, body: FollowUpDecision) =>
    post<FollowUpResult | null>(`/api/projects/${projectId}/tasks/${taskId}/followup/${followUpId}/resolve`, body),
  /**
   * Criar o card do follow-up em um passo: a tarefa nova (em Aguardar, com o responsável, o título e a descrição do corpo) e o follow-up já resolvido, gravados juntos. Só você pela tela;
   * sem `title`/`description` o servidor usa os do follow-up; 409 se já foi decidido por outro caminho (ver `TaskService.createFollowUpCard`).
   */
  createFollowUpCard: (projectId: string, taskId: string, followUpId: string, body: CardBody) =>
    post<FollowUpCardResult | null>(`/api/projects/${projectId}/tasks/${taskId}/followup/${followUpId}/card`, body),
  saveRoutines: (projectId: string, staffId: string, routines: Routine[]) =>
    post<StaffProfile>(`/api/projects/${projectId}/staff/${staffId}/routines`, { routines }),
  runRoutine: (projectId: string, staffId: string, routineId: string) =>
    post<{ ok: boolean; text: string } | null>(`/api/projects/${projectId}/staff/${staffId}/routines/${routineId}/run`),
  /** Cria (sem `id`) ou troca (com o `id`) UMA rotina do funcionário; devolve como a tela de agendamentos a vê. Só pelo navegador pareado. */
  saveRoutine: (projectId: string, staffId: string, routine: RoutineInput) =>
    post<{ routine: RoutineSchedule }>(`/api/projects/${projectId}/staff/${staffId}/routines/save`, { routine }),
  setRoutineEnabled: (projectId: string, staffId: string, routineId: string, enabled: boolean) =>
    post<{ routine: RoutineSchedule }>(`/api/projects/${projectId}/staff/${staffId}/routines/${routineId}/enabled`, { enabled }),
  deleteRoutine: (projectId: string, staffId: string, routineId: string) =>
    post<{ ok: boolean }>(`/api/projects/${projectId}/staff/${staffId}/routines/${routineId}/delete`),
  chatInterrupt: (sessionId: string) => post<{ ok: boolean }>(`/api/chat/${sessionId}/interrupt`),
  /**
   * Fecha o processo da conversa (a sessão fica no disco). Parada fecha; trabalhando recusa (409 `working`) sem `confirm`; efeito incerto recusa mesmo
   * confirmado (409 `uncertain`, com `action` em `ApiError.details`). `closed: false` = não havia processo aberto.
   */
  chatClose: (sessionId: string, confirm = false) => post<ChatCloseResult>(`/api/chat/${sessionId}/close`, confirm ? { confirm: true } : {}),
  /** O que é da pessoa (nome, cargo, missão…) vai sempre às cópias ligadas; `copiesUpdated` = quantas mudaram. */
  updateStaff: (projectId: string, staffId: string, input: StaffInput) =>
    post<StaffProfile & { copiesUpdated?: number }>(`/api/projects/${projectId}/staff/${staffId}`, input),
  /** Liga ou desliga "Pode publicar pelo terminal" da ficha (`canPublish`). Só pelo navegador pareado; vale na próxima conversa dele. */
  setStaffPublish: (projectId: string, staffId: string, enabled: boolean) =>
    post<StaffProfile>(`/api/projects/${projectId}/staff/${staffId}/publish`, { enabled }),
  /** Garante o `personId` da ficha (o servidor gera se faltar): a memória pessoal é da pessoa. */
  personOf: (projectId: string, staffId: string) => post<{ personId: string }>(`/api/projects/${projectId}/staff/${staffId}/person`),
  personMemory: (personId: string) => get<PersonMemory>(`/api/people/${personId}/memory`),
  /** As sugestões de limpeza da memória da ficha e da pessoal (só leitura; o servidor calcula a cada pedido). */
  memoryReview: (projectId: string, staffId: string) => get<{ sugestoes: MemorySuggestion[] }>(`/api/projects/${projectId}/staff/${staffId}/memory-review`),
  savePersonMemory: (personId: string, text: string) => put<PersonMemory>(`/api/people/${personId}/memory`, { text }),
  staffVersions: (projectId: string, staffId: string) =>
    get<Array<{ version: string; name: string; role: string; updatedAt: string }>>(`/api/projects/${projectId}/staff/${staffId}/versions`),
  restoreStaff: (projectId: string, staffId: string, version: string) =>
    post<StaffProfile>(`/api/projects/${projectId}/staff/${staffId}/restore`, { version }),
  addManager: (projectId: string, staffId: string, managerId: string) =>
    post<StaffProfile>(`/api/projects/${projectId}/staff/${staffId}/managers`, { managerId }),
  removeManager: (projectId: string, staffId: string, managerId: string) =>
    post<StaffProfile>(`/api/projects/${projectId}/staff/${staffId}/managers/remove`, { managerId }),
  saveProjectImage: (projectId: string, dataUrl: string | null) =>
    post<{ image: string | null }>(`/api/projects/${projectId}/image`, { dataUrl }),
  /** Guia do projeto (SPEC.md na raiz): a equipe lê em caso de dúvida. */
  projectGuide: (projectId: string) => get<ProjectGuide>(`/api/projects/${projectId}/guide`),
  /** Cria o SPEC.md a partir do modelo; 409 se já existe. */
  createProjectGuide: (projectId: string) => post<ProjectGuide>(`/api/projects/${projectId}/guide`),
  /**
   * Abre uma conversa nova do funcionário com o pedido do guia (testar, divergências ou rascunho); 400 se não vale agora.
   * `drift` sem mudança desde a última conferência não abre nada: `{ skipped: true, reason }`, sem `sessionId`.
   */
  runProjectGuide: (projectId: string, action: GuideAction, staffId: string) =>
    post<GuideRun>(`/api/projects/${projectId}/guide/run`, { action, staffId }),
  /**
   * Gera a vitrine num gerador oculto do servidor (sem funcionário nem conversa): `{ started }` e o andamento sai em
   * `showcaseStatus`. Recusa com o texto do servidor: 409 (já gerando), 429 (limite de uso), 503 (sem recursos/reiniciando).
   */
  runShowcase: (projectId: string) => post<ShowcaseRun>(`/api/projects/${projectId}/guide/run`, { action: 'showcase' }),
  /** Andamento da geração da vitrine; fica em memória do servidor (depois de reiniciar volta a `idle`). */
  showcaseStatus: (projectId: string) => get<ShowcaseStatus>(`/api/projects/${projectId}/showcase/status`),
  /** A vitrine em HTML (abre em outra aba; o servidor serve com CSP sandbox). 404 se ainda não existe. */
  showcaseUrl: (projectId: string) => `/api/projects/${projectId}/showcase`,
  /** Guias além do SPEC (ADR, Arquitetura, Design system): ligado/desligado, caminho e se existe no projeto. */
  docGuides: (projectId: string) => get<{ guides: DocGuide[] }>(`/api/projects/${projectId}/guides`),
  /** Grava só o que veio (`path: null` volta ao padrão); devolve todos. 400 com o motivo em português se o caminho não vale. */
  saveDocGuides: (projectId: string, patch: DocGuidesPatch) => post<{ guides: DocGuide[] }>(`/api/projects/${projectId}/guides`, patch),
  /** Execução local por projeto: ligada, a lista de comandos proibidos, a padrão e o aviso do Codex. Grava só o que veio (`commands` = a lista inteira). */
  localExec: (projectId: string) => get<{ localExec: LocalExecView }>(`/api/projects/${projectId}/local-exec`),
  saveLocalExec: (projectId: string, patch: { enabled?: boolean; commands?: string[] }) =>
    post<{ localExec: LocalExecView }>(`/api/projects/${projectId}/local-exec`, patch),
  /** Staging remoto do projeto (a leitura também é POST: só a página do Claudio’s Club). `null` = sem staging. */
  staging: (projectId: string) => post<{ staging: StagingView | null }>(`/api/projects/${projectId}/staging/list`),
  saveStaging: (projectId: string, body: StagingView) => post<{ staging: StagingView }>(`/api/projects/${projectId}/staging`, body),
  removeStaging: (projectId: string) => post<{ ok: boolean }>(`/api/projects/${projectId}/staging/delete`),
  accountRules: () => get<{ path: string; text: string | null }>('/api/account/rules'),
  saveAccountRules: (text: string) => post<{ path: string; text: string | null }>('/api/account/rules', { text }),
};

/**
 * Guia do projeto. `ignored` = está no .gitignore (só conta com `isGit`).
 * `lastCheck`/`changedSince`: última conferência com o código e quantos arquivos mudaram desde ela (ausentes sem base).
 */
export type DocGuideId = 'adr' | 'arquitetura' | 'design';

export interface DocGuide {
  id: DocGuideId;
  label: string;
  on: boolean;
  path: string;
  defaultPath: string;
  exists: boolean;
  /** Cargos que recebem o guia; null = todos. */
  roles: string[] | null;
}

export type DocGuidesPatch = Partial<Record<DocGuideId, { on?: boolean; path?: string | null }>>;

/** `GET /api/projects/:id/local-exec`: a política de execução local (ver server/localExecPolicy.ts). */
export interface LocalExecView {
  enabled: boolean;
  commands: string[];
  defaults: string[];
  /** Aviso (não erro) de que no Codex a regra é só instrução; null quando não vale. */
  codexWarning: string | null;
}
export type { StagingView } from './office/remoteRules';

export interface ProjectGuide {
  path: string;
  exists: boolean;
  isGit: boolean;
  ignored: boolean;
  lastCheck?: { sha: string; at: string };
  changedSince?: number;
  /** Vitrine (VITRINE.html na raiz); ausente em servidor sem a função. */
  showcase?: { path: string; exists: boolean; lastCheck?: { sha: string; at: string } };
  /** .gitignore da raiz (ausente em servidor sem a função): o aviso do guia só o abre se `exists`. */
  gitignore?: { path: string; exists: boolean };
}

/** Resposta do pedido ao guia: a conversa aberta, ou nada aberto (`skipped`) com o motivo em texto. */
export type GuideRun = { sessionId: string; staffId: string } | { skipped: true; reason: string };

/** Pedido da vitrine: gerando em segundo plano (`started`), ou nada a fazer (`skipped`, sem mudanças desde a última) com o motivo. */
export type ShowcaseRun = { started: true } | { skipped: true; reason: string };

/** Andamento da geração da vitrine. `error` só em `failed` (texto do servidor); `costUsd` ausente se o motor não informou. */
export interface ShowcaseStatus {
  state: 'idle' | 'running' | 'done' | 'failed';
  startedAt?: string;
  finishedAt?: string;
  error?: string;
  costUsd?: number;
}

/** Item da árvore de arquivos do projeto; `path` relativo à raiz, com "/". `locked` = segredo: listado, mas o Club não mostra o conteúdo; abre fora dele (`filesApi.openEditor`). */
export interface FileEntry {
  name: string;
  path: string;
  type: 'dir' | 'file';
  size?: number;
  locked?: boolean;
}

export interface FileContent {
  path: string;
  content: string;
  mtimeMs: number;
  size: number;
}

/** Erro dos arquivos com o status HTTP (403, 404, 409, 413, 415…); no 409, o `mtimeMs` do disco; `code` = o do servidor (ex.: needs-pairing). */
export class FileApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly mtimeMs: number | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
  }
}

async function filesFetch<T>(url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res =
      body === undefined
        ? await fetch(url)
        : await asWrite(() => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', 'x-myco': '1' }, body: JSON.stringify(body) }));
  } catch (err) {
    if (err instanceof TypeError) throw offlineError();
    throw err;
  }
  const data = (await res.json().catch(() => ({}))) as T & { error?: string; code?: string; mtimeMs?: number };
  if (body !== undefined) pairingSignal(url, res.ok, data);
  if (!res.ok) {
    throw new FileApiError(errorMessage(data, `${url}: ${res.status}`), res.status, typeof data.mtimeMs === 'number' ? data.mtimeMs : null, data.code ?? null);
  }
  return data;
}

/** Arquivos do projeto (ler, editar, criar e apagar; sem renomear). */
export const filesApi = {
  tree: (projectId: string, path: string) =>
    filesFetch<{ entries: FileEntry[] }>(`/api/projects/${projectId}/files/tree?path=${encodeURIComponent(path)}`),
  read: (projectId: string, path: string) => filesFetch<FileContent>(`/api/projects/${projectId}/files/read?path=${encodeURIComponent(path)}`),
  /**
   * Abre um arquivo de SEGREDO no editor de texto do computador onde o Club roda (o conteúdo não passa pelo Club nem por aqui; a resposta traz só o caminho e
   * qual editor abriu). Só o navegador pareado; arquivo comum é 403 `not-secret`. Recusas: 409 `no-display`/`no-editor`/`changed`, 404, 502 `open-failed`.
   */
  openEditor: (projectId: string, path: string) =>
    filesFetch<{ opened: true; path: string; editor: 'notepad' | 'textedit' | 'custom' }>(`/api/projects/${projectId}/files/open-editor`, { path }),
  /**
   * Abre um terminal do computador onde o Club roda, na pasta do projeto (a pasta vem do cadastro; o pedido não leva nada). Só o navegador pareado.
   * Recusas: 409 `no-display`/`no-terminal`/`folder-missing`, 403, 404.
   */
  openTerminal: (projectId: string) => filesFetch<{ opened: true }>(`/api/projects/${projectId}/open-terminal`, {}),
  /** Extensões de imagem que a aba mostra no lugar do editor (as mesmas do servidor). */
  isImage: (path: string) => /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path),
  imageUrl: (projectId: string, path: string, v: number) => `/api/projects/${projectId}/files/image?path=${encodeURIComponent(path)}&v=${v}`,
  /** `baseMtimeMs` = versão carregada; se o disco mudou, o servidor responde 409 e não grava. */
  write: (projectId: string, path: string, content: string, baseMtimeMs: number) =>
    filesFetch<{ mtimeMs: number }>(`/api/projects/${projectId}/files/write`, { path, content, baseMtimeMs }),
  /** Arquivo vazio ou pasta nova; nunca sobrescreve (409 se já existe). */
  create: (projectId: string, path: string, kind: 'file' | 'dir') =>
    filesFetch<{ path: string }>(`/api/projects/${projectId}/files/create`, { path, kind }),
  /** Apaga de vez (sem lixeira) arquivo ou pasta com tudo dentro; `removed` = quantos itens saíram. */
  remove: (projectId: string, path: string) =>
    filesFetch<{ path: string; removed: number }>(`/api/projects/${projectId}/files/delete`, { path }),
};

/** Uma variável do .env como a lista a mostra: só o nome e o estado, nunca o valor. `line` e `state` são os da última ocorrência (a que vale). */
export interface EnvVarInfo {
  name: string;
  line: number;
  state: 'definida' | 'vazia';
  ocorrencias: number;
}

/**
 * Cofre do .env: listar (só nomes), revelar UMA variável por chamada e gravar UMA por chamada. O arquivo inteiro nunca vem para a tela, e o valor revelado
 * só vive no estado do componente que o mostra. Só o navegador pareado. Erros com o status (403, 404, 409 = o arquivo mudou, 413, 415, 422).
 */
export const envApi = {
  list: (projectId: string, path: string) =>
    filesFetch<{ path: string; mtimeMs: number; vars: EnvVarInfo[] }>(`/api/projects/${projectId}/files/env?path=${encodeURIComponent(path)}`),
  reveal: (projectId: string, path: string, name: string) =>
    filesFetch<{ name: string; value: string }>(`/api/projects/${projectId}/files/env/reveal`, { path, name }),
  /** `baseMtimeMs` = a versão da lista; se o disco mudou, o servidor responde 409 e não grava. */
  set: (projectId: string, path: string, name: string, value: string, baseMtimeMs: number) =>
    filesFetch<{ mtimeMs: number }>(`/api/projects/${projectId}/files/env/write`, { path, name, op: 'set', value, baseMtimeMs }),
  remove: (projectId: string, path: string, name: string, baseMtimeMs: number) =>
    filesFetch<{ mtimeMs: number }>(`/api/projects/${projectId}/files/env/write`, { path, name, op: 'delete', baseMtimeMs }),
};

/** Anexos do projeto (`.myco/attachments/`): prints, docs e afins. Erros com o status (400, 403, 404, 413). */
export const attachmentsApi = {
  list: (projectId: string) =>
    filesFetch<{ attachments: ProjectAttachment[]; maxBytes: number }>(`/api/projects/${projectId}/attachments`),
  /** Raster (previewable) abre inline; o resto o servidor manda como download. `v` evita o cache depois de trocar. */
  fileUrl: (projectId: string, name: string, v: number) =>
    `/api/projects/${projectId}/attachments/file?name=${encodeURIComponent(name)}&v=${Math.round(v)}`,
  /** Corpo = os bytes do arquivo; o servidor nunca sobrescreve (nome repetido volta com " (2)"). */
  upload: async (projectId: string, file: Blob, name: string) => {
    const url = `/api/projects/${projectId}/attachments?name=${encodeURIComponent(name)}`;
    let res: Response;
    try {
      res = await asWrite(() =>
        fetch(url, {
          method: 'POST',
          headers: { 'content-type': 'application/octet-stream', 'x-myco': '1' },
          body: file,
        }),
      );
    } catch (err) {
      if (err instanceof TypeError) throw offlineError();
      throw err;
    }
    const data = (await res.json().catch(() => ({}))) as ProjectAttachmentUpload & { error?: string; code?: string };
    pairingSignal(url, res.ok, data);
    if (!res.ok) throw new FileApiError(errorMessage(data, `${name}: ${res.status}`), res.status, null, data.code ?? null);
    return data;
  },
  remove: (projectId: string, name: string) => filesFetch<{ ok: true }>(`/api/projects/${projectId}/attachments/delete`, { name }),
};
