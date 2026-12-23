import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskService } from '../server/tasks';
import type { Engine, StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// Toda reprovação fica na linha do tempo (t-4ce360): `Task.rejections` guarda cada revisão que respondeu REPROVADO com o bloco de 🔴 válido, também a do ajuste guardado (executor ocupado),
// a de uma revisão que já não é a do card (outra foi pedida à mesma entrega) e a do revisor que não é o marcado; as duas da mesma entrega chegam ao executor, e a resposta dele vale para as duas.
// `Task.review.deliveryAt` diz a que entrega a revisão se refere.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-rejlog-'));
});
afterAll(() => removeTemp(root));

const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
const RUI = ['REPROVADO', '', '🔴 a.ts:1 quebra com lista vazia', '', block('R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug')].join('\n');
const GIO = ['REPROVADO', '', '🔴 print:1 sem print da tela', '', block('R1 | prints | sem print da tela | o caminho do print no relato | bug')].join('\n');

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, ...extra }) as StaffProfile;

async function club(dirName: string, reviewerEngine: Engine) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'ana-1': profile('ana-1', 'Ana'),
    'rev-1': profile('rev-1', 'Rui', { role: 'Revisor', engine: reviewerEngine }),
    'gio-1': profile('gio-1', 'Giovana', { role: 'Orquestradora' }),
  };
  const h = {
    sent: [] as Array<{ staffId: string; session: string; text: string; reviewOnly: boolean | undefined }>,
    sentTo: [] as Array<{ session: string; text: string }>,
    said: new Map<string, string>(),
    working: new Set<string>(),
    n: 0,
  };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, _force, _override, reviewOnly) => {
      const session = `${staffId}-${++h.n}`;
      h.sent.push({ staffId, session, text, reviewOnly });
      return session;
    },
    sendTo: async (_p, session, _staff, text) => {
      h.sentTo.push({ session, text });
      return session;
    },
    branchFor: async () => null,
    isWorking: (_p, _s, except) => {
      const skip = typeof except === 'string' ? [except] : [...(except ?? [])];
      return [...h.working].some((s) => !skip.includes(s));
    },
    isSessionWorking: () => false,
    lastText: (session) => h.said.get(session) ?? null,
    notify: async () => {},
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
  });
  return { h, svc, engine: reviewerEngine, get: async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)! };
}
type Club = Awaited<ReturnType<typeof club>>;

async function begin(b: Club) {
  const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
  await b.svc.start('p', t.id);
  return { id: t.id, work: (await b.get(t.id)).sessionId! };
}

/** A Ana termina o turno; a revisão automática do Rui abre (a conversa dele). */
async function deliver(b: Club, id: string, work: string, said: string) {
  b.h.said.set(work, said);
  await b.svc.onTurnDone(work);
  return (await b.get(id)).review!.sessionId;
}

/** O revisor responde: no Claude o vigia chama `onTurnDone`; no Codex, o fim de turno (`onIdle`). */
async function answer(b: Club, session: string, staffId: string, text: string) {
  b.h.said.set(session, text);
  if (staffId === 'rev-1' && b.engine === 'codex') await b.svc.onIdle(session, 'p', staffId, 'turn', 'codex');
  else await b.svc.onTurnDone(session);
}

const toAna = (b: Club, work: string) => b.h.sentTo.filter((m) => m.session === work).map((m) => m.text);

