import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatManager } from '../server/chat/manager';
import { restartInterruptions, type RestartImpactDeps } from '../server/restartImpact';
import type { Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// O aviso de Reiniciar/Atualizar mostra QUEM será cortado. As conversas vêm de um ChatManager de verdade (processos falsos: em turno, só com agents em segundo plano,
// parada); o quadro e as fichas são simulados. Prova: as contagens de `working()` continuam as mesmas e a lista bate com elas.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-impact-'));
});
afterAll(() => removeTemp(root));

function fakeClaude() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid: 4242, kill: () => proc.emit('exit', 0) });
  stdin.resume();
  const emit = (ev: object) => stdout.write(JSON.stringify(ev) + '\n');
  return { proc, emit };
}
const settle = () => new Promise((r) => setTimeout(r, 15));

let n = 0;
function manager() {
  const spawns = new Map<string, ReturnType<typeof fakeClaude>>();
  let next = '';
  const m = new ChatManager({
    transcriptsDir: root,
    usageFile: path.join(root, `usage-${++n}.json`),
    listLive: async () => [],
    resolve: async (_p, sid) => ({ sessionId: sid ?? 'new', cwd: '.', args: [] }),
    spawnImpl: () => {
      const f = fakeClaude();
      spawns.set(next, f);
      return f.proc as never;
    },
    log: () => {},
  });
  /** Abre a conversa `sessionId` (do funcionário `staffId`) e devolve o processo falso dela. */
  const open = async (projectId: string, sessionId: string, staffId: string | null, text = 'faça') => {
    next = sessionId;
    await m.send(projectId, sessionId, staffId, text);
    return spawns.get(sessionId)!;
  };
  return { m, open };
}

const AGENT = { task_id: 'a1', task_type: 'local_agent', subagent_type: 'executor', description: 'Servidor: cor da sala' };
const endTurn = (f: ReturnType<typeof fakeClaude>) => f.emit({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });

function task(over: Partial<Task> & { id: string; title: string }): Task {
  return { description: '', status: 'doing', staffId: null, sessionId: null, plan: null, branch: null, pr: null, createdAt: '2026-12-20T10:00:00.000Z', updatedAt: '2026-12-20T10:00:00.000Z', history: [], ...over } as Task;
}

const NAMES: Record<string, string> = { ana: 'Ana', bia: 'Bia', rev: 'Rita Revisora' };
function deps(m: ChatManager, boards: Record<string, Task[]>, over: Partial<RestartImpactDeps> = {}): RestartImpactDeps {
  return {
    chats: () => m.interruptible(),
    projects: async () => [
      { id: 'p', name: 'Loja' },
      { id: 'q', name: 'Blog' },
    ],
    projectIds: async () => Object.keys(boards),
    owns: async () => true,
    allTasks: async (id) => boards[id] ?? [],
    openTasks: async (id) => (boards[id] ?? []).filter((t) => t.status !== 'done' && t.status !== 'cancelled'),
    profile: async (_p, id) => (NAMES[id] ? { name: NAMES[id]! } : null),
    ...over,
  };
}

