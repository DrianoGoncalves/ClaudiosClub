import { useState } from 'react';
import type { ChatItem } from '../../../shared/model';
import { t } from '../i18n';

/** O botão do aviso de negação: o rótulo, o que ele faz e se está ocupado (ou impedido, com o motivo no `title`). */
export interface DenialAction {
  label: string;
  run: () => void;
  disabled?: boolean;
  title?: string;
}

type NoticeItem = Extract<ChatItem, { kind: 'notice' }>;

/**
 * Aviso de ferramenta negada: o texto do servidor e, conforme a dica, um botão com o que fazer a seguir.
 * `onIgnore` é o "Ignorar" (o mesmo × do item na caixa: o aviso some dos dois lados); vale com ou sem dica.
 */
export function DenialNotice({ item, action, onIgnore }: { item: NoticeItem; action: DenialAction | null; onIgnore?: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const ignore = async () => {
    setBusy(true);
    try {
      await onIgnore?.();
    } finally {
      setBusy(false);
    }
  };
  return <DenialNoticeView item={item} action={action} busy={busy} onIgnore={onIgnore ? () => void ignore() : undefined} />;
}

/** O aviso sem estado (testável sem navegador): `busy` trava o Ignorar enquanto o servidor responde; sem `onIgnore`, o botão não aparece. */
export function DenialNoticeView({ item, action, busy = false, onIgnore }: { item: NoticeItem; action: DenialAction | null; busy?: boolean; onIgnore?: () => void }) {
  const text = <span>{item.text}</span>;
  if (!action && !onIgnore) {
    return (
      <div className={`chat-notice chat-notice-${item.tone}`} data-item-id={item.id}>
        {text}
      </div>
    );
  }
  return (
    <div className={`chat-notice chat-notice-${item.tone} has-action`} data-item-id={item.id}>
      {text}
      <div className="chat-notice-actions">
        {action && (
          <button type="button" className="btn-secondary chat-notice-btn" disabled={action.disabled || busy} title={action.title} onClick={action.run}>
            {action.label}
          </button>
        )}
        {onIgnore && (
          <button type="button" className="btn-secondary chat-notice-btn" disabled={busy} title={t('inbox.denied.dismissTitle')} onClick={onIgnore}>
            {t('chat.secretIgnore')}
          </button>
        )}
      </div>
    </div>
  );
}
