import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveCaller, SessionTokens } from '../server/callers';
import { TaskConflictError, TaskService, proposedCriterion } from '../server/tasks';
import type { Engine, StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// Card sem critério de pronto (t-57046b): começa pelo plano (`planFirst` forçado), a instrução do turno pede o bloco "Critério de pronto proposto:" e a aprovação do plano o grava como
// `acceptance`; sem bloco aproveitável a aprovação é recusada (409) e o card segue esperando o plano. Card com critério segue como sempre.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-criterion-'));
});
afterAll(() => removeTemp(root));

const profile = (id: string, name: string, extra: Partial<StaffProfile> = {}) => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, reportsTo: [], ...extra }) as StaffProfile;
const CRITERIO = '1. Exporta todas as linhas do filtro\n2. Conferência do dono: baixar o CSV no staging';
const PLAN = `Plano: 1) mexer em a.ts; 2) teste novo; riscos: nenhum.\n\n**Critério de pronto proposto:**\n${CRITERIO}`;
const PLAN_SEM = 'Plano: 1) mexer em a.ts; 2) teste novo; riscos: nenhum.';

async function club(dirName: string, engine: Engine = 'claude') {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'gio-1': profile('gio-1', 'Gio', { role: 'Orquestrador', engine }),
    'ana-1': profile('ana-1', 'Ana', { engine, reportsTo: ['gio-1'] }),
    // Ficha "só planeja" no Claude: o plano vem pelo cartão ExitPlanMode da conversa (`TaskService.onPlan`).
    'cla-1': profile('cla-1', 'Cla', { engine: 'claude', autonomy: 'plan', reportsTo: ['gio-1'] }),
  };
  const h = { sent: [] as Array<{ staffId: string; text: string }>, cards: new Set<string>(), answered: [] as string[], texts: {} as Record<string, string>, n: 0 };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text) => {
      h.sent.push({ staffId, text });
      return `${staffId}-${++h.n}`;
    },
    branchFor: async () => null,
    isWorking: () => false,
    sendTo: async (_p, sessionId) => sessionId,
    notify: async () => {},
    hasPlanCard: (s, r) => h.cards.has(`${s}|${r}`),
    answerPlan: (s, r) => {
      if (!h.cards.delete(`${s}|${r}`)) return false;
      h.answered.push(r);
      return true;
    },
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
    lastText: (s) => h.texts[s] ?? null,
    log: () => {},
  });
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  const tokens = new SessionTokens();
  const gio = () => {
    const r = resolveCaller(false, tokens.issue({ staffId: 'gio-1', projectId: 'p', sessionId: 'gio-s', engine }), tokens);
    return r.ok ? r.caller : null;
  };
  /** Cria o card de Ana, pedido por Gio (sem `acceptance` se `extra` não mandar), e o começa; devolve a conversa de trabalho. */
  const begin = async (extra: Record<string, unknown> = {}, staffId = 'ana-1') => {
    const t = (await svc.create('p', { title: 'Exportar CSV', description: 'Faça a exportação', staffId, ...extra }, 'gio-1', 'gio-s'))!;
    await svc.start('p', t.id);
    return { id: t.id, work: (await get(t.id)).sessionId! };
  };
  const endTurn = async (work: string, text: string) => {
    h.texts[work] = text;
    await svc.onTurnDone(work);
  };
  return { svc, h, get, gio, begin, endTurn };
}

describe('o critério proposto no plano (proposedCriterion)', () => {
  it('lê o bloco depois da última linha marcadora, com ou sem markdown, acento e dois-pontos', () => {
    for (const mark of ['Critério de pronto proposto:', '**Critério de pronto proposto:**', '## criterio de pronto proposto', '  CRITÉRIO DE PRONTO PROPOSTO  ']) {
      expect(proposedCriterion(`Plano.\n${mark}\n${CRITERIO}\n`)).toEqual({ criterion: CRITERIO });
    }
    // O último marcador vale (o plano pode citar o do primeiro na conversa).
    expect(proposedCriterion(`Critério de pronto proposto:\n1. velho\n\nCritério de pronto proposto:\n1. novo`)).toEqual({ criterion: '1. novo' });
  });

  it('recusa sem marcador, sem item numerado e acima de 2000 caracteres (sem cortar)', () => {
    expect(proposedCriterion(PLAN_SEM)).toMatchObject({ why: expect.stringContaining('Critério de pronto proposto') });
    expect(proposedCriterion('Plano.\nCritério de pronto proposto:\nfunciona bem')).toMatchObject({ why: expect.stringContaining('itens numerados') });
    expect(proposedCriterion('Plano.\nCritério de pronto proposto:\n')).toMatchObject({ why: expect.stringContaining('itens numerados') });
    expect(proposedCriterion(`Critério de pronto proposto:\n1. ${'x'.repeat(2000)}`)).toMatchObject({ why: expect.stringContaining('2000') });
    expect(proposedCriterion(`Critério de pronto proposto:\n1. ${'x'.repeat(1990)}`)).toHaveProperty('criterion');
  });
});

