import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountUsage, Project } from '../shared/model';
import type { ToolAdapter } from '../server/adapters/types';
import { CONTINUE_TEXT } from '../server/chat/autoContinue';
import { CodexProcess } from '../server/chat/codexProcess';
import { RESTART_TEXT, RETRY_TEXT } from '../server/chat/items';
import { attachThreadId } from '../server/sessionsRegistry';
import { StaffService } from '../server/staff/service';
import { saveProfile } from '../server/staff/store';
import { removeTemp } from './support/tmp';

// Conversa do Codex cujo primeiro turno morreu antes do `thread.started`: a retomada não pode chegar só com o texto curto ("O turno foi interrompido…"),
// numa thread vazia. Ela leva o pedido original (guardado ao lado do codex-thread.json), ou retoma a thread do registro do Club.

const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-codex-nothread-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

const tick = () => new Promise((r) => setTimeout(r, 15));

/** Cada `spawn` devolve uma execução falsa nova do `codex`: `prompt()` é o que foi pelo stdin. */
function fakeCodex() {
  const runs: Array<{ args: string[]; prompt: () => string; emit: (ev: object) => void; close: (code?: number | null) => void }> = [];
  const spawnImpl = (_cmd: string, args: string[]) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr, pid: 5000 + runs.length });
    let prompt = '';
    stdin.on('data', (d: Buffer) => (prompt += d.toString()));
    runs.push({ args, prompt: () => prompt, emit: (ev) => void stdout.write(JSON.stringify(ev) + '\n'), close: (code = 0) => void child.emit('close', code) });
    return child as never;
  };
  return { runs, spawnImpl, last: () => runs[runs.length - 1]! };
}

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-codex-nothread-'));
});
afterAll(() => removeTemp(root, home));

const secrets = { projectPath: '/proj', home: '/nao-existe', mycoHome: '/nao-existe/.myco' };
const open = (f: ReturnType<typeof fakeCodex>, dir: string, over: { threadId?: string | null } = {}) =>
  new CodexProcess({ cwd: '/proj', sessionId: path.basename(dir), permissionMode: 'default', secrets, threadFile: path.join(dir, 'codex-thread.json'), spawnImpl: f.spawnImpl, ...over });

const PEDIDO = '[MyCo] [Tarefa "Corrigir o login"] Corrija o erro 500 em /login e rode os testes.';
const THREAD = '01a214ca-c675-7000-a724-03af98c5048b';

/** O primeiro turno cai: o processo sai sem ter emitido nada (nem `thread.started`). */
async function diesWithoutThread(chat: CodexProcess, f: ReturnType<typeof fakeCodex>, text = PEDIDO) {
  chat.start();
  chat.send(text);
  await tick();
  f.last().close(1);
  await tick();
}

describe('Codex: retomada de conversa sem thread', () => {
  it('o primeiro turno morreu sem thread: a retomada (RETRY_TEXT) leva o pedido original, nunca só o texto curto', async () => {
    const f = fakeCodex();
    const chat = open(f, path.join(root, 'a'));
    await diesWithoutThread(chat, f);
    expect(f.runs).toHaveLength(1);

    chat.send(RETRY_TEXT);
    await tick();
    const retry = f.last();
    expect(retry).not.toBe(f.runs[0]);
    expect(retry.args).not.toContain('resume'); // sem thread para retomar: abre uma nova
    expect(retry.prompt()).toContain(PEDIDO);
    expect(retry.prompt()).toContain(RETRY_TEXT);
    expect(retry.prompt()).not.toBe(RETRY_TEXT);
    // O pedido vem antes da retomada.
    expect(retry.prompt().indexOf(PEDIDO)).toBeLessThan(retry.prompt().indexOf(RETRY_TEXT));
  });

  it('as outras portas (continue do limite, retomada do reinício) levam o pedido do mesmo jeito', async () => {
    const f = fakeCodex();
    const chat = open(f, path.join(root, 'b'));
    await diesWithoutThread(chat, f);
    for (const text of [CONTINUE_TEXT, RESTART_TEXT]) {
      chat.send(text);
      await tick();
      expect(f.last().prompt()).toContain(PEDIDO);
      expect(f.last().prompt()).toContain(text);
      f.last().close(1);
      await tick();
    }
  });

  it('o servidor reiniciou: o processo novo lê o pedido guardado em codex-pedido.json e o leva na retomada', async () => {
    const dir = path.join(root, 'c');
    const f1 = fakeCodex();
    await diesWithoutThread(open(f1, dir), f1);
    await tick();
    expect(JSON.parse(await fs.readFile(path.join(dir, 'codex-pedido.json'), 'utf8')).prompt).toBe(PEDIDO);

    const f2 = fakeCodex();
    const reopened = open(f2, dir); // sem threadId: não houve thread.started
    reopened.start();
    reopened.send(RESTART_TEXT);
    await tick();
    expect(f2.last().args).not.toContain('resume');
    expect(f2.last().prompt()).toContain(PEDIDO);
    expect(f2.last().prompt()).toContain(RESTART_TEXT);
  });

  it('a conversa abriu já numa retomada e o pedido não foi guardado: o aviso diz que o histórico não está aqui, em vez de só o texto curto', async () => {
    const f = fakeCodex();
    const chat = open(f, path.join(root, 'd'));
    chat.start();
    chat.send(RESTART_TEXT);
    await tick();
    expect(f.last().prompt()).toContain(RESTART_TEXT);
    expect(f.last().prompt()).toContain('histórico anterior desta conversa não está disponível');
    // A retomada não vira "pedido original": a mensagem de verdade seguinte é que fica guardada.
    f.last().close(1);
    await tick();
    chat.send('faça o deploy');
    await tick();
    expect(f.last().prompt()).toBe('faça o deploy');
  });

  it('com thread (o histórico dela tem o pedido): nada é acrescentado', async () => {
    const f = fakeCodex();
    const chat = open(f, path.join(root, 'e'));
    chat.start();
    chat.send(PEDIDO);
    await tick();
    f.last().emit({ type: 'thread.started', thread_id: THREAD });
    f.last().emit({ type: 'turn.completed', usage: { input_tokens: 1 } });
    await tick();
    f.last().close(0);
    await tick();

    chat.send(RETRY_TEXT);
    await tick();
    expect(f.last().args.slice(-2)).toEqual([THREAD, '-']);
    expect(f.last().prompt()).toBe(RETRY_TEXT);
  });

  it('o pedido sozinho (primeira execução, ou o plano B refazendo o mesmo turno) não é repetido', async () => {
    const f = fakeCodex();
    const chat = open(f, path.join(root, 'f'));
    await diesWithoutThread(chat, f);
    expect(f.runs[0]!.prompt()).toBe(PEDIDO);
  });
});

