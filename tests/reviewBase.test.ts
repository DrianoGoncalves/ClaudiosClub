import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BLOCKERS_FORMAT, criterionItems, lockOf, ownerItemsOf, parseBase, parseBlockers, splitBlockers, type BlockerLock } from '../server/reviewBlockers';
import { REVIEW_RUBRIC } from '../server/deliveryRules';
import { TaskService } from '../server/tasks';
import type { ChatSnapshot, Engine, Rejection, ReviewBlocker, StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// A base de cada 🔴 (t-a4ffae): o bloco do revisor ganha o 5º campo (item N do critério, bug, regressão, segurança ou conferência do dono). 🔴 sem base válida vira 🟡 e não reprova; a conferência do dono
// não reprova e fica gravada na tarefa. Bloco em que NENHUM 🔴 traz o campo é o formato antigo: o Club pede de novo uma vez (recoverReview) e só na segunda vez sem base rebaixa. Revisor Claude e Codex.

let root: string;
let n = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-review-base-'));
});
afterAll(() => removeTemp(root));

const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
const L = {
  bug: 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde | bug',
  noBase: 'R1 | a.ts:1 | quebra com lista vazia | rodar tests/a.test.ts e ficar verde',
  item1: 'R1 | a.ts:1 | falta o item do critério | ver o console sem erro | item 1',
  item9: 'R2 | b.ts:2 | exige print em 360 | abrir a tela em 360 | item 9',
  owner: 'R3 | deploy.yml:1 | staging logado | abrir o staging com login de tenant e ver o card | conferência do dono',
};
const reject = (...lines: string[]) => ['REPROVADO', '', '🔴 a.ts:1 quebra', '', block(...lines)].join('\n');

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
    said: new Map<string, string>(),
    k: 0,
  };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text, _force, _override, reviewOnly) => {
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
    lastText: (session) => h.said.get(session) ?? null,
    snapshot: async (_p, session) => ({ sessionId: session, history: h.said.has(session) ? [{ kind: 'assistant', id: 'a1', text: h.said.get(session)!, at: null }] : [], live: null }) as unknown as ChatSnapshot,
    notify: async (_p, to, text) => {
      h.told.push({ to, text });
    },
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
    closeIfIdle: async () => true,
    flow: { get: async () => null } as never,
  });
  return {
    h,
    svc,
    get: async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!,
    reviews: () => h.sent.filter((s) => s.staffId === 'rev-1' && s.reviewOnly),
    toWork: (work: string) => h.sentTo.filter((m) => m.session === work),
  };
}
type Club = Awaited<ReturnType<typeof club>>;

/** A Ana entrega (pedida pela Giovana) e a revisão abre. `acceptance` null: card sem critério de pronto. */
async function delivered(b: Club, acceptance: string | null = 'Sem erro no console') {
  const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', ...(acceptance && { acceptance }), staffId: 'ana-1', reviewerId: 'rev-1' }, 'gio-1', 'gio-s'))!;
  await b.svc.start('p', t.id);
  const work = (await b.get(t.id)).sessionId!;
  await b.svc.onTurnDone(work);
  return { id: t.id, work, review: (await b.get(t.id)).review!.sessionId };
}

async function answer(b: Club, session: string, text: string) {
  b.h.said.set(session, text);
  await b.svc.onTurnDone(session);
}

