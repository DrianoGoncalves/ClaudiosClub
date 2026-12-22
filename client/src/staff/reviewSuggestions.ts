import { api, isPairingError, type MemorySuggestion } from '../api';

// Avaliador de memória na ficha: a lista vem do servidor (`GET .../staff/:id/memory-review`), só sob demanda (ao abrir a seção, sem polling).
// Aqui ficam as contas da tela: agrupar por arquivo, ordenar por gravidade e achar a linha no texto do editor.

/** Como o servidor chama a memória pessoal em `arquivo`. */
export const PERSONAL_FILE = 'memória pessoal';

const RANK: Record<MemorySuggestion['gravidade'], number> = { alta: 0, media: 1, baixa: 2 };

export interface ReviewGroup {
  arquivo: string;
  items: MemorySuggestion[];
}

/**
 * Agrupa por arquivo. O grupo com a pior gravidade vem primeiro (segredo no topo); dentro dele, a gravidade e depois a linha (o arquivo inteiro, sem
 * linha, por último). Empate: a ordem em que o servidor mandou.
 */
export function groupByFile(list: readonly MemorySuggestion[]): ReviewGroup[] {
  const groups = new Map<string, MemorySuggestion[]>();
  for (const s of list) groups.set(s.arquivo, [...(groups.get(s.arquivo) ?? []), s]);
  const worst = (items: readonly MemorySuggestion[]) => Math.min(...items.map((s) => RANK[s.gravidade]));
  return [...groups.entries()]
    .map(([arquivo, items]) => ({
      arquivo,
      items: [...items].sort((a, b) => RANK[a.gravidade] - RANK[b.gravidade] || (a.linha ?? Infinity) - (b.linha ?? Infinity)),
    }))
    .sort((a, b) => worst(a.items) - worst(b.items));
}

/** Onde a linha `line` (1 a N) começa e termina no texto, para selecionar no campo; null se o texto não tem essa linha. */
export function lineRange(text: string, line: number): { start: number; end: number } | null {
  if (!Number.isInteger(line) || line < 1) return null;
  const lines = text.split('\n');
  if (line > lines.length) return null;
  const start = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  return { start, end: start + (lines[line - 1] ?? '').length };
}

export type ReviewState = { kind: 'idle' } | { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; items: MemorySuggestion[] };

/** Pede as sugestões e entrega o resultado a `set`. Erro de pareamento não vira aviso aqui (a tela de parear já sobe). */
export async function requestReview(projectId: string, staffId: string, set: (s: ReviewState) => void, fallbackError: string): Promise<void> {
  set({ kind: 'loading' });
  try {
    const { sugestoes } = await api.memoryReview(projectId, staffId);
    set({ kind: 'ready', items: sugestoes });
  } catch (err) {
    set(isPairingError(err) ? { kind: 'idle' } : { kind: 'error', message: fallbackError });
  }
}

/**
 * O handler de abrir e fechar a seção: só abrir pede a lista (cada abertura relê, porque a memória muda); fechar não pede nada, e abrir com um
 * pedido em andamento também não (um segundo pedido igual não acrescenta nada).
 */
export function onReviewToggle(open: boolean, state: ReviewState, projectId: string, staffId: string, set: (s: ReviewState) => void, fallbackError: string): void {
  if (!open || state.kind === 'loading') return;
  void requestReview(projectId, staffId, set, fallbackError);
}
