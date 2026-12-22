import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ESCALATE_AFTER_MS, REASK_AFTER_MS, REVIEW_WAIT_MS } from '../server/retryPolicy';
import { TaskService } from '../server/tasks';
import type { EngineOverride, StaffProfile, TurnCapHit } from '../shared/model';
import { removeTemp } from './support/tmp';

// Revisor do Codex que cai (t-1ff57a, parte 1): a dúvida ao revisor e o pedido de revisão cuja conversa no Codex caiu com a retomada esgotada passam, UMA vez e na hora, ao MESMO revisor no Claude
// (mesma ficha, só leitura, o mesmo pedido e o mesmo commit). O card registra o motor efetivo e o motivo; a conversa antiga não responde mais; reinício, duplicidade e cancelamento não duplicam.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-drop-'));
});
afterAll(() => removeTemp(root));

const MIN = 60_000;
const later = (min: number) => new Date(Date.now() + min * MIN);
const API = { claude: 'http://127.0.0.1:4848', codex: 'http://127.0.0.2:4848' } as const;
const EXHAUSTED: TurnCapHit = { kind: 'retry', why: 'exhausted', attempts: 1, error: 'o processo caiu sem aviso' };
const CUT: TurnCapHit = { kind: 'retry', why: 'cut', action: 'git push', error: 'o processo caiu sem aviso' };

const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
const R1 = 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug';
const R2 = 'R2 | b.ts:2 | sem teste | existir tests/b.test.ts verde | bug';
const REJECT = ['REPROVADO', '', '🔴 a.ts:1 quebra com lista vazia', '', '🔴 b.ts:2 sem teste', '', block(R1, R2)].join('\n');
const DOUBT = 'DÚVIDA: R2 — o pedido manda não mexer em b.ts, mas o 🔴 pede teste lá. Qual vale?';

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, ...extra }) as StaffProfile;

interface Sent {
  staffId: string;
  session: string;
  text: string;
  override?: EngineOverride;
  reviewOnly?: boolean;
}

async function club(dirName: string, o: { reviewer?: Partial<StaffProfile> } = {}) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'ana-1': profile('ana-1', 'Ana'),
    'rev-1': profile('rev-1', 'Rui', { role: 'Revisor', engine: 'codex', model: 'gpt-6-sol', ...o.reviewer }),
    'gio-1': profile('gio-1', 'Giovana', { role: 'Orquestradora' }),
  };
  const h = {
    sent: [] as Sent[],
    sentTo: [] as Array<{ session: string; text: string }>,
    said: new Map<string, string>(),
    /** O motivo da parada de cada conversa (o que o manager guarda ao esgotar a retomada). */
    caps: new Map<string, TurnCapHit>(),
    overrides: [] as Array<[string, EngineOverride]>,
    stopped: [] as string[],
    /** A próxima conversa que abrir com o override do Claude falha (consumo do Claude, conversa fechando). */
    failClaude: 0,
    n: 0,
  };
  const make = () =>
    new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId, text, _force, override, reviewOnly) => {
        if (override && h.failClaude > 0) {
          h.failClaude--;
          throw new Error('limite de consumo do Claude');
        }
        const session = `${staffId}-${++h.n}`;
        h.sent.push({ staffId, session, text, ...(override && { override }), ...(reviewOnly !== undefined && { reviewOnly }) });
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
      notify: async () => {},
      hasAsk: () => false,
      answerAsk: () => false,
      awaitingLimit: async () => false,
      turnCap: (session) => h.caps.get(session) ?? null,
      settleRetry: async () => {},
      interruptSession: (session) => void h.stopped.push(session),
      setOverride: (session, override) => void h.overrides.push([session, override]),
      apiUrl: API.claude,
      sandboxApiUrl: API.codex,
      codexOn: async () => true,
    });
  const b = {
    h,
    people,
    svc: make(),
    /** O Club reiniciou: outro serviço sobre as mesmas tarefas em disco, sem nada da memória do anterior. */
    restart() {
      b.svc = make();
    },
    get: async (id: string) => (await b.svc.list('p'))!.find((t) => t.id === id)!,
    /** A conversa `session` do Rui no Codex caiu e a retomada se esgotou: o fim do turno chega ao Club. */
    async dies(session: string, cap: TurnCapHit = EXHAUSTED) {
      h.caps.set(session, cap);
      await b.svc.onIdle(session, 'p', 'rev-1', 'turn', 'codex');
    },
  };
  return b;
}
type Club = Awaited<ReturnType<typeof club>>;

