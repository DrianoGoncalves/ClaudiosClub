import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { UpdateDiscarded, UpdateLocalChanges, UpdateStatus } from '../../../shared/model';
import { api, ApiError, type UpdateApplied } from '../api';
import { formatAgo, updateVersions } from '../format';
import { t } from '../i18n';
import { askConfirm, isInsideDialog } from '../lib/dialogStore';
import { hasWorkInProgress, RestartWarning } from './RestartWarning';
import { UpdateBlockedPanel, UpdateDiscardedNotice } from './UpdateChanges';
import { rememberUpdateDone, setWhenFreeState } from './whenFree';
import type { WhenFreeChoiceValue } from './WhenFreeChoice';

// Versões do Claudio’s Club publicadas no GitHub (tags vX.Y.Z): "Nova versão" no topo do quadro quando há uma mais
// nova que a daqui, e o item "Atualizações" nas configurações. Atualizar avança o código até ela (só fast-forward,
// no servidor) e, com o vigia, reinicia; a página recarrega quando o servidor novo responde.

/** Status guardado no servidor (ele busca no GitHub ao subir e a cada 6 h); relido aqui a cada 30 min. */
export function useUpdateStatus(): [UpdateStatus | null, (s: UpdateStatus) => void] {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  useEffect(() => {
    const load = () => api.updateStatus().then(setStatus, () => {});
    load();
    const timer = setInterval(load, 30 * 60_000);
    return () => clearInterval(timer);
  }, []);
  return [status, setStatus];
}

const DISCARDED_KEY = 'claudios.updateDiscarded';

/** O que o Atualizar descartou: guardado antes do reinício (a página recarrega) para o aviso aparecer na versão nova. */
function rememberDiscarded(d: UpdateDiscarded) {
  try {
    window.localStorage.setItem(DISCARDED_KEY, JSON.stringify(d));
  } catch {}
}
function readDiscarded(): UpdateDiscarded | null {
  try {
    const d = JSON.parse(window.localStorage.getItem(DISCARDED_KEY) ?? 'null') as UpdateDiscarded | null;
    return d && Array.isArray(d.files) && typeof d.backup === 'string' ? { files: d.files, own: Array.isArray(d.own) ? d.own : [], backup: d.backup } : null;
  } catch {
    return null;
  }
}

/** Por que não dá para atualizar por aqui; null quando dá. Arquivo mudado à mão não trava: o servidor classifica e a tela pede a confirmação. */
function blockedReason(s: UpdateStatus): string | null {
  if (s.diverged) return t('toolbar.updateDiverged', { latest: s.latest ?? '' });
  return null;
}

