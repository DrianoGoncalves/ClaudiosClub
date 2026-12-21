import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../server/callers';
import { ESCALATE_AFTER_MS, REASK_AFTER_MS, REVIEW_WAIT_MS } from '../server/retryPolicy';
import { REVIEWER_FORWARDS_MAX } from '../server/reviewerWait';
import { TaskConflictError, TaskError, TaskForbiddenError, TaskService, ownAlerts, stuckState } from '../server/tasks';
import type { EngineOverride, StaffProfile, Task, TurnCapHit } from '../shared/model';
import { removeTemp } from './support/tmp';

// Revisor sem resposta no prazo (t-1ff57a, parte 2): a dúvida ao revisor e a revisão sem veredito vão a QUEM PEDIU a tarefa, que só ENCAMINHA (devolve ao revisor, pede a outro ou passa ao usuário), não
// responde nem aprova no lugar dele e não tira o 🔴; passado o prazo dele, vão ao usuário. Sem ciclo quando quem pediu é o revisor, o responsável ou o usuário.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-rwait-'));
});
afterAll(() => removeTemp(root));

const MIN = 60_000;
const later = (min: number) => new Date(Date.now() + min * MIN);
const FIFTY = ESCALATE_AFTER_MS / MIN + 1; // um minuto além do prazo de 30 min

const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
const R1 = 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug';
const R2 = 'R2 | b.ts:2 | sem teste | existir tests/b.test.ts verde | bug';
const REJECT = ['REPROVADO', '', '🔴 a.ts:1 quebra com lista vazia', '', '🔴 b.ts:2 sem teste', '', block(R1, R2)].join('\n');
const DOUBT = 'DÚVIDA: R2 — o pedido manda não mexer em b.ts, mas o 🔴 pede teste lá. Qual vale?';

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, ...extra }) as StaffProfile;
const caller = (staffId: string, sessionId: string) => ({ staffId, projectId: 'p', sessionId, engine: 'claude' as const, sandbox: false }) satisfies Caller;

interface Sent {
  staffId: string;
  session: string;
  text: string;
  override?: EngineOverride;
}

async function club(dirName: string, o: { notify?: 'ok' | 'absent' | 'fails'; requested?: boolean } = {}) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'ana-1': profile('ana-1', 'Ana'),
    'rev-1': profile('rev-1', 'Rui', { role: 'Revisor' }),
    'rev-2': profile('rev-2', 'Rita', { role: 'Revisora' }),
    'gio-1': profile('gio-1', 'Giovana', { role: 'Orquestradora' }),
    'bia-1': profile('bia-1', 'Bia'),
  };
  const h = {
    sent: [] as Sent[],
    sentTo: [] as Array<{ session: string; text: string }>,
    said: new Map<string, string>(),
    notified: [] as Array<{ staffId: string; text: string; session: string | null }>,
    caps: new Map<string, TurnCapHit>(),
    stopped: [] as string[],
    failNotify: false,
    failClaude: 0,
    n: 0,
  };
  const make = () =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text, _force, override) => {
        if (override && h.failClaude > 0) {
          h.failClaude--;
          throw new Error('limite de consumo do Claude');
        }
        const session = `${staffId}-${++h.n}`;
        h.sent.push({ staffId, session, text, ...(override && { override }) });
        return session;
      },
      sendTo: async (_p, session, _staff, text) => {
        h.sentTo.push({ session, text });
        return session;
      },
      branchFor: async () => null,
      isWorking: () => false,
      isSessionWorking: () => false,
      lastText: (session) => h.said.get(session) ?? null,
      ...(o.notify !== 'absent' && {
        notify: async (_p: string, staffId: string, text: string, session?: string | null) => {
          if (o.notify === 'fails' && h.failNotify) throw new Error('conversa fechando');
          h.notified.push({ staffId, text, session: session ?? null });
        },
      }),
      hasAsk: () => false,
      answerAsk: () => false,
      awaitingLimit: async () => false,
      turnCap: (session) => h.caps.get(session) ?? null,
      settleRetry: async () => {},
      interruptSession: (session) => void h.stopped.push(session),
      apiUrl: 'http://127.0.0.1:4848',
      sandboxApiUrl: 'http://127.0.0.2:4848',
      codexOn: async () => true,
    });
  const b = {
    h,
    people,
    svc: make(),
    restart() {
      b.svc = make();
    },
    get: async (id: string) => (await b.svc.list('p'))!.find((t) => t.id === id)!,
    asked: () => h.notified.filter((n) => /não respondeu à dúvida|não deu o veredito/.test(n.text)),
  };
  return b;
}
type Club = Awaited<ReturnType<typeof club>>;

