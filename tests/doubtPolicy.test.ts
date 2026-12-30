import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { forManager, parseQuestions } from '../server/chat/questions';
import { FlowPolicies, FlowPolicyInput, applyFlowInput, legacyPolicy } from '../server/flowPolicy';
import { ESCALATE_AFTER_MS } from '../server/retryPolicy';
import { TaskForbiddenError, TaskService } from '../server/tasks';
import type { StaffProfile, TaskQuestion } from '../shared/model';
import { removeTemp } from './support/tmp';

// Portão `doubts` da política de fluxo (t-ad6e01): 'ai' leva toda dúvida da tarefa (escolha, pergunta livre e `DÚVIDA:`) ao gestor que pediu; sem gestor, ao revisor do quadro; sem nenhum dos dois, fica com o
// dono. 'owner' leva toda dúvida direto ao dono, sem passar por gestor. Sem o portão, o comportamento de sempre (escolha e `DÚVIDA:` ao gestor; pergunta livre ao dono). A escalada em 30 min não muda.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-doubtpol-'));
});
afterAll(() => removeTemp(root));

const person = (id: string, name: string) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, reportsTo: [] }) as unknown as StaffProfile;

const CHOICE: NonNullable<TaskQuestion['questions']> = [{ question: 'Qual banco?', options: ['Postgres', 'MySQL'] }];
const FREE: NonNullable<TaskQuestion['questions']> = [
  { question: 'Qual o nome da tabela?', options: [], kind: 'text', hint: 'snake_case' },
  { question: 'Quantas linhas por página?', options: [], kind: 'number', min: 10, max: 100, hint: 'número de 10 a 100' },
];

interface Opts {
  /** O portão `doubts` da política do projeto: null = sem política gravada (o comportamento de sempre). */
  gate?: 'ai' | 'owner' | null;
  /** O revisor do quadro (revisão automática ligada). */
  board?: string | null;
}

/** Gio (gestor) pede a Ana. Rui é o revisor do quadro quando `board` o nomeia. */
async function club(dirName: string, opts: Opts = {}) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  if (opts.board) await fs.writeFile(path.join(dir, '.myco', 'board.json'), JSON.stringify({ autoReview: true, reviewerId: opts.board }));
  const policies = new FlowPolicies(path.join(root, `${dirName}-flow.json`), () => {});
  if (opts.gate) await policies.set('p', { mode: 'custom', plan: 'owner', completion: 'ai', commit: false, completionChosen: false, doubts: opts.gate });
  const people: Record<string, StaffProfile> = { 'gio-1': person('gio-1', 'Gio'), 'ana-1': person('ana-1', 'Ana'), 'rui-1': person('rui-1', 'Rui') };
  const h = {
    sent: [] as Array<{ staffId: string; text: string; reviewOnly: boolean | undefined; session: string }>,
    asks: new Set<string>(),
    answeredAsks: [] as Array<{ requestId: string; answers: Record<string, string | string[]>; by: string | undefined }>,
    texts: {} as Record<string, string>,
    n: 0,
  };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, _force, _override, reviewOnly) => {
      const session = `${staffId}-${++h.n}`;
      h.sent.push({ staffId, text, reviewOnly, session });
      return session;
    },
    branchFor: async () => null,
    isWorking: () => false,
    sendTo: async (_p, sessionId) => sessionId,
    notify: async () => {},
    lastText: (s) => h.texts[s] ?? null,
    hasAsk: (_s, id) => h.asks.has(id),
    answerAsk: (_s, requestId, answers, by) => {
      if (!h.asks.delete(requestId)) return false;
      h.answeredAsks.push({ requestId, answers, by });
      return true;
    },
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
    flow: policies,
    log: () => {},
  });
  const get = async (id: string) => ((await svc.list('p'))!).find((t) => t.id === id)!;
  /** O card da Ana, pedido por `by` (null = o dono pela tela), começado; devolve a conversa de trabalho. */
  const begin = async (by: string | null = 'gio-1') => {
    const t = (await svc.create('p', { acceptance: '1. ok', title: 'Exportar CSV', description: 'Faça a exportação', staffId: 'ana-1', reviewerId: null }, by, by ? 'gio-s' : undefined))!;
    await svc.start('p', t.id);
    return { id: t.id, work: (await get(t.id)).sessionId! };
  };
  /** A Ana pergunta pela ferramenta de perguntas: a pergunta fica pendente na conversa. */
  const ask = (work: string, questions: NonNullable<TaskQuestion['questions']>, requestId = 'req-1') => {
    h.asks.add(requestId);
    return svc.onAsk(work, requestId, questions);
  };
  /** A Ana termina o turno com `DÚVIDA:`. */
  const writeDoubt = async (work: string) => {
    h.texts[work] = 'DÚVIDA: posso apagar a tabela antiga?';
    await svc.onTurnDone(work);
  };
  /** As conversas de dúvida abertas (o texto da dúvida da tarefa). */
  const doubts = () => h.sent.filter((s) => s.text.startsWith('[Dúvida da tarefa'));
  return { h, svc, get, begin, ask, writeDoubt, doubts };
}

