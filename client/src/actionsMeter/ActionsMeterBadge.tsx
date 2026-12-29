import { t } from '../i18n';
import { GaugeIcon, LockIcon, WarnIcon } from '../icons';
import { useActionsMeter } from './useActionsMeter';
import { meterBadge, type MeterBadge, type MeterResponse } from './meterRules';

// Selo dos minutos do GitHub Actions no painel do projeto e no quadro (ver server/actionsMeter.ts). Só o desenho (e o %): o texto inteiro vai no title e no aria-label.

const detailOf = (b: Extract<MeterBadge, { kind: 'percent' }>) =>
  b.used !== null && b.included !== null && b.unit ? t('toolbar.meterDetail', { used: b.used, included: b.included, unit: b.unit }) : '';

/** A frase do title/aria-label de um estado. */
export function meterBadgeText(b: MeterBadge): string {
  switch (b.kind) {
    case 'percent': {
      const hint = b.percent >= 100 ? t('toolbar.meterBadgeFull') : b.level === 'alert' ? t('toolbar.meterBadgeAlert') : b.level === 'attention' ? t('toolbar.meterBadgeAttention') : '';
      return `${t('toolbar.meterBadgeOk', { percent: b.percent, detail: detailOf(b) })}.${hint ? ` ${hint}` : ''}`;
    }
    case 'auth':
      return t('toolbar.meterBadgeAuth');
    case 'no-permission':
      return t('toolbar.meterBadgeNoPermission', { reason: b.reason });
    case 'error':
      return t('toolbar.meterBadgeError', { reason: b.reason });
  }
}

/** O selo de um estado já lido (a leitura fica no container). Oculto quando não há o que mostrar e nos projetos que não são de repositório privado. */
export function ActionsMeterBadgeView({ view, projectId }: { view: MeterResponse | null | undefined; projectId: string }) {
  const b = meterBadge(view, projectId);
  if (!b) return null;
  const text = meterBadgeText(b);
  const level = b.kind === 'percent' ? b.level : b.kind;
  return (
    <span className="meter-badge" data-level={level} title={text} aria-label={text} role="img">
      {b.kind === 'percent' ? <GaugeIcon size={13} /> : b.kind === 'auth' ? <LockIcon size={13} /> : <WarnIcon size={13} />}
      {b.kind === 'percent' && <span className="meter-badge-num">{b.percent}%</span>}
    </span>
  );
}

export function ActionsMeterBadge({ projectId }: { projectId: string }) {
  return <ActionsMeterBadgeView view={useActionsMeter()} projectId={projectId} />;
}
