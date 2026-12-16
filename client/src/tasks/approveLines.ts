import type { DeliveryProof, Task, TaskCapItem } from '../../../shared/model';
import { t } from '../i18n';

// O resumo antes de aprovar, no rodapé do painel da tarefa em "revisão": o que ainda falta à vista do dono, em três linhas. Lido só do card (nada de rota nova):
// os bloqueadores ainda abertos, o resultado dos testes desta entrega e se esta entrega teve revisão.

export type SummaryTone = 'ok' | 'warn' | 'fail';

export interface SummaryLine {
  id: 'blockers' | 'tests' | 'review';
  tone: SummaryTone;
  text: string;
  /** Só em `blockers`: os itens abertos (o texto completo vai no hover). */
  items?: TaskCapItem[];
}

const at = (iso: string | null | undefined): number => (iso ? Date.parse(iso) : NaN);

/** A revisão que vale para a entrega atual: pedida depois dela e não superada por uma entrega nova. */
function currentReview(task: Pick<Task, 'review' | 'delivery'>): NonNullable<Task['review']> | null {
  const r = task.review;
  if (!r || r.superseded) return null;
  const deliveredAt = at(task.delivery?.at);
  return Number.isNaN(deliveredAt) || at(r.at) >= deliveredAt ? r : null;
}

/**
 * Os bloqueadores (🔴) que continuam abertos nesta entrega: os do limite de revisões, ou os da última reprovação (do revisor ou do dono) que a entrega atual ainda não passou por uma revisão
 * que aprovasse. O item que o revisor retirou na contestação sai. Vazio sem reprovação, ou com a entrega atual aprovada.
 */
export function openBlockers(task: Pick<Task, 'review' | 'delivery' | 'capWait' | 'rejections'>): TaskCapItem[] {
  const now = task.delivery?.at ?? null;
  const r = currentReview(task);
  if (r?.doneAt && r.verdict === 'approved') return [];
  if (task.capWait && task.capWait.deliveryAt === now) return task.capWait.items;
  const last = task.rejections?.at(-1);
  if (!last || last.deliveryAt === now) return [];
  const withdrawn = new Set((last.contested?.items ?? []).filter((i) => i.decision === 'withdraw').map((i) => i.id));
  if (last.block === 'ok' && last.blockers.length) return last.blockers.filter((b) => !withdrawn.has(b.id)).map((b) => ({ id: b.id, where: b.where, problem: b.problem }));
  return last.raw && !withdrawn.has('GERAL') ? [{ id: 'GERAL', where: '', problem: last.raw }] : [];
}

function blockersLine(task: Task): SummaryLine {
  const items = openBlockers(task);
  if (!items.length) return { id: 'blockers', tone: 'ok', text: t('tasks.sumBlockersNone') };
  return { id: 'blockers', tone: 'fail', text: t(items.length === 1 ? 'tasks.sumBlockersOne' : 'tasks.sumBlockersOther', { n: items.length }), items };
}

/** O pior de dois tons. */
const worst = (a: SummaryTone, b: SummaryTone): SummaryTone => (a === 'fail' || b === 'fail' ? 'fail' : a === 'warn' || b === 'warn' ? 'warn' : 'ok');

/** Uma prova do Club (testes ou tsc) em uma frase curta e o tom dela. */
function proofPart(kind: 'tests' | 'tsc', p: DeliveryProof): { tone: SummaryTone; text: string } {
  const name = kind === 'tests' ? t('tasks.sumTestsName') : 'tsc';
  if (p.status === 'na') return { tone: 'ok', text: t('tasks.sumProofNa', { name }) };
  if (p.status === 'unavailable') return { tone: 'warn', text: t('tasks.sumProofUnavailable', { name }) };
  if (kind === 'tsc') {
    const errors = p.errors ?? (p.exitCode ? 1 : 0);
    return errors ? { tone: 'fail', text: t('tasks.sumTscErrors', { n: p.errors ?? 1 }) } : { tone: 'ok', text: t('tasks.sumTscClean') };
  }
  const failed = p.counts?.failed ?? (p.exitCode ? (p.failuresTotal ?? p.failures?.length ?? 1) : 0);
  if (!failed) return { tone: 'ok', text: p.counts ? t('tasks.sumTestsPassed', { n: p.counts.passed }) : t('tasks.sumTestsPassedNoCount') };
  const fresh = (p.failures ?? []).filter((f) => f.baseline !== 'base' && !f.flaky).length;
  return { tone: 'fail', text: t(fresh ? 'tasks.sumTestsFailedNew' : 'tasks.sumTestsFailed', { n: failed, fresh }) };
}

/**
 * O resultado dos testes DESTA entrega: as provas do Club (testes e tsc) se foram geradas depois da entrega; senão o último teste rodado, se também for posterior a ela. Nada disso: "sem resultado".
 */
function testsLine(task: Task): SummaryLine {
  const deliveredAt = at(task.delivery?.at);
  const fresh = (iso: string | null | undefined) => Number.isNaN(deliveredAt) || at(iso) >= deliveredAt;
  if (task.proofs && fresh(task.proofs.at)) {
    const parts = [proofPart('tests', task.proofs.tests), proofPart('tsc', task.proofs.typecheck)];
    return { id: 'tests', tone: parts.reduce<SummaryTone>((tone, p) => worst(tone, p.tone), 'ok'), text: parts.map((p) => p.text).join(' · ') };
  }
  const run = task.tests;
  if (run && fresh(run.at)) {
    if (run.timedOut || run.aborted || run.spawnFailed) return { id: 'tests', tone: 'warn', text: t('tasks.sumTestsNotRun') };
    if (run.ok) return { id: 'tests', tone: 'ok', text: run.counts ? t('tasks.sumTestsPassed', { n: run.counts.passed }) : t('tasks.sumTestsPassedNoCount') };
    const failed = run.counts?.failed ?? run.failedFiles?.length ?? 1;
    return { id: 'tests', tone: 'fail', text: t('tasks.sumTestsFailed', { n: failed, fresh: 0 }) };
  }
  return { id: 'tests', tone: 'warn', text: t('tasks.sumTestsNone') };
}

function reviewedLine(task: Task, name: (staffId: string) => string): SummaryLine {
  const r = currentReview(task);
  if (!r) return { id: 'review', tone: 'warn', text: t('tasks.sumReviewNone') };
  const who = name(r.staffId);
  if (r.protocolFail) return { id: 'review', tone: 'warn', text: t('tasks.sumReviewFailed', { name: who }) };
  if (!r.doneAt) return { id: 'review', tone: 'warn', text: t('tasks.sumReviewRunning', { name: who }) };
  if (r.verdict === 'approved') return { id: 'review', tone: 'ok', text: t('tasks.sumReviewApproved', { name: who }) };
  if (r.verdict === 'rejected') return { id: 'review', tone: 'fail', text: t('tasks.sumReviewRejected', { name: who }) };
  return { id: 'review', tone: 'warn', text: t('tasks.sumReviewNoVerdict', { name: who }) };
}

/** As três linhas do resumo antes de aprovar, só para a tarefa em "revisão" (outra coluna: nenhuma). */
export function approveSummary(task: Task, name: (staffId: string) => string): SummaryLine[] {
  if (task.status !== 'review') return [];
  return [blockersLine(task), testsLine(task), reviewedLine(task, name)];
}
