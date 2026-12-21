import { useState } from 'react';
import { t } from '../i18n';
import { WHEN_FREE_DEFAULT_MINUTES } from './whenFree';

// A escolha dentro do aviso de Reiniciar/Atualizar quando há trabalho em andamento: esperar todos ficarem livres (padrão) ou agora.
// O modal só devolve "OK" ou "Cancelar", então a escolha sai pelo `onChoose` (quem pediu guarda e lê depois do OK).

export type WhenFreeChoiceValue = 'wait' | 'now';

export function WhenFreeChoice({ mode, onChoose, initial = 'wait' }: { mode: 'restart' | 'update'; onChoose?: (v: WhenFreeChoiceValue) => void; initial?: WhenFreeChoiceValue }) {
  const [value, setValue] = useState<WhenFreeChoiceValue>(initial);
  const pick = (v: WhenFreeChoiceValue) => {
    setValue(v);
    onChoose?.(v);
  };
  return (
    <fieldset className="when-free-choice">
      <legend>{t('toolbar.wfChoiceTitle')}</legend>
      <label className="when-free-option">
        <input type="radio" name="when-free-choice" checked={value === 'wait'} onChange={() => pick('wait')} />
        <span>
          <strong>{t('toolbar.wfChoiceWait')}</strong>
          <span className="muted small">{t(mode === 'update' ? 'toolbar.wfChoiceWaitHelpUpdate' : 'toolbar.wfChoiceWaitHelpRestart', { min: WHEN_FREE_DEFAULT_MINUTES })}</span>
        </span>
      </label>
      <label className="when-free-option">
        <input type="radio" name="when-free-choice" checked={value === 'now'} onChange={() => pick('now')} />
        <span>
          <strong>{t('toolbar.wfChoiceNow')}</strong>
          <span className="muted small">{t('toolbar.wfChoiceNowHelp')}</span>
        </span>
      </label>
    </fieldset>
  );
}
