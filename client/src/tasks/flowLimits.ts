import type { FlowGates, TaskLimits } from '../../../shared/model';

// Regras da tela de permissões liberadas e tetos por tarefa (portão `permissions` e `taskLimits` da política de fluxo). A regra que vale é a do servidor
// (server/flowPolicy.ts); aqui só se valida para ajudar quem digita. A entrada é sempre texto: nunca vira HTML.

export type ProjectPermissions = NonNullable<FlowGates['permissions']>;

/** Quantas regras a política guarda e o tamanho de cada uma (os mesmos limites do servidor). */
export const RULES_MAX = 30;
export const RULE_MAX_LENGTH = 240;

/** Quantos pedidos vencidos a mesma tarefa aguenta antes de parar em Aguardar (`PERMISSION_TIMEOUT_LIMIT` em server/chat/projectPermissions.ts). */
export const PERMISSION_TIMEOUT_STOP = 3;

/** Prazo da espera, em minutos: o servidor aceita de 1 s a 24 h; a tela trabalha em minutos inteiros. */
export const DEADLINE_MIN = 1;
export const DEADLINE_MAX = 1440;
/** Prazo de partida ao ligar a lista (o mesmo alerta de 15 min da espera sem prazo). */
export const DEADLINE_DEFAULT = 15;

/** O padrão de cada teto quando o projeto não gravou valor (`DEFAULT_TASK_LIMITS` em server/taskBudgets.ts; o teste confere que são iguais). */
export const DEFAULT_LIMITS: Readonly<TaskLimits> = { conversations: 50, minutes: 480, retries: 30, rejections: 15 };
export const LIMIT_KEYS = ['conversations', 'minutes', 'retries', 'rejections'] as const satisfies ReadonlyArray<keyof TaskLimits>;

const RULE_RE = /^(?!AskUserQuestion\b|ExitPlanMode\b|bypassPermissions\b)[a-zA-Z][\w-]*(?:\([^(),\r\n\x00]+\))?$/;
const RESERVED_RE = /^(AskUserQuestion|ExitPlanMode|bypassPermissions)\b/;
const SHELL_BARE_RE = /^(Bash|PowerShell)(\(\*\))?$/;

export type RuleError = 'empty' | 'long' | 'reserved' | 'shell' | 'format' | 'dup' | 'full';
export type RuleCheck = { ok: true; rule: string; wide: boolean } | { ok: false; error: RuleError };

/** Regra sem padrão entre parênteses (ou só com `*`): libera a ferramenta inteira, não um uso dela. */
export function isWideRule(rule: string): boolean {
  const open = rule.indexOf('(');
  if (open === -1) return true;
  return /^\*+$/.test(rule.slice(open + 1, rule.endsWith(')') ? -1 : undefined).trim());
}

/** Confere uma regra digitada contra as que já existem; devolve a regra aparada ou o primeiro problema. */
export function checkRule(input: string, current: readonly string[]): RuleCheck {
  const rule = input.trim();
  if (!rule) return { ok: false, error: 'empty' };
  if (rule.length > RULE_MAX_LENGTH) return { ok: false, error: 'long' };
  if (RESERVED_RE.test(rule)) return { ok: false, error: 'reserved' };
  if (SHELL_BARE_RE.test(rule)) return { ok: false, error: 'shell' };
  if (!RULE_RE.test(rule)) return { ok: false, error: 'format' };
  if (current.includes(rule)) return { ok: false, error: 'dup' };
  if (current.length >= RULES_MAX) return { ok: false, error: 'full' };
  return { ok: true, rule, wide: isWideRule(rule) };
}

export const minutesOfMs = (ms: number): number => Math.max(DEADLINE_MIN, Math.round(ms / 60_000));
export const msOfMinutes = (minutes: number): number => minutes * 60_000;

/** Minutos inteiros dentro do intervalo, ou null. */
export function parseDeadline(text: string): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null;
  const n = Number(text);
  return n >= DEADLINE_MIN && n <= DEADLINE_MAX ? n : null;
}

/** Inteiro de zero para cima (0 desliga o teto), ou null. */
export function parseLimit(text: string): number | null {
  if (!/^\d{1,9}$/.test(text.trim())) return null;
  const n = Number(text);
  return Number.isSafeInteger(n) ? n : null;
}

/** O valor que vale hoje para cada teto: o gravado no projeto ou, sem ele, o padrão. */
export const effectiveLimits = (stored: Partial<TaskLimits> | undefined): TaskLimits => ({ ...DEFAULT_LIMITS, ...stored });

/** Só os tetos que mudaram em relação ao que vale hoje (o servidor mescla campo a campo). Texto inválido em algum campo = null. */
export function limitsPatch(stored: Partial<TaskLimits> | undefined, draft: Record<keyof TaskLimits, string>): Partial<TaskLimits> | null {
  const now = effectiveLimits(stored);
  const out: Partial<TaskLimits> = {};
  for (const key of LIMIT_KEYS) {
    const n = parseLimit(draft[key]);
    if (n === null) return null;
    if (n !== now[key]) out[key] = n;
  }
  return out;
}

const BUDGET_REASON_RE = /^(?:em Aguardar: )?falhou: limite acumulado \((conversas|minutos|retentativas|reprovações)\)$/;
const BUDGET_KIND: Record<string, keyof TaskLimits> = { conversas: 'conversations', minutos: 'minutes', retentativas: 'retries', 'reprovações': 'rejections' };

/**
 * O teto que parou a tarefa, lido do motivo de Aguardar que o servidor grava (`taskBudgetReason` em server/taskBudgets.ts: "falhou: limite acumulado (minutos)"); a caixa traz o mesmo
 * motivo com o prefixo "em Aguardar: ". Qualquer outro texto (inclusive um motivo escrito à mão parecido) não é teto.
 */
export function budgetKindOf(reason: string | null | undefined): keyof TaskLimits | null {
  const m = reason ? BUDGET_REASON_RE.exec(reason.trim()) : null;
  return m ? (BUDGET_KIND[m[1]!] ?? null) : null;
}
