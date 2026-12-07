import { describe, expect, it } from 'vitest';
import type { StaffProfile, Task } from '../shared/model';
import type { TokenTotals, TranscriptCost } from '../server/adapters/claude/costs';
import type { CodexCalls } from '../server/adapters/codex/calls';
import { projectScopeVerdict, sandboxVerdict } from '../server/apiPolicy';
import { projectStaffUsage, staffUsageOf, type StaffUsageInput } from '../server/staffUsage';

// Uso por funcionário com fontes falsas (sem disco): conversa do Claude com subagent, conversa do Codex, conversa sem
// transcript, conversa sem ficha. Os textos da tarefa (descrição) nunca podem sair na resposta.

const tok = (input: number, output: number, read: number): TokenTotals => ({ input, output, write: 0, write1h: 0, read });
const NO_TRANSCRIPT = 'sem transcript conhecido (conversa apagada ou ainda não lida)';

function transcript(sessionId: string, o: Partial<TranscriptCost>): TranscriptCost {
  return {
    projectId: 'p1',
    sessionId,
    file: `/fixture/${sessionId}.jsonl`,
    usd: 0,
    periodUsd: 0,
    byModel: {},
    tokens: {},
    ...o,
  };
}

const emptyCalls = (): CodexCalls => ({ tools: {}, agents: {} });

function input(over: Partial<StaffUsageInput> = {}): StaffUsageInput {
  const staff = [
    {
      id: 'ada',
      name: 'Ada',
      sessions: [
        { id: 's-ada-1', startedAt: '2026-11-01T10:00:00Z' },
        { id: 's-ada-2', startedAt: '2026-11-02T10:00:00Z' },
      ],
    },
    { id: 'bob', name: 'Bob', engine: 'codex', sessions: [] },
  ] as unknown as StaffProfile[];
  const tasks = [
    {
      id: 't-1',
      title: 'Título da tarefa',
      description: 'SEGREDO-DESCRICAO do pedido',
      sessions: [
        { id: 's-ada-1', role: 'work', staffId: 'ada', engine: 'claude', at: '2026-11-01T10:00:00Z' },
        { id: 'c-1', role: 'review', staffId: 'bob', engine: 'codex', at: '2026-11-03T10:00:00Z' },
      ],
    },
    {
      id: 't-2',
      title: 'Sem funcionário',
      description: '',
      sessions: [{ id: 'x-1', role: 'work', staffId: null, engine: 'claude', at: '2026-11-04T10:00:00Z' }],
    },
  ] as unknown as Task[];
  return {
    projectId: 'p1',
    staff,
    tasks,
    transcripts: [
      transcript('s-ada-1', {
        tokens: { 'claude-sonnet-5': tok(10, 5, 100) },
        calls: { tools: { Read: 3, Agent: 1 }, agents: { 'executor|sonnet': 1 }, screenshots: 2 },
      }),
      transcript('s-ada-1', {
        agentType: 'executor',
        tokens: { 'claude-sonnet-5': tok(1, 7, 50) },
        calls: { tools: { Edit: 2 }, agents: {}, screenshots: 0 },
      }),
    ],
    scanning: false,
    registry: new Map([
      ['c-1', { engine: 'codex', threadId: 'th-1' }],
      ['s-ada-1', { engine: 'claude' }],
    ]),
    codexUsage: async () => ({ model: 'gpt-x', inputTokens: 30, cachedInputTokens: 10, outputTokens: 4, reasoningOutputTokens: 1 }),
    codexCalls: async () => ({ tools: { exec_command: 2 }, agents: { 'explorer|(padrão)': 1 } }),
    now: new Date('2026-11-28T12:00:00Z'),
    ...over,
  };
}

