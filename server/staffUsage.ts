import type { Engine, StaffProfile, Task, TaskTokens } from '../shared/model';
import type {
  ProjectStaffUsage,
  StaffUsage,
  TaskUsageRow,
  UsageAverage,
  UsageCalls,
  UsageMissingCode,
  UsageOrigin,
  UsageSession,
  UsageTotals,
} from '../shared/staffUsage';
import type { CallCounts, FileCost, TranscriptCost } from './adapters/claude/costs';
import type { CodexCalls } from './adapters/codex/calls';
import type { CodexTokenUsage } from './adapters/codex/usage';
import type { RegisteredSession } from './sessionsRegistry';
import { claudeCost, claudeFilesBy, codexTokens, uniqueSessions } from './taskCost';

// Uso por funcionário (ver shared/staffUsage.ts). Cada conversa vem de um dos dois motores:
// - Claude: transcripts principal e de subagents (CostIndex). O total soma os dois; `tokensBy`/`callsBy` separam (o subagent tem `agentType`).
// - Codex: rollout do thread principal (registro do Club), que é a origem `main`; a conversa dos subagents não é lida: `subagents` fica null
//   e a ausência vai em `missingCodes`. Screenshots também ficam ausentes.
// Dono de cada conversa: a ficha que a tem (`StaffProfile.sessions`); sem ficha, o `staffId` da tarefa. A tarefa é a
// que lista a conversa em `Task.sessions`. Nada aqui lê texto de conversa: só contagens e rótulos curtos.

export interface StaffUsageInput {
  projectId: string;
  staff: StaffProfile[];
  tasks: Task[];
  /** Transcripts de todas as conversas conhecidas (ver CostIndex.transcripts). */
  transcripts: TranscriptCost[];
  /** A leitura dos transcripts ainda roda. */
  scanning: boolean;
  /** Conversas que o Club lançou: motor e thread do Codex. */
  registry: ReadonlyMap<string, Pick<RegisteredSession, 'engine' | 'threadId'>>;
  codexUsage: (threadId: string) => Promise<CodexTokenUsage | null>;
  codexCalls: (threadId: string) => Promise<CodexCalls | null>;
  now?: Date;
}

/** Texto de cada ausência (o que a tela mostra hoje). O código estável vai junto, em `missingCodes`. */
const MISSING_TEXT: Record<UsageMissingCode, string> = {
  no_transcript: 'sem transcript conhecido (conversa apagada ou ainda não lida)',
  no_rollout: 'sem rollout legível: tokens e chamadas indisponíveis',
  no_thread: 'thread do Codex não registrado: tokens e chamadas indisponíveis',
  codex_no_screenshots: 'screenshots não contados no Codex',
  codex_no_subagents: 'subagents do Codex: só a chamada spawn_agent; a conversa do subagent não entra',
};

const withMissing = (codes: UsageMissingCode[]) => ({ missingCodes: codes, missing: codes.map((c) => MISSING_TEXT[c]) });

const noData = (): Pick<UsageSession, 'tokens' | 'calls' | 'tokensBy' | 'callsBy'> => ({
  tokens: null,
  calls: null,
  tokensBy: { main: null, subagents: null },
  callsBy: { main: null, subagents: null },
});

interface Owner {
  sessionId: string;
  staffId: string | null;
  taskId: string | null;
  role: UsageSession['role'];
  engine: Engine | null;
}

/** Quem é dono de cada conversa: a ficha (se a tem) e a tarefa (se ela está numa). */
function ownersOf(input: StaffUsageInput): Map<string, Owner> {
  const owners = new Map<string, Owner>();
  for (const p of input.staff) {
    for (const s of p.sessions) {
      if (owners.has(s.id)) continue;
      owners.set(s.id, { sessionId: s.id, staffId: p.id, taskId: null, role: null, engine: p.engine ?? null });
    }
  }
  for (const t of input.tasks) {
    for (const s of uniqueSessions(t.sessions)) {
      const o = owners.get(s.id);
      if (!o) {
        owners.set(s.id, { sessionId: s.id, staffId: s.staffId, taskId: t.id, role: s.role, engine: s.engine });
        continue;
      }
      if (o.taskId === null) {
        o.taskId = t.id;
        o.role = s.role;
      }
      o.staffId ??= s.staffId;
      // O motor que a tarefa registrou para a conversa vale mais que o atual da ficha.
      o.engine = s.engine;
    }
  }
  return owners;
}

