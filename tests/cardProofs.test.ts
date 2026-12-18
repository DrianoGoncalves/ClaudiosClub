import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatManager } from '../server/chat/manager';
import { TaskService } from '../server/tasks';
import type { StaffProfile } from '../shared/model';
import { removeTemp } from './support/tmp';

// Card com provas automáticas (MYCO_CARD_PROOFS=1): a conversa de tarefa de trabalho com as provas do projeto ligadas leva a variável no ambiente, e o hook da fila
// (heavy-guard.mjs) nega na hora com a vaga ocupada. Aqui: a decisão (TaskService.cardProofs) e o ambiente que o processo do Claude recebe (ChatManager).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-card-proofs-'));
});
afterAll(() => removeTemp(root));

const tick = () => new Promise((r) => setTimeout(r, 20));

/** Processo falso do claude (o `spawn` do teste). */
function fakeClaude() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 4343, kill: () => proc.emit('exit', 0) });
  stdin.on('finish', () => proc.emit('exit', 0));
  return proc as never;
}

describe('TaskService.cardProofs: a decisão por conversa', () => {
  async function board(dirName: string, proofs?: string) {
    const dir = path.join(root, dirName);
    await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
    if (proofs !== undefined) await fs.writeFile(path.join(dir, '.myco', 'proofs.json'), proofs);
    const people: Record<string, StaffProfile> = {
      'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
      'rev-1': { id: 'rev-1', name: 'Rui', role: 'Revisor', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
    };
    let k = 0;
    const svc = new TaskService({
      projectPath: async () => dir,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => people[id] ?? null,
      send: async (_p, staffId) => `${staffId}-${++k}`,
      sendTo: async (_p, session) => session,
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
    return { dir, svc, get: async (id: string) => (await svc.list('p'))!.find((t) => t.id === id)! };
  }

  it('trabalho com as provas ligadas (sem proofs.json, o padrão): vale; revisão e conversa livre: não', async () => {
    const b = await board('card-padrao');
    const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await b.svc.start('p', t.id);
    const work = (await b.get(t.id)).sessionId!;
    expect(await b.svc.cardProofs(work)).toBe(true); // positivo: a conversa do card leva a exceção
    expect(await b.svc.cardProofs('conversa-livre')).toBe(false);

    await b.svc.onTurnDone(work);
    const review = (await b.get(t.id)).review!.sessionId;
    expect(await b.svc.cardProofs(review)).toBe(false); // revisão não executa o card
  });

  it('projeto com tsc e testes desligados em .myco/proofs.json: não vale (a conversa espera a vez, como antes)', async () => {
    const b = await board('card-sem-provas', JSON.stringify({ typecheck: false, tests: false }));
    const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await b.svc.start('p', t.id);
    expect(await b.svc.cardProofs((await b.get(t.id)).sessionId!)).toBe(false);
  });

  it('proofs.json ilegível: não vale (sem a exceção; a espera da fila segue)', async () => {
    const b = await board('card-proofs-ruim', '{ não é json');
    const t = (await b.svc.create('p', { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' }))!;
    await b.svc.start('p', t.id);
    expect(await b.svc.cardProofs((await b.get(t.id)).sessionId!)).toBe(false);
  });
});

describe('ChatManager: MYCO_CARD_PROOFS no ambiente do processo', () => {
  it('conversa de card leva a variável; conversa livre não leva', async () => {
    const envs: NodeJS.ProcessEnv[] = [];
    const m = new ChatManager({
      transcriptsDir: root,
      usageFile: path.join(root, 'usage.json'),
      listLive: async () => [],
      cardProofs: async (sid) => sid === 'card-1',
      resolve: async (_p, sid) => ({ sessionId: sid ?? 'livre-1', cwd: root, args: ['--permission-mode', 'acceptEdits'] }),
      spawnImpl: (_cmd, _args, o) => {
        envs.push(o.env);
        return fakeClaude();
      },
      log: () => {},
    });
    await m.send('p', 'card-1', 'ana', 'rode');
    await tick();
    expect(envs.at(-1)?.MYCO_CARD_PROOFS).toBe('1');
    await m.send('p', 'livre-1', 'ana', 'rode');
    await tick();
    expect(envs.at(-1)?.MYCO_CARD_PROOFS).toBeUndefined();
  });
});
