import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Task, TaskDelivery } from '../shared/model';
import { pathKey } from './ownerEdits';
import type { CodePlace } from './taskCode';

// Os prints citados na entrega, conferidos no disco (t-7e8c79). O Club não guarda print: o que há é o texto da entrega (`Task.delivery.summary`), de onde sai só o CAMINHO. A hora é a do
// arquivo (fato, não autodeclaração); a hora escrita no texto só entra quando o arquivo não existe mais, e o aviso diz que ela não foi conferida. Três avisos, todos para o pedido de
// revisão e para quem entregou: print anterior à última edição da PRÓPRIA tarefa (edição de outra tarefa no mesmo arquivo não conta), caminho que não existe na cópia do código da
// tarefa, e arquivo que existe na outra cópia com outra hora (o revisor leria o da cópia errada). Sem print citado, sem arquivo e sem hora, nada se aplica e nada falha.

/** Quantos prints se conferem por entrega. */
export const PRINTS_MAX = 8;
/** Diferença de hora entre as duas cópias que ainda conta como o mesmo arquivo (cópia e relógio do sistema de arquivos). */
const SAME_FILE_MS = 1000;

const IMAGE = /\.(?:png|jpe?g|webp|gif)$/i;
// Entre crases o caminho pode ter espaço; solto, termina no espaço. Fora: endereço web e o que vem colado em pontuação.
const TICKED = /`([^`\r\n]+?\.(?:png|jpe?g|webp|gif))`/gi;
const BARE = /(?<![^\s(\[])([^\s`"'<>|*?()[\],;]+?\.(?:png|jpe?g|webp|gif))(?![\w-]|\.\w)/gi;
const WEB = /^[a-z][a-z0-9+.-]*:\/\//i;

/** Arquivo que não muda a tela: teste, doc e texto. Edição só disso não deixa um print velho. */
const NOT_SCREEN = /(?:^|\/)(?:tests?|__tests__|docs?)\/|\.(?:test|spec)\.[a-z]+$|\.(?:md|mdx|txt)$/i;
export const touchesScreen = (rel: string): boolean => !NOT_SCREEN.test(rel.replace(/\\/g, '/'));

export interface PrintCite {
  /** O caminho como o texto o escreveu. */
  path: string;
  /** A hora que o texto diz ao lado dele (ms), se disser. */
  claimedMs: number | null;
}

export interface PrintCheck {
  /** Um item por print que existe na cópia da tarefa: o caminho a abrir e a hora do arquivo. */
  lines: string[];
  /** Os avisos: print velho, caminho que não existe ali, outra hora na outra cópia. */
  warnings: string[];
}

const pad = (n: number) => String(n).padStart(2, '0');
/** Hora local, `2026-11-24 15:22:07`. */
export function stamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * A hora que a linha de um print diz (ms): `2026-11-24 15:22(:07)`, `24/11(/2026) 15:22` ou só `15:22` (o dia é o da entrega, `ref`; hora que cairia depois dela é do dia anterior).
 * Null sem hora legível. O caminho já saiu da linha.
 */
