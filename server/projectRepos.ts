import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { GitRun } from './autoCommit';
import { writeAtomic } from './atomicWrite';
import { assertSafeConfig, createSafeTools, githubRepoOf, safeRepoRel } from './staff/gitSafe';

// Os repositórios git EXTRAS de um projeto (além do da raiz): um clone separado dentro da pasta do projeto (ex.: `_refactor_app/ai-webapp`, ignorado pelo .gitignore do pai) em que um card
// pode trabalhar e que o myco-git publica. Quem declara é só o dono, pela tela: a lista fica em `~/.myco/project-repos.json` (fora do projeto, como `github-ci.json`; o `<projeto>/.myco`
// o agente edita), a rota `repos` confere `fromBrowser` e o arquivo vai na lista de negação de escrita da ficha e no remote-guard. Sem lista, o projeto é o de sempre (só a raiz).
// Arquivo estragado ou ilegível: nenhum repo declarado (falha fechada: o myco-git recusa, o card com `repo` não começa) até o dono gravar de novo.

export class ProjectRepoError extends Error {}
/** Quem pediu não é a tela do dono (a rota responde 403). */
export class ProjectRepoDenied extends ProjectRepoError {}

/** Id do repo (também o que o card e o myco-git citam): derivado do nome da última pasta. `raiz` é o repo do próprio projeto. */
export const REPO_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const MAX_REPOS = 8;
const CONTROL = /[\x00-\x1f\x7f]/;

export interface DeclaredRepo {
  id: string;
  /** Relativo à pasta do projeto, com "/". */
  path: string;
  description: string;
  /** `owner/repo` do origin, lido do clone na declaração e fixado: o myco-git recusa push e PR se o origin mudar depois. */
  origin: string;
  at: string;
}

const Decl = z
  .object({
    path: z.string({ message: 'path: texto' }).min(1, 'path: informe a pasta do clone').max(200, 'path longo demais (máx. 200)'),
    description: z.string().trim().max(200, 'descrição longa demais (máx. 200)').refine((s) => !CONTROL.test(s), 'descrição com caractere de controle').default(''),
  })
  .strict();

/** O corpo de `POST /api/projects/:id/repos`: a lista INTEIRA dos repos extras (vazia = nenhum). */
export const ReposInput = z.object({ repos: z.array(Decl).max(MAX_REPOS, `no máximo ${MAX_REPOS} repositórios`) }).strict();
export type ReposInput = z.infer<typeof ReposInput>;

/**
 * O corpo da rota `POST /api/projects/:id/repos`: só a tela do dono declara (`fromBrowser`; um token de funcionário ou de ferramenta recebe `ProjectRepoDenied` antes de qualquer leitura ou gravação),
 * depois valida o corpo e o projeto. `dir`: a pasta do projeto, ou null se ele não existe.
 */
export async function declareRepos(repos: ProjectRepos, req: { fromBrowser: boolean; projectId: string; dir: string | null; body: unknown }): Promise<DeclaredRepo[]> {
  if (!req.fromBrowser) throw new ProjectRepoDenied('só pelo Claudio’s Club: declarar um repositório libera o push nele com as credenciais do dono');
  const input = ReposInput.safeParse(req.body);
  if (!input.success) throw new ProjectRepoError(input.error.issues[0]?.message ?? 'pedido inválido');
  if (!req.dir) throw new ProjectRepoError('projeto não encontrado');
  return repos.set(req.projectId, req.dir, input.data);
}

const Entry = z
  .object({
    id: z.string().regex(REPO_ID),
    path: z.string().refine((p) => safeRepoRel(p) === p),
    description: z.string().max(200),
    origin: z.string().regex(/^[\w.-]{1,100}\/[\w.-]{1,100}$/),
    at: z.string(),
  })
  .strict();

const idOf = (rel: string): string => rel.split('/').at(-1)!.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
const same = (a: string, b: string): boolean => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const urlsOf = async (git: GitRun, cwd: string): Promise<string[]> => (await git(cwd, ['remote', 'get-url', '--push', '--all', 'origin']).catch(() => '')).split(/\r?\n/).map((u) => u.trim()).filter(Boolean);

export class ProjectRepos {
  private loading: Promise<Map<string, DeclaredRepo[]>> | null = null;
  private saving: Promise<void> = Promise.resolve();

  /** `git`: o de leitura da declaração (os testes trocam); o padrão é o git seguro, sem hooks e com ambiente controlado. */
  constructor(
    private readonly file: string,
    private readonly git: GitRun = createSafeTools({ hooksDir: path.join(os.tmpdir(), 'myco-nohooks') }).git,
    private readonly log: (line: string) => void = (line) => console.warn(`[repos] ${line}`),
    /** Depois de gravar a lista: o Club leva a lista nova às conversas abertas do projeto (quem saiu deixa de publicar sem reabrir a conversa). Falha só vai no log: a lista já está gravada. */
    private readonly onSet?: (projectId: string, repos: DeclaredRepo[]) => Promise<void>,
  ) {}

  /** Os repos extras declarados do projeto. Nunca lança: o que não dá para ler vale "nenhum". */
  async list(projectId: string): Promise<DeclaredRepo[]> {
    try {
      return (await this.load()).get(projectId) ?? [];
    } catch (err) {
      this.log(`${this.file} ilegível (${err instanceof Error ? err.message : String(err)}): nenhum repositório extra declarado`);
      return [];
    }
  }

