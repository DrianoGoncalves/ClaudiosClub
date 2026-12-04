import { useId, useState } from 'react';
import { t } from '../i18n';
import { CheckIcon, SendIcon, UndoIcon, XIcon } from '../icons';
import { PLAN_NOTE_MAX, planDecisionBody, type PlanDecisionBody } from './planDecision';

// Os botões de decidir o plano (ver ./planDecision.ts), usados na caixa e no painel da tarefa. Só ícones: o texto vai no `title` (hover) e no `aria-label`.
// Aprovar leva uma observação opcional; Recusar abre o campo do motivo, obrigatório. A validação aqui só ajuda quem digita: a regra que vale é a do servidor.

interface Props {
  /** Manda a decisão ao servidor; quem chama relê a caixa ou o card (o item some, o card sai de Planejando). */
  onDecide: (body: PlanDecisionBody) => void | Promise<void>;
  /** Há uma decisão em andamento: os botões ficam parados (um clique duplo decidiria duas vezes). */
  busy?: boolean;
  /** O erro da última tentativa (403, 409 "já decidido", rede). */
  error?: string | null;
}

export function PlanDecisionForm({ onDecide, busy = false, error = null }: Props) {
  const id = useId();
  const [note, setNote] = useState('');
  /** null = o campo do motivo está fechado. */
  const [reason, setReason] = useState<string | null>(null);
  const reject = reason === null ? null : planDecisionBody('reject', reason);
  const approve = () => void onDecide(planDecisionBody('approve', note)!);
  return (
    <div className="plan-decide">
      {reason === null ? (
        <>
          <details className="plan-decide-note">
            <summary>{t('tasks.planNote')}</summary>
            <textarea aria-label={t('tasks.planNote')} rows={2} maxLength={PLAN_NOTE_MAX} value={note} placeholder={t('tasks.planNotePlaceholder')} onChange={(e) => setNote(e.target.value)} />
          </details>
          <div className="plan-decide-btns">
            <button type="button" className="btn-primary btn-icon plan-decide-btn" title={t('tasks.planApproveHint')} aria-label={t('tasks.planApprove')} disabled={busy} onClick={approve}>
              <CheckIcon />
            </button>
            <button type="button" className="btn-secondary btn-icon plan-decide-btn is-reject" title={t('tasks.planRejectHint')} aria-label={t('tasks.planReject')} disabled={busy} onClick={() => setReason('')}>
              <XIcon />
            </button>
          </div>
        </>
      ) : (
        <>
          <label className="plan-decide-field" htmlFor={`${id}-reason`}>
            <span className="small">{t('tasks.planReason')}</span>
            <textarea id={`${id}-reason`} rows={3} required maxLength={PLAN_NOTE_MAX} autoFocus value={reason} placeholder={t('tasks.planReasonPlaceholder')} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="plan-decide-btns">
            <button type="button" className="btn-secondary btn-icon plan-decide-btn is-reject" title={t('tasks.planRejectSend')} aria-label={t('tasks.planRejectSend')} disabled={busy || !reject} onClick={() => reject && void onDecide(reject)}>
              <SendIcon />
            </button>
            <button type="button" className="btn-secondary btn-icon plan-decide-btn" title={t('tasks.planRejectBack')} aria-label={t('tasks.planRejectBack')} disabled={busy} onClick={() => setReason(null)}>
              <UndoIcon />
            </button>
          </div>
        </>
      )}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
