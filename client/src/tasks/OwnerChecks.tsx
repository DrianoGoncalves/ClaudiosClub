import { useRef, useState } from 'react';
import type { Task } from '../../../shared/model';
import { api } from '../api';
import { t } from '../i18n';
import { CheckIcon, UndoIcon } from '../icons';
import { ownerCheckPending, ownerCheckView } from './ownerCheckRules';

// Conferência do dono no card aprovado (ver ./ownerCheckRules.ts): selo discreto no cartão do quadro e, no painel, a lista do que só você consegue provar (texto do revisor, sempre como texto puro).
// Marcar um item não move o card: a conferência não trava a revisão nem a conclusão. "Não bateu" leva o card para A fazer pelo mesmo caminho do "Mover para" (de Revisão, pergunta o motivo).

type Marked = Pick<Task, 'ownerChecks' | 'status'>;

/** O selo do cartão: ícone + quantos itens esperam você; some quando todos foram conferidos. O texto completo vai no `title` e no leitor de tela. */
export function OwnerCheckBadge({ task }: { task: Marked }) {
  const pending = ownerCheckPending(task);
  if (!pending) return null;
  const label = t(pending === 1 ? 'tasks.ownerCheckBadgeOne' : 'tasks.ownerCheckBadgeOther', { n: pending });
  return (
    <span className="task-badge task-owner-check small" role="img" aria-label={label} title={label}>
      <CheckIcon size={12} />
      <span aria-hidden="true">{pending}</span>
    </span>
  );
}

interface BlockProps {
  projectId: string;
  task: Task;
  /** Relê o quadro depois de marcar. */
  onChanged: () => void;
  /** "Não bateu": o card volta para A fazer. */
  onNoMatch: () => void;
}

/** O bloco do painel: o que conferir, item por item, e "Não bateu". Sem item, não desenha nada. */
export function OwnerChecksBlock({ projectId, task, onChanged, onNoMatch }: BlockProps) {
  const view = ownerCheckView(task);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Trava síncrona: dois cliques no mesmo tique chegariam antes de `busy` desligar a caixa. */
  const sending = useRef(false);
  if (!view) return null;

  const mark = async (item: string, done: boolean) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(item);
    setError(null);
    try {
      await api.ownerCheckTask(projectId, task.id, item, done);
    } catch (err) {
      setError((err as Error).message);
    }
    onChanged();
    sending.current = false;
    setBusy(null);
  };

  const noMatch = t('tasks.ownerCheckNoMatch');
  return (
    <section className="task-owner-checks" aria-label={t('tasks.ownerCheckTitle')}>
      <header className="task-doubt-head">
        <b>{t('tasks.ownerCheckTitle')}</b>
        <span className="task-badge task-owner-check small" title={t('tasks.ownerCheckCount', { done: view.items.length - view.pending, total: view.items.length })}>
          <CheckIcon size={12} />
          <span>
            {view.items.length - view.pending}/{view.items.length}
          </span>
        </span>
      </header>
      <p className="muted small">{t('tasks.ownerCheckIntro', { name: view.reviewer })}</p>
      <ul className="task-owner-checks-list small">
        {view.items.map((i) => (
          <li key={i.id} className={i.checkedAt ? 'is-done' : undefined}>
            <label>
              <input type="checkbox" checked={!!i.checkedAt} disabled={busy !== null} onChange={(e) => void mark(i.id, e.target.checked)} />
              <span>
                <b>{i.id}</b> · {i.problem}
              </span>
            </label>
            {i.proof && (
              <p className="muted">
                {t('tasks.ownerCheckProof')}: {i.proof}
              </p>
            )}
          </li>
        ))}
      </ul>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
      <div className="task-owner-checks-actions">
        <button type="button" className="btn-secondary btn-icon" title={noMatch} aria-label={noMatch} onClick={onNoMatch}>
          <UndoIcon />
        </button>
      </div>
    </section>
  );
}
