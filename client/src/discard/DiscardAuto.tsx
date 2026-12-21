import { useCallback, useEffect, useId, useState } from 'react';
import type { DiscardPolicy } from '../../../shared/model';
import { api } from '../api';
import { t } from '../i18n';

// A chave "automação total" do descarte, nas configurações do projeto. O servidor é quem guarda (assinado, fora do projeto) e quem aplica: aqui só se liga e desliga e se explica o efeito.

export interface DiscardAutoState {
  /** null = lendo, falhou ou o servidor não tem a rota (o controle some). */
  policy: DiscardPolicy | null;
  error: string | null;
  saving: boolean;
  save: (fullAuto: boolean) => Promise<void>;
}

const isPolicy = (x: unknown): x is DiscardPolicy => typeof x === 'object' && x !== null && typeof (x as DiscardPolicy).fullAuto === 'boolean';

export function useDiscardPolicy(projectId: string): DiscardAutoState {
  const [policy, setPolicy] = useState<DiscardPolicy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let live = true;
    setPolicy(null);
    setError(null);
    api.discardPolicy(projectId).then(
      (p) => live && isPolicy(p) && setPolicy(p),
      (e: Error) => live && !/: 404$/.test(e.message) && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [projectId]);
  const save = useCallback(
    async (fullAuto: boolean) => {
      setSaving(true);
      setError(null);
      try {
        const saved = await api.saveDiscardPolicy(projectId, fullAuto);
        setPolicy(isPolicy(saved) ? saved : await api.discardPolicy(projectId));
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setSaving(false);
      }
    },
    [projectId],
  );
  return { policy, error, saving, save };
}

export function DiscardAutoView({ state }: { state: DiscardAutoState }) {
  const labelId = useId();
  const { policy, saving, error, save } = state;
  if (!policy) return error ? <p className="error small" role="alert">{error}</p> : null;
  const on = policy.fullAuto;
  return (
    <div className="discard-auto">
      <div className="board-review-row board-commit-row">
        <span id={labelId}>{t('discard.autoTitle')}</span>
        <button type="button" className="btn-secondary btn-toggle" aria-pressed={on} aria-labelledby={labelId} disabled={saving} onClick={() => void save(!on)}>
          {on ? t('discard.autoOn') : t('discard.autoOff')}
        </button>
      </div>
      <p className="muted small">{t('discard.autoFrees')}</p>
      <p className="muted small">{t('discard.autoAsks')}</p>
      {policy.source === 'default' && <p className="muted small">{t('discard.autoDefault')}</p>}
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