const doubtsTo = (b: Club, staffId = 'rev-1') => b.h.sent.filter((s) => s.staffId === staffId && /^\[Dúvida/.test(s.text));
const reviewsTo = (b: Club, staffId = 'rev-1') => b.h.sent.filter((s) => s.staffId === staffId && /^\[Revisão/.test(s.text));

/** A Ana entrega, o Rui reprova (R1, R2) e a Ana volta a trabalhar e pergunta sobre o R2: a dúvida chega ao Rui. `by`: quem pediu a tarefa (padrão a Giovana; 'owner': o dono). */
async function doubted(b: Club, by: 'gio-1' | 'ana-1' | 'owner' = 'gio-1') {
  const input = { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' };
  const t = (by === 'owner' ? await b.svc.create('p', input) : await b.svc.create('p', input, by, `${by}-s`))!;
  await b.svc.start('p', t.id);
  const work = (await b.get(t.id)).sessionId!;
  b.h.said.set(work, 'Fiz a tela.');
  await b.svc.onTurnDone(work);
  const review = (await b.get(t.id)).review!.sessionId;
  b.h.said.set(review, REJECT);
  await b.svc.onTurnDone(review);
  b.h.said.set(work, DOUBT);
  await b.svc.onTurnDone(work);
  const q = (await b.get(t.id)).question!;
  return { id: t.id, work, q, doubt: q.managerSession! };
}

/** A tarefa pedida pela Giovana, entregue e com a revisão aberta no Rui (que não responde). */
async function inReview(b: Club, by: 'gio-1' | 'owner' = 'gio-1', reviewerId = 'rev-1') {
  const input = { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId };
  const t = (by === 'owner' ? await b.svc.create('p', input) : await b.svc.create('p', input, by, `${by}-s`))!;
  await b.svc.start('p', t.id);
  const work = (await b.get(t.id)).sessionId!;
  b.h.said.set(work, 'Fiz a tela.');
  await b.svc.onTurnDone(work);
  return { id: t.id, work, review: (await b.get(t.id)).review!.sessionId };
}

/** O Rui não responde à revisão: o tick o marca (conversa parada), o re-pede e, passado o prazo do re-pedido, a espera abre. */
async function silent(b: Club) {
  await b.svc.tick(later(3)); // a conversa parada e sem resposta: marca a hora de re-pedir
  await b.svc.tick(later(3 + REASK_AFTER_MS / MIN + 1)); // re-pede (uma vez)
  await b.svc.tick(later(3 + REASK_AFTER_MS / MIN + 1 + REVIEW_WAIT_MS / MIN + 1)); // sem veredito além do prazo
}
const SILENT_AT = 3 + REASK_AFTER_MS / MIN + 1 + REVIEW_WAIT_MS / MIN + 1;

describe('dúvida ao revisor sem resposta: vai a quem pediu, não ao usuário', () => {
  it('passado o prazo a espera abre com quem pediu (o aviso só encaminha, com a reprovação valendo), a dúvida segue aberta e não vira item do usuário; sem encaminhamento no prazo dele, vai ao usuário uma vez só', async () => {
    const b = await club('duvida-prazo');
    const { id, q } = await doubted(b);
    await b.svc.tick(later(FIFTY));

    let t = await b.get(id);
    expect(t.question).toMatchObject({ id: q.id, status: 'open', to: 'reviewer' }); // não escalou ao usuário
    expect(t.reviewerWait).toMatchObject({ kind: 'doubt', to: 'manager', questionId: q.id });
    expect(t.reviewerWait!.deliveredAt).toBeDefined();
    expect(b.asked()).toHaveLength(1);
    const msg = b.asked()[0]!;
    expect(msg).toMatchObject({ staffId: 'gio-1', session: 'gio-1-s' }); // na conversa em que ela pediu
    expect(msg.text).toContain('Rui não respondeu à dúvida de Ana');
    expect(msg.text).toContain('não responde a dúvida, não aprova nem tira o 🔴');
    expect(msg.text).toMatch(/reviewer-forward/);
    expect(msg.text).toContain('o pedido manda não mexer em b.ts'); // a dúvida, entre cercas (dado de funcionário)
    expect(ownAlerts([t]).map((a) => a.task.id)).toEqual([]); // sem item na caixa do dono enquanto é dela
    expect(t.history.map((h) => h.note ?? '').some((n) => n.startsWith('dúvida ao revisor sem resposta: sem resposta do revisor'))).toBe(true);
    expect(stuckState(t)).toMatchObject({ humanAction: 'decide', reason: expect.stringContaining('espera quem pediu encaminhar') });

    // Antes do prazo DELA (30 min da entrega do aviso), nada muda; passado, vai ao dono (a dúvida escala como sempre).
    await b.svc.tick(later(20));
    expect((await b.get(id)).question!.status).toBe('open');
    await b.svc.tick(later(FIFTY));
    t = await b.get(id);
    expect(t.question).toMatchObject({ status: 'escalated' });
    expect(t.reviewerWait).toMatchObject({ to: 'owner' }); // a marca: não abre de novo
    expect(ownAlerts([t]).map((a) => a.state.humanAction)).toEqual(['answer']);
    await b.svc.tick(later(FIFTY + 40));
    expect(b.asked()).toHaveLength(1);
  });

  it('quem pediu NÃO responde no lugar do revisor nem derruba o 🔴: a resposta dela leva 403 e a reprovação segue valendo', async () => {
    const b = await club('duvida-nao-responde');
    const { id, q } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    await expect(b.svc.answerQuestion('p', id, caller('gio-1', 'gio-1-s'), { questionId: q.id, text: 'Pode.' })).rejects.toBeInstanceOf(TaskForbiddenError);
    const t = await b.get(id);
    expect(t.question!.status).toBe('open');
    expect(t.status).toBe('doing');
    expect(t.rejections).toHaveLength(1);
    expect(t.rejections![0]!.blockers.map((x) => x.id)).toEqual(['R1', 'R2']);
  });

  it('quem pediu a tarefa não se indica como revisor (`other` com o próprio id): 400, na dúvida e na revisão, sem mudar reviewerId nem question.reviewerId', async () => {
    const b = await club('other-quem-pediu-duvida');
    const { id, q } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    const before = await b.get(id);
    await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'gio-1' })).rejects.toThrow(/quem pediu a tarefa não pode ser o revisor/);
    await expect(b.svc.forwardReviewer('p', id, null, true, { action: 'other', reviewerId: 'gio-1' })).rejects.toBeInstanceOf(TaskError); // nem pelo usuário
    const after = await b.get(id);
    expect(after.question).toMatchObject({ id: q.id, reviewerId: 'rev-1', managerSession: before.question!.managerSession });
    expect(after.reviewerWait).toMatchObject({ to: 'manager' }); // a espera segue aberta
    expect(doubtsTo(b, 'gio-1')).toEqual([]);
    expect(after.reviewerForwards).toBeUndefined();

    const c = await club('other-quem-pediu-revisao');
    const r = await inReview(c);
    await silent(c);
    const open = (await c.get(r.id)).review!.sessionId; // a conversa de agora (o re-pedido do veredito abre conversa nova, ver `silent`)
    await expect(c.svc.forwardReviewer('p', r.id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'gio-1' })).rejects.toThrow(/quem pediu a tarefa não pode ser o revisor/);
    const t = await c.get(r.id);
    expect(t).toMatchObject({ reviewerId: 'rev-1', review: { staffId: 'rev-1', sessionId: open }, reviewerWait: { to: 'manager' } });
    expect(reviewsTo(c, 'gio-1')).toEqual([]);
  });

  it('o revisor que responde (mesmo tarde) fecha a espera: a dúvida é respondida uma vez e a espera sai', async () => {
    const b = await club('duvida-tardia');
    const { id, work, q, doubt } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    expect((await b.get(id)).reviewerWait).toBeDefined();
    await b.svc.answerQuestion('p', id, caller('rev-1', doubt), { questionId: q.id, text: 'Retiro o R2.' });
    const t = await b.get(id);
    expect(t.question!.status).toBe('answered');
    expect(t.reviewerWait).toBeUndefined();
    expect(b.h.sentTo.filter((m) => m.session === work && /^Resposta/.test(m.text))).toHaveLength(1);
    await b.svc.tick(later(FIFTY + FIFTY));
    expect((await b.get(id)).question!.status).toBe('answered'); // nada escala depois
  });

  it('encaminhar `again`: a MESMA dúvida volta ao mesmo revisor numa conversa nova, a antiga não vale (403), o prazo recomeça e a espera sai', async () => {
    const b = await club('duvida-again');
    const { id, q, doubt } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    const out = await b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'again' });
    expect(out!.reviewerWait).toBeUndefined();
    expect(out).toMatchObject({ reviewerForwards: 1, question: { id: q.id, status: 'open', reviewerId: 'rev-1', resentAt: expect.any(String) } });
    expect(doubtsTo(b)).toHaveLength(2);
    const fresh = doubtsTo(b)[1]!;
    expect(out!.question!.managerSession).toBe(fresh.session);
    expect(out!.questionCount).toBe(1); // a mesma dúvida
    expect(b.h.stopped).toContain(doubt);
    await expect(b.svc.answerQuestion('p', id, caller('rev-1', doubt), { questionId: q.id, text: 'Tarde.' })).rejects.toThrow(/responda pela conversa em que a dúvida chegou/);

    // O prazo recomeça da devolução: dentro dele nada escala, e o revisor responde pela conversa nova.
    await b.svc.tick(later(20));
    expect((await b.get(id)).reviewerWait).toBeUndefined();
    await b.svc.answerQuestion('p', id, caller('rev-1', fresh.session), { questionId: q.id, text: 'Retiro o R2.' });
    expect((await b.get(id)).question!.status).toBe('answered');
  });

  it('encaminhar `other`: a dúvida passa a outro revisor, que a responde; o antigo não responde mais', async () => {
    const b = await club('duvida-other');
    const { id, q, doubt } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    const out = await b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'rev-2' });
    expect(out!.question).toMatchObject({ id: q.id, reviewerId: 'rev-2', status: 'open' });
    expect(doubtsTo(b, 'rev-2')).toHaveLength(1);
    await expect(b.svc.answerQuestion('p', id, caller('rev-1', doubt), { questionId: q.id, text: 'Tarde.' })).rejects.toBeInstanceOf(TaskForbiddenError);
    const session = out!.question!.managerSession!;
    await expect(b.svc.answerQuestion('p', id, caller('rev-1', session), { questionId: q.id, text: 'Eu?' })).rejects.toBeInstanceOf(TaskForbiddenError);
    await b.svc.answerQuestion('p', id, caller('rev-2', session), { questionId: q.id, text: 'Vale o pedido.' });
    expect((await b.get(id)).question!.status).toBe('answered');
  });

  it('encaminhar `escalate`: a dúvida passa ao usuário na hora; depois disso quem pediu leva 403 e só o usuário decide', async () => {
    const b = await club('duvida-escalate');
    const { id, q } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    const out = await b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'escalate', reason: 'o usuário decide' });
    expect(out!.question).toMatchObject({ status: 'escalated' });
    expect(out!.reviewerWait).toMatchObject({ to: 'owner' });
    expect(out!.history.at(-1)!.note).toContain('foi para você (Giovana: o usuário decide)');
    await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'again' })).rejects.toBeInstanceOf(TaskForbiddenError);
    await b.svc.answerQuestion('p', id, null, { questionId: q.id, text: 'Mantenha o R2.' }, true);
    expect((await b.get(id)).question!.status).toBe('answered');
  });

  it('quem pode encaminhar: só quem pediu (com o token da conversa de agora) ou o usuário; o responsável, o revisor e os outros levam 403, e sem espera aberta é 409', async () => {
    const b = await club('duvida-quem');
    const { id } = await doubted(b);
    // Sem a espera aberta (dentro do prazo): 409 para quem pediu.
    await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'again' })).rejects.toBeInstanceOf(TaskConflictError);
    await b.svc.tick(later(FIFTY));
    for (const who of ['ana-1', 'rev-1', 'bia-1']) await expect(b.svc.forwardReviewer('p', id, caller(who, `${who}-s`), false, { action: 'again' }), who).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(b.svc.forwardReviewer('p', id, null, false, { action: 'again' })).rejects.toBeInstanceOf(TaskForbiddenError); // sem token e sem ser o usuário
    await expect(b.svc.forwardReviewer('p', id, { ...caller('gio-1', 'x'), projectId: 'outro' }, false, { action: 'again' })).rejects.toBeInstanceOf(TaskForbiddenError);
    // Corpo inválido: 400 (TaskError), sem mudar nada.
    for (const bad of [{}, { action: 'responder' }, { action: 'other' }, { action: 'other', reviewerId: '../x' }, { action: 'again', x: 1 }]) await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, bad), JSON.stringify(bad)).rejects.toBeInstanceOf(TaskError);
    await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'ana-1' })).rejects.toThrow(/outro funcionário/); // o responsável
    await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'rev-1' })).rejects.toThrow(/já é o revisor/);
    await expect(b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'nao-existe' })).rejects.toThrow(/não encontrado/);
    expect((await b.get(id)).reviewerWait).toMatchObject({ to: 'manager' });
    // O usuário, pela tela, encaminha.
    const out = await b.svc.forwardReviewer('p', id, null, true, { action: 'again' });
    expect(out!.reviewerWait).toBeUndefined();
    expect(out!.history.at(-1)!.note).toContain('o usuário devolveu a dúvida a Rui');
  });

  it('sem ciclo: pedida pelo usuário, ou por quem é o responsável, ou sem como avisar, ou com o teto de encaminhamentos: vai direto ao usuário, como sempre', async () => {
    const a = await club('duvida-dono');
    const d1 = await doubted(a, 'owner');
    await a.svc.tick(later(FIFTY));
    expect((await a.get(d1.id)).question!.status).toBe('escalated');
    expect((await a.get(d1.id)).reviewerWait).toBeUndefined();

    const w = await club('duvida-quem-pediu-e-o-responsavel');
    const d2 = await doubted(w, 'ana-1'); // quem pediu é quem faz: não encaminha a si mesma
    await w.svc.tick(later(FIFTY));
    expect((await w.get(d2.id)).question!.status).toBe('escalated');
    expect(w.asked()).toHaveLength(0);

    const c = await club('duvida-sem-notify', { notify: 'absent' });
    const d3 = await doubted(c);
    await c.svc.tick(later(FIFTY));
    expect((await c.get(d3.id)).question!.status).toBe('escalated');

    // O teto: a espera aberta e encaminhada `REVIEWER_FORWARDS_MAX` vezes; a seguinte vai ao usuário.
    const e = await club('duvida-teto');
    const d4 = await doubted(e);
    for (let i = 0; i < REVIEWER_FORWARDS_MAX; i++) {
      await e.svc.tick(later(FIFTY * (i + 1) * 2));
      await e.svc.forwardReviewer('p', d4.id, caller('gio-1', 'gio-1-s'), false, { action: 'again' });
    }
    expect((await e.get(d4.id)).reviewerForwards).toBe(REVIEWER_FORWARDS_MAX);
    await e.svc.tick(later(FIFTY * (REVIEWER_FORWARDS_MAX + 1) * 2));
    expect((await e.get(d4.id)).question!.status).toBe('escalated');
    expect(e.asked()).toHaveLength(REVIEWER_FORWARDS_MAX);
  });

  it('o aviso a quem pediu que falha: tenta de novo com backoff e, esgotado o retry, vai ao usuário', async () => {
    const b = await club('duvida-aviso-falha', { notify: 'fails' });
    b.h.failNotify = true;
    const { id } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    let t = await b.get(id);
    expect(t.reviewerWait).toMatchObject({ to: 'manager', notifyRetry: expect.objectContaining({ attempts: 1 }) });
    expect(b.asked()).toHaveLength(0);
    await b.svc.tick(later(FIFTY + 5));
    await b.svc.tick(later(FIFTY + ESCALATE_AFTER_MS / MIN + 2));
    t = await b.get(id);
    expect(t.question!.status).toBe('escalated');
    expect(t.history.map((h) => h.note ?? '').some((n) => /dúvida ao revisor sem resposta: foi para você \(o aviso a quem pediu não chegou/.test(n))).toBe(true);
  });

  it('reinício com a espera aberta: segue do estado gravado (o prazo dela conta da entrega do aviso, que não repete); cancelada, nada escala e o encaminhamento dá 409', async () => {
    const b = await club('duvida-reinicio');
    const { id } = await doubted(b);
    await b.svc.tick(later(FIFTY));
    b.restart();
    await b.svc.tick(later(10));
    expect(b.asked()).toHaveLength(1);
    expect((await b.get(id)).question!.status).toBe('open');
    await b.svc.tick(later(FIFTY));
    expect((await b.get(id)).question!.status).toBe('escalated');

    const c = await club('duvida-cancelada');
    const d = await doubted(c);
    await c.svc.tick(later(FIFTY));
    await c.svc.cancel('p', d.id, { by: 'user', reason: 'não precisa mais' });
    await expect(c.svc.forwardReviewer('p', d.id, caller('gio-1', 'gio-1-s'), false, { action: 'again' })).rejects.toBeInstanceOf(TaskConflictError);
    await c.svc.tick(later(FIFTY));
    expect((await c.get(d.id)).status).toBe('cancelled');
    expect((await c.get(d.id)).question!.status).not.toBe('escalated');
  });
});

