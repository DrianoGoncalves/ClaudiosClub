import { useEffect, useState, type ReactNode } from 'react';
import type { SavingsReport, Task } from '../../../shared/model';
import { api } from '../api';
import { formatPercent, formatUsd } from '../format';
import { t } from '../i18n';
import { metricsSince, projectMetrics, staffSavings, type ProjectMetrics, type StaffSavings, type TeamMember } from '../projectMetrics';
import type { TeamRow } from './Detail';

// Aba "Métricas" do painel de projeto: entregas, acerto de primeira, reprovações, revisões e economia por funcionário.
// As contas vêm de `projectMetrics.ts`; aqui só carrega (ao abrir e ao trocar o período) e mostra.

/** Períodos da aba. O número é o `days` de `api.savings` (null = desde sempre), o mesmo de `metricsSince`. */
export const METRICS_PERIODS: Array<[string, number | null, string]> = [
  ['1', 1, t('detail.periodToday')],
  ['7', 7, t('detail.period7d')],
  ['30', 30, t('detail.period1m')],
  ['all', null, t('detail.periodAll')],
];
const DEFAULT_PERIOD = '7';
const daysOf = (key: string): number | null => METRICS_PERIODS.find(([k]) => k === key)?.[1] ?? null;

/** Fração em %, ou "—" quando não há base (sem entrega, sem preço). */
const pct = (v: number | null) => (v === null ? '—' : formatPercent(v));

/** Tabela pequena com cabeçalho; sem linhas, a frase de vazio. `.md-table` rola na horizontal em tela estreita. */
function Table({ heads, rows }: { heads: string[]; rows: ReactNode[][] }) {
  if (rows.length === 0) return <p className="muted small">{t('detail.metricsNone')}</p>;
  return (
    <div className="md-table">
      <table>
        <thead>
          <tr>
            {heads.map((h, i) => (
              <th key={i} scope="col">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((cells, i) => (
            <tr key={i}>
              {cells.map((c, j) => (
                <td key={j}>{c}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface ProjectMetricsViewProps {
  /** Números do período; null enquanto carrega. */
  metrics: ProjectMetrics | null;
  /** Economia por funcionário no período; null enquanto carrega. */
  savings: StaffSavings[] | null;
  nameOf: (staffId: string) => string;
  /** Chave de `METRICS_PERIODS`. */
  period: string;
  onPeriod: (key: string) => void;
  error: string | null;
  /** Os transcripts ainda são lidos: a economia pode crescer. */
  scanning?: boolean;
}

/** A tela da aba, pura: números, três tabelas e o seletor de período. */
export function ProjectMetricsView({ metrics, savings, nameOf, period, onPeriod, error, scanning }: ProjectMetricsViewProps) {
  const waiting = error ? <p className="error small">{error}</p> : !metrics || !savings ? <p className="muted small">{t('detail.calculating')}</p> : null;
  const savedTotal = savings && savings.length > 0 ? savings.reduce((sum, r) => sum + r.savedUsd, 0) : null;
  return (
    <section className="section">
      <div className="ranking-head">
        <h3>{t('detail.tabMetrics')}</h3>
        <select className="ranking-period" value={period} onChange={(e) => onPeriod(e.target.value)} aria-label={t('detail.period')}>
          {METRICS_PERIODS.map(([k, , label]) => (
            <option key={k} value={k}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <p className="muted small">
        {t('detail.metricsNote')}
        {scanning && ` ${t('detail.stillScanning')}`}
      </p>
      {waiting}
      {metrics && savings && (
        <>
          <dl className="stats metrics-stats">
            <div>
              <dt>{t('detail.metricsDone')}</dt>
              <dd>{metrics.done}</dd>
            </div>
            <div>
              <dt>{t('detail.metricsAccuracy')}</dt>
              <dd>{pct(metrics.accuracy)}</dd>
            </div>
            <div>
              <dt>{t('detail.metricsRework')}</dt>
              <dd>{metrics.rework}</dd>
            </div>
            <div>
              <dt>{t('detail.metricsCancelled')}</dt>
              <dd>{metrics.cancelled}</dd>
            </div>
            <div>
              <dt>{t('detail.metricsOpen')}</dt>
              <dd>{metrics.open}</dd>
            </div>
            {savedTotal !== null && (
              <div>
                <dt>{t('detail.metricsSavings')}</dt>
                <dd>{formatUsd(savedTotal)}</dd>
              </div>
            )}
          </dl>
          <section className="section">
            <h3>{t('detail.metricsExecutors')}</h3>
            <Table
              heads={[t('detail.metricsPerson'), t('detail.metricsDone'), t('detail.metricsFirstPass'), t('detail.metricsAccuracy')]}
              rows={metrics.executors.map((r) => [nameOf(r.staffId), r.done, r.firstPass, pct(r.accuracy)])}
            />
          </section>
          <section className="section">
            <h3>{t('detail.metricsReviewers')}</h3>
            <Table heads={[t('detail.metricsPerson'), t('detail.metricsReviews')]} rows={metrics.reviewers.map((r) => [nameOf(r.staffId), r.reviews])} />
          </section>
          <section className="section">
            <h3>{t('detail.metricsSavers')}</h3>
            <Table
              heads={[t('detail.metricsPerson'), t('detail.metricsSaved'), t('detail.metricsSavedPct')]}
              rows={savings.map((r) => [nameOf(r.staffId), formatUsd(r.savedUsd), pct(r.savedPct)])}
            />
          </section>
        </>
      )}
    </section>
  );
}

/** A aba Métricas do projeto: carrega as tarefas e a economia do período, sem polling. `team` é a equipe do painel. */
export function ProjectMetricsTab({ projectId, team }: { projectId: string; team: TeamRow[] }) {
  const [period, setPeriod] = useState(DEFAULT_PERIOD);
  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [report, setReport] = useState<SavingsReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Carrega ao abrir e ao trocar o período. `alive` descarta a resposta de um período (ou projeto) já trocado.
  // Enquanto os transcripts são lidos (`scanning`), só a economia é rebuscada a cada 5 s, até fechar.
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const days = daysOf(period);
    const keep = (rep: SavingsReport) => {
      if (!alive) return;
      setReport(rep);
      if (rep.scanning) timer = setTimeout(() => void api.savings(days).then(keep, () => undefined), 5_000);
    };
    setTasks(null);
    setReport(null);
    setError(null);
    Promise.all([api.tasks(projectId), api.savings(days)]).then(
      ([list, rep]) => {
        if (!alive) return;
        setTasks(list ?? []);
        keep(rep);
      },
      (e: Error) => {
        if (alive) setError(e.message);
      },
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [projectId, period]);

  // A equipe vem do painel: as conversas de cada ficha dizem quem rodou o quê. Quem não está nela mostra o próprio id.
  const members: TeamMember[] = team.map((r) => ({ staffId: r.staff.id, sessionIds: r.staff.sessions.map((s) => s.id) }));
  const names = new Map(team.map((r) => [r.staff.id, r.staff.name] as const));
  const metrics = tasks ? projectMetrics(tasks, metricsSince(daysOf(period), new Date())) : null;
  const savings = report ? staffSavings(members, report) : null;
  return (
    <ProjectMetricsView
      metrics={metrics}
      savings={savings}
      nameOf={(id) => names.get(id) ?? id}
      period={period}
      onPeriod={setPeriod}
      error={error}
      scanning={report?.scanning}
    />
  );
}
