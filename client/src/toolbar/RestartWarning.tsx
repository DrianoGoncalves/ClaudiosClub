import type { AppServerInfo, RestartInterruptions } from '../../../shared/model';
import { t } from '../i18n';
import { WhenFreeChoice, type WhenFreeChoiceValue } from './WhenFreeChoice';

// O aviso de Reiniciar e de Atualizar (com vigia) quando há trabalho em andamento: o que não se perde, quando pode gastar mais,
// quem é cortado e o que não volta sozinho. O essencial fica em poucas linhas; as listas ficam em "Ver detalhes" (cabe em 360 px).
// Sem trabalho (ou sem nada a cortar) devolve null e o pedido segue só com a pergunta curta.

export type RestartWarningMode = 'restart' | 'update';

/** Há algo a cortar: contagens de `/api/server` ou, quando a lista chegou, conversas e tarefas dela. */
export function hasWorkInProgress(working: AppServerInfo['working'] | undefined, list: RestartInterruptions | null): boolean {
  return !!(working?.busy || working?.background || list?.chats.length || list?.tasks.length);
}

function Summary({ working, list }: { working: AppServerInfo['working'] | undefined; list: RestartInterruptions | null }) {
  const busy = working?.busy ?? list?.chats.filter((c) => c.busy).length ?? 0;
  const background = working?.background ?? list?.chats.filter((c) => c.background).length ?? 0;
  const cut = [busy ? t('toolbar.cutBusy', { n: busy }) : '', background ? t('toolbar.cutBackground', { n: background }) : ''].filter(Boolean);
  if (!cut.length) return null;
  return <p className="restart-warn-who">{t('toolbar.warnCut', { cut: cut.join(` ${t('toolbar.and')} `) })}</p>;
}

function Names({ list }: { list: RestartInterruptions }) {
  const doing = list.tasks.filter((x) => x.kind === 'doing');
  const review = list.tasks.filter((x) => x.kind === 'review');
  return (
    <>
      {list.chats.length > 0 && (
        <>
          <h3>{t('toolbar.cutWhoChats')}</h3>
          <ul>
            {list.chats.map((c) => (
              <li key={c.sessionId}>
                <strong>{c.staff?.name ?? t('toolbar.cutYou')}</strong>
                {c.project && <span className="muted"> · {c.project.name}</span>}
                {c.task && <span> · {c.task.title}</span>}
                {!c.busy && c.background && <span className="muted"> ({t('toolbar.cutBgOnly')})</span>}
              </li>
            ))}
          </ul>
        </>
      )}
      {doing.length > 0 && (
        <>
          <h3>{t('toolbar.cutWhoDoing')}</h3>
          <ul>{doing.map((x) => <TaskLine key={`d${x.id}`} task={x} />)}</ul>
        </>
      )}
      {review.length > 0 && (
        <>
          <h3>{t('toolbar.cutWhoReview')}</h3>
          <ul>{review.map((x) => <TaskLine key={`r${x.id}`} task={x} />)}</ul>
        </>
      )}
    </>
  );
}

function TaskLine({ task }: { task: RestartInterruptions['tasks'][number] }) {
  return (
    <li>
      <strong>{task.title}</strong>
      <span className="muted">
        {' '}
        · {task.project.name} · {task.staff?.name ?? t('toolbar.cutNoOwner')}
      </span>
    </li>
  );
}

export function RestartWarning({
  mode,
  working,
  list,
  onChoose,
}: {
  mode: RestartWarningMode;
  working: AppServerInfo['working'] | undefined;
  list: RestartInterruptions | null;
  /** Com ele, o aviso oferece "esperar todos ficarem livres" ou "agora" (só com o vigia: sem ele não há reinício para esperar). */
  onChoose?: (v: WhenFreeChoiceValue) => void;
}) {
  if (!hasWorkInProgress(working, list)) return null;
  const update = mode === 'update';
  return (
    <div className="restart-warn">
      <p>{t('toolbar.cutSafe')}</p>
      <p className={update ? 'restart-warn-cost is-update' : 'restart-warn-cost'}>{t(update ? 'toolbar.cutCostUpdate' : 'toolbar.cutCostRestart')}</p>
      <Summary working={working} list={list} />
      <details className="restart-warn-details">
        <summary>{t('toolbar.cutDetails')}</summary>
        {list && <Names list={list} />}
        <h3>{t('toolbar.cutNoBack')}</h3>
        <ul>
          <li>{t('toolbar.cutNoBack1')}</li>
          <li>{t('toolbar.cutNoBack2')}</li>
          <li>{t('toolbar.cutNoBack3')}</li>
        </ul>
        {update && <p className="restart-warn-install">{t('toolbar.cutInstallFail')}</p>}
      </details>
      {onChoose && <WhenFreeChoice mode={mode} onChoose={onChoose} />}
    </div>
  );
}
