// Métricas do projeto (aba "Métricas"): entregas, acerto de primeira, retrabalho, revisões e economia por funcionário.
// Funções puras, sem React. Datas são comparadas por `Date.parse`; data inválida fica fora.
import type { SavingsReport, Task, TaskStatus } from '../../shared/model';

/** Estados abertos: a tarefa ainda não foi entregue nem cancelada. */
const OPEN_STATUSES: TaskStatus[] = ['waiting', 'todo', 'planning', 'doing', 'review'];

/** Um funcionário nas métricas de execução: entregas, acerto de primeira e retrabalho no período. */
export interface ExecutorMetric {
  staffId: string;
  done: number;
  firstPass: number;
  /** `firstPass / done` (0..1). Nunca null aqui: só entra quem tem alguma entrega. */
  accuracy: number | null;
  rework: number;
}

/** Quantas tarefas distintas um funcionário revisou no período. */
export interface ReviewerMetric {
  staffId: string;
  reviews: number;
}

/** Números do painel de métricas de um projeto para um período. */
export interface ProjectMetrics {
  done: number;
  cancelled: number;
  firstPass: number;
  /** `firstPass / done` (0..1); null sem entrega no período. */
  accuracy: number | null;
  /** Soma de `reworkRounds` das entregas do período (reprovações). */
  rework: number;
  /** Contagem atual (sem filtro de período) das tarefas abertas. */
  open: number;
  executors: ExecutorMetric[];
  reviewers: ReviewerMetric[];
}

/** Um funcionário da equipe e as conversas dele (`sessionId`s) no projeto. */
export interface TeamMember {
  staffId: string;
  sessionIds: string[];
}

/** Economia de um funcionário no período (mesma conta de `rankingRows`). */
export interface StaffSavings {
  staffId: string;
  savedUsd: number;
  baseUsd: number;
  /** `savedUsd / baseUsd`; null se nenhuma sessão tinha preço. */
  savedPct: number | null;
  runs: number;
}

/** Início do período em ms (hora local): null = tudo; 1 = meia-noite de hoje; n = meia-noite de (hoje − (n−1) dias). Mesma regra de `savingsSince` (server/orchestration.ts:119), em ms. */
export function metricsSince(days: number | null, now: Date): number | null {
  if (days === null) return null;
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1)).getTime();
}

/** Quando a tarefa ficou pronta: `at` da última entrada 'done' do histórico; sem ela (histórico cortado), `updatedAt` se ainda está 'done'; senão null. */
export function doneAt(t: Task): string | null {
  for (let i = t.history.length - 1; i >= 0; i--) {
    const entry = t.history[i]!;
    if (entry.status === 'done') return entry.at;
  }
  return t.status === 'done' ? t.updatedAt : null;
}

/** Data dentro do período? Inválida fica fora; `since` null = sem corte. */
function inPeriod(at: string | null | undefined, since: number | null): boolean {
  if (!at) return false;
  const ms = Date.parse(at);
  if (Number.isNaN(ms)) return false;
  return since === null || ms >= since;
}

/** Métricas do projeto: entregas e canceladas do período, acerto de primeira, retrabalho, abertas e os rankings por funcionário. */
export function projectMetrics(tasks: Task[], since: number | null): ProjectMetrics {
  const done: Task[] = [];
  let cancelled = 0;
  let open = 0;
  for (const t of tasks) {
    if (OPEN_STATUSES.includes(t.status)) open++;
    if (t.status === 'cancelled' && inPeriod(t.cancelledAt ?? t.updatedAt, since)) cancelled++;
    if (t.status === 'done' && inPeriod(doneAt(t), since)) done.push(t);
  }

  const isFirstPass = (t: Task) => (t.reworkRounds ?? 0) === 0 && (t.rejections?.length ?? 0) === 0;
  const firstPass = done.filter(isFirstPass).length;
  const rework = done.reduce((sum, t) => sum + (t.reworkRounds ?? 0), 0);

  // Execução: por funcionário que entregou (staffId null fica de fora).
  const byExecutor = new Map<string, { done: number; firstPass: number; rework: number }>();
  for (const t of done) {
    if (t.staffId === null) continue;
    const row = byExecutor.get(t.staffId) ?? { done: 0, firstPass: 0, rework: 0 };
    row.done++;
    if (isFirstPass(t)) row.firstPass++;
    row.rework += t.reworkRounds ?? 0;
    byExecutor.set(t.staffId, row);
  }
  const executors: ExecutorMetric[] = [...byExecutor].map(([staffId, r]) => ({
    staffId,
    done: r.done,
    firstPass: r.firstPass,
    accuracy: r.firstPass / r.done,
    rework: r.rework,
  }));
  executors.sort((a, b) => b.done - a.done || (b.accuracy ?? 0) - (a.accuracy ?? 0));

  // Revisão: pares únicos (tarefa, revisor) com uma conversa de revisão no período, qualquer status.
  const reviewTasks = new Map<string, Set<string>>();
  for (const t of tasks) {
    for (const s of t.sessions ?? []) {
      if (s.role !== 'review' || s.staffId === null || !inPeriod(s.at, since)) continue;
      const set = reviewTasks.get(s.staffId) ?? new Set<string>();
      set.add(t.id);
      reviewTasks.set(s.staffId, set);
    }
  }
  const reviewers: ReviewerMetric[] = [...reviewTasks]
    .map(([staffId, set]) => ({ staffId, reviews: set.size }))
    .sort((a, b) => b.reviews - a.reviews);

  return {
    done: done.length,
    cancelled,
    firstPass,
    accuracy: done.length > 0 ? firstPass / done.length : null,
    rework,
    open,
    executors,
    reviewers,
  };
}

/** Economia por funcionário no período (soma das sessões, como `rankingRows`); quem não rodou subagent fica de fora; do que mais economizou ao que menos. Sessão em mais de um funcionário conta só para o último da lista. */
export function staffSavings(team: TeamMember[], report: SavingsReport): StaffSavings[] {
  const bySession = new Map(report.sessions.map((s) => [s.sessionId, s]));
  const owner = new Map<string, string>();
  for (const m of team) for (const id of m.sessionIds) owner.set(id, m.staffId);

  const out: StaffSavings[] = [];
  for (const m of team) {
    const row: StaffSavings = { staffId: m.staffId, savedUsd: 0, baseUsd: 0, savedPct: null, runs: 0 };
    for (const id of new Set(m.sessionIds)) {
      if (owner.get(id) !== m.staffId) continue;
      const s = bySession.get(id);
      if (!s) continue;
      row.runs += s.runs;
      if (s.asPlannerUsd !== null) {
        row.savedUsd += s.asPlannerUsd - s.usd;
        row.baseUsd += s.asPlannerUsd;
      }
    }
    if (row.runs <= 0) continue;
    row.savedPct = row.baseUsd > 0 ? row.savedUsd / row.baseUsd : null;
    out.push(row);
  }
  return out.sort((a, b) => b.savedUsd - a.savedUsd);
}