describe("'ai': toda dúvida vai ao gestor que pediu", () => {
  it('a pergunta de escolha abre a dúvida numa conversa nova do gestor', async () => {
    const b = await club('ai-escolha', { gate: 'ai' });
    const { id, work } = await b.begin();
    expect(await b.ask(work, CHOICE)).toBe(true);
    const [d] = b.doubts();
    expect(d).toMatchObject({ staffId: 'gio-1', reviewOnly: undefined });
    expect(d!.text).toContain('Qual banco?');
    expect(d!.text).toContain('Opções: Postgres | MySQL');
    expect((await b.get(id)).question).toMatchObject({ source: 'ask', status: 'open', managerSession: d!.session });
  });

  it('a pergunta livre (texto e número) também: o gestor sabe que a resposta é escrita, e a resposta fecha a dúvida', async () => {
    const b = await club('ai-livre', { gate: 'ai' });
    const { id, work } = await b.begin();
    expect(await b.ask(work, FREE)).toBe(true);
    const [d] = b.doubts();
    expect(d).toMatchObject({ staffId: 'gio-1' });
    expect(d!.text).toContain('Pergunta livre: responda com um texto (snake_case)');
    expect(d!.text).toContain('Pergunta livre: responda com um número (número de 10 a 100)');
    expect(d!.text).toContain('Decida só o que cabe no escopo da tarefa');
    const q = (await b.get(id)).question!;
    expect(q).toMatchObject({ source: 'ask', status: 'open', managerSession: d!.session });
    expect(q.questions).toEqual(FREE);
    const answers = { 'Qual o nome da tabela?': 'relatorios', 'Quantas linhas por página?': '50' };
    await b.svc.answerQuestion('p', id, { staffId: 'gio-1', sessionId: d!.session }, { questionId: q.id, answers });
    expect(b.h.answeredAsks).toEqual([{ requestId: 'req-1', answers, by: 'manager' }]);
    expect((await b.get(id)).question).toMatchObject({ status: 'answered', answeredBy: 'manager' });
  });

  it('a dúvida escrita (`DÚVIDA:`) vai ao gestor, como sempre', async () => {
    const b = await club('ai-texto', { gate: 'ai' });
    const { id, work } = await b.begin();
    await b.writeDoubt(work);
    expect(b.doubts().map((s) => s.staffId)).toEqual(['gio-1']);
    expect((await b.get(id)).question).toMatchObject({ source: 'text', status: 'open' });
  });

  it('resposta de número fora da faixa ou que não é número: 400 com a faixa, nada vai à conversa e a dúvida segue aberta', async () => {
    const b = await club('ai-faixa', { gate: 'ai' });
    const { id, work } = await b.begin();
    await b.ask(work, FREE);
    const [d] = b.doubts();
    const q = (await b.get(id)).question!;
    for (const bad of ['500', '9', 'muitas', '', '20 linhas', '1e2']) {
      await expect(b.svc.answerQuestion('p', id, { staffId: 'gio-1', sessionId: d!.session }, { questionId: q.id, answers: { 'Qual o nome da tabela?': 'x', 'Quantas linhas por página?': bad } })).rejects.toThrow(/número de 10 a 100/);
    }
    expect(b.h.answeredAsks).toEqual([]);
    expect((await b.get(id)).question).toMatchObject({ status: 'open' });
  });

  it('sem resposta em 30 min a dúvida escala ao dono (a escalada não mudou)', async () => {
    const b = await club('ai-escala', { gate: 'ai' });
    const { id, work } = await b.begin();
    await b.ask(work, FREE);
    await b.svc.tick(new Date(Date.now() + ESCALATE_AFTER_MS + 60_000));
    expect((await b.get(id)).question).toMatchObject({ status: 'escalated' });
  });
});

