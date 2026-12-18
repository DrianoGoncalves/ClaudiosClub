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
// (heavy-guard.mjs) nega na hora com a vaga ocupada. Aqui: a decisão (TaskService.cardProofs), e a ligação real TaskService → ChatManager, para o PRIMEIRO processo
// da conversa do card já levar a variável (o vínculo sessão → tarefa só é gravado depois do envio).

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-card-proofs-'));
});
afterAll(() => removeTemp(root));

/** Processo falso do claude (o `spawn` do teste). */
function fakeClaude() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 4343, kill: () => proc.emit('exit', 0) });
  stdin.on('finish', () => proc.emit('exit', 0));
  return proc as never;
}

const people: Record<string, StaffProfile> = {
  'ana-1': { id: 'ana-1', name: 'Ana', role: 'Back-end', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
  'rev-1': { id: 'rev-1', name: 'Rui', role: 'Revisor', autonomy: 'acceptEdits', worktree: false } as StaffProfile,
};

/** Um quadro de teste: o `send` é o que dar (o padrão devolve um id falso). */
function board(dir: string, send?: ConstructorParameters<typeof TaskService>[0]['send']) {
  let k = 0;
  return new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: send ?? (async (_p, staffId) => `${staffId}-${++k}`),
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
}

async function projectDir(name: string, proofs?: string) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  if (proofs !== undefined) await fs.writeFile(path.join(dir, '.myco', 'proofs.json'), proofs);
  return dir;
}

const newCard = (svc: TaskService) => svc.create('p', { title: 'Tela', description: 'Mostrar o card', acceptance: 'Sem erro no console', staffId: 'ana-1', reviewerId: 'rev-1' });

describe('TaskService.cardProofs: a decisão por conversa', () => {
  it('trabalho com as provas ligadas (sem proofs.json, o padrão): vale; revisão e conversa livre: não', async () => {
    const dir = await projectDir('card-padrao');
    const svc = board(dir);
    const t = (await newCard(svc))!;
    await svc.start('p', t.id);
    const work = (await svc.list('p'))!.find((x) => x.id === t.id)!.sessionId!;
    expect(await svc.cardProofs(work)).toBe(true);
    expect(await svc.cardProofs('conversa-livre')).toBe(false);

    await svc.onTurnDone(work);
    const review = (await svc.list('p'))!.find((x) => x.id === t.id)!.review!.sessionId;
    expect(await svc.cardProofs(review)).toBe(false); // revisão não executa o card
  });

  it('projeto com tsc e testes desligados em .myco/proofs.json: não vale (a conversa espera a vez, como antes)', async () => {
    const dir = await projectDir('card-sem-provas', JSON.stringify({ typecheck: false, tests: false }));
    const svc = board(dir);
    const t = (await newCard(svc))!;
    await svc.start('p', t.id);
    expect(await svc.cardProofs((await svc.list('p'))!.find((x) => x.id === t.id)!.sessionId!)).toBe(false);
  });

  it('proofs.json ilegível: não vale (sem a exceção; a espera da fila segue)', async () => {
    const dir = await projectDir('card-proofs-ruim', '{ não é json');
    const svc = board(dir);
    const t = (await newCard(svc))!;
    await svc.start('p', t.id);
    expect(await svc.cardProofs((await svc.list('p'))!.find((x) => x.id === t.id)!.sessionId!)).toBe(false);
  });
});

describe('o card leva MYCO_CARD_PROOFS já no PRIMEIRO processo (ligação real TaskService → ChatManager)', () => {
  it('create + start: o primeiro spawn da conversa do card tem a variável; a conversa livre não tem', async () => {
    const dir = await projectDir('card-primeiro-processo');
    const spawned: Array<{ env: NodeJS.ProcessEnv }> = [];
    let n = 0;
    const m = new ChatManager({
      transcriptsDir: root,
      usageFile: path.join(root, 'usage-primeiro.json'),
      listLive: async () => [],
      resolve: async (_p, sid) => ({ sessionId: sid ?? `s-${++n}`, cwd: dir, args: [] }),
      spawnImpl: (_cmd, _args, o) => {
        spawned.push({ env: o.env });
        return fakeClaude();
      },
      log: () => {},
    });
    // Como em server/index.ts (sendNewConversation): o TaskService abre a conversa pelo manager, com a decisão do card.
    const svc = board(dir, (_p, staffId, text, _force, override, reviewOnly, place, beforeFirstMessage, cardProofs) =>
      m.send('p', null, staffId, text, undefined, [], [], false, undefined, override, reviewOnly, undefined, place, beforeFirstMessage, cardProofs),
    );
    const t = (await newCard(svc))!;
    await svc.start('p', t.id);
    const card = (await svc.list('p'))!.find((x) => x.id === t.id)!.sessionId!;
    const first = spawned.find((s) => s.env.MYCO_SESSION_ID === card);
    expect(first, 'a conversa do card abriu um processo').toBeDefined();
    expect(first!.env.MYCO_CARD_PROOFS).toBe('1'); // positivo: o primeiro processo já leva a exceção

    await m.send('p', null, 'ana-1', 'uma conversa livre');
    const free = spawned.at(-1)!;
    expect(free.env.MYCO_SESSION_ID).not.toBe(card);
    expect(free.env.MYCO_CARD_PROOFS).toBeUndefined();
  });
});
