import type { StaffProfile } from '../../../shared/model';
import { t } from '../i18n';
import { reviewerOption } from './reviewPick';

// O seletor de quem revisa: o mesmo no painel do card (ReviewDelegate) e no atalho da caixa (inbox/ReviewShortcut). Opção "Nome | cargo", com o
// cargo cortado; o texto inteiro fica no title (opção e seletor) e no aria-label do seletor.

interface Props {
  reviewers: StaffProfile[];
  value: string;
  onChange: (staffId: string) => void;
}

export function ReviewerSelect({ reviewers, value, onChange }: Props) {
  const full = reviewers.find((s) => s.id === value);
  const fullText = full ? reviewerOption(full).full : '';
  return (
    <select
      className="reviewer-select"
      value={value}
      onChange={(e) => onChange(e.target.value)}
      aria-label={fullText ? `${t('tasks.whoReviews')}: ${fullText}` : t('tasks.whoReviews')}
      title={fullText || undefined}
    >
      {reviewers.map((s) => {
        const o = reviewerOption(s);
        return (
          <option key={s.id} value={s.id} title={o.full}>
            {o.label}
          </option>
        );
      })}
    </select>
  );
}