describe("'ai' sem gestor: o revisor do quadro; sem ele, o dono", () => {
  it('card do dono e sem revisor do quadro: onAsk devolve false e nada é enviado; a dúvida escrita também não vai a ninguém', async () => {
    const b = await club('ai-sem-ninguem', { gate: 'ai' });
    const { id, work } = await b.begin(null);
    expect(await b.ask(work, CHOICE)).toBe(false);
    expect(await b.ask(work, FREE, 'req-2')).toBe(false);
    await b.writeDoubt(work);
    expect(b.h.sent.filter((s) => s.text.startsWith('[Dúvida'))).toEqual([]);
    expect((await b.get(id)).question).toBeUndefined();
  });

  it('card do dono com revisor do quadro: a dúvida vai a ele, numa conversa só de resposta, e só ele responde, por essa conversa', async () => {
    const b = await club('ai-quadro', { gate: 'ai', board: 'rui-1' });
    const { id, work } = await b.begin(null);
    expect(await b.ask(work, FREE)).toBe(true);
    const [d] = b.doubts();
    expect(d).toMatchObject({ staffId: 'rui-1', reviewOnly: true });
    const q = (await b.get(id)).question!;
    expect(q).toMatchObject({ source: 'ask', status: 'open', to: 'board', reviewerId: 'rui-1', managerSession: d!.session });
    await expect(b.svc.answerQuestion('p', id, { staffId: 'gio-1', sessionId: d!.session }, { questionId: q.id, answers: { 'Qual o nome da tabela?': 'x' } })).rejects.toThrow(TaskForbiddenError);
    await expect(b.svc.answerQuestion('p', id, { staffId: 'rui-1', sessionId: 'outra' }, { questionId: q.id, answers: { 'Qual o nome da tabela?': 'x' } })).rejects.toThrow(/responda pela conversa em que a dúvida chegou/);
    await b.svc.answerQuestion('p', id, { staffId: 'rui-1', sessionId: d!.session }, { questionId: q.id, answers: { 'Qual o nome da tabela?': 'relatorios', 'Quantas linhas por página?': '20' } });
    expect((await b.get(id)).question).toMatchObject({ status: 'answered', answeredBy: 'manager' });
  });

  it('a dúvida escrita de card do dono vai ao revisor do quadro', async () => {
    const b = await club('ai-quadro-texto', { gate: 'ai', board: 'rui-1' });
    const { id, work } = await b.begin(null);
    await b.writeDoubt(work);
    expect(b.doubts().map((s) => s.staffId)).toEqual(['rui-1']);
    expect((await b.get(id)).question).toMatchObject({ source: 'text', to: 'board', status: 'open' });
  });
});

describe("'owner': toda dúvida vai direto ao dono", () => {
  it('a pergunta de escolha e a livre ficam com o dono (cartão da conversa): nada é enviado ao gestor e a tarefa não guarda dúvida', async () => {
    const b = await club('owner-ask', { gate: 'owner', board: 'rui-1' });
    const { id, work } = await b.begin();
    expect(await b.ask(work, CHOICE)).toBe(false);
    expect(await b.ask(work, FREE, 'req-2')).toBe(false);
    expect(b.h.sent.filter((s) => s.text.startsWith('[Dúvida'))).toEqual([]);
    expect((await b.get(id)).question).toBeUndefined();
  });

  it('a dúvida escrita nasce escalada ao dono, sem passar pelo gestor, e a tarefa não entrega', async () => {
    const b = await club('owner-texto', { gate: 'owner' });
    const { id, work } = await b.begin();
    await b.writeDoubt(work);
    expect(b.h.sent.filter((s) => s.text.startsWith('[Dúvida'))).toEqual([]);
    const t = await b.get(id);
    expect(t.question).toMatchObject({ source: 'text', status: 'escalated' });
    expect(t.question!.managerSession).toBeUndefined();
    expect(t.history.at(-1)!.note).toContain('direto para você');
    expect(t.status).toBe('doing');
  });
});

describe('sem o portão: o comportamento de sempre', () => {
  it('a escolha vai ao gestor; a pergunta livre fica com o dono', async () => {
    const b = await club('legado');
    const { id, work } = await b.begin();
    expect(await b.ask(work, FREE)).toBe(false);
    expect(b.doubts()).toEqual([]);
    expect(await b.ask(work, CHOICE, 'req-2')).toBe(true);
    expect(b.doubts().map((s) => s.staffId)).toEqual(['gio-1']);
    expect((await b.get(id)).question).toMatchObject({ source: 'ask', status: 'open' });
  });

  it('card do dono: nenhuma pergunta vai a ninguém, mesmo com revisor do quadro', async () => {
    const b = await club('legado-dono', { board: 'rui-1' });
    const { work } = await b.begin(null);
    expect(await b.ask(work, CHOICE)).toBe(false);
    expect(b.doubts()).toEqual([]);
  });
});

