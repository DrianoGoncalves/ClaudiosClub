import { useId, useRef, useState, type FormEvent } from 'react';
import type { Task } from '../../../shared/model';
import { api } from '../api';
import { t } from '../i18n';
import { PlusIcon, SendIcon, XIcon } from '../icons';
import {
  OWNER_ITEMS_MAX,
  OWNER_ITEM_PROBLEM_MAX,
  OWNER_ITEM_WHERE_MAX,
  OWNER_REASON_MAX,
  checkRejectDraft,
  sendOwnerReject,
  type RejectDraft,
  type RejectKey,
} from './ownerReject';

// "Reprovar" do dono, ao lado do "Aprovar entrega" no rodapé fixo do painel (ver ./ownerReject.ts). O botão é só o ícone (o texto vai no hover e no leitor de tela) e abre o formulário acima da barra:
// motivo obrigatório, impedimentos a mais opcionais (cada um vira R1, R2…) e, em cada um, o "onde" opcional. Sem prova nem arquivo:linha. A validação aqui só ajuda quem digita; a regra é a do servidor.

interface Props {
  projectId: string;
  task: Task;
  /** Relê o quadro: a tarefa saiu de Revisão (reprovada), ou a entrega mudou e o dono precisa ver a atual. */
  onChanged: () => void;
}

export function OwnerRejectForm({ projectId, task, onChanged }: Props) {
  const id = useId();
  const [draft, setDraft] = useState<RejectDraft>({ reason: '', items: [] });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const key = useRef<RejectKey | null>(null);
  /** Trava síncrona: dois cliques no mesmo tique chegariam antes de `busy` desligar o botão. */
  const sending = useRef(false);
  const check = checkRejectDraft(task, draft);
  const label = t('tasks.rejectDelivery');
  const setItem = (n: number, patch: Partial<RejectDraft['items'][number]>) => setDraft((d) => ({ ...d, items: d.items.map((it, i) => (i === n ? { ...it, ...patch } : it)) }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!check.ok || sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    // Mesmo conteúdo = mesma chave: se a resposta se perder e o dono mandar de novo, o servidor não grava duas reprovações.
    const out = await sendOwnerReject({ task, draft, prev: key.current, post: (body) => api.ownerRejectTask(projectId, task.id, body) });
    if (out.kind !== 'invalid') key.current = out.key;
    if (out.kind === 'invalid') setError(t(out.error));
    else if (out.kind === 'failed') {
      setError(out.failure.key ? t(out.failure.key) : out.failure.message);
      if (out.failure.reload) onChanged();
    } else onChanged();
    sending.current = false;
    setBusy(false);
  };

  return (
    <details className="action-bar-pop owner-reject">
      <summary className="btn-secondary btn-icon is-reject" title={label} aria-label={label}>
        <XIcon />
      </summary>
      <div className="action-bar-panel">
        <form className="owner-reject-form" onSubmit={(e) => void submit(e)} noValidate>
          <label className="owner-reject-field" htmlFor={`${id}-reason`}>
            <span className="small">{t('tasks.rejectReason')}</span>
            <textarea id={`${id}-reason`} rows={3} required maxLength={OWNER_REASON_MAX} value={draft.reason} placeholder={t('tasks.rejectReasonPlaceholder')} onChange={(e) => setDraft({ ...draft, reason: e.target.value })} />
          </label>
          {draft.items.map((it, n) => (
            <fieldset key={n} className="owner-reject-item">
              <legend className="small">{t('tasks.rejectItem', { n: n + 1 })}</legend>
              <textarea aria-label={t('tasks.rejectItemProblem')} rows={2} maxLength={OWNER_ITEM_PROBLEM_MAX} value={it.problem} placeholder={t('tasks.rejectItemProblem')} onChange={(e) => setItem(n, { problem: e.target.value })} />
              <div className="owner-reject-where">
                <input aria-label={t('tasks.rejectItemWhere')} maxLength={OWNER_ITEM_WHERE_MAX} value={it.where} placeholder={t('tasks.rejectItemWhere')} onChange={(e) => setItem(n, { where: e.target.value })} />
                <button
                  type="button"
                  className="btn-secondary btn-icon"
                  title={t('tasks.rejectItemRemove')}
                  aria-label={t('tasks.rejectItemRemove')}
                  onClick={() => setDraft((d) => ({ ...d, items: d.items.filter((_, i) => i !== n) }))}
                >
                  <XIcon />
                </button>
              </div>
            </fieldset>
          ))}
          <div className="owner-reject-btns">
            <button type="button" className="btn-secondary btn-with-icon" disabled={busy || draft.items.length >= OWNER_ITEMS_MAX} onClick={() => setDraft((d) => ({ ...d, items: [...d.items, { problem: '', where: '' }] }))}>
              <PlusIcon />
              {t('tasks.rejectAddItem')}
            </button>
            <button type="submit" className="btn-secondary btn-icon is-reject" title={t('tasks.rejectSend')} aria-label={t('tasks.rejectSend')} disabled={busy || !check.ok} aria-busy={busy || undefined}>
              <SendIcon />
            </button>
          </div>
          {!check.ok && draft.reason.trim() && (
            <p className="muted small" role="status">
              {t(check.error)}
            </p>
          )}
          {error && (
            <p className="error small" role="alert">
              {error}
            </p>
          )}
        </form>
      </div>
    </details>
  );
}