describe('parseBase e o campo no bloco', () => {
  it.each([
    ['item 3', { base: 'criterio', item: 3 }],
    ['Critério 12', { base: 'criterio', item: 12 }],
    ['item 2 do critério de pronto', { base: 'criterio', item: 2 }],
    ['**bug**', { base: 'bug' }],
    ['Regressão', { base: 'regressao' }],
    ['segurança', { base: 'seguranca' }],
    ['Conferência do dono', { base: 'dono' }],
    ['conferencia do dono', { base: 'dono' }],
  ])('%s é base', (cell, base) => expect(parseBase(cell)).toEqual(base));

  it.each(['', 'preferência', 'item', 'item x', 'bug de estilo', 'rodar o teste'])('"%s" não é base', (cell) => expect(parseBase(cell)).toBeNull());

  it('o 5º campo vira base; o 4º sozinho continua sendo o "como provar" (bloco de antes do campo)', () => {
    const p = parseBlockers(block(L.bug, 'R2 | b.ts:2 | sem teste | existir o teste | item 2', 'R3 | c.ts:3 | usa a ou b | prova com | e com | mais', L.noBase.replace('R1', 'R4')));
    expect(p.status).toBe('ok');
    expect(p.blockers.map((b) => [b.id, b.base, b.item, b.proof])).toEqual([
      ['R1', 'bug', undefined, 'rodar tests/a.test.ts e ficar verde'],
      ['R2', 'criterio', 2, 'existir o teste'],
      ['R3', undefined, undefined, 'prova com | e com | mais'],
      ['R4', undefined, undefined, 'rodar tests/a.test.ts e ficar verde'],
    ]);
    // O bloco antigo (4 campos) segue sem erro e sem as chaves novas.
    expect(Object.keys(p.blockers[3]!)).toEqual(['id', 'where', 'problem', 'proof']);
  });

  it('ownerItemsOf lê só as linhas de conferência do dono, de qualquer veredito', () => {
    expect(ownerItemsOf(`APROVADO\n${block(L.owner)}`).map((b) => b.id)).toEqual(['R3']);
    expect(ownerItemsOf(block(L.bug, L.owner)).map((b) => b.id)).toEqual(['R3']);
    expect(ownerItemsOf('APROVADO')).toEqual([]);
    expect(ownerItemsOf(null)).toEqual([]);
  });
});

describe('criterionItems', () => {
  it('numerado por linha, por lista, no meio do texto e em texto corrido', () => {
    expect([...criterionItems('1. Um\n2. Dois\n   continua\n3) Três')]).toEqual([1, 2, 3]);
    expect([...criterionItems('- um\n- dois')]).toEqual([1, 2]);
    expect([...criterionItems('1. Um; 2. Dois; 4. fora de sequência')]).toEqual([1, 2]);
    expect([...criterionItems('Sem erro no console')]).toEqual([1]);
    expect([...criterionItems('v1.5 e 3.5 segundos')]).toEqual([1]);
  });
  it('sem critério: nenhum item', () => {
    expect([...criterionItems(null)]).toEqual([]);
    expect([...criterionItems('  \n ')]).toEqual([]);
  });
});

describe('splitBlockers', () => {
  const b = (id: string, base?: ReviewBlocker['base'], item?: number): ReviewBlocker => ({ id, where: 'a.ts:1', problem: 'p', proof: 'q', ...(base && { base }), ...(item !== undefined && { item }) });
  const acc = '1. Primeiro\n2. Segundo';

  it('base válida reprova: bug, regressão, segurança e item que existe no critério', () => {
    const s = splitBlockers([b('R1', 'bug'), b('R2', 'regressao'), b('R3', 'seguranca'), b('R4', 'criterio', 2)], acc);
    expect(s.reprovam.map((x) => x.id)).toEqual(['R1', 'R2', 'R3', 'R4']);
    expect(s.rebaixados).toEqual([]);
  });
  it('sem base: rebaixado', () => {
    const s = splitBlockers([b('R1')], acc);
    expect(s.reprovam).toEqual([]);
    expect(s.rebaixados).toEqual([{ blocker: b('R1'), why: 'sem base válida' }]);
  });
  it('item inexistente no critério: rebaixado', () => {
    const s = splitBlockers([b('R1', 'criterio', 9), b('R2', 'criterio', 1)], acc);
    expect(s.reprovam.map((x) => x.id)).toEqual(['R2']);
    expect(s.rebaixados.map((x) => [x.blocker.id, x.why])).toEqual([['R1', 'o critério de pronto não tem o item 9']]);
  });
  it('card sem critério: só bug, regressão, segurança e dono valem; item N é rebaixado', () => {
    const s = splitBlockers([b('R1', 'criterio', 1), b('R2', 'bug'), b('R3', 'dono')], null);
    expect(s.reprovam.map((x) => x.id)).toEqual(['R2']);
    expect(s.dono.map((x) => x.id)).toEqual(['R3']);
    expect(s.rebaixados.map((x) => [x.blocker.id, x.why])).toEqual([['R1', 'a tarefa não tem critério de pronto']]);
  });
  it('bloqueio gravado antes do campo existir (sem base) é lido sem erro', () => {
    expect(() => splitBlockers([{ id: 'R1', where: 'a', problem: 'p', proof: 'q' }], acc)).not.toThrow();
  });
});