describe.each<Engine>(['claude', 'codex'])('card sem critério começa pelo plano: %s', (engine) => {
  it('o card sem `acceptance` nasce com planFirst, começa sem ir a Aguardar e a instrução pede o critério no plano', async () => {
    const b = await club(`inicio-${engine}`, engine);
    const { id } = await b.begin();
    const t = await b.get(id);
    expect(t.planFirst).toBe(true);
    expect(t.status).not.toBe('waiting');
    expect(t.waitReason ?? null).toBeNull();
    const text = b.h.sent.at(-1)!.text;
    expect(text).toContain('Esta tarefa pede o plano primeiro');
    expect(text).toContain('Critério de pronto proposto:');
  });

  it('`planFirst: false` explícito não vale sem critério (o critério ausente prevalece)', async () => {
    const b = await club(`falso-${engine}`, engine);
    const { id } = await b.begin({ planFirst: false });
    expect((await b.get(id)).planFirst).toBe(true);
  });

  it('com `acceptance`, e sem pedir plano, começa direto como sempre (sem planFirst, sem a instrução do critério)', async () => {
    const b = await club(`com-${engine}`, engine);
    const { id } = await b.begin({ acceptance: '1. Exporta tudo' });
    expect((await b.get(id)).planFirst).toBeUndefined();
    const text = b.h.sent.at(-1)!.text;
    expect(text).not.toContain('pede o plano primeiro');
    expect(text).not.toContain('Critério de pronto proposto:');
  });

  it('aprovar o plano com o bloco grava o critério em `acceptance` e segue a "fazendo"', async () => {
    const b = await club(`aprova-${engine}`, engine);
    const { id, work } = await b.begin();
    await b.endTurn(work, PLAN);
    expect((await b.get(id)).status).toBe('planning');
    const out = await b.svc.decidePlan('p', id, b.gio(), false, { decision: 'approve' });
    expect(out).toMatchObject({ status: 'doing', acceptance: CRITERIO, plan: PLAN });
    expect((await b.get(id)).acceptance).toBe(CRITERIO);
  });

  it('aprovar sem critério aproveitável é recusado (409) e o card segue esperando o plano', async () => {
    const b = await club(`recusa-${engine}`, engine);
    const { id, work } = await b.begin();
    await b.endTurn(work, PLAN_SEM);
    await expect(b.svc.decidePlan('p', id, b.gio(), false, { decision: 'approve' })).rejects.toThrow(/Critério de pronto proposto/);
    await expect(b.svc.decidePlan('p', id, null, true, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'planning', planWait: { text: PLAN_SEM } });
    expect(t.acceptance ?? null).toBeNull();
    expect(t.plan ?? null).toBeNull();
    // Recusar o plano segue valendo (pede o critério), e o plano novo com o bloco é aprovado.
    await b.svc.decidePlan('p', id, b.gio(), false, { decision: 'reject', reason: 'Falta o critério de pronto.' });
    await b.endTurn(work, PLAN);
    expect(await b.svc.decidePlan('p', id, b.gio(), false, { decision: 'approve' })).toMatchObject({ acceptance: CRITERIO });
  });
});

describe('o plano que chega pelo cartão ExitPlanMode', () => {
  it('sem critério aproveitável o cartão NÃO é respondido; com o bloco, é respondido e o critério é gravado', async () => {
    const b = await club('cartao');
    const { id, work } = await b.begin({}, 'cla-1');
    b.h.cards.add(`${work}|r1`);
    expect(await b.svc.onPlan(work, 'r1', PLAN_SEM)).toBe(true);
    await expect(b.svc.decidePlan('p', id, b.gio(), false, { decision: 'approve' })).rejects.toBeInstanceOf(TaskConflictError);
    expect(b.h.answered).toEqual([]);
    expect(b.h.cards.has(`${work}|r1`)).toBe(true);
    expect((await b.get(id)).status).toBe('planning');
    // Um plano novo, com o bloco, em outro cartão.
    await b.svc.decidePlan('p', id, b.gio(), false, { decision: 'reject', reason: 'Falta o critério de pronto.' });
    b.h.cards.add(`${work}|r2`);
    await b.svc.onPlan(work, 'r2', PLAN);
    const out = await b.svc.decidePlan('p', id, b.gio(), false, { decision: 'approve' });
    expect(out).toMatchObject({ status: 'doing', acceptance: CRITERIO });
    expect(b.h.answered).toContain('r2');
  });
});

describe('card que já tem critério', () => {
  it('aprovar não exige o bloco nem troca o critério', async () => {
    const b = await club('tem-criterio');
    const { id, work } = await b.begin({ acceptance: '1. Critério do pedido', planFirst: true });
    await b.endTurn(work, PLAN);
    const out = await b.svc.decidePlan('p', id, b.gio(), false, { decision: 'approve' });
    expect(out).toMatchObject({ status: 'doing', acceptance: '1. Critério do pedido' });
    const b2 = await club('tem-criterio-sem-bloco');
    const c = await b2.begin({ acceptance: '1. Critério do pedido', planFirst: true });
    await b2.endTurn(c.work, PLAN_SEM);
    expect(await b2.svc.decidePlan('p', c.id, b2.gio(), false, { decision: 'approve' })).toMatchObject({ status: 'doing', acceptance: '1. Critério do pedido' });
  });
});
