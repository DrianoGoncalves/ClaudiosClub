import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readTasks, TaskError, TaskService } from '../server/tasks';
import { AUTO_REVIEW_ROUNDS, type Engine, type StaffProfile, type Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// O dono leva o card de Revisão para A fazer pela tela (t-c9aa21): o motivo (opcional) vai ao histórico e à retomada, que leva também os 🔴 abertos da última reprovação, o estado que travava o card e o
// aviso de que o código da entrega já está na branch/worktree. Card no limite de revisões: as rodadas voltam a `AUTO_REVIEW_ROUNDS - 1` e a volta conta como reabertura (a próxima entrega é revisada).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-reviewback-'));
});
afterAll(() => removeTemp(root));

const person = (id: string, name: string, over: Partial<StaffProfile> = {}) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [], reportsTo: [], projectId: 'p', ...over }) as unknown as StaffProfile;
const R1 = 'R1 | a.ts:1 | quebrou o export | rode o teste do export | bug';
const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
const REASON = 'cubra o caso de arquivo vazio e não mexa no export antigo';

/** Ana (o motor do `engine`) faz, Rui revisa, Gio pede os cards. `lost`: conversas que o motor perdeu. */
async function board(dirName: string, engine: Engine = 'claude') {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'gio-1': person('gio-1', 'Gio', { role: 'Orquestrador' }),
    'ana-1': person('ana-1', 'Ana', { reportsTo: ['gio-1'], engine }),
    'rev-1': person('rev-1', 'Rui', { role: 'Revisor' }),
  };
  const h = { sent: [] as Array<{ staffId: string; session: string; text: string }>, to: [] as Array<{ session: string; text: string }>, said: new Map<string, string>(), n: 0, lost: new Set<string>() };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text) => {
      const session = `${staffId}-${++h.n}`;
      h.sent.push({ staffId, session, text });
      return session;
    },
    sendTo: async (_p, session, _staffId, text) => {
      h.to.push({ session, text });
      return session;
    },
    branchFor: async () => null,
    isWorking: () => false,
    isSessionWorking: () => false,
    lastText: (session) => h.said.get(session) ?? null,
    notify: async () => {},
    sessionLost: async (session) => h.lost.has(session),
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
  });
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  const reviews = () => h.sent.filter((s) => s.staffId === 'rev-1');
  const rejectAndRedeliver = async (id: string, work: string) => {
    const review = (await get(id)).review!.sessionId;
    h.said.set(review, `REPROVADO\n🔴 a.ts:1 quebrou o export\n${block(R1)}`);
    await svc.onTurnDone(review);
    await svc.onTurnDone(work);
  };
  /** O card entregue com o Rui revisando, `rejections` vezes reprovado (a entrega mais recente está em revisão, sem veredito). `rounds` 0: sem revisor. */
  const delivered = async (title: string, rejections: number, reviewer = true) => {
    const t = (await svc.create('p', { title, description: `desc de ${title}`, acceptance: `critério de ${title}`, staffId: 'ana-1', ...(reviewer && { reviewerId: 'rev-1' }) }, 'gio-1', 'c-gio-1'))!;
    await svc.start('p', t.id);
    const work = (await get(t.id)).sessionId!;
    await svc.onTurnDone(work);
    for (let i = 0; i < rejections; i++) await rejectAndRedeliver(t.id, work);
    return { id: t.id, work };
  };
  /** Edita o card direto no arquivo (o que o fluxo normal não deixa montar). */
  const edit = async (id: string, fn: (t: Record<string, any>) => void) => {
    const file = path.join(dir, '.myco', 'tasks.json');
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    fn(all.find((x) => x.id === id)!);
    await fs.writeFile(file, JSON.stringify(all));
  };
  const disk = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  return { dir, svc, h, get, disk, edit, reviews, delivered, rejectAndRedeliver };
}

/** O trecho da retomada que a volta de Revisão acrescenta (do aviso do usuário até o fim dele), igual em todos os caminhos. */
const backBlock = (text: string): string => text.match(/O usuário levou o card[\s\S]*?não refaça\.(?:\n\nAs revisões automáticas[^\n]*)?/)?.[0] ?? '';

