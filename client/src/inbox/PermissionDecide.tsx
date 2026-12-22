import { t } from '../i18n';
import { CheckIcon, XIcon } from '../icons';

// Aprovar ou negar o pedido de permissão na própria caixa (mesma rota do cartão da conversa). Só ícones: o texto vai no `title` (hover) e no `aria-label`.

interface Props {
  /** Manda a resposta; quem chama relê a caixa (o item some) e guarda o erro. */
  onDecide: (allow: boolean) => void | Promise<void>;
  /** Há uma resposta em andamento: os botões ficam parados (um clique duplo responderia duas vezes). */
  busy?: boolean;
  /** O erro da última tentativa (403, rede). */
  error?: string | null;
}

export function PermissionDecide({ onDecide, busy = false, error = null }: Props) {
  return (
    <div className="plan-decide inbox-perm">
      <div className="plan-decide-btns">
        <button type="button" className="btn-primary btn-icon plan-decide-btn" title={t('inbox.perm.approveHint')} aria-label={t('chat.approve')} disabled={busy} onClick={() => void onDecide(true)}>
          <CheckIcon />
        </button>
        <button type="button" className="btn-secondary btn-icon plan-decide-btn is-reject" title={t('inbox.perm.denyHint')} aria-label={t('chat.deny')} disabled={busy} onClick={() => void onDecide(false)}>
          <XIcon />
        </button>
      </div>
      {error && (
        <p className="error small" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