/** Contagens de uma lista de transcripts (principal e subagents). */
function callsOfFiles(files: FileCost[]): UsageCalls {
  const out: UsageCalls = { tools: {}, agents: {}, screenshots: 0 };
  for (const f of files) {
    const c: CallCounts | undefined = f.calls;
    if (!c) continue;
    for (const [k, v] of Object.entries(c.tools)) out.tools[k] = (out.tools[k] ?? 0) + v;
    for (const [k, v] of Object.entries(c.agents)) out.agents[k] = (out.agents[k] ?? 0) + v;
    out.screenshots = (out.screenshots ?? 0) + c.screenshots;
  }
  return out;
}

/** Claude: principal e subagents separados pelo `agentType` (só o subagent o tem). Sem subagent, a origem é zero, não null: o principal existe. */
function claudeOrigins(files: FileCost[]): Pick<UsageSession, 'tokensBy' | 'callsBy'> {
  const main = files.filter((f) => !f.agentType);
  const subs = files.filter((f) => f.agentType);
  return {
    tokensBy: { main: main.length ? claudeCost(main).tokens : null, subagents: claudeCost(subs).tokens ?? zeroTokens() },
    callsBy: { main: main.length ? callsOfFiles(main) : null, subagents: callsOfFiles(subs) },
  };
}

async function nodeOf(input: StaffUsageInput, o: Owner, claudeFiles: (id: string) => FileCost[]): Promise<UsageSession> {
  const engine: Engine = input.registry.get(o.sessionId)?.engine ?? o.engine ?? 'claude';
  const base = { sessionId: o.sessionId, engine, staffId: o.staffId, taskId: o.taskId, role: o.role };
  if (engine === 'claude') {
    const files = claudeFiles(o.sessionId);
    if (files.length === 0) return { ...base, ...noData(), ...withMissing(['no_transcript']) };
    return { ...base, tokens: claudeCost(files).tokens, calls: callsOfFiles(files), ...claudeOrigins(files), ...withMissing([]) };
  }
  const threadId = input.registry.get(o.sessionId)?.threadId;
  if (!threadId) return { ...base, ...noData(), ...withMissing(['no_thread', 'codex_no_screenshots', 'codex_no_subagents']) };
  const [usage, calls] = await Promise.all([
    input.codexUsage(threadId).catch((): null => null),
    input.codexCalls(threadId).catch((): null => null),
  ]);
  // O rollout do thread é a conversa principal; os subagents são outros threads, que não são lidos (ausência explícita).
  const tokens = usage ? codexTokens(usage) : null;
  const callsMain = calls ? { tools: calls.tools, agents: calls.agents, screenshots: null } : null;
  const codes: UsageMissingCode[] = usage || calls ? [] : ['no_rollout'];
  return {
    ...base,
    tokens,
    calls: callsMain,
    tokensBy: { main: tokens, subagents: null },
    callsBy: { main: callsMain, subagents: null },
    ...withMissing([...codes, 'codex_no_screenshots', 'codex_no_subagents']),
  };
}

/** Uma conversa por dono que `keep` aceita (o Codex só é lido para essas). */
async function nodesOf(input: StaffUsageInput, keep: (o: Owner) => boolean = () => true): Promise<UsageSession[]> {
  const claudeFiles = claudeFilesBy(input.transcripts);
  const out: UsageSession[] = [];
  for (const o of ownersOf(input).values()) {
    if (keep(o)) out.push(await nodeOf(input, o, claudeFiles));
  }
  return out.sort((a, b) => (a.taskId ?? '￿').localeCompare(b.taskId ?? '￿') || a.sessionId.localeCompare(b.sessionId));
}

const zeroTokens = (): TaskTokens => ({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });

function sumTokens(list: TaskTokens[]): TaskTokens | null {
  if (list.length === 0) return null;
  const t = zeroTokens();
  for (const x of list) {
    t.input += x.input;
    t.cacheRead += x.cacheRead;
    t.cacheWrite += x.cacheWrite;
    t.output += x.output;
  }
  return t;
}

function sumCalls(list: UsageCalls[]): UsageCalls | null {
  if (list.length === 0) return null;
  const out: UsageCalls = { tools: {}, agents: {}, screenshots: null };
  for (const c of list) {
    for (const [k, v] of Object.entries(c.tools)) out.tools[k] = (out.tools[k] ?? 0) + v;
    for (const [k, v] of Object.entries(c.agents)) out.agents[k] = (out.agents[k] ?? 0) + v;
    if (c.screenshots !== null) out.screenshots = (out.screenshots ?? 0) + c.screenshots;
  }
  return out;
}

const sumValues = (m: Record<string, number>) => Object.values(m).reduce((s, v) => s + v, 0);

