import { TURN_CONTINUE_MAX, type InboxItem, type Task } from '../../../shared/model';

// "Continuar" no aviso do teto de MINUTOS do turno (item `cap:<sessão>` da caixa): retoma a tarefa parada pela rota `POST .../tasks/:id/continue` (ver `TaskService.continueCapped`).
// O servidor manda o tipo do teto e a tarefa em `item.cap`. Servidor antigo não manda: o tipo sai da frase fixa dele (`capText`, pt-BR) e a tarefa, do quadro, pela conversa.
// ponytail: o fallback pela frase some quando o servidor com `cap` for o único no ar; apagar `MINUTES_SENTENCE` e o ramo sem `cap` então.

const MINUTES_SENTENCE = /^Turno parado: passou de \d+ minutos/;

/** O aviso é o do teto de minutos do turno, ainda pendente (resolvido = a tarefa já foi encerrada, não há o que continuar). */
export const isMinutesCap = (item: Pick<InboxItem, 'id' | 'kind' | 'summary' | 'resolvedAt' | 'cap'>): boolean =>
  item.kind === 'error' && item.id.startsWith('cap:') && !item.resolvedAt && (item.cap ? item.cap.kind === 'minutes' : MINUTES_SENTENCE.test(item.summary));

export interface CapContinue {
  taskId: string;
  /** Continuações pelo botão que ainda sobram neste card (0 = o teto de `TURN_CONTINUE_MAX` acabou: o botão fica desligado). */
  left: number;
}

/** A tarefa do aviso, na lista do projeto, se está em Aguardar com a conversa do aviso; sem ela (quadro ainda não lido, outra coluna), sem botão: o servidor também recusaria. */
export function capContinueOf(item: Pick<InboxItem, 'sessionId' | 'cap'>, tasks: readonly Task[] | undefined): CapContinue | null {
  const taskId = item.cap?.taskId;
  const task = tasks?.find((x) => (taskId ? x.id === taskId : x.sessionId === item.sessionId));
  if (!task || task.status !== 'waiting') return null;
  return { taskId: task.id, left: Math.max(0, TURN_CONTINUE_MAX - (task.capContinues ?? 0)) };
}
