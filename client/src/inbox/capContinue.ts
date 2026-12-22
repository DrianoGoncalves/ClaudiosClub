import { TURN_CONTINUE_MAX, type InboxItem, type Task } from '../../../shared/model';

// "Continuar" no aviso do teto de MINUTOS do turno (item `cap:<sessão>` da caixa): retoma a tarefa parada pela rota `POST .../tasks/:id/continue` (ver `TaskService.continueCapped`).
// O item não leva o tipo do teto nem a tarefa: o tipo sai da frase fixa do servidor (`capText`, pt-BR, a mesma que `parseRetryNotice` lê nos outros avisos) e a tarefa, do quadro, pela conversa.

const MINUTES_SENTENCE = /^Turno parado: passou de \d+ minutos/;

/** O aviso é o do teto de minutos do turno, ainda pendente (resolvido = a tarefa já foi encerrada, não há o que continuar). */
export const isMinutesCap = (item: Pick<InboxItem, 'id' | 'kind' | 'summary' | 'resolvedAt'>): boolean =>
  item.kind === 'error' && item.id.startsWith('cap:') && !item.resolvedAt && MINUTES_SENTENCE.test(item.summary);

export interface CapContinue {
  taskId: string;
  /** Continuações pelo botão que ainda sobram neste card (0 = o teto de `TURN_CONTINUE_MAX` acabou: o botão fica desligado). */
  left: number;
}

/** A tarefa do aviso, na lista do projeto, se está em Aguardar com a conversa do aviso; sem ela (quadro ainda não lido, outra coluna), sem botão: o servidor também recusaria. */
export function capContinueOf(item: Pick<InboxItem, 'sessionId'>, tasks: readonly Task[] | undefined): CapContinue | null {
  const task = tasks?.find((x) => x.sessionId === item.sessionId);
  if (!task || task.status !== 'waiting') return null;
  return { taskId: task.id, left: Math.max(0, TURN_CONTINUE_MAX - (task.capContinues ?? 0)) };
}
