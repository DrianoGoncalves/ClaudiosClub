import { useState } from 'react';
import { createPortal } from 'react-dom';
import { AUTO_REVIEW_ROUNDS, type Task } from '../../../shared/model';
import { useEscape } from '../chat/usageWarning';
import { t } from '../i18n';
import { RETURN_REASON_MAX, checkReturnReason, reopensReviewCap } from './returnToTodo';

// Levar o card de Revisão para A fazer pela tela: o motivo (opcional) segue no mesmo pedido de mudança de status e vira a instrução da retomada de quem executa (ver ./returnToTodo.ts).
// Voltar fecha sem mover o card. No modal do design system, como o de cancelar.

interface Props {
  task: Pick<Task, 'title' | 'reviewRounds'>;
  /** Move o card para A fazer, com o motivo (null = sem motivo). O diálogo fecha em seguida; o erro do pedido aparece no quadro. */
  onConfirm: (reason: string | null) => void;
  onClose: () => void;
}

export function TaskReturnDialog(props: Props) {
  return createPortal(<ReturnDialogBody {...props} />, document.body);
}

/** O diálogo sem o portal (o teste o renderiza direto, sem DOM). */
export function ReturnDialogBody({ task, onConfirm, onClose }: Props) {
  const [reason, setReason] = useState('');
  const check = checkReturnReason(reason);
  const capped = reopensReviewCap(task);
  useEscape(true, onClose);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal usage-warning" role="alertdialog" aria-modal="true" aria-labelledby="task-return-title" aria-describedby="task-return-text">
        <h2 id="task-return-title">{t('tasks.returnTitle')}</h2>
        <p id="task-return-text">{t('tasks.returnText', { title: task.title })}</p>
        <label>
          {t('tasks.returnReasonLabel')}
          <textarea rows={4} maxLength={RETURN_REASON_MAX} autoFocus value={reason} placeholder={t('tasks.returnReasonPlaceholder')} onChange={(e) => setReason(e.target.value)} />
        </label>
        {capped && <p className="muted small">{t('tasks.returnCapped', { n: AUTO_REVIEW_ROUNDS })}</p>}
        {!check.ok && (
          <p className="error small" role="alert">
            {t(check.error)}
          </p>
        )}
        <div className="usage-warning-actions">
          <button type="button" className="btn-secondary" onClick={onClose}>
            {t('tasks.back')}
          </button>
          <button type="button" className="btn-secondary" disabled={!check.ok} onClick={() => check.ok && onConfirm(check.reason)}>
            {t('tasks.returnConfirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
