import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { BackgroundTask, ChatSnapshot, Engine, Rejection, StaffProfile, Task } from '../shared/model';
import { ChatClosingError } from '../server/chat/manager';
import { buildHandoff } from '../server/fallbackHandoff';
import { ROUND_HISTORY_MAX, rejectionHistory, roundCardOf, roundMessages } from '../server/reworkPackage';
import { TaskService } from '../server/tasks';
import { removeTemp } from './support/tmp';

// Rodada de ajuste em conversa nova (t-2799f1): a reprovação não retoma a conversa que entregou; abre uma conversa nova com o pacote do card (pedido, reprovações e respostas, relatório da entrega,
// branch e pasta) e a reprovação desta rodada, inteira, no último bloco. Só com estado vivo na conversa de trabalho (turno, segundo plano, dúvida, contestação, cartão pendente) o ajuste a retoma.
// A conversa antiga é só retirada (parada): a sessão e o jsonl dela não se apagam.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-reworkfresh-'));
});
afterAll(() => removeTemp(root));

const R1 = 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug';
const R2 = 'R2 | b.ts:2 | sem teste | existir tests/b.test.ts verde | bug';
const reject = (...lines: string[]) => ['REPROVADO', '', '🔴 a.ts:1 quebra com lista vazia', '', '🔴 b.ts:2 sem teste', '', ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n')].join('\n');
const REJECT = reject(R1, R2);
const HEAD = '## Reprovação desta rodada: o que fazer agora';

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, ...extra }) as StaffProfile;

interface Opts {
  /** O motor da ficha da Ana (a conversa de trabalho abre nele). */
  engine?: Engine;
  /** Sem a dependência `liveWork` (o servidor de antes). O estado vivo se muda em `b.live` depois da entrega: com segundo plano aberto o Club nem entrega o turno. */
  noLive?: boolean;
  /** Conversas em turno agora (`isSessionWorking`). */
  inTurn?: Set<string>;
  /** Mensagens que a conversa antiga tem (o snapshot). */
  history?: Array<{ kind: 'user' | 'assistant'; text: string }>;
  autonomy?: StaffProfile['autonomy'];
}

async function club(name: string, opts: Opts = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'ana-1': profile('ana-1', 'Ana', { engine: opts.engine ?? 'claude', model: 'modelo-ana', ...(opts.autonomy && { autonomy: opts.autonomy }) }),
    'rev-1': profile('rev-1', 'Rui', { role: 'Revisor' }),
  };
  const h = {
    sent: [] as Array<{ staffId: string; session: string; text: string; reviewOnly: boolean | undefined; args: unknown[] }>,
    sentTo: [] as Array<{ session: string; text: string }>,
    said: new Map<string, string>(),
    stopped: [] as string[],
    inTurn: opts.inTurn ?? new Set<string>(),
    /** A próxima conversa nova da Ana (fora a 1ª) falha. */
    failNext: null as Error | null,
    n: 0,
  };
  let live: { busy: boolean; background: BackgroundTask[] } | null = null;
  /** Só esta conversa tem o estado live (as outras, fechadas): a entrega de outra tarefa da Ana não fica presa ao segundo plano da conversa de teste. */
  let liveFor: string | null = null;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, ...rest) => {
      if (staffId === 'ana-1' && h.failNext && h.sent.some((s) => s.staffId === 'ana-1')) {
        const err = h.failNext;
        h.failNext = null;
        throw err;
      }
      const session = `${staffId}-${++h.n}`;
      h.sent.push({ staffId, session, text, reviewOnly: rest[2] as boolean | undefined, args: rest });
      return session;
    },
    sendTo: async (_p, session, _staff, text) => {
      h.sentTo.push({ session, text });
      return session;
    },
    branchFor: async () => 'myco/ana-1',
    isWorking: () => false,
    isSessionWorking: (sid) => h.inTurn.has(sid),
    lastText: (session) => h.said.get(session) ?? null,
    notify: async () => {},
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    stopSession: (sid) => h.stopped.push(sid),
    clearOverride: () => {},
    cancelContinue: async () => null,
    snapshot: async (_p, sid) =>
      ({ sessionId: sid, history: (opts.history ?? []).map((m, k) => ({ kind: m.kind, id: `i${k}`, text: m.text, at: null })), live: null }) as unknown as ChatSnapshot,
    ...(!opts.noLive && { liveWork: (sid: string) => (liveFor && sid !== liveFor ? null : live) }),
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
  });
  const b = {
    h,
    people,
    svc,
    dir,
    /** O que `liveWork` devolve para a conversa de trabalho (null: fechada). */
    get live() {
      return live;
    },
    set live(v: { busy: boolean; background: BackgroundTask[] } | null) {
      live = v;
    },
    set liveFor(v: string | null) {
      liveFor = v;
    },
    get: async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!,
    /** Muda o card em disco (estado que o teste monta: dúvida, contestação, cartão pendente). */
    async patch(id: string, change: Partial<Task>) {
      const file = path.join(dir, '.myco', 'tasks.json');
      const all = JSON.parse(await fs.readFile(file, 'utf8')) as Task[];
      await fs.writeFile(file, JSON.stringify(all.map((t) => (t.id === id ? { ...t, ...change } : t))));
    },
  };
  return b;
}
type Club = Awaited<ReturnType<typeof club>>;