describe('restartInterruptions: quem o reinício corta', () => {
  it('conversa no meio do turno: nome, projeto e a tarefa dela', async () => {
    const { m, open } = manager();
    await open('p', 'sx', 'ana');
    const board = { p: [task({ id: 't-1', title: 'Cor da sala', status: 'doing', staffId: 'ana', sessionId: 'sx' })] };

    const out = await restartInterruptions(deps(m, board));

    expect(out.chats).toEqual([
      { sessionId: 'sx', staff: { id: 'ana', name: 'Ana' }, project: { id: 'p', name: 'Loja' }, task: { id: 't-1', title: 'Cor da sala', role: 'work' }, busy: true, background: false },
    ]);
    // `working()` (o que o `/api/server` devolve) não mudou e bate com a lista.
    expect(m.working()).toEqual({ busy: 1, background: 0 });
  });

  it('conversa só com agents em segundo plano (turno acabado): entra na lista com busy falso e background verdadeiro', async () => {
    const { m, open } = manager();
    const f = await open('p', 'sy', 'bia');
    f.emit({ type: 'system', subtype: 'background_tasks_changed', tasks: [AGENT] });
    endTurn(f);
    await settle();

    const out = await restartInterruptions(deps(m, {}));

    expect(out.chats).toEqual([{ sessionId: 'sy', staff: { id: 'bia', name: 'Bia' }, project: { id: 'p', name: 'Loja' }, task: null, busy: false, background: true }]);
    expect(m.working()).toEqual({ busy: 0, background: 1 });
  });

  it('conversa direta (sem funcionário) vem com staff null; parada e sem segundo plano não entra', async () => {
    const { m, open } = manager();
    await open('p', 'su', null);
    endTurn(await open('p', 'sz', 'ana')); // terminou o turno, nada em segundo plano
    await settle();

    const out = await restartInterruptions(deps(m, {}));

    expect(out.chats.map((c) => [c.sessionId, c.staff])).toEqual([['su', null]]);
  });

  it('tarefa em Fazendo: entra com o responsável; `live` diz se a conversa dela está cortando agora', async () => {
    const { m, open } = manager();
    await open('p', 'sx', 'ana');
    const board = {
      p: [
        task({ id: 't-1', title: 'Cor da sala', status: 'doing', staffId: 'ana', sessionId: 'sx' }),
        task({ id: 't-2', title: 'Parada no limite', status: 'doing', staffId: 'bia', sessionId: 'sw' }),
        task({ id: 't-3', title: 'Na fila', status: 'todo', staffId: 'bia' }),
        task({ id: 't-4', title: 'Pronta', status: 'done', staffId: 'bia' }),
      ],
    };

    const out = await restartInterruptions(deps(m, board));

    expect(out.tasks).toEqual([
      { id: 't-1', title: 'Cor da sala', project: { id: 'p', name: 'Loja' }, kind: 'doing', staff: { id: 'ana', name: 'Ana' }, live: true },
      { id: 't-2', title: 'Parada no limite', project: { id: 'p', name: 'Loja' }, kind: 'doing', staff: { id: 'bia', name: 'Bia' }, live: false },
    ]);
  });

  it('revisão em andamento: o revisor e a conversa dele; com veredito ou de rodada anterior não entra', async () => {
    const { m, open } = manager();
    await open('p', 'sr', 'rev', 'revise');
    const at = '2026-12-20T11:00:00.000Z';
    const board = {
      p: [
        task({ id: 't-1', title: 'Cor da sala', status: 'review', staffId: 'ana', review: { staffId: 'rev', sessionId: 'sr', at } }),
        task({ id: 't-2', title: 'Já decidida', status: 'review', staffId: 'ana', review: { staffId: 'rev', sessionId: 'sd', at, verdict: 'approved' } }),
        task({ id: 't-3', title: 'Rodada velha', status: 'review', staffId: 'ana', review: { staffId: 'rev', sessionId: 'sv', at, superseded: true } }),
        task({ id: 't-4', title: 'Sem revisor ainda', status: 'review', staffId: 'ana' }),
      ],
    };

    const out = await restartInterruptions(deps(m, board));

    expect(out.tasks).toEqual([{ id: 't-1', title: 'Cor da sala', project: { id: 'p', name: 'Loja' }, kind: 'review', staff: { id: 'rev', name: 'Rita Revisora' }, live: true }]);
    // A conversa do revisor aparece também em `chats`, ligada à tarefa pelo papel de revisão.
    expect(out.chats).toMatchObject([{ sessionId: 'sr', staff: { name: 'Rita Revisora' }, task: { id: 't-1', role: 'review' }, busy: true }]);
  });

  it('conversa de card automático é direta (sem tarefa); o card que o reinício corta é o do outro projeto, só se este servidor manda nele', async () => {
    const { m, open } = manager();
    await open('p', 'sa', 'ana');
    const board = {
      p: [task({ id: 't-auto', title: 'Edição solta', status: 'doing', staffId: 'ana', sessionId: 'sa', autoCreated: true })],
      q: [task({ id: 't-9', title: 'Post novo', status: 'doing', staffId: 'bia', sessionId: 'sq' })],
    };

    const out = await restartInterruptions(deps(m, board, { owns: async (id) => id === 'p' }));

    expect(out.chats[0]!.task).toBeNull();
    expect(out.tasks.map((t) => t.id)).toEqual(['t-auto']);
  });

  it('leitura que falha só tira o nome: o aviso sai mesmo assim; nome e título longos são cortados; nada de caminho nem token', async () => {
    const { m, open } = manager();
    await open('p', 'sx', 'ana');
    const long = 'x'.repeat(500);
    const board = { p: [task({ id: 't-1', title: long, status: 'doing', staffId: 'ana', sessionId: 'sx' })] };

    const out = await restartInterruptions(
      deps(m, board, {
        profile: async () => {
          throw new Error('ficha estragada');
        },
        projects: async () => {
          throw new Error('sem projetos');
        },
      }),
    );

    expect(out.chats[0]).toMatchObject({ staff: { id: 'ana', name: 'ana' }, project: { id: 'p', name: 'p' } });
    expect(out.chats[0]!.task!.title.length).toBeLessThanOrEqual(120);
    expect(JSON.stringify(out)).not.toMatch(/MYCO_TOKEN|\/home\/|cwd/);
  });
});
