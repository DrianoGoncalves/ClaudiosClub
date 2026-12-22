import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestCounts, TestMetric, TestReuse, TestRun } from '../shared/model';
import { writeAtomic } from './atomicWrite';

// O livro das execuções verdes de testes que o Claudio’s Club mesmo rodou, para a mescla não repetir uma rodada que já passou sobre a MESMA árvore (ver `mergeCard`). A fonte é só o `TestRun` que o
// `runTests` devolveu, gravado pelo código do servidor: nunca o relato do funcionário nem `Task.proofs`. Fica em `<MYCO_HOME>/test-ledger/<projeto>.json`, NÃO na pasta do projeto: o funcionário escreve lá
// (`.myco/` do principal) e forjaria uma entrada verde; o diretório de dados do servidor ele não toca. Uma entrada é um fato imutável: o que invalida é a chave não bater (árvore, comando, dependências ou
// ambiente diferentes), a idade (`LEDGER_TTL_MS`) ou uma rodada vermelha depois na mesma chave. Arquivo ausente, ilegível ou torto = nada a reaproveitar (fail closed).

/** Até quando uma execução verde vale: passou disso, a mescla roda de novo (relógio, rede e outros fatores fora da árvore). */
export const LEDGER_TTL_MS = 24 * 3_600_000;
/** As entradas guardadas por projeto (as mais recentes). */
export const LEDGER_MAX = 100;
const OUTPUT_MAX = 1500;
/** Os arquivos de dependências que entram no hash (o que o projeto tiver). */
const LOCKFILES = ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'composer.lock'];
const TREE = /^[0-9a-f]{40,64}$/;

/** A identidade do que foi testado: a árvore git, o comando exato que rodou e o fingerprint das dependências e do ambiente. */
export interface LedgerProbe {
  tree: string;
  command: string;
  lock: string;
  installed: string;
  env: string;
}

export interface LedgerEntry extends LedgerProbe {
  id: string;
  at: string;
  source: 'delivery' | 'merge';
  taskId?: string;
  ms: number;
  files?: number;
  counts?: TestCounts;
  /** O fim da saída da execução (para a prova anexada). */
  output: string;
}

const sha = (...parts: Array<string | Buffer>): string => {
  const h = createHash('sha256');
  for (const p of parts) h.update(p).update('\0');
  return h.digest('hex');
};

/** `<MYCO_HOME>/test-ledger`: o MYCO_HOME de teste a isola; sem ele, num teste, a pasta temporária (um teste nunca escreve no `~/.myco` real). */
export function ledgerDir(): string {
  const home = process.env.MYCO_HOME ?? (process.env.VITEST ? path.join(os.tmpdir(), 'myco-home') : path.join(os.homedir(), '.myco'));
  return path.join(home, 'test-ledger');
}

/** Um arquivo por projeto, pelo caminho do checkout principal. */
export function ledgerFile(projectDir: string): string {
  const key = path.resolve(projectDir);
  return path.join(ledgerDir(), `${sha(process.platform === 'win32' ? key.toLowerCase() : key).slice(0, 24)}.json`);
}

const read = (file: string) => fs.readFile(file).then((b) => b, () => null);

/**
 * O fingerprint das dependências e do ambiente de `dir` (a pasta onde os testes rodam): `lock` = os lockfiles; `installed` = o que está instalado em `node_modules` (`.package-lock.json` do npm, que a junção da
 * worktree do card compartilha com o principal e o git não guarda); `env` = Node, plataforma, os `.env*` da raiz (só o hash, nunca o conteúdo) e `MYCO_FULL_TESTS`.
 */
export async function fingerprint(dir: string): Promise<Pick<LedgerProbe, 'lock' | 'installed' | 'env'>> {
  const locks: Array<string | Buffer> = [];
  for (const f of LOCKFILES) locks.push(f, (await read(path.join(dir, f))) ?? '-');
  const installed = (await read(path.join(dir, 'node_modules', '.package-lock.json'))) ?? '-';
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => /^\.env/.test(n)).sort();
  const envs: Array<string | Buffer> = [];
  for (const n of names) envs.push(n, (await read(path.join(dir, n))) ?? '-');
  return {
    lock: sha(...locks),
    installed: sha(installed),
    env: sha(process.version, process.platform, process.arch, process.env.MYCO_FULL_TESTS ?? '', ...envs),
  };
}