/** O botão que atualiza, com a confirmação, a lista de arquivos que travam e a tela de "atualizando" por cima de tudo. */
function UpdateButton({ status }: { status: UpdateStatus }) {
  const [state, setState] = useState<'idle' | 'updating' | 'updated'>('idle');
  const [done, setDone] = useState<UpdateApplied | null>(null);
  const [error, setError] = useState<string | null>(null);
  // O Atualizar parou por mudança própria: a lista classificada que o servidor devolveu (409) e o erro do último "descartar e atualizar".
  const [blocked, setBlocked] = useState<UpdateLocalChanges | null>(null);
  const [blockedError, setBlockedError] = useState<string | null>(null);
  const daemon = !!status.daemon;

  /** Roda o Atualizar (comum ou "descartar e atualizar") e espera o servidor voltar. */
  const perform = async (call: () => Promise<UpdateApplied>, startedAt: string | undefined): Promise<void> => {
    setError(null);
    setBlockedError(null);
    setState('updating');
    let result: UpdateApplied;
    try {
      result = await call();
    } catch (e) {
      const changes = e instanceof ApiError && e.code === 'local-changes' ? (e.details.changes as UpdateLocalChanges | undefined) : undefined;
      if (changes) {
        setBlocked(changes);
        setBlockedError(blocked ? (e as Error).message : null);
      } else if (blocked) setBlockedError((e as Error).message);
      else setError((e as Error).message);
      setState('idle');
      return;
    }
    setBlocked(null);
    if (result.discarded) rememberDiscarded(result.discarded);
    if (!result.restarting) {
      setDone(result);
      setState('updated');
      return;
    }
    // O recarregamento apaga a tela: guarda o "atualização feita" para a faixa do topo mostrar até o dono ver.
    rememberUpdateDone({ from: result.from, to: result.to, at: new Date().toISOString(), notes: status.notes, commits: status.commits });
    // Espera o servidor novo (outro startedAt): o vigia ainda refaz o build do cliente antes de subir.
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 1500));
      const now = await api.serverInfo().catch(() => null);
      if (now && now.startedAt !== startedAt) return window.location.reload();
    }
    setError(t('toolbar.updateNotBack'));
    setState('idle');
  };

  const run = async () => {
    const info = await api.serverInfo().catch(() => null);
    const working = info?.working;
    // Sem o vigia o servidor não reinicia: nada é cortado, então não há aviso de corte nem chamada da lista.
    const list = daemon && hasWorkInProgress(working, null) ? await api.serverInterruptions().catch(() => null) : null;
    // Com trabalho em andamento, o dono escolhe esperar todos ficarem livres (padrão) ou atualizar agora.
    let choice: WhenFreeChoiceValue = 'wait';
    const body = daemon ? <RestartWarning mode="update" working={working} list={list} onChoose={(v) => (choice = v)} /> : undefined;
    if (!(await askConfirm(daemon ? t('toolbar.askUpdate') : t('toolbar.askUpdateNoDaemon'), undefined, body))) return;
    setError(null);
    if (daemon && hasWorkInProgress(working, list) && choice === 'wait') {
      try {
        setWhenFreeState(await api.whenFreeRequest('update'));
      } catch (e) {
        setError(t('toolbar.wfError', { error: (e as Error).message }));
      }
      return;
    }
    await perform(() => api.applyUpdate(), info?.startedAt);
  };

  // O clique no botão vermelho é a confirmação (o texto de responsabilidade está na própria lista): manda os arquivos que o dono viu.
  const discard = async () => {
    if (!blocked) return;
    const info = await api.serverInfo().catch(() => null);
    await perform(() => api.discardAndUpdate(blocked.files.map((f) => f.path)), info?.startedAt);
  };

  return (
    <>
      <span className="setting-buttons">
        <button type="button" className="btn-primary" disabled={state !== 'idle' || !!blockedReason(status)} onClick={() => void run()}>
          {daemon ? t('toolbar.updateBtn') : t('toolbar.updateBtnNoDaemon')}
        </button>
        {error && <span className="error small">{error}</span>}
      </span>
      {blocked && <UpdateBlockedPanel changes={blocked} busy={state !== 'idle'} error={blockedError} onDiscard={() => void discard()} />}
      {state !== 'idle' &&
        createPortal(
          <div className="server-overlay" role="alertdialog" aria-live="assertive">
            <div className="server-overlay-card">
              {state === 'updating' && (
                <div className="server-overlay-brand">
                  <img src="/icon-192.png" alt="" width={112} height={112} />
                  <h2>{t('toolbar.updatingTitle')}</h2>
                  <p>{daemon ? t('toolbar.updatingBody') : t('toolbar.updatingBodyNoDaemon')}</p>
                </div>
              )}
              {state === 'updated' && done && (
                <>
                  <h2>{t('toolbar.updatedTitle', { from: done.from, to: done.to })}</h2>
                  <p>{t('toolbar.updatedRestart')}</p>
                  {done.discarded && <UpdateDiscardedNotice discarded={done.discarded} />}
                  <span>
                    <button type="button" className="btn-secondary" onClick={() => setState('idle')}>
                      {t('toolbar.updateClose')}
                    </button>
                  </span>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}

/** Depois do reinício: o que o último Atualizar descartou e onde ficou a cópia. Fica até o dono fechar. */
export function UpdateDiscardedMenu() {
  const [discarded, setDiscarded] = useState<UpdateDiscarded | null>(readDiscarded);
  const [open, setOpen] = useState(false);
  if (!discarded) return null;
  const close = () => {
    try {
      window.localStorage.removeItem(DISCARDED_KEY);
    } catch {}
    setDiscarded(null);
  };
  return (
    <div className="update-notice">
      <button className="update-button" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t('toolbar.discardedBadge', { n: discarded.files.length })}
      </button>
      {open && (
        <div className="update-menu" role="dialog" aria-label={t('toolbar.discardedTitle')}>
          <UpdateDiscardedNotice discarded={discarded} onClose={close} />
        </div>
      )}
    </div>
  );
}

/** As notas da versão, o que entra (assunto dos commits), o motivo de não poder atualizar e o botão. */
function UpdateDetails({ status }: { status: UpdateStatus }) {
  const blocked = blockedReason(status);
  const more = status.behind - status.commits.length;
  return (
    <>
      {status.notes && <p className="update-notes">{status.notes}</p>}
      <ul className="update-commits">
        {status.commits.map((c) => (
          <li key={c.hash}>
            <code>{c.hash}</code> {c.subject}
          </li>
        ))}
        {more > 0 && <li className="muted">{t('toolbar.updateMore', { n: more })}</li>}
      </ul>
      {blocked && <p className="muted small">{blocked}</p>}
      {status.dirty && <p className="muted small">{t('toolbar.updateDirty')}</p>}
      {!blocked && !status.daemon && <p className="muted small">{t('toolbar.updateNoDaemon')}</p>}
      <UpdateButton status={status} />
    </>
  );
}

/** "Nova versão" no topo do quadro; some quando está em dia. */
export function UpdateNotice() {
  const [status, setStatus] = useUpdateStatus();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);

  // Ao abrir o menu, relê a parte local (sem buscar no GitHub) para não mostrar um estado velho.
  useEffect(() => {
    if (open) void api.updateStatus().then(setStatus, () => {});
  }, [open, setStatus]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node) && !isInsideDialog(e.target)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!status?.supported || status.behind === 0) return null;
  const title = t('toolbar.updateAvailable', updateVersions(status));
  return (
    <div className="update-notice" ref={root}>
      <button className="update-button" aria-haspopup="dialog" aria-expanded={open} title={title} onClick={() => setOpen(!open)}>
        {t('toolbar.updateBadge')}
      </button>
      {open && (
        <div className="update-menu" role="dialog" aria-label={t('toolbar.updateMenuTitle')}>
          <strong>{title}</strong>
          <UpdateDetails status={status} />
        </div>
      )}
    </div>
  );
}

/** O item "Atualizações" das configurações: em dia ou não, procurar agora e atualizar. */
export function UpdateControls() {
  const [status, setStatus] = useUpdateStatus();
  const [checking, setChecking] = useState(false);
  const check = async () => {
    setChecking(true);
    await api.updateStatus(true).then(setStatus, () => {});
    setChecking(false);
  };

  if (!status) return null;
  if (!status.supported) return <span className="muted small">{t('toolbar.updateUnsupported')}</span>;
  const versions = updateVersions(status);
  const summary = !status.latest
    ? t('toolbar.updateNoRelease', versions)
    : status.behind === 0
      ? t('toolbar.updateUpToDate', { current: status.current ?? '?' })
      : t('toolbar.updateAvailable', versions);
  const checked = status.checkedAt ? ` · ${t('toolbar.updateChecked', { ago: formatAgo(Date.now() - Date.parse(status.checkedAt)) })}` : '';
  return (
    <>
      <span className="setting-buttons">
        <button type="button" className="btn-secondary" disabled={checking} onClick={() => void check()}>
          {checking ? t('toolbar.updateChecking') : t('toolbar.updateCheckBtn')}
        </button>
        <span className="muted small">
          {summary}
          {checked}
        </span>
      </span>
      {status.error && <span className="error small">{t('toolbar.updateFetchError', { error: status.error })}</span>}
      {status.behind > 0 && <UpdateDetails status={status} />}
      <AutoUpdateToggle daemon={!!status.daemon} />
    </>
  );
}

/** "Atualizar sozinho quando todos estiverem livres": desligado por padrão (server/applyWhenFree.ts aplica e deixa o aviso). */
export function AutoUpdateToggle({ daemon, initial = null }: { daemon: boolean; initial?: boolean | null }) {
  const [on, setOn] = useState<boolean | null>(initial);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (initial === null) void api.config().then((c) => setOn(!!c.autoUpdateWhenFree), () => {});
  }, [initial]);
  if (on === null) return null;
  return (
    <div className="auto-update">
      <label className="auto-update-toggle">
        <input
          type="checkbox"
          checked={on}
          onChange={(e) => {
            const next = e.target.checked;
            setError(null);
            api.saveConfig({ autoUpdateWhenFree: next }).then((c) => setOn(!!c.autoUpdateWhenFree), (err: Error) => setError(err.message));
          }}
        />
        <strong>{t('toolbar.wfAutoTitle')}</strong>
      </label>
      <span className="muted small">{t('toolbar.wfAutoDesc')}</span>
      {!daemon && <span className="muted small">{t('toolbar.wfAutoNoDaemon')}</span>}
      {error && <span className="error small">{error}</span>}
    </div>
  );
}