describe.each(['claude', 'codex'] as const)('toda reprovação fica no histórico do card, revisor no %s', (engine) => {
  it('a entrega e a revisão dizem a que entrega se referem (`deliveryAt`), a cada rodada', async () => {
    const b = await club(`entrega-${engine}`, engine);
    const { id, work } = await begin(b);
    const first = await deliver(b, id, work, 'Fiz a tela.');
    let t = await b.get(id);
    expect(t.review!.deliveryAt).toBe(t.delivery!.at);
    expect(t.sessions!.find((s) => s.id === first)!.deliveryAt).toBe(t.delivery!.at);
    const firstDelivery = t.delivery!.at;

    await answer(b, first, 'rev-1', RUI);
    t = await b.get(id);
    expect(t.status).toBe('doing');
    // Enquanto o executor ajusta, a entrega de agora é a mesma e a revisão vale para ela; ao entregar de novo, a revisão nova leva a entrega nova.
    await new Promise((r) => setTimeout(r, 5));
    const second = await deliver(b, id, work, 'R1: feito.');
    t = await b.get(id);
    expect(t.delivery!.at).not.toBe(firstDelivery);
    expect(t.review).toMatchObject({ sessionId: second, deliveryAt: t.delivery!.at });
    expect(t.sessions!.find((s) => s.id === first)!.deliveryAt).toBe(firstDelivery); // a conversa antiga guarda a dela
  });

  it('ajuste guardado (executor ocupado): a reprovação já está em `rejections`, com a tarefa em revisão', async () => {
    const b = await club(`guardada-${engine}`, engine);
    const { id, work } = await begin(b);
    const review = await deliver(b, id, work, 'Fiz a tela.');
    b.h.working.add('outra-conversa-da-ana');
    await answer(b, review, 'rev-1', RUI);
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.held).toHaveLength(1);
    expect(t.rejections).toEqual([expect.objectContaining({ round: 1, deliveryAt: t.delivery!.at, reviewer: { staffId: 'rev-1', name: 'Rui', sessionId: review }, block: 'ok' })]);
    expect(t.history.some((h) => h.note === 'reprovada por Rui')).toBe(true);
  });

  it('revisão sobreposta por outra na mesma entrega: o REPROVADO dela é gravado e chega ao executor, junto com o da revisão do card', async () => {
    const b = await club(`sobreposta-${engine}`, engine);
    const { id, work } = await begin(b);
    const rui = await deliver(b, id, work, 'Fiz a tela.');
    const deliveryAt = (await b.get(id)).delivery!.at;
    // A Giovana pede a revisão dela à mesma entrega, antes de o Rui responder: `Task.review` passa a ser a dela, e a do Rui segue viva.
    await b.svc.requestReview('p', id, 'gio-1', true);
    const gio = (await b.get(id)).review!.sessionId;
    expect(gio).not.toBe(rui);

    await answer(b, rui, 'rev-1', RUI); // a conversa que já não é a do card responde
    let t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections).toEqual([expect.objectContaining({ round: 1, deliveryAt, overlapped: true, reviewer: { staffId: 'rev-1', name: 'Rui', sessionId: rui } })]);
    expect(toAna(b, work)).toHaveLength(1);
    expect(toAna(b, work)[0]).toContain('Rui reprovou a entrega (reprovação 1)');
    expect(toAna(b, work)[0]).toContain('- [ ] R1 · a.ts:1 — quebra com lista vazia');
    expect(t.history.some((h) => /^reprovada por /.test(h.note ?? ''))).toBe(false); // não é a decisão da revisão do card

    await answer(b, gio, 'gio-1', GIO); // a do card responde, com a Ana já em "fazendo": é a segunda reprovação da entrega
    t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections!.map((r) => [r.round, r.reviewer.name, r.deliveryAt])).toEqual([
      [1, 'Rui', deliveryAt],
      [2, 'Giovana', deliveryAt],
    ]);
    const msgs = toAna(b, work);
    expect(msgs).toHaveLength(2); // a Ana recebe as duas, sem descartar a primeira
    expect(msgs[1]).toContain('Giovana reprovou a entrega (reprovação 2)');
    expect(msgs[1]).toContain('- [ ] R1 · prints — sem print da tela');
    expect(msgs[1]).toContain('Esta entrega foi reprovada também por Rui');
    expect(msgs[0]).not.toContain('reprovada também'); // a primeira saiu quando era a única

    // O turno repetido da conversa que já reprovou não grava de novo.
    await answer(b, rui, 'rev-1', RUI);
    expect((await b.get(id)).rejections).toHaveLength(2);
    expect(toAna(b, work)).toHaveLength(2);

    // O parecer do executor, ao entregar de novo, vale para as duas reprovações.
    await new Promise((r) => setTimeout(r, 5));
    await deliver(b, id, work, 'Rui R1: feito.\nGiovana R1: feito.');
    t = await b.get(id);
    expect(t.rejections!.map((r) => r.reply?.text)).toEqual(['Rui R1: feito.\nGiovana R1: feito.', 'Rui R1: feito.\nGiovana R1: feito.']);
  });

  it('revisor que não é o marcado no card: o REPROVADO dele também é gravado e vai ao executor; a aprovação dele segue sem decidir', async () => {
    const b = await club(`nao-marcado-${engine}`, engine);
    const { id, work } = await begin(b);
    const rui = await deliver(b, id, work, 'Fiz a tela.');
    await b.svc.requestReview('p', id, 'gio-1', true); // pedida à mão: `reviewerId` segue sendo o Rui
    const gio = (await b.get(id)).review!.sessionId;
    expect((await b.get(id)).reviewerId).toBe('rev-1');
    await answer(b, gio, 'gio-1', 'APROVADO\n\n🟢 tudo certo');
    expect((await b.get(id)).status).toBe('review'); // quem aprova é o marcado: sem mudança

    const c = await club(`nao-marcado-rej-${engine}`, engine);
    const w = await begin(c);
    await deliver(c, w.id, w.work, 'Fiz a tela.');
    await c.svc.requestReview('p', w.id, 'gio-1', true);
    const g = (await c.get(w.id)).review!.sessionId;
    await answer(c, g, 'gio-1', GIO);
    const t = await c.get(w.id);
    expect(t.status).toBe('doing');
    expect(t.rejections).toEqual([expect.objectContaining({ round: 1, reviewer: expect.objectContaining({ staffId: 'gio-1', name: 'Giovana', sessionId: g }) })]);
    expect(toAna(c, w.work)[0]).toContain('Giovana reprovou a entrega (reprovação 1)');
    void rui;
  });

  it('resposta de revisão de uma entrega já refeita não grava nada (é do passado)', async () => {
    const b = await club(`passado-${engine}`, engine);
    const { id, work } = await begin(b);
    const old = await deliver(b, id, work, 'Fiz a tela.');
    await b.svc.requestReview('p', id, 'gio-1', true);
    await answer(b, (await b.get(id)).review!.sessionId, 'gio-1', GIO); // entrega 1 reprovada pela Giovana
    expect((await b.get(id)).rejections).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 5));
    await deliver(b, id, work, 'R1: feito.'); // entrega 2
    const before = toAna(b, work).length;
    await answer(b, old, 'rev-1', RUI); // a conversa velha do Rui, da entrega 1, responde só agora
    const t = await b.get(id);
    expect(t.rejections).toHaveLength(1);
    expect(toAna(b, work)).toHaveLength(before);
  });

  it('resposta sem bloco de 🔴 de revisão que já não é a do card não é reprovação (nada gravado nem mandado)', async () => {
    const b = await club(`sem-bloco-${engine}`, engine);
    const { id, work } = await begin(b);
    const rui = await deliver(b, id, work, 'Fiz a tela.');
    await b.svc.requestReview('p', id, 'gio-1', true);
    await answer(b, rui, 'rev-1', 'REPROVADO\n🔴 a.ts:1 quebrou');
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.rejections).toBeUndefined();
    expect(toAna(b, work)).toEqual([]);
  });

  it('reprovação em paralelo guardada (executor ocupado): a aprovação da revisão do card não fecha a tarefa nem descarta o ajuste', async () => {
    const b = await club(`guardada-paralela-${engine}`, engine);
    const { id, work } = await begin(b);
    await deliver(b, id, work, 'Fiz a tela.');
    await b.svc.requestReview('p', id, 'gio-1', true);
    const gio = (await b.get(id)).review!.sessionId;
    await b.svc.requestReview('p', id, 'rev-1', true); // o marcado volta a ser a revisão do card; a da Giovana segue viva, em paralelo
    const rui = (await b.get(id)).review!.sessionId;
    expect(rui).not.toBe(gio);

    b.h.working.add('outra-conversa-da-ana');
    await answer(b, gio, 'gio-1', GIO);
    let t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.held).toHaveLength(1);
    expect(t.rejections).toEqual([expect.objectContaining({ overlapped: true, reviewer: expect.objectContaining({ name: 'Giovana' }) })]);

    await answer(b, rui, 'rev-1', 'APROVADO\n\n🟢 tudo certo');
    t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.held).toHaveLength(1);
    expect(t.history.some((h) => h.note?.startsWith('aprovação de Rui recusada: Giovana também reprovou esta entrega'))).toBe(true);
  });
});
