import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatClosingError } from '../server/chat/manager';
import { TaskService, stuckState } from '../server/tasks';
import type { ChatSnapshot, Engine, StaffProfile } from '../shared/model';
import { BLOCK } from './support/reviewText';
import { removeTemp } from './support/tmp';

// REPROVADO sem o bloco `[BLOQUEADORES]` válido é falha de protocolo, não reprovação (t-8934b8, casos t-7ddb94 e t-cd856f): o executor não recebe nada, nenhuma rodada conta, a revisão é pedida de
// novo UMA vez por entrega em conversa NOVA com o pacote completo (a velha deixa de valer), e a segunda falha (ou a recuperação que não abre) avisa quem pediu e deixa o card em revisão, sem laço.
// Os dois caminhos: o fim do turno (`onReviewTurn`) e a varredura depois do reinício (`reapplyVerdicts`). Revisor Claude e Codex.

let root: string;
let n = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-review-protocol-'));
});
afterAll(() => removeTemp(root));

const MIN = 60_000;
const later = (min: number) => new Date(Date.now() + min * MIN);
const NO_BLOCK = 'REPROVADO\n🔴 a.ts:1 quebrou o contrato\n🟡 b.ts:2 nome ruim';
const MALFORMED = 'REPROVADO\n🔴 a.ts:1 quebrou\n[BLOQUEADORES]\nR1 | a.ts:1 | quebrou | rodar o teste';
const REJECT_OK = `REPROVADO\n🔴 a.ts:1 quebrou o contrato${BLOCK}`;

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, ...extra }) as StaffProfile;

async function club(engine: Engine) {
  const dir = path.join(root, `p${++n}`);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'ana-1': profile('ana-1', 'Ana'),
    'rev-1': profile('rev-1', 'Rui', { role: 'Revisor', engine }),
    'gio-1': profile('gio-1', 'Giovana', { role: 'Orquestradora' }),
  };
  const h = {
    sent: [] as Array<{ staffId: string; session: string; text: string; reviewOnly: boolean | undefined }>,
    sentTo: [] as Array<{ session: string; text: string }>,
    told: [] as Array<{ to: string; text: string }>,
    closed: [] as string[],
    /** O que a conversa de revisão escreveu (o `lastText` do serviço que estava de pé e o histórico que o serviço novo lê). */
    said: new Map<string, string>(),
    /** Abrir a conversa de revisão falha (a conversa de trabalho abre sempre). */
    failOpen: null as null | (() => Error),
    /** A leitura do perfil do revisor falha: o veredito já está gravado, a decisão não (o Club caiu entre as duas). */
    crash: false,
    notifyFails: false,
    k: 0,
  };
  const service = (fresh: boolean) =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => {
        if (h.crash && id === 'rev-1') throw new Error('o Club caiu');
        return people[id] ?? null;
      },
      send: async (_p, staffId, text, _force, _override, reviewOnly) => {
        if (h.failOpen && reviewOnly) throw h.failOpen();
        const session = `${staffId}-${++h.k}`;
        h.sent.push({ staffId, session, text, reviewOnly });
        return session;
      },
      sendTo: async (_p, session, _staff, text) => {
        h.sentTo.push({ session, text });
        return session;
      },
      branchFor: async () => null,
      isWorking: () => false,
      isSessionWorking: () => false,
      lastText: (session) => (fresh ? null : (h.said.get(session) ?? null)),
      snapshot: async (_p, session) => ({ sessionId: session, history: h.said.has(session) ? [{ kind: 'assistant', id: 'a1', text: h.said.get(session)!, at: null }] : [], live: null }) as unknown as ChatSnapshot,
      notify: async (_p, to, text) => {
        if (h.notifyFails) throw new Error('conversa fechada');
        h.told.push({ to, text });
      },
      hasAsk: () => false,
      answerAsk: () => false,
      awaitingLimit: async () => false,
      apiUrl: 'http://127.0.0.1:4848',
      closeIfIdle: async (session) => {
        h.closed.push(session);
        return true;
      },
      flow: { get: async () => null } as never,
    });
  const svc = service(false);
  return {
    h,
    svc,
    service,
    get: async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!,
    tick: (s: TaskService = svc, at = new Date()) => s.tick(at, 'p'),
    reviews: () => h.sent.filter((s) => s.staffId === 'rev-1' && s.reviewOnly),
    /** Os avisos de 
ão conseguiu revisar (o da entrega, Ana entregou…, também passa por 
otify). */
    alerts: () => h.told.filter((m) => /não conseguiu revisar/.test(m.text)),
    toWork: (work: string) => h.sentTo.filter((m) => m.session === work),
  };
}
type Club = Awaited<ReturnType<typeof club>>;