describe.each<[string, Engine]>([
  ['Claude', 'claude'],
  ['Codex', 'codex'],
])('review → A fazer pelo dono (%s)', (_name, engine) => {
  it('com motivo, no limite: o motivo vai ao histórico e à retomada, com os 🔴, o estado que travava e o aviso da branch; as rodadas voltam e a próxima entrega é revisada', async () => {
    const b = await board(`limite-${engine}`, engine);
    const { id, work } = await b.delivered('Relatório', AUTO_REVIEW_ROUNDS);
    expect(await b.get(id)).toMatchObject({ status: 'review', reviewRounds: AUTO_REVIEW_ROUNDS, capWait: { to: 'manager' } });
    const reviewsBefore = b.reviews().length;

    const out = await b.svc.update('p', id, { status: 'todo', reason: REASON }, true);
    expect(out).toMatchObject({ status: 'todo', reviewRounds: AUTO_REVIEW_ROUNDS - 1, capReopens: 1, sessionId: work });
    expect(out!.capWait).toBeUndefined();
    expect(out!.history.at(-1)!.note).toContain(`motivo: ${REASON}`);
    expect(out!.history.at(-1)!.note).toContain(`rodadas de revisão a ${AUTO_REVIEW_ROUNDS - 1}/${AUTO_REVIEW_ROUNDS} (reabertura 1)`);
    expect(out!.returned).toMatchObject({ reason: REASON, roundsReset: true, items: [{ id: 'R1', where: 'a.ts:1', problem: 'quebrou o export' }] });

    const toBefore = b.h.to.length;
    await b.svc.tick();
    const msg = b.h.to.slice(toBefore).at(-1)!;
    expect(msg.session).toBe(work);
    expect(msg.text).toContain('retome-a nesta conversa');
    expect(msg.text).toContain(`“${REASON}”`);
    expect(msg.text).toContain('R1 · a.ts:1 — quebrou o export');
    expect(msg.text).toContain('O que segurava o card em Revisão: limite de revisões automáticas atingido');
    expect(msg.text).toContain('O código da entrega já está na branch');
    expect(msg.text).toContain('não refaça');
    expect(await b.get(id)).toMatchObject({ status: 'doing', sessionId: work });
    expect((await b.get(id)).returned).toBeUndefined();

    // A próxima entrega recebe a revisão automática (a 4ª do Rui), e não cai direto no limite.
    await b.svc.onTurnDone(work);
    expect(b.reviews()).toHaveLength(reviewsBefore + 1);
    const again = await b.get(id);
    expect(again).toMatchObject({ status: 'review', reviewRounds: AUTO_REVIEW_ROUNDS, capReopens: 1 });
    expect(again.capWait).toBeUndefined();
  });

  it('sem motivo: a retomada diz que não houve, e os itens 2 e 3 valem do mesmo jeito', async () => {
    const b = await board(`sem-motivo-${engine}`, engine);
    const { id } = await b.delivered('Relatório', AUTO_REVIEW_ROUNDS);
    const out = await b.svc.update('p', id, { status: 'todo' }, true);
    expect(out).toMatchObject({ status: 'todo', reviewRounds: AUTO_REVIEW_ROUNDS - 1, capReopens: 1 });
    expect(out!.returned!.reason).toBeUndefined();
    expect(out!.history.at(-1)!.note).not.toContain('motivo:');
    const toBefore = b.h.to.length;
    await b.svc.tick();
    const text = b.h.to.slice(toBefore).at(-1)!.text;
    expect(text).toContain('sem dizer o motivo');
    expect(text).toContain('R1 · a.ts:1 — quebrou o export');
    expect(text).not.toContain('com este motivo');
  });

  it('sem reprovação nenhuma: não inventa itens, e as rodadas (abaixo do limite) ficam como estão', async () => {
    const b = await board(`sem-reprovacao-${engine}`, engine);
    const { id } = await b.delivered('Relatório', 0);
    const out = await b.svc.update('p', id, { status: 'todo', reason: REASON }, true);
    expect(out!.returned).toMatchObject({ reason: REASON, items: [] });
    expect(out!.reviewRounds).toBe(1);
    expect(out!.capReopens).toBeUndefined();
    expect(out!.returned!.roundsReset).toBeUndefined();
    const toBefore = b.h.to.length;
    await b.svc.tick();
    const text = b.h.to.slice(toBefore).at(-1)!.text;
    expect(text).toContain(`“${REASON}”`);
    expect(text).not.toContain('🔴');
    expect(text).not.toContain('As revisões automáticas estavam no limite');
    expect(text).toContain('não refaça');
  });

  it('conversa perdida (replaceLost): o mesmo trecho vai no contexto da conversa nova, e a nova leva o card a fazendo', async () => {
    const b = await board(`perdida-${engine}`, engine);
    const { id, work } = await b.delivered('Relatório', AUTO_REVIEW_ROUNDS);
    // O caminho da conversa existente, para comparar o trecho.
    const b2 = await board(`perdida-ref-${engine}`, engine);
    const ref = await b2.delivered('Relatório', AUTO_REVIEW_ROUNDS);
    await b2.svc.update('p', ref.id, { status: 'todo', reason: REASON }, true);
    await b2.svc.tick();
    const plain = backBlock(b2.h.to.at(-1)!.text);
    expect(plain).toContain(REASON);

    b.h.lost.add(work);
    await b.svc.update('p', id, { status: 'todo', reason: REASON }, true);
    const sentBefore = b.h.sent.length;
    const toBefore = b.h.to.length;
    await b.svc.tick();
    expect(b.h.to).toHaveLength(toBefore); // não retomou a conversa que se perdeu
    const fresh = b.h.sent.slice(sentBefore).find((s) => s.staffId === 'ana-1')!;
    expect(fresh).toBeTruthy();
    expect(fresh.text).toContain('se perdeu');
    expect(backBlock(fresh.text)).toBe(plain);
    expect(await b.get(id)).toMatchObject({ status: 'doing', sessionId: fresh.session });
  });
});

