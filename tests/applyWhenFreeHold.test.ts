import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staffMayPost } from '../server/apiPolicy';
import { holdOr, NewWorkGate } from '../server/applyWhenFree';
import { AutoContinue, type Pending } from '../server/chat/autoContinue';
import { ChatClosingError, ChatError } from '../server/chat/manager';
import { RoutineScheduler } from '../server/routines';
import { TaskService } from '../server/tasks';
import type { StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// O que a espera manual de "Reiniciar quando livre" segura (t-2a3fad): a fila de tarefas e os três agendadores de "continue"/despertador/retomada, sem perder nada; e o que ela NÃO segura:
// as rotinas (lá `paused` descartaria a ocorrência) — a ocorrência que cai com o servidor fechado fica registrada, com alerta.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-hold-'));
});
afterAll(() => removeTemp(root));

const quiet = () => {};
const MIN = 60_000;

async function until(fn: () => boolean | Promise<boolean>, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('não chegou a tempo');
}

describe('NewWorkGate e holdOr', () => {
  it('segura enquanto ligado, e o `paused` do projeto continua valendo por baixo', async () => {
    const gate = new NewWorkGate();
    const paused = new Set(['pausado']);
    const check = holdOr(gate, async (id) => paused.has(id));
    expect(await check('livre')).toBe(false);
    expect(await check('pausado')).toBe(true);
    gate.set(true);
    expect(await check('livre')).toBe(true);
    gate.set(false);
    expect(await check('livre')).toBe(false);
  });

  it.each<[string, Partial<Pending>]>([
    ['despertador', { text: 'acorde e confira o deploy' }],
    ['"continue" do limite de uso', {}],
    ['retomada de turno que falhou', { retry: { turnId: 'u1', attempt: 1, max: 3, kind: 'transient', error: 'API sobrecarregada' } }],
  ])('%s: com a espera segurando, a pendência não sai nem se perde (nem no disco); solta, sai', async (_label, extra) => {
    const T0 = Date.parse('2026-12-21T12:00:00.000Z');
    const gate = new NewWorkGate();
    const sent: string[] = [];
    const events: string[] = [];
    const file = path.join(root, `pendentes-${_label.length}-${Math.random().toString(36).slice(2)}.json`);
    const ac = new AutoContinue({
      file,
      enabled: async () => true,
      stopHit: async () => null,
      knownResets: async () => [],
      send: async (p) => void sent.push(p.sessionId),
      paused: holdOr(gate, async () => false),
      now: () => T0 + MIN,
      spacingMs: 0,
      log: quiet,
    });
    ac.subscribe((e) => events.push(e.type));
    await ac.schedule({ projectId: 'proj', sessionId: 's1', staffId: 'ana', resetsAt: T0, at: T0, ...extra });

    gate.set(true);
    await ac.tick();
    await ac.tick();
    expect(sent).toEqual([]);
    expect(events).toEqual([]); // nada de "dropped" nem "deferred": a pendência ficou como estava
    expect(JSON.parse(await fs.readFile(file, 'utf8')).pending).toHaveLength(1);

    gate.set(false);
    await ac.tick();
    expect(sent).toEqual(['s1']);
    expect(await ac.list()).toEqual([]);
  });
});