describe('o texto do pedido guarda as palavras das bases e da conferência do dono', () => {
  it.each(['item N', 'bug', 'regressão', 'segurança', 'conferência do dono', 'rebaixado', 'pedida de novo'])('o formato do bloco cita "%s"', (word) => expect(BLOCKERS_FORMAT).toContain(word));
  it('a rubrica cita a base e a conferência do dono, sem a palavra "revisor" (a ficha do Codex a proíbe)', () => {
    expect(REVIEW_RUBRIC).toContain('conferência do dono');
    expect(REVIEW_RUBRIC).toContain('base');
    expect(REVIEW_RUBRIC).not.toMatch(/revisor/i);
  });
});

describe.each(['claude', 'codex'] as const)('decisão pela base, revisor no %s', (engine) => {
  it('o pedido de revisão explica as bases e a conferência do dono', async () => {
    const b = await club(engine);
    await delivered(b);
    const text = b.reviews()[0]!.text;
    for (const word of ['5 campos', 'item N', 'bug', 'regressão', 'segurança', 'conferência do dono', 'rebaixado']) expect(text).toContain(word);
    expect(text).toContain('R1 | arquivo:linha | o problema, em uma frase | como provar que foi corrigido (comando, teste ou o que ver no código) | base');
  });

  it('base válida: reprova, grava a base e manda o ajuste', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.item1));
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections![0]!.blockers).toEqual([expect.objectContaining({ id: 'R1', base: 'criterio', item: 1 })]);
    const msg = b.toWork(work).at(-1)!.text;
    expect(msg).toContain('Base: item do critério de pronto 1');
    expect(msg).toContain('`R1: prova inviável — ');
  });

  it('nenhum 🔴 com o campo de base: o Club pede de novo uma vez, sem reprovar nem ir ao executor', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.noBase));
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.rejections).toBeUndefined();
    expect(t.reworkRounds).toBeUndefined();
    expect(t.review).toMatchObject({ reasked: true });
    expect(b.toWork(work)).toEqual([]);
    expect(b.reviews()).toHaveLength(2);
    expect(b.reviews()[1]!.text).toContain('sem o campo de base em nenhum 🔴');
    expect(b.reviews()[1]!.text).toContain('| base');
  });

  it('a segunda resposta também sem base: rebaixa, aprova e avisa quem pediu com os rebaixados; história com a nota', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.noBase));
    const second = (await b.get(id)).review!.sessionId;
    b.h.told.length = 0;
    await answer(b, second, reject(L.noBase));
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.rejections).toBeUndefined();
    expect(t.review).toMatchObject({ verdict: 'approved' });
    expect(b.reviews()).toHaveLength(2); // sem terceira conversa
    expect(b.toWork(work)).toEqual([]);
    expect(t.history.some((e) => /nenhum 🔴 tem base que reprove; rebaixados a 🟡: R1 \(quebra com lista vazia\): sem base válida/.test(e.note ?? ''))).toBe(true);
    const told = b.h.told.filter((m) => m.to === 'gio-1' && /rebaixados a 🟡|Rebaixados a 🟡/.test(m.text));
    expect(told).toHaveLength(1);
    expect(told[0]!.text).toContain('R1 (quebra com lista vazia): sem base válida');
  });

  it('base presente mas inválida (item que o critério não tem): rebaixa direto, sem repergunta', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    await answer(b, review, reject(L.item9));
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.rejections).toBeUndefined();
    expect(b.reviews()).toHaveLength(1);
    expect(t.history.some((e) => /rebaixados a 🟡: R2 \(exige print em 360\): o critério de pronto não tem o item 9/.test(e.note ?? ''))).toBe(true);
  });

  it('card sem critério de pronto: item N rebaixa direto', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b, null);
    await answer(b, review, reject(L.item1));
    expect(await b.get(id)).toMatchObject({ status: 'done' });
    expect(b.reviews()).toHaveLength(1);
  });

  it('misto: reprova só pelos 🔴 com base válida; o rebaixado e a conferência do dono vão ao executor só como aviso', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.bug, L.item9, L.owner));
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections![0]!.blockers.map((x) => x.id)).toEqual(['R1']);
    // A conferência do dono já fica na tarefa, na mesma escrita da reprovação.
    expect(t.ownerChecks!.items.map((x) => x.id)).toEqual(['R3']);
    const msg = b.toWork(work).at(-1)!.text;
    expect(msg).toContain('- [ ] R1');
    expect(msg).not.toContain('- [ ] R2');
    expect(msg).not.toContain('- [ ] R3');
    expect(msg).toContain('Rebaixados a 🟡');
    expect(msg).toContain('Conferência do dono (não é sua e não reprova');
  });

  it('misto e a revisão seguinte aprova sem repetir a linha do dono: a pendência da 1ª rodada segue na tarefa e o revisor a vê', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.bug, L.owner));
    expect((await b.get(id)).ownerChecks!.items.map((x) => x.id)).toEqual(['R3']);

    await b.svc.onTurnDone(work); // o executor corrige e reentrega
    const second = (await b.get(id)).review!.sessionId;
    expect(second).not.toBe(review);
    expect(b.reviews().at(-1)!.text).toContain('Conferência do dono já registrada na tarefa');
    expect(b.reviews().at(-1)!.text).toContain('R3 — staging logado');
    await answer(b, second, 'APROVADO\n🟢 tudo certo');
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.ownerChecks!.items).toEqual([expect.objectContaining({ id: 'R3', base: 'dono', problem: 'staging logado' })]);
  });

  it('o mesmo item repetido na rodada seguinte (outro id) não duplica a pendência', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.bug, L.owner));
    await b.svc.onTurnDone(work);
    const second = (await b.get(id)).review!.sessionId;
    await answer(b, second, `APROVADO\n\n${block(L.owner.replace('R3', 'R5'))}`);
    expect((await b.get(id)).ownerChecks!.items.map((x) => x.id)).toEqual(['R5']);
  });

  it('sem base na resposta do re-pedido por falta de veredito: não aprova nem rebaixa; vai a "não conseguiu revisar"', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, 'Estou conferindo o diff.'); // sem veredito
    await b.svc.tick(new Date(Date.now() + 60 * 60_000), 'p'); // a cobrança re-pede em conversa nova
    const again = (await b.get(id)).review!;
    expect(again).toMatchObject({ reasked: true, reaskKind: 'no-verdict' });
    await answer(b, again.sessionId, reject(L.noBase));
    const t = await b.get(id);
    expect(t.status).toBe('review');
    expect(t.review!.protocolFail).toBeTruthy();
    expect(t.rejections).toBeUndefined();
    expect(b.toWork(work)).toEqual([]);
  });

  it('só conferência do dono no REPROVADO: não reprova, a entrega é aprovada e a pendência fica na tarefa', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(L.owner));
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.rejections).toBeUndefined();
    expect(b.toWork(work)).toEqual([]);
    expect(t.ownerChecks).toMatchObject({ reviewer: { staffId: 'rev-1', name: 'Rui' }, items: [{ id: 'R3', base: 'dono', problem: 'staging logado', proof: 'abrir o staging com login de tenant e ver o card' }] });
    expect(t.ownerChecks!.deliveryAt).toBe(t.delivery!.at);
    expect(b.reviews()).toHaveLength(1); // base presente: sem repergunta
  });

  it('APROVADO com linha de conferência do dono: aprova e grava a pendência (só as linhas do dono)', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    await answer(b, review, `APROVADO\n🟡 a.ts:1 nome\n\n${block(L.bug, L.owner)}`);
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.ownerChecks!.items.map((x) => x.id)).toEqual(['R3']);
  });

  it('APROVADO sem bloco não deixa pendência', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    await answer(b, review, 'APROVADO\n🟢 tudo certo');
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.ownerChecks).toBeUndefined();
  });

  it('o dono marca e desmarca o item pela rota owner-check: grava, persiste e não move o card', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    await answer(b, review, reject(L.owner));
    const before = await b.get(id);
    expect(before.ownerChecks!.checked).toBeUndefined();

    const marked = (await b.svc.checkOwnerItem('p', id, true, { item: 'R3', done: true }))!;
    expect(marked.status).toBe('done');
    expect(Object.keys(marked.ownerChecks!.checked!)).toEqual(['R3']);
    expect((await b.get(id)).ownerChecks!.checked!.R3).toBeTruthy(); // lido de novo do disco

    const again = (await b.svc.checkOwnerItem('p', id, true, { item: 'R3', done: true }))!; // repetido: nada muda
    expect(again.ownerChecks!.checked).toEqual(marked.ownerChecks!.checked);
    expect(again.history).toHaveLength(marked.history.length);

    const reopened = (await b.svc.checkOwnerItem('p', id, true, { item: 'R3', done: false }))!;
    expect(reopened.ownerChecks!.checked).toBeUndefined();
    expect(reopened.ownerChecks!.items.map((x) => x.id)).toEqual(['R3']);
  });

  it('owner-check: só pela tela, só item que a conferência tem, corpo estrito', async () => {
    const b = await club(engine);
    const { id, review } = await delivered(b);
    await answer(b, review, reject(L.owner));
    await expect(b.svc.checkOwnerItem('p', id, false, { item: 'R3', done: true })).rejects.toThrow(/Claudio/);
    await expect(b.svc.checkOwnerItem('p', id, true, { item: 'R9', done: true })).rejects.toThrow(/R9/);
    await expect(b.svc.checkOwnerItem('p', id, true, { item: 'R3' })).rejects.toThrow(/done/);
    await expect(b.svc.checkOwnerItem('p', id, true, { item: 'R3', done: true, extra: 1 })).rejects.toThrow();
    expect(await b.svc.checkOwnerItem('p', 't-nada00', true, { item: 'R3', done: true })).toBeNull();
    expect((await b.get(id)).ownerChecks!.checked).toBeUndefined();
  });
});

