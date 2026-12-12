import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { ProofScope } from '../shared/model';
import { importGraph } from './testFailures';

// O lote dos testes da prova da entrega. O `vitest related` de um arquivo central (server/tasks.ts) puxa centenas de testes e passa dos 10 min: a rodada era cortada, voltava como retentativa com o MESMO
// comando e ocupava a vaga de validação da máquina de novo, sem dizer nada sobre o código. Aqui: arquivo central já começa por um lote reduzido, e rodada cortada desce um degrau na tentativa seguinte (nunca
// repete o lote). A suíte inteira segue no CI do PR e na junção.

/** Acima de quantos testes os relacionados somam o arquivo é "central" e a prova já começa reduzida (a estimativa vem das importações, ver `impactOf`). */
export const CENTRAL_MIN = 60;
/** O teto do lote reduzido (os testes alterados pela tarefa entram sempre, mesmo acima dele). */
export const REDUCED_MAX = 40;
/** O teto do lote mínimo. */
export const MINIMAL_MAX = 15;

const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SKIP_DIRS = new Set(['node_modules', '.git', '.claude', '.myco', 'dist', 'build', 'coverage', 'vendor']);
/** Só estima em projeto de tamanho normal: acima disso (ou pasta ilegível) não há estimativa e a prova segue como era. */
const TESTS_MAX = 4000;
const DIRS_MAX = 5000;
/** Quantos arquivos o grafo de importações guarda: acima disso não há estimativa. */
const GRAPH_MAX = 20_000;

const norm = (f: string) => f.replace(/\\/g, '/').replace(/^\.\//, '');

/** Os arquivos de teste do projeto (`*.test.*` e `*.spec.*`), relativos e com `/`; null se a pasta é grande demais para varrer. */
async function listTests(dir: string): Promise<string[] | null> {
  const out: string[] = [];
  const pending = [''];
  let dirs = 0;
  while (pending.length) {
    const rel = pending.pop()!;
    if (++dirs > DIRS_MAX) return null;
    const entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const sub = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) pending.push(sub);
      } else if (TEST_FILE.test(e.name)) {
        out.push(sub);
        if (out.length > TESTS_MAX) return null;
      }
    }
  }
  return out.sort();
}

/** O nome do arquivo sem extensão (`tasks.ts` → `tasks`); `index` vale pela pasta. */
function stemOf(file: string): string {
  const parts = norm(file).split('/');
  const base = parts.at(-1)!.replace(/\.[^.]+$/, '');
  return (base === 'index' && parts.length > 1 ? parts.at(-2)! : base).toLowerCase();
}

export interface Impact {
  /** Quantos testes os relacionados somariam (estimativa pelas importações relativas: pode ficar abaixo do `vitest related`). */
  related: number;
  /** Os testes alterados pela tarefa. */
  changedTests: string[];
  /** Os testes que importam direto (ou são) um arquivo alterado, os alterados inclusos. */
  direct: string[];
  /** Os `direct` cujo nome tem o de um arquivo alterado (`tests/tasksPlan.test.ts` para `server/tasks.ts`). */
  named: string[];
}

