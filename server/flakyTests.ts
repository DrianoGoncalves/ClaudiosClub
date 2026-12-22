import { promises as fs } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from './atomicWrite';
import { ensureMycoGitignore } from './mycoGitignore';

// A lista de testes instáveis do projeto (`<projeto>/.myco/flaky-tests.json`, fora do git: ver mycoGitignore.ts): o teste que falhou na mescla e passou na repetição (ver `runMergeTests`).
// É só para alguém consertar: não muda o veredito de nenhuma mescla. Um teste é uma entrada (o id `arquivo > suíte > teste`), com quantas vezes aconteceu e quando.

/** A lista guarda só os mais recentes: um projeto muito instável não enche o arquivo. */
export const FLAKY_MAX = 200;
const ID_MAX = 300;

export interface FlakyEntry {
  /** `arquivo > suíte > teste`, ou só o arquivo quando a saída não deu o nome. */
  id: string;
  file: string;
  /** Quantas mesclas viram este teste falhar e passar na repetição. */
  count: number;
  first: string;
  last: string;
  /** A tarefa da última vez. */
  task?: string;
}

const fileOf = (dir: string) => path.join(dir, '.myco', 'flaky-tests.json');

/** Uma gravação por vez por projeto (ler, juntar e gravar não se perdem entre duas mesclas juntas). */
const queues = new Map<string, Promise<void>>();

function valid(e: unknown): e is FlakyEntry {
  const x = e as Partial<FlakyEntry> | null;
  return !!x && typeof x === 'object' && typeof x.id === 'string' && typeof x.file === 'string' && typeof x.count === 'number' && typeof x.first === 'string' && typeof x.last === 'string';
}

/** A lista, a mais recente por último; ausente, ilegível ou torta vira vazia, e entrada torta é ignorada. */
export async function readFlaky(dir: string): Promise<FlakyEntry[]> {
  const raw = await fs.readFile(fileOf(dir), 'utf8').catch(() => null);
  if (!raw) return [];
  try {
    const data = JSON.parse(raw.replace(/^﻿/, '')) as { v?: unknown; entries?: unknown };
    return data?.v === 1 && Array.isArray(data.entries) ? data.entries.filter(valid) : [];
  } catch {
    return [];
  }
}

/**
 * Registra os `ids` (um teste instável cada): o que já estava na lista só conta mais uma vez e sobe para o fim. Nunca lança (a lista é um aviso, não pode derrubar a mescla) e só grava em projeto que já tem
 * `.myco/` (a pasta do Club).
 */
export function recordFlaky(dir: string, ids: string[], task?: string): Promise<void> {
  const key = path.resolve(dir);
  const run = (queues.get(key) ?? Promise.resolve()).then(async () => {
    if (!ids.length || !(await fs.stat(path.join(dir, '.myco')).then((s) => s.isDirectory(), () => false))) return;
    await ensureMycoGitignore(dir).catch(() => {});
    const now = new Date().toISOString();
    const entries = await readFlaky(dir);
    for (const raw of new Set(ids)) {
      const id = raw.slice(0, ID_MAX);
      const at = entries.findIndex((e) => e.id === id);
      const old = at >= 0 ? entries.splice(at, 1)[0]! : null;
      entries.push({ id, file: id.split(/\s/, 1)[0]!, count: (old?.count ?? 0) + 1, first: old?.first ?? now, last: now, ...(task && { task }) });
    }
    await writeAtomic(fileOf(dir), JSON.stringify({ v: 1, entries: entries.slice(-FLAKY_MAX) }, null, 2) + '\n');
  });
  const safe = run.catch(() => {});
  queues.set(key, safe);
  void safe.then(() => {
    if (queues.get(key) === safe) queues.delete(key);
  });
  return safe;
}
