import { useCallback, useEffect, useState } from 'react';
import type { DiscardRequest } from '../../../shared/model';
import { api } from '../api';
import { t } from '../i18n';
import { backupWhere, employeeText, fileMeta, whyNeedsOwner } from './discardText';

// O card de aprovação do descarte, na caixa "precisa de mim". Em destaque ficam os fatos do servidor (quem, caminhos, linhas, autoria, o porquê, a cópia); o motivo que o funcionário escreveu vem
// depois, truncado, escapado e marcado como texto dele (pode tentar convencer o dono). Aprovar e Recusar são um clique: quem decide é o servidor (ele reconfere o arquivo antes de descartar).

const FILES_SHOWN = 8;

interface ViewProps {
  request: DiscardRequest;
  busy?: boolean;
  /** Frase do resultado (aprovado, recusado) ou do erro, acima dos botões. */
  note?: { text: string; error?: boolean } | null;
  onApprove: () => void;
  onDeny: () => void;
}

export function DiscardApprovalView({ request, busy = false, note = null, onApprove, onDeny }: ViewProps) {
  const files = request.files.slice(0, FILES_SHOWN);
  const more = request.files.length - files.length;
  const why = whyNeedsOwner(request);
  const reason = employeeText(request.reason);
  const expires = request.expiresAt ? new Date(request.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : null;
  const pending = request.status === 'pending';
  return (
    <section className="discard-card" aria-label={t('discard.cardLabel', { name: request.staffName })}>
      <div className="discard-facts">
        <p className="discard-who">{t('discard.who', { name: request.staffName, n: request.files.length })}</p>
        <ul className="discard-files">
          {files.map((f) => (
            <li key={f.path}>
              <code>{f.path}</code>
              <span className="muted small"> · {fileMeta(f)}</span>
            </li>
          ))}
          {more > 0 && <li className="muted small">{t('discard.more', { n: more })}</li>}
        </ul>
        {why.length > 0 && (
          <div className="discard-why">
            <b>{t('discard.whyTitle')}</b>
            <ul>
              {why.map((w) => (
                <li key={w}>{w}</li>
              ))}
            </ul>
          </div>
        )}
        <p className="muted small discard-backup">{pending ? t('discard.backupBefore', { where: backupWhere(request) }) : t('discard.backupAfter', { where: backupWhere(request) })}</p>
        {pending && expires && <p className="muted small">{t('discard.expires', { time: expires })}</p>}
      </div>
      <figure className="discard-reason">
        <figcaption className="muted small">
          {t('discard.reasonLabel')} · {t('discard.reasonHint')}
        </figcaption>
        <blockquote>{reason || <span className="muted">{t('discard.reasonEmpty')}</span>}</blockquote>
      </figure>
      {note && (
        <p className={note.error ? 'error small discard-note' : 'muted small discard-note'} role={note.error ? 'alert' : 'status'}>
          {note.text}
        </p>
      )}
      {pending && (
        <div className="discard-actions">
          <button type="button" className="btn-secondary" title={t('discard.denyTitle')} disabled={busy} onClick={onDeny}>
            {t('discard.deny')}
          </button>
          <button type="button" className="btn-primary" title={t('discard.approveTitle')} disabled={busy} onClick={onApprove}>
            {busy ? t('discard.working') : t('discard.approve')}
          </button>
        </div>
      )}
    </section>
  );
}

interface Props {
  projectId: string;
  /** O id do pedido (`item.discard.id`). */
  requestId: string;
  /** Depois de decidir: a caixa relê (o item sai da lista). */
  onChanged?: () => void | Promise<void>;
}

/** Busca o pedido pelo histórico do projeto (a caixa só traz o resumo) e liga os dois botões à API. */
export function DiscardApproval({ projectId, requestId, onChanged }: Props) {
  const [request, setRequest] = useState<DiscardRequest | null>(null);
  const [gone, setGone] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);

  useEffect(() => {
    let live = true;
    api.discards(projectId).then(
      (all) => {
        if (!live) return;
        const found = all.find((r) => r.id === requestId);
        if (found) setRequest(found);
        else setGone(true);
      },
      (e: Error) => live && setNote({ text: t('discard.failed', { error: e.message }), error: true }),
    );
    return () => {
      live = false;
    };
  }, [projectId, requestId]);

  const decide = useCallback(
    async (approve: boolean) => {
      setBusy(true);
      setNote(null);
      try {
        const next = approve ? await api.approveDiscard(projectId, requestId) : await api.denyDiscard(projectId, requestId);
        setRequest(next);
        setNote({ text: approve ? t('discard.approved', { n: next.files.length, where: backupWhere(next) }) : t('discard.denied') });
        await onChanged?.();
      } catch (e) {
        setNote({ text: t('discard.failed', { error: (e as Error).message }), error: true });
      } finally {
        setBusy(false);
      }
    },
    [projectId, requestId, onChanged],
  );

  if (gone) return <p className="muted small discard-loading">{t('discard.gone')}</p>;
  if (!request) return note ? <p className="error small discard-loading" role="alert">{note.text}</p> : <p className="muted small discard-loading">{t('discard.loading')}</p>;
  return <DiscardApprovalView request={request} busy={busy} note={note} onApprove={() => void decide(true)} onDeny={() => void decide(false)} />;
}
