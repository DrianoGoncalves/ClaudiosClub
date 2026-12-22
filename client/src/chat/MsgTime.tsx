import type { EngineOverride } from '../../../shared/model';
import { locale, t } from '../i18n';
import { engineName } from '../staff/fallbackEngine';
import { msgTimeFull, msgTimeLabel } from './timeLabel';

/** Rodape do balao: horario, nome de quem enviou (balao de outro funcionario) e motor secundario. */
export function MsgTime({ at, fallback, sender }: { at: string | null | undefined; fallback?: EngineOverride | null; sender?: string }) {
  const label = msgTimeLabel(at, locale());
  if (!label && !fallback && !sender) return null;
  return (
    <span className="msg-time">
      {sender && <span className="msg-sender" title={t('chat.sentByHint', { name: sender })}>{sender}</span>}
      {sender && label && ' · '}
      {label && at && <time dateTime={at} title={msgTimeFull(at, locale()) ?? undefined}>{label}</time>}
      {fallback && <span title={t('chat.fallbackModelHint', { model: fallback.model })}>{label && ' \u00b7 '}{t('chat.fallbackMessage', { engine: t(engineName(fallback.engine)) })}</span>}
    </span>
  );
}
