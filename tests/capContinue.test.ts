import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staffMayPost } from '../server/apiPolicy';
import { CAP_CONTINUE_TEXT } from '../server/chat/turnCap';
import { TaskConflictError, TaskForbiddenError, TaskService } from '../server/tasks';
import { TURN_CONTINUE_MAX, type StaffProfile, type TurnCapHit } from '../shared/model';
import { removeTemp } from './support/tmp';

// "Continuar" do aviso de limite de minutos do turno (t-b6d414): o dono retoma com um clique o card parado em Aguardar pelo teto de minutos, pelo caminho de retomada da fila
// (`resumeTodo`), com a mensagem guiada, no máximo 2 vezes por card, e só ele (`fromBrowser`).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-capcontinue-'));
});
afterAll(() => removeTemp(root));

const profiles: Record<string, StaffProfile> = {
  'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
  'cris-1': { id: 'cris-1', name: 'Cris', role: 'Back-end', autonomy: 'acceptEdits', worktree: false, engine: 'codex' } as StaffProfile,
};

const minutes: TurnCapHit = { kind: 'minutes', limit: 180 };

/** O servidor com um funcionário por motor (Ana = Claude, Cris = Codex). `state.cap`: o aviso guardado da conversa (o que `turnCapOf` devolve). */
async function club(dirName: string) {
  const dir = path.join(root, dirName);
  await fs.mkdir(dir, { recursive: true });
  const state = { busy: false, cap: null as TurnCapHit | null, resets: 0, sentTo: [] as Array<{ session: string; text: string }> };
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => profiles[id] ?? null,
    send: async () => `s-${++n}`,
    sendTo: async (_p, session, _s, text) => {
      state.sentTo.push({ session, text });
      state.cap = null; // como o `ChatManager.send`
      return session;
    },
    branchFor: async () => null,
    isWorking: () => state.busy,
    isSessionWorking: () => false,
    turnCap: () => state.cap,
    resetTurnState: () => {
      state.resets++;
      state.cap = null;
    },
    restartCut: async () => null,
    resourceGate: async () => ({ ok: true, release: () => {} }),
    stopHit: async () => null,
    apiUrl: 'http://127.0.0.1:4848',
  });
  const get = async (id: string) => ((await svc.list('p'))!).find((t) => t.id === id)!;
  /** O card como o teto o deixa: começou (conversa s-N), o turno passou do limite de minutos e ele foi para Aguardar com o aviso guardado. */
  const hit = async (id: string, cap: TurnCapHit | null = minutes) => {
    await svc.update('p', id, { status: 'waiting' }, true);
    state.cap = cap;
  };
  const parked = async (title: string, staffId = 'ana-1', cap: TurnCapHit | null = minutes) => {
    const t = (await svc.create('p', { acceptance: '1. ok', title, staffId, description: 'Revise a tela.' }))!;
    await svc.start('p', t.id); // abre a conversa
    await hit(t.id, cap);
    state.sentTo.length = 0;
    state.resets = 0;
    return t.id;
  };
  return { svc, state, get, parked, hit };
}

