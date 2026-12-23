import { useEffect, useState } from 'react';
import { api } from '../api';
import { t } from '../i18n';
import { CheckIcon, TrashIcon } from '../icons';

// Token da extensão Playwright MCP Bridge (Configurações → "Permitir que o GPT use meu Chrome"): campo só de escrita. O servidor
// guarda no cofre e só responde se está configurado, então o valor nunca volta para a tela: depois de salvar, o campo esvazia.

interface ViewProps {
  configured: boolean | null;
  draft: string;
  busy: boolean;
  /** Resultado da última ação, ou o erro. */
  note: { kind: 'ok' | 'error'; text: string } | null;
  onDraft: (v: string) => void;
  onSave: () => void;
  onRemove: () => void;
}

export function ChromeTokenView({ configured, draft, busy, note, onDraft, onSave, onRemove }: ViewProps) {
  return (
    <form
      className="chrome-token"
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
    >
      {configured !== null && (
        <span className={`chrome-token-state ${configured ? 'ok' : 'muted'} small`} role="status">
          {t(configured ? 'toolbar.chromeTokenOn' : 'toolbar.chromeTokenOff')}
        </span>
      )}
      <div className="chrome-token-row">
        <input
          type="password"
          className="mono"
          value={draft}
          maxLength={512}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="new-password"
          aria-label={t('toolbar.chromeTokenField')}
          placeholder={t(configured ? 'toolbar.chromeTokenPlaceholderSet' : 'toolbar.chromeTokenPlaceholderNew')}
          onChange={(e) => onDraft(e.target.value)}
        />
        <button type="submit" className="btn-primary btn-icon" disabled={busy || !draft.trim()} title={t('toolbar.chromeTokenSave')} aria-label={t('toolbar.chromeTokenSave')}>
          <CheckIcon size={14} />
        </button>
        {configured && (
          <button type="button" className="btn-secondary btn-icon" disabled={busy} title={t('toolbar.chromeTokenDelete')} aria-label={t('toolbar.chromeTokenDelete')} onClick={onRemove}>
            <TrashIcon size={14} />
          </button>
        )}
      </div>
      {note && (
        <span className={`${note.kind === 'ok' ? 'ok' : 'error'} small`} role={note.kind === 'ok' ? 'status' : 'alert'}>
          {note.text}
        </span>
      )}
      <span className="chrome-token-risk muted small">{t('toolbar.chromeTokenRisk')}</span>
    </form>
  );
}

/** `initialConfigured` só existe para a tela estática dos testes (o efeito não roda lá). */
export function ChromeTokenField({ initialConfigured = null }: { initialConfigured?: boolean | null }) {
  const [configured, setConfigured] = useState<boolean | null>(initialConfigured);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<ViewProps['note']>(null);

  useEffect(() => {
    let alive = true;
    api.chromeToken().then(
      (r) => alive && setConfigured(r.configured),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);

  const run = async (action: () => Promise<{ configured: boolean }>, okKey: 'toolbar.chromeTokenSaved' | 'toolbar.chromeTokenRemoved') => {
    setBusy(true);
    setNote(null);
    try {
      const r = await action();
      setConfigured(r.configured);
      // O valor sai da tela assim que o servidor aceita: nada fica no estado nem no campo.
      setDraft('');
      setNote({ kind: 'ok', text: t(okKey) });
    } catch (err) {
      setNote({ kind: 'error', text: (err as Error).message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <ChromeTokenView
      configured={configured}
      draft={draft}
      busy={busy}
      note={note}
      onDraft={(v) => {
        setDraft(v);
        setNote(null);
      }}
      onSave={() => draft.trim() && void run(() => api.saveChromeToken(draft.trim()), 'toolbar.chromeTokenSaved')}
      onRemove={() => void run(() => api.removeChromeToken(), 'toolbar.chromeTokenRemoved')}
    />
  );
}
