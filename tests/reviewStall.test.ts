import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../server/callers';
import { ownAlerts, readTasks, stuckReason, TaskConflictError, TaskError, TaskForbiddenError, TaskService } from '../server/tasks';
import type { StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// Revisão que termina sem veredito DEPOIS do re-pedido (t-cde62f, caso t-647c5c): o card ficava em Revisão para sempre, só com o item de parada na caixa do dono e sem aviso a quem pediu. Agora o tick
// marca (`Task.reviewStall`), anota no histórico e avisa quem pediu uma vez; quem pediu manda uma nova rodada (`reReview`, mesmo revisor ou outro) sem editar o card; e o card que já estava parado é achado.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-stall-'));
});
afterAll(() => removeTemp(root));

const MIN = 60_000;
const later = (min: number) => new Date(Date.now() + min * MIN);
const person = (id: string, name: string, over: Partial<StaffProfile> = {}) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [], reportsTo: [], projectId: 'p', ...over }) as unknown as StaffProfile;
const caller = (staffId: string | null, over: Partial<Caller> = {}): Caller => ({ staffId, projectId: 'p', sessionId: `c-${staffId}`, engine: 'claude', sandbox: false, ...over });
const STALL_NOTE = /^revisão sem veredito mesmo depois do re-pedido/;
const notes = (t: { history: Array<{ note?: string }> }, re: RegExp) => t.history.filter((h) => re.test(h.note ?? '')).length;

/** Gio é o gestor (pede os cards); Ana faz e reporta a ele; Rui e Rex revisam; Dev é de fora. `engine`: o motor de Gio, Rui e Rex. `notifyFails`: o aviso ao gestor lança. */
async function board(dirName: string, o: { engine?: 'claude' | 'codex'; notifyFails?: boolean } = {}) {
  const engine = o.engine ?? 'claude';
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const people: Record<string, StaffProfile> = {
    'gio-1': person('gio-1', 'Gio', { role: 'Orquestrador', engine }),
    'ana-1': person('ana-1', 'Ana', { reportsTo: ['gio-1'] }),
    'rev-1': person('rev-1', 'Rui', { role: 'Revisor', engine }),
    'rev-2': person('rev-2', 'Rex', { role: 'Revisor', engine }),
    'dev-1': person('dev-1', 'Dev'),
  };
  const h = {
    sent: [] as Array<{ staffId: string; session: string; text: string }>,
    to: [] as Array<{ staffId: string; session: string; text: string }>,
    notified: [] as Array<{ staffId: string; text: string; session: string | null }>,
    said: new Map<string, string>(),
    n: 0,
    notifyFails: !!o.notifyFails,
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
    notify: async (_p, staffId, text, session) => {
      if (h.notifyFails) throw new Error('conversa fechada');
      h.notified.push({ staffId, text, session: session ?? null });
    },
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
  });
  const get = async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)!;
  const disk = async (id: string) => (await readTasks(dir)).find((t) => t.id === id)!;
  const file = path.join(dir, '.myco', 'tasks.json');
  const edit = async (fn: (all: Array<Record<string, any>>) => void) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, any>>;
    fn(all);
    await fs.writeFile(file, JSON.stringify(all));
  };
  /** O revisor responde `text` na conversa `session`: o fim de turno do Claude (o vigia) ou do Codex (o aviso de ocioso do processo). */
  const answer = async (session: string, text: string, staffId = 'rev-1') => {
    h.said.set(session, text);
    if (engine === 'codex') await svc.onIdle(session, 'p', staffId, 'turn', 'codex');
    else await svc.onTurnDone(session);
  };
  const stalls = () => h.notified.filter((n) => n.text.includes('terminou sem veredito'));
  /**
   * A Ana entrega; o Rui responde sem veredito, é cobrado uma vez (o re-pedido) e responde de novo sem veredito: a revisão parada. `by`: quem pede o card (Gio), ou ninguém (o dono).
   * O re-pedido sai no tick; a hora dele é posta um segundo atrás (o relógio do tick é simulado, e a resposta seguinte é de agora).
   */
  const stalled = async (title: string, by: 'gio-1' | null = 'gio-1') => {
    const t = (await svc.create('p', { title, description: `desc de ${title}`, acceptance: `critério de ${title}`, staffId: 'ana-1', reviewerId: 'rev-1' }, by ?? undefined, by ? 'c-gio-1' : undefined))!;
    await svc.start('p', t.id);
    const work = (await get(t.id)).sessionId!;
    await svc.onTurnDone(work);
    const review = (await get(t.id)).review!.sessionId;
    await answer(review, 'Preciso olhar com mais calma.');
    const before = h.sent.filter((s) => s.staffId === 'rev-1').length;
    await svc.tick(later(11));
    // O re-pedido abre a revisão de novo numa conversa NOVA do revisor (a antiga deixa de valer); é nela que a segunda resposta sem veredito chega.
    const again = (await get(t.id)).review!;
    expect(again).toMatchObject({ reasked: true });
    expect(again.sessionId).not.toBe(review);
    expect(h.sent.filter((s) => s.staffId === 'rev-1')).toHaveLength(before + 1);
    await edit((all) => void (all.find((x) => x.id === t.id)!.review.reaskAt = new Date(Date.now() - 1000).toISOString()));
    await answer(again.sessionId, 'Ainda não consegui concluir.');
    return { id: t.id, work, review: again.sessionId };
  };
  return { dir, svc, h, get, disk, edit, answer, stalls, stalled, reviews: () => h.sent.filter((s) => s.staffId.startsWith('rev-')) };
}