// A trava de id novo (t-81c9c6): da 3ª revisão do card em diante só reprova o que já estava aberto (mesmo id), o item do critério e a segurança; 🔴 com id novo vira 🟡 e follow-up.
describe('trava de id novo (lockOf e splitBlockers)', () => {
  const b = (id: string, base: ReviewBlocker['base'], extra: Partial<ReviewBlocker> = {}): ReviewBlocker => ({ id, where: 'a.ts:1', problem: 'p', proof: 'q', base, ...(base === 'criterio' && { item: 1 }), ...extra });
  const lock: BlockerLock = { open: ['R4'], round: 3, premiseMissing: false };

  it('id novo de bug e regressão é rebaixado com follow-up; o aberto, o item do critério e a segurança seguem reprovando', () => {
    const s = splitBlockers([b('R4', 'bug'), b('R5', 'bug'), b('R6', 'regressao'), b('R7', 'criterio'), b('R8', 'seguranca')], 'Um item', lock);
    expect(s.reprovam.map((x) => x.id)).toEqual(['R4', 'R7', 'R8']);
    expect(s.rebaixados.map((x) => [x.blocker.id, x.followUp])).toEqual([['R5', true], ['R6', true]]);
    expect(s.rebaixados[0]!.why).toContain('id novo na 3ª revisão');
  });
  it('sem a trava, id novo reprova como sempre', () => {
    expect(splitBlockers([b('R4', 'bug'), b('R5', 'bug')], 'Um item').reprovam.map((x) => x.id)).toEqual(['R4', 'R5']);
  });
  it('a premissa que falta reprova mesmo com id novo (o Club confere a linha); com a linha presente, não', () => {
    const missing = b('R5', 'bug', { problem: 'a resposta não traz a linha PREMISSA:' });
    expect(splitBlockers([missing], null, { ...lock, premiseMissing: true }).reprovam.map((x) => x.id)).toEqual(['R5']);
    expect(splitBlockers([missing], null, lock).rebaixados.map((x) => x.blocker.id)).toEqual(['R5']);
  });
  it('base inválida continua rebaixando sem follow-up', () => {
    const s = splitBlockers([b('R5', undefined), b('R6', 'criterio', { item: 9 })], 'Um item', lock);
    expect(s.rebaixados.map((x) => [x.blocker.id, x.followUp])).toEqual([['R5', undefined], ['R6', undefined]]);
  });

  const rej = (round: number, ids: string[], extra: Partial<Rejection> = {}): Rejection => ({ round, at: '', deliveryAt: null, reviewer: { staffId: 'rev-1', name: 'Rui', sessionId: 's' }, block: 'ok', blockers: ids.map((id) => b(id, 'bug')), ...extra });
  it('lockOf: só da 3ª revisão (2 reprovações) e só com ids para comparar', () => {
    expect(lockOf({ reworkRounds: 1, rejections: [rej(1, ['R1'])] })).toBeUndefined();
    expect(lockOf({ reworkRounds: 2, rejections: [rej(1, ['R1']), rej(2, ['R2'])] })).toEqual({ open: ['R2'], round: 3, premiseMissing: true });
    expect(lockOf({ reworkRounds: 4, rejections: [rej(3, ['R2']), rej(4, ['R3'])] })).toMatchObject({ round: 5 });
    expect(lockOf({ reworkRounds: 2, rejections: [rej(1, ['R1']), rej(2, [], { block: 'absent' })] })).toBeUndefined();
    expect(lockOf({ reworkRounds: 2, rejections: [rej(1, ['R1']), rej(2, ['R2'], { reply: { text: 'PREMISSA: x — observação: y', cited: ['R2'] } as Rejection['reply'] })] })).toMatchObject({ premiseMissing: false });
  });
});