describe('projectStaffUsage', () => {
  it('soma por funcionário: Claude com subagent num só número, Codex com ausências explícitas', async () => {
    const r = await projectStaffUsage(input());
    const ada = r.staff.find((s) => s.staffId === 'ada')!.total;
    expect(ada.sessions).toBe(2);
    expect(ada.withData).toBe(1);
    expect(ada.tokens).toEqual({ input: 11, cacheRead: 150, cacheWrite: 0, output: 12 });
    expect(ada.calls).toEqual({ tools: { Read: 3, Agent: 1, Edit: 2 }, agents: { 'executor|sonnet': 1 }, screenshots: 2 });
    expect(ada.average).toMatchObject({ output: 12, cacheRead: 150, toolCalls: 6, agentCalls: 1, screenshots: 2 });
    expect(ada.missing).toEqual([NO_TRANSCRIPT]);

    const bob = r.staff.find((s) => s.staffId === 'bob')!.total;
    expect(bob.tokens).toEqual({ input: 20, cacheRead: 10, cacheWrite: 0, output: 4 });
    expect(bob.calls).toEqual({ tools: { exec_command: 2 }, agents: { 'explorer|(padrão)': 1 }, screenshots: null });
    expect(bob.missing).toEqual(expect.arrayContaining(['screenshots não contados no Codex']));
  });

  it('conversa sem ficha vai para withoutStaff; tarefa soma as conversas dela', async () => {
    const r = await projectStaffUsage(input());
    expect(r.withoutStaff.sessions).toBe(1);
    expect(r.withoutStaff.tokens).toBeNull();
    const t1 = r.tasks.find((t) => t.taskId === 't-1')!;
    expect(t1.sessions).toBe(2);
    expect(t1.tokens).toEqual({ input: 31, cacheRead: 160, cacheWrite: 0, output: 16 });
    expect(r.tasks.find((t) => t.taskId === 't-2')!.tokens).toBeNull();
  });

  it('não expõe texto de tarefa nem conversa', async () => {
    const r = await projectStaffUsage(input());
    expect(JSON.stringify(r)).not.toContain('SEGREDO-DESCRICAO');
  });
});

describe('staffUsageOf', () => {
  it('um funcionário: só as conversas dele; o Codex só é lido para elas', async () => {
    const calledFor: string[] = [];
    const r = await staffUsageOf(
      input({
        codexUsage: async (t) => {
          calledFor.push(t);
          return null;
        },
      }),
      'ada',
    );
    expect(r).not.toBeNull();
    expect(r!.sessions.map((s) => s.sessionId).sort()).toEqual(['s-ada-1', 's-ada-2']);
    expect(r!.tasks).toEqual([expect.objectContaining({ taskId: 't-1', sessions: 1 })]);
    expect(calledFor).toEqual([]);
  });

  it('o Codex do funcionário é lido por thread registrado', async () => {
    const calledFor: string[] = [];
    await staffUsageOf(
      input({
        codexUsage: async (t) => {
          calledFor.push(t);
          return null;
        },
      }),
      'bob',
    );
    expect(calledFor).toEqual(['th-1']);
  });

  it('funcionário fora da ficha do projeto: null', async () => {
    expect(await staffUsageOf(input(), 'ninguem')).toBeNull();
  });
});