describe("'owner' e a dúvida sobre um 🔴 da reprovação: vai ao dono, não ao revisor que reprovou", () => {
  const R1 = 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug';
  const R2 = 'R2 | b.ts:2 | sem teste | existir tests/b.test.ts verde | bug';
  const REJECT = ['REPROVADO', '', '🔴 a.ts:1 quebra com lista vazia', '', '🔴 b.ts:2 sem teste', '', '🟡 c.ts:3 nome ruim', '', ['[BLOQUEADORES]', R1, R2, '[/BLOQUEADORES]'].join('\n')].join('\n');

  it('a dúvida que abre com o id de um 🔴 é escalada ao dono: o revisor que reprovou e o gestor não recebem nada e a tarefa segue parada', async () => {
    const b = await club('owner-vermelho', { gate: 'owner' });
    const t = (await b.svc.create('p', { acceptance: '1. ok', title: 'Exportar CSV', description: 'Faça a exportação', staffId: 'ana-1', reviewerId: 'rui-1' }, 'gio-1', 'gio-s'))!;
    await b.svc.start('p', t.id);
    const work = (await b.get(t.id)).sessionId!;
    b.h.texts[work] = 'Fiz a exportação.';
    await b.svc.onTurnDone(work);
    const review = (await b.get(t.id)).review!.sessionId!;
    b.h.texts[review] = REJECT;
    await b.svc.onTurnDone(review);
    expect((await b.get(t.id)).rejections).toHaveLength(1);
    expect((await b.get(t.id)).status).toBe('doing');

    b.h.texts[work] = 'DÚVIDA: R2 — o pedido manda não mexer em b.ts, mas o 🔴 pede teste lá. Qual vale?';
    await b.svc.onTurnDone(work);
    const t2 = await b.get(t.id);
    expect(t2.question).toMatchObject({ to: 'reviewer', reviewerId: 'rui-1', status: 'escalated' });
    expect(b.h.sent.filter((s) => s.text.startsWith('[Dúvida'))).toEqual([]);
    expect(t2.status).toBe('doing');
  });
});

describe('a frase que a Ana lê sobre para onde vai a dúvida segue a política', () => {
  it("'owner': a frase diz que a dúvida vai ao dono, não ao gestor", async () => {
    const b = await club('linha-owner', { gate: 'owner' });
    await b.begin();
    const text = b.h.sent.find((s) => s.staffId === 'ana-1')!.text;
    expect(text).toContain('vai direto para o dono');
    expect(text).not.toContain('vai para Gio');
  });

  it("'ai' sem gestor com revisor do quadro: a frase diz que a dúvida vai ao revisor do quadro", async () => {
    const b = await club('linha-quadro', { gate: 'ai', board: 'rui-1' });
    await b.begin(null);
    const text = b.h.sent.find((s) => s.staffId === 'ana-1')!.text;
    expect(text).toContain('vai para Rui, o revisor do quadro');
  });
});

describe('o portão na política e no formato da dúvida', () => {
  it('os presets gravam: auto e supervisionado em "ai", manual em "owner"; portão avulso vira custom e mantém o resto', () => {
    const cur = legacyPolicy(false);
    expect(applyFlowInput(cur, { mode: 'auto' })).toMatchObject({ mode: 'auto', doubts: 'ai' });
    expect(applyFlowInput(cur, { mode: 'supervised' })).toMatchObject({ mode: 'supervised', doubts: 'ai' });
    expect(applyFlowInput(cur, { mode: 'manual' })).toMatchObject({ mode: 'manual', doubts: 'owner' });
    expect(applyFlowInput(cur, { doubts: 'owner' })).toMatchObject({ mode: 'custom', doubts: 'owner', plan: 'owner', completion: 'ai' });
    expect(applyFlowInput(cur, { plan: 'ai' })).not.toHaveProperty('doubts');
  });

  it('o corpo aceita só "ai" ou "owner", sozinho ou com os outros portões, nunca com o preset', () => {
    expect(FlowPolicyInput.safeParse({ doubts: 'ai' }).success).toBe(true);
    expect(FlowPolicyInput.safeParse({ doubts: 'sempre' }).success).toBe(false);
    expect(FlowPolicyInput.safeParse({ mode: 'auto', doubts: 'ai' }).success).toBe(false);
  });

  it('forManager: a escolha leva as opções; texto e número, `kind` e o que a tela mostraria', () => {
    const qs = parseQuestions({
      questions: [
        { question: 'Banco?', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
        { question: 'Nome?', kind: 'text', description: 'snake_case' },
        { question: 'Quantas?', kind: 'number', min: 1, max: 5, unit: 'itens' },
      ],
    })!;
    expect(qs.map(forManager)).toEqual([
      { question: 'Banco?', options: ['A', 'B'], multiSelect: true },
      { question: 'Nome?', options: [], kind: 'text', hint: 'snake_case' },
      { question: 'Quantas?', options: [], kind: 'number', min: 1, max: 5, hint: 'número de 1 a 5 itens' },
    ]);
  });
});
