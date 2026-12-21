import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DiscardFileState } from '../../shared/model';
import { classifyAgainst, firstLine, gitRun, mapLimit, parseDiffIndex, type Run } from '../updateChanges';
import { DiscardError, pathProblem, rawBlobSha, readNoFollow, relativeToRoot, repoBusyReason } from './safe';

// O que o servidor vê de cada arquivo pedido para descarte, na pasta principal do projeto: só fatos (git e disco), nenhuma decisão (isso é de decide.ts). Só leitura.
// Custo (SPEC, "Desempenho"): é uma ação por pedido, não polling: ~8 processos git em lotes de 50 caminhos, mais o classificador "já no destino" quando há arquivo rastreado.

const BATCH = 50;
const REGULAR = /^100(?:644|755)$/;

/** O repositório do projeto, visto uma vez por pedido. */
export interface Repo {
  root: string;
  rootReal: string;
  gitDir: string;
  /** O commit daqui (completo). */
  head: string;
}

/** O destino de "já está lá": um ref REMOTO que o servidor escolheu (nunca um que o agente passou). */
export interface Destination {
  commit: string;
  label: string;
}

export interface FileFacts {
  path: string;
  state: DiscardFileState;
  /** Motivo de bloqueio duro (caminho, link, segredo, ignorado, conflito, tamanho); null se nada impede. */
  problem: string | null;
  /** Há o que descartar (difere do HEAD, ou é arquivo novo). */
  changed: boolean;
  /** Hash (bytes do disco) agora; null: não existe. */
  work: string | null;
  /** O modo no disco (`100644`/`100755`); null se não existe. */
  workMode: string | null;
  /** O blob no HEAD e o do índice (null: não está lá). */
  headBlob: string | null;
  indexBlob: string | null;
  /** O índice guarda um conteúdo que nem o HEAD nem o disco têm: descartar o perderia. */
  stagedDiffers: boolean;
  added: number | null;
  removed: number | null;
  /** O classificador do Atualizar (t-68c458) diz que a mudança daqui já está no destino. */
  integrated: boolean;
  integratedReason: string | null;
}

const chunks = <T>(items: T[], n: number): T[][] => Array.from({ length: Math.ceil(items.length / n) }, (_, i) => items.slice(i * n, (i + 1) * n));

function ok(r: Run, what: string): Buffer {
  if (!r.ok) throw new DiscardError(409, `${what}: ${firstLine(r)}`, 'git');
  return r.out;
}

/** Abre o repositório do projeto: tem de ser a raiz de um repositório git com pelo menos um commit; estado de merge/rebase/trava de índice recusa. */
export async function openRepo(root: string): Promise<Repo> {
  const rootReal = await fs.realpath(root).catch(() => null);
  if (!rootReal) throw new DiscardError(404, 'a pasta do projeto não existe', 'no-project');
  const [top, gitDir, head] = await Promise.all([
    gitRun(rootReal, ['rev-parse', '--show-toplevel']),
    gitRun(rootReal, ['rev-parse', '--absolute-git-dir']),
    gitRun(rootReal, ['rev-parse', '--verify', 'HEAD^{commit}']),
  ]);
  if (!top.ok || !gitDir.ok) throw new DiscardError(409, 'o projeto não é um repositório git: não há o que descartar por aqui', 'not-git');
  if (!head.ok) throw new DiscardError(409, 'o repositório ainda não tem commit', 'no-head');
  const topReal = await fs.realpath(top.out.toString('utf8').trim()).catch(() => '');
  if (topReal !== rootReal) throw new DiscardError(409, 'a pasta do projeto não é a raiz do repositório git', 'not-root');
  const git = gitDir.out.toString('utf8').trim();
  const busy = await repoBusyReason(git);
  if (busy) throw new DiscardError(409, busy, 'repo-busy');
  return { root, rootReal, gitDir: git, head: head.out.toString('utf8').trim() };
}