/** O texto sem o código sorteado das cercas de dado não confiável. */
const fenced = (text: string) => text.replace(/\b[0-9a-f]{16}\b/g, 'CODE');
const reviewsTo = (b: Club) => b.h.sent.filter((s) => s.staffId === 'rev-1' && /^\[Revisão/.test(s.text));
const doubtsTo = (b: Club) => b.h.sent.filter((s) => s.staffId === 'rev-1' && /^\[Dúvida/.test(s.text));

/** A Ana entrega e o Rui (Codex) revisa: a revisão automática abre na conversa dele. */
async function delivered(b: Club, requested = true) {
  const input = { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' };
  const t = (requested ? await b.svc.create('p', input, 'gio-1', 'gio-s') : await b.svc.create('p', input))!;
  await b.svc.start('p', t.id);
  const work = (await b.get(t.id)).sessionId!;
  b.h.said.set(work, 'Fiz a tela.');
  await b.svc.onTurnDone(work);
  return { id: t.id, work, review: (await b.get(t.id)).review!.sessionId };
}

/** O Rui reprova (R1, R2) e a Ana volta a trabalhar e tem uma DÚVIDA sobre o R2: ela chega ao Rui numa conversa só para responder. */
async function doubted(b: Club) {
  const d = await delivered(b);
  b.h.said.set(d.review, REJECT);
  await b.svc.onTurnDone(d.review);
  b.h.said.set(d.work, DOUBT);
  await b.svc.onTurnDone(d.work);
  const q = (await b.get(d.id)).question!;
  return { ...d, q, doubt: q.managerSession! };
}

describe('dúvida ao revisor do Codex cuja conversa caiu: passa ao mesmo revisor no Claude', () => {
  it('retomada esgotada: UMA conversa nova do Rui no Claude (só leitura), a mesma dúvida, a API do Claude, o motor e o motivo no card', async () => {
    const b = await club('duvida');
    const { id, q, doubt } = await doubted(b);
    expect(doubtsTo(b)).toHaveLength(1);
    expect(doubtsTo(b)[0]!.override).toBeUndefined(); // a primeira, no Codex (motor da ficha)
    expect(doubtsTo(b)[0]!.text).toContain(`POST ${API.codex}/api/projects/p/tasks/${id}/answer`); // a sandbox do Codex

    await b.dies(doubt);

    const sent = doubtsTo(b);
    expect(sent).toHaveLength(2);
    const again = sent[1]!;
    expect(again.staffId).toBe('rev-1'); // o mesmo revisor
    expect(again.override).toEqual({ engine: 'claude', model: '' });
    expect(again.reviewOnly).toBe(true); // só leitura
    expect(again.text).toContain(`POST ${API.claude}/api/projects/p/tasks/${id}/answer`); // o endereço do motor efetivo, não o da sandbox
    expect(again.text).not.toContain(API.codex);
    expect(fenced(again.text).replace(API.claude, 'X')).toBe(fenced(sent[0]!.text).replace(API.codex, 'X')); // a mesma dúvida e os mesmos 🔴

    const t = await b.get(id);
    expect(t.question).toMatchObject({ id: q.id, status: 'open', to: 'reviewer', managerSession: again.session, ranOn: { engine: 'claude', why: 'codex-dropped', fromSession: doubt, sha: null } });
    expect(t.question!.pending).toBeUndefined();
    expect(t.questionCount).toBe(1); // a mesma dúvida: a troca não gasta outra
    expect(t.sessions!.find((s) => s.id === again.session)).toMatchObject({ role: 'question', staffId: 'rev-1', engine: 'claude' });
    expect(t.history.map((h) => h.note ?? '')).toContain('dúvida ao revisor passada a Rui no Claude (a conversa dele no Codex caiu e a retomada se esgotou)');
    expect(b.h.stopped).toContain(doubt); // a antiga é parada
  });

  it('o revisor responde pela conversa nova e a Ana recebe a resposta uma vez; a conversa antiga, mesmo respondendo depois, leva 403 e não reabre nada', async () => {
    const b = await club('duvida-resposta');
    const { id, work, q, doubt } = await doubted(b);
    await b.dies(doubt);
    const now = (await b.get(id)).question!;

    // Resposta tardia da conversa que caiu: não vale (a dúvida já está na conversa do Claude).
    await expect(b.svc.answerQuestion('p', id, { staffId: 'rev-1', sessionId: doubt }, { questionId: q.id, text: 'Tarde demais.' })).rejects.toThrow(/responda pela conversa em que a dúvida chegou/);
    expect((await b.get(id)).question!.status).toBe('open');
    expect(b.h.sentTo.filter((m) => m.session === work && /^Resposta/.test(m.text))).toEqual([]);

    await b.svc.answerQuestion('p', id, { staffId: 'rev-1', sessionId: now.managerSession! }, { questionId: q.id, text: 'Vale o pedido: retiro o R2.' });
    expect(b.h.sentTo.filter((m) => m.session === work && /^Resposta/.test(m.text)).map((m) => m.text)).toEqual(['Resposta de Rui à sua dúvida: Vale o pedido: retiro o R2.']);
    expect((await b.get(id)).question).toMatchObject({ status: 'answered', answeredBy: 'manager' });

    // E a resposta tardia da antiga, depois de respondida, segue sem efeito (nem duplica a resposta).
    await expect(b.svc.answerQuestion('p', id, { staffId: 'rev-1', sessionId: doubt }, { questionId: q.id, text: 'De novo.' })).rejects.toThrow();
    expect(b.h.sentTo.filter((m) => m.session === work && /^Resposta/.test(m.text))).toHaveLength(1);
  });

  it('duplicidade: o fim de turno repetido, a saída do processo e o tick não abrem uma segunda conversa nem uma segunda troca', async () => {
    const b = await club('duvida-duplicada');
    const { id, doubt } = await doubted(b);
    await Promise.all([b.dies(doubt), b.dies(doubt)]);
    await b.svc.onIdle(doubt, 'p', 'rev-1', 'exit', 'codex');
    await b.svc.tick(later(5));
    await b.svc.tick(later(10));
    expect(doubtsTo(b)).toHaveLength(2);
    expect((await b.get(id)).history.filter((h) => h.note?.startsWith('dúvida ao revisor passada a Rui no Claude'))).toHaveLength(1);
  });

  it('UMA troca só: a conversa nova do Claude que também cai não passa a dúvida (nem a revisão) a uma terceira conversa', async () => {
    const b = await club('duas-vezes');
    const { id, doubt } = await doubted(b);
    await b.dies(doubt);
    const next = (await b.get(id)).question!.managerSession!;
    b.h.caps.set(next, EXHAUSTED);
    await b.svc.onIdle(next, 'p', 'rev-1', 'turn', 'claude');
    await b.svc.tick(later(5));
    expect(doubtsTo(b)).toHaveLength(2);

    const c = await club('duas-vezes-revisao');
    const d = await delivered(c);
    await c.dies(d.review);
    const again = (await c.get(d.id)).review!.sessionId;
    c.h.caps.set(again, EXHAUSTED);
    await c.svc.onIdle(again, 'p', 'rev-1', 'turn', 'claude');
    await c.svc.tick(later(5));
    expect(reviewsTo(c)).toHaveLength(2);
  });

  it('só `retry/exhausted` troca: ação cortada (`cut`), sem parada, conversa do Claude ou fim de turno normal não mexem', async () => {
    const b = await club('duvida-so-exhausted');
    const { id, doubt } = await doubted(b);
    await b.dies(doubt, CUT);
    await b.svc.onIdle(doubt, 'p', 'rev-1', 'turn', 'codex'); // turno que acabou bem: sem parada guardada
    b.h.caps.delete(doubt);
    await b.svc.onIdle(doubt, 'p', 'rev-1', 'turn', 'codex');
    expect(doubtsTo(b)).toHaveLength(1);
    expect((await b.get(id)).question!.ranOn).toBeUndefined();

    // Revisor do Claude: a conversa dele cair não é caso daqui.
    const c = await club('duvida-claude', { reviewer: { engine: 'claude', model: 'sonnet' } });
    const d = await doubted(c);
    c.h.caps.set(d.doubt, EXHAUSTED);
    await c.svc.onIdle(d.doubt, 'p', 'rev-1', 'turn', 'claude');
    await c.svc.tick(later(5));
    expect(doubtsTo(c)).toHaveLength(1);
    expect((await c.get(d.id)).question!.ranOn).toBeUndefined();
  });

  it('o secundário Claude da ficha vale: o modelo e o esforço dele', async () => {
    const b = await club('duvida-secundario', { reviewer: { fallback: { engine: 'claude', model: 'sonnet', effort: 'high' } } });
    const { doubt } = await doubted(b);
    await b.dies(doubt);
    expect(doubtsTo(b)[1]!.override).toEqual({ engine: 'claude', model: 'sonnet', effort: 'high' });
  });

  it('reinício no meio da troca: com a troca marcada e o envio ao Claude falho, o tick abre UMA conversa nova (nunca outra troca); o prazo recomeça da troca', async () => {
    const b = await club('duvida-reinicio');
    const { id, doubt } = await doubted(b);
    b.h.failClaude = 1;
    await b.dies(doubt);
    let t = await b.get(id);
    expect(doubtsTo(b)).toHaveLength(1); // nada abriu
    expect(t.question).toMatchObject({ status: 'open', ranOn: { why: 'codex-dropped', fromSession: doubt }, pending: expect.objectContaining({ attempts: 1 }) });
    expect(t.question!.managerSession).toBeUndefined();

    b.restart(); // o servidor reiniciou: nada da memória
    await b.svc.tick(later(5));
    expect(doubtsTo(b)).toHaveLength(2);
    expect(doubtsTo(b)[1]!.override).toEqual({ engine: 'claude', model: '' });
    t = await b.get(id);
    expect(t.question).toMatchObject({ status: 'open', managerSession: doubtsTo(b)[1]!.session });
    expect(t.question!.pending).toBeUndefined();
    await b.svc.tick(later(10));
    expect(doubtsTo(b)).toHaveLength(2);

    // Reiniciou de novo com a conversa do Claude aberta e sem resposta: o override dela volta (vive só na memória).
    b.restart();
    b.h.overrides.length = 0;
    expect(await b.svc.restoreFallbacks()).toBe(1);
    expect(b.h.overrides).toEqual([[doubtsTo(b)[1]!.session, { engine: 'claude', model: '' }]]);
  });

  it('reinício antes de a troca ser vista: o tick acha a conversa que caiu (a parada fica guardada) e troca uma vez', async () => {
    const b = await club('duvida-reinicio-cedo');
    const { id, doubt } = await doubted(b);
    b.h.caps.set(doubt, EXHAUSTED); // o fim de turno se perdeu no reinício; a parada, guardada, sobrou
    b.restart();
    await b.svc.tick(later(1));
    await b.svc.tick(later(2));
    expect(doubtsTo(b)).toHaveLength(2);
    expect((await b.get(id)).question).toMatchObject({ ranOn: { why: 'codex-dropped', fromSession: doubt } });
  });

  it('cancelamento: tarefa cancelada, ou dúvida já respondida, não abre conversa nova nem marca a troca', async () => {
    const b = await club('duvida-cancelada');
    const { id, doubt } = await doubted(b);
    await b.svc.cancel('p', id, { by: 'user', reason: 'não precisa mais' });
    await b.dies(doubt);
    await b.svc.tick(later(5));
    expect(doubtsTo(b)).toHaveLength(1);
    expect((await b.get(id)).question!.ranOn).toBeUndefined();

    const c = await club('duvida-respondida');
    const d = await doubted(c);
    await c.svc.answerQuestion('p', d.id, { staffId: 'rev-1', sessionId: d.doubt }, { questionId: d.q.id, text: 'Pode.' });
    await c.dies(d.doubt);
    expect(doubtsTo(c)).toHaveLength(1);
    expect((await c.get(d.id)).question!.ranOn).toBeUndefined();
  });

  it('a troca confere o estado na hora de gravar (cancelada ou respondida entre o aviso e a troca): chamada direta, sem passar pelo fim de turno', async () => {
    const b = await club('duvida-na-hora');
    const { id, doubt } = await doubted(b);
    await b.svc.cancel('p', id, { by: 'user', reason: 'não precisa mais' });
    const drop = (b.svc as unknown as { drop: { dropQuestion(p: string, t: string, s: string): Promise<boolean>; dropReview(p: string, t: string, s: string): Promise<boolean> } }).drop;
    expect(await drop.dropQuestion('p', id, doubt)).toBe(false);
    expect((await b.get(id)).question!.ranOn).toBeUndefined();
    expect(doubtsTo(b)).toHaveLength(1);

    const c = await club('revisao-na-hora');
    const d = await delivered(c);
    await c.svc.cancel('p', d.id, { by: 'user', reason: 'não precisa mais' });
    const dropC = (c.svc as unknown as { drop: typeof drop }).drop;
    expect(await dropC.dropReview('p', d.id, d.review)).toBe(false);
    expect(reviewsTo(c)).toHaveLength(1);
  });

  it('o Claude também indisponível: a dúvida segue com backoff (sem laço) e, passado o prazo da troca, vai para a escalada de sempre', async () => {
    const b = await club('duvida-claude-fora');
    const { id, doubt } = await doubted(b);
    b.h.failClaude = 99;
    await b.dies(doubt);
    for (const min of [1, 5, 10]) await b.svc.tick(later(min));
    const t = await b.get(id);
    expect(doubtsTo(b)).toHaveLength(1);
    expect(t.question).toMatchObject({ status: 'open', ranOn: { why: 'codex-dropped' }, pending: expect.objectContaining({ lastError: 'limite de consumo do Claude' }) });
    expect(t.question!.pending!.attempts).toBeGreaterThan(1);
    expect(t.history.filter((h) => h.note?.startsWith('dúvida ao revisor passada'))).toHaveLength(1); // uma troca só

    // Passado o prazo, vai a quem pediu a tarefa (que só encaminha, ver reviewerWait.test.ts), com o motivo; só depois ao usuário.
    await b.svc.tick(later(ESCALATE_AFTER_MS / MIN + 5));
    expect((await b.get(id)).question!.status).toBe('open');
    expect((await b.get(id)).reviewerWait).toMatchObject({ kind: 'doubt', to: 'manager', why: expect.stringContaining('a conversa dele no Claude também não respondeu') });
    await b.svc.tick(later(ESCALATE_AFTER_MS / MIN + 5));
    expect((await b.get(id)).question!.status).toBe('escalated');
  });
});

describe('pedido de revisão ao revisor do Codex cuja conversa caiu: passa ao mesmo revisor no Claude', () => {
  it('retomada esgotada: a MESMA revisão (mesmo texto), do mesmo revisor, no Claude e só leitura; o card guarda a sessão, o motor, o motivo e a conversa que caiu; a rodada não conta de novo', async () => {
    const b = await club('revisao');
    const { id, review } = await delivered(b);
    expect(reviewsTo(b)).toHaveLength(1);
    expect(reviewsTo(b)[0]!.override).toBeUndefined();
    expect((await b.get(id)).reviewRounds).toBe(1);

    await b.dies(review);

    const sent = reviewsTo(b);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ staffId: 'rev-1', override: { engine: 'claude', model: '' }, reviewOnly: true });
    expect(fenced(sent[1]!.text)).toBe(fenced(sent[0]!.text)); // o mesmo pedido: só muda o código das cercas de dado (sorteado a cada pedido)
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', reviewRounds: 1, reviewerId: 'rev-1', review: { staffId: 'rev-1', sessionId: sent[1]!.session, ranOn: { engine: 'claude', why: 'codex-dropped', fromSession: review, sha: null } } });
    expect(t.review!.drop).toBeUndefined();
    expect(t.sessions!.find((s) => s.id === sent[1]!.session)).toMatchObject({ role: 'review', staffId: 'rev-1', engine: 'claude' });
    expect(t.history.map((h) => h.note ?? '')).toContain('revisão pedida a Rui no Claude (a conversa dele no Codex caiu e a retomada se esgotou)');
    expect(b.h.stopped).toContain(review);
  });

  it('o veredito vale só da conversa nova: o da antiga (tardio) é ignorado e o da nova aprova', async () => {
    const b = await club('revisao-veredito');
    const { id, review } = await delivered(b);
    await b.dies(review);
    const next = (await b.get(id)).review!.sessionId;

    b.h.said.set(review, 'REPROVADO\n\n🔴 a.ts:1 tarde');
    await b.svc.onTurnDone(review);
    await b.svc.onIdle(review, 'p', 'rev-1', 'turn', 'codex');
    expect(await b.get(id)).toMatchObject({ status: 'review', review: { sessionId: next } });
    expect((await b.get(id)).rejections).toBeUndefined();

    b.h.said.set(next, 'APROVADO\n\nTudo certo.');
    await b.svc.onTurnDone(next);
    expect((await b.get(id)).review!.verdict).toBe('approved');
    expect((await b.get(id)).status).not.toBe('review');
  });

  it('duas trocas ao mesmo tempo (a mesma conversa): só uma revisão nova abre', async () => {
    const b = await club('revisao-simultanea');
    const { review } = await delivered(b);
    b.h.caps.set(review, EXHAUSTED);
    const drop = (b.svc as unknown as { drop: { dropReview(p: string, t: string, s: string): Promise<boolean> } }).drop;
    const id = (await b.svc.list('p'))![0]!.id;
    await Promise.all([drop.dropReview('p', id, review), drop.dropReview('p', id, review)]);
    expect(reviewsTo(b)).toHaveLength(2);
  });

  it('duplicidade e cancelamento: o fim de turno repetido e o tick não pedem uma segunda revisão; tarefa cancelada não abre', async () => {
    const b = await club('revisao-duplicada');
    const { id, review } = await delivered(b);
    await Promise.all([b.dies(review), b.dies(review)]);
    await b.svc.onIdle(review, 'p', 'rev-1', 'exit', 'codex');
    await b.svc.tick(later(5));
    await b.svc.tick(later(10));
    expect(reviewsTo(b)).toHaveLength(2);

    const c = await club('revisao-cancelada');
    const d = await delivered(c);
    await c.svc.cancel('p', d.id, { by: 'user', reason: 'não precisa mais' });
    await c.dies(d.review);
    await c.svc.tick(later(5));
    expect(reviewsTo(c)).toHaveLength(1);
    expect((await c.get(d.id)).review?.ranOn).toBeUndefined();
    expect((await b.get(id)).status).toBe('review');
  });

  it('só `retry/exhausted`; com o veredito dado ou revisor do Claude, nada muda', async () => {
    const b = await club('revisao-so-exhausted');
    const { id, review } = await delivered(b);
    await b.dies(review, CUT);
    expect(reviewsTo(b)).toHaveLength(1);
    expect((await b.get(id)).review!.ranOn).toBeUndefined();

    const c = await club('revisao-claude', { reviewer: { engine: 'claude', model: 'sonnet' } });
    const d = await delivered(c);
    c.h.caps.set(d.review, EXHAUSTED);
    await c.svc.tick(later(5));
    expect(reviewsTo(c)).toHaveLength(1);
  });

  it('o Claude indisponível ao abrir: a falha fica no card com backoff (sem laço), o tick tenta de novo e abre uma vez; passado o prazo, não tenta mais', async () => {
    const b = await club('revisao-claude-fora');
    const { id, review } = await delivered(b);
    b.h.failClaude = 2;
    await b.dies(review);
    let t = await b.get(id);
    expect(reviewsTo(b)).toHaveLength(1);
    expect(t.review).toMatchObject({ sessionId: review, drop: { fromSession: review, retry: { attempts: 1, lastError: 'limite de consumo do Claude' } } });
    expect(t.history.filter((h) => h.note?.startsWith('não deu para passar a revisão ao Claude'))).toHaveLength(1);

    await b.svc.tick(new Date(Date.now())); // ainda dentro do backoff: não tenta
    expect(b.h.failClaude).toBe(1);
    b.restart();
    await b.svc.tick(later(3));
    await b.svc.tick(later(8));
    t = await b.get(id);
    expect(reviewsTo(b)).toHaveLength(2);
    expect(t.review).toMatchObject({ ranOn: { why: 'codex-dropped', fromSession: review } });
    expect(t.history.filter((h) => h.note?.startsWith('não deu para passar a revisão ao Claude'))).toHaveLength(1);

    // O Claude fora por mais tempo que o prazo: depois dele o Club não tenta mais.
    const c = await club('revisao-claude-fora-prazo');
    const e = await delivered(c);
    c.h.failClaude = 99;
    await c.dies(e.review);
    await c.svc.tick(later(ESCALATE_AFTER_MS / MIN + 1));
    const left = c.h.failClaude;
    await c.svc.tick(later(ESCALATE_AFTER_MS / MIN + 20));
    await c.svc.tick(later(ESCALATE_AFTER_MS / MIN + 40));
    expect(c.h.failClaude).toBe(left);
    // Nenhuma conversa do Claude abriu. Só a recuperação de sempre (revisão sem veredito: um novo pedido, em conversa nova, no motor da ficha) pode ter saído, uma vez.
    expect(reviewsTo(c).filter((s) => s.override)).toEqual([]);
    expect(reviewsTo(c).length).toBeLessThanOrEqual(2);
  });

  it('a troca não abriu (Claude fora): o turno que caiu não vira "revisão respondida" nem re-pedido na conversa morta', async () => {
    const b = await club('revisao-claude-fora-turno');
    const { id, review } = await delivered(b);
    b.h.failClaude = 1;
    await b.dies(review);
    const t = await b.get(id);
    expect(t.review).toMatchObject({ sessionId: review, drop: { fromSession: review } });
    expect(t.review!.reasked).toBeUndefined();
    expect(t.history.map((h) => h.note ?? '')).not.toContain('revisão respondida');
    expect(reviewsTo(b)).toHaveLength(1);

    await b.svc.tick(later(3)); // o tick refaz a troca: agora abre no Claude
    expect(reviewsTo(b)).toHaveLength(2);
    expect((await b.get(id)).review).toMatchObject({ ranOn: { why: 'codex-dropped', fromSession: review } });
  });

  it('devolver `again` a revisão do Claude que não deu veredito: nova revisão no Claude, nota própria (não diz que o Codex caiu) e o motivo de origem segue', async () => {
    const b = await club('revisao-again-claude');
    const { id, review } = await delivered(b);
    await b.dies(review);
    await b.svc.tick(later(3));
    await b.svc.tick(later(3 + REASK_AFTER_MS / MIN + 1));
    await b.svc.tick(later(3 + REASK_AFTER_MS / MIN + 1 + REVIEW_WAIT_MS / MIN + 1));
    const w = (await b.get(id)).reviewerWait;
    expect(w).toMatchObject({ kind: 'review', to: 'manager' });
    const open = (await b.get(id)).review!.sessionId;
    const before = reviewsTo(b).length;

    await b.svc.forwardReviewer('p', id, { staffId: 'gio-1', projectId: 'p', sessionId: 'gio-s', engine: 'claude', sandbox: false }, false, { action: 'again' });

    const t = await b.get(id);
    expect(reviewsTo(b)).toHaveLength(before + 1);
    expect(reviewsTo(b).at(-1)).toMatchObject({ override: { engine: 'claude' }, reviewOnly: true });
    expect(t.review).toMatchObject({ sessionId: reviewsTo(b).at(-1)!.session, ranOn: { engine: 'claude', why: 'codex-dropped', fromSession: open } });
    const notes = t.history.map((h) => h.note ?? '');
    expect(notes).toContain('revisão pedida a Rui no Claude (a revisão dele no Claude ficou sem veredito)');
    expect(notes).toContain('revisão sem veredito: pedido de novo ao revisor, em conversa nova no Claude (a revisão anterior dele no Claude não valeu)'); // o re-pedido do tick também
    expect(notes.filter((n) => n.includes('a conversa dele no Codex caiu'))).toHaveLength(1); // só a da troca de verdade
  });
});
