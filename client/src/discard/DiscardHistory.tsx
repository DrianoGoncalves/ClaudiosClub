import { useCallback, useEffect, useState } from 'react';
import type { DiscardRequest } from '../../../shared/model';
import { api } from '../api';
import { cardTone } from '../inbox/alertTone';
import { t } from '../i18n';
import { statusLabel, undoNotices } from './discardText';

// O histórico dos descartes do projeto, com o Desfazer (só aqui, na tela do dono). O servidor recusa desfazer o arquivo que mudou depois: o aviso mostra qual e por quê, nunca sobrescreve.

const NAMES_SHOWN = 3;
const STATUS_TONE: Record<DiscardRequest['status'], Parameters<typeof cardTone>[0]> = {
  pending: 'owner',
  executed: 'approved',
  undone: 'recommended',
  denied: 'rejected',
  failed: 'rejected',
  blocked: 'rejected',
  invalidated: 'queue',
  expired: 'queue',
};

interface RowProps {
  request: DiscardRequest;
  busy?: boolean;
  onUndo: (id: string) => void;
  /** Mensagem do último Desfazer deste item (erro de rede ou 409 do servidor). */
  error?: string | null;
}

export function DiscardHistoryRow({ request: r, busy = false, onUndo, error = null }: RowProps) {
  const names = r.files.slice(0, NAMES_SHOWN).map((f) => f.path).join(', ');
  const rest = r.files.length - NAMES_SHOWN;
  const notices = undoNotices(r);
  const done = r.undo?.filter((u) => u.result === 'restored').length ?? 0;
  const by = r.decidedBy ? t(`discard.by.${r.decidedBy}`) : null;
  return (
    <li className="discard-row">
      <div className="discard-row-head">
        <b>{r.staffName}</b>
        <span className={`task-badge small ${cardTone(STATUS_TONE[r.status])}`}>{statusLabel(r.status)}</span>
        <time className="muted small" dateTime={r.requestedAt}>
          {new Date(r.requestedAt).toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}
        </time>
      </div>
      <p className="small discard-row-files">
        {t('discard.historyFiles', { n: r.files.length, names })}
        {rest > 0 && <span className="muted"> {t('discard.more', { n: rest })}</span>}
      </p>
      {by && <p className="muted small">{by}</p>}
      {r.note && (
        <p className="muted small">
          {t('discard.noteLabel')}: {r.note}
        </p>
      )}
      {r.status === 'undone' && <p className="muted small">{notices.length ? t('discard.undoPartial', { n: done }) : t('discard.undoDone', { n: done })}</p>}
      {notices.map((n) => (
        <p key={n.text} className={n.kind === 'refused' ? 'error small discard-undo-warn' : 'muted small discard-undo-warn'} role={n.kind === 'refused' ? 'alert' : 'status'}>
          {n.text}
        </p>
      ))}
      {error && (
        <p className="error small discard-undo-warn" role="alert">
          {error}
        </p>
      )}
      {r.status === 'executed' && (
        <div className="discard-actions">
          <button type="button" className="btn-secondary" title={t('discard.undoTitle')} disabled={busy} onClick={() => onUndo(r.id)}>
            {busy ? t('discard.working') : t('discard.undo')}
          </button>
        </div>
      )}
    </li>
  );
}

export function DiscardHistoryView({ requests, busyId = null, errors = {}, onUndo }: { requests: DiscardRequest[]; busyId?: string | null; errors?: Record<string, string>; onUndo: (id: string) => void }) {
  if (!requests.length) return <p className="muted small">{t('discard.historyEmpty')}</p>;
  return (
    <ul className="discard-history">
      {requests.map((r) => (
        <DiscardHistoryRow key={r.id} request={r} busy={busyId === r.id} error={errors[r.id]} onUndo={onUndo} />
      ))}
    </ul>
  );
}

/** O histórico do projeto: lê ao abrir e troca a linha pelo que o servidor devolveu ao desfazer. */
export function DiscardHistory({ projectId }: { projectId: string }) {
  const [list, setList] = useState<DiscardRequest[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    api.discards(projectId).then(
      (l) => live && setList(l),
      (e: Error) => live && !/: 404$/.test(e.message) && setLoadError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId]);

  const undo = useCallback(
    async (id: string) => {
      setBusyId(id);
      setErrors((x) => ({ ...x, [id]: '' }));
      try {
        const next = await api.undoDiscard(projectId, id);
        setList((l) => l?.map((r) => (r.id === id ? next : r)) ?? l);
      } catch (e) {
        setErrors((x) => ({ ...x, [id]: t('discard.failed', { error: (e as Error).message }) }));
      } finally {
        setBusyId(null);
      }
    },
    [projectId],
  );

  if (loadError) return <p className="error small" role="alert">{loadError}</p>;
  if (!list) return null;
  return (
    <details className="discard-history-box">
      <summary>{t('discard.historyTitle')}</summary>
      <DiscardHistoryView requests={list} busyId={busyId} errors={errors} onUndo={(id) => void undo(id)} />
    </details>
  );
}
