import { randomBytes, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { keepCommandRoutines, RoutineCommandError } from '../routineCommandStore';
import type {
  AccountUsage,
  AnyConnection,
  BrowserStatus,
  ConsultStamp,
  EngineOverride,
  FtpConnection,
  FtpConnectionSaved,
  LaunchResult,
  McpServerInfo,
  Project,
  ProjectConnection,
  Routine,
  ServerInfo,
  StaffProfile,
  Task,
} from '../../shared/model';
import { PERSON_FIELDS } from '../../shared/person';
import type { VaultOptions } from '../secretVault';
import { isFtpConnection, listFtpServers, readFtpConnections, removeFtpConnection, saveFtpConnection, testFtpConnection, type FtpConnector } from './ftp';
import { projectStaging } from '../stagingPolicy';
import { keyFilesOf, listServers, readConnections, removeConnection, saveConnection, testConnection, writeStaffSshConfig } from './servers';

/** SSH completas e FTP com senha: o que dá para pôr numa ficha. */
async function allServers(projectPath: string, vault?: VaultOptions): Promise<ServerInfo[]> {
  return [...(await listServers(projectPath)), ...(await listFtpServers(projectPath, vault))];
}

/** Nomes de todas as conexões FTP do projeto, com ou sem senha: o Codex não aceita nenhuma na ficha (ver `codexProfileError`). */
async function ftpNames(projectPath: string, vault?: VaultOptions): Promise<string[]> {
  return (await readFtpConnections(projectPath, vault)).map((c) => c.name);
}
import type { ProjectLite, ToolAdapter } from '../adapters/types';
import { effectiveBrowser } from '../browser';
import { MYCO_HOME, readConfig, setArchived, workspaceOf } from '../config';
import { defaultLocations } from '../adapters/claude/paths';
import { convertSkills, isSkillRef, knownNamesOf, listSkillDirs, skillSourcesOf, type SkillSource } from '../skillAccess';
import { listRoles } from '../roles';
import { readUsage } from '../usage';
import { atMostAutonomy } from '../taskFallback';
import { projectBudgetHit, usageStopHit, UsageStopError } from '../usageStop';
import { isClosed, TEMP_IDLE_DAYS } from '../../shared/model';
import { sitesWithin } from '../../shared/browserSites';
import { BUILTIN_ROLES, type RoleTemplate } from '../../shared/roles';
import { codexModelOrNull, codexProfileArgs, sandboxOfAutonomy, type CodexSpawn } from '../chat/codexArgs';
import type { CodexEnvStatus } from '../codexEnv';
import { CapabilityError, type CodexCapability } from '../engineCapability';
import { AGENT_PRESETS, PLAYBOOK_AGENTS } from '../../shared/agentPresets';
import type { CodexModelsResult } from '../codexModels';
import { readCodexThread } from '../chat/codexProcess';
import { buildClaudeArgs, buildClaudeConsultArgs, capAutonomy } from './ficha';
import { mcpAccessOfInput, mergeMcpAccess } from './mcpAccess';
import { registeredClubPorts } from '../clubAddress';
import { greeting, prepareCodexRun, prepareConsultRun, prepareRun, publishOf, readableWorktrees, sessionCwd, writeFicha, type LaunchContext } from './launch';
import { attachThreadId, getRegisteredSession, recordSession, RegistryReadError, type NewRegisteredSession, type RegisteredSession } from '../sessionsRegistry';
import { codexRolloutExists } from '../adapters/codex/rollout';
import { ownsProject } from '../projectOwner';
import { ensureWorktree, worktreeFor, type Worktree } from './worktree';
// (`Worktree` também é o formato da worktree de card: `{ path, branch }`.)
import { convertMcps, duplicateMcpNames, isMcpRef } from '../mcpAccessRefs';
import { knownMcpNames, listMcpServers } from './mcp';
import { carrySeal, readSeal, sealIncomplete, sealViolation, writeSeal } from './seal';
import {
  archiveVersion,
  createProfile,
  ensureMemory,
  fichaFile,
  hasStaffFiles,
  listProjectStaff,
  listVersions,
  memoryDir,
  memoryFile,
  profileFile,
  readPortrait,
  readProfile,
  readVersion,
  removePortrait,
  replacePortrait,
  saveChatChoice,
  saveModelObsolete,
  fitModelObsolete,
  saveProfile,
  staffDir,
  StaffError,
  assertFallbackRules,
  assertProfileRules,
  StaffInputSchema,
  type StaffInputParsed,
  RoutinesSchema,
  knownRoleId,
  withProfileLock,
  writeAtomic,
} from './store';
import { buildTeamExport, planTeamImport, type TeamFile } from './teamExport';
import { applyProject, exportProject, planProject, ProjectConfigConflict, type ProjectDeps } from './projectConfig';
import { parseTemplateBody } from './teamTemplate';
import type { ProjectImportPreview, ProjectImportResult } from '../../shared/projectConfig';

/** Uma ficha na lista de todas as empresas (para copiar). Só estes campos: nada de memória, regras ou servidores. */
export interface StaffDirectoryPerson {
  projectId: string;
  projectName: string;
  staffId: string;
  name: string;
  role: string;
  mission: string;
  hasPortrait: boolean;
  updatedAt: string;
  /** Mesma pessoa em outras fichas (cópias): o id do grupo; null sem vínculo. */
  personId: string | null;
  /** Arquivado no quadro (mesma regra do quadro: `staff:<id>` no config). */
  archived: boolean;
  /** Gestores (ids de funcionários do mesmo projeto). Vazio = reporta a você. */
  reportsTo: string[];
}

/** Conflito com o estado atual (ex.: a conversa do funcionário está trabalhando): 409 na rota. */
export class StaffBusyError extends StaffError {}

/** Quem pede não pode (ex.: token de funcionário ligando a chave de publicar): 403 na rota. */
export class StaffForbiddenError extends StaffError {}

/** O projeto já tem funcionário: o modelo de equipe nunca soma a uma equipe que existe (dois orquestradores). 409 com `code` na rota. */
export class StaffTeamExistsError extends StaffBusyError {
  readonly code = 'team-exists';
  constructor() {
    super('este projeto já tem funcionários: o modelo de equipe só vale para um projeto sem equipe');
  }
}

/** A vez de aplicar modelo de equipe num projeto (a fila de `withProfileLock`, que só usa o caminho: nenhum arquivo com este nome é criado). */
const TEAM_TEMPLATE_LOCK = '_modelo-de-equipe';

/** Uma pessoa criada por um modelo de equipe, como a rota devolve. */
export interface TeamTemplateStaff {
  id: string;
  name: string;
  role: string;
  reportsTo: string[];
}

/** O que um cargo preenche na ficha quando o pedido não traz a chave. canHire, servidores e navegador seguem as regras do hire. */
const ROLE_FIELDS = ['role', 'mission', 'rules', 'doneWhen', 'model', 'effort', 'autonomy', 'playbook', 'worktree', 'skills'] as const;

/** Os campos da ficha que o cargo preenche (ROLE_FIELDS), no formato do pedido de contratação. */
function roleFieldsOf(role: RoleTemplate): Record<(typeof ROLE_FIELDS)[number], unknown> {
  return {
    role: role.role,
    mission: role.mission,
    rules: role.rules,
    doneWhen: role.doneWhen,
    model: role.model || null, // '' (padrão do Claude Code) não passa no schema: vira null
    effort: role.effort,
    autonomy: role.autonomy,
    playbook: role.playbook,
    worktree: role.worktree,
    // Skills Globais do cargo (nome sem escopo) entram marcadas como Globais; o pedido que traz `skills` ganha.
    skills: role.skills?.map((n) => `global:${n}`),
  };
}

/**
 * Com `roleId`, o cargo entra antes da validação: o que o pedido trouxe (inclusive null ou vazio) ganha do cargo.
 * Cargo que não existe é erro (não se contrata um cargo adivinhado).
 */
async function withRole(body: unknown): Promise<unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const raw = body as Record<string, unknown>;
  if (raw.roleId === undefined || raw.roleId === null) return body;
  const id = String(raw.roleId);
  const role = (await listRoles()).find((r) => r.id === id);
  if (!role) throw new StaffError(`cargo não encontrado: ${id}`);
  const fromRole = roleFieldsOf(role);
  const filled = Object.fromEntries(ROLE_FIELDS.filter((k) => !(k in raw) && fromRole[k] !== undefined).map((k) => [k, fromRole[k]]));
  return { ...filled, ...raw };
}

/** Tarefas abertas da ficha, sem `force`: 409 com `code` e a quantidade, para a tela pedir a segunda confirmação. */
export class StaffOpenTasksError extends StaffBusyError {
  readonly code = 'open-tasks';
  constructor(
    message: string,
    readonly openTasks: number,
  ) {
    super(message);
  }
}

const ID_TEXT = /^[A-Za-z0-9-]+$/;
const PORTRAIT_FILE = /^[a-z0-9-]+\.(png|jpg|webp)$/;
/** Leituras do registro de conversas antes de desistir na retomada (ver `registeredOf`). */
const REGISTRY_READ_TRIES = 3;

const CopyBody = z.object({
  fromProjectId: z.string().regex(/^[A-Za-z0-9-]+$/, 'projeto de origem inválido').max(200),
  staffId: z.string().regex(/^[A-Za-z0-9-]+$/, 'funcionário inválido').max(40),
  withMemory: z.boolean().default(false),
  // Gestores no projeto de destino (ids de funcionários de lá). Conferidos antes de criar qualquer coisa.
  reportsTo: z.array(z.string().regex(/^[A-Za-z0-9-]+$/, 'gestor inválido').max(40)).max(10).default([]),
});

const StaffRefBody = z.object({
  projectId: z.string().regex(ID_TEXT, 'projeto inválido').max(200),
  staffId: z.string().regex(ID_TEXT, 'funcionário inválido').max(40),
});
const LinkBody = z.object({ from: StaffRefBody, to: StaffRefBody });
const UnlinkBody = StaffRefBody;
/** Aceito por compatibilidade (clientes antigos mandam). A propagação às cópias é sempre; o valor não muda nada. */
const ApplyToCopiesBody = z.object({ applyToCopies: z.boolean().optional() });
/** Apagar com tarefas abertas: `force` deixa as tarefas sem responsável (confirmado na tela). Sem corpo = sem force. */
const DeleteStaffBody = z.object({ force: z.boolean().default(false) });
const engineOf = (p: Pick<StaffProfile, 'engine'>) => p.engine ?? 'claude';
/**
 * A lista que vale num salvamento que não traz a chave dela (`browserSites`, `sshWrite`): a do selo (ausente = nenhuma). Se o disco tem a mesma lista (só em
 * outra ordem), fica a do disco, para a ordem que o dono escreveu não mudar; `undefined` quando não há nenhum item.
 */
function sealedList(sealed: readonly string[] | undefined, disk: readonly string[] | undefined): string[] | undefined {
  const key = (l: readonly string[] | undefined) => [...new Set(l ?? [])].sort().join(',');
  if (key(sealed) === key(disk)) return disk?.length ? [...disk] : undefined;
  return sealed?.length ? [...sealed] : undefined;
}

/**
 * A ficha como a conversa do motor secundário a enxerga (ver `chatSpawn`). Claude no lugar de Codex roda fora da sandbox: sem
 * Chrome, MCPs, servidores nem contratar. A autonomia é `aceitar edições` (o padrão), ou o modo que a conversa já tinha
 * (`o.autonomy`), nunca acima de `aceitar edições` (sem sandbox, `auto` daria ao Claude mais do que o Codex tinha) nem da
 * ficha Codex: se ela é `manual`, fica a dela. Modo desconhecido já chega como `manual` (ver tasks.ts).
 */
function asEngine(profile: StaffProfile, o: EngineOverride): StaffProfile {
  const base: StaffProfile = { ...profile, engine: o.engine, model: o.model || null, effort: o.effort ?? null, ...(o.autonomy && { autonomy: o.autonomy }) };
  if (o.engine === 'claude' && profile.engine === 'codex') {
    const teto = profile.autonomy;
    const autonomy = teto === 'manual' ? teto : atMostAutonomy(atMostAutonomy(o.autonomy ?? 'acceptEdits', teto), 'acceptEdits');
    return { ...base, autonomy, browser: false, mcps: [], canHire: false, canRelease: false, canPublish: false, servers: [] };
  }
  return base;
}

/** `child` está dentro de `dir` (sem sair por `..` nem por outro caminho). */
function insideDir(dir: string, child: string): boolean {
  const root = path.resolve(dir) + path.sep;
  return path.resolve(child).startsWith(root);
}

