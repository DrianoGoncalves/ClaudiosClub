import { useEffect, useRef, useState } from 'react';
import type { UpdateDoneNotice, UpdateFailureNotice, WhenFreeEnded, WhenFreeWaiting } from '../../../shared/model';
import { api } from '../api';
import { t } from '../i18n';
import { askConfirm } from '../lib/dialogStore';
import { clearUpdateDone, formatRemaining, leftCount, readUpdateDone, setWhenFreeState, nextReloadArmed, shouldReload, useWhenFree, type LocalUpdateDone } from './whenFree';

// A faixa do topo de "Reiniciar/Atualizar quando todos ficarem livres": a espera em curso (quantos faltam, tempo restante,
// "aplicar agora" e "cancelar"), o aviso de "atualização feita" e o de falha, até o dono ver. As vistas são puras (testadas por
// renderToStaticMarkup); `WhenFreeBanner` liga o estado do servidor e as ações.

export function WaitingView({ waiting, nowMs, onApplyNow, onCancel, error }: { waiting: WhenFreeWaiting; nowMs: number; onApplyNow: () => void; onCancel: () => void; error?: string | null }) {
  const left = waiting.left;
  const n = leftCount(left);
  const busy = waiting.phase === 'waiting';
  const title = waiting.mode === 'auto'
    ? waiting.target ? t('toolbar.wfWaitingAutoTo', { target: waiting.target }) : t('toolbar.wfWaitingAuto')
    : waiting.action === 'update'
      ? waiting.target ? t('toolbar.wfWaitingUpdateTo', { target: waiting.target }) : t('toolbar.wfWaitingUpdate')
      : t('toolbar.wfWaitingRestart');
  const parts = [
    left.busy ? t('toolbar.cutBusy', { n: left.busy }) : '',
    left.background ? t('toolbar.cutBackground', { n: left.background }) : '',
    left.inFlight ? t(left.inFlight === 1 ? 'toolbar.wfLeftFlight' : 'toolbar.wfLeftFlightMany', { n: left.inFlight }) : '',
    left.operations.length ? t(left.operations.length === 1 ? 'toolbar.wfLeftOps' : 'toolbar.wfLeftOpsMany', { n: left.operations.length }) : '',
  ].filter(Boolean);
  return (
    <div className="when-free-bar is-waiting" role="status" aria-live="polite">
      <div className="when-free-text">
        <strong>{title}</strong>
        {busy ? (
          <span>
            {waiting.freeSince && n === 0 ? t('toolbar.wfAllFree') : `${t('toolbar.wfLeft', { n })}${parts.length ? ` · ${parts.join(' · ')}` : ''}`}
            {' · '}
            {waiting.deadline ? t('toolbar.wfRemaining', { time: formatRemaining(waiting.deadline, nowMs) }) : t('toolbar.wfNoDeadline')}
          </span>
        ) : (
          <span>{waiting.phase === 'restarting' ? t('toolbar.wfRestarting') : t('toolbar.wfApplying')}</span>
        )}
        {error && <span className="error small">{error}</span>}
      </div>
      {busy && (
        <div className="when-free-actions">
          <button type="button" className="btn-secondary" onClick={onApplyNow}>
            {t('toolbar.wfApplyNow')}
          </button>
          <button type="button" className="btn-secondary" onClick={onCancel}>
            {t('toolbar.wfCancel')}
          </button>
        </div>
      )}
    </div>
  );
}

export function EndedView({ ended, onDismiss }: { ended: WhenFreeEnded; onDismiss: () => void }) {
  return (
    <div className="when-free-bar is-failed" role="status">
      <div className="when-free-text">
        <span>{t(ended.kind === 'timeout' ? 'toolbar.wfEndedTimeout' : 'toolbar.wfEndedCancelled')}</span>
      </div>
      <div className="when-free-actions">
        <button type="button" className="btn-secondary" onClick={onDismiss}>
          {t('toolbar.wfDoneSeen')}
        </button>
      </div>
    </div>
  );
}

type DoneLike = Pick<UpdateDoneNotice, 'from' | 'to' | 'notes' | 'commits'> & { mode?: UpdateDoneNotice['mode'] };