describe.each(['claude', 'codex'] as const)('revisão sem veredito depois do re-pedido: o card não fica mudo (%s)', (engine) => {
  it('pedido por gestor: o tick avisa a ele UMA vez (com o jeito de pedir nova rodada) e anota no histórico; os ticks seguintes não repetem', async () => {
    const b = await board(`gestor-${engine}`, { engine });
    const { id } = await b.stalled('Relatório');
    expect(b.stalls()).toEqual([]); // ainda não: quem acha é o tick
    await b.svc.tick(new Date());
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', reviewStall: { to: 'manager', sessionId: t.review!.sessionId, deliveredAt: expect.any(String) } });
    expect(t.reviewStall!.notifyRetry).toBeUndefined();
    expect(notes(t, STALL_NOTE)).toBe(1);

    // O aviso foi à conversa em que o Gio pediu, com o endereço do motor dele (o Codex alcança outro) e os dois caminhos.
    expect(b.stalls()).toHaveLength(1);
    const msg = b.stalls()[0]!;
    expect(msg).toMatchObject({ staffId: 'gio-1', session: 'c-gio-1' });
    expect(msg.text).toContain(`(id \`${id}\`) terminou sem veredito`);
    expect(msg.text).toContain('com Rui (id `rev-1`)');
    const host = engine === 'codex' ? 'http://127.0.0.2:4848' : 'http://127.0.0.1:4848';
    expect(msg.text).toContain(`-d '{}' ${host}/api/projects/p/tasks/${id}/re-review`);
    expect(msg.text).toContain(`"staffId": "<id do revisor>"}' ${host}/api/projects/p/tasks/${id}/re-review`);

    for (let i = 1; i <= 3; i++) await b.svc.tick(later(i * 5));
    expect(b.stalls()).toHaveLength(1);
    expect(notes(await b.get(id), STALL_NOTE)).toBe(1);
    // O item de parada do dono (já existia) segue na caixa até a revisão andar.
    expect(ownAlerts(await readTasks(b.dir)).map((a) => a.state.humanAction)).toEqual(['review']);
    expect(stuckReason(t)).toBe('a revisão automática ficou sem veredito');
  });

  it('pedido pelo dono (sem requestedBy): ninguém é avisado na conversa, a nota diz que a decisão é dele e o item da caixa segue; uma vez só', async () => {
    const b = await board(`dono-${engine}`, { engine });
    const { id } = await b.stalled('Relatório', null);
    await b.svc.tick(new Date());
    await b.svc.tick(later(5));
    const t = await b.get(id);
    expect(t.reviewStall).toMatchObject({ to: 'owner', sessionId: t.review!.sessionId });
    expect(t.reviewStall!.notifyRetry).toBeUndefined();
    expect(b.stalls()).toEqual([]);
    expect(notes(t, STALL_NOTE)).toBe(1);
    expect(t.history.find((h) => STALL_NOTE.test(h.note ?? ''))!.note).toContain('é decisão sua');
    expect(ownAlerts(await readTasks(b.dir)).map((a) => a.state.humanAction)).toEqual(['review']);
  });

  it('o card que JÁ estava parado antes da atualização (o caso t-647c5c: re-pedido e resposta de dois dias atrás, sem a marca) é achado e escalado uma vez', async () => {
    const b = await board(`antigo-${engine}`, { engine });
    const { id } = await b.stalled('Relatório');
    const ago = Date.now() - 2 * 24 * 60 * MIN;
    await b.edit((all) => {
      const r = all.find((x) => x.id === id)!.review;
      r.reaskAt = new Date(ago).toISOString();
      r.doneAt = new Date(ago + 47_000).toISOString();
      delete all.find((x) => x.id === id)!.reviewStall;
    });
    expect((await b.disk(id)).reviewStall).toBeUndefined();
    await b.svc.tick(new Date());
    await b.svc.tick(later(5));
    await b.svc.tick(later(60));
    const t = await b.get(id);
    expect(t.reviewStall).toMatchObject({ to: 'manager', deliveredAt: expect.any(String) });
    expect(b.stalls()).toHaveLength(1);
    expect(notes(t, STALL_NOTE)).toBe(1);
  });

  it('o re-pedido sem NENHUMA resposta também escala: passados 30 min do re-pedido, o tick marca e avisa (antes disso, nada)', async () => {
    const b = await board(`mudo-${engine}`, { engine });
    const t0 = (await b.svc.create('p', { title: 'Tela', description: 'd', acceptance: 'a', staffId: 'ana-1', reviewerId: 'rev-1' }, 'gio-1', 'c-gio-1'))!;
    await b.svc.start('p', t0.id);
    await b.svc.onTurnDone((await b.get(t0.id)).sessionId!);
    await b.answer((await b.get(t0.id)).review!.sessionId, 'Vou olhar.');
    await b.svc.tick(later(11)); // o re-pedido
    expect((await b.get(t0.id)).review!.reasked).toBe(true);
    await b.svc.tick(later(25));
    expect((await b.get(t0.id)).reviewStall).toBeUndefined();
    await b.svc.tick(later(45));
    expect((await b.get(t0.id)).reviewStall).toMatchObject({ to: 'manager' });
    expect(b.stalls()).toHaveLength(1);
  });
});