export interface StaffServiceOptions {
  runDir: string;
  /**
   * Registro das conversas lançadas pelo Club (sessions-registry.json em MYCO_HOME; ver sessionsRegistry.ts). Sem ele, o lançamento
   * não grava nada (o `index.ts` liga o padrão; os testes não tocam na pasta do usuário).
   */
  sessionsFile?: string;
  claudeConfigFile: string;
  /** Endereço do Claudio’s Club para as conversas do Claude (http://127.0.0.1:<porta>), nos textos da ficha. */
  mycoUrl: string;
  /** O mesmo para quem roda no Codex: o endereço que a sandbox alcança (http://127.0.0.2:<porta>, ver server/callers.ts). Sem ele, o `mycoUrl`. */
  codexUrl?: string;
  /** Consumo 5h/7d (testes trocam). */
  readUsage?: () => Promise<AccountUsage>;
  /** Cria a worktree da ficha (testes trocam o git). */
  ensureWorktree?: (projectPath: string, staffId: string) => Promise<Worktree>;
  /** Os repos extras declarados pelo dono (server/projectRepos.ts): entram na política do myco-git da conversa. Ausente = nenhum. Não lança. */
  repos?: (projectId: string) => Promise<Array<{ id: string; path: string; origin: string }>>;
  /** A ficha foi editada ou restaurada (as conversas abertas dela precisam saber). */
  onChange?: (prev: StaffProfile, next: StaffProfile) => void;
  /** Custo dos últimos 7 dias do projeto e da conta toda, para o orçamento por projeto. */
  weekCost?: (projectId: string) => Promise<{ project: number; total: number }>;
  /** Abre uma conversa nova no Claudio’s Club e manda a mensagem (subfuncionário contratado pela API). */
  openChat?: (projectId: string, staffId: string, text: string) => Promise<string>;
  /** Alguma conversa deste funcionário, neste projeto, está trabalhando agora (outro projeto não conta). */
  isWorking?: (projectId: string, staffId: string) => boolean;
  /** Tarefas do quadro do projeto (o delete recusa se alguma aberta aponta para a ficha). Padrão: nenhuma. */
  tasksOf?: (projectId: string) => Promise<Pick<Task, 'staffId' | 'reviewerId' | 'status'>[]>;
  /** Com `force`, solta as tarefas abertas da ficha (sem responsável; ver TaskService.releaseStaff). Sem ele, `force` recusa. */
  releaseTasks?: (projectId: string, staffId: string) => Promise<number>;
  /** Arquivados (config → `staff:<id>`); os testes trocam para não mexer no config de verdade. */
  archive?: { has: (key: string) => Promise<boolean>; set: (key: string, archived: boolean) => Promise<void> };
  /** Pasta das skills Globais (padrão `~/.claude/skills`): a importação de equipe grava aqui (os testes trocam). */
  globalSkillsDir?: string;
  /** Extensão do Chrome instalada? (padrão server/browser.ts; os testes trocam). */
  browserStatus?: () => Promise<BrowserStatus | null>;
  /** Cofre das senhas de FTP (padrão ~/.myco/secrets; os testes trocam). */
  vault?: VaultOptions;
  /** Cliente FTP do teste de conexão (padrão basic-ftp; os testes trocam). */
  ftpConnect?: FtpConnector;
  /**
   * Catálogo de modelos do Codex da conta (o mesmo de GET /api/codex/models). Com ele, salvar uma ficha do Codex com modelo fora do
   * catálogo é recusado; catálogo indisponível (codex ausente ou falha): aceita e registra um aviso. Sem ele, não confere.
   */
  codexCatalog?: () => Promise<CodexModelsResult>;
  /** O Codex está ligado nas configurações (`codexReview`, o "usar o Codex")? Padrão: lê o config. Desligado, a conversa de quem roda no Codex não abre. */
  codexEnabled?: () => Promise<boolean>;
  /**
   * Confere o `codex` instalado (versão mínima 0.156.1 e `network_proxy`, ver server/codexEnv.ts). Com erro, a conversa de quem roda no Codex
   * não abre e a mensagem diz como atualizar. Sem esta função, não confere.
   */
  codexEnv?: () => Promise<CodexEnvStatus>;
  /**
   * Confere a sandbox e os agents do Codex antes de uma troca de motor (ver `assertOverrideRunnable`). Sem ela, a troca só confere o que já conferia.
   */
  codexCapability?: CodexCapability;
  /**
   * Uma ficha do Codex foi contratada ou salva: o index.ts faz a checagem prévia da política de senha do Windows (ver CodexPasswordPolicy.check) para o aviso chegar antes da primeira conversa.
   * Não espera e não derruba o salvar. Sem ele, nada é conferido.
   */
  onCodexProfile?: () => void;
  /** Os projetos que o dono liberou este funcionário a consultar (server/consult/), para a seção Consulta da ficha. Sem ele (ou vazio), a ficha não tem a seção. */
  consultTargets?: (projectId: string, staffId: string) => Promise<Array<{ projectId: string; projectName: string }>>;
  /** Aviso no log do servidor (padrão console.warn). */
  log?: (line: string) => void;
}

const configArchive = {
  has: async (key: string) => (await readConfig()).archived.sessions.includes(key),
  set: async (key: string, archived: boolean) => void (await setArchived({ kind: 'session', id: key, archived })),
};

/** Contratação e expediente dos funcionários (sessões com ficha). */
export class StaffService {
  constructor(
    private readonly adapter: ToolAdapter,
    private readonly opts: StaffServiceOptions,
  ) {}

  async listAll(projects: ProjectLite[]): Promise<StaffProfile[]> {
    const lists = await Promise.all(projects.filter((p) => p.exists).map((p) => listProjectStaff(p.path, p.id)));
    return lists.flat();
  }

  async listServers(projectId: string): Promise<ServerInfo[] | null> {
    const project = await this.project(projectId);
    return project ? allServers(project.path, this.opts.vault) : null;
  }

  // ---- conexões SSH e FTP do projeto (só pelo Claudio’s Club: as rotas recusam pedido de funcionário) ----