describe('revisão sem veredito: vai a quem pediu, não ao usuário', () => {
  it('re-pedido o veredito e passado o prazo, a espera abre com quem pediu (sem item do usuário); sem encaminhamento no prazo dela, o aviso de sempre (item do usuário) e uma vez só', async () => {
    const b = await club('revisao-prazo');
    const { id } = await inReview(b);
    await silent(b);
    let t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', reviewerWait: { kind: 'review', to: 'manager', sessionId: t.review!.sessionId } });
    expect(b.asked()).toHaveLength(1);
    expect(b.asked()[0]!.text).toContain('Rui não deu o veredito da revisão');
    expect(b.asked()[0]!.text).toContain('A reprovação vale até um veredito válido');
    expect(ownAlerts([t], later(SILENT_AT).getTime()).map((a) => a.task.id)).toEqual([]);

    await b.svc.tick(later(SILENT_AT + FIFTY + 1));
    t = await b.get(id);
    expect(t.reviewerWait).toMatchObject({ to: 'owner' });
    expect(ownAlerts([t], later(SILENT_AT + FIFTY).getTime()).map((a) => a.state.reason)).toEqual(['a revisão automática ficou sem veredito']); // o aviso de sempre, ao usuário
    await b.svc.tick(later(SILENT_AT + 2 * FIFTY + 20));
    expect(b.asked()).toHaveLength(1);
  });

  it('encaminhar `again`: a revisão é pedida de novo ao mesmo revisor (conversa nova), a antiga não vale e o veredito da nova move a tarefa', async () => {
    const b = await club('revisao-again');
    const { id } = await inReview(b);
    await silent(b);
    const open = (await b.get(id)).review!.sessionId; // a conversa sem veredito de agora (o re-pedido abre conversa nova)
    const before = reviewsTo(b).length;
    const out = await b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'again' });
    expect(reviewsTo(b)).toHaveLength(before + 1);
    const fresh = reviewsTo(b).at(-1)!;
    expect(fresh.session).not.toBe(open);
    expect(out).toMatchObject({ status: 'review', reviewerForwards: 1, review: { staffId: 'rev-1', sessionId: fresh.session } });
    expect(out!.reviewerWait).toBeUndefined();
    expect(b.h.stopped).toContain(open);
    b.h.said.set(open, 'REPROVADO\n\n🔴 a.ts:1 tarde');
    await b.svc.onTurnDone(open);
    expect((await b.get(id)).status).toBe('review'); // a conversa antiga não decide
    b.h.said.set(fresh.session, 'APROVADO\n\nTudo certo.');
    await b.svc.onTurnDone(fresh.session);
    expect((await b.get(id)).review!.verdict).toBe('approved');
  });

  it('encaminhar `other`: outro revisor revisa a entrega e passa a ser o revisor da tarefa; quem pediu não aprova (o veredito é dele)', async () => {
    const b = await club('revisao-other');
    const { id } = await inReview(b);
    await silent(b);
    const out = await b.svc.forwardReviewer('p', id, caller('gio-1', 'gio-1-s'), false, { action: 'other', reviewerId: 'rev-2' });
    expect(out).toMatchObject({ status: 'review', reviewerId: 'rev-2', review: { staffId: 'rev-2' } });
    expect(reviewsTo(b, 'rev-2')).toHaveLength(1);
    expect(out!.review!.verdict).toBeUndefined();
    expect(out!.reviewerWait).toBeUndefined();
  });

  it('o veredito do revisor, mesmo tardio, fecha a espera: nada escala depois', async () => {
    const b = await club('revisao-tardia');
    const { id } = await inReview(b);
    await silent(b);
    expect((await b.get(id)).reviewerWait).toBeDefined();
    const review = (await b.get(id)).review!.sessionId; // a conversa sem veredito de agora (o re-pedido abre conversa nova)
    b.h.said.set(review,'REPROVADO\n\n🔴 a.ts:1 quebra com lista vazia\n\n' + block(R1));
    await b.svc.onTurnDone(review);
    await b.svc.tick(later(SILENT_AT + FIFTY * 2));
    const t = await b.get(id);
    expect(t.reviewerWait).toBeUndefined();
    expect(t.status).toBe('doing'); // reprovada pelo revisor, como sempre
    expect(b.asked()).toHaveLength(1);
  });

  it('sem ciclo: pedida pelo usuário, ou por quem é o próprio revisor, vai direto ao aviso do usuário (sem a espera)', async () => {
    const a = await club('revisao-dono');
    const d1 = await inReview(a, 'owner');
    await silent(a);
    const t1 = await a.get(d1.id);
    expect(t1.reviewerWait).toBeUndefined();
    expect(ownAlerts([t1], later(SILENT_AT).getTime()).map((x) => x.state.reason)).toEqual(['a revisão automática ficou sem veredito']);

    const b = await club('revisao-revisor-e-quem-pediu');
    const d2 = await inReview(b, 'gio-1', 'gio-1'); // quem pediu revisa a própria entrega pedida
    await silent(b);
    expect((await b.get(d2.id)).reviewerWait).toBeUndefined();
    expect(b.asked()).toHaveLength(0);
  });

  it('o Claude que não abre a conversa do revisor do Codex por 30 min: a revisão vai a quem pediu com o motivo (não espera o re-pedido)', async () => {
    const b = await club('revisao-claude-fora');
    b.people['rev-1'] = profile('rev-1', 'Rui', { role: 'Revisor', engine: 'codex', model: 'gpt-6-sol' });
    const { id, review } = await inReview(b);
    b.h.failClaude = 99;
    b.h.caps.set(review, { kind: 'retry', why: 'exhausted', attempts: 1, error: 'o processo caiu sem aviso' });
    await b.svc.onIdle(review, 'p', 'rev-1', 'turn', 'codex');
    expect((await b.get(id)).review!.drop).toBeDefined();
    await b.svc.tick(later(FIFTY));
    const t = await b.get(id);
    expect(t.reviewerWait).toMatchObject({ kind: 'review', to: 'manager' });
    expect(t.reviewerWait!.why).toContain('o Claude não abriu a conversa do revisor em 30 min');
    expect(b.asked()).toHaveLength(1);
  });
});
