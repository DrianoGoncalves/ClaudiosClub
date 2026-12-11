import { isClosed, satisfiesDependency, type Task, type TaskStatus } from '../../../shared/model';
import { t } from '../i18n';
import { SectionSummary } from './SectionSummary';
import { waitClass } from './waitTone';

// Dependências da tarefa ("Bloqueada por"): outras tarefas do mesmo projeto que precisam estar prontas antes.
// O servidor recusa id que não existe e ciclo (a mensagem vem no erro de salvar); aqui só se escolhe numa lista.

/** O mesmo teto do servidor (`BlockedBy` em server/tasks.ts). */
export const MAX_DEPS = 20;

type DepTask = Pick<Task, 'id' | 'title' | 'status' | 'codeAt' | 'merged'> & { review?: { verdict?: 'approved' | 'rejected' | null } | null; autoMerge?: { stopped?: unknown } | null };

/** As dependências de `task` que ainda seguram ela: existem no projeto e não estão prontas, nem prontas com o código ainda por juntar ao projeto (a regra de `blockers`, no servidor). Cancelada continua segurando. */
export function openBlockers(task: Pick<Task, 'blockedBy'>, tasks: DepTask[]): DepTask[] {
  return (task.blockedBy ?? []).flatMap((id) => tasks.find((o) => o.id === id && !satisfiesDependency(o)) ?? []);
}

/**
 * As bloqueadoras que o cartão ainda mostra como "Esperando": sem a que o revisor já aprovou (ela segue em Revisão só até mesclar; o servidor
 * ainda segura a dependente, mas não há mais nada a esperar da revisão, então fica só a posição na fila). Fica a aprovada cuja mescla
 * automática parou (`autoMerge.stopped`): ela não mescla sozinha, e quem a destrava é você.
 */
export const shownBlockers = (blockers: DepTask[]): DepTask[] =>
  blockers.filter((o) => !(o.status === 'review' && o.review?.verdict === 'approved') || !!o.autoMerge?.stopped);

const cancelledTag = (o: Pick<DepTask, 'status'>) => (o.status === 'cancelled' ? ` (${t('tasks.cancelledTag')})` : '');
/** O nome da bloqueadora no selo e no detalhe: “Título”, e "(cancelada)" quando ela fechou sem entrega (não vai ficar pronta). */
export const blockerName = (o: Pick<DepTask, 'title' | 'status'>) => `“${o.title}”${cancelledTag(o)}`;

/** Mesmas tarefas, em qualquer ordem. */
export const sameDeps = (a: string[], b: string[]) => a.length === b.length && a.every((id) => b.includes(id));

/**
 * O que a lista de dependências oferece: `open` = tarefas abertas (qualquer status menos Pronto) de `tasks`, que já vêm do
 * projeto, sem a própria; a cancelada só entra se já é uma dependência (ela continua segurando, e precisa poder ser tirada;
 * ninguém escolhe uma cancelada para esperar); `old` = vínculos já gravados em `value` que não entram aí (tarefa pronta, ou id
 * que não está neste projeto: `task` null), para continuarem à vista e poderem ser tirados.
 */
export function depChoices(tasks: DepTask[], selfId: string | null, value: string[]) {
  const open = tasks.filter((o) => o.id !== selfId && (!isClosed(o) || (o.status === 'cancelled' && value.includes(o.id))));
  const old = value.filter((id) => id !== selfId && !open.some((o) => o.id === id)).map((id) => ({ id, task: tasks.find((o) => o.id === id) ?? null }));
  return { open, old };
}

/** O resumo do cabeçalho recolhido: quantas dependências a tarefa tem e se alguma ainda está em aberto (a que ainda segura: cancelada conta). */
export function depsSummary(value: string[], tasks: DepTask[]): string {
  if (!value.length) return t('tasks.depsSumNone');
  const open = openBlockers({ blockedBy: value }, tasks).length;
  return `${t(value.length === 1 ? 'tasks.depsSumOne' : 'tasks.depsSumOther', { n: value.length })} · ${open ? t('tasks.depsSumOpen', { n: open }) : t('tasks.depsSumDone')}`;
}