describe('o aviso que não chega a quem pediu', () => {
  it('tenta de novo com backoff e, passados 30 min da primeira falha, vai ao dono com a nota do motivo (uma vez)', async () => {
    const b = await board('falha');
    const { id } = await b.stalled('Relatório');
    b.h.notifyFails = true;
    await b.svc.tick(new Date());
    let t = await b.get(id);
    expect(t.reviewStall).toMatchObject({ to: 'manager', notifyRetry: { attempts: 1 } });
    expect(t.reviewStall!.deliveredAt).toBeUndefined();
    await b.svc.tick(later(31));
    t = await b.get(id);
    expect(t.reviewStall).toMatchObject({ to: 'owner', escalatedAt: expect.any(String) });
    expect(t.reviewStall!.notifyRetry).toBeUndefined();
    expect(t.history.at(-1)?.note).toMatch(/^revisão sem veredito: o aviso a quem pediu foi para você \(o aviso não chegou em 30 min\)/);
    b.h.notifyFails = false;
    await b.svc.tick(later(40));
    await b.svc.tick(later(50));
    expect(b.stalls()).toEqual([]); // passou ao dono: o gestor não é mais avisado
    expect(notes(await b.get(id), /foi para você/)).toBe(1);
  });

  it('o gestor que pediu saiu do projeto: a marca nasce com o dono, sem tentar avisar', async () => {
    const b = await board('saiu');
    const { id } = await b.stalled('Relatório');
    await b.edit((all) => void (all.find((x) => x.id === id)!.requestedBy = 'sumiu-1'));
    await b.svc.tick(new Date());
    expect((await b.get(id)).reviewStall).toMatchObject({ to: 'owner' });
    expect(b.stalls()).toEqual([]);
  });
});

