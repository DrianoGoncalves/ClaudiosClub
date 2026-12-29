import { useState } from 'react';
import { createPortal } from 'react-dom';
import type { Task } from '../../../shared/model';
import { useEscape } from '../chat/usageWarning';
import { t } from '../i18n';
import { CheckIcon } from '../icons';
import { CLOSE_REASON_MAX, checkCloseReason } from './noCode';

// "Concluir sem código": o card sem código cuja resposta já resolve o pedido vai a Finalizado com o motivo (rota `close-no-code`, ver ./noCode.ts). No modal do design system, como o de cancelar,
// mas neutro: concluir não é falha, então o botão não leva o vermelho. A validação aqui só ajuda quem digita; a regra que vale é a do servidor.

interface Props {
  task: Pick<Task, 'title'>;
  /** Faz o pedido com o motivo. Se lançar, o erro aparece no diálogo e ele continua aberto; se voltar, ele fecha. */
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}

export function NoCodeCloseDialog(props: Props) {
  return createPortal(<CloseDialogBody {...props} />, document.body);
}

/** O diálogo sem o portal (o teste o renderiza direto, sem DOM). */
export function CloseDialogBody({ task, onConfirm, onClose }: Props) {
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const check = checkCloseReason(reason);
  useEscape(!busy, onClose);

  const submit = async () => {
    if (!check.ok || busy) return;
    setBusy(true);
    setError(null);
    try {
      await onConfirm(check.reason);
      onClose();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}>
      <div className="modal usage-warning" role="alertdialog" aria-modal="true" aria-labelledby="nocode-close-title" aria-describedby="nocode-close-text">
        <h2 id="nocode-close-title">{t('tasks.noCodeClose')}</h2>
        <p id="nocode-close-text">{t('tasks.noCodeCloseText', { title: task.title })}</p>
        <label>
          {t('tasks.noCodeCloseReasonLabel')}
          <textarea rows={3} maxLength={CLOSE_REASON_MAX} autoFocus value={reason} placeholder={t('tasks.noCodeCloseReasonPlaceholder')} onChange={(e) => setReason(e.target.value)} />
        </label>
        {error && (
          <p className="error small" role="alert">
            {error}
          </p>
        )}
        <div className="usage-warning-actions">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>
            {t('tasks.back')}
          </button>
          <button type="button" className="btn-secondary btn-with-icon" disabled={busy || !check.ok} aria-busy={busy || undefined} title={check.ok ? t('tasks.noCodeCloseTitle') : t(check.error)} onClick={() => void submit()}>
            <CheckIcon />
            {busy ? t('tasks.noCodeClosing') : t('tasks.noCodeCloseConfirm')}
          </button>
        </div>
      </div>
    </div>
  );
}
