import { useState } from 'react';
import type { Task } from '../../../shared/model';
import { api } from '../api';
import { t } from '../i18n';
import { cardTone } from '../inbox/alertTone';
import { PlanDecisionForm } from './PlanDecisionForm';
import { planOfOwner, planWaitOf, type PlanDecisionBody } from './planDecision';

// Plano primeiro, no painel da tarefa (ver ./planDecision.ts): o plano que o responsável entregou, inteiro, e, quando a decisão é sua, os botões de aprovar e recusar.

type NameOf = (id: string | null) => string | null;

/**
 * O bloco do detalhe. Com a decisão sua (`planWait.to: 'owner'`, sem decisor IA): o plano e os botões. Com o gestor que pediu o card ou com a IA, só o aviso e o plano: quem decide é
 * outro, pela conversa dele. `onChanged`: relê o card depois da decisão (ele sai de Planejando).
 */
export function TaskPlanBlock({ projectId, task, nameOf, onChanged }: { projectId: string; task: Task; nameOf: NameOf; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const wait = planWaitOf(task);
  if (!wait) return null;
  const mine = planOfOwner(task) !== null;
  const manager = !mine && !wait.ai ? ((task.requestedBy && nameOf(task.requestedBy)) || t('tasks.fuManagerFallback')) : null;
  const decide = async (body: PlanDecisionBody) => {
    setBusy(true);
    setError(null);
    try {
      await api.decidePlan(projectId, task.id, body);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="task-plan-box" aria-label={t('tasks.planTitle')}>
      <header className="task-doubt-head">
        <b>{t('tasks.planTitle')}</b>
        <span className={`task-badge small${mine ? ` ${cardTone('owner')}` : ''}`}>{t('tasks.planBadge')}</span>
      </header>
      <p className="muted small">{mine ? t('tasks.planOwner') : manager ? t('tasks.planManager', { name: manager }) : t('tasks.planAi')}</p>
      <details className="fu-details" open>
        <summary>{t('tasks.planText')}</summary>
        <p className="fu-text task-plan-text">{wait.text}</p>
      </details>
      {mine && <PlanDecisionForm onDecide={decide} busy={busy} error={error} />}
    </section>
  );
}