describe.each(['claude', 'codex'] as const)('quem pediu manda uma nova rodada de revisão pela API, sem editar o card (%s)', (engine) => {
  it('o mesmo revisor: abre conversa nova, a marca some, a rodada velha fica de lado e o veredito da nova decide', async () => {
    const b = await board(`rodada-${engine}`, { engine });
    const { id, review: old } = await b.stalled('Relatório');
    await b.svc.tick(new Date());
    expect((await b.get(id)).reviewStall).toBeTruthy();

    const out = await b.svc.reReview('p', id, caller('gio-1'), false, {});
    expect(out).toMatchObject({ status: 'review', reviewerId: 'rev-1', review: { staffId: 'rev-1' } });
    expect(out!.review!.sessionId).not.toBe(old);
    expect(out!.reviewStall).toBeUndefined();
    expect(out!.review!.reasked).toBeUndefined();
    expect(b.reviews()).toHaveLength(3); // a 1ª, o re-pedido e a nova rodada
    expect(notes(out!, /^Gio pediu nova rodada de revisão \(a anterior ficou sem veredito\); revisão pedida a Rui$/)).toBe(1);

    // A resposta tardia da rodada velha não decide nada; o tick não escala de novo (a revisão nova está em andamento).
    await b.answer(old, 'APROVADO\n🟢 ok');
    expect((await b.get(id)).status).toBe('review');
    await b.svc.tick(later(5));
    expect((await b.get(id)).reviewStall).toBeUndefined();
    expect(b.stalls()).toHaveLength(1);

    // O veredito da rodada nova move o card: o card saiu do estado mudo.
    await b.answer(out!.review!.sessionId, 'APROVADO\n🟢 a.ts:2 nome');
    expect((await b.get(id)).status).toBe('done');
  });

  it('outro revisor: a revisão e o revisor do card passam a ele', async () => {
    const b = await board(`outro-${engine}`, { engine });
    const { id } = await b.stalled('Relatório');
    const out = await b.svc.reReview('p', id, caller('gio-1'), false, { staffId: 'rev-2' });
    expect(out).toMatchObject({ status: 'review', reviewerId: 'rev-2', review: { staffId: 'rev-2' } });
    expect(b.reviews().map((r) => r.staffId)).toEqual(['rev-1', 'rev-1', 'rev-2']);
    await b.answer(out!.review!.sessionId, 'REPROVADO\n🔴 a.ts:1 quebrou o export\n[BLOQUEADORES]\nR1 | a.ts:1 | quebrou o export | rode o teste do export\n[/BLOQUEADORES]', 'rev-2');
    expect((await b.get(id)).status).toBe('doing'); // o veredito do revisor novo move o card como sempre
  });

  it('o usuário (pela tela) também pede, e assina como "o usuário"; em card pedido por ele', async () => {
    const b = await board(`usuario-${engine}`, { engine });
    const { id } = await b.stalled('Relatório', null);
    const out = await b.svc.reReview('p', id, null, true, {});
    expect(out!.history.at(-1)?.note).toBe('o usuário pediu nova rodada de revisão (a anterior ficou sem veredito); revisão pedida a Rui');
    expect(out!.reviewStall).toBeUndefined();
  });
});

