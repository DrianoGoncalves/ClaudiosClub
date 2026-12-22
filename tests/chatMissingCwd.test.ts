import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { ChatManager } from '../server/chat/manager';
import { missingCwdMessage } from '../server/chat/process';

// A pasta da conversa sumiu (ex.: a worktree de um card removida): antes, o claude/codex saía com "spawn claude ENOENT" (parecia "não instalado")
// e a conversa era tentada de novo. Agora a conversa não abre processo e o motivo vai com o caminho, sem nova tentativa.

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await fs.rm(roots.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

const tick = () => new Promise((r) => setTimeout(r, 30));

async function tmp() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-cwd-'));
  roots.push(root);
  return root;
}

/** Processo falso (claude ou codex): só precisa de stdin/stdout/stderr. */
function fakeChild(pid: number) {
  const stdin = new PassThrough();
  return Object.assign(new EventEmitter(), { stdin, stdout: new PassThrough(), stderr: new PassThrough(), pid, kill: () => undefined });
}

const gone = (dir: string) => `a pasta desta conversa não existe mais (pode ser a worktree de um card já removida): ${dir}`;

describe('pasta da conversa que não existe', () => {
  it('missingCwdMessage: nada para pasta de pé; mensagem com o caminho para pasta sumida', async () => {
    const root = await tmp();
    expect(missingCwdMessage(root)).toBeNull();
    expect(missingCwdMessage(path.join(root, 'worktree-removida'))).toBe(gone(path.join(root, 'worktree-removida')));
  });

  it('Claude: sem pasta, não abre processo e o envio falha com o motivo (controle: com a pasta, abre)', async () => {
    const root = await tmp();
    const missing = path.join(root, 'worktree-removida');
    const spawns: string[] = [];
    const manager = (cwd: string) =>
      new ChatManager({
        transcriptsDir: root,
        usageFile: path.join(root, 'usage.json'),
        listLive: async () => [],
        resolve: async (_p, sid) => ({ sessionId: sid ?? 'sess-cwd', cwd, args: [] }),
        spawnImpl: () => {
          spawns.push(cwd);
          return fakeChild(7001) as never;
        },
        log: () => {},
      });

    await expect(manager(missing).send('p1', null, 'ana', 'oi')).rejects.toThrow(gone(missing));
    await tick();
    expect(spawns).toHaveLength(0);

    // Controle: o mesmo envio com a pasta de pé abre o processo (senão o negativo acima não provaria nada).
    await manager(root).send('p1', null, 'ana', 'oi');
    expect(spawns).toEqual([root]);
  });

  it('Codex: sem pasta, não abre o codex e o envio falha com o motivo (controle: com a pasta, abre)', async () => {
    const root = await tmp();
    const missing = path.join(root, 'worktree-removida');
    const spawns: string[] = [];
    const manager = (cwd: string) =>
      new ChatManager({
        transcriptsDir: root,
        usageFile: path.join(root, 'usage.json'),
        listLive: async () => [],
        resolve: async (_p, sid) => ({
          sessionId: sid ?? 'sess-cx',
          cwd,
          args: [],
          engine: 'codex' as const,
          codex: {
            autonomy: 'acceptEdits' as const,
            model: null,
            effort: null,
            instructions: 'Ficha',
            writableRoots: [],
            readOnlyPaths: [],
            agents: [],
            secrets: { projectPath: cwd, home: path.join(root, 'sem-home'), mycoHome: path.join(root, 'sem-myco') },
            threadId: null,
            threadFile: path.join(root, 'codex-thread.json'),
            mycoUrl: 'http://127.0.0.2:4848',
          },
        }),
        spawnImpl: (cmd) => {
          if (cmd === 'codex') spawns.push(cwd);
          return fakeChild(7002) as never;
        },
        log: () => {},
      });

    await expect(manager(missing).send('p1', null, 'cris', 'oi')).rejects.toThrow(gone(missing));
    await tick();
    expect(spawns).toHaveLength(0);

    await fs.mkdir(path.join(root, 'com-pasta'));
    await manager(path.join(root, 'com-pasta')).send('p1', null, 'cris', 'oi').catch(() => undefined);
    await tick();
    expect(spawns).toHaveLength(1);
  });
});