/** A Ana entrega (pedida pela Giovana) e a revisão abre. */
async function delivered(b: Club) {
  const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' }, 'gio-1', 'gio-s'))!;
  await b.svc.start('p', t.id);
  const work = (await b.get(t.id)).sessionId!;
  await b.svc.onTurnDone(work);
  return { id: t.id, work, review: (await b.get(t.id)).review!.sessionId };
}

/** O revisor responde `text` na conversa `session`. */
async function answer(b: Club, session: string, text: string) {
  b.h.said.set(session, text);
  await b.svc.onTurnDone(session);
}

/** O revisor responde `text`, mas o Club cai antes de decidir: o veredito fica gravado e a decisão não. */
async function answerAndCrash(b: Club, session: string, text: string) {
  b.h.said.set(session, text);
  b.h.crash = true;
  await b.svc.onTurnDone(session).catch(() => {});
  b.h.crash = false;
}

describe.each(['claude', 'codex'] as const)('revisão que não conseguiu revisar, revisor no %s', (engine) => {
  it('REPROVADO sem bloco: não vai ao executor, não conta rodada, e uma recuperação abre em conversa nova com o pacote completo', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, NO_BLOCK);

    expect(b.toWork(work)).toEqual([]);
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.rejections).toBeUndefined();
    expect(t.reworkRounds).toBeUndefined();
    expect(t.reviewRounds).toBe(1);
    expect(t.history.some((e) => /^reprovada por /.test(e.note ?? ''))).toBe(false);
    // Conversa nova, só leitura, com o pedido inteiro e o motivo concreto no topo; a velha foi fechada.
    expect(b.reviews()).toHaveLength(2);
    const again = b.reviews()[1]!;
    expect(again).toMatchObject({ reviewOnly: true });
    expect(again.session).not.toBe(review);
    expect(again.text).toMatch(/^\[Revisão da tarefa "Tela"\]\n\nAtenção: esta revisão é pedida de novo porque a resposta anterior não trouxe o bloco de bloqueadores\./);
    expect(again.text).toContain('R1 | arquivo:linha | o problema, em uma frase | como provar');
    expect(again.text).toContain('Mostrar o card');
    expect(again.text).toContain('Sem erro no console');
    expect(t.review).toMatchObject({ sessionId: again.session, reasked: true });
    expect(t.review!.verdict).toBeUndefined();
    expect(b.h.closed).toEqual([review]);
    expect(b.alerts()).toEqual([]); // ainda não é falha da entrega: só a repetição avisa
  });

  it('o bloco malformado é o mesmo caso, com o aviso do parser como motivo', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, MALFORMED);
    expect(b.toWork(work)).toEqual([]);
    expect(await b.get(id)).toMatchObject({ status: 'review', review: { reasked: true } });
    expect(b.reviews()[1]!.text).toContain('a resposta anterior trouxe o bloco de bloqueadores malformado: bloco de bloqueadores sem abertura ou sem fechamento');
  });

  it('a conversa nova decide como sempre: APROVADO leva a pronto; REPROVADO com bloco válido reprova (uma rodada) e manda o ajuste', async () => {
    const ok = await club(engine);
    const a = await delivered(ok);
    await answer(ok, a.review, NO_BLOCK);
    const second = (await ok.get(a.id)).review!.sessionId;
    await answer(ok, second, 'APROVADO\n🟢 a.ts:2 nome');
    expect(await ok.get(a.id)).toMatchObject({ status: 'done', reviewRounds: 1, review: { sessionId: second, verdict: 'approved' } });
    expect((await ok.get(a.id)).reworkRounds).toBeUndefined();

    const bad = await club(engine);
    const c = await delivered(bad);
    await answer(bad, c.review, NO_BLOCK);
    const next = (await bad.get(c.id)).review!.sessionId;
    await answer(bad, next, REJECT_OK);
    expect(await bad.get(c.id)).toMatchObject({ status: 'doing', reworkRounds: 1, reviewRounds: 1 });
    expect((await bad.get(c.id)).rejections).toHaveLength(1);
    expect(bad.toWork(c.work).at(-1)!.text).toContain('R1 · a.ts:1');
    expect(bad.alerts()).toEqual([]);
  });

  it('segunda falha na mesma entrega: avisa quem pediu, o card fica em revisão (parada para o dono), nada ao executor e nenhum laço', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, NO_BLOCK);
    const second = (await b.get(id)).review!.sessionId;
    await answer(b, second, NO_BLOCK);

    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.rejections).toBeUndefined();
    expect(t.reworkRounds).toBeUndefined();
    expect(t.reviewRounds).toBe(1);
    expect(t.review).toMatchObject({ sessionId: second, verdict: null, reasked: true, protocolFail: expect.stringContaining('não trouxe o bloco de bloqueadores') });
    expect(b.toWork(work)).toEqual([]);
    expect(b.reviews()).toHaveLength(2); // nenhuma conversa nova
    expect(stuckState(t)).toMatchObject({ humanAction: 'review', selfHeals: false, reason: expect.stringContaining('a revisão não conseguiu revisar') });
    // Quem pediu (Giovana) recebe o aviso, uma vez, na conversa em que pediu.
    expect(b.alerts()).toHaveLength(1);
    expect(b.alerts()[0]!.to).toBe('gio-1');
    expect(b.alerts()[0]!.text).toContain('não conseguiu revisar');
    expect(b.alerts()[0]!.text).toContain('Nada foi devolvido ao executor e nenhuma rodada foi contada');

    // O turno repetido, a varredura e o tempo passando não repetem aviso, recuperação nem reprovação.
    await b.svc.onTurnDone(second);
    await b.tick(b.svc, later(5));
    await b.tick(b.service(true), later(40));
    await b.tick(b.svc, later(90));
    expect(b.alerts()).toHaveLength(1);
    expect(b.reviews()).toHaveLength(2);
    expect(b.toWork(work)).toEqual([]);
    const end = await b.get(id);
    expect(end.status).toBe('review');
    expect(end.rejections).toBeUndefined();
    expect(end.review).toMatchObject({ verdict: null, protocolFail: expect.any(String) });
  });

  it('o aviso que não chega a quem pediu fica numa nota, sem fila de retry', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    await answer(b, review, NO_BLOCK);
    b.h.notifyFails = true;
    await answer(b, (await b.get(id)).review!.sessionId, NO_BLOCK);
    const t = await b.get(id);
    expect(t.review!.protocolFail).toBeDefined();
    expect(t.history.at(-1)?.note).toContain('o aviso da revisão que não conseguiu revisar não chegou a quem pediu');
    await b.tick(b.svc, later(5));
    expect(b.alerts()).toEqual([]);
  });

  it('resposta atrasada da conversa antiga é ignorada: nem APROVADO nem REPROVADO dela decidem depois da recuperação', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, NO_BLOCK);
    const second = (await b.get(id)).review!.sessionId;
    expect(second).not.toBe(review);

    await answer(b, review, 'APROVADO\n🟢 a.ts:2 nome'); // a velha ainda fala
    await answer(b, review, REJECT_OK);
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', review: { sessionId: second } });
    expect(t.review!.verdict).toBeUndefined();
    expect(t.history.some((e) => /^(aprovada|reprovada) por /.test(e.note ?? ''))).toBe(false);
    expect(t.rejections).toBeUndefined();
    expect(b.toWork(work)).toEqual([]);
    // Só a conversa nova decide.
    await answer(b, second, 'APROVADO');
    expect((await b.get(id)).status).toBe('done');
  });

  it('callback duplicado, e o turno junto com a varredura: uma recuperação só', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    b.h.said.set(review, NO_BLOCK);
    await Promise.all([b.svc.onTurnDone(review), b.svc.onTurnDone(review), b.tick()]);
    await b.svc.onTurnDone(review);
    expect(b.reviews()).toHaveLength(2);
    expect((await b.get(id)).review).toMatchObject({ sessionId: b.reviews()[1]!.session, reasked: true });
    expect(b.alerts()).toEqual([]);
  });

  it('o reinício entre gravar o veredito e decidir (reapplyVerdicts): a mesma recuperação, uma vez, e nada ao executor', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answerAndCrash(b, review, NO_BLOCK);
    expect(await b.get(id)).toMatchObject({ status: 'review', review: { sessionId: review, verdict: 'rejected' } });
    expect(b.reviews()).toHaveLength(1);

    const boot = b.service(true); // sem a memória do turno: só o histórico da conversa e o card
    await b.tick(boot);
    let t = await b.get(id);
    expect(b.reviews()).toHaveLength(2);
    expect(t).toMatchObject({ status: 'review', review: { sessionId: b.reviews()[1]!.session, reasked: true }, reviewRounds: 1 });
    expect(t.rejections).toBeUndefined();
    expect(t.reworkRounds).toBeUndefined();
    expect(b.toWork(work)).toEqual([]);
    await b.tick(boot);
    await b.tick(b.svc);
    expect(b.reviews()).toHaveLength(2);

    // A resposta atrasada da conversa velha, depois do reinício, também não decide.
    await answer(b, review, 'APROVADO');
    expect((await b.get(id)).status).toBe('review');

    // A recuperação responde sem bloco e o Club cai de novo: a varredura dá o aviso, uma vez, e o card fica em revisão.
    const second = t.review!.sessionId;
    await answerAndCrash(b, second, MALFORMED);
    const boot2 = b.service(true);
    await b.tick(boot2);
    await b.tick(boot2);
    t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', review: { sessionId: second, verdict: null, protocolFail: expect.any(String) } });
    expect(b.reviews()).toHaveLength(2);
    expect(b.toWork(work)).toEqual([]);
    expect(t.rejections).toBeUndefined();
    expect(b.alerts()).toHaveLength(1);
    expect(stuckState(t)).toMatchObject({ humanAction: 'review' });
  });

  it('o reinício com REPROVADO de bloco válido segue como hoje (reprova e manda o ajuste)', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answerAndCrash(b, review, REJECT_OK);
    await b.tick(b.service(true));
    expect(await b.get(id)).toMatchObject({ status: 'doing', reworkRounds: 1 });
    expect(b.toWork(work).filter((m) => /reprovou/.test(m.text))).toHaveLength(1);
    expect(b.reviews()).toHaveLength(1);
  });

  it('falha ao abrir a conversa nova: avisa quem pediu e o card fica em revisão, sem tentar de novo a cada rodada', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    b.h.failOpen = () => new Error('limite de consumo');
    await answer(b, review, NO_BLOCK);

    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', review: { sessionId: review, verdict: null, protocolFail: expect.stringContaining('limite de consumo') } });
    expect(t.rejections).toBeUndefined();
    expect(t.reworkRounds).toBeUndefined();
    expect(t.reviewRounds).toBe(1);
    expect(b.toWork(work)).toEqual([]);
    expect(stuckState(t)).toMatchObject({ humanAction: 'review' });
    expect(b.alerts()).toHaveLength(1);
    b.h.failOpen = null;
    await b.tick(b.svc, later(5));
    await b.tick(b.service(true), later(60));
    expect(b.reviews()).toHaveLength(1);
    expect(b.alerts()).toHaveLength(1);
  });

  it('o Club reiniciando ao abrir a conversa nova não grava nada: a varredura refaz quando voltar', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    b.h.failOpen = () => new ChatClosingError();
    await answer(b, review, NO_BLOCK);
    expect(await b.get(id)).toMatchObject({ status: 'review', review: { sessionId: review, verdict: 'rejected' } });
    expect(b.alerts()).toEqual([]);
    expect(b.toWork(work)).toEqual([]);

    b.h.failOpen = null;
    await b.tick(b.service(true));
    expect(b.reviews()).toHaveLength(2);
    expect(await b.get(id)).toMatchObject({ status: 'review', review: { sessionId: b.reviews()[1]!.session, reasked: true } });
  });

  it('a entrega que mudou durante a recuperação não gera aviso nem ajuste (a revisão não vale mais)', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    b.h.failOpen = () => new Error('limite de consumo');
    // A tarefa sai de "revisão" (você respondeu na conversa de trabalho) antes de a recuperação gravar.
    await b.svc.onSent(work);
    await answer(b, review, NO_BLOCK);
    expect((await b.get(id)).status).toBe('doing');
    expect(b.alerts()).toEqual([]);
    expect((await b.get(id)).rejections).toBeUndefined();
  });

  it('a reprovação do dono pela tela não passa por aqui: é mensagem na conversa de trabalho (`onSent`) e não abre revisão nova', async () => {
    const b = await club(engine);
    const { id, work } = await delivered(b);
    expect(b.reviews()).toHaveLength(1);
    await b.svc.onSent(work); // "reprovar" na tela = ajuste escrito na conversa da tarefa
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.review!.reasked).toBeUndefined();
    expect(t.rejections).toBeUndefined();
    expect(b.reviews()).toHaveLength(1);
    expect(b.alerts()).toEqual([]);
  });
});
