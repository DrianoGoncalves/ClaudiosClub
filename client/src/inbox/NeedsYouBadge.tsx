import { t } from '../i18n';
import { toneClass } from './alertTone';
import { needsYouText, type NeedsYou } from './needsYou';

/**
 * Selo "precisa de você" (tom `action`) dos cartões de tarefa, funcionário e projeto: ponto amarelo e o texto, ou só o ponto e a contagem (`compact`).
 * O motivo vai no `aria-label` e no `title` (o texto visível é curto). Sem pendência, não desenha nada.
 * Com `onOpen`, vira botão (Enter e clique) que abre a caixa filtrada pelos mesmos itens que o selo conta.
 */
export function NeedsYouBadge({ needs, compact = false, onOpen }: { needs: NeedsYou | null | undefined; compact?: boolean; onOpen?: () => void }) {
  if (!needs) return null;
  const { text, label } = needsYouText(needs);
  const cls = `needs-badge ${toneClass('action')}${compact ? ' is-compact' : ''}`;
  const body = (
    <>
      <span className="needs-dot" aria-hidden="true" />
      {compact ? needs.count > 1 && <span aria-hidden="true">{needs.count}</span> : <span aria-hidden="true">{text}</span>}
    </>
  );
  if (!onOpen) {
    return (
      <span className={cls} role="img" aria-label={label} title={label}>
        {body}
      </span>
    );
  }
  const title = `${label}\n${t('needs.openInbox')}`;
  return (
    <button type="button" className={`${cls} is-button nodrag nokey`} aria-label={`${label}. ${t('needs.openInbox')}`} title={title} onClick={onOpen}>
      {body}
    </button>
  );
}
