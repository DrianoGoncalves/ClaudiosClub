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