describe('AutoContinue: envio recusado porque o Club fechou não perde a pendência', () => {
  const T0 = Date.parse('2026-12-21T12:00:00.000Z');
  const build = (send: (p: Pending) => Promise<void>) => {
    const events: string[] = [];
    const file = path.join(root, `fechando-${Math.random().toString(36).slice(2)}.json`);
    const ac = new AutoContinue({
      file,
      enabled: async () => true,
      stopHit: async () => null,
      knownResets: async () => [],
      send,
      now: () => T0 + MIN,
      spacingMs: 0,
      log: quiet,
    });
    ac.subscribe((e) => events.push(e.type));
    return { ac, events, file };
  };

  it('ChatClosingError (a janela entre o `closing()` e o `reopen()` da atualização): a pendência fica no disco, nada de "failed"; reaberto, sai', async () => {
    let open = false;
    const sent: string[] = [];
    const { ac, events, file } = build(async (p) => {
      if (!open) throw new ChatClosingError();
      sent.push(p.sessionId);
    });
    await ac.schedule({ projectId: 'proj', sessionId: 's1', staffId: 'ana', resetsAt: T0, at: T0 });
    await ac.tick();
    await ac.tick();
    expect(sent).toEqual([]);
    expect(events).toEqual([]); // `failed` chamaria `tasks.onTurnDone`, como se o turno tivesse acabado
    expect(JSON.parse(await fs.readFile(file, 'utf8')).pending).toHaveLength(1);
    open = true;
    await ac.tick();
    expect(sent).toEqual(['s1']);
    expect(events).toEqual(['sent']);
    expect(await ac.list()).toEqual([]);
  });

  it('outro erro de envio segue sendo falha: apaga a pendência e avisa (só o fechamento é exceção)', async () => {
    const { ac, events } = build(async () => {
      throw new ChatError('não deu');
    });
    await ac.schedule({ projectId: 'proj', sessionId: 's1', staffId: 'ana', resetsAt: T0, at: T0 });
    await ac.tick();
    expect(events).toEqual(['failed']);
    expect(await ac.list()).toEqual([]);
  });
});

// ---- a fila de tarefas -------------------------------------------------------------------------------------------------------------------------------

const RULES = {
  'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false },
  'gio-1': { id: 'gio-1', name: 'Giovana', role: 'Orquestradora', autonomy: 'acceptEdits', worktree: false },
} as const;

async function club(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  const gate = new NewWorkGate();
  const h = { opened: [] as Array<{ staffId: string; text: string; session: string }>, busy: {} as Record<string, boolean>, n: 0 };
  const svc = new TaskService({
    projectPath: async (id) => (id === 'p' ? dir : null),
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => (RULES[id as keyof typeof RULES] ? ({ ...RULES[id as keyof typeof RULES] } as unknown as StaffProfile) : null),
    send: async (_project, staffId, text) => {
      const session = `${staffId}-${++h.n}`;
      h.opened.push({ staffId, text, session });
      h.busy[`p:${staffId}`] = true;
      return session;
    },
    sendTo: async (_p, session) => session,
    branchFor: async () => null,
    isWorking: (project, staffId) => !!h.busy[`${project}:${staffId}`],
    notify: async () => {},
    lastText: () => null,
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    readLimit: async () => null,
    settleLimit: async () => {},
    assertRunnable: async () => {},
    cancelContinue: async () => null,
    stopSession: () => {},
    snapshot: async (_p, sid) => ({ sessionId: sid, history: [], live: null }) as never,
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
    holdNewWork: () => gate.holding(),
  });
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  return { svc, gate, h, get };
}

describe('fila de tarefas: a espera segura, solta e a fila anda na ordem', () => {
  it('segurando: nada começa sozinho (fila, início de gestor pela API, rodada); o "Começar" do dono segue; solta, a primeira da ordem começa', async () => {
    const c = await club('fila');
    const a = (await c.svc.create('p', { title: 'A', staffId: 'ana-1' }))!;
    const b = (await c.svc.create('p', { title: 'B', staffId: 'ana-1' }))!;
    c.gate.set(true);

    await c.svc.start('p', a.id);
    await c.svc.start('p', b.id);
    expect((await c.get(a.id)).history.at(-1)?.note).toMatch(/vai reiniciar quando todos ficarem livres/);
    await c.svc.tick();
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.h.opened).toEqual([]);
    expect(await c.get(a.id)).toMatchObject({ status: 'todo', sessionId: null, queuedAt: expect.any(String) });

    // O dono, pelo "Começar" dele, segue podendo (a trava é de trabalho automático).
    const own = (await c.svc.create('p', { title: 'Do dono', staffId: 'gio-1', start: false }))!;
    const started = (await c.svc.start('p', own.id, false, { byOwner: true }))!;
    expect(started).toMatchObject({ status: 'doing', sessionId: expect.any(String) });
    expect(c.h.opened.map((o) => o.staffId)).toEqual(['gio-1']);

    // Solta (cancelou, venceu o prazo ou aplicou e falhou): a fila volta a andar sozinha, na ordem.
    c.gate.set(false);
    await c.svc.tick();
    await until(async () => (await c.get(a.id)).status === 'doing');
    expect(c.h.opened.filter((o) => o.staffId === 'ana-1')).toHaveLength(1);
    expect(c.h.opened.find((o) => o.staffId === 'ana-1')!.text).toContain('[Tarefa "A"]');
    expect(await c.get(b.id)).toMatchObject({ status: 'todo', sessionId: null });
  });

  it('com a pausa do projeto, o motivo continua sendo a pausa (a trava só troca a frase quando é a única)', async () => {
    const c = await club('motivo');
    const a = (await c.svc.create('p', { title: 'A', staffId: 'ana-1', start: false }))!;
    c.gate.set(true);
    await c.svc.start('p', a.id);
    expect((await c.get(a.id)).history.at(-1)?.note).toMatch(/Claudio’s Club vai reiniciar/);
    expect((await c.get(a.id)).history.at(-1)?.note).not.toMatch(/projeto está pausado/);
  });
});