  async listConnections(projectId: string): Promise<AnyConnection[] | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    return [...(await readConnections(project.path)), ...(await readFtpConnections(project.path, this.opts.vault))];
  }

  /** SSH. `originalName` no corpo: a conexão editada (renomear mantém o acesso de quem já tinha). */
  async saveConnection(projectId: string, body: unknown): Promise<ProjectConnection | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    const original = (body as { originalName?: unknown } | null)?.originalName;
    const originalName = typeof original === 'string' && original ? original : undefined;
    const wanted = (body as { name?: unknown } | null)?.name;
    // O nome é a referência na ficha: não repete entre SSH e FTP (nem só nas maiúsculas).
    if (typeof wanted === 'string' && (await readFtpConnections(project.path, this.opts.vault)).some((c) => c.name.toLowerCase() === wanted.trim().toLowerCase())) {
      throw new StaffError(`já existe uma conexão FTP ${wanted.trim()}`);
    }
    const saved = await saveConnection(project.path, body, originalName);
    if (originalName && originalName !== saved.name) {
      await this.renameInFichas(project, originalName, saved.name);
      await projectStaging.renameConnection(projectId, originalName, saved.name);
    }
    return saved;
  }

  /** FTP: criar ou editar (senha ausente na edição = mantém a do cofre). Nunca devolve a senha. */
  async saveFtpConnection(projectId: string, body: unknown): Promise<FtpConnectionSaved | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    const original = (body as { originalName?: unknown } | null)?.originalName;
    const saved = await saveFtpConnection(project.path, body, this.opts.vault);
    if (typeof original === 'string' && original && original !== saved.name) await this.renameInFichas(project, original, saved.name);
    return saved;
  }

  /** Renomear leva o acesso de quem já tinha (a ficha guarda o nome) e refaz o ssh_config dessas pessoas. */
  private async renameInFichas(project: Project, from: string, to: string): Promise<void> {
    for (const s of await listProjectStaff(project.path, project.id)) {
      if (!s.servers.includes(from)) continue;
      const servers = s.servers.map((n) => (n === from ? to : n));
      const sshWrite = (s.sshWrite ?? []).map((n) => (n === from ? to : n));
      const next = { ...s, servers, sshWrite, updatedAt: new Date().toISOString() };
      await saveProfile(project.path, next);
      await carrySeal(this.opts.runDir, project.path, s, next); // a ficha do Codex que tinha esta conexão segue batendo com o selo (só se já batia)
      await writeStaffSshConfig(project.path, s.id, servers);
    }
  }

  async removeConnection(projectId: string, name: string): Promise<boolean | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    if (await isFtpConnection(project.path, name)) return removeFtpConnection(project.path, name, this.opts.vault);
    return removeConnection(project.path, name);
  }

  async testConnection(projectId: string, name: string): Promise<{ ok: boolean; message: string } | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    if (await isFtpConnection(project.path, name)) return testFtpConnection(project.path, name, { vault: this.opts.vault, connect: this.opts.ftpConnect });
    return testConnection(project.path, name);
  }

  async listMcp(projectId: string): Promise<McpServerInfo[] | null> {
    const project = await this.project(projectId);
    return project ? listMcpServers(project.path, this.opts.claudeConfigFile) : null;
  }

  /**
   * Contrata. Pelo navegador (`fromBrowser`), qualquer ficha. Sem origem de navegador (um
   * funcionário chamando a API), só com `reportsTo` apontando para quem pode contratar, e com
   * autonomia limitada à do gestor. Se algum gestor roda no Codex, o contratado nasce no Codex (`engine: 'codex'`, sem servidores
   * nem Chrome, autonomia no teto dele). Pedindo `engine: "claude"`, nasce Claude mas travado: autonomia `manual` (tudo passa pela
   * aprovação do usuário), sem Chrome, MCPs, servidores nem `canHire`, e selado (ver seal.ts) para não subir a própria autonomia.
   *
   * `caller`: quem chama, pelo token da conversa (ver callers.ts). Com ele, o gestor é quem chama e o `reportsTo` do pedido é descartado: quem
   * declara um gestor que não é ele não contrata em nome dele. Chamando uma conversa do Codex, valem as regras de gestor Codex mesmo que a
   * ficha dele tenha mudado de motor desde que a conversa abriu.
   */
  async hire(
    projectId: string,
    body: unknown,
    fromBrowser: boolean,
    caller?: { staffId: string | null; engine: 'claude' | 'codex' } | null,
  ): Promise<{ profile: StaffProfile; launch: LaunchResult | null } | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    // Pedido sem a chave `mcps` nasce sem MCP (o default do schema é null = todos, só para fichas antigas).
    const bodyHasMcps = !!body && typeof body === 'object' && 'mcps' in body;
    const parsed = StaffInputSchema.safeParse(await withRole(body));
    if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'ficha inválida');
    const input = parsed.data;
    input.skills = await this.skillRefsOf(project, input.skills);
    input.mcps = await this.mcpRefsOf(project, input.mcps);
    if (!bodyHasMcps) input.mcps = [];
    // Ficha nova sem `engine` é do Claude: o secundário não pode ser o mesmo motor, e servidor não vai ao secundário Codex.
    // FTP não vai ao Codex (o projeto diz quais são as conexões FTP).
    const ftpServers = await ftpNames(project.path, this.opts.vault);
    assertProfileRules({ ...input, sshWrite: input.sshWrite ?? [] }, ftpServers);
    assertFallbackRules({ engine: input.engine, servers: input.servers, fallback: input.fallback, ftpServers });

    if (!fromBrowser && caller) {
      if (!caller.staffId) throw new StaffError('só um funcionário (com ficha) contrata pela API');
      input.reportsTo = [caller.staffId];
    }
    const managers = await this.managers(project.path, input.reportsTo);
    const hirer = fromBrowser ? undefined : managers.find((m) => m.canHire);
    let lockedClaude = false; // Claude contratado por gestor no Codex: nasce selado (ver seal.ts)
    if (!fromBrowser) {
      if (!hirer) throw new StaffError('só um funcionário com permissão de contratar pode contratar pela API');
      // Gestor cuja ficha foi mexida fora do Claudio’s Club (um Codex que se rebaixou): não contrata (ver seal.ts).
      for (const m of managers) await this.guardSeal(project, m);
      input.autonomy = capAutonomy(input.autonomy, hirer.autonomy);
      input.canHire = false; // subfuncionário contratado por outro não contrata em cascata
      input.canRelease = false; // nem liga a pausa de versão: essa permissão é só sua, pela tela
      delete input.canPublish; // nem publica pelo terminal: idem
      input.servers = input.servers.filter((s) => hirer.servers.includes(s)); // nem acessa servidor que o gestor não acessa
      input.browser = input.browser && hirer.browser; // nem usa o navegador se o gestor não usa
      // Nem abre no navegador um site que o gestor não pode abrir: cada entrada pedida tem que caber dentro de uma do gestor (e sem lista dele, nenhuma).
      if (input.browserSites) input.browserSites = sitesWithin(input.browserSites, hirer.browserSites ?? []);
      if (hirer.mcps !== null) {
        // Nem MCP que o gestor não usa (se o gestor tem todos, `null`, o pedido vale como veio).
        const allowed = (await this.mcpRefsOf(project, hirer.mcps)) ?? [];
        input.mcps = (input.mcps ?? allowed).filter((n) => allowed.includes(n));
      }
      // Quem tem gestor no Codex nasce no Codex (o padrão), com a autonomia dele no máximo e sem servidores nem Chrome. Pedindo
      // `engine: "claude"` (que roda fora da sandbox) nasce Claude travado: `manual`, sem Chrome, MCPs, servidores nem canHire.
      const codexManagers = managers.filter((m) => m.engine === 'codex');
      if (codexManagers.length || caller?.engine === 'codex') {
        input.servers = [];
        input.browser = false;
        input.browserSites = undefined; // sem navegador, sem sites
        if (input.engine === 'claude') {
          lockedClaude = true;
          input.autonomy = 'manual';
          input.mcps = [];
          input.canHire = false;
        } else {
          input.engine = 'codex';
          input.model = codexModelOrNull(input.model);
          for (const m of codexManagers) input.autonomy = capAutonomy(input.autonomy, m.autonomy);
          // O motor foi forçado a Codex: o secundário tem de ser outro motor, e o Codex não leva servidor (de novo, agora com o motor certo).
          assertFallbackRules({ engine: input.engine, servers: input.servers, fallback: input.fallback, ftpServers });
        }
      }
    }
    // A escrita SSH só vale para conexão que ficou na ficha (os filtros acima podem ter tirado servidores).
    input.sshWrite = (input.sshWrite ?? []).filter((n) => input.servers.includes(n));
    // Os sites do navegador só valem no Codex (com o motor já decidido): na ficha de outro motor não ficam.
    if (input.engine !== 'codex') input.browserSites = undefined;
    // Acesso por MCP: a tela antiga (legado) vira mcpAccess; contratado por outro, nunca mais solto que o gestor (o pedido não afrouxa).
    input.mcpAccess = mcpAccessOfInput(input);
    if (hirer) input.mcpAccess = mergeMcpAccess(input.mcpAccess, hirer.mcpAccess);
    // Contratado pela API: a escrita SSH do subordinado é no máximo a do gestor que contratou (o pedido não amplia).
    if (hirer) input.sshWrite = input.sshWrite.filter((n) => (hirer.sshWrite ?? []).includes(n));
    await this.checkCodexModel(input.engine, input.model);

    // Funcionário criado fora do Claudio’s Club: a sessão existente passa a ser dele, sem abrir outra.
    if (input.adoptSessionId) {
      if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
      const sessionId = input.adoptSessionId;
      // Adotar é de qualquer data: a sessão antiga também entra (includeOld).
      const session = ((await this.adapter.getProjectSessions(project.id, { includeOld: true })) ?? []).find((s) => s.id === sessionId);
      if (!session) throw new StaffError('sessão não encontrada neste projeto');
      const owner = (await listProjectStaff(project.path, project.id)).find((s) => s.sessions.some((x) => x.id === sessionId));
      if (owner) throw new StaffError(`essa sessão já é de ${owner.name}`);
      const sessions = [{ id: sessionId, startedAt: session.startedAt ?? session.updatedAt }];
      const profile = await createProfile(project.path, project.id, input, new Date(), sessions);
      await this.seal(project, profile, lockedClaude);
      await writeFicha(profile, await this.context(project, profile));
      this.noteCodexProfile(profile);
      return { profile, launch: null };
    }

    // A trava vale também para quem contrata pela API (sem como confirmar, só recusa).
    if (input.launch && !(fromBrowser && input.force)) await this.checkUsage(project.id, { engine: input.engine });
    let profile = await createProfile(project.path, project.id, input);
    await this.seal(project, profile, lockedClaude);
    this.noteCodexProfile(profile);
    if (hirer) {
      // Contratado por outro funcionário: temporário, com quem contratou (ver end/sweepTemporaries).
      profile = { ...profile, hiredBy: hirer.id, temporary: true };
      await saveProfile(project.path, profile);
    }
    if (!input.launch || !this.opts.openChat) {
      // Sem sessão ainda, mas a ficha e a memória já ficam no projeto para conferir.
      await writeFicha(profile, await this.context(project, profile));
      return { profile, launch: null };
    }
    // A sessão abre numa conversa do Claudio’s Club, nunca num terminal (pelo navegador ou pela API): fica à
    // vista no quadro, na fila de tarefas e na caixa "precisa de mim".
    try {
      const sessionId = await this.opts.openChat(project.id, profile.id, greeting(profile));
      const opened = (await readProfile(project.path, profile.id)) ?? profile;
      return { profile: opened, launch: { ok: true, sessionId, command: '', error: null } };
    } catch (err) {
      // Contratado, mas a conversa não começou (ex.: a worktree pedida não pôde ser criada).
      await writeFicha(profile, await this.context(project, profile));
      return { profile, launch: { ok: false, sessionId: null, command: '', error: err instanceof Error ? err.message : String(err) } };
    }
  }

  /**
   * Fichas de todos os projetos do quadro. Arquivado não sai da lista (a regra é mostrar todos com fichas; só sai se for
   * excluído numa ação explícita). Ficam de fora só os worktrees (repetiriam a ficha da pasta principal), os que não
   * existem e as pastas que não dá para ler. Uma pasta ruim não derruba as demais.
   */
  async directory(): Promise<{ people: StaffDirectoryPerson[] }> {
    const projects = await this.adapter.listProjects();
    const people: StaffDirectoryPerson[] = [];
    for (const project of projects) {
      if (!project.exists || project.worktreeOf) continue;
      const staff = await listProjectStaff(project.path, project.id).catch(() => []);
      for (const s of staff) {
        people.push({
          projectId: project.id,
          projectName: project.name,
          staffId: s.id,
          name: s.name,
          role: s.role,
          mission: s.mission,
          hasPortrait: !!s.portrait,
          updatedAt: s.updatedAt,
          personId: s.personId ?? null,
          archived: await this.archive.has(`staff:${s.id}`),
          reportsTo: s.reportsTo,
        });
      }
    }
    return { people };
  }

  /**
   * Copia a ficha de outro projeto para este (só pelo Claudio’s Club). Vem o que é da pessoa: nome, cargo, missão, regras,
   * autonomia, modelo e esforço, agents, skills, MCPs, conhecimento, navegador, worktree e o retrato (cópia do arquivo).
   * Não vem o que é do projeto de origem: vínculos (reportsTo), servidores, conversas (sessions), última escolha do chat,
   * rotinas, histórico de versões, situação de temporário (hiredBy, temporary, ended) e a primeira tarefa (é do trabalho
   * de lá). Sem conversa aberta. `withMemory`: a memória de origem entra com uma linha de procedência no topo.
   */
  async copyFrom(projectId: string, body: unknown, fromBrowser: boolean): Promise<{ profile: StaffProfile } | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const parsed = CopyBody.safeParse(body);
    if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'pedido inválido');
    const { fromProjectId, staffId, withMemory, reportsTo } = parsed.data;
    if (fromProjectId === projectId) throw new StaffError('a origem é este mesmo projeto');
    const target = await this.project(projectId);
    const source = await this.project(fromProjectId);
    const src = source ? await readProfile(source.path, staffId) : null;
    if (!target || !source || !src) return null;
    await this.guardSeal(source, src); // não leva para a cópia uma ficha do Codex mexida por fora
    // Mesma checagem de `hire`: cada gestor tem que ser funcionário deste projeto (senão lança e nada é criado).
    await this.managers(target.path, reportsTo);

    // Mesma pessoa: a cópia herda o vínculo da origem (ou a origem ganha um agora, e a cópia entra no grupo).
    const personId = await this.ensurePersonId(source.path, src);
    const portrait = await readPortrait(source.path, src);
    const input: StaffInputParsed = {
      name: src.name,
      role: src.role,
      reportsTo,
      mission: src.mission,
      firstTask: '',
      autonomy: src.autonomy,
      agents: src.agents,
      skills: await this.skillRefsOf(target, src.skills),
      mcps: (await this.mcpRefsOf(target, src.mcps)) ?? [], // "todos" da origem não são os MCPs deste projeto; a lista explícita segue
      // O acesso aos MCPs segue junto (pelo nome): copiar não afrouxa.
      ...(src.mcpAccess && { mcpAccess: src.mcpAccess }),
      knowledge: src.knowledge,
      rules: src.rules,
      doneWhen: src.doneWhen,
      ...(src.engine && { engine: src.engine }),
      ...(src.roleId ? { roleId: src.roleId } : {}),
      model: src.model,
      effort: src.effort,
      ...(src.personality && { personality: src.personality }),
      canHire: src.canHire,
      canRelease: !!src.canRelease,
      playbook: src.playbook,
      worktree: src.worktree,
      servers: [],
      sshWrite: [],
      browser: src.browser,
      // A lista de sites do navegador (só do Codex) vai junto: são domínios que o dono escolheu, não algo deste projeto.
      ...(src.engine === 'codex' && src.browserSites?.length && { browserSites: src.browserSites }),
      portraitDataUrl: portrait ? `data:${portrait.type};base64,${portrait.bytes.toString('base64')}` : null,
    };
    const now = new Date();
    const created = await createProfile(target.path, projectId, input, now);
    const profile: StaffProfile = { ...created, personId };
    await saveProfile(target.path, profile);
    await this.seal(target, profile, (await readSeal(this.opts.runDir, source.path, src.id))?.engine === 'claude'); // a trava do contratado por gestor no Codex vai junto

    // Memória: a de origem (com a procedência no topo) ou a padrão. Antes do .md: ensureMemory nunca sobrescreve.
    const oldMemory = withMemory ? await fs.readFile(memoryFile(source.path, src.id), 'utf8').catch(() => null) : null;
    if (oldMemory !== null) {
      await writeAtomic(memoryFile(target.path, profile.id), `Copiada de ${source.name} em ${now.toLocaleDateString('pt-BR')}\n\n${oldMemory}`);
    }
    // Arquivos de detalhe da memória (pasta irmã), se a origem tiver. fs.cp não segue links (dereference: false, o padrão).
    if (withMemory) {
      const srcDir = memoryDir(source.path, src.id);
      if (await fs.stat(srcDir).then((s) => s.isDirectory(), () => false)) {
        await fs.cp(srcDir, memoryDir(target.path, profile.id), { recursive: true });
      }
    }
    await ensureMemory(target.path, profile);
    await writeFicha(profile, await this.context(target, profile));
    return { profile };
  }

  /**
   * Exporta fichas (`ids`; sem ids = as ativas, não arquivadas nem encerradas) com as skills da biblioteca que usam
   * (ver teamExport.ts). Só leitura; o arquivo não tem segredo nem o que é deste projeto ou da máquina.
   */
  async exportTeam(projectId: string, ids: string | null): Promise<TeamFile | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    const all = await listProjectStaff(project.path, projectId);
    const picked: StaffProfile[] = [];
    if (ids === null) {
      for (const p of all) if (!p.ended && !(await this.archive.has(`staff:${p.id}`))) picked.push(p);
    } else {
      const wanted = [...new Set(ids.split(',').map((s) => s.trim()).filter(Boolean))];
      if (!wanted.length || wanted.length > 100) throw new StaffError('informe de 1 a 100 ids de ficha');
      for (const id of wanted) {
        const found = all.find((p) => p.id === id);
        if (!found) throw new StaffError(`ficha não encontrada: ${id.slice(0, 40)}`);
        picked.push(found);
      }
    }
    if (!picked.length) throw new StaffError('nenhuma ficha ativa para exportar');
    return buildTeamExport(picked, { globalSkills: (await skillSourcesOf(this.adapter, projectId)).globalSkills });
  }

  /**
   * Importa um arquivo de equipe (só pelo Claudio’s Club). Tudo ou nada: o arquivo inteiro é conferido por `planTeamImport`
   * antes; depois só grava (skills novas, fichas com id novo, com o .md e a memória). Nada é iniciado: sem conversa.
   * Se a gravação falhar no meio, o que já foi criado nesta importação sai de volta.
   */
  async importTeam(projectId: string, body: unknown, fromBrowser: boolean): Promise<{ created: string[]; warnings: string[] } | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const project = await this.project(projectId);
    if (!project) return null;
    const localMcps = ((await this.listMcp(projectId)) ?? []).map((m) => m.ref);
    const globalDir = this.opts.globalSkillsDir ?? path.join(defaultLocations().home, 'skills');
    // Conflito com a Global (outro conteúdo) recusa aqui, antes de gravar qualquer coisa.
    const plan = await planTeamImport(body, { globalDir, localMcps });

    const created: string[] = [];
    const skillDirs: string[] = [];
    const refIds = new Map<string, string>();
    const now = new Date();
    try {
      for (const s of plan.skills) {
        const dir = path.join(globalDir, s.name);
        skillDirs.push(dir);
        for (const f of s.files) await writeAtomic(path.join(dir, ...f.path.split('/')), f.content);
      }
      for (const p of plan.staff) {
        const profile = await createProfile(project.path, projectId, { ...p.input, reportsTo: p.reportsTo.map((r) => refIds.get(r)!) }, now);
        created.push(profile.id);
        refIds.set(p.ref, profile.id);
        let saved = profile;
        if (p.routines.length) {
          saved = { ...profile, routines: p.routines };
          await saveProfile(project.path, saved);
        }
        await this.seal(project, saved);
        await this.checkCodexModel(saved.engine, saved.model);
        await ensureMemory(project.path, saved);
        await writeFicha(saved, await this.context(project, saved));
      }
    } catch (err) {
      for (const id of created) {
        for (const file of [profileFile(project.path, id), fichaFile(project.path, id), memoryFile(project.path, id)]) await fs.rm(file, { force: true }).catch(() => undefined);
      }
      for (const dir of skillDirs) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
      throw err;
    }
    return { created, warnings: plan.warnings };
  }

  // ---- configuração do projeto em arquivo (server/staff/projectConfig.ts): sem tarefas, anexos, cofre nem skills Globais ----

  private async projectDeps(project: Project): Promise<ProjectDeps> {
    const localMcps = ((await this.listMcp(project.id)) ?? []).map((m) => m.ref);
    return {
      projectId: project.id,
      root: project.path,
      homeDir: MYCO_HOME,
      globalDir: this.opts.globalSkillsDir ?? path.join(defaultLocations().home, 'skills'),
      localMcps,
      vault: this.opts.vault,
      isWorking: (staffId) => !!this.opts.isWorking?.(project.id, staffId),
      countProjectsWith: async (personId) => {
        let n = 0;
        for (const p of await this.adapter.listProjects()) {
          if (p.exists && (await listProjectStaff(p.path, p.id)).some((s) => s.personId === personId)) n++;
        }
        return n;
      },
    };
  }

  /**
   * O arquivo do projeto (só leitura; sem segredo: quem acha um recusa). Só pela tela: traz as memórias pessoais globais, que valem
   * para todos os projetos, e um funcionário com o token da conversa não pode lê-las.
   */
  async exportProject(projectId: string, fromBrowser: boolean): Promise<Awaited<ReturnType<typeof exportProject>> | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const project = await this.project(projectId);
    if (!project) return null;
    return exportProject(await this.projectDeps(project));
  }

  /** A prévia: o que entra, o que sobrescreve e o que é recusado (com motivo). Não grava nada. Só pela tela. */
  async previewProjectImport(projectId: string, body: unknown, fromBrowser: boolean): Promise<ProjectImportPreview | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const project = await this.project(projectId);
    if (!project) return null;
    return (await planProject(body, await this.projectDeps(project))).preview;
  }

  /**
   * Aplica o arquivo. Pede o `planHash` da prévia: se o projeto mudou desde então, 409 e nada é gravado. Recusado em algum item:
   * 400 com o primeiro motivo. Ficha que está trabalhando: 409. Só pela tela.
   */
  async importProject(projectId: string, body: unknown, fromBrowser: boolean): Promise<ProjectImportResult | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const parsed = z.object({ file: z.unknown(), planHash: z.string().regex(/^[0-9a-f]{64}$/, 'planHash inválido') }).safeParse(body);
    if (!parsed.success) throw new StaffError('pedido de importação inválido: envie { file, planHash } (o planHash da prévia)');
    const project = await this.project(projectId);
    if (!project) return null;
    const deps = await this.projectDeps(project);
    const plan = await planProject(parsed.data.file, deps);
    if (plan.preview.planHash !== parsed.data.planHash) {
      throw new ProjectConfigConflict('o projeto mudou desde a prévia: rode a prévia de novo (nada foi gravado)');
    }
    if (plan.busy) throw new StaffBusyError('uma ficha que seria sobrescrita está trabalhando numa conversa: espere e refaça a prévia (nada foi gravado)');
    const refused = plan.preview.items.find((i) => i.action === 'recusado');
    if (refused) throw new StaffError(`importação recusada: ${refused.key}: ${refused.motivo} (nada foi gravado)`);
    return applyProject(plan, deps, {
      checkModel: (engine, model) => this.checkCodexModel(engine, model),
      seal: (profile) => this.seal(project, profile),
      writeFicha: async (profile) => {
        await writeFicha(profile, await this.context(project, profile));
      },
    });
  }

  /**
   * Aplica um modelo de equipe (shared/teamTemplates.ts) a um projeto sem nenhum funcionário (só pelo Claudio’s Club): cria as fichas, de cargos
   * prontos de shared/roles.ts, e a hierarquia (`reportsTo`), nada mais. Nenhuma tarefa, nenhuma conversa e nenhum gasto de cota: as fichas
   * nascem como na contratação sem `launch`, sem servidores nem Chrome e sem MCPs. Qualquer ficha no projeto (até de quem foi encerrado ou
   * arquivado) recusa com 409 (`StaffTeamExistsError`): o modelo nunca soma a uma equipe que existe. Tudo ou nada: se algo falhar no meio,
   * o que já foi criado sai de volta. Duas chamadas juntas esperam a vez: a segunda encontra a equipe da primeira e leva 409.
   */
  async applyTeamTemplate(projectId: string, body: unknown, fromBrowser: boolean): Promise<{ templateId: string; staff: TeamTemplateStaff[] } | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const template = parseTemplateBody(body);
    const project = await this.project(projectId);
    if (!project) return null;
    return withProfileLock(project.path, TEAM_TEMPLATE_LOCK, async () => {
      if (await hasStaffFiles(project.path)) throw new StaffTeamExistsError();
      const created: StaffProfile[] = [];
      const ids = new Map<string, string>();
      // Um milissegundo entre cada uma: a lista ordena pela data, então a equipe sai na ordem do modelo (o orquestrador primeiro).
      const base = Date.now();
      try {
        for (const [i, m] of template.members.entries()) {
          const role = BUILTIN_ROLES.find((r) => r.id === m.roleId);
          if (!role) throw new Error(`cargo pronto ${m.roleId} não existe (modelo ${template.id})`);
          const input = StaffInputSchema.parse({
            ...roleFieldsOf(role),
            roleId: role.id,
            name: m.name,
            reportsTo: m.reportsTo.map((key) => ids.get(key)!),
            canHire: !!role.canHire,
            mcps: [],
            servers: [],
            browser: false,
          });
          input.mcpAccess = mcpAccessOfInput(input);
          assertProfileRules({ ...input, sshWrite: [] }, []);
          const profile = await createProfile(project.path, project.id, input, new Date(base + i));
          created.push(profile);
          ids.set(m.key, profile.id);
          await this.seal(project, profile);
          await ensureMemory(project.path, profile);
        }
        // As fichas depois de todas criadas: a do orquestrador já lista a equipe dele.
        for (const profile of created) await writeFicha(profile, await this.context(project, profile));
      } catch (err) {
        for (const p of created) {
          for (const file of [profileFile(project.path, p.id), fichaFile(project.path, p.id), memoryFile(project.path, p.id)]) await fs.rm(file, { force: true }).catch(() => undefined);
        }
        throw err;
      }
      return { templateId: template.id, staff: created.map((p) => ({ id: p.id, name: p.name, role: p.role, reportsTo: p.reportsTo })) };
    });
  }

  /**
   * O `personId` da ficha de origem; se não tem, gera um e grava só o JSON (sem versão nova, sem updatedAt). Com o
   * lock da ficha: duas cópias ao mesmo tempo não criam dois grupos.
   */
  private async ensurePersonId(projectPath: string, src: StaffProfile): Promise<string> {
    if (src.personId) return src.personId;
    return withProfileLock(projectPath, src.id, async () => {
      const fresh = (await readProfile(projectPath, src.id)) ?? src;
      if (fresh.personId) return fresh.personId;
      const personId = randomUUID();
      await saveProfile(projectPath, { ...fresh, personId });
      return personId;
    });
  }

  /** O `personId` da ficha (gera e grava se faltar): a memória pessoal é da pessoa, então a tela precisa dele antes de editar. */
  async personOf(projectId: string, staffId: string): Promise<{ personId: string } | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    return { personId: await this.ensurePersonId(project.path, current) };
  }

  /** Ids das conversas de todas as fichas com este personId (em todos os projetos do quadro). */
  async sessionsOfPerson(personId: string): Promise<string[]> {
    const out: string[] = [];
    for (const project of (await this.adapter.listProjects()).filter((p) => p.exists && !p.worktreeOf)) {
      const copies = await listProjectStaff(project.path, project.id).catch(() => []);
      for (const s of copies) if (s.personId === personId) out.push(...s.sessions.map((x) => x.id));
    }
    return out;
  }

  /** Grava o vínculo (ou tira, com null) da ficha, pelo lock dela. Não mexe em versão nem em updatedAt. */
  private async setPersonId(projectPath: string, staffId: string, personId: string | null): Promise<void> {
    await withProfileLock(projectPath, staffId, async () => {
      const fresh = await readProfile(projectPath, staffId);
      if (!fresh) return;
      const { personId: _old, ...rest } = fresh;
      await saveProfile(projectPath, personId ? { ...rest, personId } : rest);
    });
  }

  /**
   * Edita a ficha (só pelo navegador). A versão anterior vai para o histórico; sessões e data de
   * contratação ficam. Retrato: data URL troca, null remove, ausente mantém.
   */
  /**
   * Os campos da pessoa (PERSON_FIELDS e retrato) vão às cópias da mesma pessoa (ver applyToCopies). `copiesUpdated` = quantas
   * cópias mudaram (0 sem vínculo ou sem nada da pessoa mudando).
   */
  async update(projectId: string, staffId: string, body: unknown): Promise<(StaffProfile & { copiesUpdated: number }) | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    const parsed = StaffInputSchema.safeParse(body);
    if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'ficha inválida');
    const flags = ApplyToCopiesBody.safeParse(body);
    if (!flags.success) throw new StaffError('applyToCopies tem que ser true ou false');
    const { portraitDataUrl, launch: _launch, adoptSessionId: _adopt, force: _force, fallback, ...fields } = parsed.data;
    // Cargo: um pronto troca o `roleId`; desconhecido é ignorado (fica o da ficha); sem `roleId` no pedido, fica o da ficha (renomear o texto não o muda).
    const cargo = knownRoleId(fields.roleId);
    if (cargo) fields.roleId = cargo;
    else delete fields.roleId;
    // Campo que o pedido não traz fica como estava (editar a ficha não pode zerá-lo). Mas "como estava" é o do SELO (o que o Claudio’s Club gravou), não o do
    // disco: o Codex grava nas fichas dos colegas, e um valor plantado no disco não pode ser selado por um salvamento em que o dono nem vê o campo. Vale para
    // os que a tela manda só quando mudam ou nem manda (`sshWrite`, `browserSites`, `canRelease`, `mcpAccess`, `fallback`). Sem selo (ficha que nunca foi do
    // Codex) ou com selo sem o campo (anterior a ele), vale o disco.
    const asked = (key: string) => typeof body === 'object' && body !== null && key in body;
    const seal = await readSeal(this.opts.runDir, project.path, staffId);
    // Pedido sem `sshWrite`: fica a escrita SSH que a ficha tinha.
    if (!asked('sshWrite')) fields.sshWrite = (seal?.sshWrite ? sealedList(seal.sshWrite, current.sshWrite) : current.sshWrite) ?? [];
    // E com `browserSites` (sem selo, vale o disco; selo sem a lista, o selo vale "nenhum": nenhum selo antigo tem sites).
    if (!asked('browserSites')) fields.browserSites = seal ? sealedList(seal.browserSites, current.browserSites) : current.browserSites;
    // Os sites só valem no Codex: quem sai dele (ou nunca foi) fica sem a lista.
    if ((fields.engine ?? current.engine) !== 'codex') fields.browserSites = undefined;
    // O mesmo com `canRelease` (o padrão do schema é desligado, então sem a chave a permissão não pode cair sozinha).
    if (!asked('canRelease')) fields.canRelease = seal?.canRelease ?? current.canRelease ?? false;
    // (`canPublish` não tem padrão no schema: sem a chave no pedido, só um `true` que a ficha já tinha se mantém.)
    if (!asked('canPublish')) fields.canPublish = (seal?.canPublish ?? current.canPublish) || undefined;
    // Sem `mcpAccess` no pedido, a tela antiga (legado) só aperta o que a ficha tem; sem nada, fica o da ficha; `{}` limpa.
    fields.mcpAccess = mcpAccessOfInput(fields, seal?.mcpAccess ? (Object.keys(seal.mcpAccess).length ? seal.mcpAccess : undefined) : current.mcpAccess);
    delete fields.mcpPolicy;
    delete fields.mcpWrite;
    fields.skills = await this.skillRefsOf(project, fields.skills);
    fields.mcps = await this.mcpRefsOf(project, fields.mcps);
    if (fields.reportsTo.includes(staffId)) throw new StaffError('um funcionário não pode reportar a si mesmo');
    await this.managers(project.path, fields.reportsTo);
    if (await this.wouldCycle(project.path, staffId, fields.reportsTo)) {
      throw new StaffError('esse vínculo criaria um ciclo (um subordinado não pode chefiar o próprio gestor)');
    }

    // O pedido pode não trazer o `engine` (fica o da ficha): as regras do Codex valem sobre a ficha já junta.
    const ftpServers = await ftpNames(project.path, this.opts.vault);
    assertProfileRules({ ...current, ...fields }, ftpServers);
    // Secundário: ausente = fica o da ficha (o do selo, se ele já o guarda: ver acima); null = tira; objeto = troca.
    const keptFallback = seal && seal.fallback !== undefined ? (seal.fallback ?? undefined) : current.fallback;
    const nextFallback = fallback === undefined ? keptFallback : (fallback ?? undefined);
    assertFallbackRules({ ...current, ...fields, fallback: nextFallback, ftpServers });
    // Só confere o que mudou: um modelo que já estava na ficha (e que a conta deixou de aceitar) não trava uma edição qualquer;
    // quem roda no Codex tem o plano B (outro modelo na mensagem) para isso.
    const engine = fields.engine ?? current.engine;
    if (engine === 'codex' && (engine !== current.engine || fields.model !== current.model)) await this.checkCodexModel(engine, fields.model);
    const saved = await this.saveEdit(project, current, { ...current, ...fields, fallback: nextFallback, projectId }, portraitDataUrl);
    await this.seal(project, saved); // salvar pela tela confirma motor e autonomia (inclusive de uma ficha que foi mexida por fora)
    const copiesUpdated = saved.personId ? await this.applyToCopies(project, saved, portraitDataUrl) : 0;
    return { ...saved, copiesUpdated };
  }

  /**
   * Uma edição gravada: a versão anterior vai para o histórico; retrato (data URL troca, null remove, ausente mantém);
   * JSON, .md e aviso às conversas abertas. É o caminho de salvar de toda edição, inclusive das cópias.
   */
  private async saveEdit(project: Project, current: StaffProfile, next: StaffProfile, portraitDataUrl: string | null | undefined): Promise<StaffProfile> {
    await archiveVersion(project.path, current);
    let portrait = current.portrait;
    if (portraitDataUrl === null) portrait = await removePortrait(project.path, current);
    else if (portraitDataUrl) portrait = await replacePortrait(project.path, current, portraitDataUrl);
    // A marca de modelo obsoleto some se a edição trocou o modelo ou o motor (ver fitModelObsolete).
    const saved: StaffProfile = fitModelObsolete({ ...next, portrait, updatedAt: new Date().toISOString() });
    await saveProfile(project.path, saved);
    await writeFicha(saved, await this.context(project, saved));
    this.opts.onChange?.(current, saved);
    this.noteCodexProfile(saved);
    return saved;
  }

  /** Ficha do Codex gravada (contratar, editar, cópia): pede a checagem prévia da política de senha do Windows. Aviso: nunca derruba quem gravou. */
  private noteCodexProfile(profile: Pick<StaffProfile, 'engine'>): void {
    if (profile.engine !== 'codex') return;
    try {
      this.opts.onCodexProfile?.();
    } catch {
      // a checagem é aviso
    }
  }

  /**
   * Leva os campos da pessoa (PERSON_FIELDS) já salvos na origem às cópias da mesma pessoa, em todos os projetos do quadro
   * (sem worktrees, como o diretório). `portraitDataUrl` como no pedido: undefined não mexe no retrato das cópias; null
   * remove; data URL troca (vai o retrato da origem, já gravado). Cada cópia passa por saveEdit, com o lock dela; uma cópia
   * já igual não ganha versão nova. Uma falha não para as outras: vai para o log e não conta. Devolve quantas mudaram.
   */
  private async applyToCopies(source: Project, saved: StaffProfile, portraitDataUrl?: string | null): Promise<number> {
    const picture = portraitDataUrl === undefined || portraitDataUrl === null ? null : await readPortrait(source.path, saved);
    const dataUrl = portraitDataUrl === undefined ? undefined : picture ? `data:${picture.type};base64,${picture.bytes.toString('base64')}` : null;
    const text = Object.fromEntries(PERSON_FIELDS.map((k) => [k, saved[k]])) as Partial<StaffProfile>;
    const { model: _model, effort: _effort, ...common } = text;
    let updated = 0;
    for (const project of (await this.adapter.listProjects()).filter((p) => p.exists && !p.worktreeOf)) {
      const copies = (await listProjectStaff(project.path, project.id).catch(() => [])).filter(
        (s) => s.personId === saved.personId && !(project.id === source.id && s.id === saved.id),
      );
      for (const c of copies) {
        try {
          await withProfileLock(project.path, c.id, async () => {
            const cur = await readProfile(project.path, c.id);
            if (!cur || cur.personId !== saved.personId) return;
            const igual = PERSON_FIELDS.every((k) => JSON.stringify(cur[k]) === JSON.stringify(saved[k]));
            if (igual && dataUrl === undefined) return;
            // Modelo e esforço só vão para cópia do mesmo motor (um alias do Claude não vale no Codex, nem `ultra` no Claude).
            const patch = engineOf(cur) === engineOf(saved) ? text : common;
            assertProfileRules({ ...cur, ...patch });
            await this.saveEdit(project, cur, { ...cur, ...patch, projectId: project.id }, dataUrl);
            updated++;
          });
        } catch (err) {
          console.warn(`[staff] cópia de ${saved.name} em ${project.name} (${c.id}) não atualizada: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    return updated;
  }

  /**
   * Liga ou desliga "Pode publicar pelo terminal" (`canPublish`). Só o dono, pela tela: `fromBrowser` vem do pedido (nunca do corpo) e sem ele é 403 antes de ler qualquer coisa
   * (o gate já responde 400 ao token de funcionário; este é o segundo trinco). Corpo `{ enabled: boolean }`. Vale na próxima conversa da ficha. Devolve a ficha; null se não existe.
   */
  async setPublish(projectId: string, staffId: string, fromBrowser: boolean, body: unknown): Promise<StaffProfile | null> {
    if (!fromBrowser) throw new StaffForbiddenError('só você, pelo Claudio’s Club (a tela), liga a permissão de publicar pelo terminal');
    const enabled = (body as { enabled?: unknown } | null)?.enabled;
    if (typeof enabled !== 'boolean') throw new StaffError('enabled tem que ser true ou false');
    const project = await this.project(projectId);
    if (!project) return null;
    return withProfileLock(project.path, staffId, async () => {
      const current = await readProfile(project.path, staffId);
      if (!current) return null;
      await this.guardSeal(project, current); // `seal` confirmaria o que está no disco: ficha mexida por fora não passa por aqui
      if ((current.canPublish ?? false) === enabled) return current;
      const saved = await this.saveEdit(project, current, { ...current, canPublish: enabled, projectId }, undefined);
      await this.seal(project, saved);
      return saved;
    });
  }

  /** Troca as rotinas agendadas (só pelo Claudio’s Club). A ficha anterior vai para o histórico. */
  async setRoutines(projectId: string, staffId: string, body: unknown): Promise<StaffProfile | null> {
    return this.editRoutines(projectId, staffId, () => body);
  }

  /**
   * Cria (sem `id`: o servidor dá um) ou troca (com o `id` de uma rotina da ficha) UMA rotina, pelo mesmo caminho de `setRoutines`.
   * Devolve a ficha e o id da rotina; null se o projeto ou a ficha não existe.
   */
  async saveRoutine(projectId: string, staffId: string, input: unknown): Promise<{ profile: StaffProfile; routineId: string } | null> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new StaffError('rotina inválida');
    let routineId = '';
    const profile = await this.editRoutines(projectId, staffId, (list) => {
      const given = (input as { id?: unknown }).id;
      const taken = new Set(list.map((r) => r.id));
      routineId = typeof given === 'string' && given ? given : `r-${randomBytes(3).toString('hex')}`;
      // Id do servidor que bateu com outro (1 em 16 milhões): sorteia de novo.
      while (!(typeof given === 'string' && given) && taken.has(routineId)) routineId = `r-${randomBytes(3).toString('hex')}`;
      const next = { ...input, id: routineId };
      return taken.has(routineId) ? list.map((r) => (r.id === routineId ? next : r)) : [...list, next];
    });
    return profile && { profile, routineId };
  }

  /** Cria ou troca a rotina de comando (`kind: 'command'`), só pela rota dela (o comando já foi gravado em ~/.myco). Devolve a ficha. */
  async saveCommandRoutine(projectId: string, staffId: string, routine: Routine): Promise<StaffProfile | null> {
    return this.editRoutines(
      projectId,
      staffId,
      (list) => {
        const taken = list.find((r) => r.id === routine.id);
        if (taken && taken.kind !== 'command') throw new StaffError(`já existe a rotina "${taken.name}" com esse id`);
        return taken ? list.map((r) => (r.id === routine.id ? routine : r)) : [...list, routine];
      },
      { command: true },
    );
  }

  /** Liga ou desliga uma rotina; null se o projeto, a ficha ou a rotina não existe. */
  async setRoutineEnabled(projectId: string, staffId: string, routineId: string, enabled: boolean): Promise<StaffProfile | null> {
    return this.editRoutines(projectId, staffId, (list) => (list.some((r) => r.id === routineId) ? list.map((r) => (r.id === routineId ? { ...r, enabled } : r)) : null));
  }

  /** Apaga uma rotina; null se o projeto, a ficha ou a rotina não existe. */
  async deleteRoutine(projectId: string, staffId: string, routineId: string): Promise<StaffProfile | null> {
    return this.editRoutines(projectId, staffId, (list) => (list.some((r) => r.id === routineId) ? list.filter((r) => r.id !== routineId) : null));
  }

  /**
   * Lê a ficha fresca, aplica `edit` à lista de rotinas (null = nada a fazer) e grava, na vez da ficha (duas edições seguidas não perdem uma à
   * outra). A lista nova passa pelo schema (cron ou recorrência, limite de 10, ids sem repetir); a ficha anterior vai para o histórico.
   */
  private async editRoutines(projectId: string, staffId: string, edit: (current: Routine[]) => unknown, opts: { command?: boolean } = {}): Promise<StaffProfile | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    return withProfileLock(project.path, staffId, async () => {
      const current = await readProfile(project.path, staffId);
      if (!current) return null;
      const body = edit(current.routines ?? []);
      if (body === null) return null;
      const parsed = RoutinesSchema.safeParse(body);
      if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'rotina inválida');
      if (new Set(parsed.data.map((r) => r.id)).size !== parsed.data.length) throw new StaffError('rotinas com o mesmo id');
      let routines = parsed.data;
      if (!opts.command) {
        try {
          routines = keepCommandRoutines(current.routines ?? [], parsed.data);
        } catch (err) {
          if (err instanceof RoutineCommandError) throw new StaffError(err.message);
          throw err;
        }
      }
      await archiveVersion(project.path, current);
      const next: StaffProfile = { ...current, projectId, routines, updatedAt: new Date().toISOString() };
      await saveProfile(project.path, next);
      return next;
    });
  }

  async versions(projectId: string, staffId: string) {
    const project = await this.project(projectId);
    return project ? listVersions(project.path, staffId) : null;
  }

  /**
   * Volta a ficha para uma versão anterior (a atual também vai para o histórico). Com cópias da mesma pessoa, os campos
   * da pessoa restaurados vão para elas (mesmo caminho da edição): assim a volta também desfaz uma mudança que tinha
   * ido para as cópias, e nada diverge em silêncio.
   */
  async restore(projectId: string, staffId: string, version: string): Promise<StaffProfile | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    const old = project ? await readVersion(project.path, staffId, version) : null;
    if (!project || !current || !old) return null;
    await archiveVersion(project.path, current);
    // Sessões e retrato são do presente: só os campos da ficha voltam.
    // Rotinas também são do presente: voltar a ficha não desagenda nem reagenda nada.
    // O vínculo com as cópias também é do presente: a versão antiga pode não ter `personId`, e perdê-lo sairia do grupo.
    const next: StaffProfile = fitModelObsolete({
      ...old,
      id: current.id,
      projectId,
      personId: current.personId,
      sessions: current.sessions,
      // O último modelo/esforço do chat também é do presente.
      lastModel: current.lastModel,
      lastEffort: current.lastEffort,
      // A recusa de modelo também é do presente (a versão antiga pode ter outra); some se o modelo voltado não é o recusado.
      modelObsolete: current.modelObsolete,
      portrait: current.portrait,
      routines: current.routines,
      // Temporário ou efetivado é situação de agora, não da ficha antiga.
      hiredBy: current.hiredBy,
      temporary: current.temporary,
      ended: current.ended,
      updatedAt: new Date().toISOString(),
    });
    await saveProfile(project.path, next);
    await this.seal(project, next);
    await writeFicha(next, await this.context(project, next));
    this.opts.onChange?.(current, next);
    if (next.personId) await this.applyToCopies(project, next);
    return next;
  }

  /**
   * Encerra um temporário: sai do quadro (arquivado; ficha, memória e conversas ficam). Só
   * temporários: um funcionário seu não é encerrado por outro. Com `requestedBy` (um funcionário pela API), só quem
   * contratou esse temporário encerra.
   */
  async end(projectId: string, staffId: string, reason: string, requestedBy?: string): Promise<StaffProfile | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    if (!current.temporary) throw new StaffError(`${current.name} não é temporário: só você arquiva, pelo quadro`);
    if (requestedBy !== undefined && current.hiredBy !== requestedBy) throw new StaffError(`só quem contratou ${current.name} encerra pela API`);
    const next: StaffProfile = { ...current, projectId, ended: { at: new Date().toISOString(), reason: reason.slice(0, 300) || 'encerrado' } };
    await saveProfile(project.path, next);
    await this.archive.set(`staff:${staffId}`, true);
    return next;
  }

  /** Efetivar: o temporário vira funcionário do projeto (e volta ao quadro, se tinha saído). */
  async keep(projectId: string, staffId: string): Promise<StaffProfile | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    const next: StaffProfile = { ...current, projectId, temporary: false, ended: null, updatedAt: new Date().toISOString() };
    await saveProfile(project.path, next);
    await this.archive.set(`staff:${staffId}`, false);
    return next;
  }

  /**
   * Voltou ao quadro (desarquivado): o temporário recomeça a contar os dias parado a partir de
   * agora, senão a próxima varredura o tiraria de novo.
   */
  async restored(staffId: string): Promise<void> {
    for (const project of (await this.adapter.listProjects()).filter((p) => p.exists)) {
      const current = await readProfile(project.path, staffId);
      if (!current) continue;
      if (current.temporary) await saveProfile(project.path, { ...current, ended: null, updatedAt: new Date().toISOString() });
      return;
    }
  }

  /**
   * Temporários parados há mais de `days` dias (sem conversa, sem edição) saem do quadro. Quem
   * está trabalhando agora fica. Devolve os encerrados.
   */
  async sweepTemporaries(now = new Date(), days = TEMP_IDLE_DAYS): Promise<StaffProfile[]> {
    const out: StaffProfile[] = [];
    for (const project of (await this.adapter.listProjects()).filter((p) => p.exists)) {
      const temps = (await listProjectStaff(project.path, project.id)).filter((s) => s.temporary);
      // Arquivar é gravar na equipe: só o servidor que manda no projeto varre (ver server/projectOwner.ts).
      if (!temps.length || !(await ownsProject(project.path))) continue;
      // A data real de cada uma (inclusive as antigas): a limpeza de temporários não depende da retenção.
      const sessions = (await this.adapter.getProjectSessions(project.id, { includeOld: true }).catch(() => null)) ?? [];
      const touched = new Map(sessions.map((s) => [s.id, s.updatedAt]));
      for (const s of temps) {
        if ((await this.archive.has(`staff:${s.id}`)) || this.opts.isWorking?.(project.id, s.id)) continue;
        const last = [s.createdAt, s.updatedAt, ...s.sessions.map((x) => touched.get(x.id) ?? x.startedAt)].sort().at(-1)!;
        const idle = (now.getTime() - Date.parse(last)) / 86_400_000;
        if (idle < days) continue;
        const ended = await this.end(project.id, s.id, `parado há ${Math.floor(idle)} dias`);
        if (ended) out.push(ended);
      }
    }
    return out;
  }

  /**
   * Liga duas fichas como a mesma pessoa. O `personId` é o do destino (`to`), senão o da origem (`from`), senão um novo.
   * Se `from` estava em outro grupo, o grupo inteiro dele (em todos os projetos) passa para o escolhido.
   */
  async link(body: unknown, fromBrowser: boolean): Promise<{ personId: string } | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const parsed = LinkBody.safeParse(body);
    if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'pedido inválido');
    const { from, to } = parsed.data;
    if (from.projectId === to.projectId && from.staffId === to.staffId) throw new StaffError('é a mesma ficha: escolha duas');
    const [fromProject, toProject] = await Promise.all([this.project(from.projectId), this.project(to.projectId)]);
    const a = fromProject ? await readProfile(fromProject.path, from.staffId) : null;
    const b = toProject ? await readProfile(toProject.path, to.staffId) : null;
    if (!fromProject || !toProject || !a || !b) return null;
    const personId = b.personId ?? a.personId ?? randomUUID();
    if (a.personId && a.personId !== personId) await this.regroup(a.personId, personId);
    await this.setPersonId(fromProject.path, a.id, personId);
    await this.setPersonId(toProject.path, b.id, personId);
    return { personId };
  }

  /** Tira o vínculo só desta ficha (as outras cópias continuam no grupo). */
  async unlink(body: unknown, fromBrowser: boolean): Promise<{ ok: true } | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const parsed = UnlinkBody.safeParse(body);
    if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'pedido inválido');
    const project = await this.project(parsed.data.projectId);
    const ficha = project ? await readProfile(project.path, parsed.data.staffId) : null;
    if (!project || !ficha) return null;
    await this.setPersonId(project.path, ficha.id, null);
    return { ok: true };
  }

  /** Todas as fichas do grupo `from` (em todos os projetos do quadro) passam para `to`. */
  private async regroup(from: string, to: string): Promise<void> {
    for (const project of (await this.adapter.listProjects()).filter((p) => p.exists && !p.worktreeOf)) {
      for (const s of await listProjectStaff(project.path, project.id).catch(() => [])) {
        if (s.personId === from) await this.setPersonId(project.path, s.id, to);
      }
    }
  }

  /**
   * Apaga a ficha de vez: JSON, .md, memória, retrato e histórico de versões. Quem reportava a ela (no mesmo projeto)
   * perde esse gestor (versão anterior no histórico, .md refeito); `orphaned` lista os que ficaram sem gestor por isso.
   * Recusa (409) se uma conversa dela está trabalhando, mesmo com `force`. Com tarefas abertas (executora ou revisora),
   * recusa (409, code `open-tasks`, com `openTasks`) salvo `{ force: true }`: aí as tarefas ficam no quadro sem
   * responsável (ver releaseTasks). Fica de fora: o ssh_config (fica em .vps, fora de .myco/staff) e a worktree git.
   */
  async deleteStaff(projectId: string, staffId: string, fromBrowser: boolean, body?: unknown): Promise<{ ok: true; orphaned: string[] } | null> {
    if (!fromBrowser) throw new StaffError('só pelo Claudio’s Club');
    const parsed = DeleteStaffBody.safeParse(body ?? {});
    if (!parsed.success) throw new StaffError(parsed.error.issues[0]?.message ?? 'pedido inválido');
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    if (this.opts.isWorking?.(projectId, staffId)) {
      throw new StaffBusyError(`${current.name} está trabalhando numa conversa agora: espere terminar para apagar`);
    }
    // Tarefa aberta (não pronta) como executora ou revisora: sem `force`, recusa; com ele, a tarefa fica sem responsável.
    const open = ((await this.opts.tasksOf?.(projectId)) ?? []).filter(
      (t) => (t.staffId === staffId || t.reviewerId === staffId) && !isClosed(t),
    ).length;
    if (open > 0 && !parsed.data.force) {
      throw new StaffOpenTasksError(
        `${current.name} tem ${open} tarefa(s) aberta(s) no quadro: apagar deixa essas tarefas sem responsável. Confirme para apagar mesmo assim.`,
        open,
      );
    }
    if (open > 0) {
      if (!this.opts.releaseTasks) throw new StaffError(`não dá para soltar as tarefas de ${current.name} sem o quadro de tarefas`);
      await this.opts.releaseTasks(projectId, staffId);
    }

    // Vínculos de quem reportava a ela: tira o id (idempotente: refazer depois de uma falha não muda nada a mais).
    const orphaned: string[] = [];
    for (const s of await listProjectStaff(project.path, project.id)) {
      if (s.id === staffId || !s.reportsTo.includes(staffId)) continue;
      await withProfileLock(project.path, s.id, async () => {
        const fresh = await readProfile(project.path, s.id);
        if (!fresh) return;
        const reportsTo = fresh.reportsTo.filter((id) => id !== staffId);
        const saved = await this.saveEdit(project, fresh, { ...fresh, reportsTo }, undefined);
        await carrySeal(this.opts.runDir, project.path, fresh, saved); // quem é do Codex segue batendo com o selo, sem o gestor apagado (só se já batia)
        if (reportsTo.length === 0) orphaned.push(s.id);
      });
    }

    // Arquivos da ficha, todos dentro de .myco/staff (o id já passou pela checagem de readProfile; o retrato, pelo nome).
    const dir = staffDir(project.path);
    const targets = [fichaFile(project.path, staffId), memoryFile(project.path, staffId), memoryDir(project.path, staffId), path.join(dir, `${staffId}.history`)];
    if (current.portrait && PORTRAIT_FILE.test(current.portrait)) targets.push(path.join(dir, current.portrait));
    if (targets.some((t) => !insideDir(dir, t))) throw new StaffError('caminho fora de .myco/staff');
    for (const t of targets) await fs.rm(t, { recursive: true, force: true });
    // O JSON por último: se algo falhar antes, a ficha continua no quadro e dá para apagar de novo.
    await fs.rm(profileFile(project.path, staffId), { force: true });

    // Saiu do quadro (arquivado): o id não fica na lista de arquivados.
    if (await this.archive.has(`staff:${staffId}`)) await this.archive.set(`staff:${staffId}`, false);
    return { ok: true, orphaned };
  }

  private get archive() {
    return this.opts.archive ?? configArchive;
  }

  /** Acrescenta um gestor a um funcionário (o "+" arrastado até outro funcionário no quadro). */
  async addManager(projectId: string, staffId: string, managerId: string): Promise<StaffProfile | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    if (current.reportsTo.includes(managerId)) return current;
    await this.guardSeal(project, current); // `update` confirmaria (selaria) o que está no disco: uma ficha mexida por fora não passa por aqui
    const { id: _i, projectId: _p, portrait: _pt, sessions: _s, createdAt: _c, updatedAt: _u, ...fields } = current;
    return this.update(projectId, staffId, { ...fields, reportsTo: [...current.reportsTo, managerId] });
  }

  /**
   * Desfaz o vínculo com um gestor (a linha desfeita no quadro). Sem gestores, passa a reportar a você.
   * A ficha anterior vai para o histórico, então dá para voltar.
   */
  async removeManager(projectId: string, staffId: string, managerId: string): Promise<StaffProfile | null> {
    const project = await this.project(projectId);
    const current = project ? await readProfile(project.path, staffId) : null;
    if (!project || !current) return null;
    if (!current.reportsTo.includes(managerId)) return current;
    await this.guardSeal(project, current);
    const { id: _i, projectId: _p, portrait: _pt, sessions: _s, createdAt: _c, updatedAt: _u, ...fields } = current;
    return this.update(projectId, staffId, { ...fields, reportsTo: current.reportsTo.filter((id) => id !== managerId) });
  }

  private async managers(projectPath: string, ids: string[]): Promise<StaffProfile[]> {
    const found = await Promise.all(ids.map((id) => readProfile(projectPath, id)));
    if (found.some((m) => !m)) throw new StaffError('gestor não encontrado neste projeto');
    return found as StaffProfile[];
  }

  /** `staffId` passaria a ser chefe (direto ou indireto) de si mesmo? */
  private async wouldCycle(projectPath: string, staffId: string, managerIds: string[]): Promise<boolean> {
    const seen = new Set<string>();
    const queue = [...managerIds];
    while (queue.length) {
      const id = queue.shift()!;
      if (id === staffId) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const p = await readProfile(projectPath, id);
      if (p) queue.push(...p.reportsTo);
    }
    return false;
  }

  /**
   * Trava de consumo antes de trabalho novo (conversa ou contratação): a linha de parada da empresa
   * (5h/7d) e o orçamento do projeto. Lança UsageStopError quando passou.
   * `who`: para quem vai o trabalho. As duas travas leem o consumo do Claude: quem roda no Codex (outra conta) não passa por elas.
   */
  async checkUsage(projectId: string, who?: { staffId?: string | null; engine?: 'claude' | 'codex' }): Promise<void> {
    if (await this.runsOnCodex(projectId, who)) return;
    const [usage, config] = await Promise.all([(this.opts.readUsage ?? readUsage)(), readConfig()]);
    const hit = usageStopHit(usage, config.usageStop);
    if (hit) throw new UsageStopError(hit);
    const budget = config.projectBudgets[projectId];
    if (!budget || !this.opts.weekCost) return;
    const [week, project] = await Promise.all([this.opts.weekCost(projectId), this.project(projectId)]);
    const over = projectBudgetHit(usage, week, budget, project?.name ?? projectId);
    if (over) throw new UsageStopError(over);
  }

  private async runsOnCodex(projectId: string, who?: { staffId?: string | null; engine?: 'claude' | 'codex' }): Promise<boolean> {
    if (who?.engine) return who.engine === 'codex';
    if (!who?.staffId) return false;
    const project = await this.project(projectId);
    return !!project && (await readProfile(project.path, who.staffId))?.engine === 'codex';
  }

  /**
   * Ficha do Codex com modelo que a conta não tem (o caso do `gpt-6.1-sol`, configurado mas recusado com `model_not_found`) não é salva.
   * Sem catálogo (codex ausente, sem login, falha), não há como saber: aceita e deixa um aviso no log, sem travar o salvamento.
   */
  private async checkCodexModel(engine: string | undefined, model: string | null): Promise<void> {
    if (engine !== 'codex' || !model || !this.opts.codexCatalog) return;
    const warn = this.opts.log ?? ((line: string) => console.warn(`[staff] ${line}`));
    let catalog: CodexModelsResult | null = null;
    try {
      catalog = await this.opts.codexCatalog();
    } catch (err) {
      warn(`modelo ${model} do Codex salvo sem conferir: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    if (!catalog.models.length) {
      warn(`modelo ${model} do Codex salvo sem conferir: catálogo indisponível (${catalog.reason ?? 'vazio'})`);
      return;
    }
    if (!catalog.models.some((m) => m.slug === model)) {
      throw new StaffError(`O modelo ${model} não está no catálogo do Codex desta conta. Escolha um destes: ${catalog.models.map((m) => m.slug).join(', ')}`);
    }
  }

  /**
   * Linha de comando para conversar pelo Claudio’s Club. Com ficha: autonomia, modelo, MCPs e identidade
   * da ficha (sessão nova quando `sessionId` é null). Sem ficha: só retoma a sessão, pedindo
   * aprovação para tudo. `forkFrom`: sessão nova como cópia desta (duplicar a conversa), na mesma
   * pasta da original.
   * `engineOverride`: a conversa roda no motor/modelo secundário (ver `asEngine`); a ficha gravada não muda.
   */
  /**
   * Anota no registro (sessionsRegistry.ts) a conversa que o Club acabou de lançar. Falha de gravação não derruba o lançamento:
   * a conversa só fica fora da exclusão futura, e o aviso vai para o log.
   */
  private async registerLaunch(s: NewRegisteredSession): Promise<void> {
    const file = this.opts.sessionsFile;
    if (!file) return;
    await recordSession(s, file).catch((err) => this.warnRegistry(s.sessionId, err));
  }

  /**
   * O thread_id do Codex para retomar a conversa: o `codex-thread.json` de run/ e, se a limpeza (`cleanRunDir`, 3 dias) já o levou, o do registro de
   * conversas do Club, desde que o rollout dele ainda exista no ~/.codex (sem ele o `resume` falharia). Sem nenhum dos dois, null: a conversa abre
   * thread nova e o CodexProcess leva o pedido original junto (ver `CodexProcess.withOriginal`).
   */
  private async codexThreadFor(sessionId: string, threadFile: string): Promise<string | null> {
    const own = await readCodexThread(threadFile);
    if (own) return own;
    const file = this.opts.sessionsFile;
    if (!file) return null;
    const registered = (await getRegisteredSession(sessionId, file).catch(() => null))?.threadId ?? null;
    // A varredura estrita lança se o ~/.codex não lê: sem certeza de que o rollout existe, a conversa abre thread nova (com o pedido original) em vez de falhar ao abrir.
    return registered && (await codexRolloutExists(registered).catch(() => false)) ? registered : null;
  }

  private warnRegistry(sessionId: string, err: unknown): void {
    const warn = this.opts.log ?? ((line: string) => console.warn(`[staff] ${line}`));
    warn(`registro de conversas: ${sessionId} não foi anotada (${err instanceof Error ? err.message : String(err)})`);
  }

  async chatSpawn(
    projectId: string,
    sessionId: string | null,
    staffId: string | null,
    forkFrom?: string,
    engineOverride?: EngineOverride,
    /** Conversa de revisão de tarefa: sem ferramentas de edição (Claude) nem sandbox de escrita (Codex); só a memória da ficha, pelo MCP. Gravada na conversa: reabrir mantém. */
    reviewOnly = false,
    /** Conversa de consulta de outro projeto (server/consult/): perfil só leitura próprio, sem token, sem MCP (ver `consultSpawn`). Gravada na conversa: reabrir mantém. */
    consultOpen?: ConsultStamp,
    /** A worktree do card (ver `cardWorktree.ts`): a conversa NOVA de trabalho abre nela em vez de na pasta do projeto ou na worktree da ficha. Reabrir segue a pasta gravada na entrada da sessão. */
    place?: Worktree,
  ): Promise<{ sessionId: string; cwd: string; args: string[]; chosen?: boolean; engine?: 'claude' | 'codex'; codex?: CodexSpawn; consult?: ConsultStamp } | null> {
    const project = await this.project(projectId);
    if (!project) return null;
    // Consulta: o perfil vem do pedido na abertura e da entrada da sessão ao reabrir (um carimbo estragado vira vazio, nunca "sessão comum"; ver `readConsultStamp`).
    // Duplicar (`forkFrom`) também olha a conversa de origem: a cópia de uma consulta não pode virar uma conversa comum.
    const ref = forkFrom ?? sessionId;
    const known = ref && staffId ? (await readProfile(project.path, staffId).catch(() => null))?.sessions.find((x) => x.id === ref) : undefined;
    const consult = consultOpen ?? known?.consult;
    if (consult && staffId) return this.consultSpawn(project, projectId, staffId, sessionId, consult, !!forkFrom);
    if (!staffId) {
      if (forkFrom) {
        const id = randomUUID();
        await this.registerLaunch({ sessionId: id, engine: 'claude', projectPath: project.path, cwd: project.path });
        return { sessionId: id, cwd: project.path, args: ['--resume', forkFrom, '--fork-session', '--session-id', id, '--permission-mode', 'manual'] };
      }
      if (sessionId) return { sessionId, cwd: project.path, args: ['--resume', sessionId, '--permission-mode', 'manual'] };
      // Conversa nova sem ficha (ex.: a anterior ficou pesada): começa vazia, na pasta do projeto, pedindo antes de agir.
      const id = randomUUID();
      await this.registerLaunch({ sessionId: id, engine: 'claude', projectPath: project.path, cwd: project.path });
      return { sessionId: id, cwd: project.path, args: ['--session-id', id, '--permission-mode', 'manual'] };
    }
    let profile = await readProfile(project.path, staffId);
    if (!profile) return null;
    profile = { ...profile, projectId };
    const resume = !!sessionId && !forkFrom;
    const id = resume ? sessionId! : randomUUID();
    const origin = profile.sessions.find((x) => x.id === (forkFrom ?? sessionId));
    // Retomada: a conversa segue no motor em que abriu (o registro de sessões), não no da ficha. A ficha pode ter trocado de motor com a sessão
    // aberta, e um `--resume` no motor novo não acha a sessão (falha sem detalhe). Sem registro, ou com o mesmo motor, vale a ficha como antes.
    const registered = resume && !engineOverride && this.opts.sessionsFile ? await this.registeredOf(sessionId!, this.opts.sessionsFile) : null;
    const via: EngineOverride | undefined =
      engineOverride ?? (registered && registered.engine !== engineOf(profile) ? { engine: registered.engine, model: origin?.model ?? '' } : undefined);
    // A revisão vale desde a abertura e ao reabrir (a entrada da conversa guarda): a cópia de uma conversa de revisão também não edita.
    const readOnly = reviewOnly || origin?.readOnly === true;
    // Motor da conversa: o da ficha, ou o secundário (`via`), montado como se a ficha fosse dele. Só a montagem muda:
    // o que grava a ficha (selo, JSON) segue o `profile` de verdade.
    const asRun = via ? asEngine(profile, via) : profile;
    // Revisão no Codex: modo "manual" (sandbox de só leitura), para o modo mostrado e a ficha dizerem o que a conversa faz; o CodexProcess garante a sandbox.
    const runProfile = readOnly && engineOf(asRun) === 'codex' ? { ...asRun, autonomy: atMostAutonomy('manual', asRun.autonomy) } : asRun;
    const codex = runProfile.engine === 'codex';
    // Antes de qualquer coisa que grave (worktree, ssh_config, ficha .md): uma ficha do Codex mexida por fora (motor ou autonomia
    // diferentes dos que o Claudio’s Club gravou) não abre, nem como Claude. Ver seal.ts.
    await this.guardSeal(project, profile);
    // Conversa do Codex numa ficha do Claude (abriu no Codex, a ficha trocou): a mensagem diz que é ESTA conversa e o que fazer.
    if (codex) await this.assertCodexUsable(engineOf(profile) !== 'codex');
    // Card com worktree própria (`place`): a conversa nova abre nela, e a worktree da ficha nem é criada para esta conversa.
    const inCard = !!place && !sessionId && !forkFrom && !readOnly;
    const ctx = await this.context(project, runProfile, !inCard);
    const cwd = inCard ? place!.path : sessionCwd(runProfile, ctx, forkFrom ?? sessionId);
    // Segunda barreira (a primeira é ao salvar a ficha): uma ficha antiga, ou editada à mão, com servidores no Codex não abre: recusa em vez de rodar.
    assertProfileRules(runProfile, await ftpNames(project.path, this.opts.vault));
    if (codex && forkFrom) throw new StaffError('duplicar a conversa ainda não existe para funcionário que roda no Codex');
    // Chrome só com a extensão instalada (vale só para esta conversa: a ficha salva segue como o dono escolheu). No Codex o Chrome é outro:
    // o MCP `myco-chrome`, montado em prepareCodexRun (ver codexChromeOf), e não usa esta extensão.
    const browser = codex ? false : await effectiveBrowser(runProfile.browser, this.opts.browserStatus);
    const codexRun = codex ? await prepareCodexRun(runProfile, ctx, id, cwd, readOnly) : null;
    // O navegador limpo segue o que a ficha pede (`runProfile.browser`), não a extensão do Chrome (`browser` efetivo).
    // Revisão de card com worktree: a pasta do código da entrega entra só para LER (`--add-dir`); conversa que reabre segue a pasta gravada na entrada da sessão.
    const readDirs = readOnly ? readableWorktrees(project.path, place && !sessionId ? [place.path] : (origin?.readDirs ?? [])) : [];
    const run = codexRun ? null : await prepareRun({ ...runProfile, browser }, { ...ctx, cleanBrowser: runProfile.browser }, id, cwd, readOnly, readDirs);
    // Modelo e esforço: o da conversa (reabrir, ou a de origem ao duplicar) > o da ficha > o último escolhido no chat.
    if (!resume) {
      const now = new Date().toISOString();
      // A cópia nasce com a escolha da origem gravada: ao reabrir depois, sai igual.
      // Conversa no secundário: motor, modelo e esforço ficam na entrada (o boot re-registra; ver directFallback.ts). Sem autonomia: a da ficha vale a cada abertura.
      const entry = {
        id,
        startedAt: now,
        cwd,
        ...(forkFrom && origin?.model && { model: origin.model }),
        ...(forkFrom && origin?.effort && { effort: origin.effort }),
        ...(engineOverride && { fallback: { engine: engineOverride.engine, model: engineOverride.model, ...(engineOverride.effort && { effort: engineOverride.effort }) } }),
        ...(readOnly && { readOnly: true }),
        ...(readDirs.length && { readDirs }),
      };
      // Ficha fresca, na fila das trocas do chat: uma troca de modelo pode ter gravado algo desde a leitura lá em cima.
      await withProfileLock(project.path, staffId, async () => {
        const fresh = (await readProfile(project.path, staffId)) ?? profile;
        await saveProfile(project.path, { ...fresh, projectId, sessions: [...fresh.sessions, entry], updatedAt: now });
      });
      // Conversa nova de ficha (inclusive a duplicada e a do secundário): entra no registro. Reabrir não entra (ver registerLaunch).
      // `cwd` é a pasta real da sessão (a worktree, quando roda noutra pasta que o projeto).
      await this.registerLaunch({ sessionId: id, engine: codex ? 'codex' : 'claude', projectPath: project.path, cwd, staffId });
    }
    // Com `engineOverride`, o modelo e o esforço são os do secundário (a escolha gravada na conversa não entra: ela é do principal).
    const effective: StaffProfile = {
      ...runProfile,
      browser,
      model: via ? runProfile.model : (origin?.model ?? profile.model ?? profile.lastModel ?? null),
      effort: via ? runProfile.effort : (origin?.effort ?? profile.effort ?? profile.lastEffort ?? null),
    };
    const chosen = (origin?.model || origin?.effort) && { chosen: true };
    if (codexRun) {
      // Uma ficha que trocou de motor pode ter ficado com o modelo do Claude (`opus`…): no Codex isso não vale, vai o padrão dele.
      const spawn: CodexSpawn = {
        autonomy: effective.autonomy,
        model: codexModelOrNull(effective.model),
        effort: effective.effort,
        instructions: codexRun.instructions,
        writableRoots: codexRun.writableRoots,
        readOnlyPaths: codexRun.readOnlyPaths,
        sshMcp: codexRun.sshMcp,
        memoriaMcp: codexRun.memoriaMcp,
        gitMcp: codexRun.gitMcp,
        ...(readOnly && { readOnly: true }),
        chromeMcp: codexRun.chromeMcp,
        chromeToken: codexRun.chromeToken,
        cleanMcp: codexRun.cleanMcp,
        extraMcps: codexRun.extraMcps,
        mcpSnapshotFile: codexRun.mcpSnapshotFile,
        agents: codexRun.agents,
        heavyGuard: codexRun.heavyGuard,
        secrets: { projectPath: project.path, home: os.homedir(), mycoHome: MYCO_HOME },
        threadId: resume ? await this.codexThreadFor(id, codexRun.threadFile) : null,
        threadFile: codexRun.threadFile,
        // O thread_id vai para o registro quando o Codex o dá (só atualiza a conversa já registrada).
        onThread: (threadId) => {
          const file = this.opts.sessionsFile;
          if (file) void attachThreadId(id, threadId, file).catch((err) => this.warnRegistry(id, err));
        },
        mycoUrl: ctx.mycoUrl,
        // Lida a cada execução (não só ao abrir a conversa): a Configuração vale na próxima mensagem.
        internetAccess: async () => (await readConfig()).internetAccess,
      };
      return { sessionId: id, cwd, args: [], engine: 'codex', codex: spawn, ...chosen };
    }
    const args = buildClaudeArgs(effective, { ...run!, sessionId: id, resume, firstPrompt: null, ...(forkFrom && { forkFrom }), ...(readOnly && { readOnly: true }) });
    return { sessionId: id, cwd, args, ...(readOnly && { readOnly: true }), ...(publishOf(runProfile, readOnly) && { publish: true }), ...chosen };
  }

  /**
   * A entrada da conversa no registro (ver sessionsRegistry.ts), que diz em que motor ela abriu. Arquivo bloqueado (o Windows prende o arquivo por instantes enquanto o Club grava) é tentado
   * de novo com espera crescente; se continuar bloqueado, erra, sem trocar de motor. Conteúdo inválido (JSON, formato) não passa sozinho: segue a ficha, como antes do registro, com aviso no log.
   * A tarefa não depende disto (ver `lostEngine` em tasks.ts). Conversa sem entrada (anterior ao registro): null, e vale a ficha.
   */
  private async registeredOf(sessionId: string, file: string): Promise<RegisteredSession | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await getRegisteredSession(sessionId, file);
      } catch (err) {
        if (!(err instanceof RegistryReadError)) throw err;
        if (!err.transient) {
          const warn = this.opts.log ?? ((line: string) => console.warn(`[staff] ${line}`));
          warn(`retomada de ${sessionId}: o registro de conversas tem conteúdo inválido (${err.message}); segue o motor da ficha`);
          return null;
        }
        if (attempt >= REGISTRY_READ_TRIES) throw new StaffError('não consegui ler o registro de conversas (arquivo bloqueado) para retomar esta conversa: tente de novo em instantes');
        await new Promise((resolve) => setTimeout(resolve, 150 * 2 ** (attempt - 1) + Math.random() * 50));
      }
    }
  }

  /**
   * A conversa de CONSULTA de outro projeto (server/consult/), nos dois motores. Só lê a pasta DO PROJETO (nunca a worktree da ficha, e sem pasta extra): o Claude abre com `--tools Read,Grep,Glob`,
   * modo `default` (a leitura fora da pasta vira pedido de permissão, que o Club nega na hora), sem MCP, sem agents e sem hook; o Codex, com `read-only`, sem rede (nem a API do Club), sem MCP, sem agents e
   * com as negações da consulta (ver `CodexConsultPolicy`). Nos dois, a ficha é a compacta (`consultSystemPrompt`, sem `writeFicha`: o `.md` real e a memória não são tocados) e a conversa não recebe
   * token (ver `ChatManager.ensure`). A entrada da sessão guarda o carimbo (`consult`) e `readOnly`: reabrir e retomar mantêm o perfil.
   */
  private async consultSpawn(
    project: Project,
    projectId: string,
    staffId: string,
    sessionId: string | null,
    stamp: ConsultStamp,
    fork: boolean,
  ): Promise<{ sessionId: string; cwd: string; args: string[]; engine?: 'claude' | 'codex'; codex?: CodexSpawn; consult: ConsultStamp } | null> {
    if (fork) throw new StaffError('uma conversa de consulta não se duplica');
    const found = await readProfile(project.path, staffId);
    if (!found) return null;
    const profile: StaffProfile = { ...found, projectId };
    const resume = !!sessionId;
    const id = resume ? sessionId! : randomUUID();
    const codex = engineOf(profile) === 'codex';
    await this.guardSeal(project, profile);
    if (codex) await this.assertCodexUsable();
    assertProfileRules(profile, await ftpNames(project.path, this.opts.vault));
    const ctx = await this.context(project, profile, false);
    const cwd = project.path;
    const inside = (dir: string, file: string) => {
      const rel = path.relative(dir, file);
      return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
    };
    // As pastas dos OUTROS projetos (as que contêm o projeto, ou estão dentro dele, ficam de fora: negar a pasta-mãe negaria o próprio projeto).
    const otherProjects = (await this.adapter.listProjects())
      .filter((p) => p.exists && !p.worktreeOf && p.id !== project.id && !inside(project.path, p.path) && !inside(p.path, project.path))
      .map((p) => p.path);
    const run = await prepareConsultRun(profile, ctx, id, { otherProjects, engine: codex ? 'codex' : 'claude' });
    if (!resume) {
      const now = new Date().toISOString();
      await withProfileLock(project.path, staffId, async () => {
        const fresh = (await readProfile(project.path, staffId)) ?? profile;
        await saveProfile(project.path, { ...fresh, projectId, sessions: [...fresh.sessions, { id, startedAt: now, cwd, readOnly: true, consult: stamp }], updatedAt: now });
      });
      await this.registerLaunch({ sessionId: id, engine: codex ? 'codex' : 'claude', projectPath: project.path, cwd, staffId });
    }
    const model = profile.model ?? profile.lastModel ?? null;
    const effective: StaffProfile = { ...profile, model, effort: profile.effort ?? profile.lastEffort ?? null };
    if (codex) {
      const threadFile = path.join(ctx.runDir, id, 'codex-thread.json');
      const spawn: CodexSpawn = {
        // `manual` (leitura): o modo mostrado e a sandbox dizem a mesma coisa; o que garante é `consult` (buildCodexArgs não olha a autonomia).
        autonomy: 'manual',
        model: codexModelOrNull(effective.model),
        effort: effective.effort,
        instructions: run.instructions,
        writableRoots: [],
        readOnlyPaths: [],
        sshMcp: null,
        memoriaMcp: null,
        gitMcp: null,
        readOnly: true,
        consult: { otherProjects },
        chromeMcp: null,
        cleanMcp: null,
        extraMcps: [],
        mcpSnapshotFile: null,
        agents: [],
        heavyGuard: null,
        secrets: { projectPath: project.path, home: os.homedir(), mycoHome: MYCO_HOME },
        threadId: resume ? await this.codexThreadFor(id, threadFile) : null,
        threadFile,
        onThread: (threadId) => {
          const file = this.opts.sessionsFile;
          if (file) void attachThreadId(id, threadId, file).catch((err) => this.warnRegistry(id, err));
        },
        mycoUrl: ctx.mycoUrl,
        // Consulta não pesquisa na web, qualquer que seja a configuração.
        internetAccess: async () => false,
      };
      return { sessionId: id, cwd, args: [], engine: 'codex', codex: spawn, consult: stamp };
    }
    const args = buildClaudeConsultArgs(effective, { sessionId: id, resume, systemPromptFile: run.systemPromptFile, mcpConfigPath: run.mcpConfigPath, deny: run.deny });
    return { sessionId: id, cwd, args, consult: stamp };
  }

  /**
   * Pré-checagem da troca de motor no meio da tarefa (ver TaskService.onLimit): as mesmas barreiras que `chatSpawn` aplicaria
   * a uma conversa no motor `override` (selo, Codex usável, regras da ficha, consumo do motor do override, modelo), sem gravar
   * nada: sem selo novo, sem contexto, sem processo. Lança o erro que a conversa daria.
   */
  async assertOverrideRunnable(projectId: string, staffId: string, override: EngineOverride, exceptSession?: string): Promise<void> {
    const project = await this.project(projectId);
    if (!project) throw new StaffError('projeto não encontrado');
    const profile = await readProfile(project.path, staffId);
    if (!profile) throw new StaffError('funcionário não encontrado neste projeto');
    const runProfile = asEngine({ ...profile, projectId }, override);
    const violation = sealViolation(profile, await readSeal(this.opts.runDir, project.path, profile.id));
    if (violation) throw new StaffError(violation);
    if (runProfile.engine === 'codex') await this.assertCodexUsable();
    assertProfileRules(runProfile);
    await this.checkUsage(projectId, { staffId, engine: runProfile.engine });
    if (runProfile.engine === 'codex' && this.opts.codexCapability) {
      await this.assertCodexCapable(project, profile.id, runProfile, this.opts.codexCapability, exceptSession);
    } else {
      await this.checkCodexModel(runProfile.engine, runProfile.model);
    }
  }

  /**
   * As conferências do Codex que a conversa faria antes de abrir (ver engineCapability.ts): o modelo, os agents da ficha e a sandbox.
   * Lança `CapabilityError` com o motivo. Não cria worktree: se ela ainda não existe, a sandbox confere na pasta do projeto.
   */
  private async assertCodexCapable(project: Project, staffId: string, runProfile: StaffProfile, capability: CodexCapability, exceptSession?: string): Promise<void> {
    try {
      await this.checkCodexModel(runProfile.engine, runProfile.model);
    } catch (err) {
      throw new CapabilityError('model', (err as Error).message);
    }
    const env = await this.opts.codexEnv?.();
    const cwd = await this.effectiveCwd(project, runProfile, staffId);
    // Sem `codexEnv` não dá para saber se o Codex tem subagents: os agents não são conferidos (a sandbox também depende da versão dele).
    if (env) {
      const playbook = runProfile.playbook ? PLAYBOOK_AGENTS[runProfile.playbook] : [];
      await capability.agents({
        wanted: [...new Set([...playbook, ...runProfile.agents])],
        // O roteiro cria estes presets na hora (ver ensurePlaybookAgents): não estão no disco ainda, então não se conferem.
        presets: playbook.filter((n) => AGENT_PRESETS.some((p) => p.name === n)),
        multiAgent: env.multiAgent,
        dirs: { cwd, projectPath: project.path, userAgentsDir: path.join(defaultLocations().home, 'agents') },
      });
    }
    if (!env?.version) return;
    await capability.sandbox({
      cwd,
      version: env.version,
      exceptSession,
      profileArgs: codexProfileArgs({
        cwd,
        projectPath: project.path,
        home: os.homedir(),
        mycoHome: MYCO_HOME,
        mode: sandboxOfAutonomy(runProfile.autonomy),
        network: env.networkProxy ? 'loopback' : 'off',
      }),
    });
  }

  /** A pasta onde a conversa roda: a worktree da ficha, se ela pede uma e já existe; senão a do projeto. Não cria nada. */
  private async effectiveCwd(project: Project, profile: Pick<StaffProfile, 'worktree'>, staffId: string): Promise<string> {
    if (!profile.worktree) return project.path;
    const wt = worktreeFor(project.path, staffId);
    return (await fs.stat(wt.path).then((s) => s.isDirectory(), () => false)) ? wt.path : project.path;
  }

  /** Grava (Codex ou Claude travado) ou apaga (outro motor) o selo da ficha. Só onde o Claudio’s Club decide motor e autonomia (ver seal.ts). */
  private seal(project: Project, profile: StaffProfile, lockedClaude = false): Promise<void> {
    return writeSeal(this.opts.runDir, project.path, profile, { lockedClaude });
  }

  /**
   * A ficha do disco bate com o selo? Não: recusa (StaffError). Ficha do Codex sem selo (anterior a ele, ou de outro computador) é selada
   * agora, com o que o disco diz. Ficha que nunca foi do Codex não tem selo e passa direto (o caminho do Claude não muda).
   */
  private async guardSeal(project: Project, profile: StaffProfile): Promise<void> {
    const seal = await readSeal(this.opts.runDir, project.path, profile.id);
    const violation = sealViolation(profile, seal);
    if (violation) throw new StaffError(violation);
    if (!seal && profile.engine === 'codex') await this.seal(project, profile);
    // Selo de antes de um campo entrar nele (o navegador, MCPs, servidores…): completado agora com o que o disco diz, para o campo passar a ser conferido.
    else if (seal && sealIncomplete(seal)) await this.seal(project, profile, seal.engine === 'claude');
  }

  /**
   * O Codex serve para abrir uma conversa agora? Ligado nas configurações, na versão mínima e instalado. Lança StaffError com o que fazer.
   * `daConversa`: a conversa é do Codex e a ficha já não (abriu nele; a ficha trocou para o Claude). A mensagem fala desta conversa.
   */
  private async assertCodexUsable(daConversa = false): Promise<void> {
    const on = await (this.opts.codexEnabled ?? (async () => (await readConfig()).codexReview))();
    if (!on) {
      throw new StaffError(
        daConversa
          ? 'Esta conversa abriu no Codex, que está desligado nas configurações. A ficha agora usa o Claude: abra uma conversa nova (ela sai no Claude) ou ligue "Usar o Codex (GPT)".'
          : 'O Codex está desligado nas configurações: ligue "Usar o Codex (GPT)" para abrir conversas de quem roda no Codex (ou troque o motor da ficha para o Claude).',
      );
    }
    const env = await this.opts.codexEnv?.();
    if (env?.error) throw new StaffError(env.error);
  }

  /** Por que o Codex não abre agora (o que `assertCodexUsable` recusa), ou null se abre. Para o envio direto trocar a conversa (ver directFallback.ts). */
  async codexBlocked(): Promise<string | null> {
    return this.assertCodexUsable().then(
      () => null,
      (err: unknown) => (err as Error).message,
    );
  }

  /**
   * Guarda o modelo/esforço escolhido no seletor do chat (ver saveChatChoice): vale para aquela conversa
   * e vira o "último" do funcionário. Só o JSON: não reescreve a ficha .md nem avisa as conversas.
   */
  async rememberChoice(projectId: string, staffId: string, sessionId: string | null, choice: { model?: string; effort?: string }): Promise<void> {
    const project = await this.project(projectId);
    if (project) await saveChatChoice(project.path, staffId, sessionId, choice);
  }

  /** O motor recusou o modelo da ficha (ver `modelObsolete`): marca a ficha, só o JSON. Quem decide se é da ficha é o manager. */
  async markModelObsolete(projectId: string, staffId: string, model: string, engine: 'claude' | 'codex'): Promise<void> {
    const project = await this.project(projectId);
    if (project) await saveModelObsolete(project.path, staffId, model, engine);
  }

  async portrait(projectId: string, staffId: string) {
    const project = await this.project(projectId);
    const profile = project ? await readProfile(project.path, staffId) : null;
    return project && profile ? readPortrait(project.path, profile) : null;
  }

  /** `createWorktree`: vai abrir uma sessão agora, então a worktree da ficha precisa existir. */
  private async context(project: Project, profile: StaffProfile, createWorktree = false): Promise<LaunchContext> {
    // Quem pode contratar vê os cargos prontos (roleId). Se a leitura falhar, a ficha sai sem a lista.
    const roles = profile.canHire
      ? await listRoles().then(
          (rs) => rs.map((r) => ({ id: r.id, label: r.label })),
          () => null,
        )
      : null;
    const [config, managers, servers, worktree, everyone] = await Promise.all([
      readConfig(),
      Promise.all(profile.reportsTo.map((id) => readProfile(project.path, id))),
      // O ssh_config dele é refeito a cada sessão e a cada mudança na ficha, só com as conexões dela:
      // vale o que está no .vps/config.json agora (e tirar da ficha corta o acesso).
      writeStaffSshConfig(project.path, profile.id, profile.servers).then(() => (profile.servers.length ? allServers(project.path, this.opts.vault) : [])),
      !profile.worktree
        ? null
        : createWorktree
          ? (this.opts.ensureWorktree ?? ensureWorktree)(project.path, profile.id)
          : worktreeFor(project.path, profile.id),
      listProjectStaff(project.path, project.id),
    ]);
    // Sem a leitura das skills, a ficha sai sem a marcação de "não existe mais" (como a lista de cargos, ver `roles`).
    // Nome antigo convertido com as skills do projeto e as da worktree (a conversa abre nela, como no lançamento; ver prepareRun).
    const sources = await this.skillSources(project).catch(() => null);
    if (sources) {
      const inWorktree = worktree ? await listSkillDirs(path.join(worktree.path, '.claude', 'skills')) : [];
      await this.convertOpenedSkills(project, profile, { ...sources, projectSkills: [...sources.projectSkills, ...inWorktree] });
    }
    await this.convertOpenedMcps(project, profile);
    return {
      company: config.companyName,
      // O workspace do projeto (aba do quadro) entra na ficha como contexto (cliente, área…).
      workspace: workspaceOf(config, project.id)?.name ?? null,
      // A pasta, não o apelido: a ficha grava este nome dentro do projeto (`Projeto: …`).
      projectName: path.basename(project.path),
      projectPath: project.path,
      managerNames: managers.filter((m): m is StaffProfile => !!m).map((m) => `${m.name} (${m.role})`),
      // A sandbox do Codex só alcança 127.0.0.2: a ficha dele cita esse endereço.
      mycoUrl: profile.engine === 'codex' ? (this.opts.codexUrl ?? this.opts.mycoUrl) : this.opts.mycoUrl,
      // O MCP da memória pessoal sai da sandbox: o Club pelo loopback, mesmo no Codex (ver memoriaLaunchOf).
      loopbackUrl: this.opts.mycoUrl,
      runDir: this.opts.runDir,
      claudeConfigFile: this.opts.claudeConfigFile,
      worktree,
      servers,
      // As chaves de todas as conexões SSH do projeto: nenhum funcionário precisa ler uma (quem lê é o ssh).
      serverKeys: await keyFilesOf(project.path),
      // As skills que existem agora (Global e do projeto): a conversa marca, esconde e avisa as que sumiram (ver skillAccess.ts).
      ...(sources ?? {}),
      codex: config.codexReview,
      internetAccess: config.internetAccess,
      // "Permitir que o GPT use meu Chrome": lida ao abrir a conversa (o MCP do Chrome entra só se ligada, ver prepareCodexRun).
      codexBrowser: config.codexBrowser,
      // Os repos extras que o dono declarou: o myco-git os recebe na política da conversa (só o Club a grava).
      repos: await this.opts.repos?.(project.id),
      // O navegador do funcionário não abre a tela do Club (hook e --blocked-origins); lida ao abrir a conversa.
      clubGuard: config.clubGuard,
      // As origens registradas que servem a tela do Club (o Vite do dev): entram no --blocked-origins do Codex e do navegador limpo (o hook do Claude relê a cada chamada).
      clubPorts: registeredClubPorts(),
      // Claude contratado por gestor no Codex (selo `claude`) e ainda no "Pede tudo": a ficha conta o porquê.
      lockedByCodexManager: profile.autonomy === 'manual' && profile.engine !== 'codex' && (await readSeal(this.opts.runDir, project.path, profile.id))?.engine === 'claude',
      // A equipe dele: quem reporta a ele (os temporários encerrados já saíram do quadro, mas a ficha
      // não sabe disso; ficam de fora os que têm `ended`).
      team: everyone
        .filter((s) => s.id !== profile.id && s.reportsTo.includes(profile.id) && !s.ended)
        .map((s) => ({ id: s.id, name: s.name, role: s.role, mission: s.mission, ...(s.temporary && { temporary: true }) })),
      ...(roles && { roles }),
      // A seção Consulta da ficha: só com vínculo liberado a ele (o dono ligou, pela tela); sem vínculo ou sem a leitura, a ficha sai como antes.
      ...(await this.consultFicha(project, profile)),
    };
  }

  /**
   * Nomes antigos (sem escopo) de MCP viram refs ao salvar (contratar, editar, copiar): Projeto se existe lá, senão Global (ver resolveLegacyMcp).
   * `null` (todos) não muda. Se não der para ler os MCPs, recusa: converter no escuro mandaria um nome do projeto para a Global. O mesmo nome
   * na Global e no Projeto também recusa: a conversa sobe um servidor por nome.
   */
  private async mcpRefsOf(project: Project, mcps: string[] | null): Promise<string[] | null> {
    if (mcps === null) return null;
    let out = mcps;
    if (mcps.some((m) => !isMcpRef(m))) {
      const known = await knownMcpNames(project.path, this.opts.claudeConfigFile).catch(() => {
        throw new StaffError('não consegui ler os MCPs agora: tente de novo');
      });
      out = convertMcps(mcps, known).mcps ?? [];
    }
    const dup = duplicateMcpNames(out);
    if (dup.length) throw new StaffError(`MCP ${dup.join(', ')}: marcado na Global e no Projeto; marque só um (a conversa sobe um servidor por nome)`);
    return out;
  }

  /**
   * A ficha aberta numa conversa, com nome antigo de MCP (ainda não migrada): converte e grava só o que mudou. Sem conseguir ler os MCPs, deixa
   * como está (o lançamento entende o nome antigo do mesmo jeito, ver loadedOf). Lê a ficha do disco de novo para não regravar por cima de uma
   * edição mais nova; o `profile` de quem chama também recebe as refs.
   */
  private async convertOpenedMcps(project: Project, profile: StaffProfile): Promise<void> {
    if (!profile.mcps?.some((m) => !isMcpRef(m))) return;
    const known = await knownMcpNames(project.path, this.opts.claudeConfigFile).catch(() => null);
    if (!known) return;
    const fresh = await readProfile(project.path, profile.id);
    if (fresh?.mcps?.some((m) => !isMcpRef(m))) {
      const next = { ...fresh, mcps: convertMcps(fresh.mcps, known).mcps };
      await saveProfile(project.path, next);
      await carrySeal(this.opts.runDir, project.path, fresh, next); // a conversão do nome antigo não é uma ficha mexida por fora
    }
    profile.mcps = convertMcps(profile.mcps, known).mcps;
  }

  /** Os projetos que o dono liberou a `profile` consultar, para a ficha (ver `FichaContext.consult`). Falha na leitura: sem a seção. */
  private async consultFicha(project: Project, profile: StaffProfile): Promise<Pick<LaunchContext, 'consult'>> {
    const targets = await this.opts.consultTargets?.(project.id, profile.id).catch(() => []);
    return targets?.length ? { consult: { targets } } : {};
  }

  /**
   * As skills que existem agora: a Global (conta e sincronizadas) e a do projeto. Erro na leitura: a quem chama decide (ver `context`
   * e `skillRefsOf`).
   */
  private async skillSources(project: Project): Promise<{ globalSkills: SkillSource[]; projectSkills: SkillSource[] }> {
    return skillSourcesOf(this.adapter, project.id);
  }

  /**
   * Nomes antigos (sem escopo) da ficha viram refs ao salvar (contratar, editar, copiar). Sem nome antigo, não lê nada. Se não der para
   * ler as skills, recusa: convertir no escuro mandaria um nome do projeto para a Global.
   */
  private async skillRefsOf(project: Project, skills: string[]): Promise<string[]> {
    if (!skills.some((s) => !isSkillRef(s))) return skills;
    const sources = await this.skillSources(project).catch(() => {
      throw new StaffError('não consegui ler as skills agora: tente de novo');
    });
    return convertSkills(skills, knownNamesOf(sources)).skills;
  }

  /**
   * A ficha aberta numa conversa, com nome antigo (ainda não migrada): converte e grava só o que mudou. Lê a ficha do disco de novo
   * para não regravar por cima de uma edição mais nova; o `profile` de quem chama também recebe as refs.
   */
  private async convertOpenedSkills(project: Project, profile: StaffProfile, sources: { globalSkills: SkillSource[]; projectSkills: SkillSource[] }): Promise<void> {
    if (!profile.skills.some((s) => !isSkillRef(s))) return;
    const converted = convertSkills(profile.skills, knownNamesOf(sources)).skills;
    const fresh = await readProfile(project.path, profile.id);
    if (fresh && fresh.skills.some((s) => !isSkillRef(s))) await saveProfile(project.path, { ...fresh, skills: convertSkills(fresh.skills, knownNamesOf(sources)).skills });
    profile.skills = converted;
  }

  /** A conversa está na ficha de alguém deste projeto? Vale também a de worktree do mesmo projeto, cujo transcript fica em outra pasta. */
  async ownsSession(projectId: string, sessionId: string): Promise<boolean> {
    const project = await this.project(projectId);
    if (!project) return false;
    return (await listProjectStaff(project.path, project.id)).some((s) => s.sessions.some((x) => x.id === sessionId));
  }

  /**
   * Pode `managerId` passar trabalho para `staffId`? Só para quem reporta a ele (a API não deixa um
   * funcionário mandar tarefa para quem não é da equipe dele).
   */
  async isManagerOf(projectId: string, managerId: string, staffId: string): Promise<boolean> {
    const project = await this.project(projectId);
    const target = project ? await readProfile(project.path, staffId) : null;
    return !!target && target.reportsTo.includes(managerId) && !!(await readProfile(project!.path, managerId));
  }

  private async project(id: string): Promise<Project | null> {
    const p = (await this.adapter.listProjects()).find((x) => x.id === id);
    return p && p.exists ? p : null;
  }
}

export { StaffError };
