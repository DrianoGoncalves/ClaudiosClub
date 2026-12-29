import type { Task } from '../../../shared/model';
import { locale, t } from '../i18n';
import { noCodeOf, resolutionOf } from './noCode';
import { cardTone } from '../inbox/alertTone';

// Card sem código (ver ./noCode.ts): selo no cartão e bloco no detalhe, com o que o responsável disse ao terminar e, quando quem decide é você, as duas saídas.

type NameOf = (id: string | null) => string | null;

/**
 * Selo do cartão: "Sem código". Em Finalizado (card concluído sem código, `Task.resolution`) é sempre neutro e o motivo vai na dica: concluir não é erro nem espera.
 * Em "fazendo", amarelo quando espera você (o aviso foi para a sua caixa); senão neutro. Só texto: o cartão é um botão.
 */
export function NoCodeBadge({ task }: { task: Pick<Task, 'noCode' | 'status' | 'resolution'> }) {
  const r = resolutionOf(task);
  if (r)
    return (
      <span className="task-badge task-nocode small" title={t('tasks.noCodeResolvedHint', { reason: r.reason })}>
        {t('tasks.noCodeBadge')}
      </span>
    );
  const n = noCodeOf(task);
  if (!n) return null;
  return (
    <span className={`task-badge task-nocode small${n.to === 'owner' ? ` ${cardTone('owner')}` : ''}`} title={t('tasks.noCodeBadgeHint')}>
      {t('tasks.noCodeBadge')}
    </span>
  );
}

/**
 * Bloco do detalhe: por que o card está parado em "fazendo", com quem está a decisão e o que o responsável disse ao terminar (a análise ou a resposta pode estar aí; texto puro).
 * As saídas da decisão sua (`to: 'owner'`) ficam no rodapé fixo do painel: "Devolver ao responsável" (uma mensagem na conversa dele) e, em "Mais", "Cancelar tarefa". Com o gestor, só o aviso:
 * ele decide pela conversa dele. `note`: o que o último "Devolver" deixou quando não deu erro (a mensagem ficou guardada): um aviso neutro, não um erro.
 */
export function NoCodeBlock({ task, nameOf, note = null }: { task: Task; nameOf: NameOf; note?: string | null }) {
  const n = noCodeOf(task);
  if (!n) return null;
  const manager = n.to === 'manager' ? ((task.requestedBy && nameOf(task.requestedBy)) || t('tasks.fuManagerFallback')) : null;
  return (
    <section className="task-nocode-box" aria-label={t('tasks.noCodeTitle')}>
      <header className="task-doubt-head">
        <b>{t('tasks.noCodeTitle')}</b>
        <span className={`task-badge small${n.to === 'owner' ? ` ${cardTone('owner')}` : ''}`}>{t('tasks.noCodeBadge')}</span>
      </header>
      <p className="muted small">{manager ? t('tasks.noCodeManager', { name: manager }) : t('tasks.noCodeOwner')}</p>
      {n.summary && (
        <details className="fu-details" open>
          <summary>{t('tasks.noCodeSaid')}</summary>
          <p className="fu-text">{n.summary}</p>
        </details>
      )}
      {note && (
        <p className="small task-nocode-note" role="status">
          {note}
        </p>
      )}
    </section>
  );
}

/**
 * Bloco do detalhe do card concluído sem código (`Task.resolution`): quem decidiu, quando e o motivo (texto puro, é de quem decidiu). Neutro: é um card concluído, não uma pendência.
 * `by` é 'user' (você, pelo Claudio’s Club) ou o id do gestor que pediu o card.
 */
export function NoCodeResolvedBlock({ task, nameOf }: { task: Pick<Task, 'resolution' | 'status'>; nameOf: NameOf }) {
  const r = resolutionOf(task);
  if (!r) return null;
  const who = r.by === 'user' ? t('tasks.noCodeResolvedByYou') : (nameOf(r.by) ?? t('tasks.fuManagerFallback'));
  const when = new Date(r.at).toLocaleString(locale(), { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return (
    <section className="task-nocode-box" aria-label={t('tasks.noCodeResolvedTitle')}>
      <header className="task-doubt-head">
        <b>{t('tasks.noCodeResolvedTitle')}</b>
        <span className="task-badge small">{t('tasks.noCodeBadge')}</span>
      </header>
      <p className="muted small">{t('tasks.noCodeResolvedBy', { who, when })}</p>
      <details className="fu-details" open>
        <summary>{t('tasks.noCodeResolvedReason')}</summary>
        <p className="fu-text">{r.reason}</p>
      </details>
    </section>
  );
}

