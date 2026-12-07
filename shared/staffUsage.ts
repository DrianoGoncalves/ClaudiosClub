import type { Engine, TaskTokens } from './model';

// Uso por funcionário: tokens e chamadas das conversas dele (principal e subagents), por conversa, por tarefa e em média.
// Só números e rótulos curtos (nomes de ferramenta, `subagent_type`, modelo): nunca texto de conversa, prompt ou segredo.

/** Contagens de chamadas. `null` = o motor não tem a fonte (ausente, não zero). */
export interface UsageCalls {
  /** Nome da ferramenta → chamadas (Claude: `Read`, `Edit`, `mcp__…`; Codex: nome do item `function_call`/`custom_tool_call`). */
  tools: Record<string, number>;
  /** `subagent_type|modelo` → chamadas de subagent (Claude: Agent; Codex: spawn_agent). */
  agents: Record<string, number>;
  /** Screenshots. Claude: ferramenta com "screenshot" no nome e computador do Chrome com `action: screenshot`. Codex: null (não contado). */
  screenshots: number | null;
}

/**
 * Ausência com código estável (a tela traduz). O texto de `missing` segue em português, na mesma ordem de `missingCodes`.
 * `no_transcript`: sem transcript; `no_rollout`/`no_thread`: Codex sem rollout legível ou thread registrado;
 * `codex_no_screenshots`/`codex_no_subagents`: o que o Codex não conta.
 */
export type UsageMissingCode = 'no_transcript' | 'no_rollout' | 'no_thread' | 'codex_no_screenshots' | 'codex_no_subagents';

/** Uma contagem separada por origem: a conversa principal e os subagents dela. null = a origem não tem dado (ou o motor não a separa). */
export interface UsageOrigin<T> {
  main: T | null;
  subagents: T | null;
}

/** Média por conversa que tem o dado (cada campo: null se nenhuma conversa do grupo o tem). */
export interface UsageAverage {
  output: number | null;
  cacheRead: number | null;
  toolCalls: number | null;
  agentCalls: number | null;
  screenshots: number | null;
}

export interface UsageSession {
  sessionId: string;
  engine: Engine;
  staffId: string | null;
  taskId: string | null;
  role: 'work' | 'review' | 'question' | null;
  /** Tokens no formato comum (entrada sem o cache, cache lido, cache escrito, saída); null = sem dado. Soma das origens. */
  tokens: TaskTokens | null;
  calls: UsageCalls | null;
  /** Tokens e chamadas por origem: principal x subagents. O total acima é a soma delas. */
  tokensBy: UsageOrigin<TaskTokens>;
  callsBy: UsageOrigin<UsageCalls>;
  /** O que falta para esta conversa, em linguagem de gestor. Vazio = tudo contado. */
  missing: string[];
  /** Os mesmos motivos de `missing`, com código estável. */
  missingCodes: UsageMissingCode[];
}

export interface UsageTotals {
  sessions: number;
  /** Quantas conversas têm dado lido. */
  withData: number;
  tokens: TaskTokens | null;
  calls: UsageCalls | null;
  /** Tokens e chamadas do grupo por origem (principal x subagents). Codex não tem subagents lidos: a origem fica null. */
  tokensBy: UsageOrigin<TaskTokens>;
  callsBy: UsageOrigin<UsageCalls>;
  /** Média por conversa com dado; null sem dado. */
  average: UsageAverage | null;
  /** Ausências somadas do grupo, sem repetir. */
  missing: string[];
  /** Os mesmos motivos de `missing`, com código estável, sem repetir. */
  missingCodes: UsageMissingCode[];
}

export interface TaskUsageRow {
  taskId: string;
  title: string;
  sessions: number;
  tokens: TaskTokens | null;
  calls: UsageCalls | null;
  tokensBy: UsageOrigin<TaskTokens>;
  callsBy: UsageOrigin<UsageCalls>;
}

/** Um funcionário: totais, as conversas dele e as tarefas em que ele tem conversa. */
export interface StaffUsage {
  projectId: string;
  staffId: string;
  name: string;
  /** A leitura dos transcripts ainda roda: números parciais. */
  scanning: boolean;
  generatedAt: string;
  total: UsageTotals;
  sessions: UsageSession[];
  tasks: TaskUsageRow[];
}

/** O projeto: cada funcionário, as conversas sem funcionário, e as tarefas com todas as conversas delas. */
export interface ProjectStaffUsage {
  projectId: string;
  scanning: boolean;
  generatedAt: string;
  staff: Array<{ staffId: string; name: string; total: UsageTotals }>;
  withoutStaff: UsageTotals;
  tasks: TaskUsageRow[];
}
