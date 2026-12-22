import { createHash } from 'node:crypto';
import type { Dirent } from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { StaffProfile } from '../../shared/model';
import {
  PROJECT_BACKUP_KEEP,
  PROJECT_FORMAT,
  PROJECT_MAX_BYTES,
  PROJECT_VERSION,
  type ProjectImportAction,
  type ProjectImportItem,
  type ProjectImportKind,
  type ProjectImportPreview,
  type ProjectImportResult,
} from '../../shared/projectConfig';
import { CODEX_AGENT_NAME } from '../chat/codexArgs';
import { findSecret } from '../chat/secrets';
import { NAME as SKILL_NAME } from '../adapters/claude/skillWrite';
import { GUIDE_CHECK_PATH, SHOWCASE_CHECK_PATH } from '../projectGuide';
import { listSkillDirs } from '../skillAccess';
import type { VaultOptions } from '../secretVault';
import { readBoardCardWorktree, readBoardCommit, readBoardConfig, readBoardWriter, writeBoardCardWorktree, writeBoardCommit, writeBoardConfig, writeBoardWriter } from '../boardConfig';
import { ConnectionInput, readConnections, setConnectionsWithoutKey, vpsConfigFile } from './servers';
import { FtpInput, ftpConnectionsFile, readFtpConnections, setFtpConnectionsWithoutSecret } from './ftp';
import { PERSON_ID, PERSON_MEMORY_MAX_BYTES, PERSON_MEMORY_MAX_LINES, readPersonMemory, savePersonMemory } from './personalMemory';
import { AUTONOMY, assertProfileRules, ensureMemory, fichaFile, listProjectStaff, memoryDir, memoryFile, profileFile, readProfile, SAFE_ID, saveProfile, StaffError, writeAtomic } from './store';
import { buildTeamExport, planTeamImport, readSkillDir, safeSkillPath, StaffFile, TEAM_FORMAT, TEAM_VERSION, type TeamFile } from './teamExport';

// Configuração do projeto em um arquivo (`claudios-club-project`, versão 1): fichas com id e memória, memórias pessoais das pessoas
// da equipe, skills e agents do projeto, guia, vitrine, quadro e conexões SEM segredo. Fora do arquivo: tarefas, anexos, cofre,
// worktrees e as skills Globais (`~/.claude/skills`: gravar lá mudaria todos os projetos).
//
// Exportar só lê. Importar tem duas partes: `planProject` confere o arquivo inteiro item a item e não grava nada (é a prévia);
// `applyProject` grava, depois de guardar a cópia de segurança do que vai ser sobrescrito (`.myco/config-backups/<data>/`, com
// `manifest.json` para restaurar à mão e `backup.json` no formato do arquivo, para restaurar pela rota). Qualquer falha no meio
// volta o que já foi gravado.

const MAX_JSON = 256 * 1024;
const MAX_FILE = 200 * 1024;
const MAX_TREE_FILES = 50;
const MAX_TREE_TOTAL = 1024 * 1024;
const MAX_STAFF = 50;
const MAX_SKILLS = 100;
const MAX_AGENTS = 100;
const MAX_CONNECTIONS = 100;
const MAX_PEOPLE = 50;
const BOARD_KEY = '.myco/board.json';
/** Caractere de controle (tab e quebra de linha passam): a memória pessoal não aceita. */
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const CHECK = z.object({ sha: z.string().regex(/^[0-9a-f]{7,40}$/, 'sha inválido'), at: z.string().max(40) });
const BOARD = z.object({
  autoReview: z.boolean(),
  reviewerId: z.string().max(100).nullable(),
  autoCommit: z.boolean(),
  singleWriter: z.boolean(),
  cardWorktree: z.boolean(),
});
const FILE_TEXT = z.object({ path: z.string().min(1).max(300), content: z.string().max(MAX_FILE) });
const SKILL = z.object({ name: z.string().max(80), files: z.array(FILE_TEXT).min(1).max(MAX_TREE_FILES) });
const AGENT = z.object({ name: z.string().max(80), content: z.string().max(MAX_FILE) });
const SSH = ConnectionInput.pick({ name: true, host: true, port: true, remoteRoot: true }).extend({ user: ConnectionInput.shape.user.nullable() });
const FTP = FtpInput.omit({ password: true });
const STAFF = StaffFile.extend({
  id: z.string().max(100),
  personId: z.string().max(60).nullable().default(null),
  memory: z.object({ text: z.string().max(MAX_JSON), dir: z.array(FILE_TEXT).max(MAX_TREE_FILES).default([]) }).nullable().default(null),
});

const PROJECT_BODY = z.object({
  staff: z.array(STAFF).max(MAX_STAFF).default([]),
  projectSkills: z.array(SKILL).max(MAX_SKILLS).default([]),
  agents: z.array(AGENT).max(MAX_AGENTS).default([]),
  guide: CHECK.nullable().default(null),
  showcase: CHECK.nullable().default(null),
  board: BOARD.nullable().default(null),
  connections: z
    .object({ ssh: z.array(SSH).max(MAX_CONNECTIONS).default([]), ftp: z.array(FTP).max(MAX_CONNECTIONS).default([]) })
    .default({ ssh: [], ftp: [] }),
  personalMemories: z.array(z.object({ personId: z.string().max(60), text: z.string().max(MAX_JSON) })).max(MAX_PEOPLE).default([]),
});

