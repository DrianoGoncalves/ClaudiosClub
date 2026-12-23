import os from 'node:os';
import path from 'node:path';
import { isInside } from '../server/adapters/claude/paths';
import { OWNER_PORT, ownerPlaces } from './sandboxCore';

// Núcleo do piloto de fluxo real (scripts/piloto.ts, docs/verificacao-no-fluxo-real.md): regras puras, sem processo nem rede, para o teste conferir.

/** A pasta fixa da evidência, dentro do LOCALAPPDATA: a limpeza da prova não a apaga. */
export const EVIDENCE_DIR = 'claudios-club-evidencias';
/** A porta do Vite do dono (`npm run dev`): a prova nunca a usa. */
export const OWNER_VITE_PORT = 5173;

export interface BoardCount {
  /** Tarefas válidas no `tasks.json` (o mesmo critério do Club: com `id` de texto). */
  tasks: number;
  /** Quantas têm o marcador do piloto no título. Tem de ser zero no quadro real. */
  marked: number;
}

export interface Check {
  nome: string;
  ok: boolean;
  detalhe: string;
}

/** O marcador desta execução: vai no título de tudo que o piloto cria, para achar no quadro real se algo vazar. */
export const pilotoMarker = (runId: string): string => `piloto-${runId}`;

export function evidenceBase(localAppData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local')): string {
  return path.join(localAppData, EVIDENCE_DIR);
}

/** `<fluxo>-AAAAMMDD-HHMMSS` (hora local): uma pasta por execução, que não sobrescreve a de antes. */
export function evidenceDirFor(flow: string, when: Date, base = evidenceBase()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const stamp = `${when.getFullYear()}${p(when.getMonth() + 1)}${p(when.getDate())}-${p(when.getHours())}${p(when.getMinutes())}${p(when.getSeconds())}`;
  return path.join(base, `${flow}-${stamp}`);
}

/**
 * A pasta de evidência tem de ser filha direta da base (LOCALAPPDATA\claudios-club-evidencias), fora da temporária (a
 * limpeza da prova a apaga) e fora de qualquer lugar do dono (~/.myco, ~/.claude, MYCO_HOME) e do projeto real.
 */
export function assertEvidenceDir(dir: string, opts: { base?: string; tmp?: string; places?: string[]; realDir?: string } = {}): string {
  const base = path.resolve(opts.base ?? evidenceBase());
  const tmp = path.resolve(opts.tmp ?? os.tmpdir());
  const d = path.resolve(dir);
  if (path.dirname(d) !== base) throw new Error(`a evidência precisa ficar direto em ${base}: ${d}`);
  if (isInside(d, tmp)) throw new Error(`a evidência não pode ficar na temporária (a limpeza apaga): ${d}`);
  for (const p of opts.places ?? ownerPlaces()) {
    if (isInside(d, p) || isInside(p, d)) throw new Error(`a evidência encosta na pasta do dono (${p})`);
  }
  if (opts.realDir) {
    const r = path.resolve(opts.realDir);
    if (isInside(d, r) || isInside(r, d)) throw new Error(`a evidência encosta no projeto real (${r})`);
  }
  return d;
}

/** Conta um `tasks.json` lido só para isso. Null se o texto não é uma lista. */
export function countBoard(raw: string, marker: string): BoardCount | null {
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^﻿/, ''));
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  const titles = (data as Array<{ id?: unknown; title?: unknown } | null>)
    .filter((t) => t && typeof t.id === 'string')
    .map((t) => String(t!.title ?? ''));
  return { tasks: titles.length, marked: titles.filter((t) => t.includes(marker)).length };
}

export interface IsolationInput {
  sandbox: { root: string; home: string; serverPort: number; vitePort: number };
  realDir: string;
  realBefore: BoardCount | null;
  realAfter: BoardCount | null;
}

/**
 * As provas de isolamento. A variação do quadro real (o dono mexe nele o tempo todo) não é prova de nada: a prova é o
 * marcador do piloto ausente depois, a pasta e o MYCO_HOME da prova fora do dono e as portas diferentes das do dono.
 */
export function isolationChecks(i: IsolationInput, owner: string[] = ownerPlaces()): Check[] {
  const { root, home, serverPort, vitePort } = i.sandbox;
  const real = path.resolve(i.realDir);
  const ports = [serverPort, vitePort];
  const ownerHit = owner.filter((p) => isInside(home, p) || isInside(p, home));
  const before = i.realBefore;
  const after = i.realAfter;
  return [
    {
      nome: 'portas da prova diferentes das do dono',
      ok: !ports.includes(OWNER_PORT) && !ports.includes(OWNER_VITE_PORT),
      detalhe: `servidor ${serverPort}, Vite ${vitePort} (do dono: ${OWNER_PORT} e ${OWNER_VITE_PORT})`,
    },
    {
      nome: 'MYCO_HOME da prova fora dos lugares do dono',
      ok: ownerHit.length === 0,
      detalhe: ownerHit.length ? `encosta em ${ownerHit.join(', ')}` : home,
    },
    {
      nome: 'pasta da prova fora do projeto real',
      ok: !isInside(root, real) && !isInside(real, root),
      detalhe: root,
    },
    {
      nome: 'quadro real lido antes e depois (só leitura)',
      ok: before !== null && after !== null,
      detalhe: `antes: ${before ? `${before.tasks} tarefas` : 'não lido'}; depois: ${after ? `${after.tasks} tarefas` : 'não lido'}`,
    },
    {
      nome: 'marcador do piloto ausente no quadro real',
      ok: (before?.marked ?? 0) === 0 && (after?.marked ?? 0) === 0,
      detalhe: `marcadas antes: ${before?.marked ?? '?'}; depois: ${after?.marked ?? '?'}`,
    },
    {
      nome: 'variação de tarefas do quadro real (do dono, não do piloto)',
      ok: before !== null && after !== null,
      detalhe: before && after ? `${after.tasks - before.tasks >= 0 ? '+' : ''}${after.tasks - before.tasks} tarefas (o piloto não grava nele)` : 'sem as duas leituras',
    },
  ];
}
