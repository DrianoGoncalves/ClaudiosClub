import type { Task, TaskAutoMerge } from '../shared/model';
import { retryDue } from './retryPolicy';

// A ordem da fila de mescla, num lugar só: a varredura (`TaskService.sweepMerges`) enfileira os cards por aqui e o estado "agora" (`Task.now`, server/taskNow.ts) calcula a posição por aqui.
// Duas ordens escritas à mão divergem; esta é a única. Só funções puras, sem leitura de arquivo nem de git.

/** A mescla do card pode ser tentada agora? A espera por card no caminho se reavalia a cada rodada; a nova tentativa (`retry`) espera a hora dela. */
export const mergeDue = (am: TaskAutoMerge, at: number): boolean => am.wait?.why === 'open-card' || !am.retry || retryDue(am.retry, at);

/** Do mais antigo pedido para o mais novo (`autoMerge.since`): a ordem em que a varredura enfileira e a fila do projeto (FIFO) executa. O `sort` é estável: empate segue a ordem do quadro. */
export const mergeCmp = (a: Task, b: Task): number => a.autoMerge!.since.localeCompare(b.autoMerge!.since);

/** Os cards da mescla que a varredura enfileira agora, na ordem em que os enfileira (`cards`: em revisão, com `autoMerge`, sem `stopped`). */
export const dueMerges = (cards: Task[], at: number): Task[] => cards.filter((t) => mergeDue(t.autoMerge!, at)).sort(mergeCmp);

/**
 * A espera que não ocupa a vez: o card entra na fila a cada rodada, olha o que o segura e sai sem mexer no principal (card no caminho, principal sujo, principal vermelho).
 * Contar esses cards na posição prometeria uma vez que eles não usam.
 */
export const holdsNoTurn = (am: TaskAutoMerge): boolean => am.wait?.why === 'open-card' || am.wait?.why === 'main-dirty' || am.wait?.why === 'main-red';

/**
 * A fila da mescla: `merging` é o card que toca o principal agora (o marcador gravado antes de mexer) e `queue`, os que esperam a vez, na ordem em que a varredura os executa
 * (sem `merging`, sem os que esperam outra coisa e sem os que esperam a hora de tentar de novo). `at`: agora (ms). Só cards em revisão com `autoMerge` e sem `stopped`.
 */
export function mergeQueue(tasks: Task[], at: number): { merging: Task | undefined; queue: Task[] } {
  const cards = tasks.filter((t) => t.status === 'review' && t.autoMerge && !t.autoMerge.stopped);
  const merging = cards.filter((t) => t.autoMerge!.merging).sort(mergeCmp)[0];
  const queue = dueMerges(
    cards.filter((t) => t !== merging && !t.autoMerge!.merging),
    at,
  ).filter((t) => !holdsNoTurn(t.autoMerge!));
  return { merging, queue };
}