export function DoneView({ done, onSeen }: { done: DoneLike; onSeen: () => void }) {
  const intro = done.mode === 'auto' ? t('toolbar.wfDoneAuto') : done.mode === 'manual' ? t('toolbar.wfDoneManual') : t('toolbar.wfDoneNow');
  const hasNews = !!done.notes || done.commits.length > 0;
  return (
    <div className="when-free-bar is-done" role="status">
      <div className="when-free-text">
        <strong>{t('toolbar.updatedTitle', { from: done.from, to: done.to })}</strong>
        <span>{intro}</span>
        {hasNews && (
          <details className="when-free-news">
            <summary>{t('toolbar.wfDoneNews')}</summary>
            {done.notes && <p className="update-notes">{done.notes}</p>}
            <ul className="update-commits">
              {done.commits.map((c) => (
                <li key={c.hash}>
                  <code>{c.hash}</code> {c.subject}
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      <div className="when-free-actions">
        <button type="button" className="btn-primary" onClick={onSeen}>
          {t('toolbar.wfDoneSeen')}
        </button>
      </div>
    </div>
  );
}

export function FailureView({ failure, onSeen }: { failure: UpdateFailureNotice; onSeen: () => void }) {
  return (
    <div className="when-free-bar is-failed" role="alert">
      <div className="when-free-text">
        <strong>{t(failure.mode === 'auto' ? 'toolbar.wfFailAuto' : 'toolbar.wfFailManual')}</strong>
        <span>
          {failure.target ? `${t('toolbar.wfFailTarget', { target: failure.target })} ` : ''}
          {t('toolbar.wfFailReason', { error: failure.error })}
        </span>
        {failure.changedCode && <span>{t('toolbar.wfFailChanged')}</span>}
        <span>{t('toolbar.wfFailHint', { hint: failure.hint })}</span>
      </div>
      <div className="when-free-actions">
        <button type="button" className="btn-primary" onClick={onSeen}>
          {t('toolbar.wfDoneSeen')}
        </button>
      </div>
    </div>
  );
}

/** Montada uma vez no App, logo abaixo do aviso de servidor parado. */
export function WhenFreeBanner() {
  const state = useWhenFree();
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState<LocalUpdateDone | null>(() => readUpdateDone());
  const [endedSeen, setEndedSeen] = useState<string | null>(null);
  const waiting = state?.waiting ?? null;

  useEffect(() => {
    if (!waiting) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting !== null]);

  // Depois de esperar, o vigia reinicia o servidor (e refaz o build do cliente): a página precisa recarregar quando o servidor novo responde,
  // como nos caminhos "agora" (ServerAction, UpdateNotice). Vale para a espera manual e a automática. Guarda o startedAt do servidor que serviu
  // esta página e, enquanto há espera (ou ela acabou de aplicar), confere a cada 3 s; recarrega uma vez só.
  const baseline = useRef<string | null>(null);
  const reloaded = useRef(false);
  const loadedAt = useRef(Date.now());
  const [armed, setArmed] = useState(false);
  const doneAt = state?.done?.at ?? null;
  // Referência: o startedAt do servidor que serviu esta página, lido ao montar (antes de qualquer reinício).
  useEffect(() => {
    void api.serverInfo().then((i) => (baseline.current ??= i.startedAt), () => {});
  }, []);
  // Uma vez ligada, a vigia segue ligada (mesmo com `waiting` voltando a null no servidor novo) até recarregar.
  useEffect(() => {
    setArmed((prev) => nextReloadArmed(prev, { waiting: waiting !== null, doneAt }, loadedAt.current));
  }, [waiting !== null, doneAt]);
  useEffect(() => {
    if (!armed) return;
    let alive = true;
    const tick = async () => {
      const info = await api.serverInfo().catch(() => null);
      if (!alive || !info) return;
      if (baseline.current === null) baseline.current = info.startedAt;
      if (shouldReload(baseline.current, info.startedAt, reloaded.current)) {
        reloaded.current = true;
        window.location.reload();
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [armed]);

  const run = (fn: () => Promise<unknown>) => async () => {
    setError(null);
    try {
      setWhenFreeState((await fn()) as never);
    } catch (e) {
      setError(t('toolbar.wfError', { error: (e as Error).message }));
    }
  };
  const applyNow = async () => {
    if (!(await askConfirm(t('toolbar.wfApplyNowAsk'), t('toolbar.wfApplyNowOk')))) return;
    await run(() => api.whenFreeNow())();
  };

  if (!state && !local) return null;
  return (
    <div className="when-free-stack">
      {state && waiting && <WaitingView waiting={waiting} nowMs={now} error={error} onApplyNow={() => void applyNow()} onCancel={() => void run(() => api.whenFreeCancel())()} />}
      {state && !waiting && state.ended && endedSeen !== state.ended.at && <EndedView ended={state.ended} onDismiss={() => setEndedSeen(state.ended!.at)} />}
      {state?.failure && <FailureView failure={state.failure} onSeen={() => void run(() => api.whenFreeAck())()} />}
      {state?.done && <DoneView done={state.done} onSeen={() => (clearUpdateDone(), setLocal(null), void run(() => api.whenFreeAck())())} />}
      {!state?.done && local && <DoneView done={{ ...local, mode: undefined }} onSeen={() => (clearUpdateDone(), setLocal(null))} />}
    </div>
  );
}
