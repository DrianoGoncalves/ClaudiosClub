import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { staffMayPost } from '../server/apiPolicy';
import { readTasks, TaskConflictError, TaskError, TaskForbiddenError, TaskService } from '../server/tasks';
import { AUTO_REVIEW_ROUNDS, type StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// O dono reprova a entrega atual pelo painel (`TaskService.rejectByOwner`, `POST .../tasks/:id/owner-reject`): só pela tela, com motivo, itens opcionais (bloqueadores), 409 para entrega velha ou
// revisão automática em curso, idempotente pela chave, e vale com o limite de revisões automáticas atingido (sem mexer em `reviewRounds`).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-ownrej-'));
});
afterAll(() => removeTemp(root));

const person = (id: string, name: string, over: Partial<StaffProfile> = {}) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [], reportsTo: [], projectId: 'p', ...over }) as unknown as StaffProfile;
const R1 = 'R1 | a.ts:1 | quebrou o export | rode o teste do export | bug';
const block = (...lines: string[]) => ['[BLOQUEADORES]', ...lines, '[/BLOQUEADORES]'].join('\n');
let keys = 0;
/** Uma chave de idempotência nova (8 a 100 caracteres). */
const key = () => `chave-teste-${++keys}`;

/** Gio pede os cards; Ana faz; Rui revisa. */
async function board(dirName: string) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'gio-1': person('gio-1', 'Gio', { role: 'Orquestrador' }),
    'ana-1': person('ana-1', 'Ana', { reportsTo: ['gio-1'] }),
    'rev-1': person('rev-1', 'Rui', { role: 'Revisor' }),
  };
  const h = {
    sent: [] as Array<{ staffId: string; session: string; text: string }>,
    to: [] as Array<{ staffId: string; session: string; text: string }>,
    said: new Map<string, string>(),
    n: 0,
    paused: false,
  };
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId, text) => {
      const session = `${staffId}-${++h.n}`;
      h.sent.push({ staffId, session, text });
      return session;
    },
    sendTo: async (_p, session, staffId, text) => {
      h.to.push({ staffId, session, text });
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
    pauses: { isPaused: async () => h.paused, get: async () => null, all: async () => ({}) } as never,
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
  });
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  const disk = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  /** O Rui reprova a revisão atual (com o bloco de 🔴) e a Ana ajusta e entrega de novo. */
  const rejectAndRedeliver = async (id: string, work: string) => {
    const review = (await get(id)).review!.sessionId;
    h.said.set(review, `REPROVADO\n🔴 a.ts:1 quebrou o export\n${block(R1)}`);
    await svc.onTurnDone(review);
    await svc.onTurnDone(work);
  };
  const create = async (title: string) => {
    const t = (await svc.create('p', { title, description: `desc de ${title}`, acceptance: `critério de ${title}`, staffId: 'ana-1', reviewerId: 'rev-1' }, 'gio-1', 'c-gio-1'))!;
    await svc.start('p', t.id);
    return { id: t.id, work: (await get(t.id)).sessionId! };
  };
  /** A Ana entrega e o Rui reprova `AUTO_REVIEW_ROUNDS` vezes; a entrega seguinte já não pede revisão (o limite): o card cai para o dono/gestor. */
  const capped = async (title: string) => {
    const t = await create(title);
    await svc.onTurnDone(t.work);
    for (let i = 0; i < AUTO_REVIEW_ROUNDS; i++) await rejectAndRedeliver(t.id, t.work);
    return t;
  };
  return { dir, svc, h, get, disk, create, capped };
}

