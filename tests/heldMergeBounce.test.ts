import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TaskService } from '../server/tasks';
import type { HeldMessage, StaffProfile, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-52cda9: a devolução da mescla guardada (`HeldMessage.mergeBounce`) de ANTES da aprovação atual do card não é enviada quando o funcionário fica livre (rede de segurança do `takeNext`);
// a mensagem comum guardada segue como sempre. O lado da aprovação do dono, que descarta a devolução no clique, está em tests/cardMerge.test.ts.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-held-bounce-'));
});
afterAll(() => removeTemp(root));

const HOUR = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const people: Record<string, StaffProfile> = {
  'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
};

const common = (at: string): HeldMessage => ({ id: 'h-msg', at, text: 'mensagem do dono', reason: 'espera a Ana terminar a outra tarefa' });
const bounce = (at: string): HeldMessage => ({ id: 'h-merge', at, text: 'a mescla automática falhou: os testes ficaram vermelhos', reason: 'espera a Ana terminar a outra tarefa', auto: true, mergeBounce: true });
const NOTE = 'devolução da mescla anterior descartada: a aprovação é mais recente que ela';

/** Um card em revisão com `held` e (ou não) a aprovação pedida desde `since`, direto no `tasks.json`; a Ana está livre. */
async function board(dirName: string, held: HeldMessage[], since?: string, wireOnSent = false) {
  const dir = path.join(root, dirName);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const now = new Date().toISOString();
  const autoMerge = since && { verdict: { sessionId: 'rev-s', deliveryAt: null }, sha: null, by: 'o dono', since, byOwner: true };
  const card = { id: 't-rev', title: 't-rev', description: '', plan: null, branch: null, pr: null, createdAt: now, updatedAt: now, history: [], staffId: 'ana-1', status: 'review', sessionId: 'ana-work', held, ...(autoMerge && { autoMerge }) };
  await fs.writeFile(path.join(dir, '.myco', 'tasks.json'), JSON.stringify([card]));
  const sentTo: Array<{ sessionId: string; text: string }> = [];
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async () => 'ana-1',
    sendTo: async (_p, sessionId, _s, text) => {
      sentTo.push({ sessionId, text });
      // Como `ChatManager.send` (mensagem que não é da plataforma): `onSent` leva o card de revisão a "fazendo".
      if (wireOnSent) await svc.onSent(sessionId);
      return sessionId;
    },
    branchFor: async () => null,
    isWorking: () => false,
    isSessionWorking: () => false,
    lastText: () => null,
    notify: async () => {},
    hasAsk: () => false,
    answerAsk: () => false,
    awaitingLimit: async () => false,
    apiUrl: 'http://127.0.0.1:4848',
  });
  const get = async () => (await svc.list('p'))!.find((t) => t.id === 't-rev') as Task;
  return { svc, sentTo, get };
}

const notes = (t: Task) => t.history.map((x) => x.note);

describe('devolução da mescla guardada de antes da aprovação', () => {
  it('anterior ao `autoMerge.since`: não é enviada, sai do held com nota e o card segue em revisão; a mensagem comum guardada vai', async () => {
    const b = await board('anterior', [bounce(ago(2 * HOUR)), common(ago(2 * HOUR))], ago(HOUR));
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sentTo).toEqual([{ sessionId: 'ana-work', text: 'mensagem do dono' }]);
    const t = await b.get();
    expect(t.held ?? []).toEqual([]);
    expect(t.status).toBe('review');
    expect(t.autoMerge?.byOwner).toBe(true);
    expect(notes(t)).toContain(NOTE);
  });

  it('só a devolução (sem mensagem comum): nada é enviado, o card continua em revisão e o funcionário livre', async () => {
    const b = await board('so-devolucao', [bounce(ago(2 * HOUR))], ago(HOUR));
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sentTo).toEqual([]);
    const t = await b.get();
    expect(t.held ?? []).toEqual([]);
    expect(t.status).toBe('review');
  });

  it('a devolução é POSTERIOR à aprovação (a junção pedida agora falhou): é enviada como sempre', async () => {
    const b = await board('posterior', [bounce(ago(HOUR))], ago(2 * HOUR));
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sentTo.map((s) => s.text)).toEqual(['a mescla automática falhou: os testes ficaram vermelhos']);
    expect(notes(await b.get())).not.toContain(NOTE);
  });

  it('sem aprovação pedida (a mescla devolveu e ninguém aprovou de novo): a devolução é enviada', async () => {
    const b = await board('sem-aprovacao', [bounce(ago(2 * HOUR))]);
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sentTo.map((s) => s.text)).toEqual(['a mescla automática falhou: os testes ficaram vermelhos']);
  });

  it('mensagem comum anterior à aprovação NÃO é descartada: só a devolução da mescla é', async () => {
    const b = await board('comum', [common(ago(2 * HOUR))], ago(HOUR));
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sentTo).toEqual([{ sessionId: 'ana-work', text: 'mensagem do dono' }]);
    expect(notes(await b.get())).not.toContain(NOTE);
  });
});

// t-c083f4: a devolução da mescla entregue mais tarde (o responsável ficou livre) tira o card de "revisão": `ChatManager.send` chama `onSent` (server/chat/manager.ts), que move revisão -> fazendo
// (`TaskService.onSent`). Sem isso o card ficaria em revisão com `held` vazio e o passo (2) de `reconcileMerges` pediria a mescla de novo.
describe('devolução da mescla entregue mais tarde', () => {
  it('3. entregue ao responsável livre: o card sai de revisão para fazendo, sem held e sem a mescla pedida de novo', async () => {
    const b = await board('entregue-depois', [bounce(ago(HOUR))], undefined, true);
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sentTo.map((s) => s.text)).toEqual(['a mescla automática falhou: os testes ficaram vermelhos']);
    const t = await b.get();
    expect(t.status).toBe('doing');
    expect(t.held ?? []).toEqual([]);
    expect(t.autoMerge).toBeUndefined();
    await b.svc.tick(new Date(), 'p');
    const after = await b.get();
    expect(after.status).toBe('doing');
    expect(after.autoMerge).toBeUndefined();
  });
});