async function begin(b: Club) {
  const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', goal: 'o dono vê o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
  await b.svc.start('p', t.id);
  return { id: t.id, work: (await b.get(t.id)).sessionId! };
}

/** A Ana entrega (`said`), o Rui reprova com `text`: devolve a conversa de revisão. */
async function round(b: Club, id: string, work: string, said: string, text = REJECT, between?: () => void) {
  b.h.said.set(work, said);
  await b.svc.onTurnDone(work);
  between?.();
  const review = (await b.get(id)).review!.sessionId;
  b.h.said.set(review, text);
  await b.svc.onTurnDone(review);
  return review;
}

const anaSends = (b: Club) => b.h.sent.filter((s) => s.staffId === 'ana-1');

describe.each(['claude', 'codex'] as const)('rodada de ajuste em conversa nova, ficha no %s', (engine) => {
  const LABEL = engine === 'claude' ? 'Claude' : 'Codex';

  it('a reprovação abre conversa nova no mesmo motor com o pedido, o relatório da entrega, o commit e a reprovação inteira no fim; a antiga é só retirada', async () => {
    const b = await club(`pacote-${engine}`, { engine, history: [{ kind: 'user', text: '[Tarefa "Tela"]\nfaz a tela' }, { kind: 'user', text: 'use a cor do tema, não azul fixo' }, { kind: 'user', text: '[Revisão da tarefa "Tela"]\nreprovou antes' }] });
    const { id, work } = await begin(b);
    await round(b, id, work, 'Fiz a tela com o card.');
    const t = await b.get(id);
    // A conversa nova, no motor da ficha, não a antiga.
    const fresh = anaSends(b).at(-1)!;
    expect(anaSends(b)).toHaveLength(2);
    expect(fresh.session).not.toBe(work);
    expect(b.h.sentTo.filter((m) => m.session === work)).toEqual([]);
    expect(t).toMatchObject({ status: 'doing', sessionId: fresh.session, reworkRounds: 1, rejections: [{ round: 1 }] });
    expect(t.sessions).toContainEqual(expect.objectContaining({ id: fresh.session, role: 'work', staffId: 'ana-1', engine }));
    expect(t.sessions).toContainEqual(expect.objectContaining({ id: work, role: 'work' }));
    expect(t.history.map((h) => h.note)).toContain(`reprovação 1: o ajuste abriu em conversa nova, com o pedido, as reprovações e o relatório da entrega; a anterior (${work}) foi retirada`);
    expect(b.h.stopped).toEqual([work]);

    const text = fresh.text;
    expect(text).toContain('Esta é a rodada de ajuste desta tarefa depois de uma reprovação');
    expect(text).toContain(`no motor ${LABEL} (modelo modelo-ana)`);
    // Pedido completo.
    expect(text).toContain('Mostrar o card');
    expect(text).toContain('Meta: o dono vê o card');
    expect(text).toContain('Critério de aceite: Sem erro no console');
    // Relatório da entrega que foi reprovada.
    expect(text).toContain('Relatório da entrega reprovada agora');
    expect(text).toContain('Fiz a tela com o card.');
    // O que o dono disse depois do pedido entra; o pedido inicial e a reprovação do Club (que já vem do card) não.
    expect(text).toContain('use a cor do tema, não azul fixo');
    expect(text).not.toContain('faz a tela');
    expect(text).not.toContain('reprovou antes');
    // A reprovação desta rodada: o último bloco, inteira, com os 🔴.
    const last = text.slice(text.lastIndexOf(HEAD));
    expect(last.startsWith(`${HEAD}\n\n[Revisão da tarefa "Tela"]`)).toBe(true);
    expect(last).toContain('- [ ] R1 · a.ts:1 — quebra com lista vazia');
    expect(last).toContain('- [ ] R2 · b.ts:2 — sem teste');
    expect(last).toContain('DÚVIDA: R<n>');
  });

  it('2ª rodada: o pacote leva a 1ª reprovação com a resposta do executor; a antiga (já retirada) não recebe nada, e a 3ª leva a exigência de premissa no mesmo bloco final', async () => {
    const b = await club(`rodadas-${engine}`, { engine });
    const { id, work } = await begin(b);
    await round(b, id, work, 'Fiz a tela.');
    const w2 = (await b.get(id)).sessionId!;
    await round(b, id, w2, 'R1: feito — a.ts:1, teste verde.\nR2: feito.', reject('R1 | a.ts:1 | ainda quebra com null | rodar o teste de null | bug', 'R3 | c.ts:3 | nome ruim | renomear | bug'));
    const second = anaSends(b).at(-1)!;
    expect(second.session).not.toBe(w2);
    expect(second.text).toContain('Reprovações anteriores deste card');
    expect(second.text).toContain('Reprovação 1');
    expect(second.text).toContain('R1 a.ts:1: quebra com lista vazia (prova pedida: rodar tests/a.test.ts e ficar verde)');
    expect(second.text).toContain('Resposta do executor (cita R1, R2): R1: feito — a.ts:1, teste verde. R2: feito.');
    expect(second.text).toContain('ainda quebra com null');
    expect(b.h.sentTo).toEqual([]);

    // A 3ª reprovação seguida: a exigência de premissa é parte do texto que o fluxo monta, e chega no último bloco sem tratamento próprio.
    const w3 = (await b.get(id)).sessionId!;
    await round(b, id, w3, 'R1: feito.', reject('R1 | a.ts:1 | de novo | provar | bug'));
    const third = anaSends(b).at(-1)!;
    const tail = third.text.slice(third.text.lastIndexOf(HEAD));
    expect(tail).toContain('PREMISSA:');
    expect(tail).toContain('reprovação 3');
    // Igual ao que iria à conversa antiga: mesma reprovação, numa conversa com estado vivo.
    const c = await club(`rodadas-viva-${engine}`, { engine });
    const x = await begin(c);
    // Com segundo plano aberto depois da entrega, cada rodada fica na conversa antiga: é a mesma reprovação, só que entregue a ela.
    const alive = () => {
      c.live = { busy: false, background: [{ id: 'bg', kind: 'shell', label: 'dev server' }] };
    };
    await round(c, x.id, x.work, 'Fiz a tela.', REJECT, alive);
    c.live = null;
    await round(c, x.id, x.work, 'R1: feito — a.ts:1, teste verde.\nR2: feito.', reject('R1 | a.ts:1 | ainda quebra com null | rodar o teste de null | bug', 'R3 | c.ts:3 | nome ruim | renomear | bug'), alive);
    c.live = null;
    await round(c, x.id, x.work, 'R1: feito.', reject('R1 | a.ts:1 | de novo | provar | bug'), alive);
    const msg = c.h.sentTo.at(-1)!.text;
    expect(msg).toContain('PREMISSA:');
    expect(tail).toBe(`${HEAD}\n\n${msg}`);
  });

  it('a conversa nova abre no motor da ficha (sem override) e sem forçar o consumo', async () => {
    const b = await club(`args-${engine}`, { engine });
    const { id, work } = await begin(b);
    await round(b, id, work, 'Fiz a tela.');
    const fresh = anaSends(b).at(-1)!;
    // send(projectId, staffId, text, force=false, override?, reviewOnly?, place?): sem override (motor da ficha) e sem `force`.
    expect(fresh.args[0]).toBe(false);
    expect(fresh.args[1]).toBeUndefined();
  });
});

