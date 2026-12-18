import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '../server/callers';
import { ownAlerts, readTasks, stuckReason, TaskService } from '../server/tasks';
import type { StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// Revisão que termina sem veredito DEPOIS do re-pedido (t-cde62f, caso t-647c5c): o card ficava em Revisão para sempre, sem aviso a quem pediu. O mecanismo é o do principal (`server/reviewerWait.ts`: a
// espera `Task.reviewerWait` de quem pediu, que só encaminha por `reviewer-forward`). Aqui, o que `tests/reviewerWait.test.ts` ainda não provava: o card que JÁ estava parado antes da atualização (o formato
// do t-647c5c), os dois motores e o ciclo inteiro até o veredito.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-stall-'));
});
afterAll(() => removeTemp(root));

const MIN = 60_000;
const later = (min: number) => new Date(Date.now() + min * MIN);
const person = (id: string, name: string, over: Partial<StaffProfile> = {}) => ({ id, name, role: 'Dev', autonomy: 'acceptEdits', worktree: false, servers: [], reportsTo: [], projectId: 'p', ...over }) as unknown as StaffProfile;
const caller = (staffId: string | null, over: Partial<Caller> = {}): Caller => ({ staffId, projectId: 'p', sessionId: `c-${staffId}`, engine: 'claude', sandbox: false, ...over });
const WAIT_NOTE = /^revisão sem veredito: .*quem pediu encaminha$/;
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
  const stalls = () => h.notified.filter((n) => n.text.includes('não deu o veredito'));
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
  it('o card que JÁ estava parado antes da atualização (o caso t-647c5c: re-pedido e resposta de dois dias atrás, sem espera gravada) é achado pelo tick e escalado a quem pediu uma vez só', async () => {
    const b = await board(`antigo-${engine}`, { engine });
    const { id } = await b.stalled('Relatório');
    const ago = Date.now() - 2 * 24 * 60 * MIN;
    await b.edit((all) => {
      const x = all.find((y) => y.id === id)!;
      x.review.reaskAt = new Date(ago).toISOString();
      x.review.doneAt = new Date(ago + 47_000).toISOString();
      delete x.reviewerWait;
    });
    expect((await b.disk(id)).reviewerWait).toBeUndefined();
    await b.svc.tick(new Date());
    await b.svc.tick(later(5));
    await b.svc.tick(later(20));
    const t = await b.get(id);
    expect(t).toMatchObject({ status: 'review', reviewerWait: { kind: 'review', to: 'manager', sessionId: t.review!.sessionId, deliveredAt: expect.any(String) } });
    expect(notes(t, WAIT_NOTE)).toBe(1); // a nota no histórico, uma vez
    expect(b.stalls()).toHaveLength(1); // o aviso, uma vez
    const msg = b.stalls()[0]!;
    expect(msg).toMatchObject({ staffId: 'gio-1', session: 'c-gio-1' });
    expect(msg.text).toContain(`(id \`${id}\`)`);
    expect(msg.text).toContain(`${engine === 'codex' ? 'http://127.0.0.2:4848' : 'http://127.0.0.1:4848'}/api/projects/p/tasks/${id}/reviewer-forward`); // o endereço é o do motor de quem lê
  });

  it('quem pediu devolve ao mesmo revisor (`again`) sem editar o card: conversa nova, a espera sai e o veredito dela tira o card de Revisão', async () => {
    const b = await board(`again-${engine}`, { engine });
    const { id, review: stalledSession } = await b.stalled('Relatório');
    await b.svc.tick(new Date());
    expect((await b.get(id)).reviewerWait).toMatchObject({ to: 'manager' });

    const out = await b.svc.forwardReviewer('p', id, caller('gio-1'), false, { action: 'again' });
    expect(out).toMatchObject({ status: 'review', reviewerId: 'rev-1' });
    expect(out!.reviewerWait).toBeUndefined();
    expect(out!.review!.sessionId).not.toBe(stalledSession);

    await b.answer(stalledSession, 'APROVADO\n🟢 tarde'); // a resposta tardia da conversa antiga não decide nada
    expect((await b.get(id)).status).toBe('review');
    await b.answer(out!.review!.sessionId, 'APROVADO\n🟢 a.ts:2 nome');
    expect((await b.get(id)).status).toBe('done');
  });

  it('pedido pelo dono (sem requestedBy): ninguém é avisado na conversa, nenhuma espera é gravada e o item de parada segue na caixa dele', async () => {
    const b = await board(`dono-${engine}`, { engine });
    const { id } = await b.stalled('Relatório', null);
    await b.svc.tick(new Date());
    await b.svc.tick(later(5));
    const t = await b.get(id);
    expect(t.reviewerWait).toBeUndefined();
    expect(b.stalls()).toEqual([]);
    expect(ownAlerts(await readTasks(b.dir)).map((a) => a.state.humanAction)).toEqual(['review']);
    expect(stuckReason(t)).toBe('a revisão automática ficou sem veredito');
  });
});