  /**
   * Grava a lista inteira do projeto depois de conferir cada repo (ver `check`). Erro de validação vira `ProjectRepoError` e nada é gravado. O `origin` é relido do clone a cada gravação:
   * gravar de novo é o dono confirmando o que o clone aponta agora.
   */
  async set(projectId: string, projectDir: string, input: ReposInput, now = new Date()): Promise<DeclaredRepo[]> {
    const next: DeclaredRepo[] = [];
    for (const d of input.repos) {
      const rel = safeRepoRel(d.path);
      if (!rel) throw new ProjectRepoError(`caminho inválido: ${d.path.slice(0, 80)} (relativo à pasta do projeto, sem "..", ".git" nem caminho absoluto)`);
      const id = idOf(rel);
      if (!REPO_ID.test(id) || id === 'raiz') throw new ProjectRepoError(`o nome da pasta de ${rel} não serve de id (letras e números; "raiz" é reservado)`);
      if (next.some((r) => r.id === id || r.path === rel)) throw new ProjectRepoError(`repositório repetido: ${rel} (o id "${id}" já está na lista)`);
      next.push({ id, path: rel, description: d.description, origin: await this.check(projectDir, rel), at: now.toISOString() });
    }
    const map = await this.load();
    const had = map.get(projectId);
    if (next.length) map.set(projectId, next);
    else map.delete(projectId);
    try {
      await this.save(map);
    } catch (err) {
      if (had) map.set(projectId, had);
      else map.delete(projectId);
      throw err;
    }
    await this.onSet?.(projectId, next).catch((err) => this.log(`a lista nova de ${projectId} não chegou às conversas abertas (valem as da abertura até reabrirem): ${err instanceof Error ? err.message : String(err)}`));
    return next;
  }

  /**
   * O clone `rel` serve de repo extra? Dentro do projeto SEM link simbólico nem junção no caminho, com o `.git` como pasta e raiz de um repositório próprio (não o da raiz nem uma subpasta dele),
   * config local só com as chaves de `LOCAL_OK` e origin no github.com. Devolve o `owner/repo` do origin.
   */
  private async check(projectDir: string, rel: string): Promise<string> {
    const project = await fs.realpath(projectDir);
    const real = await fs.realpath(path.join(project, ...rel.split('/'))).catch(() => null);
    if (!real) throw new ProjectRepoError(`${rel}: a pasta não existe`);
    if (!same(real, path.join(project, ...rel.split('/')))) throw new ProjectRepoError(`${rel}: o caminho passa por link simbólico ou junção; informe o caminho real`);
    const own = path.join(real, '.git');
    if (!(await fs.stat(own).then((s) => s.isDirectory(), () => false))) throw new ProjectRepoError(`${rel}: não é a raiz de um clone (falta a pasta .git; worktree e submódulo não valem)`);
    const common = (await this.git(real, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => '')).trim();
    if (!common || !same(await fs.realpath(path.resolve(real, common)).catch(() => ''), await fs.realpath(own))) throw new ProjectRepoError(`${rel}: o git não reconhece a pasta como repositório próprio`);
    await assertSafeConfig(this.git, real).catch((err: Error) => {
      throw new ProjectRepoError(`${rel}: ${err.message}`);
    });
    const urls = await urlsOf(this.git, real);
    if (!urls.length) throw new ProjectRepoError(`${rel}: o repositório não tem o remote "origin"`);
    const repos = urls.map((u) => githubRepoOf(u));
    if (repos.some((r) => !r)) throw new ProjectRepoError(`${rel}: o origin não é um repositório do github.com (https, git@github.com: ou ssh://git@github.com/, sem usuário e senha na URL)`);
    const [first] = repos as Array<{ owner: string; repo: string }>;
    if (repos.some((r) => `${r!.owner}/${r!.repo}`.toLowerCase() !== `${first!.owner}/${first!.repo}`.toLowerCase())) throw new ProjectRepoError(`${rel}: o origin tem URLs de push para repositórios diferentes`);
    return `${first!.owner}/${first!.repo}`;
  }

  private load(): Promise<Map<string, DeclaredRepo[]>> {
    this.loading ??= this.read().catch((err) => {
      this.loading = null;
      throw err;
    });
    return this.loading;
  }

  /** Ausente: ninguém declarou. Estragado (JSON, mapa ou entrada inválida): a cópia fica em `.bad` e o projeto afetado fica sem repo extra até o dono gravar de novo. */
  private async read(): Promise<Map<string, DeclaredRepo[]>> {
    let raw: string;
    try {
      raw = await fs.readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return new Map();
    }
    let projects: unknown;
    try {
      projects = (JSON.parse(raw.replace(/^﻿/, '')) as { projects?: unknown } | null)?.projects;
      if (!projects || typeof projects !== 'object' || Array.isArray(projects)) throw new Error('falta o mapa "projects"');
    } catch (err) {
      const bad = `${this.file}.bad`;
      await fs.rename(this.file, bad).catch(() => {});
      this.log(`${this.file} estragado (${err instanceof Error ? err.message : String(err)}); guardado em ${bad}: nenhum repositório extra declarado até você gravar de novo`);
      return new Map();
    }
    const map = new Map<string, DeclaredRepo[]>();
    for (const [id, value] of Object.entries(projects as Record<string, unknown>)) {
      const list = z.array(Entry).max(MAX_REPOS).safeParse(value);
      if (list.success && new Set(list.data.map((r) => r.id)).size === list.data.length) map.set(id, list.data);
      else this.log(`entrada de ${id} em ${this.file} inválida: o projeto fica sem repositório extra até você gravar de novo`);
    }
    return map;
  }

  /** Gravações em fila: duas seguidas não se atropelam. */
  private save(map: Map<string, DeclaredRepo[]>): Promise<void> {
    const body = { version: 1, projects: Object.fromEntries(map) };
    const run = this.saving.then(() => writeAtomic(this.file, JSON.stringify(body, null, 2) + '\n'));
    this.saving = run.catch(() => {});
    return run;
  }
}