describe.each([
  ['Claude', 'ana-1'],
  ['Codex', 'cris-1'],
])('continuar (%s)', (_engine, staffId) => {
  it('retoma a MESMA conversa pelo caminho da fila, com a mensagem guiada, e o card volta para fazendo', async () => {
    const b = await club(`retoma-${staffId}`);
    const id = await b.parked('Longa', staffId);
    const out = await b.svc.continueCapped('p', id, true);
    expect(out).toMatchObject({ capContinues: 1, sessionId: 's-1' });
    await b.svc.tick();
    expect(b.state.sentTo).toHaveLength(1);
    expect(b.state.sentTo[0]).toMatchObject({ session: 's-1', text: expect.stringContaining('retome-a nesta conversa') });
    expect(b.state.sentTo[0]!.text).toContain(CAP_CONTINUE_TEXT);
    expect(CAP_CONTINUE_TEXT).toBe('Continue de onde parou. Se estava travado ou repetindo a mesma ação, pare, resuma o estado e entregue o que tiver.');
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'doing', sessionId: 's-1', queuedAt: null, capContinues: 1, waitReason: null });
    expect(t.capGuide).toBeUndefined();
    expect(t.cutAck).toBeUndefined();
    expect(b.state.cap).toBeNull(); // o aviso guardado saiu
    expect(b.state.resets).toBeGreaterThan(0);
    // O histórico diz o que foi: o clique e a retomada.
    const notes = t.history.map((h) => h.note ?? '');
    expect(notes.some((x) => x.includes('você continuou depois do limite de minutos do turno (1/2)'))).toBe(true);
    expect(t.history.at(-1)).toMatchObject({ status: 'doing', by: 'auto', note: expect.stringContaining('continuação pedida por você (1/2)') });
    await b.svc.tick(); // e segue em fazendo, sem mandar de novo
    expect(b.state.sentTo).toHaveLength(1);
  });

  it('com o responsável ocupado o card espera na fila (com a marca) e a mensagem guiada sai na vez dele', async () => {
    const b = await club(`fila-${staffId}`);
    const id = await b.parked('Longa', staffId);
    b.state.busy = true;
    await b.svc.continueCapped('p', id, true);
    await b.svc.tick();
    expect(b.state.sentTo).toEqual([]);
    expect(await b.get(id)).toMatchObject({ status: 'todo', queuedAt: expect.any(String), capGuide: true, capContinues: 1 });
    b.state.busy = false;
    await b.svc.tick();
    expect(b.state.sentTo).toHaveLength(1);
    expect(b.state.sentTo[0]!.text).toContain(CAP_CONTINUE_TEXT);
    expect(await b.get(id)).toMatchObject({ status: 'doing' });
  });
});