describe('o dono reprova com o limite de revisões atingido', () => {
  it('grava a reprovação com autoria do dono (itens continuam a numeração) e manda o ajuste ao executor; o contador de rodadas automáticas não muda', async () => {
    const b = await board('limite');
    const { id, work } = await b.capped('Relatório');
    const before = await b.get(id);
    expect(before).toMatchObject({ status: 'review', reviewRounds: AUTO_REVIEW_ROUNDS, reworkRounds: AUTO_REVIEW_ROUNDS });
    expect(before.capWait).toBeTruthy();
    const sentBefore = b.h.to.length;

    const out = await b.svc.rejectByOwner('p', id, true, {
      deliveryAt: before.delivery!.at,
      key: key(),
      reason: 'o export continua quebrado para arquivo vazio',
      items: [{ problem: 'cubra o arquivo vazio', where: 'a.ts:10' }, { problem: 'remova o console.log' }],
    });
    expect(out).toMatchObject({ status: 'doing', reviewRounds: AUTO_REVIEW_ROUNDS, reworkRounds: AUTO_REVIEW_ROUNDS + 1 });
    expect(out!.capWait).toBeUndefined();

    const saved = await b.disk(id);
    expect(saved.rejections).toHaveLength(AUTO_REVIEW_ROUNDS + 1);
    const rej = saved.rejections!.at(-1)!;
    expect(rej).toMatchObject({
      round: AUTO_REVIEW_ROUNDS + 1,
      by: 'owner',
      deliveryAt: before.delivery!.at,
      reviewer: { staffId: '', name: 'o dono', sessionId: '' },
      block: 'ok',
      reason: 'o export continua quebrado para arquivo vazio',
      blockers: [
        { id: 'R2', where: 'a.ts:10', problem: 'cubra o arquivo vazio', proof: '' },
        { id: 'R3', where: '', problem: 'remova o console.log', proof: '' },
      ],
    });
    expect(saved.history.at(-1)).toMatchObject({ status: 'doing', by: 'you' });
    expect(saved.history.at(-1)!.note).toContain('reprovada por você (dono): o export continua quebrado');

    // O ajuste foi à conversa de trabalho, com o cabeçalho da reprovação do revisor.
    expect(b.h.to).toHaveLength(sentBefore + 1);
    const msg = b.h.to.at(-1)!;
    expect(msg).toMatchObject({ staffId: 'ana-1', session: work });
    expect(msg.text).toContain('[Revisão da tarefa "Relatório"]');
    expect(msg.text).toContain(`O dono (o usuário) reprovou a entrega (reprovação ${AUTO_REVIEW_ROUNDS + 1})`);
    expect(msg.text).toContain('o export continua quebrado para arquivo vazio');
    expect(msg.text).toContain('- [ ] R2 · a.ts:10 — cubra o arquivo vazio');
    expect(msg.text).toContain('- [ ] R3 — remova o console.log');
    expect(msg.text).not.toContain('Como provar');
  });

  it('sem itens: o motivo é o item geral (block absent, raw) e a mensagem pede só o resumo', async () => {
    const b = await board('sem-itens');
    const { id } = await b.capped('Relatório');
    const at = (await b.get(id)).delivery!.at;
    await b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: key(), reason: 'refaça com o outro desenho' });
    const rej = (await b.disk(id)).rejections!.at(-1)!;
    expect(rej).toMatchObject({ by: 'owner', block: 'absent', blockers: [], raw: 'refaça com o outro desenho', reason: 'refaça com o outro desenho' });
    expect(b.h.to.at(-1)!.text).toContain('Ao terminar, diga o que mudou e a prova');
  });

  it('o ajuste vale como o de um revisor na rodada seguinte: a revisão pedida depois de reabrir o limite lê a reprovação do dono, sem "Como provar" vazio', async () => {
    const b = await board('rodada-seguinte');
    const { id, work } = await b.capped('Relatório');
    const at = (await b.get(id)).delivery!.at;
    await b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: key(), reason: 'falta o caso do arquivo vazio', items: [{ problem: 'cubra o arquivo vazio', where: 'a.ts:10' }] });
    await b.svc.onTurnDone(work); // a Ana entrega de novo: o limite continua valendo (não houve rodada automática a mais)
    expect((await b.get(id)).capWait).toBeTruthy();
    await b.svc.decideCap('p', id, null, true, { decision: 'reopen', instruction: 'cubra o caso' });
    const reviews = b.h.sent.filter((s) => s.staffId === 'rev-1').length;
    await b.svc.onTurnDone(work);
    const asked = b.h.sent.filter((s) => s.staffId === 'rev-1');
    expect(asked).toHaveLength(reviews + 1);
    const text = asked.at(-1)!.text;
    expect(text).toContain(`o dono reprovou a entrega (reprovação ${AUTO_REVIEW_ROUNDS + 1})`);
    expect(text).toContain('R2 · a.ts:10 — cubra o arquivo vazio');
    expect(text).toContain('falta o caso do arquivo vazio');
    expect(text).not.toContain('Como provar: \n');
  });
});