/** O destino que o servidor escolhe: o ref remoto padrão (`refs/remotes/origin/HEAD`, ou origin/main, origin/master). Sem ele, null (nada é "já no destino"). */
export async function destinationOf(repo: Repo): Promise<Destination | null> {
  const sym = await gitRun(repo.rootReal, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']);
  const named = sym.ok ? sym.out.toString('utf8').trim() : '';
  const candidates = [named, 'refs/remotes/origin/main', 'refs/remotes/origin/master'].filter((r) => r.startsWith('refs/remotes/origin/'));
  for (const ref of candidates) {
    const r = await gitRun(repo.rootReal, ['rev-parse', '--verify', `${ref}^{commit}`]);
    if (r.ok) return { commit: r.out.toString('utf8').trim(), label: ref.replace('refs/remotes/', '') };
  }
  return null;
}

/** Normaliza o que o agente mandou (relativo ou absoluto dentro do projeto), sem repetir caminho. Devolve também os que nem têm forma de caminho. */
export function normalizePaths(rootReal: string, raws: string[]): { rels: string[]; bad: { path: string; problem: string }[] } {
  const rels: string[] = [];
  const bad: { path: string; problem: string }[] = [];
  for (const raw of raws) {
    const r = relativeToRoot(rootReal, raw);
    if ('problem' in r) bad.push({ path: String(raw).slice(0, 200), problem: r.problem });
    else if (!rels.includes(r.rel)) rels.push(r.rel);
  }
  return { rels, bad };
}

interface Entry {
  mode: string;
  sha: string;
}

async function indexEntries(repo: Repo, rels: string[]): Promise<{ stage0: Map<string, Entry>; conflicted: Set<string> }> {
  const stage0 = new Map<string, Entry>();
  const conflicted = new Set<string>();
  for (const part of chunks(rels, BATCH)) {
    const out = ok(await gitRun(repo.rootReal, ['ls-files', '-z', '-s', '--', ...part]), 'não consegui ler o índice do git');
    for (const rec of out.toString('utf8').split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const [mode = '', sha = '', stage = ''] = rec.slice(0, tab).split(' ');
      const p = rec.slice(tab + 1);
      if (stage !== '0') conflicted.add(p);
      else stage0.set(p, { mode, sha });
    }
  }
  return { stage0, conflicted };
}

async function headEntries(repo: Repo, rels: string[]): Promise<Map<string, Entry>> {
  const map = new Map<string, Entry>();
  for (const part of chunks(rels, BATCH)) {
    const out = ok(await gitRun(repo.rootReal, ['ls-tree', '-z', repo.head, '--', ...part]), 'não consegui ler o HEAD do git');
    for (const rec of out.toString('utf8').split('\0')) {
      const tab = rec.indexOf('\t');
      if (tab < 0) continue;
      const [mode = '', , sha = ''] = rec.slice(0, tab).split(' ');
      map.set(rec.slice(tab + 1), { mode, sha });
    }
  }
  return map;
}

async function rawSet(repo: Repo, args: string[], rels: string[]): Promise<Set<string>> {
  const set = new Set<string>();
  for (const part of chunks(rels, BATCH)) {
    for (const e of parseDiffIndex(ok(await gitRun(repo.rootReal, [...args, '--', ...part]), 'não consegui comparar com o git'))) set.add(e.path);
  }
  return set;
}

async function ignoredAmong(repo: Repo, rels: string[]): Promise<Set<string>> {
  if (!rels.length) return new Set();
  // Saída 1 = nenhum ignorado; só 128 (erro) é falha.
  // `check-ignore` lê caminhos (não pathspecs) e recusa o modo literal do ambiente.
  const r = await gitRun(repo.rootReal, ['check-ignore', '-z', '--stdin'], { input: `${rels.join('\0')}\0`, literal: false });
  if (!r.ok && r.code !== 1) throw new DiscardError(409, `não consegui conferir o .gitignore: ${firstLine(r)}`, 'git');
  return new Set(r.out.toString('utf8').split('\0').filter(Boolean));
}

async function numstat(repo: Repo, rels: string[]): Promise<Map<string, { added: number; removed: number } | null>> {
  const map = new Map<string, { added: number; removed: number } | null>();
  for (const part of chunks(rels, BATCH)) {
    const out = ok(await gitRun(repo.rootReal, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--no-textconv', repo.head, '--', ...part]), 'não consegui contar as linhas');
    for (const rec of out.toString('utf8').split('\0')) {
      const m = /^(\d+|-)\t(\d+|-)\t(.+)$/s.exec(rec);
      if (m) map.set(m[3]!, m[1] === '-' ? null : { added: Number(m[1]), removed: Number(m[2]) });
    }
  }
  return map;
}

const countLines = (b: Buffer): number | null => (b.subarray(0, 8192).includes(0) ? null : b.length === 0 ? 0 : b.toString('latin1').split('\n').length - (b[b.length - 1] === 10 ? 1 : 0));

/** Os fatos de cada caminho (já normalizado). Nunca lê fora do projeto: caminho com problema é devolvido com `problem`, sem leitura e sem ir ao git. */
export async function inspectFiles(repo: Repo, all: string[], dest: Destination | null): Promise<FileFacts[]> {
  // Primeiro o que o disco e o nome dizem (link simbólico, fora do projeto, segredo, .git, .myco): o que tem problema nem chega ao git.
  const problems = new Map<string, string>();
  await mapLimit(all, 8, async (rel) => {
    const why = await pathProblem(repo.rootReal, rel);
    if (why) problems.set(rel, why);
  });
  const rels = all.filter((r) => !problems.has(r));
  await gitRun(repo.rootReal, ['update-index', '-q', '--refresh']);
  const [idx, head, headDiff, indexDiff] = await Promise.all([
    indexEntries(repo, rels),
    headEntries(repo, rels),
    rawSet(repo, ['diff-index', '--raw', '-z', '--no-renames', '--no-abbrev', repo.head], rels),
    rawSet(repo, ['diff-files', '--raw', '-z', '--no-renames', '--no-abbrev'], rels),
  ]);

  const disk = await mapLimit(rels, 8, async (rel) => {
    const abs = path.join(repo.rootReal, ...rel.split('/'));
    try {
      const bytes = await readNoFollow(abs);
      if (bytes === null) return { rel, problem: null as string | null, bytes: null as Buffer | null, mode: null as string | null };
      const st = await fs.lstat(abs);
      return { rel, problem: null, bytes, mode: st.mode & 0o111 ? '100755' : '100644' };
    } catch (err) {
      return { rel, problem: err instanceof DiscardError ? err.message : 'não consegui ler o arquivo', bytes: null, mode: null };
    }
  });

  const untrackedCandidates = rels.filter((r) => !idx.stage0.has(r) && !head.has(r) && !idx.conflicted.has(r));
  const ignored = await ignoredAmong(repo, untrackedCandidates);
  const tracked = rels.filter((r) => head.has(r) || idx.stage0.has(r));
  const stats = await numstat(repo, tracked);

  const facts: FileFacts[] = disk.map((d) => {
    const rel = d.rel;
    const h = head.get(rel) ?? null;
    const i = idx.stage0.get(rel) ?? null;
    const work = d.bytes ? rawBlobSha(d.bytes) : null;
    let problem = d.problem;
    let state: DiscardFileState = 'other';
    let changed = false;
    if (idx.conflicted.has(rel)) problem ??= 'o arquivo está em conflito de merge';
    else if (!h && !i) {
      if (work === null) problem ??= 'o arquivo não existe nem está no git';
      else if (ignored.has(rel)) problem ??= 'arquivo ignorado pelo git (.gitignore): não se descarta por aqui';
      state = 'untracked';
      changed = work !== null;
    } else if (h && !REGULAR.test(h.mode)) {
      problem ??= 'link simbólico ou submódulo: não mexo';
    } else if (!h && i) {
      state = 'staged-new';
      changed = true;
    } else if (h && work === null) {
      state = 'deleted';
      changed = true;
    } else if (h) {
      state = 'modified';
      changed = headDiff.has(rel) || (i !== null && (i.sha !== h.sha || i.mode !== h.mode));
    }
    const stagedDiffers = !!i && i.sha !== (h?.sha ?? '') && indexDiff.has(rel);
    const n = stats.get(rel);
    const added = state === 'untracked' && d.bytes ? countLines(d.bytes) : n ? n.added : null;
    const removed = state === 'untracked' ? 0 : n ? n.removed : null;
    return {
      path: rel,
      state,
      problem,
      changed,
      work,
      workMode: d.mode,
      headBlob: h?.sha ?? null,
      indexBlob: i?.sha ?? null,
      stagedDiffers,
      added,
      removed,
      integrated: false,
      integratedReason: null,
    };
  });

  // "Já está no destino": só arquivo rastreado, modificado ou apagado, sem problema. O classificador é o do Atualizar (server/updateChanges.ts).
  const candidates = facts.filter((f) => !f.problem && f.changed && (f.state === 'modified' || f.state === 'deleted')).map((f) => f.path);
  if (dest && candidates.length) {
    const found = await classifyAgainst(repo.rootReal, dest.commit, dest.label, candidates).catch(() => null);
    for (const c of found?.files ?? []) {
      const f = facts.find((x) => x.path === c.path);
      if (f && c.kind === 'integrated') {
        f.integrated = true;
        f.integratedReason = c.reason;
      }
    }
  }
  // Na ordem do pedido; o que tinha problema de caminho entra sem fatos do git.
  const byPath = new Map(facts.map((f) => [f.path, f]));
  return all.map((rel) => byPath.get(rel) ?? blankFacts(rel, problems.get(rel) ?? 'caminho inválido'));
}

/** Fatos de um caminho que não chegou ao git (problema de nome, de link ou de segredo). */
export const blankFacts = (path: string, problem: string): FileFacts => ({
  path,
  state: 'other',
  problem,
  changed: false,
  work: null,
  workMode: null,
  headBlob: null,
  indexBlob: null,
  stagedDiffers: false,
  added: null,
  removed: null,
  integrated: false,
  integratedReason: null,
});
