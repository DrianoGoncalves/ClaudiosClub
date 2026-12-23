// O CI do GitHub no cartão do quadro: a marca do GitHub + um desenho do estado (relógio de areia, arco girando, visto, X, aviso), para não depender só da cor. Fica fora do botão do cartão (link não cabe dentro de botão).

import type { ReactNode } from 'react';
import type { TaskCi } from '../../../shared/ci';
import { cardTone } from '../inbox/alertTone';
import { t } from '../i18n';
import { CheckIcon, GitHubIcon, HourglassIcon, LoaderIcon, WarnIcon, XIcon } from '../icons';

type Look = { text: string; tone: Parameters<typeof cardTone>[0]; glyph: ReactNode };

const LOOK: Record<TaskCi['state'], () => Look> = {
  queued: () => ({ text: t('tasks.ci.queued'), tone: 'queue', glyph: <HourglassIcon size={11} /> }),
  running: () => ({ text: t('tasks.ci.running'), tone: 'recommended', glyph: <LoaderIcon size={11} /> }),
  success: () => ({ text: t('tasks.ci.success'), tone: 'approved', glyph: <CheckIcon size={11} /> }),
  failure: () => ({ text: t('tasks.ci.failure'), tone: 'rejected', glyph: <XIcon size={11} /> }),
  infra: () => ({ text: t('tasks.ci.infra'), tone: 'queue', glyph: <WarnIcon size={11} /> }),
};

/** O texto do estado, para o tooltip e o leitor de tela. */
export const ciText = (ci: TaskCi): string => (LOOK[ci.state] ?? LOOK.queued)().text;

/** Só abre o que é do GitHub (o servidor já filtra; a tela não confia). */
const safeUrl = (url?: string): string | null => (url && /^https:\/\/github\.com\//.test(url) ? url : null);

/** Sem `ci` (card fora do modo CI ou ainda não mesclado): nada. */
export function CardCi({ ci }: { ci?: TaskCi }) {
  if (!ci) return null;
  const { text, tone, glyph } = (LOOK[ci.state] ?? LOOK.queued)();
  const url = safeUrl(ci.url);
  const label = url ? `${text} · ${t('tasks.ci.open')}` : text;
  const inner = (
    <>
      <GitHubIcon size={13} />
      {glyph}
    </>
  );
  const cls = `task-ci is-${ci.state} ${cardTone(tone)}`;
  return url ? (
    <a className={cls} href={url} target="_blank" rel="noopener noreferrer" title={label} aria-label={label}>
      {inner}
    </a>
  ) : (
    <span className={cls} role="img" title={label} aria-label={label}>
      {inner}
    </span>
  );
}
