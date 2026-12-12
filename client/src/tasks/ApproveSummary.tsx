import { t } from '../i18n';
import { CheckIcon, HourglassIcon, XIcon } from '../icons';
import type { SummaryLine } from './approveLines';

// O resumo antes de aprovar (ver ./approveLines.ts), no rodapé do painel: três linhas curtas, cada uma com o ícone do tom (visto, ampulheta, X) e o texto ao lado.
// Os bloqueadores abertos listam até três itens, uma linha cada (o texto inteiro no hover).

const ICON = { ok: CheckIcon, warn: HourglassIcon, fail: XIcon } as const;
const SHOWN = 3;

export function ApproveSummary({ lines }: { lines: SummaryLine[] }) {
  if (!lines.length) return null;
  return (
    <ul className="approve-summary" aria-label={t('tasks.sumLabel')}>
      {lines.map((l) => {
        const Icon = ICON[l.tone];
        return (
          <li key={l.id} className={`approve-sum-line is-${l.tone}`} data-sum={l.id}>
            <span className="approve-sum-icon">
              <Icon size={12} />
            </span>
            <span className="approve-sum-text">{l.text}</span>
            {l.items && (
              <ul className="approve-sum-items">
                {l.items.slice(0, SHOWN).map((i) => (
                  <li key={i.id} title={`${i.id}${i.where ? ` · ${i.where}` : ''}: ${i.problem}`}>
                    <b>{i.id}</b> {i.problem}
                  </li>
                ))}
                {l.items.length > SHOWN && <li className="muted">{t('tasks.sumBlockersMore', { n: l.items.length - SHOWN })}</li>}
              </ul>
            )}
          </li>
        );
      })}
    </ul>
  );
}