/** O alcance dos arquivos alterados sobre os testes do projeto; null sem estimativa (pasta grande demais ou ilegível). */
export async function impactOf(dir: string, changed: string[]): Promise<Impact | null> {
  const tests = await listTests(dir).catch(() => null);
  if (!tests) return null;
  const files = [...new Set(changed.map(norm))];
  const stems = files.filter((f) => !TEST_FILE.test(f)).map(stemOf).filter((s) => s.length >= 3);
  // O grafo inverso (quem importa quem), montado UMA vez a partir dos testes: uma busca por teste custava minutos num arquivo central. Cada arquivo é lido uma vez; o teto de arquivos (`GRAPH_MAX`) segura projeto enorme.
  const graph = importGraph(dir);
  const key = (f: string) => (process.platform === 'win32' ? f.toLowerCase() : f);
  const importers = new Map<string, string[]>();
  const seen = new Set(tests.map(key));
  const pending = [...tests];
  while (pending.length) {
    const from = pending.pop()!;
    for (const to of await graph.edges(from)) {
      const k = key(to);
      (importers.get(k) ?? importers.set(k, []).get(k)!).push(from);
      if (!seen.has(k)) {
        if (seen.size >= GRAPH_MAX) return null;
        seen.add(k);
        pending.push(to);
      }
    }
  }
  const direct = new Set<string>();
  const reach = new Set(files.map(key));
  const queue = [...files];
  while (queue.length) {
    const f = queue.pop()!;
    for (const by of importers.get(key(f)) ?? []) {
      if (f === by) continue;
      if (files.includes(f)) direct.add(key(by));
      if (!reach.has(key(by))) {
        reach.add(key(by));
        queue.push(by);
      }
    }
  }
  const changedSet = new Set(files.map(key));
  const out: Impact = { related: 0, changedTests: [], direct: [], named: [] };
  for (const t of tests) {
    if (changedSet.has(key(t))) {
      out.changedTests.push(t);
      direct.add(key(t));
    }
    if (reach.has(key(t))) out.related++;
    if (direct.has(key(t))) {
      out.direct.push(t);
      if (stems.some((s) => stemOf(t).replace(/\.(test|spec)$/, '').includes(s))) out.named.push(t);
    }
  }
  return out;
}

/** O lote de um degrau: os testes alterados primeiro (sempre inteiros), depois os de mesmo nome e, no reduzido, os demais que importam direto, até o teto. */
export function batchOf(level: 'reduced' | 'minimal', im: Impact): string[] {
  const max = level === 'reduced' ? REDUCED_MAX : MINIMAL_MAX;
  const pool = level === 'reduced' ? [...im.named, ...im.direct] : im.named;
  const out = [...new Set(im.changedTests)];
  for (const f of pool) {
    if (out.length >= max) break;
    if (!out.includes(f)) out.push(f);
  }
  return out;
}

export interface Chosen {
  level: 'reduced' | 'minimal';
  files: string[];
  of: number;
  why: string;
}

const LEVEL_NAME: Record<ProofScope, string> = { related: 'os testes relacionados inteiros', reduced: 'o lote reduzido', minimal: 'o lote mínimo' };

/**
 * Que lote rodar. `level` = o degrau pedido (a tentativa que segue uma rodada cortada); sem ele, decide o arquivo: central (`related` acima de `CENTRAL_MIN`) começa reduzido, o resto roda os relacionados
 * (`related`). Um lote só serve se for MENOR que os relacionados: o igual repetiria a rodada cortada, e o degrau seguinte o substitui. `none`: pediu lote menor e não há (nenhum teste importa o arquivo direto,
 * ou os importadores são todos os relacionados).
 */
export function chooseBatch(level: ProofScope | undefined, im: Impact): { kind: 'related' } | { kind: 'none' } | ({ kind: 'reduced' } & Chosen) {
  const start: ProofScope = level ?? (im.related > CENTRAL_MIN ? 'reduced' : 'related');
  if (start === 'related') return { kind: 'related' };
  const why = level
    ? `a rodada anterior (${LEVEL_NAME[level === 'minimal' ? 'reduced' : 'related']}) foi cortada por tempo e o mesmo lote não se repete`
    : `arquivo central: os testes relacionados somariam ~${im.related} (limite ${CENTRAL_MIN}), então roda os testes alterados e os que importam direto os arquivos da tarefa`;
  for (const lv of start === 'reduced' ? (['reduced', 'minimal'] as const) : (['minimal'] as const)) {
    const files = batchOf(lv, im);
    if (files.length && files.length < im.related) return { kind: 'reduced', level: lv, files, of: im.related, why };
  }
  return { kind: 'none' };
}

/** O degrau da tentativa que segue uma rodada cortada em `cut`; null = não há menor que o mínimo. */
export function nextScope(cut: ProofScope): ProofScope | null {
  return cut === 'related' ? 'reduced' : cut === 'reduced' ? 'minimal' : null;
}