// ---- rotinas: nada é descartado ----------------------------------------------------------------------------------------------------------------------

describe('rotinas durante o fechamento', () => {
  const t = (day: number, h = 0, mi = 0, s = 0) => new Date(2026, 11, day, h, mi, s);
  const routine = { id: 'r1', name: 'Revisar', schedule: '0 9 * * *', message: 'Revise.', mode: 'continue' as const, enabled: true, catchUpHours: 6 };
  const profile = { id: 'ana-1', projectId: 'proj', name: 'Ana', sessions: [], routines: [routine] } as unknown as StaffProfile;

  it('o servidor fechado recusa a entrega com um ChatError (o `runRoutine` o registra como "pulada" e alerta); a espera manual NÃO usa o `paused` das rotinas', () => {
    // O contrato de index.ts `runRoutine`: `ChatError` vira `{ ok: false, text: 'pulada: …' }`. A entrega recusada no fechamento é um deles.
    const err = new ChatClosingError();
    expect(err).toBeInstanceOf(ChatError);
    expect(err.message).toMatch(/reiniciando/);
  });

  it('a ocorrência que cai com o servidor fechado fica no histórico como falha, com alerta para o dono: não é "descartada" nem some', async () => {
    const closing = { on: true };
    const calls: string[] = [];
    const s = new RoutineScheduler({
      file: path.join(root, 'rotinas-fechando.json'),
      listStaff: async () => [profile],
      // O que `runRoutine` devolve quando `chats.send` lança o ChatClosingError.
      run: async (_p, _r, minute) => {
        if (closing.on) return { ok: false, text: `pulada: ${new ChatClosingError().message}` };
        calls.push(minute);
        return { ok: true, text: 'mandada' };
      },
      // O `paused` das rotinas é só o do projeto: a espera manual não entra aqui (lá ele descarta a ocorrência).
      paused: async () => false,
      log: quiet,
    });
    await s.tick(t(21, 8));
    await s.tick(t(21, 9, 0, 5));
    const snap = await s.snapshot('proj:ana-1:r1');
    expect(snap?.history[0]).toMatchObject({ state: 'failed', text: expect.stringMatching(/reiniciando/) });
    expect(snap?.history.some((h) => h.state === 'discarded')).toBe(false);
    expect(s.alerts()).toMatchObject([{ staffName: 'Ana', routineName: 'Revisar', text: expect.stringMatching(/reiniciando/) }]);
    // A de amanhã vale normalmente, já com o servidor aberto.
    closing.on = false;
    await s.tick(t(22, 9, 0, 5));
    expect(calls).toEqual(['2026-12-22T09:00']);
  });
});

describe('as rotas de "quando livre" são só do dono', () => {
  it('fora da lista dos funcionários e da sandbox do Codex (POST), e o config também', () => {
    for (const p of ['/api/server/when-free', '/api/server/when-free/cancel', '/api/server/when-free/now', '/api/server/when-free/ack', '/api/config']) expect(staffMayPost(p)).toBe(false);
  });
});