/**
 * Lista para marcar as dependências: só tarefas abertas do projeto; vínculos antigos (pronta ou de fora) ficam numa lista à parte, só para tirar.
 * `collapsible` (o detalhe da tarefa) põe a lista numa seção recolhida, com o resumo no cabeçalho; sem ele (o formulário de criar, que já está
 * dentro de uma seção recolhida) é o fieldset de sempre.
 */
export function BlockedByField({
  tasks,
  selfId,
  value,
  labels,
  onChange,
  collapsible,
}: {
  /** As tarefas do projeto (a lista já é dele). */
  tasks: DepTask[];
  /** A tarefa que está sendo editada; na criação, null. */
  selfId: string | null;
  value: string[];
  /** Nome de cada status (o quadro já os tem). */
  labels: Record<TaskStatus, string>;
  onChange: (ids: string[]) => void;
  collapsible?: boolean;
}) {
  const { open, old } = depChoices(tasks, selfId, value);
  const full = value.length >= MAX_DEPS;
  const row = (id: string, title: string | null, meta: string, disabled: boolean) => {
    const checked = value.includes(id);
    return (
      <li key={id}>
        <label className="check" title={disabled ? t('tasks.blockedByMax', { n: MAX_DEPS }) : undefined}>
          <input
            type="checkbox"
            checked={checked}
            disabled={disabled}
            onChange={(e) => onChange(e.target.checked ? [...value, id] : value.filter((d) => d !== id))}
          />
          <span className="task-deps-title">{title ?? id}</span>
          <span className="muted small task-deps-meta">
            {title !== null && <span className="task-id">{id}</span>}
            {title !== null && ' · '}
            {meta}
          </span>
        </label>
      </li>
    );
  };
  const body = (
    <>
      {open.length === 0 ? (
        <p className="muted small">{t('tasks.blockedByNone')}</p>
      ) : (
        <>
          <p className="muted small">{t('tasks.blockedByHelp')}</p>
          <ul className="task-deps-list">{open.map((o) => row(o.id, o.title, labels[o.status], !value.includes(o.id) && full))}</ul>
        </>
      )}
      {old.length > 0 && (
        <>
          <p className="muted small">{t('tasks.blockedByOld')}</p>
          <ul className="task-deps-list">{old.map(({ id, task }) => row(id, task?.title ?? null, task ? labels[task.status] : t('tasks.blockedByGone'), false))}</ul>
        </>
      )}
    </>
  );
  if (collapsible)
    return (
      <details className="collapse task-deps">
        <SectionSummary label={t('tasks.blockedBy')} sum={depsSummary(value, tasks)} />
        <div role="group" aria-label={t('tasks.blockedBy')}>
          {body}
        </div>
      </details>
    );
  return (
    <fieldset className="task-deps">
      <legend>{t('tasks.blockedBy')}</legend>
      {body}
    </fieldset>
  );
}

/** Selo do cartão: "Esperando: A, B". Dois nomes à mostra (a cancelada leva "(cancelada)"); o resto vira "+N" (o title traz todos, com o id). */
export function BlockedBadge({ blockers, warm }: { blockers: DepTask[]; warm?: boolean }) {
  if (!blockers.length) return null;
  const names = blockers.slice(0, 2).map(blockerName);
  const more = blockers.length - names.length;
  return (
    <span className={`task-queue task-blocked${waitClass(warm)} small`} title={blockers.map((o) => `${o.title}${cancelledTag(o)} (${o.id})`).join('\n')}>
      {t('tasks.blockedOn', { names: names.join(', ') + (more > 0 ? ` +${more}` : '') })}
    </span>
  );
}
