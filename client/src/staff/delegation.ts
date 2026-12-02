import type { StaffUsage, TaskUsageRow, UsageCalls } from '../../../shared/staffUsage';

// Delegação no detalhe do funcionário: as contas sobre os números de GET /api/projects/:id/staff/:staffId/usage.
// A rota traz o nome de cada ferramenta e `subagent_type|modelo`; aqui eles viram os grupos que o gestor lê.

/** Ferramentas por grupo (nomes do Claude e do Codex). O que não está em nenhum grupo cai em "outras". */
const SEARCH = new Set(['Grep', 'Glob', 'WebSearch', 'ToolSearch']);
const READ = new Set(['Read', 'WebFetch']);
const EDIT = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'apply_patch']);

export interface DelegationCounts {
  agents: number;
  searches: number;
  reads: number;
  edits: number;
  /** Ferramentas fora dos grupos acima (shell, MCP…). */
  others: number;
  /** `null`: o motor não conta screenshot (Codex). */
  screenshots: number | null;
}

const sumOf = (tools: Record<string, number>, names?: Set<string>): number =>
  Object.entries(tools).reduce((n, [name, v]) => (!names || names.has(name) ? n + v : n), 0);

/** Os grupos de uma contagem de chamadas; `null` sem dado. */
export function countsOf(calls: UsageCalls | null): DelegationCounts | null {
  if (!calls) return null;
  const searches = sumOf(calls.tools, SEARCH);
  const reads = sumOf(calls.tools, READ);
  const edits = sumOf(calls.tools, EDIT);
  return {
    agents: sumOf(calls.agents),
    searches,
    reads,
    edits,
    others: sumOf(calls.tools) - searches - reads - edits,
    screenshots: calls.screenshots,
  };
}

/** Média por conversa com dado, com 1 casa; `null` sem valor ou sem conversa. */
export function perSession(total: number | null, withData: number): number | null {
  if (total === null || withData <= 0) return null;
  return Math.round((total / withData) * 10) / 10;
}

export interface AgentKind {
  type: string;
  count: number;
  /** Modelos usados nesse tipo, mais usado primeiro. */
  models: string[];
}

/** Chamadas de subagent por tipo (`subagent_type|modelo` agrupa pelo tipo), do mais chamado ao menos. */
export function agentKinds(calls: UsageCalls | null): AgentKind[] {
  const byType = new Map<string, { count: number; models: Map<string, number> }>();
  for (const [key, n] of Object.entries(calls?.agents ?? {})) {
    const i = key.indexOf('|');
    const type = (i < 0 ? key : key.slice(0, i)) || '?';
    const model = i < 0 ? '' : key.slice(i + 1);
    const row = byType.get(type) ?? { count: 0, models: new Map<string, number>() };
    row.count += n;
    if (model) row.models.set(model, (row.models.get(model) ?? 0) + n);
    byType.set(type, row);
  }
  return [...byType.entries()]
    .map(([type, r]) => ({ type, count: r.count, models: [...r.models.entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m) }))
    .sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

/** Nada para mostrar: nenhuma conversa com dado lido. */
export const isEmpty = (u: StaffUsage): boolean => u.total.withData === 0;

/** Tarefas com conversa dele, as com mais subagents primeiro (empate: mais conversas). */
export function taskRows(u: StaffUsage): TaskUsageRow[] {
  const agents = (r: TaskUsageRow) => countsOf(r.calls)?.agents ?? 0;
  return [...u.tasks].sort((a, b) => agents(b) - agents(a) || b.sessions - a.sessions || a.title.localeCompare(b.title));
}
