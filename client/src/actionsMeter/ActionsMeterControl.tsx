import { useEffect, useState } from 'react';
import { t } from '../i18n';
import { CheckIcon, CopyIcon } from '../icons';
import { METER_AUTH_POLL_MS, METER_POLL_MS, useActionsMeter } from './useActionsMeter';
import type { MeterView } from './meterRules';

// Abaixo do interruptor, nas Configurações: o estado do medidor e, enquanto falta o escopo `user`, o passo de autorização que o servidor devolve (código de uma vez, página do
// GitHub e o comando de reserva). O servidor pede o escopo ao gh sozinho ao ligar; aqui só se mostra o passo e se espera o dono confirmar no GitHub.

/** Só a página oficial de autorização por código vira link (o texto vem do gh via servidor). */
const safeUrl = (url: string | null): string | null => (url && /^https:\/\/github\.com\/login\/device(\/|\?|$)/.test(url) ? url : null);

const detailOf = (v: Extract<MeterView, { state: 'ok' }>) =>
  v.used !== null && v.included !== null && v.unit ? t('toolbar.meterDetail', { used: v.used, included: v.included, unit: v.unit }) : '';

export function ActionsMeterControlView({ view, copied, onCopy }: { view: MeterView | null | undefined; copied: boolean; onCopy: (command: string) => void }) {
  if (view === undefined) return <span className="muted small">{t('toolbar.meterLoading')}</span>;
  if (view === null || view.state === 'desligado') return null;
  if (view.state === 'falta-autorizar') {
    const url = safeUrl(view.url);
    return (
      <div className="meter-auth" role="status">
        <p className="small">{t('toolbar.meterAuthIntro')}</p>
        {view.code && (
          <p className="meter-auth-code">
            <span className="muted small">{t('toolbar.meterAuthCode')}</span> <code className="mono">{view.code}</code>
            {url && (
              <>
                {' '}
                <a className="link small" href={url} target="_blank" rel="noopener noreferrer">
                  {t('toolbar.meterAuthOpen')}
                </a>
              </>
            )}
          </p>
        )}
        <p className="muted small">{t('toolbar.meterAuthCommand')}</p>
        <div className="meter-auth-cmd">
          <code className="mono">{view.command}</code>
          <button type="button" className="btn-secondary btn-icon" title={copied ? t('toolbar.meterAuthCopied') : t('toolbar.meterAuthCopy')} aria-label={t('toolbar.meterAuthCopy')} onClick={() => onCopy(view.command)}>
            {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
          </button>
        </div>
      </div>
    );
  }
  if (view.state === 'ok') {
    return (
      <span className="meter-state small" role="status">
        {view.percent !== null
          ? t('toolbar.meterStateOk', { percent: view.percent, detail: detailOf(view) })
          : t('toolbar.meterStateNoPercent', { note: view.note ? `: ${view.note}` : '' })}
      </span>
    );
  }
  return (
    <span className="meter-state error small" role="alert">
      {view.state === 'sem-permissao' ? t('toolbar.meterStateNoPermission', { reason: view.reason }) : t('toolbar.meterStateError', { reason: view.reason })}
    </span>
  );
}

/** Só existe com a opção ligada. Relê de 3 em 3 s no primeiro minuto e enquanto falta autorizar (o dono está no GitHub); depois, no ritmo do selo. */
export function ActionsMeterControl() {
  const [fast, setFast] = useState(true);
  const [copied, setCopied] = useState(false);
  const [needsAuth, setNeedsAuth] = useState(false);
  const view = useActionsMeter(fast || needsAuth ? METER_AUTH_POLL_MS : METER_POLL_MS);
  useEffect(() => {
    const id = setTimeout(() => setFast(false), 60_000);
    return () => clearTimeout(id);
  }, []);
  useEffect(() => setNeedsAuth(view?.state === 'falta-autorizar'), [view]);
  useEffect(() => {
    if (!copied) return;
    const id = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(id);
  }, [copied]);
  return (
    <ActionsMeterControlView
      view={view}
      copied={copied}
      onCopy={(command) => void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => {})}
    />
  );
}
