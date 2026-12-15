import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Task, TaskCode } from '../shared/model';
import { parsePrUrl } from '../shared/ci';
import { cleanEnv } from './auth';

// Entrega externa: o código do card vive em OUTRO repositório (um repo git aninhado dentro da worktree, ou um caminho que o .gitignore do projeto ignora) e a entrega real é uma PR de lá.
// O branch do card não tem nada a commitar nem a mesclar por causa desses arquivos. Aqui ficam a detecção (barata, com cache por raiz: nada de git por arquivo em laço) e as regras puras
// que o ciclo de commit e mescla de `server/tasks.ts` consulta.

/** Um arquivo do card: `rel` (com "/") é relativo a `root`, a pasta onde a conversa roda (a worktree do card ou o projeto). */
export interface PlacedFile {
  root: string;
  rel: string;
}

/** Quanto tempo uma resposta guardada vale: um `git init`/clone ou um `.gitignore` novo entram sozinhos na próxima edição depois disso. */
const TTL_MS = 5 * 60_000;
const CACHE_MAX = 5000;
/** Quantos caminhos vão numa chamada do `git check-ignore` (a linha de comando do Windows aceita ~8 mil caracteres). */
const IGNORE_BATCH = 60;

type Entry<T> = { at: number; value: T };
const nestedCache = new Map<string, Entry<string | null>>();
const ignoredCache = new Map<string, Entry<boolean>>();

const key = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p);
const fresh = <T>(e: Entry<T> | undefined, now: number): e is Entry<T> => !!e && now - e.at < TTL_MS;
const remember = <T>(cache: Map<string, Entry<T>>, k: string, value: T, now: number): T => {
  if (cache.size >= CACHE_MAX) cache.clear();
  cache.set(k, { at: now, value });
  return value;
};

/** Esquece o que foi guardado (os testes, e quem apaga a worktree de um card). */
export function resetExternalCache(): void {
  nestedCache.clear();
  ignoredCache.clear();
}

/**
 * A raiz do repo git aninhado que contém `dir` (o diretório mais externo, dentro de `root`, que tem `.git`: pasta, ou arquivo de submódulo e worktree), ou null. A própria `root` nunca conta: o
 * `.git` dela é o do projeto. Só `stat`, uma vez por diretório (o pai é resolvido primeiro e herdado).
 */
async function nestedRootOf(dir: string, root: string, now: number): Promise<string | null> {
  if (key(path.resolve(dir)) === key(path.resolve(root))) return null;
  const k = key(path.resolve(dir));
  const hit = nestedCache.get(k);
  if (fresh(hit, now)) return hit.value;
  const parent = path.dirname(dir);
  const outer = parent === dir ? null : await nestedRootOf(parent, root, now);
  const own = outer ?? ((await fs.stat(path.join(dir, '.git')).then(() => true, () => false)) ? path.resolve(dir) : null);
  return remember(nestedCache, k, own, now);
}

/** As raízes (relativas a `root`, com "/") dos repos aninhados que contêm os `rels`. Sem duplicata; vazio se nenhum arquivo está em repo aninhado. */
export async function nestedRoots(root: string, rels: readonly string[], now = Date.now()): Promise<string[]> {
  const out = new Set<string>();
  for (const rel of rels) {
    const abs = path.resolve(root, rel);
    const nested = await nestedRootOf(path.dirname(abs), root, now);
    if (nested) out.add(path.relative(root, nested).split(path.sep).join('/'));
  }
  return [...out];
}

type IgnoreRun = (cwd: string, paths: string[]) => Promise<string[]>;