describe.each(['claude', 'codex'] as const)('trava de id novo na 3ª revisão, revisor no %s', (engine) => {
  const line = (id: string, base = 'bug', problem = 'outro problema') => `${id} | b.ts:2 | ${problem} | rodar tests/b.test.ts e ficar verde | ${base}`;
  const verdictOf = (t: { review?: { sessionId: string } | null; delivery?: { at: string } | null }) => ({ sessionId: t.review!.sessionId, deliveryAt: t.delivery?.at ?? null });

  /** Chega à 3ª revisão: a 1ª reprova R1 e a 2ª reprova R4 (id novo na 2ª ainda reprova). Devolve a conversa da 3ª. */
  async function third(b: Club) {
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(line('R1')));
    await b.svc.onTurnDone(work);
    const second = (await b.get(id)).review!.sessionId;
    await answer(b, second, reject(line('R4')));
    expect((await b.get(id)).rejections!.map((r) => r.blockers.map((x) => x.id))).toEqual([['R1'], ['R4']]);
    await b.svc.onTurnDone(work);
    return { id, work, third: (await b.get(id)).review!.sessionId };
  }

  it('o pedido da 3ª revisão diz que id novo vira follow-up; o da 1ª e o da 2ª não', async () => {
    const b = await club(engine);
    const { id } = await third(b);
    const texts = b.reviews().map((r) => r.text);
    expect(texts).toHaveLength(3);
    for (const text of texts.slice(0, 2)) expect(text).not.toContain('revisão deste card: daqui em diante');
    expect(texts[2]).toContain('Esta é a 3ª revisão deste card: daqui em diante só reprova o item que já estava aberto na reprovação anterior (mesmo id)');
    expect(texts[2]).toContain('com id novo o Claudio’s Club rebaixa a 🟡: ele não reprova e vira follow-up para quem pediu o card decidir');
    expect((await b.get(id)).followUps).toBeUndefined();
  });

  it('R4 aberto e R5 novo: reprova só o R4, o R5 vira 🟡 e um follow-up fica no card', async () => {
    const b = await club(engine);
    const { id, work, third: session } = await third(b);
    await answer(b, session, reject(line('R4', 'bug', 'o mesmo problema'), line('R5')));
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections!.at(-1)!.blockers.map((x) => x.id)).toEqual(['R4']);
    const msg = b.toWork(work).at(-1)!.text;
    expect(msg).toContain('- [ ] R4');
    expect(msg).not.toContain('- [ ] R5');
    expect(msg).toContain('R5 (outro problema): id novo na 3ª revisão');
    expect(t.followUps).toHaveLength(1);
    expect(t.followUps![0]).toMatchObject({ by: 'rev-1', to: 'manager', status: 'open', recommendation: 'worth' });
    expect(t.followUps![0]!.text).toContain('R5 | b.ts:2 | outro problema');
    expect(t.followUps![0]!.text).not.toContain('R4 |');
  });

  it('só id novo (os anteriores resolvidos): a revisão não reprova, aprova e o item novo vira follow-up', async () => {
    const b = await club(engine);
    const { id, work, third: session } = await third(b);
    const before = (await b.get(id)).rejections!.length;
    await answer(b, session, reject(line('R5')));
    const t = await b.get(id);
    expect(t.status).toBe('done');
    expect(t.review).toMatchObject({ verdict: 'approved' });
    expect(t.rejections).toHaveLength(before);
    expect(b.toWork(work).at(-1)!.text).not.toContain('R5');
    expect(t.followUps).toHaveLength(1);
    expect(t.followUps![0]!.text).toContain('R5 | b.ts:2 | outro problema');
    expect(t.history.some((e) => /rebaixados a 🟡: R5 \(outro problema\): id novo na 3a revisão/.test(e.note ?? ''))).toBe(true);
  });

  it('item do critério e segurança com id novo seguem reprovando, sem follow-up', async () => {
    const b = await club(engine);
    const { id, third: session } = await third(b);
    await answer(b, session, reject(line('R5', 'item 1'), line('R6', 'segurança', 'sem validação')));
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections!.at(-1)!.blockers.map((x) => x.id)).toEqual(['R5', 'R6']);
    expect(t.followUps).toBeUndefined();
  });

  it('na 1ª e na 2ª revisão o id novo reprova como hoje, sem follow-up', async () => {
    const b = await club(engine);
    const { id, work, review } = await delivered(b);
    await answer(b, review, reject(line('R1'), line('R2')));
    await b.svc.onTurnDone(work);
    const second = (await b.get(id)).review!.sessionId;
    await answer(b, second, reject(line('R1', 'bug', 'o mesmo'), line('R3')));
    const t = await b.get(id);
    expect(t.status).toBe('doing');
    expect(t.rejections!.map((r) => r.blockers.map((x) => x.id))).toEqual([['R1', 'R2'], ['R1', 'R3']]);
    expect(t.followUps).toBeUndefined();
  });

  it('o veredito reaplicado (reapplyVerdicts, mesma sessão) não duplica o follow-up', async () => {
    const b = await club(engine);
    const { id, third: session } = await third(b);
    const text = reject(line('R5'));
    await answer(b, session, text);
    const t = await b.get(id);
    expect(t.followUps).toHaveLength(1);
    // A varredura chama `decideRejection` de novo com o texto lido da conversa e o mesmo veredito.
    await (b.svc as unknown as { decideRejection(p: string, id: string, who: string, text: string, v: object): Promise<void> }).decideRejection('p', id, 'Rui', text, verdictOf(t));
    expect((await b.get(id)).followUps).toHaveLength(1);
  });
});