describe('os 🔴 abertos', () => {
  it('reprovado e reentregue (revisão em curso): o item da última reprovação segue aberto, sem estado de parada', async () => {
    const b = await board('aberto');
    const { id } = await b.delivered('Relatório', 1);
    const out = await b.svc.update('p', id, { status: 'todo', reason: REASON }, true);
    expect(out!.returned).toMatchObject({ items: [{ id: 'R1' }] });
    expect(out!.returned!.blocked).toBeUndefined();
    expect(out!.reviewRounds).toBe(2);
  });

  it('a entrega vigente aprovada: a reprovação já foi resolvida, e nenhum item volta', async () => {
    const b = await board('aprovada');
    const { id } = await b.delivered('Relatório', 1);
    await b.edit(id, (t) => {
      t.review.verdict = 'approved';
    });
    const out = await b.svc.update('p', id, { status: 'todo', reason: REASON }, true);
    expect(out!.returned!.items).toEqual([]);
  });

  it('item que o revisor retirou na contestação não volta; o outro volta', async () => {
    const b = await board('retirado');
    const { id } = await b.delivered('Relatório', 1);
    await b.edit(id, (t) => {
      const last = t.rejections.at(-1);
      last.blockers.push({ id: 'R2', where: 'b.ts:2', problem: 'sem teste', proof: 'rode', severity: 'blocker' });
      last.contested = { at: new Date().toISOString(), items: [{ id: 'R1', where: 'a.ts:1', problem: 'quebrou o export', answer: 'ok', decision: 'withdraw' }] };
    });
    const out = await b.svc.update('p', id, { status: 'todo' }, true);
    expect(out!.returned!.items.map((i) => i.id)).toEqual(['R2']);
  });
});

describe('o limite conta a volta', () => {
  it('rodadas no limite sem o `capWait` (limite antigo): voltam a AUTO_REVIEW_ROUNDS - 1 e contam a reabertura', async () => {
    const b = await board('limite-legado');
    const { id } = await b.delivered('Relatório', AUTO_REVIEW_ROUNDS);
    await b.edit(id, (t) => {
      delete t.capWait;
      t.capReopens = 2;
    });
    const out = await b.svc.update('p', id, { status: 'todo' }, true);
    expect(out).toMatchObject({ reviewRounds: AUTO_REVIEW_ROUNDS - 1, capReopens: 3 });
  });

  it('quem não é o dono (API) leva a coluna sem motivo nem mudança de rodadas', async () => {
    const b = await board('api');
    const { id } = await b.delivered('Relatório', AUTO_REVIEW_ROUNDS);
    const out = await b.svc.update('p', id, { status: 'todo' });
    expect(out).toMatchObject({ status: 'todo', reviewRounds: AUTO_REVIEW_ROUNDS });
    expect(out!.returned).toBeUndefined();
    expect(out!.capReopens).toBeUndefined();
  });
});

describe('o motivo só vale na volta de Revisão pelo dono', () => {
  it('fora dela, 400 com a explicação, e nada é gravado', async () => {
    const b = await board('recusa');
    const { id } = await b.delivered('Relatório', 1);
    const before = await b.disk(id);
    await expect(b.svc.update('p', id, { status: 'todo', reason: REASON })).rejects.toBeInstanceOf(TaskError); // sem ser o dono
    await expect(b.svc.update('p', id, { status: 'doing', reason: REASON }, true)).rejects.toThrow(/só vale ao levar o card de Revisão para A fazer/);
    await expect(b.svc.update('p', id, { reason: REASON }, true)).rejects.toBeInstanceOf(TaskError);
    expect(await b.disk(id)).toEqual(before);
  });

  it('texto longo demais é recusado; vazio vale como sem motivo; o campo não vira dado do card', async () => {
    const b = await board('limite-texto');
    const { id } = await b.delivered('Relatório', 1);
    await expect(b.svc.update('p', id, { status: 'todo', reason: 'x'.repeat(1001) }, true)).rejects.toThrow(/motivo longo demais/);
    expect((await b.get(id)).status).toBe('review');
    const out = (await b.svc.update('p', id, { status: 'todo', reason: '   ' }, true)) as Task & { reason?: unknown };
    expect(out.status).toBe('todo');
    expect(out.returned!.reason).toBeUndefined();
    expect(out.reason).toBeUndefined();
  });

  it('o card sai de "a fazer" por outro caminho: o `returned` não fica para trás', async () => {
    const b = await board('sai');
    const { id } = await b.delivered('Relatório', 1);
    await b.svc.update('p', id, { status: 'todo', reason: REASON }, true);
    expect((await b.get(id)).returned).toBeTruthy();
    const out = await b.svc.update('p', id, { status: 'review' }, true);
    expect(out!.returned).toBeUndefined();
  });
});
