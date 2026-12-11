import { useState, type ReactNode } from 'react';
import type { StaffUsage } from '../../../shared/staffUsage';
import { api } from '../api';
import { formatTokens } from '../costReview';
import { locale, t } from '../i18n';
import { AgentIcon, FileIcon, GaugeIcon, ImageIcon, PencilIcon, SearchIcon } from '../icons';
import { useScanPoll } from '../useScanPoll';
import { agentKinds, countsOf, isEmpty, perSession, taskRows } from './delegation';

// Delegação no detalhe do funcionário: quanto ele chama subagents e onde gasta, por conversa (média) e por tarefa. Os números
// vêm de GET /api/projects/:id/staff/:staffId/usage; a leitura dos transcripts pode estar em andamento (`scanning`).
// Cada número leva só o ícone, com o nome no hover (title) e no leitor de tela (aria-label).

const number = (n: number | null): string => (n === null ? '—' : new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(n));

/** O ícone de uma medida: o nome aparece ao passar o mouse e é lido pelo leitor de tela. */
function Glyph({ icon, label }: { icon: ReactNode; label: string }) {
  return (
    <span className="delegation-glyph" title={label} role="img" aria-label={label}>
      {icon}
    </span>
  );
}

const ICON = {
  agents: <AgentIcon size={16} />,
  searches: <SearchIcon size={16} />,
  reads: <FileIcon size={16} />,
  edits: <PencilIcon size={16} />,
  screenshots: <ImageIcon size={16} />,
  output: <GaugeIcon size={16} />,
};
const LABEL = {
  agents: () => t('delegation.agents'),
  searches: () => t('delegation.searches'),
  reads: () => t('delegation.reads'),
  edits: () => t('delegation.edits'),
  screenshots: () => t('delegation.screenshots'),
  output: () => t('delegation.output'),
};
type Metric = keyof typeof ICON;
const METRICS: Metric[] = ['agents', 'searches', 'reads', 'edits', 'screenshots', 'output'];

/** O bloco, puro: o uso já lido (`null` enquanto carrega), o erro e como tentar de novo. */
export function DelegationView({ usage, error, onRetry }: { usage: StaffUsage | null; error: string | null; onRetry?: () => void }) {
  if (error) {
    return (
      <div className="delegation">
        <p className="error small">{t('delegation.error', { error })}</p>
        {onRetry && (
          <button type="button" className="link small" onClick={onRetry}>
            {t('delegation.retry')}
          </button>
        )}
      </div>
    );
  }
  if (!usage) return <p className="muted small delegation">{t('delegation.loading')}</p>;
  if (isEmpty(usage)) {
    return (
      <div className="delegation">
        {usage.scanning && <p className="muted small">{t('delegation.scanning')}</p>}
        <p className="muted small">{t('delegation.empty')}</p>
      </div>
    );
  }
  const { total } = usage;
  const counts = countsOf(total.calls);
  const totals: Record<Metric, number | null> = {
    agents: counts?.agents ?? null,
    searches: counts?.searches ?? null,
    reads: counts?.reads ?? null,
    edits: counts?.edits ?? null,
    screenshots: counts?.screenshots ?? null,
    output: total.tokens?.output ?? null,
  };
  const averages: Record<Metric, number | null> = {
    agents: total.average?.agentCalls ?? null,
    searches: perSession(totals.searches, total.withData),
    reads: perSession(totals.reads, total.withData),
    edits: perSession(totals.edits, total.withData),
    screenshots: total.average?.screenshots ?? null,
    output: total.average?.output ?? null,
  };
  const kinds = agentKinds(total.calls);
  const rows = taskRows(usage);
  return (
    <div className="delegation">
      <p className="muted small">{t('delegation.intro')}</p>
      {usage.scanning && <p className="muted small">{t('delegation.scanning')}</p>}
      <p className="muted small">{t('delegation.sessions', { n: total.withData, total: total.sessions })}</p>
      <dl className="stats delegation-stats">
        {METRICS.map((m) => (
          <div key={m} className={`delegation-stat is-${m}`} title={totals[m] === null ? `${LABEL[m]()}: ${t('delegation.notCounted')}` : LABEL[m]()}>
            <dt>
              <Glyph icon={ICON[m]} label={LABEL[m]()} />
            </dt>
            <dd>
              {m === 'output' ? (totals[m] === null ? '—' : formatTokens(totals[m])) : number(totals[m])}
              <span className="delegation-sub muted small">
                {averages[m] === null ? '—' : t('delegation.perSession', { n: m === 'output' ? formatTokens(averages[m]) : number(averages[m]) })}
              </span>
            </dd>
          </div>
        ))}
      </dl>
      {counts && counts.others > 0 && (
        <p className="muted small">
          {t('delegation.others')}: {number(counts.others)}
        </p>
      )}
      <h5 className="delegation-h">{t('delegation.byType')}</h5>
      {kinds.length === 0 ? (
        <p className="muted small">{t('delegation.noAgents')}</p>
      ) : (
        <ul className="delegation-kinds small">
          {kinds.map((k) => (
            <li key={k.type} title={k.models.join(', ') || undefined}>
              <span className="delegation-kind-name">
                <AgentIcon size={13} /> {k.type}
                {k.models.length > 0 && <span className="muted"> · {k.models.join(', ')}</span>}
              </span>
              <b>{number(k.count)}</b>
            </li>
          ))}
        </ul>
      )}
      {rows.length > 0 && (
        <details className="collapse delegation-tasks">
          <summary>{t('delegation.byTask', { n: rows.length })}</summary>
          <ul className="delegation-task-list small">
            {rows.map((r) => {
              const c = countsOf(r.calls);
              const cells: Array<[Metric, number | null]> = [
                ['agents', c?.agents ?? null],
                ['searches', c?.searches ?? null],
                ['reads', c?.reads ?? null],
                ['edits', c?.edits ?? null],
                ['screenshots', c?.screenshots ?? null],
                ['output', r.tokens?.output ?? null],
              ];
              return (
                <li key={r.taskId}>
                  <span className="delegation-task-title">
                    {r.title} <span className="muted">· {t('delegation.taskSessions', { n: r.sessions })}</span>
                  </span>
                  <span className="delegation-task-nums">
                    {cells.map(([m, v]) => (
                      <span key={m} className="delegation-task-num" title={`${LABEL[m]()}${v === null ? `: ${t('delegation.notCounted')}` : ''}`}>
                        <span aria-hidden="true">{ICON[m]}</span>
                        <span className="sr-only">{LABEL[m]()}</span>
                        {m === 'output' ? (v === null ? '—' : formatTokens(v)) : number(v)}
                      </span>
                    ))}
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      )}
      {total.missing.length > 0 && (
        <ul className="muted small delegation-missing">
          {total.missing.map((m) => (
            <li key={m}>{m}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Lê o uso do funcionário (relê enquanto os transcripts são lidos e a cada 30 s) e mostra o bloco. */
export function DelegationBlock({ projectId, staffId }: { projectId: string; staffId: string }) {
  const [tries, setTries] = useState(0);
  const { data, error } = useScanPoll(
    () =>
      api.staffUsage(projectId, staffId).then((u) => {
        if (!u) throw new Error(t('delegation.unavailable'));
        return u;
      }),
    `${projectId}:${staffId}`,
    30_000,
    String(tries),
  );
  return <DelegationView usage={data} error={error} onRetry={() => setTries((n) => n + 1)} />;
}