function valid(e: unknown): e is LedgerEntry {
  const x = e as Partial<LedgerEntry> | null;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.id === 'string' &&
    typeof x.at === 'string' &&
    Number.isFinite(Date.parse(x.at)) &&
    (x.source === 'delivery' || x.source === 'merge') &&
    typeof x.tree === 'string' &&
    TREE.test(x.tree) &&
    typeof x.command === 'string' &&
    !!x.command &&
    typeof x.lock === 'string' &&
    typeof x.installed === 'string' &&
    typeof x.env === 'string' &&
    typeof x.ms === 'number' &&
    typeof x.output === 'string'
  );
}

async function readLedger(projectDir: string): Promise<LedgerEntry[]> {
  const raw = await fs.readFile(ledgerFile(projectDir), 'utf8').catch(() => null);
  if (!raw) return [];
  try {
    const data = JSON.parse(raw.replace(/^﻿/, '')) as { v?: unknown; entries?: unknown };
    if (data?.v !== 1 || !Array.isArray(data.entries)) return [];
    return data.entries.filter(valid);
  } catch {
    return [];
  }
}

/** Ler, mexer e gravar uma de cada vez por projeto (duas rodadas que terminam juntas não se perdem). */
const queues = new Map<string, Promise<void>>();
function update(projectDir: string, fn: (entries: LedgerEntry[]) => LedgerEntry[]): Promise<void> {
  const key = ledgerFile(projectDir);
  const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
    const next = fn(await readLedger(projectDir))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, LEDGER_MAX);
    await writeAtomic(key, JSON.stringify({ v: 1, entries: next }, null, 2) + '\n');
  });
  const safe = run.catch(() => {});
  queues.set(key, safe);
  void safe.then(() => {
    if (queues.get(key) === safe) queues.delete(key);
  });
  return safe;
}

/** A rodada terminou, passou e nenhum teste falhou? Cortada no tempo, cancelada, que nem abriu, com falha (mesmo preexistente) e a que a própria mescla reaproveitou NUNCA são verdes: uma cópia não vira origem de outra. */
export function isGreen(run: TestRun | null | undefined): run is TestRun {
  if (!run || !run.ok || run.timedOut || run.aborted || run.spawnFailed || run.reused) return false;
  if (run.counts && run.counts.failed > 0) return false;
  return !run.failureIds?.length;
}

/** A rodada terminou e FALHOU de verdade (não é tempo esgotado, cancelamento nem comando que não abriu)? */
const isRed = (run: TestRun): boolean => !run.ok && !run.timedOut && !run.aborted && !run.spawnFailed && !run.reused;

const same = (a: LedgerProbe, b: LedgerProbe): boolean => a.tree === b.tree && a.command === b.command && a.lock === b.lock && a.installed === b.installed && a.env === b.env;

/**
 * Registra a rodada `run` sobre `probe`: verde entra no livro; vermelha (que terminou) apaga a entrada verde da mesma chave (sinal de teste instável), e o resto (tempo, cancelamento) não mexe em nada.
 * Nunca lança: o livro é só ganho de tempo.
 */
export async function recordLedger(projectDir: string, probe: LedgerProbe, run: TestRun | null | undefined, meta: { source: 'delivery' | 'merge'; taskId?: string }): Promise<void> {
  if (!run) return;
  try {
    if (isGreen(run)) {
      const entry: LedgerEntry = {
        ...probe,
        id: randomUUID(),
        at: new Date().toISOString(),
        source: meta.source,
        ...(meta.taskId && { taskId: meta.taskId }),
        ms: run.ms,
        ...(run.files !== undefined && { files: run.files }),
        ...(run.counts && { counts: run.counts }),
        output: run.output.trim().slice(-OUTPUT_MAX),
      };
      await update(projectDir, (all) => [entry, ...all.filter((e) => !same(e, probe))]);
    } else if (isRed(run)) {
      await update(projectDir, (all) => all.filter((e) => !same(e, probe)));
    }
  } catch {
    /* o livro é só ganho de tempo */
  }
}

export type Lookup = { hit: LedgerEntry } | { miss: string };