describe('o que recusa (409): entrega velha, fora de revisão, revisão em curso', () => {
  it('entrega que não é a atual: 409 e nada é gravado nem enviado', async () => {
    const b = await board('velha');
    const { id } = await b.capped('Relatório');
    const before = await b.disk(id);
    const sent = b.h.to.length;
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: '2020-01-01T00:00:00.000Z', key: key(), reason: 'x' })).rejects.toThrow(/entrega mudou/);
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: null, key: key(), reason: 'x' })).rejects.toBeInstanceOf(TaskConflictError);
    expect(await b.disk(id)).toEqual(before);
    expect(b.h.to).toHaveLength(sent);
  });

  it('fora de "revisão" (já reprovada, em fazendo): 409 com o motivo, mesmo com a entrega certa', async () => {
    const b = await board('fora');
    const { id } = await b.capped('Relatório');
    const at = (await b.get(id)).delivery!.at;
    await b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: key(), reason: 'primeira' });
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: key(), reason: 'segunda' })).rejects.toThrow(/não está em Revisão/);
    expect((await b.disk(id)).rejections!.filter((r) => r.by === 'owner')).toHaveLength(1);
  });

  it('revisão automática em curso (pedida e sem resposta): 409 com o motivo; depois de ela responder, o dono reprova', async () => {
    const b = await board('em-curso');
    const { id, work } = await b.create('Relatório');
    await b.svc.onTurnDone(work); // entregou: a revisão foi pedida ao Rui e ainda não respondeu
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'review' });
    expect(t.review).toBeTruthy();
    expect(t.review!.doneAt).toBeUndefined();
    const before = await b.disk(id);
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: t.delivery!.at, key: key(), reason: 'x' })).rejects.toThrow(/revisão automática desta entrega está em curso/);
    expect(await b.disk(id)).toEqual(before);

    // O Rui responde REPROVADO sem aplicar ainda: o card segue; com o veredito aplicado a tarefa já saiu de "revisão" e o dono não tem o que reprovar.
    b.h.said.set(t.review!.sessionId, `REPROVADO\n${block(R1)}`);
    await b.svc.onTurnDone(t.review!.sessionId);
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: t.delivery!.at, key: key(), reason: 'x' })).rejects.toBeInstanceOf(TaskConflictError);
  });

  it('tarefa que não existe: null', async () => {
    const b = await board('inexistente');
    expect(await b.svc.rejectByOwner('p', 't-000000', true, { deliveryAt: null, key: key(), reason: 'x' })).toBeNull();
  });
});

describe('retry idempotente (mesma chave)', () => {
  it('repetir o pedido não duplica a reprovação nem o ajuste, e devolve a tarefa como ficou', async () => {
    const b = await board('retry');
    const { id } = await b.capped('Relatório');
    const at = (await b.get(id)).delivery!.at;
    const body = { deliveryAt: at, key: 'chave-do-clique-1', reason: 'refaça', items: [{ problem: 'item um', where: 'a.ts:1' }] };
    const first = await b.svc.rejectByOwner('p', id, true, body);
    const sent = b.h.to.length;
    const rounds = (await b.disk(id)).reworkRounds;
    const again = await b.svc.rejectByOwner('p', id, true, { ...body });
    expect(again).toMatchObject({ id, status: 'doing' });
    expect(again!.rejections).toEqual(first!.rejections);
    expect(b.h.to).toHaveLength(sent);
    expect((await b.disk(id)).reworkRounds).toBe(rounds);
    expect((await b.disk(id)).rejections!.filter((r) => r.by === 'owner')).toHaveLength(1);
  });

  it('a mesma chave com outro conteúdo é 409 e não grava nada', async () => {
    const b = await board('retry-outro');
    const { id } = await b.capped('Relatório');
    const at = (await b.get(id)).delivery!.at;
    await b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: 'chave-do-clique-2', reason: 'refaça' });
    const before = await b.disk(id);
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: 'chave-do-clique-2', reason: 'outro motivo' })).rejects.toThrow(/outra reprovação com outro conteúdo/);
    await expect(b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: 'chave-do-clique-2', reason: 'refaça', items: [{ problem: 'novo item' }] })).rejects.toBeInstanceOf(TaskConflictError);
    expect(await b.disk(id)).toEqual(before);
  });
});