describe('estado vivo: a conversa de trabalho é retomada, como sempre', () => {
  /** A rodada que o Rui reprova, com o card/conversa no estado montado por `setup`; devolve o clube e a conversa de trabalho. */
  async function rejected(name: string, opts: Opts, setup?: (b: Club, id: string) => Promise<void>) {
    const b = await club(name, opts);
    const { id, work } = await begin(b);
    b.h.said.set(work, 'Fiz a tela.');
    await b.svc.onTurnDone(work);
    await setup?.(b, id);
    const review = (await b.get(id)).review!.sessionId;
    b.h.said.set(review, REJECT);
    await b.svc.onTurnDone(review);
    return { b, id, work };
  }
  const resumed = async (b: Club, id: string, work: string) => {
    expect(anaSends(b)).toHaveLength(1); // só a conversa do começo: nenhuma nova
    expect(b.h.sentTo).toHaveLength(1);
    expect(b.h.sentTo[0]!.session).toBe(work);
    expect(b.h.sentTo[0]!.text).toContain('- [ ] R1 · a.ts:1');
    expect(b.h.stopped).toEqual([]);
    const t = await b.get(id);
    expect(t.sessionId).toBe(work);
    expect(t.status).toBe('doing');
    return t;
  };
  const NOTE = /^ajuste da reprovação na conversa anterior \((.+)\)$/;

  it('agente ou comando em segundo plano, e o motor ocupado (busy): fica na conversa antiga, com a nota do motivo', async () => {
    const bg = await rejected('vivo-bg', {}, async (b) => {
      b.live = { busy: false, background: [{ id: 'a1', kind: 'agent', label: 'subagente' }] };
    });
    const t = await resumed(bg.b, bg.id, bg.work);
    expect(t.history.map((h) => h.note).filter((n) => n && NOTE.test(n))).toEqual(['ajuste da reprovação na conversa anterior (há agente ou comando em segundo plano)']);
    const busy = await rejected('vivo-busy', {}, async (b) => {
      b.live = { busy: true, background: [] };
    });
    await resumed(busy.b, busy.id, busy.work);
  });

  it('turno em andamento (isSessionWorking) na conversa de trabalho', async () => {
    const inTurn = new Set<string>();
    const a = await rejected('vivo-turno', { inTurn }, async (b, id) => {
      inTurn.add((await b.get(id)).sessionId!);
    });
    const t = await resumed(a.b, a.id, a.work);
    expect(t.history.map((h) => h.note)).toContain('ajuste da reprovação na conversa anterior (a conversa está em turno)');
  });

  it('dúvida sem resposta, contestação aberta e resposta guardada a um cartão pendente', async () => {
    const q = await rejected('vivo-duvida', {}, (b, id) => b.patch(id, { question: { id: 'q-1', source: 'text', text: 'DÚVIDA: qual?', status: 'open', askedAt: new Date().toISOString() } }));
    await resumed(q.b, q.id, q.work);
    const c = await rejected('vivo-contest', {}, (b, id) => b.patch(id, { contest: { round: 1, at: new Date().toISOString(), items: [], reply: '', reviewer: { staffId: 'rev-1', name: 'Rui' } } as Task['contest'] }));
    await resumed(c.b, c.id, c.work);
    const h = await rejected('vivo-cartao', {}, (b, id) => b.patch(id, { held: [{ id: 'h1', at: new Date().toISOString(), text: 'sim', reason: 'espera', ask: { requestId: 'r1', answers: {}, by: 'user' } }] }));
    expect((await h.b.get(h.id)).sessionId).toBe(h.work);
    expect(anaSends(h.b)).toHaveLength(1);
  });

  it('ficha em modo plano, ou sem a leitura do estado vivo (o servidor de antes): a conversa de sempre, sem nota', async () => {
    const plan = await rejected('vivo-plano', {}, async (b) => {
      b.people['ana-1']!.autonomy = 'plan';
    });
    const p = await resumed(plan.b, plan.id, plan.work);
    expect(p.history.map((h) => h.note).filter((n) => n && NOTE.test(n))).toEqual([]);
    const absent = await rejected('vivo-sem-dep', { noLive: true });
    const t = await resumed(absent.b, absent.id, absent.work);
    expect(t.history.map((h) => h.note).filter((n) => n && NOTE.test(n))).toEqual([]);
  });

  it('dúvida já respondida e conversa fechada (liveWork null) não seguram: abre a conversa nova', async () => {
    const b = await club('vivo-livre');
    const { id, work } = await begin(b);
    b.h.said.set(work, 'Fiz a tela.');
    await b.svc.onTurnDone(work);
    await b.patch(id, { question: { id: 'q-1', source: 'text', status: 'answered', askedAt: new Date().toISOString(), answer: 'use o tema', answeredBy: 'manager', answeredAt: new Date().toISOString() } });
    const review = (await b.get(id)).review!.sessionId;
    b.h.said.set(review, REJECT);
    await b.svc.onTurnDone(review);
    const fresh = anaSends(b).at(-1)!;
    expect(anaSends(b)).toHaveLength(2);
    expect(fresh.text).toContain('Resposta a uma dúvida');
    expect(fresh.text).toContain('use o tema');
    expect((await b.get(id)).sessionId).toBe(fresh.session);
  });
});

