import type { Task } from '../../../shared/model';
import { t } from '../i18n';
import { cardTone } from '../inbox/alertTone';
import { HourglassIcon } from '../icons';
import { contestOf, contestText, impasseDecider, type ContestView } from './contest';

// Contestação da reprovação (ver ./contest.ts): selo no cartão e bloco no detalhe. Só texto (o cartão é um botão); a cor vem dos tons de alerta, nenhuma nova.

type NameOf = (id: string | null) => string | null;
type Marked = Pick<Task, 'contest' | 'status' | 'rejections' | 'delivery' | 'waitReason' | 'requestedBy'>;

/** O tom: amarelo (espera você) só no impasse que cabe ao dono; no resto a espera é de outra pessoa, e o selo fica neutro. */
const toneOf = (view: ContestView): string => (view.stage === 'impasse' && view.to === 'owner' ? ` ${cardTone('owner')}` : '');

/**
 * Selo do cartão: ampulheta + "Contestando" (em "fazendo": espera o revisor) ou "Impasse" (em Aguardar: quem pediu decide). Com o cartão em :hover ou :focus-visible o rótulo vira o texto curto
 * do estado (rodada e quem decide); o `title` leva o mesmo texto.
 */
export function ContestBadge({ task, nameOf }: { task: Marked; nameOf: NameOf }) {
  const view = contestOf(task);
  if (!view) return null;
  const text = contestText(view, impasseDecider(view, task.requestedBy, nameOf));
  return (
    <span className={`task-badge task-contest small${toneOf(view)}`} title={text}>
      <HourglassIcon size={12} />
      <span className="task-contest-short">{t(view.stage === 'review' ? 'tasks.contestBadge' : 'tasks.impasseBadge')}</span>
      <span className="task-contest-full">{text}</span>
    </span>
  );
}

/**
 * Bloco do detalhe: o mesmo estado do selo, com os itens contestados (o que o revisor pediu, o que o responsável respondeu e, se já decidiu, o que o revisor fez). Texto dos funcionários, sempre puro.
 * No impasse o servidor já apagou `contest`, então só o texto de quem decide aparece.
 */
export function ContestBlock({ task, nameOf }: { task: Task; nameOf: NameOf }) {
  const view = contestOf(task);
  if (!view) return null;
  const text = contestText(view, impasseDecider(view, task.requestedBy, nameOf));
  const items = view.stage === 'review' ? (task.contest?.items ?? []) : [];
  return (
    <section className="task-contest-box" aria-label={t('tasks.contestTitle')}>
      <header className="task-doubt-head">
        <b>{t('tasks.contestTitle')}</b>
        <span className={`task-badge task-contest small${toneOf(view)}`}>
          <HourglassIcon size={12} />
          <span>{t(view.stage === 'review' ? 'tasks.contestBadge' : 'tasks.impasseBadge')}</span>
        </span>
      </header>
      <p className="muted small">{text}</p>
      {items.length > 0 && (
        <details className="fu-details" open>
          <summary>{t('tasks.contestReply')}</summary>
          <ul className="task-contest-items small">
            {items.map((i) => (
              <li key={i.id}>
                <b>{i.id}</b>
                {i.where && <span className="muted"> · {i.where}</span>}
                {i.decision && <span> · {t(i.decision === 'keep' ? 'tasks.contestKept' : 'tasks.contestWithdrawn')}</span>}
                <p className="fu-text">{i.answer || t('tasks.contestNoAnswer')}</p>
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