/** `git check-ignore` dos `paths` (relativos a `cwd`): os que o git ignora. Sai com 1 quando nenhum é ignorado, e erro (fora de repo, git ausente) vale "nenhum": o arquivo segue como do projeto. */
const gitCheckIgnore: IgnoreRun = (cwd, paths) =>
  new Promise((resolve) => {
    // Os caminhos vão pela entrada (`--stdin -z`): nome com espaço ou acento sai como entrou, sem aspas, e a linha de comando não cresce.
    const child = execFile('git', ['-C', cwd, 'check-ignore', '--stdin', '-z'], { env: cleanEnv(), windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      resolve(String(stdout ?? '').split('\0').filter(Boolean));
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(paths.join('\0'));
  });

/**
 * Dos `files`, os que são de OUTRO repositório: dentro de um repo git aninhado, ou num caminho que o `.gitignore` do projeto ignora (arquivo rastreado nunca conta como ignorado). Devolve os `rel`
 * como vieram. O repo aninhado é só `stat` (cache por diretório); o ignorado é UMA chamada do git por raiz para os caminhos que ainda não se conhece (cache por arquivo), então a edição seguinte do
 * mesmo arquivo não toca o disco nem o git. `run`: o `check-ignore`, para os testes.
 */
export async function classifyExternal(files: readonly PlacedFile[], run: IgnoreRun = gitCheckIgnore, now = Date.now()): Promise<string[]> {
  const external = new Set<string>();
  const pending = new Map<string, { root: string; rels: string[] }>();
  for (const { root, rel } of files) {
    const abs = path.resolve(root, rel);
    if (await nestedRootOf(path.dirname(abs), root, now)) {
      external.add(rel);
      continue;
    }
    const k = `${key(path.resolve(root))}\0${key(rel)}`;
    const hit = ignoredCache.get(k);
    if (fresh(hit, now)) {
      if (hit.value) external.add(rel);
      continue;
    }
    const group = pending.get(root) ?? { root, rels: [] };
    group.rels.push(rel);
    pending.set(root, group);
  }
  for (const { root, rels } of pending.values()) {
    const ignored = new Set<string>();
    for (let i = 0; i < rels.length; i += IGNORE_BATCH) {
      for (const hit of await run(root, rels.slice(i, i + IGNORE_BATCH))) ignored.add(key(hit.replace(/\\/g, '/')));
    }
    for (const rel of rels) {
      const is = ignored.has(key(rel));
      remember(ignoredCache, `${key(path.resolve(root))}\0${key(rel)}`, is, now);
      if (is) external.add(rel);
    }
  }
  return files.map((f) => f.rel).filter((rel) => external.has(rel));
}

const IMAGE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/**
 * O card tem código DO PRÓPRIO repo além dos arquivos externos? Sim se há commit no branch do card, ou arquivo mudado (fora das raízes aninhadas) que não seja só imagem sem rastreio: os prints soltos
 * na raiz da worktree não contam como código (foi o que o checkpoint commitou no card t-efd7d4, no lugar do código). `code` é o `readCode` da worktree.
 */
export function hasOwnCode(code: Pick<TaskCode, 'files' | 'commits'>, roots: readonly string[]): boolean {
  if (code.commits.length) return true;
  const inRoot = (p: string) => roots.some((r) => p === r || p.startsWith(`${r}/`));
  return code.files.some((f) => !inRoot(f.path) && !(f.status === '?' && IMAGE.test(f.path)));
}

/** Todos os arquivos editados do card são externos (e há algum)? É a pergunta "o código do card está só em outro repo?", antes de olhar o git. */
export function allExternal(task: Pick<Task, 'changedFiles' | 'externalFiles'>): boolean {
  const ext = new Set((task.externalFiles ?? []).map(key));
  return !!task.changedFiles?.length && task.changedFiles.every((f) => ext.has(key(f)));
}

/**
 * O PONTO ÚNICO de "este card não tem o que mesclar": o motivo (frase para a tela e a nota), ou null quando a junção segue o fluxo normal. `cardEmpty`, a mescla automática e o botão de mesclar
 * perguntam aqui, então quem precisar de outro motivo para não pedir a mescla acrescenta o caso aqui, sem tocar os três lugares.
 */
export function noMergeReason(task: Pick<Task, 'external'>): string | null {
  return task.external?.only ? 'entrega externa: o código está em outro repositório (a entrega é a PR de lá); não há o que mesclar neste projeto' : null;
}

/** Os links de PR do GitHub citados no texto, sem repetir (na ordem em que aparecem). Só `https://github.com/<dono>/<repo>/pull/<n>`: é o que a tela aceita como link. */
export function prUrlsIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}\/pull\/\d{1,9}(?![\w/])/g)) {
    if (parsePrUrl(m[0])) found.add(m[0]);
  }
  return [...found];
}

/** O link da PR da entrega: o único que o texto cita. Dois ou mais diferentes (a entrega fala de PR de outras pessoas) não dizem qual é a dela: nenhum. */
export function deliveryPrUrl(text: string): string | null {
  const urls = prUrlsIn(text);
  return urls.length === 1 ? urls[0]! : null;
}