/** Média por conversa, dividindo cada campo pelas conversas que têm aquele dado. */
function averageOf(tokens: TaskTokens[], calls: UsageCalls[]): UsageAverage | null {
  if (tokens.length === 0 && calls.length === 0) return null;
  const t = sumTokens(tokens);
  const c = sumCalls(calls);
  const shots = calls.filter((x) => x.screenshots !== null).length;
  return {
    output: t ? t.output / tokens.length : null,
    cacheRead: t ? t.cacheRead / tokens.length : null,
    toolCalls: c ? sumValues(c.tools) / calls.length : null,
    agentCalls: c ? sumValues(c.agents) / calls.length : null,
    screenshots: c && c.screenshots !== null && shots > 0 ? c.screenshots / shots : null,
  };
}

/** Soma cada origem por separado (principal com principal, subagents com subagents); sem dado numa origem, null. */
function originSum<T>(list: UsageOrigin<T>[], sum: (xs: T[]) => T | null): UsageOrigin<T> {
  const of = (k: keyof UsageOrigin<T>) =>
    sum(
      list.flatMap((o) => {
        const v = o[k];
        return v ? [v] : [];
      }),
    );
  return { main: of('main'), subagents: of('subagents') };
}

function totalsOf(nodes: UsageSession[]): UsageTotals {
  const tokens = nodes.flatMap((n) => (n.tokens ? [n.tokens] : []));
  const calls = nodes.flatMap((n) => (n.calls ? [n.calls] : []));
  const withData = nodes.filter((n) => n.tokens !== null || n.calls !== null).length;
  return {
    sessions: nodes.length,
    withData,
    tokens: sumTokens(tokens),
    calls: sumCalls(calls),
    tokensBy: originSum(nodes.map((n) => n.tokensBy), sumTokens),
    callsBy: originSum(nodes.map((n) => n.callsBy), sumCalls),
    average: withData > 0 ? averageOf(tokens, calls) : null,
    missing: [...new Set(nodes.flatMap((n) => n.missing))],
    missingCodes: [...new Set(nodes.flatMap((n) => n.missingCodes))],
  };
}

/** Por tarefa: as conversas do grupo que têm tarefa, somadas. Tarefa sem conversa no grupo não aparece. */
function taskRowsOf(tasks: Task[], nodes: UsageSession[]): TaskUsageRow[] {
  const byTask = new Map<string, UsageSession[]>();
  for (const n of nodes) {
    if (!n.taskId) continue;
    const list = byTask.get(n.taskId) ?? [];
    list.push(n);
    byTask.set(n.taskId, list);
  }
  const rows: TaskUsageRow[] = [];
  for (const t of tasks) {
    const list = byTask.get(t.id);
    if (!list) continue;
    const tot = totalsOf(list);
    rows.push({
      taskId: t.id,
      title: t.title,
      sessions: list.length,
      tokens: tot.tokens,
      calls: tot.calls,
      tokensBy: tot.tokensBy,
      callsBy: tot.callsBy,
    });
  }
  return rows;
}

/** Uso de todos os funcionários do projeto (e as conversas sem ficha). */
export async function projectStaffUsage(input: StaffUsageInput): Promise<ProjectStaffUsage> {
  const nodes = await nodesOf(input);
  const staffIds = new Set(input.staff.map((p) => p.id));
  const generatedAt = (input.now ?? new Date()).toISOString();
  return {
    projectId: input.projectId,
    scanning: input.scanning,
    generatedAt,
    staff: input.staff.map((p) => ({
      staffId: p.id,
      name: p.name,
      total: totalsOf(nodes.filter((n) => n.staffId === p.id)),
    })),
    withoutStaff: totalsOf(nodes.filter((n) => !n.staffId || !staffIds.has(n.staffId))),
    tasks: taskRowsOf(input.tasks, nodes),
  };
}

/** Uso de um funcionário: as conversas dele (só dessas o Codex é lido), por conversa, por tarefa e em média. */
export async function staffUsageOf(input: StaffUsageInput, staffId: string): Promise<StaffUsage | null> {
  const profile = input.staff.find((p) => p.id === staffId);
  if (!profile) return null;
  const nodes = await nodesOf(input, (o) => o.staffId === staffId);
  return {
    projectId: input.projectId,
    staffId,
    name: profile.name,
    scanning: input.scanning,
    generatedAt: (input.now ?? new Date()).toISOString(),
    total: totalsOf(nodes),
    sessions: nodes,
    tasks: taskRowsOf(input.tasks, nodes),
  };
}
