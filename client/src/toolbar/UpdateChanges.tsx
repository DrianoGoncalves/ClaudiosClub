import type { UpdateDiscarded, UpdateLocalChange, UpdateLocalChanges } from '../../../shared/model';
import { t } from '../i18n';

// Telas do Atualizar quando há arquivo mudado à mão (o servidor classifica: server/updateChanges.ts). São só visual:
// quem chama a API é o UpdateNotice. Aqui: (1) a lista que impede o Atualizar de seguir sozinho, com o texto de
// responsabilidade e o botão "Descartar e atualizar"; (2) o aviso do que o Atualizar descartou sozinho.

function ChangeRow({ file }: { file: UpdateLocalChange }) {
  const own = file.kind === 'own';
  return (
    <li className={own ? 'update-change is-own' : 'update-change'}>
      <code>{file.path}</code>
      <span className="update-change-kind">{own ? t('toolbar.changeOwn') : t('toolbar.changeIntegrated')}</span>
      <span className="muted small update-change-why">{file.reason}</span>
    </li>
  );
}

/** Mudança que o Atualizar não descarta nem pelo botão (arquivo novo, link, conflito): sobra para o terminal. */
export const isStuck = (f: UpdateLocalChange): boolean => f.kind === 'own' && f.why === 'unsupported';

/** O Atualizar parou: a lista classificada, o que será perdido e onde fica a cópia, e o botão. */
export function UpdateBlockedPanel({ changes, busy, error, onDiscard }: { changes: UpdateLocalChanges; busy: boolean; error: string | null; onDiscard: () => void }) {
  const own = changes.files.filter((f) => f.kind === 'own');
  const stuck = changes.files.filter(isStuck);
  return (
    <section className="update-changes" role="group" aria-label={t('toolbar.blockedTitle')}>
      <strong>{t('toolbar.blockedTitle')}</strong>
      <p className="small">{t('toolbar.blockedIntro', { n: changes.files.length })}</p>
      <ul className="update-change-list">
        {changes.files.map((f) => (
          <ChangeRow key={f.path} file={f} />
        ))}
      </ul>
      <p className="update-warn small">{t('toolbar.discardWarn', { own: own.length, total: changes.files.length })}</p>
      <p className="small">
        {t('toolbar.discardBackup')} <code className="update-backup">{changes.backupRoot}</code>
      </p>
      {stuck.length > 0 && <p className="error small">{t('toolbar.discardStuck', { files: stuck.map((f) => f.path).join(', ') })}</p>}
      {error && <p className="error small">{error}</p>}
      <button type="button" className="btn-primary update-discard" disabled={busy || stuck.length > 0} onClick={onDiscard}>
        {busy ? t('toolbar.discarding') : t('toolbar.discardBtn')}
      </button>
    </section>
  );
}

/** O Atualizar descartou arquivos sozinho (e, no "descartar e atualizar", os do dono): quais e onde ficou a cópia. */
export function UpdateDiscardedNotice({ discarded, onClose }: { discarded: UpdateDiscarded; onClose?: () => void }) {
  const own = new Set(discarded.own);
  return (
    <section className="update-changes is-notice" role="status" aria-label={t('toolbar.discardedTitle')}>
      <strong>{t('toolbar.discardedTitle')}</strong>
      <p className="small">{t('toolbar.discardedIntro', { n: discarded.files.length })}</p>
      <ul className="update-change-list">
        {discarded.files.map((f) => (
          <li key={f} className={own.has(f) ? 'update-change is-own' : 'update-change'}>
            <code>{f}</code>
            <span className="update-change-kind">{own.has(f) ? t('toolbar.changeOwn') : t('toolbar.changeIntegrated')}</span>
          </li>
        ))}
      </ul>
      <p className="small">
        {t('toolbar.discardedBackup')} <code className="update-backup">{discarded.backup}</code>
      </p>
      {onClose && (
        <button type="button" className="btn-secondary" onClick={onClose}>
          {t('toolbar.updateClose')}
        </button>
      )}
    </section>
  );
}