describe('quem pode pedir a nova rodada, e quando', () => {
  it('só quem pediu (com o token) ou o usuário: o responsável, o revisor e os de fora levam 403 e nada muda; id inexistente, null', async () => {
    const b = await board('autoriza');
    const { id, work } = await b.stalled('Relatório');
    await b.svc.tick(new Date());
    const before = await b.disk(id);
    for (const who of [caller('ana-1', { sessionId: work }), caller('rev-1'), caller('dev-1'), caller(null), caller('gio-1', { projectId: 'outro' })]) {
      await expect(b.svc.reReview('p', id, who, false, {}), `${who.staffId}`).rejects.toBeInstanceOf(TaskForbiddenError);
    }
    await expect(b.svc.reReview('p', id, null, false, {})).rejects.toBeInstanceOf(TaskForbiddenError); // sem token e sem ser a tela
    expect(await b.disk(id)).toEqual(before);
    expect(await b.svc.reReview('p', 't-000000', caller('gio-1'), false, {})).toBeNull();
  });

  it('só com a revisão parada: em andamento, ainda dentro do prazo do re-pedido, ou já com nova rodada, é 409', async () => {
    const b = await board('conflito');
    const fresh = (await b.svc.create('p', { title: 'Em andamento', description: 'd', acceptance: 'a', staffId: 'ana-1', reviewerId: 'rev-1' }, 'gio-1', 'c-gio-1'))!;
    await expect(b.svc.reReview('p', fresh.id, caller('gio-1'), false, {})).rejects.toBeInstanceOf(TaskConflictError); // nem em revisão

    await b.svc.start('p', fresh.id);
    await b.svc.onTurnDone((await b.get(fresh.id)).sessionId!);
    await expect(b.svc.reReview('p', fresh.id, caller('gio-1'), false, {})).rejects.toBeInstanceOf(TaskConflictError); // revisão em curso, sem resposta
    const review = (await b.get(fresh.id)).review!.sessionId;
    await b.answer(review, 'Vou olhar.');
    await b.svc.tick(later(11)); // re-pedida, esperando a resposta ao re-pedido
    await expect(b.svc.reReview('p', fresh.id, caller('gio-1'), false, {})).rejects.toBeInstanceOf(TaskConflictError);

    const { id } = await b.stalled('Parada');
    await b.svc.reReview('p', id, caller('gio-1'), false, {});
    const done = await b.disk(id);
    await expect(b.svc.reReview('p', id, caller('gio-1'), false, {})).rejects.toBeInstanceOf(TaskConflictError); // a nova rodada já saiu
    expect(await b.disk(id)).toEqual(done);
    expect(b.reviews()).toHaveLength(5); // cada card: a 1ª e o re-pedido; o card parado, mais a nova rodada: nenhuma rodada extra saiu
  });

  it('corpo inválido (400) ou revisor que é o responsável: nada muda e a revisão segue parada', async () => {
    const b = await board('corpo');
    const { id } = await b.stalled('Relatório');
    const before = await b.disk(id);
    for (const body of [{ staffId: '' }, { staffId: '   ' }, { staffId: 'x'.repeat(41) }, { extra: 1 }, { staffId: 7 }]) {
      await expect(b.svc.reReview('p', id, caller('gio-1'), false, body), JSON.stringify(body)).rejects.toBeInstanceOf(TaskError);
    }
    await expect(b.svc.reReview('p', id, caller('gio-1'), false, { staffId: 'ana-1' })).rejects.toBeInstanceOf(TaskError);
    expect(await b.disk(id)).toEqual(before);
    expect(b.reviews()).toHaveLength(2); // a 1ª e o re-pedido
  });
});