export type ProjectStaff = z.infer<typeof STAFF>;
type FileText = z.infer<typeof FILE_TEXT>;
type SkillIn = z.infer<typeof SKILL>;
type AgentIn = z.infer<typeof AGENT>;
type SshIn = z.infer<typeof SSH>;
type FtpIn = z.infer<typeof FTP>;
type CheckIn = z.infer<typeof CHECK>;
type BoardIn = z.infer<typeof BOARD>;
/** O corpo do arquivo, sem o cabeçalho (formato, versão, data). */
export type ProjectBody = z.infer<typeof PROJECT_BODY>;

/** O que um item de equipe leva da origem e o que a importação mantém do destino. */
export interface ProjectDeps {
  projectId: string;
  /** Pasta do projeto. */
  root: string;
  /** MYCO_HOME (as memórias pessoais ficam em `people/`). */
  homeDir: string;
  /** Skills Globais, só para o planTeamImport conferir nomes (a importação nunca grava nelas). */
  globalDir: string;
  localMcps: readonly string[];
  vault?: VaultOptions;
  isWorking: (staffId: string) => boolean;
  countProjectsWith: (personId: string) => Promise<number>;
}

export interface Selection {
  staff: Set<string>;
  skills: Set<string>;
  agents: Set<string>;
  guide: boolean;
  showcase: boolean;
  board: boolean;
  ssh: Set<string>;
  ftp: Set<string>;
  people: Set<string>;
}

export interface PlannedProfile {
  profile: StaffProfile;
  memory: { text: string; dir: FileText[] } | null;
  isNew: boolean;
}

export interface ProjectPlan {
  preview: ProjectImportPreview;
  staff: PlannedProfile[];
  skills: SkillIn[];
  agents: AgentIn[];
  guide: CheckIn | null;
  showcase: CheckIn | null;
  board: BoardIn | null;
  ssh: SshIn[];
  ftp: FtpIn[];
  people: Array<{ personId: string; text: string }>;
  /** Tudo o que a importação pode tocar (caminhos absolutos). Entra no `planHash`. */
  targets: Set<string>;
  busy: boolean;
  /** O que já existia e vai ser sobrescrito (vai para a cópia de segurança). */
  overwritten: Selection;
}

export interface ProjectHooks {
  checkModel: (engine: 'claude' | 'codex', model: string | null) => Promise<void>;
  seal: (profile: StaffProfile) => Promise<void>;
  writeFicha: (profile: StaffProfile) => Promise<void>;
}

/** O arquivo não bate com o que a prévia viu: a importação não grava (o projeto mudou depois da prévia). */
export class ProjectConfigConflict extends StaffError {}

const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const relOf = (root: string, abs: string) => path.relative(root, abs).split(path.sep).join('/');
const isInside = (dir: string, abs: string) => abs.startsWith(dir + path.sep);

async function readBuf(file: string): Promise<Buffer | null> {
  return fs.readFile(file).catch(() => null);
}

async function readText(file: string): Promise<string | null> {
  const buf = await readBuf(file);
  return buf === null ? null : buf.toString('utf8');
}

async function isFile(file: string): Promise<boolean> {
  return fs.stat(file).then((s) => s.isFile(), () => false);
}

async function isDir(dir: string): Promise<boolean> {
  return fs.stat(dir).then((s) => s.isDirectory(), () => false);
}

/** Caminhos de todos os arquivos de uma pasta (recursivo). Pasta que não existe: lista vazia. */
async function listFiles(dir: string, rel = '', out: string[] = []): Promise<string[]> {
  const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch((): Dirent[] => []);
  for (const e of entries) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await listFiles(dir, p, out);
    else out.push(path.join(dir, p));
  }
  return out;
}

/** Hash do estado de cada caminho (ausente conta como estado). É o `planHash`: muda se qualquer alvo mudar. */
async function digestOf(files: Iterable<string>): Promise<string> {
  const rows: string[] = [];
  for (const f of [...files].sort()) {
    const buf = await readBuf(f);
    rows.push(`${f}|${buf === null ? 'ausente' : sha(buf)}`);
  }
  return sha(rows.join('\n'));
}

/** Confere o arquivo inteiro (formato, versão, tamanho e forma). Problema de forma recusa o arquivo todo, com o primeiro motivo. */
export function parseProjectFile(raw: unknown): ProjectBody {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new StaffError('arquivo inválido: o conteúdo não é um objeto');
  if (JSON.stringify(raw).length > PROJECT_MAX_BYTES) throw new StaffError('arquivo grande demais (máx. 4 MB)');
  const head = raw as { format?: unknown; version?: unknown };
  if (head.format !== PROJECT_FORMAT) throw new StaffError('não é um arquivo de projeto do Claudio’s Club');
  if (head.version !== PROJECT_VERSION) throw new StaffError(`versão do arquivo não suportada (esta versão lê a ${PROJECT_VERSION})`);
  const parsed = PROJECT_BODY.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    throw new StaffError(i ? (i.path.length ? `${i.path.join('.')}: ` : '') + i.message : 'arquivo inválido');
  }
  return parsed.data;
}