describe('só pela tela do dono', () => {
  it('fora do navegador (funcionário com token, agent, sem token): 403 antes de ler o corpo, e nada muda', async () => {
    const b = await board('so-tela');
    const { id } = await b.capped('Relatório');
    const before = await b.disk(id);
    const sent = b.h.to.length;
    const body = { deliveryAt: before.delivery!.at, key: key(), reason: 'tento' };
    await expect(b.svc.rejectByOwner('p', id, false, body)).rejects.toBeInstanceOf(TaskForbiddenError);
    await expect(b.svc.rejectByOwner('p', id, false, {})).rejects.toBeInstanceOf(TaskForbiddenError); // 403 vem antes da validação (nada de 400 para quem não pode)
    await expect(b.svc.rejectByOwner('p', 't-000000', false, body)).rejects.toBeInstanceOf(TaskForbiddenError); // nem diz se a tarefa existe
    expect(await b.disk(id)).toEqual(before);
    expect(b.h.to).toHaveLength(sent);
  });

  it('a rota não está na lista de POST de funcionário (o gate a recusa a quem não é a tela)', () => {
    expect(staffMayPost('/api/projects/p1/tasks/t1/owner-reject')).toBe(false);
  });
});

describe('corpo inválido: 400 antes de gravar', () => {
  it('motivo obrigatório, entrega e chave obrigatórias, limites de itens e de tamanho, campo desconhecido', async () => {
    const b = await board('corpo');
    const { id } = await b.capped('Relatório');
    const before = await b.disk(id);
    const at = before.delivery!.at;
    const ok = { deliveryAt: at, key: key(), reason: 'x' };
    for (const body of [
      {},
      { ...ok, reason: undefined },
      { ...ok, reason: '   ' },
      { ...ok, reason: 'x'.repeat(2001) },
      { ...ok, deliveryAt: undefined },
      { ...ok, key: undefined },
      { ...ok, key: 'curta' },
      { ...ok, key: 'chave com espaço' },
      { ...ok, items: [{ problem: '' }] },
      { ...ok, items: [{ where: 'a.ts:1' }] },
      { ...ok, items: [{ problem: 'x'.repeat(601) }] },
      { ...ok, items: [{ problem: 'x', where: 'y'.repeat(201) }] },
      { ...ok, items: Array.from({ length: 11 }, (_, n) => ({ problem: `item ${n}` })) },
      { ...ok, items: [{ problem: 'x', proof: 'não pede prova' }] },
      { ...ok, staffId: 'gio-1' },
    ]) {
      await expect(b.svc.rejectByOwner('p', id, true, body), JSON.stringify(body)).rejects.toBeInstanceOf(TaskError);
    }
    expect(await b.disk(id)).toEqual(before);
    // Dez itens, cada um no limite, passam.
    const out = await b.svc.rejectByOwner('p', id, true, { ...ok, items: Array.from({ length: 10 }, (_, n) => ({ problem: `${n}`.repeat(600).slice(0, 600), where: 'w'.repeat(200) })) });
    expect(out!.rejections!.at(-1)!.blockers).toHaveLength(10);
  });
});

describe('ajuste guardado: projeto pausado', () => {
  it('a reprovação fica gravada e o ajuste guardado; a tarefa segue em revisão (sem enviar) e sem o limite pendente', async () => {
    const b = await board('pausa');
    const { id } = await b.capped('Relatório');
    const at = (await b.get(id)).delivery!.at;
    b.h.paused = true;
    const sent = b.h.to.length;
    const out = await b.svc.rejectByOwner('p', id, true, { deliveryAt: at, key: key(), reason: 'refaça' });
    expect(out).toMatchObject({ status: 'review', reworkRounds: AUTO_REVIEW_ROUNDS + 1 });
    expect(out!.capWait).toBeUndefined();
    expect(out!.rejections!.at(-1)).toMatchObject({ by: 'owner', reason: 'refaça' });
    expect(out!.held?.some((m) => m.text.includes('refaça'))).toBe(true);
    expect(b.h.to).toHaveLength(sent);
  });
});