describe('Codex: thread do registro do Club quando o codex-thread.json sumiu', () => {
  const project = (): Project => ({ id: 'proj-id', path: path.join(root, 'proj'), name: 'proj', exists: true, worktreeOf: null, hasClaudeMd: false, agentCount: 0, skillCount: 0, sessionCount: 0, lastActivityAt: null });
  const adapter = { listProjects: async () => [project()] } as unknown as ToolAdapter;
  const noUsage = async (): Promise<AccountUsage> => ({ tapInstalled: true, limits: [], updatedAt: null });

  it('sem codex-thread.json (limpeza de 3 dias) a conversa retoma o thread do registro, se o rollout existe; sem rollout, abre thread nova', async () => {
    const codexHome = path.join(root, 'codex-home');
    const prev = process.env.CODEX_HOME;
    process.env.CODEX_HOME = codexHome;
    try {
      await fs.mkdir(path.join(root, 'proj', '.vps'), { recursive: true });
      const sessionsFile = path.join(root, 'sessions-registry.json');
      const svc = new StaffService(adapter, { runDir: path.join(root, 'run'), claudeConfigFile: path.join(root, 'claude.json'), mycoUrl: 'http://127.0.0.1:4848', readUsage: noUsage, codexEnabled: async () => true, sessionsFile });
      const p = (await svc.hire('proj-id', { name: 'Dav', role: 'Revisor', mission: 'Revisar', autonomy: 'acceptEdits', launch: false, engine: 'codex', model: 'gpt-6-sol' }, true))!.profile;
      await saveProfile(project().path, p);

      const spawn = (await svc.chatSpawn('proj-id', null, p.id))!;
      const id = spawn.sessionId;
      expect(spawn.codex!.threadId).toBeNull();
      await attachThreadId(id, THREAD, sessionsFile); // o Codex deu o thread no primeiro turno

      // Sem o codex-thread.json em run/ e sem rollout no ~/.codex: não há o que retomar.
      expect((await svc.chatSpawn('proj-id', id, p.id))!.codex!.threadId).toBeNull();

      // O rollout existe: retoma o thread do registro.
      const dir = path.join(codexHome, 'sessions', '2026', '11', '25');
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, `rollout-2026-11-25T22-19-00-${THREAD}.jsonl`), '{}\n');
      expect((await svc.chatSpawn('proj-id', id, p.id))!.codex!.threadId).toBe(THREAD);

      // O arquivo de run/ continua mandando quando existe.
      const own = '01a214ca-0000-7000-8000-000000000001';
      await fs.mkdir(path.join(root, 'run', id), { recursive: true });
      await fs.writeFile(path.join(root, 'run', id, 'codex-thread.json'), JSON.stringify({ threadId: own }));
      expect((await svc.chatSpawn('proj-id', id, p.id))!.codex!.threadId).toBe(own);
    } finally {
      if (prev === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prev;
    }
  });
});