// ---- exportar ----

async function memoryOf(root: string, id: string, name: string): Promise<ProjectStaff['memory']> {
  const text = await readText(memoryFile(root, id));
  const dir = memoryDir(root, id);
  const files: FileText[] = [];
  if (await isDir(dir)) await readSkillDir(dir, `memória de ${name}`, '', files);
  if (text === null && !files.length) return null;
  return { text: text ?? '', dir: files };
}

/** O corpo do arquivo com o que está na pasta (ou só o `sel`, para a cópia de segurança). Sem segredo checado aqui: quem chama checa. */
export async function collectProject(d: ProjectDeps, sel?: Selection): Promise<ProjectBody> {
  const want = (set: Set<string> | undefined, v: string) => !sel || !!set?.has(v);
  const staff = (await listProjectStaff(d.root, d.projectId)).filter((p) => want(sel?.staff, p.id));
  const team: TeamFile = await buildTeamExport(staff, { globalSkills: [] });
  const out: ProjectStaff[] = [];
  for (const [i, p] of staff.entries()) {
    out.push({ ...team.staff[i]!, id: p.id, personId: p.personId ?? null, memory: await memoryOf(d.root, p.id, p.name) });
  }

  const projectSkills: SkillIn[] = [];
  for (const s of await listSkillDirs(path.join(d.root, '.claude', 'skills'))) {
    if (!want(sel?.skills, s.name)) continue;
    const files: FileText[] = [];
    await readSkillDir(s.dir, s.name, '', files);
    files.sort((a, b) => a.path.localeCompare(b.path));
    projectSkills.push({ name: s.name, files });
  }

  const agents: AgentIn[] = [];
  const agentsDir = path.join(d.root, '.claude', 'agents');
  const agentEntries = await fs.readdir(agentsDir, { withFileTypes: true }).catch((): Dirent[] => []);
  for (const e of agentEntries) {
    if (!e.isFile() || !e.name.endsWith('.md')) continue;
    const name = e.name.slice(0, -3);
    if (!CODEX_AGENT_NAME.test(name) || !want(sel?.agents, name)) continue;
    const content = await readText(path.join(agentsDir, e.name));
    if (content !== null) agents.push({ name, content });
  }

  const check = async (rel: string): Promise<CheckIn | null> => {
    const raw = await readText(path.join(d.root, rel));
    if (raw === null) return null;
    const parsed = CHECK.safeParse(parseJson(raw));
    return parsed.success ? parsed.data : null;
  };
  const boardRaw = await isFile(path.join(d.root, BOARD_KEY));
  const board: ProjectBody['board'] =
    boardRaw && (!sel || sel.board)
      ? {
          autoReview: (await readBoardConfig(d.root)).autoReview,
          reviewerId: (await readBoardConfig(d.root)).reviewerId,
          autoCommit: (await readBoardCommit(d.root)).autoCommit,
          singleWriter: (await readBoardWriter(d.root)).singleWriter,
          cardWorktree: (await readBoardCardWorktree(d.root)).cardWorktree,
        }
      : null;

  const ssh = (await readConnections(d.root))
    .filter((c) => want(sel?.ssh, c.name))
    .map((c) => ({ name: c.name, host: c.host, port: c.port, user: c.user ?? null, remoteRoot: c.remoteRoot ?? null }));
  const ftp = (await readFtpConnections(d.root, d.vault))
    .filter((c) => want(sel?.ftp, c.name))
    .map((c) => ({ name: c.name, protocol: c.protocol, host: c.host, port: c.port, user: c.user, remoteRoot: c.remoteRoot ?? null }));

  const personalMemories: ProjectBody['personalMemories'] = [];
  for (const id of new Set(staff.map((p) => p.personId).filter((x): x is string => !!x))) {
    if (!want(sel?.people, id)) continue;
    const m = await readPersonMemory(id);
    if ((m.status === 'ok' || m.status === 'fallback') && m.text) personalMemories.push({ personId: id, text: m.text });
  }

  return {
    staff: out,
    projectSkills,
    agents,
    guide: !sel || sel.guide ? await check(GUIDE_CHECK_PATH) : null,
    showcase: !sel || sel.showcase ? await check(SHOWCASE_CHECK_PATH) : null,
    board,
    connections: { ssh, ftp },
    personalMemories,
  };
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/** O arquivo de exportação. Recusa, sem devolver nada, se algum texto tiver segredo (a mesma checagem da equipe). */
export async function exportProject(d: ProjectDeps, now = new Date()): Promise<ProjectBody & { format: string; version: number; exportedAt: string }> {
  const body = await collectProject(d);
  const checks: Array<[string, unknown]> = [
    ['fichas', body.staff.map((s) => s.memory)],
    ['skills do projeto', body.projectSkills],
    ['agents', body.agents],
    ['memórias pessoais', body.personalMemories],
  ];
  for (const [where, value] of checks) {
    const hit = findSecret(JSON.stringify(value));
    if (hit) throw new StaffError(`${where}: ${hit.label} no texto. Tire o segredo antes (nada foi exportado)`);
  }
  return { format: PROJECT_FORMAT, version: PROJECT_VERSION, exportedAt: now.toISOString(), ...body };
}

// ---- prévia (planejar a importação, sem gravar) ----

function idMotivo(id: string): string | null {
  if (SAFE_ID.test(id)) return null;
  if (id.length > 40) return `o id tem ${id.length} caracteres (máximo 40): renomeie a ficha no Club antes de exportar`;
  return 'id inválido (só letras minúsculas, números e hífen)';
}

function teamOf(list: ProjectStaff[]) {
  return {
    format: TEAM_FORMAT,
    version: TEAM_VERSION,
    exportedAt: '',
    staff: list.map(({ id: _i, personId: _p, memory: _m, ...team }) => team),
    skills: [],
  };
}

/** Motivo para recusar uma ficha, ou null. Checa id, pessoa, memória (segredo e caminho) e as regras da equipe (planTeamImport). */
async function staffMotivo(s: ProjectStaff, d: ProjectDeps): Promise<string | null> {
  const id = idMotivo(s.id);
  if (id) return id;
  if (s.personId !== null && !PERSON_ID.test(s.personId)) return 'id de pessoa inválido';
  if (s.memory) {
    for (const t of [s.memory.text, ...s.memory.dir.map((f) => f.content)]) {
      const hit = findSecret(t);
      if (hit) return `memória de ${s.name}: ${hit.label} no texto. Tire o segredo antes`;
    }
    for (const f of s.memory.dir) if (!safeSkillPath(f.path)) return `memória de ${s.name}: caminho recusado (${f.path.slice(0, 60)})`;
  }
  try {
    await planTeamImport(teamOf([s]), { globalDir: d.globalDir, localMcps: d.localMcps });
  } catch (err) {
    return msg(err);
  }
  return null;
}

function skillMotivo(k: SkillIn): string | null {
  if (!SKILL_NAME.test(k.name)) return 'nome de skill inválido';
  const seen = new Set<string>();
  let total = 0;
  for (const f of k.files) {
    const p = safeSkillPath(f.path);
    if (!p) return `caminho recusado (${f.path.slice(0, 60)}): só caminho relativo dentro da pasta da skill`;
    if (seen.has(p)) return `arquivo repetido (${p})`;
    seen.add(p);
    const size = Buffer.byteLength(f.content, 'utf8');
    if (size > MAX_FILE) return `${p} é grande demais (máx. 200 KB)`;
    total += size;
    const hit = findSecret(f.content);
    if (hit) return `${hit.label} no texto de ${p}. Tire o segredo antes`;
  }
  if (!seen.has('SKILL.md')) return 'falta o SKILL.md';
  if (total > MAX_TREE_TOTAL) return 'skill grande demais (máx. 1 MB no total)';
  return null;
}

function agentMotivo(a: AgentIn): string | null {
  if (!CODEX_AGENT_NAME.test(a.name)) return 'nome de agent inválido (letras, números, _ e -, até 64)';
  const hit = findSecret(a.content);
  if (hit) return `${hit.label} no texto. Tire o segredo antes`;
  return null;
}

/** Diferenças da ficha que merecem aviso antes de gravar: autonomia, MCPs, acesso, servidores e motor/modelo. */
function privilegeFlags(src: ProjectStaff, merged: StaffProfile, existing: StaffProfile | null): string[] {
  const flags: string[] = [];
  if (merged.autonomy !== src.autonomy) flags.push(`arquivo pede autonomia ${src.autonomy}; entra como ${merged.autonomy}`);
  if (existing && existing.autonomy !== merged.autonomy) flags.push(`autonomia ${existing.autonomy} → ${merged.autonomy}`);
  if (!existing && AUTONOMY.indexOf(merged.autonomy) > AUTONOMY.indexOf('acceptEdits')) flags.push(`ficha nova com autonomia ${merged.autonomy}`);
  const before = existing?.mcps ?? [];
  if (merged.mcps === null) flags.push('usa todos os MCPs do projeto');
  else {
    const added = merged.mcps.filter((m) => !before.includes(m));
    if (added.length) flags.push(`ganha MCP: ${added.join(', ')}`);
  }
  if (existing && JSON.stringify(existing.mcpAccess ?? null) !== JSON.stringify(merged.mcpAccess ?? null)) flags.push('acesso aos MCPs muda');
  if (existing && existing.servers.length) flags.push(`mantém ${existing.servers.length} servidor(es) deste projeto`);
  const oldEngine = existing ? (existing.engine ?? 'claude') : null;
  const oldModel = existing ? (existing.model ?? null) : null;
  if (!existing) flags.push(`motor ${merged.engine}${merged.model ? `, modelo ${merged.model}` : ''}`);
  else if (oldEngine !== merged.engine || oldModel !== (merged.model ?? null)) {
    flags.push(`motor/modelo: ${oldEngine}/${oldModel ?? 'padrão'} → ${merged.engine}/${merged.model ?? 'padrão'}`);
  }
  return flags;
}

/** A ficha que vai para o disco. Ficha existente: a origem manda nos campos de definição; servidores, sessões, retrato etc. ficam. */
function profileOf(p: PlannedProfileInput, src: ProjectStaff, existing: StaffProfile | null, d: ProjectDeps, reportsTo: string[], now: string): StaffProfile {
  const i = p.input;
  const personId = src.personId ?? existing?.personId;
  if (existing) {
    return {
      ...existing,
      name: i.name,
      role: i.role,
      mission: i.mission,
      rules: i.rules,
      doneWhen: i.doneWhen,
      autonomy: i.autonomy,
      engine: i.engine,
      model: i.model,
      effort: i.effort,
      personality: i.personality,
      playbook: i.playbook,
      worktree: i.worktree,
      agents: i.agents,
      skills: i.skills,
      mcps: i.mcps,
      mcpAccess: i.mcpAccess ?? existing.mcpAccess,
      reportsTo,
      routines: p.routines,
      ...(personId && { personId }),
      updatedAt: now,
    };
  }
  const { portraitDataUrl: _portrait, ...fields } = i;
  return {
    ...fields,
    id: src.id,
    projectId: d.projectId,
    ...(personId && { personId }),
    reportsTo,
    routines: p.routines,
    portrait: null,
    sessions: [],
    createdAt: now,
    updatedAt: now,
  } as StaffProfile;
}

type PlannedProfileInput = Awaited<ReturnType<typeof planTeamImport>>['staff'][number];

async function fileOrDirExists(p: string): Promise<boolean> {
  return (await isFile(p)) || (await isDir(p));
}

/**
 * Confere o arquivo inteiro item a item e diz o que entra, o que sobrescreve e o que é recusado (com motivo). Não grava nada.
 * `planHash` é o hash do estado atual de tudo o que a importação tocaria: a importação recalcula e recusa se mudou.
 */
export async function planProject(raw: unknown, d: ProjectDeps, now = new Date()): Promise<ProjectPlan> {
  const file = parseProjectFile(raw);
  const items: ProjectImportItem[] = [];
  const warnings: string[] = [];
  const recadastrar: string[] = [];
  const overwritten: Selection = {
    staff: new Set(),
    skills: new Set(),
    agents: new Set(),
    guide: false,
    showcase: false,
    board: false,
    ssh: new Set(),
    ftp: new Set(),
    people: new Set(),
  };
  const refuse = (kind: ProjectImportKind, key: string, motivo: string) => items.push({ kind, key, action: 'recusado', motivo, flags: [] });
  const add = (kind: ProjectImportKind, key: string, action: ProjectImportAction, flags: string[] = []) => items.push({ kind, key, action, flags });
  let busy = false;
  const busyTargets: Array<{ id: string; memory: ProjectStaff['memory'] }> = [];

  // Fichas: cada uma confere sozinha; o que sobra vai junto para planTeamImport (ciclo de gestor, regra de equipe).
  const seen = new Set<string>();
  let candidates: ProjectStaff[] = [];
  for (const s of file.staff) {
    const motivo = seen.has(s.id) ? 'id repetido no arquivo' : await staffMotivo(s, d);
    seen.add(s.id);
    if (motivo) refuse('ficha', s.id, motivo);
    else candidates.push(s);
  }
  let planned: Awaited<ReturnType<typeof planTeamImport>>['staff'] = [];
  if (candidates.length) {
    try {
      const out = await planTeamImport(teamOf(candidates), { globalDir: d.globalDir, localMcps: d.localMcps });
      planned = out.staff;
      warnings.push(...out.warnings);
    } catch (err) {
      for (const s of candidates) refuse('ficha', s.id, `conjunto de fichas: ${msg(err)}`);
      candidates = [];
    }
  }
  const byRef = new Map(candidates.map((s) => [s.ref, s]));
  const idOf = new Map(candidates.map((s) => [s.ref, s.id]));
  const staffPlan: PlannedProfile[] = [];
  for (const p of planned) {
    const src = byRef.get(p.ref)!;
    const existing = await readProfile(d.root, src.id);
    if (existing && d.isWorking(src.id)) {
      busy = true;
      // Os arquivos dela entram no planHash mesmo assim: o estado de "trabalhando" não muda o que a prévia viu no disco.
      busyTargets.push({ id: src.id, memory: src.memory });
      refuse('ficha', src.id, `${existing.name} está trabalhando numa conversa agora: espere terminar`);
      continue;
    }
    const reportsTo = p.reportsTo.map((r) => idOf.get(r)).filter((x): x is string => !!x);
    const profile = profileOf(p, src, existing, d, reportsTo, now.toISOString());
    try {
      assertProfileRules({ engine: profile.engine, servers: profile.servers, effort: profile.effort, sshWrite: profile.sshWrite }, []);
    } catch (err) {
      refuse('ficha', src.id, msg(err));
      continue;
    }
    add('ficha', src.id, existing ? 'sobrescreve' : 'entra', privilegeFlags(src, profile, existing));
    if (existing) overwritten.staff.add(src.id);
    staffPlan.push({ profile, memory: src.memory, isNew: !existing });
  }

  // Skills e agents do projeto (nunca as Globais).
  const skills: SkillIn[] = [];
  const skillNames = new Set<string>();
  for (const k of file.projectSkills) {
    const motivo = skillNames.has(k.name) ? 'skill repetida no arquivo' : skillMotivo(k);
    skillNames.add(k.name);
    if (motivo) {
      refuse('skill', k.name, motivo);
      continue;
    }
    const exists = await isDir(path.join(d.root, '.claude', 'skills', k.name));
    add('skill', k.name, exists ? 'sobrescreve' : 'entra');
    if (exists) overwritten.skills.add(k.name);
    skills.push(k);
  }
  const agents: AgentIn[] = [];
  const agentNames = new Set<string>();
  for (const a of file.agents) {
    const motivo = agentNames.has(a.name) ? 'agent repetido no arquivo' : agentMotivo(a);
    agentNames.add(a.name);
    if (motivo) {
      refuse('agente', a.name, motivo);
      continue;
    }
    const exists = await isFile(path.join(d.root, '.claude', 'agents', `${a.name}.md`));
    add('agente', a.name, exists ? 'sobrescreve' : 'entra');
    if (exists) overwritten.agents.add(a.name);
    agents.push(a);
  }

  // Guia, vitrine e quadro.
  const guideExists = await isFile(path.join(d.root, GUIDE_CHECK_PATH));
  const showcaseExists = await isFile(path.join(d.root, SHOWCASE_CHECK_PATH));
  if (file.guide) {
    add('guia', GUIDE_CHECK_PATH, guideExists ? 'sobrescreve' : 'entra');
    if (guideExists) overwritten.guide = true;
  }
  if (file.showcase) {
    add('vitrine', SHOWCASE_CHECK_PATH, showcaseExists ? 'sobrescreve' : 'entra');
    if (showcaseExists) overwritten.showcase = true;
  }
  let board = file.board;
  if (board) {
    const ids = new Set([...(await listProjectStaff(d.root, d.projectId)).map((p) => p.id), ...candidates.map((s) => s.id)]);
    const motivo =
      board.autoReview && !board.reviewerId
        ? 'revisão automática ligada sem revisor'
        : board.reviewerId && !ids.has(board.reviewerId)
          ? `o revisor ${board.reviewerId} não está na equipe`
          : null;
    if (motivo) {
      refuse('quadro', BOARD_KEY, motivo);
      board = null;
    } else {
      const exists = await isFile(path.join(d.root, BOARD_KEY));
      const flags = board.autoCommit ? ['liga o commit automático: cada tarefa pronta vira commit'] : [];
      add('quadro', BOARD_KEY, exists ? 'sobrescreve' : 'entra', flags);
      if (exists) overwritten.board = true;
    }
  }

  // Conexões: SSH e FTP, sem chave nem senha. Nome que é de um tipo e do outro recusa.
  const sshLocal = await readConnections(d.root);
  const ftpLocal = await readFtpConnections(d.root, d.vault);
  const lower = (xs: string[]) => new Set(xs.map((x) => x.toLowerCase()));
  const sshAll = lower([...sshLocal.map((c) => c.name), ...file.connections.ssh.map((c) => c.name)]);
  const ftpAll = lower([...ftpLocal.map((c) => c.name), ...file.connections.ftp.map((c) => c.name)]);
  const seenConn = new Set<string>();
  const ssh: SshIn[] = [];
  const ftp: FtpIn[] = [];
  const connOk = (name: string, other: Set<string>): string | null => {
    const low = name.toLowerCase();
    if (seenConn.has(low)) return 'nome repetido no arquivo';
    if (other.has(low)) return 'já existe uma conexão do outro tipo (SSH ou FTP) com este nome';
    seenConn.add(low);
    return null;
  };
  for (const c of file.connections.ssh) {
    const motivo = connOk(c.name, ftpAll);
    if (motivo) {
      refuse('conexao', c.name, motivo);
      continue;
    }
    const exists = sshLocal.some((x) => x.name === c.name);
    add('conexao', c.name, exists ? 'sobrescreve' : 'entra', ['SSH sem chave: recadastrar', ...(c.user ? [] : ['sem usuário'])]);
    if (exists) overwritten.ssh.add(c.name);
    recadastrar.push(`${c.name} (chave SSH)`);
    ssh.push(c);
  }
  for (const c of file.connections.ftp) {
    const motivo = connOk(c.name, sshAll);
    if (motivo) {
      refuse('conexao', c.name, motivo);
      continue;
    }
    const exists = ftpLocal.some((x) => x.name === c.name);
    add('conexao', c.name, exists ? 'sobrescreve' : 'entra', ['FTP sem senha: recadastrar']);
    if (exists) overwritten.ftp.add(c.name);
    recadastrar.push(`${c.name} (senha FTP)`);
    ftp.push(c);
  }

  // Memórias pessoais: global (valem em todos os projetos da pessoa).
  const people: Array<{ personId: string; text: string }> = [];
  for (const m of file.personalMemories) {
    if (!PERSON_ID.test(m.personId)) {
      refuse('memoria-pessoal', m.personId, 'id de pessoa inválido');
      continue;
    }
    if (!m.text.trim()) continue;
    const hit = findSecret(m.text);
    if (hit) {
      refuse('memoria-pessoal', m.personId, `${hit.label} no texto. Tire o segredo antes`);
      continue;
    }
    const lines = m.text.replace(/\s+$/, '').split('\n').length;
    if (CONTROL.test(m.text)) {
      refuse('memoria-pessoal', m.personId, 'a memória aceita só texto (sem caracteres de controle)');
      continue;
    }
    if (lines > PERSON_MEMORY_MAX_LINES || Buffer.byteLength(m.text, 'utf8') > PERSON_MEMORY_MAX_BYTES) {
      refuse('memoria-pessoal', m.personId, `a memória passa de ${PERSON_MEMORY_MAX_LINES} linhas ou ${PERSON_MEMORY_MAX_BYTES / 1024} KB: resuma`);
      continue;
    }
    const exists = await isFile(path.join(d.homeDir, 'people', `${m.personId}.memory.md`));
    const affects = await d.countProjectsWith(m.personId);
    items.push({
      kind: 'memoria-pessoal',
      key: m.personId,
      action: exists ? 'sobrescreve' : 'entra',
      global: true,
      flags: [`global: vale em todos os projetos (${affects} com esta pessoa)`],
    });
    if (exists) overwritten.people.add(m.personId);
    people.push({ personId: m.personId, text: m.text });
  }

  // Alvos: tudo o que a importação pode tocar (existente e novo), para o planHash e a cópia de segurança.
  const targets = new Set<string>();
  for (const { id, memory } of [...staffPlan.map((pp) => ({ id: pp.profile.id, memory: pp.memory })), ...busyTargets]) {
    for (const f of [profileFile(d.root, id), fichaFile(d.root, id), memoryFile(d.root, id)]) targets.add(f);
    if (memory) {
      const dir = memoryDir(d.root, id);
      for (const f of await listFiles(dir)) targets.add(f);
      for (const f of memory.dir) targets.add(path.join(dir, ...f.path.split('/')));
    }
  }
  for (const k of skills) {
    const dir = path.join(d.root, '.claude', 'skills', k.name);
    for (const f of await listFiles(dir)) targets.add(f);
    for (const f of k.files) targets.add(path.join(dir, ...safeSkillPath(f.path)!.split('/')));
  }
  for (const a of agents) targets.add(path.join(d.root, '.claude', 'agents', `${a.name}.md`));
  if (file.guide) targets.add(path.join(d.root, GUIDE_CHECK_PATH));
  if (file.showcase) targets.add(path.join(d.root, SHOWCASE_CHECK_PATH));
  if (board) targets.add(path.join(d.root, BOARD_KEY));
  if (ssh.length) targets.add(vpsConfigFile(d.root));
  if (ftp.length) targets.add(ftpConnectionsFile(d.root));
  for (const p of people) {
    targets.add(path.join(d.homeDir, 'people', `${p.personId}.memory.md`));
    targets.add(path.join(d.homeDir, 'people', `${p.personId}.memory.sig`));
  }

  const counts: Record<ProjectImportAction, number> = { entra: 0, sobrescreve: 0, recusado: 0 };
  for (const it of items) counts[it.action]++;
  const preview: ProjectImportPreview = {
    items,
    blocked: counts.recusado > 0,
    planHash: await digestOf(targets),
    recadastrar,
    warnings,
    counts,
  };
  return { preview, staff: staffPlan, skills, agents, guide: file.guide, showcase: file.showcase, board, ssh, ftp, people, targets, busy, overwritten };
}

// ---- importar (grava) ----

/** Uma cópia do que existia em cada alvo, para restaurar. `null` = não existia (a importação criou). */
type Captured = Map<string, Buffer | null>;

async function writeBackup(dir: string, plan: ProjectPlan, d: ProjectDeps, captured: Captured, now: Date): Promise<void> {
  await fs.mkdir(path.join(dir, 'files'), { recursive: true });
  const arquivos: Array<{ destino: 'projeto' | 'pessoas'; caminho: string; copia: string | null }> = [];
  let n = 0;
  for (const [abs, buf] of captured) {
    const pessoa = isInside(path.join(d.homeDir, 'people'), abs);
    const caminho = pessoa ? `people/${path.basename(abs)}` : relOf(d.root, abs);
    const destino = pessoa ? 'pessoas' : 'projeto';
    if (buf === null) {
      arquivos.push({ destino, caminho, copia: null });
      continue;
    }
    const copia = `files/${n++}`;
    await fs.writeFile(path.join(dir, copia), buf);
    arquivos.push({ destino, caminho, copia });
  }
  const manifest = {
    criadoEm: now.toISOString(),
    como: 'Restaurar à mão: para cada entrada com copia, copie o arquivo de copia de volta para caminho (destino projeto: a partir da raiz do projeto; destino pessoas: MYCO_HOME/people). Entrada com copia null foi criada pela importação: apague-a.',
    arquivos,
  };
  await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  const body = await collectProject(d, plan.overwritten);
  await fs.writeFile(path.join(dir, 'backup.json'), JSON.stringify({ format: PROJECT_FORMAT, version: PROJECT_VERSION, exportedAt: now.toISOString(), ...body }, null, 2) + '\n');
}

async function pruneBackups(root: string): Promise<void> {
  const dir = path.join(root, '.myco', 'config-backups');
  const names = (await fs.readdir(dir).catch((): string[] => [])).sort().reverse();
  for (const name of names.slice(PROJECT_BACKUP_KEEP)) await fs.rm(path.join(dir, name), { recursive: true, force: true });
}

/**
 * Grava o plano. Antes de qualquer escrita: cópia de segurança do estado atual dos alvos. Se algo falhar no meio, volta cada alvo
 * ao que a cópia guardou (e apaga o que foi criado). Segredo de FTP que sai do cofre não volta: fica para recadastrar.
 */
export async function applyProject(plan: ProjectPlan, d: ProjectDeps, hooks: ProjectHooks, now = new Date()): Promise<ProjectImportResult> {
  const captured: Captured = new Map();
  for (const f of plan.targets) captured.set(f, await readBuf(f));
  const backupRel = path.join('.myco', 'config-backups', now.toISOString().replace(/[:.]/g, '-'));
  const backupDir = path.join(d.root, backupRel);
  await writeBackup(backupDir, plan, d, captured, now);

  const removeTree = async (dir: string) => {
    for (const f of captured.keys()) if (isInside(dir, f)) await fs.rm(f, { force: true });
  };
  const created: string[] = [];
  try {
    for (const pp of plan.staff) {
      const p = pp.profile;
      await hooks.checkModel(p.engine ?? 'claude', p.model ?? null);
      await saveProfile(d.root, p);
      await hooks.seal(p);
      if (pp.memory) {
        await writeAtomic(memoryFile(d.root, p.id), pp.memory.text);
        const dir = memoryDir(d.root, p.id);
        await removeTree(dir);
        for (const f of pp.memory.dir) await writeAtomic(path.join(dir, ...f.path.split('/')), f.content);
      } else if (pp.isNew) await ensureMemory(d.root, p);
      await hooks.writeFicha(p);
      if (pp.isNew) created.push(p.id);
    }
    for (const k of plan.skills) {
      const dir = path.join(d.root, '.claude', 'skills', k.name);
      await removeTree(dir);
      for (const f of k.files) await writeAtomic(path.join(dir, ...safeSkillPath(f.path)!.split('/')), f.content);
    }
    for (const a of plan.agents) await writeAtomic(path.join(d.root, '.claude', 'agents', `${a.name}.md`), a.content);
    if (plan.guide) await writeAtomic(path.join(d.root, GUIDE_CHECK_PATH), JSON.stringify(plan.guide, null, 2) + '\n');
    if (plan.showcase) await writeAtomic(path.join(d.root, SHOWCASE_CHECK_PATH), JSON.stringify(plan.showcase, null, 2) + '\n');
    if (plan.board) {
      await writeBoardConfig(d.root, { autoReview: plan.board.autoReview, reviewerId: plan.board.reviewerId });
      await writeBoardCommit(d.root, { autoCommit: plan.board.autoCommit });
      await writeBoardWriter(d.root, { singleWriter: plan.board.singleWriter });
      await writeBoardCardWorktree(d.root, { cardWorktree: plan.board.cardWorktree });
    }
    if (plan.ssh.length) await setConnectionsWithoutKey(d.root, plan.ssh);
    if (plan.ftp.length) await setFtpConnectionsWithoutSecret(d.root, plan.ftp, d.vault);
    for (const p of plan.people) await savePersonMemory(p.personId, { text: p.text }, true);
  } catch (err) {
    for (const [abs, buf] of [...captured].reverse()) {
      if (buf === null) await fs.rm(abs, { force: true }).catch(() => undefined);
      else await fs.writeFile(abs, buf).catch(() => undefined);
    }
    throw err;
  }
  await pruneBackups(d.root);
  return {
    backup: backupRel.split(path.sep).join('/'),
    created,
    overwritten: [...plan.overwritten.staff, ...plan.overwritten.skills, ...plan.overwritten.agents],
    recadastrar: plan.preview.recadastrar,
  };
}