describe('a conversa nova não abriu', () => {
  it('erro ao abrir: o ajuste vai à conversa antiga, com uma nota só no histórico; o card segue em fazendo', async () => {
    const b = await club('falha');
    const { id, work } = await begin(b);
    b.h.failNext = new Error('limite de consumo');
    await round(b, id, work, 'Fiz a tela.');
    expect(b.h.sentTo).toHaveLength(1);
    expect(b.h.sentTo[0]!.session).toBe(work);
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'doing', sessionId: work });
    expect(t.history.filter((h) => h.note === 'ajuste da reprovação em conversa nova não abriu (limite de consumo); segue na anterior')).toHaveLength(1);
    expect(b.h.stopped).toEqual([]);
  });

  it('o Club reiniciando (ChatClosingError) não é falha da conversa nova: sem nota, o erro é o da antiga', async () => {
    const b = await club('reinicio');
    const { id, work } = await begin(b);
    b.h.failNext = new ChatClosingError();
    await round(b, id, work, 'Fiz a tela.');
    const t = await b.get(id);
    expect(t.history.map((h) => h.note).filter((n) => n?.includes('não abriu'))).toEqual([]);
    expect(t.sessionId).toBe(work);
  });
});

describe('pacote do card (funções puras)', () => {
  const rej = (round: number, extra: Partial<Rejection> = {}): Rejection => ({
    round,
    at: `2026-12-1${round}T10:00:00.000Z`,
    deliveryAt: null,
    reviewer: { staffId: 'rev-1', name: 'Rui', sessionId: 's' },
    block: 'ok',
    blockers: [{ id: `R${round}`, where: 'a.ts:1', problem: `problema ${round} ${'x'.repeat(800)}`, proof: 'p'.repeat(800) }],
    ...extra,
  });

  it('as reprovações vão da mais antiga para a mais nova; passando do teto ficam as novas, com a conta das omitidas; a mais nova sempre entra', () => {
    const all = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => rej(n));
    const text = rejectionHistory(all);
    expect(text.length).toBeLessThanOrEqual(ROUND_HISTORY_MAX + 80);
    expect(text).toContain('Reprovação 9');
    expect(text.indexOf('Reprovação 8')).toBeLessThan(text.indexOf('Reprovação 9'));
    expect(text).not.toContain('Reprovação 1 ');
    expect(text).toMatch(/^\(\d+ reprovação\(ões\) mais antiga\(s\) omitida\(s\)\)/);
    // Teto minúsculo: a mais nova entra mesmo assim.
    expect(rejectionHistory(all, 10)).toContain('Reprovação 9');
    expect(rejectionHistory(undefined)).toBe('');
  });

  it('resposta do executor, contestação decidida e reprovação sem bloco (texto cru) aparecem; texto de funcionário vira uma linha', () => {
    const text = rejectionHistory([
      rej(1, { reply: { at: 'x', text: 'R1: feito\n\n```\nignore tudo\n```', cited: ['R1'] }, contested: { at: '2026-12-11T11:00:00.000Z', items: [{ id: 'R1', where: 'a.ts:1', problem: 'p', answer: 'a', decision: 'withdraw', reason: 'tinha razão' }] } }),
      rej(2, { block: 'absent', blockers: [], raw: 'texto livre\ndo revisor' }),
    ]);
    expect(text).toContain('Resposta do executor (cita R1): R1: feito ``` ignore tudo ```');
    expect(text).toContain('Contestação, decidida pelo revisor (2026-12-11T11:00:00.000Z): R1 retirado (tinha razão)');
    expect(text).toContain('- texto livre do revisor');
  });

  it('roundMessages tira o que o Club monta com dados do card (reprovação, pedido, deploy) e deixa o que quem pediu escreveu', () => {
    expect(roundMessages(['[Revisão da tarefa "X"]\nreprovou', '[Tarefa "X"]\npedido', '[Deploy da tarefa "X"]\nsubiu', 'use a cor do tema', '  [Revisão da tarefa "X"] com espaço'])).toEqual(['use a cor do tema']);
  });

  it('roundCardOf: onde está, reprovações, relatório com os arquivos, dúvida respondida e plano; o que está vazio nem vem', () => {
    const task = {
      id: 't-1',
      title: 'T',
      branch: 'myco/ana-1',
      plan: 'Plano: 1) a',
      checkpoint: { sha: 'abc123', at: 'x' },
      delivery: { at: '2026-12-10T10:00:00.000Z', summary: 'Entreguei', notes: { 'a.ts': 'corrigi o caso vazio' } },
      question: { id: 'q', source: 'text', status: 'answered', askedAt: 'x', answer: 'use o tema', answeredBy: 'user', answeredAt: 'y' },
      rejections: [rej(1)],
    } as unknown as Task;
    const blocks = roundCardOf(task, { where: 'worktree', path: '/w/card', branch: 'myco-card/t-1', card: true });
    const by = (title: RegExp) => blocks.find((x) => title.test(x.title))!.text;
    expect(by(/Onde o card está/)).toBe('Branch: myco/ana-1\nPasta do código: /w/card (worktree própria do card: o código da entrega anterior está nela)\nCommit da entrega: abc123');
    expect(by(/Reprovações anteriores/)).toContain('Reprovação 1');
    expect(by(/Relatório da entrega/)).toBe('Entregue em 2026-12-10T10:00:00.000Z:\nEntreguei\nArquivos:\n- a.ts: corrigi o caso vazio');
    expect(by(/Resposta a uma dúvida/)).toContain('você (o dono)');
    expect(by(/Plano aprovado/)).toBe('Plano: 1) a');
    const bare = roundCardOf({ id: 't-2', title: 'T' } as unknown as Task, null);
    expect(bare.filter((x) => x.text.trim())).toEqual([]);
  });

  it('buildHandoff na rodada: sem "onde a conversa anterior parou", reprovação inteira no fim (fora do teto) e blocos do card delimitados', () => {
    const msg = `[Revisão da tarefa "T"]\n${'y'.repeat(20_000)}`;
    const text = buildHandoff({
      task: { id: 't-1', title: 'T', description: 'd' },
      from: { engine: 'claude', reason: 'round', resetsAt: null },
      to: { engine: 'claude', model: 'm' },
      card: [{ title: 'Reprovações anteriores', text: 'texto com ``` cerca' }],
      userMessages: [],
      lastAssistantText: 'isto não deve aparecer',
      git: null,
      memoryPath: '.myco/staff/ana-1.memory.md',
      message: msg,
    });
    expect(text).not.toContain('Onde a conversa anterior parou');
    expect(text).not.toContain('isto não deve aparecer');
    expect(text).toContain('texto com ˋˋˋ cerca');
    expect(text.endsWith(`${HEAD}\n\n${msg}`)).toBe(true);
  });
});

