import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FlowPolicies, FlowPolicyInput } from '../server/flowPolicy';
import { stuckInboxItem } from '../server/inboxItems';
import { secretDenyRules } from '../server/staff/ficha';
import { TaskBudgets } from '../server/taskBudgets';
import { ownAlerts, readTasks, TaskService, type TaskServiceDeps } from '../server/tasks';
import type { Engine, StaffProfile, TaskLimits } from '../shared/model';
import { removeTemp } from './support/tmp';
import { BLOCK } from './support/reviewText';

let root: string;
afterEach(async () => { if (root) await removeTemp(root); });

async function fixture(taskLimits: Partial<TaskLimits>) {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-task-budget-'));
  const dir = path.join(root, 'project');
  await fs.mkdir(dir);
  const ledgerDir = path.join(root, 'task-budgets');
  const policyFile = path.join(root, 'flow-policies.json');
  const policies = new FlowPolicies(policyFile);
  const people = ['ana-1', 'rev-1'].map((id) => ({
    id, name: id, role: 'Dev', autonomy: 'acceptEdits', worktree: false, engine: 'claude', servers: [], reportsTo: [],
    ...(id === 'ana-1' && { fallback: { engine: 'codex', model: 'gpt-5' } }),
  }) as unknown as StaffProfile);
  const seen: Array<{ sid: string; engine: Engine }> = [];
  const stopped: string[] = [];
  const cancelled: string[] = [];
  const texts = new Map<string, string>();
  let serial = 0;
  const hit = { resetsAt: Date.now() + 120 * 60_000, window: 'five_hour' } as const;
  let limit = false;
  const deps: TaskServiceDeps = {
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people.find((p) => p.id === id) ?? null,
    branchFor: async () => null,
    send: async (_p, _staff, _text, _force, override, _review, _place, beforeFirstMessage) => {
      const sid = `sess-${++serial}`;
      await beforeFirstMessage?.(sid);
      seen.push({ sid, engine: override?.engine ?? 'claude' });
      return sid;
    },
    sendTo: async (_p, sid) => sid,
    lastText: (sid) => texts.get(sid) ?? null,
    stopSession: (sid) => void stopped.push(sid),
    cancelContinue: async (sid) => { cancelled.push(sid); return null; },
    readLimit: async (engine) => limit && engine === 'claude' ? hit : null,
    flow: policies,
  };
  const build = () => new TaskService({ ...deps, budgets: new TaskBudgets(ledgerDir) });
  const svc = build();
  await svc.setFlowPolicy('p', { taskLimits }, true);
  const get = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const make = async () => (await svc.create('p', { acceptance: '1. ok', title: 'Tarefa', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
  const start = async () => (await svc.start('p', (await make()).id))!;
  const fail = async (id: string, label: string) => {
    const reason = `falhou: limite acumulado (${label})`;
    expect(await get(id)).toMatchObject({ status: 'waiting', waitReason: reason, queuedAt: null });
    const alert = ownAlerts((await svc.list('p'))!).find((a) => a.task.id === id)!;
    expect(stuckInboxItem(alert, { projectId: 'p', projectName: 'Projeto', sessionId: '', staffId: 'ana-1', name: 'Ana' }))
      .toMatchObject({ kind: 'stuck', summary: expect.stringContaining(reason) });
  };
  const finish = async (sid: string, ms: number) => {
    svc.taskTurnTime(sid, () => ms)(ms);
    await svc.onIdle(sid, null, null);
  };
  const reject = async (id: string) => {
    const review = (await svc.requestReview('p', id, 'rev-1'))!.review!.sessionId;
    texts.set(review, 'REPROVADO\n🔴 a.ts:1 quebrou' + BLOCK);
    await svc.onTurnDone(review);
    return review;
  };
  return { svc, build, ledgerDir, policyFile, people, get, make, start, fail, finish, reject, seen, stopped, cancelled, switch: async (sid: string) => {
    limit = true;
    await svc.onLimit({ sessionId: sid, engine: 'claude', hit });
  } };
}

describe('limites acumulados por tarefa', () => {
  it('conversas: a segunda abertura estaciona a tarefa, tira agendamentos e libera a fila', async () => {
    const f = await fixture({ conversations: 1 });
    const task = await f.start();
    const next = (await f.svc.create('p', { acceptance: '1. ok', title: 'Segunda', staffId: 'ana-1' }))!;
    expect((await f.svc.start('p', next.id))?.queuedAt).toBeTruthy();
    await expect(f.svc.requestReview('p', task.id, 'rev-1')).rejects.toThrow('limite acumulado (conversas)');
    await f.fail(task.id, 'conversas');
    expect(f.stopped).toContain(task.sessionId);
    expect(f.cancelled).toContain(task.sessionId);
    await f.svc.kickStaff('p', 'ana-1');
    expect((await f.get(next.id)).status).toBe('doing');
  });

  it('minutos: soma turnos em sessões distintas, inclusive na troca para Codex', async () => {
    const f = await fixture({ minutes: 1 });
    const task = await f.start();
    const first = task.sessionId!;
    const finish = f.svc.taskTurnTime(first, () => 35_000);
    await f.switch(first);
    finish(35_000);
    await f.svc.onIdle(first, null, null);
    expect(f.seen.map(({ engine }) => engine)).toEqual(['claude', 'codex']);
    const second = (await f.get(task.id)).sessionId!;
    await f.finish(second, 26_000);
    await f.fail(task.id, 'minutos');
  });

  it('minutos: a rodada encerra também um turno ainda ativo', async () => {
    const f = await fixture({ minutes: 1 });
    const task = await f.start();
    f.svc.taskTurnTime(task.sessionId!, () => 60_001);
    await f.svc.tick(new Date(), 'p');
    await f.fail(task.id, 'minutos');
    expect(f.stopped).toContain(task.sessionId);
  });

  it('retentativas: soma no disco e bloqueia uma nova retomada mesmo após reconstruir o serviço', async () => {
    const f = await fixture({ retries: 1 });
    const task = await f.start();
    await f.svc.beforeTaskMessage(task.sessionId!, true);
    const restarted = f.build();
    await expect(restarted.beforeTaskMessage(task.sessionId!, true)).rejects.toThrow('limite acumulado (retentativas)');
    await f.fail(task.id, 'retentativas');
    await expect(f.build().beforeTaskMessage(task.sessionId!)).rejects.toThrow('limite acumulado (retentativas)');
  });

  it('a rodada recupera a parada se o servidor saiu depois de gravar o limite e antes de atualizar o quadro', async () => {
    const f = await fixture({ retries: 1 });
    const task = await f.start();
    const ledger = new TaskBudgets(f.ledgerDir);
    const limits = { conversations: 50, minutes: 480, retries: 1, rejections: 15 };
    await ledger.check('p', task.id, limits, 'retries');
    await expect(ledger.check('p', task.id, limits, 'retries')).resolves.toBe('retries');
    expect((await f.get(task.id)).status).toBe('doing');
    await f.build().tick(new Date(), 'p');
    await f.fail(task.id, 'retentativas');
  });

  it('reprovações: conta a segunda revisão reprovada e deduplica a primeira', async () => {
    const f = await fixture({ rejections: 1 });
    const task = await f.start();
    const review = await f.reject(task.id);
    expect((await f.get(task.id)).status).toBe('doing');
    await f.svc.onTurnDone(review);
    await f.reject(task.id);
    await f.fail(task.id, 'reprovações');
  });

  it('zero desliga todos os tetos e as sobrescritas sobrevivem a um preset', async () => {
    const taskLimits = { conversations: 0, minutes: 0, retries: 0, rejections: 0 };
    const f = await fixture(taskLimits);
    await f.svc.setFlowPolicy('p', { mode: 'supervised' }, true);
    expect((await new FlowPolicies(f.policyFile).get('p'))?.taskLimits).toEqual(taskLimits);
    const ledger = new TaskBudgets(path.join(root, 'zero'));
    for (const usage of ['conversations', 'retries', { rejection: 'review-a' }, { turnMs: 100_000_000, epoch: 0 }] as const)
      expect(await ledger.check('p', 'task', taskLimits, usage)).toBeUndefined();
    const task = await f.start();
    await f.finish(task.sessionId!, 30_000_000);
    expect((await f.get(task.id)).waitReason).toBeFalsy();
    expect(FlowPolicyInput.safeParse({ taskLimits: { minutes: -1 } }).success).toBe(false);
    expect(FlowPolicyInput.safeParse({ taskLimits: { sessions: 3 } }).success).toBe(false);
  });

  it('o dono cancela uma tarefa parada pelo teto e o aviso sai da caixa', async () => {
    const f = await fixture({ minutes: 1 });
    const task = await f.start();
    await f.finish(task.sessionId!, 60_001);
    await f.fail(task.id, 'minutos');
    expect(await f.svc.cancel('p', task.id, { by: 'owner' })).toMatchObject({ status: 'cancelled', cancelledBy: 'owner' });
    expect(await f.get(task.id)).toMatchObject({ status: 'cancelled', waitReason: null });
    expect(ownAlerts((await f.svc.list('p'))!)).toEqual([]);
  });

  it('só o dono conclui uma tarefa parada pelo teto e o encerramento conserva a conta', async () => {
    const f = await fixture({ minutes: 1 });
    const task = await f.start();
    await f.finish(task.sessionId!, 60_001);
    await f.fail(task.id, 'minutos');
    expect(await f.svc.update('p', task.id, { status: 'done' })).toMatchObject({ status: 'waiting' });
    expect(await f.svc.update('p', task.id, { status: 'done' }, true)).toMatchObject({ status: 'done' });
    expect(await f.get(task.id)).toMatchObject({ status: 'done', waitReason: null });
    expect(ownAlerts((await f.svc.list('p'))!)).toEqual([]);
    const ledger = new TaskBudgets(f.ledgerDir);
    await ledger.ready('p');
    expect(ledger.failure('p', task.id)).toBe('minutes');
  });

  it('só o dono zera ao mover para A fazer, e uma contabilização anterior não volta após zerar', async () => {
    const f = await fixture({ retries: 1, minutes: 1 });
    const task = await f.start();
    const sid = task.sessionId!;
    const finishOld = f.svc.taskTurnTime(sid, () => 0);
    await f.svc.beforeTaskMessage(sid, true);
    await expect(f.svc.beforeTaskMessage(sid, true)).rejects.toThrow('limite acumulado');
    await f.svc.update('p', task.id, { status: 'todo' }, false);
    await f.fail(task.id, 'retentativas');
    await expect(f.svc.setFlowPolicy('p', { taskLimits: { retries: 0 } }, false)).rejects.toThrow();
    expect(secretDenyRules(f.people[0]!).some((rule) => rule.startsWith('Write(') && rule.includes('task-budgets'))).toBe(true);
    await f.svc.update('p', task.id, { status: 'todo' }, true);
    finishOld(90_000);
    await f.svc.onIdle(sid, null, null);
    expect((await f.get(task.id)).status).toBe('todo');
    await f.svc.beforeTaskMessage(sid, true);
    await expect(f.svc.beforeTaskMessage(sid, true)).rejects.toThrow('limite acumulado (retentativas)');
  });
});