export function claimedTime(line: string, ref: number): number | null {
  const valid = (h: number, m: number) => h <= 23 && m <= 59;
  const iso = /(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(line);
  if (iso) return valid(+iso[4]!, +iso[5]!) ? new Date(+iso[1]!, +iso[2]! - 1, +iso[3]!, +iso[4]!, +iso[5]!, +(iso[6] ?? 0)).getTime() : null;
  const br = /(?<!\d)(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?[\s,]*(?:às\s*)?(\d{1,2})[:h](\d{2})(?::(\d{2}))?(?![\d:])/i.exec(line);
  if (br) {
    if (!valid(+br[4]!, +br[5]!)) return null;
    const year = br[3] ? (br[3].length === 2 ? 2000 + +br[3] : +br[3]) : new Date(ref).getFullYear();
    return new Date(year, +br[2]! - 1, +br[1]!, +br[4]!, +br[5]!, +(br[6] ?? 0)).getTime();
  }
  const hm = /(?<![\d:])(\d{1,2}):(\d{2})(?::(\d{2}))?(?![\d:])/.exec(line);
  if (!hm || !valid(+hm[1]!, +hm[2]!)) return null;
  const day = new Date(ref);
  day.setHours(+hm[1]!, +hm[2]!, +(hm[3] ?? 0), 0);
  return day.getTime() > ref + 5 * 60_000 ? day.getTime() - 86_400_000 : day.getTime();
}

/** Os prints que o texto da entrega cita (caminho de imagem, uma vez cada), com a hora da mesma linha. Endereço web fica de fora. */
export function citedPrints(summary: string, ref = Date.now()): PrintCite[] {
  const out = new Map<string, PrintCite>();
  for (const line of summary.split(/\r?\n/)) {
    // O que está entre crases sai da linha antes da busca solta: um caminho com espaço não vira um segundo, mais curto.
    const found = [...line.matchAll(TICKED), ...line.replace(TICKED, ' ').matchAll(BARE)].map((m) => m[1]!.trim()).filter((p) => IMAGE.test(p) && !WEB.test(p));
    for (const p of found) {
      if (out.size >= PRINTS_MAX) return [...out.values()];
      const key = pathKey(p.replace(/\\/g, '/'));
      if (!out.has(key)) out.set(key, { path: p, claimedMs: claimedTime(line.split(p).join(' '), ref) });
    }
  }
  return [...out.values()];
}

/** O caminho de `file` dentro de `root`, ou null se está fora (ou é a própria pasta). */
function insideOf(root: string, file: string): string | null {
  const rel = path.relative(root, file);
  return rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel) ? rel : null;
}

/**
 * O print nas duas cópias do código: `home` (a da tarefa: a worktree do card, se houver, senão o checkout principal) e `other` (a outra, quando há). Caminho absoluto dentro de uma das duas
 * vira o mesmo caminho relativo na outra; fora das duas (a pasta temporária, por exemplo), só existe em `home`. Relativo resolve a partir de `home`; o que sobe para fora dela, null.
 */
function spotsOf(cited: string, home: string, other: string | null): { home: string; other: string | null; rel: string | null } | null {
  if (path.isAbsolute(cited)) {
    const inHome = insideOf(home, cited);
    if (inHome) return { home: cited, other: other ? path.join(other, inHome) : null, rel: inHome };
    const inOther = other ? insideOf(other, cited) : null;
    if (inOther) return { home: path.join(home, inOther), other: cited, rel: inOther };
    return { home: cited, other: null, rel: null };
  }
  const abs = path.resolve(home, cited);
  const rel = insideOf(home, abs);
  return rel ? { home: abs, other: other ? path.join(other, rel) : null, rel } : null;
}

async function mtimeOf(file: string | null): Promise<number | null> {
  if (!file) return null;
  const s = await fs.stat(file).catch(() => null);
  return s?.isFile() ? s.mtimeMs : null;
}

export interface PrintCheckInput {
  /** `Task.delivery.summary`. */
  summary: string;
  /** Arquivos de código da entrega (relativos): o que a tarefa mudou não é print, mesmo que seja uma imagem. */
  skip: string[];
  /** `Task.delivery.at`: dá o dia a uma hora sem data. */
  deliveredAt: string;
  /** A cópia do código da tarefa. */
  home: string;
  /** A outra cópia (o checkout principal, quando a tarefa tem worktree). */
  other: string | null;
  /** `Task.delivery.lastEdit`: a última edição de tela da própria tarefa. */
  lastEdit: TaskDelivery['lastEdit'] | null;
}

/** Confere cada print citado na entrega: onde abrir, a hora do arquivo e os avisos. Nunca falha: o que não dá para ler fica sem resposta. */
export async function checkPrints(input: PrintCheckInput): Promise<PrintCheck> {
  const ref = Date.parse(input.deliveredAt);
  const editMs = input.lastEdit ? Date.parse(input.lastEdit.at) : NaN;
  const skip = new Set(input.skip.map((f) => pathKey(f.replace(/\\/g, '/'))));
  const lines: string[] = [];
  const warnings: string[] = [];
  for (const cite of citedPrints(input.summary, Number.isNaN(ref) ? Date.now() : ref)) {
    const spot = spotsOf(cite.path, input.home, input.other);
    if (!spot) {
      warnings.push(`\`${cite.path}\`: o caminho sai da cópia do código da tarefa (\`${input.home}\`) e não foi conferido`);
      continue;
    }
    if (spot.rel && skip.has(pathKey(spot.rel.replace(/\\/g, '/')))) continue;
    const [here, there] = await Promise.all([mtimeOf(spot.home), mtimeOf(spot.other)]);
    if (here !== null) {
      lines.push(`\`${spot.home}\`: arquivo de ${stamp(here)}`);
      if (there !== null && Math.abs(there - here) > SAME_FILE_MS) warnings.push(`\`${spot.other}\` (o checkout principal) existe com outra hora, ${stamp(there)}: abra o da cópia da tarefa (\`${spot.home}\`), de ${stamp(here)}`);
    } else {
      warnings.push(
        there !== null
          ? `\`${spot.home}\`: o caminho citado não existe na cópia do código da tarefa; só existe em \`${spot.other}\` (o checkout principal), de ${stamp(there)}, que não é o código desta tarefa`
          : `\`${cite.path}\`: o caminho citado não existe na cópia do código da tarefa (\`${input.home}\`)`,
      );
    }
    // A hora do arquivo; a do texto só quando o arquivo não existe em nenhuma das cópias. Sem nenhuma das duas, não há o que comparar.
    const fileMs = here ?? there;
    const when = fileMs ?? cite.claimedMs;
    if (when !== null && !Number.isNaN(editMs) && when < editMs) {
      const unchecked = fileMs === null ? `; é a hora do texto da entrega, não conferida (o arquivo não existe mais)` : '';
      warnings.push(`print anterior à última edição da tarefa em ${input.lastEdit!.file} (${stamp(editMs)}): \`${cite.path}\` é de ${stamp(when)}${unchecked}`);
    }
  }
  return { lines, warnings };
}

/** A checagem dos prints da entrega de `task`, na cópia do código dele (`place`; sem repositório, o próprio projeto `dir`). */
export function checkDeliveryPrints(dir: string, task: Task, place: CodePlace | null): Promise<PrintCheck> {
  const d = task.delivery;
  if (!d?.summary) return Promise.resolve({ lines: [], warnings: [] });
  return checkPrints({
    summary: d.summary,
    skip: [...Object.keys(d.notes ?? {}), ...(task.changedFiles ?? [])],
    deliveredAt: d.at,
    home: place?.path ?? dir,
    other: place?.where === 'worktree' ? dir : null,
    lastEdit: d.lastEdit ?? null,
  });
}

/** O trecho do pedido de revisão: onde abrir cada print (caminho e hora do arquivo) e os avisos. Vazio sem print citado. */
export function printBlock(check: PrintCheck | null): string {
  if (!check || (!check.lines.length && !check.warnings.length)) return '';
  return [
    check.lines.length && `Prints citados na entrega, no código desta tarefa (confira a hora do arquivo que você abre; é a do disco, não a que o executor escreveu):\n${check.lines.map((l) => `- ${l}`).join('\n')}`,
    check.warnings.length && `Avisos do Claudio’s Club sobre os prints:\n${check.warnings.map((w) => `- ${w}`).join('\n')}`,
  ]
    .filter(Boolean)
    .join('\n');
}