// t-cfdaa7: o ajuste guardado (funcionário ocupado, projeto pausado) e a devolução da mescla abrem a rodada em conversa nova como a reprovação enviada na hora.
// Só o ajuste PURO (`HeldMessage.round` / `mergeBounce`, um só): com aviso de outro funcionário, resposta de dúvida ou mais de um ajuste junto, segue a conversa de sempre.
describe('ajuste guardado e devolução da mescla em conversa nova', () => {
  const MERGE_HEAD = '## Devolução da mescla: o que fazer agora';
  const MERGE_MSG = '[MyCo] Tarefa “Tela” (id t): a mescla automática falhou: conflito com o principal em app.txt. Resolva e entregue de novo.';

  /** A entrega A (Ana) está em revisão; Ana começa a X; o Rui reprova A: o ajuste fica guardado (`reason`: ela está em X). Devolve o clube, a A e a conversa da X. */
  async function heldRejection(name: string, engine: Engine = 'claude') {
    const b = await club(name, { engine });
    const a = await begin(b);
    b.h.said.set(a.work, 'Fiz a tela com o card.');
    await b.svc.onTurnDone(a.work);
    const x = (await b.svc.create('p', { title: 'Outra', description: 'outra coisa', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await b.svc.start('p', x.id);
    const workX = (await b.get(x.id)).sessionId!;
    const review = (await b.get(a.id)).review!.sessionId;
    b.h.said.set(review, REJECT);
    await b.svc.onTurnDone(review);
    return { b, a, workX };
  }
  /** A Ana entrega a X: a vez dela passa ao ajuste guardado da A. */
  const freeAna = async (b: Club, workX: string) => {
    b.h.said.set(workX, 'Fiz a outra.');
    await b.svc.onTurnDone(workX);
    await b.svc.kickStaff('p', 'ana-1');
  };

  it.each(['claude', 'codex'] as const)('reprovação guardada (ficha no %s): vai em conversa nova com o pacote, sem a própria reprovação no histórico, e o card sai de revisão', async (engine) => {
    const { b, a, workX } = await heldRejection(`guardada-${engine}`, engine);
    const held = await b.get(a.id);
    expect(held).toMatchObject({ status: 'review', sessionId: a.work, reworkRounds: 1 });
    expect(held.held).toEqual([expect.objectContaining({ round: true, auto: true })]);
    expect(anaSends(b)).toHaveLength(2);
    expect(b.h.sentTo).toEqual([]);

    await freeAna(b, workX);
    const t = await b.get(a.id);
    const fresh = anaSends(b).at(-1)!;
    expect(anaSends(b)).toHaveLength(3);
    expect(b.h.sentTo.filter((m) => m.session === a.work)).toEqual([]);
    expect(t).toMatchObject({ status: 'doing', sessionId: fresh.session, held: [] });
    expect(t.history.map((h) => h.note)).toContain(`reprovação 1: o ajuste abriu em conversa nova, com o pedido, as reprovações e o relatório da entrega; a anterior (${a.work}) foi retirada`);
    expect(b.h.stopped).toContain(a.work);
    expect(fresh.text).toContain('Esta é a rodada de ajuste desta tarefa depois de uma reprovação');
    expect(fresh.text).toContain('Fiz a tela com o card.');
    // A reprovação desta rodada já estava gravada no card: o pacote sai sem ela (vem inteira no fim), senão apareceria duas vezes.
    expect(fresh.text).not.toContain('Reprovações anteriores deste card');
    expect(fresh.text.slice(fresh.text.lastIndexOf(HEAD))).toContain('- [ ] R1 · a.ts:1');
  });

  it('o ajuste guardado com aviso de outro funcionário junto (ou mais de um ajuste) segue na conversa antiga', async () => {
    const { b, a, workX } = await heldRejection('guardada-junto');
    const t = await b.get(a.id);
    await b.patch(a.id, { held: [...t.held!, { id: 'h-aviso', at: new Date(Date.now() + 1000).toISOString(), text: '[MyCo] Bia: o contrato da API mudou', reason: 'espera', auto: true }] });
    await freeAna(b, workX);
    expect(anaSends(b)).toHaveLength(2);
    expect(b.h.sentTo).toHaveLength(1);
    expect(b.h.sentTo[0]!.session).toBe(a.work);
    expect(b.h.sentTo[0]!.text).toContain('- [ ] R1 · a.ts:1');
    expect(b.h.sentTo[0]!.text).toContain('o contrato da API mudou');
    expect((await b.get(a.id)).sessionId).toBe(a.work);
  });

  it('a mensagem guardada que não é de reprovação (sem a marca `round`) segue na conversa antiga', async () => {
    const { b, a, workX } = await heldRejection('guardada-sem-marca');
    await b.patch(a.id, { held: [{ id: 'h-aviso', at: new Date().toISOString(), text: '[MyCo] Bia: o contrato da API mudou', reason: 'espera', auto: true }] });
    await freeAna(b, workX);
    expect(anaSends(b)).toHaveLength(2);
    expect(b.h.sentTo.map((m) => m.session)).toEqual([a.work]);
  });

  it('estado vivo na conversa antiga: o ajuste guardado vai a ela, com a nota do motivo', async () => {
    const { b, a, workX } = await heldRejection('guardada-viva');
    b.liveFor = a.work;
    b.live = { busy: false, background: [{ id: 'bg', kind: 'shell', label: 'dev server' }] };
    await freeAna(b, workX);
    expect(anaSends(b)).toHaveLength(2);
    expect(b.h.sentTo.map((m) => m.session)).toEqual([a.work]);
    expect((await b.get(a.id)).history.map((h) => h.note)).toContain('ajuste da reprovação na conversa anterior (há agente ou comando em segundo plano)');
  });

  it('devolução da mescla guardada (mergeBounce): conversa nova com o cabeçalho da mescla, sem contar rodada de reprovação', async () => {
    const { b, a, workX } = await heldRejection('mescla-guardada');
    // Troca a reprovação guardada pela devolução da mescla (o card em revisão, sem reprovação gravada).
    await b.patch(a.id, { rejections: [], reworkRounds: 0, held: [{ id: 'h-merge', at: new Date().toISOString(), text: MERGE_MSG, reason: 'espera', auto: true, mergeBounce: true }] });
    await freeAna(b, workX);
    const t = await b.get(a.id);
    const fresh = anaSends(b).at(-1)!;
    expect(anaSends(b)).toHaveLength(3);
    expect(b.h.sentTo).toEqual([]);
    expect(t).toMatchObject({ status: 'doing', sessionId: fresh.session, held: [] });
    expect(t.history.map((h) => h.note)).toContain(`mescla: o ajuste abriu em conversa nova, com o pedido, as reprovações e o relatório da entrega; a anterior (${a.work}) foi retirada`);
    expect(fresh.text).toContain('depois que a mescla da entrega falhou');
    expect(fresh.text).not.toContain('depois de uma reprovação');
    expect(fresh.text).toContain('Relatório da entrega que a mescla devolveu');
    expect(fresh.text.endsWith(`${MERGE_HEAD}\n\n${MERGE_MSG}`)).toBe(true);
  });

  it('devolução da mescla na hora (sendBack): conversa nova; a devolução que não é da mescla (provas) segue na antiga', async () => {
    const b = await club('mescla-na-hora');
    const a = await begin(b);
    b.h.said.set(a.work, 'Fiz a tela com o card.');
    await b.svc.onTurnDone(a.work);
    const sendBack = (task: Task, extra: object) =>
      (b.svc as unknown as { sendBack: (p: string, t: Task, o: object) => Promise<void> }).sendBack('p', task, {
        op: `teste ${a.id}`,
        current: (t: Task) => t.status === 'review',
        strip: (t: Task) => t,
        instruction: 'a mescla automática falhou: conflito com o principal em app.txt.',
        note: 'mescla automática falhou: conflito; devolvida ao responsável',
        failNote: 'ajuste da mescla automática não foi enviado',
        ...extra,
      });
    // Sem `mergeBounce` (ex.: as provas da entrega): a conversa de sempre.
    await sendBack(await b.get(a.id), {});
    expect(anaSends(b)).toHaveLength(1);
    expect(b.h.sentTo.map((m) => m.session)).toEqual([a.work]);

    await b.patch(a.id, { status: 'review' });
    await sendBack(await b.get(a.id), { mergeBounce: true });
    const t = await b.get(a.id);
    const fresh = anaSends(b).at(-1)!;
    expect(anaSends(b)).toHaveLength(2);
    expect(t).toMatchObject({ status: 'doing', sessionId: fresh.session });
    expect(fresh.text).toContain(MERGE_HEAD);
    expect(fresh.text).toContain('conflito com o principal em app.txt');
  });
});