describe('separação por origem: principal x subagents', () => {
  it('Claude: sessão, tarefa e total separam principal e subagents; o total continua igual', async () => {
    const r = await staffUsageOf(input(), 'ada');
    const s1 = r!.sessions.find((s) => s.sessionId === 's-ada-1')!;
    expect(s1.tokensBy).toEqual({
      main: { input: 10, cacheRead: 100, cacheWrite: 0, output: 5 },
      subagents: { input: 1, cacheRead: 50, cacheWrite: 0, output: 7 },
    });
    expect(s1.callsBy).toEqual({
      main: { tools: { Read: 3, Agent: 1 }, agents: { 'executor|sonnet': 1 }, screenshots: 2 },
      subagents: { tools: { Edit: 2 }, agents: {}, screenshots: 0 },
    });
    expect(s1.tokens).toEqual({ input: 11, cacheRead: 150, cacheWrite: 0, output: 12 });
    expect(s1.missingCodes).toEqual([]);

    expect(r!.tasks[0]!.callsBy.subagents).toEqual({ tools: { Edit: 2 }, agents: {}, screenshots: 0 });
    expect(r!.total.tokensBy.main).toEqual({ input: 10, cacheRead: 100, cacheWrite: 0, output: 5 });
    expect(r!.total.callsBy.subagents).toEqual({ tools: { Edit: 2 }, agents: {}, screenshots: 0 });
    expect(r!.total.calls).toEqual({ tools: { Read: 3, Agent: 1, Edit: 2 }, agents: { 'executor|sonnet': 1 }, screenshots: 2 });
    expect(r!.total.missingCodes).toEqual(['no_transcript']);
  });

  it('Claude sem subagent: a origem subagents é zero (o principal existe)', async () => {
    const solo = transcript('s-ada-1', {
      tokens: { 'claude-sonnet-5': tok(10, 5, 100) },
      calls: { tools: { Read: 1 }, agents: {}, screenshots: 0 },
    });
    const r = await staffUsageOf(input({ transcripts: [solo] }), 'ada');
    const s1 = r!.sessions.find((s) => s.sessionId === 's-ada-1')!;
    expect(s1.callsBy).toEqual({ main: { tools: { Read: 1 }, agents: {}, screenshots: 0 }, subagents: { tools: {}, agents: {}, screenshots: 0 } });
    expect(s1.tokensBy.subagents).toEqual({ input: 0, cacheRead: 0, cacheWrite: 0, output: 0 });
  });

  it('Codex: o rollout é a conversa principal; os subagents ficam null e a ausência sai com código', async () => {
    const r = await staffUsageOf(input(), 'bob');
    const c1 = r!.sessions[0]!;
    expect(c1.tokensBy).toEqual({ main: { input: 20, cacheRead: 10, cacheWrite: 0, output: 4 }, subagents: null });
    expect(c1.callsBy).toEqual({ main: { tools: { exec_command: 2 }, agents: { 'explorer|(padrão)': 1 }, screenshots: null }, subagents: null });
    expect(c1.missingCodes).toEqual(['codex_no_screenshots', 'codex_no_subagents']);
    expect(r!.total.callsBy.subagents).toBeNull();
    expect(r!.total.missingCodes).toEqual(['codex_no_screenshots', 'codex_no_subagents']);
  });

  it('ausências têm código estável, além do texto em português', async () => {
    const r = await projectStaffUsage(input());
    const ada = r.staff.find((s) => s.staffId === 'ada')!.total;
    expect(ada.missingCodes).toEqual(['no_transcript']);
    expect(ada.missing).toEqual([NO_TRANSCRIPT]);

    const noThread = await staffUsageOf(input({ registry: new Map([['c-1', { engine: 'codex' }]]) }), 'bob');
    expect(noThread!.sessions[0]!.missingCodes).toEqual(['no_thread', 'codex_no_screenshots', 'codex_no_subagents']);
    expect(noThread!.sessions[0]!.missing[0]).toBe('thread do Codex não registrado: tokens e chamadas indisponíveis');

    const noRollout = await staffUsageOf(input({ codexUsage: async () => null, codexCalls: async () => null }), 'bob');
    expect(noRollout!.sessions[0]!.missingCodes).toEqual(['no_rollout', 'codex_no_screenshots', 'codex_no_subagents']);
  });
});

describe('acesso às rotas de uso (mesma regra das rotas de staff)', () => {
  it('token do próprio projeto pode; token de outro projeto leva 403', () => {
    expect(projectScopeVerdict('GET', '/api/projects/p1/staff/usage', 'p1')).toBeNull();
    expect(projectScopeVerdict('GET', '/api/projects/p1/staff/ada/usage', 'p1')).toBeNull();
    expect(projectScopeVerdict('GET', '/api/projects/p1/staff/usage', 'p2')).toMatchObject({ status: 403, reason: 'outro-projeto' });
    expect(projectScopeVerdict('GET', '/api/projects/p1/staff/ada/usage', 'p2')).toMatchObject({ status: 403, reason: 'outro-projeto' });
  });

  it('a sandbox do Codex não lê (GET fora da lista dela)', () => {
    expect(sandboxVerdict('GET', '/api/projects/p1/staff/usage', 'p1')).toMatchObject({ status: 403 });
    expect(sandboxVerdict('GET', '/api/projects/p1/staff/ada/usage', 'p1')).toMatchObject({ status: 403 });
  });
});