/**
 * Há uma execução verde, deste Club, na MESMA chave (árvore, comando exato, lockfile, instalado e ambiente) e dentro da validade? Sem acerto, o motivo (para `TestRun.notReusedWhy`): vem da comparação com a execução verde
 * mais recente DO CARD (`taskId`), a que a mescla esperava reaproveitar. Nunca lança.
 */
export async function findGreen(projectDir: string, probe: LedgerProbe, o: { taskId?: string; now?: number } = {}): Promise<Lookup> {
  const now = o.now ?? Date.now();
  try {
    const all = await readLedger(projectDir);
    const exact = all.filter((e) => same(e, probe));
    const fresh = exact.find((e) => now - Date.parse(e.at) <= LEDGER_TTL_MS);
    if (fresh) return { hit: fresh };
    if (exact.length) return { miss: `a execução verde é de mais de ${LEDGER_TTL_MS / 3_600_000} h` };
    const own = o.taskId ? all.filter((e) => e.taskId === o.taskId).sort((a, b) => b.at.localeCompare(a.at))[0] : undefined;
    if (!own) return { miss: 'sem execução verde registrada para este card' };
    if (own.tree !== probe.tree) return { miss: 'árvore diferente da testada na entrega (o principal avançou ou o card mudou)' };
    if (own.command !== probe.command) return { miss: 'comando diferente do da entrega (a mescla testa o diff inteiro, a entrega rodou outros arquivos)' };
    if (own.lock !== probe.lock || own.installed !== probe.installed) return { miss: 'dependências diferentes (lockfile ou node_modules)' };
    return { miss: 'ambiente diferente (Node, plataforma ou .env)' };
  } catch {
    return { miss: 'o livro das execuções não pôde ser lido' };
  }
}

/** O custo de uma rodada para `Task.testMetrics`: a espera na fila, a duração, os arquivos e testes selecionados e se reaproveitou (a duração é a da execução de origem). */
export function metricOf(run: TestRun): TestMetric {
  return {
    at: run.at,
    waitMs: run.waitMs ?? 0,
    ms: run.reused ? run.reused.ms : run.ms,
    ...(run.files !== undefined && { files: run.files }),
    ...(run.counts && { tests: run.counts.total }),
    command: run.command.slice(0, 400),
    ran: !run.reused,
    ...(!run.reused && { ok: run.ok }),
    ...(run.reused && { reused: run.reused }),
    ...(run.notReusedWhy && { reusedWhy: run.notReusedWhy }),
  };
}

const span = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

/** Uma frase para o histórico do card: "testes reaproveitados da execução …" ou "testes rodaram (espera …, duração …, N arquivos)". */
export function testsNote(run: TestRun | null | undefined): string {
  if (!run) return '';
  const r = run.reused;
  if (r) return `testes reaproveitados da execução ${r.runId.slice(0, 8)} da ${r.from === 'delivery' ? 'entrega' : 'mescla'} (árvore ${r.tree.slice(0, 12)}, ${r.at})`;
  const bits = [`espera ${span(run.waitMs ?? 0)}`, `duração ${span(run.ms)}`, ...(run.files !== undefined ? [`${run.files} arquivos de teste`] : [])];
  return `testes rodaram (${bits.join(', ')})${run.notReusedWhy ? `; não reaproveitou: ${run.notReusedWhy}` : ''}`;
}

/** A rodada que a mescla devolve quando reaproveita: nada rodou (`ms` 0), a saída e as contagens são as da execução de origem, com a linha que diz de onde veio. */
export function reusedRun(entry: LedgerEntry, now = new Date()): TestRun {
  const reused: TestReuse = { runId: entry.id, at: entry.at, tree: entry.tree, command: entry.command, from: entry.source, ...(entry.taskId && { taskId: entry.taskId }), ms: entry.ms };
  const line = `[reaproveitado: os testes NÃO rodaram de novo. Execução verde da ${entry.source === 'delivery' ? 'entrega' : 'mescla'} de ${entry.at} (id ${entry.id}), árvore ${entry.tree.slice(0, 12)}, comando ${entry.command}]`;
  return {
    command: entry.command,
    ok: true,
    output: `${line}\n${entry.output}`,
    ms: 0,
    waitMs: 0,
    at: now.toISOString(),
    ...(entry.files !== undefined && { files: entry.files }),
    ...(entry.counts && { counts: entry.counts }),
    reused,
  };
}