describe('o teto por card', () => {
  it(`passa ${TURN_CONTINUE_MAX} vezes; a seguinte é recusada com o motivo, sem mandar nada nem mudar o card`, async () => {
    const b = await club('teto');
    const id = await b.parked('Longa');
    for (let i = 1; i <= TURN_CONTINUE_MAX; i++) {
      await b.svc.continueCapped('p', id, true);
      await b.svc.tick();
      expect(await b.get(id)).toMatchObject({ status: 'doing', capContinues: i });
      await b.hit(id); // o turno estoura o limite de novo
    }
    expect(b.state.sentTo).toHaveLength(TURN_CONTINUE_MAX);
    const before = await b.get(id);
    const err = await b.svc.continueCapped('p', id, true).catch((e) => e);
    expect(err).toBeInstanceOf(TaskConflictError);
    expect((err as Error).message).toContain('limite de 2 continuações');
    expect((err as Error).message).toContain('Ignorar');
    const after = await b.get(id);
    expect(after).toMatchObject({ status: 'waiting', capContinues: TURN_CONTINUE_MAX });
    expect(after.history).toHaveLength(before.history.length);
    expect(b.state.cap).toEqual(minutes); // o aviso segue guardado: o dono ainda pode ignorar ou escrever na conversa
    await b.svc.tick();
    expect(b.state.sentTo).toHaveLength(TURN_CONTINUE_MAX);
  });

  it('o contador é por card: outro card do mesmo responsável tem as suas', async () => {
    const b = await club('por-card');
    const a = await b.parked('A');
    for (let i = 0; i < TURN_CONTINUE_MAX; i++) {
      await b.svc.continueCapped('p', a, true);
      await b.svc.tick();
      await b.hit(a);
    }
    await expect(b.svc.continueCapped('p', a, true)).rejects.toBeInstanceOf(TaskConflictError);
    const c = await b.parked('B');
    expect(await b.svc.continueCapped('p', c, true)).toMatchObject({ capContinues: 1 });
  });

  it('clique duplo: só um passa e o contador sobe uma vez', async () => {
    const b = await club('duplo');
    const id = await b.parked('Longa');
    const r = await Promise.allSettled([b.svc.continueCapped('p', id, true), b.svc.continueCapped('p', id, true)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    const lost = r.find((x) => x.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toBeInstanceOf(TaskConflictError);
    await b.svc.tick();
    expect(b.state.sentTo).toHaveLength(1);
    expect((await b.get(id)).capContinues).toBe(1);
  });
});

describe('quem aciona', () => {
  it('sem `fromBrowser`: 403 (TaskForbiddenError), antes de ler a tarefa, e nada muda', async () => {
    const b = await club('permissao');
    const id = await b.parked('Longa');
    const before = await b.get(id);
    await expect(b.svc.continueCapped('p', id, false)).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(b.svc.continueCapped('p', 'nao-existe', false)).rejects.toBeInstanceOf(TaskForbiddenError);
    expect(await b.get(id)).toEqual(before);
    await b.svc.tick();
    expect(b.state.sentTo).toEqual([]);
    expect(b.state.resets).toBe(0);
  });

  it('a rota é só da tela: fora de `STAFF_POSTS` e ligada ao `fromBrowser` do pedido', async () => {
    expect(staffMayPost('/api/projects/p/tasks/t-1/continue')).toBe(false);
    const src = await fs.readFile(path.join(__dirname, '..', 'server', 'index.ts'), 'utf8');
    expect(src).toContain('tasks/${ID}/continue$`),');
    expect(src).toContain('({ params: [id, taskId], fromBrowser }) => tasks.continueCapped(id!, taskId!, fromBrowser),');
  });

  it('tarefa que não existe: null (404)', async () => {
    const b = await club('sem-tarefa');
    expect(await b.svc.continueCapped('p', 'nao-existe', true)).toBeNull();
  });
});

describe('só vale para a tarefa parada pelo teto de minutos', () => {
  const refused = async (name: string, setup: (b: Awaited<ReturnType<typeof club>>, id: string) => Promise<void>, text: string) => {
    const b = await club(name);
    const id = await b.parked('Longa');
    await setup(b, id);
    const before = await b.get(id);
    const err = await b.svc.continueCapped('p', id, true).catch((e) => e);
    expect(err).toBeInstanceOf(TaskConflictError);
    expect((err as Error).message).toContain(text);
    expect(await b.get(id)).toEqual(before);
    await b.svc.tick();
    expect(b.state.sentTo).toEqual([]);
  };

  it('teto de ferramentas', () => refused('ferramentas', async (b) => void (b.state.cap = { kind: 'tools', limit: 80 }), 'limite de minutos'));
  it('ação cortada pelo reinício', () => refused('corte', async (b) => void (b.state.cap = { kind: 'restart', action: 'git push origin main' }), 'limite de minutos'));
  it('erro do motor', () => refused('motor', async (b) => void (b.state.cap = { kind: 'engine', why: 'auth', engine: 'claude', error: 'x' }), 'limite de minutos'));
  it('sem aviso guardado (o dono já escreveu na conversa)', () => refused('sem-aviso', async (b) => void (b.state.cap = null), 'limite de minutos'));
  it('card que não está em Aguardar', () => refused('fazendo', async (b, id) => void (await b.svc.update('p', id, { status: 'doing' }, true)), 'não está em Aguardar'));
  it('card sem conversa', async () => {
    const b = await club('sem-conversa');
    const t = (await b.svc.create('p', { acceptance: '1. ok', title: 'Nova', staffId: 'ana-1', start: false }))!;
    await b.svc.update('p', t.id, { status: 'waiting' }, true);
    b.state.cap = minutes;
    await expect(b.svc.continueCapped('p', t.id, true)).rejects.toThrow('não está em Aguardar com uma conversa');
  });
  it('card encerrado', () => refused('cancelado', async (b, id) => void (await b.svc.cancel('p', id, { by: 'user' })), 'encerrada'));
});
