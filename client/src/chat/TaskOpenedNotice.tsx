import type { Task } from '../../../shared/model';
import { t } from '../i18n';

/**
 * A tarefa a que a conversa `sessionId` pertence (trabalho, revisão ou dúvida), ou null se não é de tarefa. Vem de `Task.sessions` (e de `Task.sessionId`, que as tarefas antigas
 * não repetem em `sessions`): a lista que a tela já recebe, sem rota nova. Conversa que passou por mais de uma tarefa (troca de motor, reaberta) fica com a que a pegou por último.
 */
export function taskOfSession(tasks: readonly Task[] | undefined, sessionId: string | null | undefined): Task | null {
  if (!tasks || !sessionId) return null;
  let best: { task: Task; at: number } | null = null;
  for (const task of tasks) {
    const own = task.sessions?.find((s) => s.id === sessionId);
    if (!own && task.sessionId !== sessionId) continue;
    const parsed = Date.parse(own?.at ?? task.createdAt);
    const at = Number.isNaN(parsed) ? -Infinity : parsed;
    if (!best || at >= best.at) best = { task, at };
  }
  return best?.task ?? null;
}

/**
 * Balão automático no topo da conversa aberta por uma tarefa: "Aberta pela tarefa t-xxxx · título". O id abre o card (`onOpen`; sem ele, é só texto). Só existe na tela: não é mensagem
 * da conversa, o modelo nunca vê. O título é de quem criou a tarefa: sempre texto puro.
 */
export function TaskOpenedNotice({ task, onOpen }: { task: Pick<Task, 'id' | 'title'>; onOpen?: (taskId: string) => void }) {
  return (
    <div className="msg msg-system task-opened" role="note" data-task-id={task.id}>
      <span className="badge dim msg-system-badge" title={t('chat.systemMessageHelp')}>
        {t('chat.systemMessage')}
      </span>
      <p className="task-opened-line">
        {t('chat.taskOpenedPrefix')}{' '}
        {onOpen ? (
          <button type="button" className="link task-id" title={t('chat.taskOpenedOpen', { id: task.id })} onClick={() => onOpen(task.id)}>
            {task.id}
          </button>
        ) : (
          <span className="task-id">{task.id}</span>
        )}
        {' · '}
        <span className="task-opened-title">{task.title}</span>
      </p>
    </div>
  );
}
