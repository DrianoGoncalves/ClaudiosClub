import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatManager } from '../server/chat/manager';

// 25/11/2026: a conversa 1a224b4e ficou com dois `claude -p --resume` filhos do mesmo servidor e a tela passou a mostrar "aberta num terminal" (Trazer/Assumir).
// Processo que este servidor abriu nunca é "outro lugar"; processo de fora (app do Claude, terminal) continua bloqueando.

type Live = { sessionId: string; pid: number; alive: boolean; entrypoint: string; status: string; startedAt: string | null };

const roots: string[] = [];
afterEach(async () => {
  while (roots.length) await fs.rm(roots.pop()!, { recursive: true, force: true }).catch(() => undefined);
});

/** Processo falso do claude: guarda o que recebe no stdin e sai `exitMs` depois que o stdin termina. */
function fake(pid: number, exitMs = 20) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr: new PassThrough(), pid, exitCode: null, signalCode: null, kill: () => proc.emit('exit', 0) });
  const texts: string[] = [];
  let closed = false;
  stdin.on('data', (d: Buffer) =>
    d.toString().split('\n').filter(Boolean).forEach((l) => {
      const ev = JSON.parse(l) as { type?: string; message?: { content?: Array<{ text?: string }> } };
      for (const c of ev.message?.content ?? []) if (c.text) texts.push(c.text);
      if (ev.type === 'user') setImmediate(() => stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'ok' }) + '\n'));
    }),
  );
  stdin.on('finish', () => {
    closed = true;
    setTimeout(() => proc.emit('exit', 0), exitMs);
  });
  return { proc, texts, pid, get closed() { return closed; } };
}

async function boot(o: { resolveMs?: number; live?: () => Live[]; quotaBoost?: () => Promise<null>; kill?: (pid: number) => Promise<void>; isAlive?: (pid: number) => boolean } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-dup-'));
  roots.push(root);
  const spawns: Array<ReturnType<typeof fake>> = [];
  const lines: string[] = [];
  const manager = new ChatManager({
    transcriptsDir: root,
    usageFile: path.join(root, 'usage.json'),
    listLive: async () => (o.live?.() ?? []) as never,
    resolve: async (_p, sid) => {
      if (o.resolveMs) await new Promise((r) => setTimeout(r, o.resolveMs));
      const id = sid ?? 'novo';
      return { sessionId: id, cwd: '.', args: ['--resume', id] };
    },
    spawnImpl: () => {
      const f = fake(5001 + spawns.length);
      spawns.push(f);
      return f.proc as never;
    },
    quotaBoost: o.quotaBoost,
    kill: o.kill,
    isAlive: o.isAlive,
    inspectProcess: async () => ({ name: 'claude.exe', startedAt: null }),
    stopGraceMs: 5_000,
    log: (l) => lines.push(l),
  });
  const chats = (manager as unknown as { chats: Map<string, { running: boolean; pid: number | null; stop(): void }> }).chats;
  return { manager, spawns, lines, chats };
}

const sdk = (pid: number, status = 'waiting'): Live => ({ sessionId: 's', pid, alive: true, entrypoint: 'sdk-cli', status, startedAt: null });

describe('abrir a mesma conversa duas vezes', () => {
  it('dois envios sem await, com o `resolve` lento: um processo só', async () => {
    const { manager, spawns } = await boot({ resolveMs: 60 });
    await Promise.all([manager.send('p', 's', null, 'a'), manager.send('p', 's', null, 'b')]);
    expect(spawns).toHaveLength(1);
    expect([...spawns[0]!.texts].sort()).toEqual(['a', 'b']);
  });

  it('defesa: se uma abertura furar a fila e já houver processo vivo da conversa no mapa, o antigo é parado (não fica solto)', async () => {
    const { manager, spawns, chats, lines } = await boot({ resolveMs: 40 });
    const ensureNow = (manager as unknown as { ensureNow(p: string, s: string, st: null): Promise<{ pid: number | null }> }).ensureNow.bind(manager);
    // Direto no `ensureNow`, sem a fila por conversa: as duas passam pela checagem do mapa antes de qualquer `set`.
    const [a, b] = await Promise.all([ensureNow('p', 's', null), ensureNow('p', 's', null)]);
    expect(spawns).toHaveLength(2);
    expect(a).not.toBe(b);
    expect(chats.get('s')).toBe(b);
    await vi.waitFor(() => expect(spawns[0]!.closed).toBe(true)); // o primeiro foi encerrado
    expect(spawns[1]!.closed).toBe(false);
    expect(lines.some((l) => l.includes('encerrando o antigo'))).toBe(true);
  });
});

describe('processo do próprio Claudio’s Club nunca é "aberto em outro lugar"', () => {
  it('o processo aberto aqui (pid do mapa) não aparece em `elsewhere`', async () => {
    let pid = 0;
    const { manager, spawns } = await boot({ live: () => (pid ? [sdk(pid)] : []) });
    await manager.send('p', 's', null, 'oi');
    pid = spawns[0]!.pid;
    expect((await manager.snapshot('p', 's')).elsewhere).toBeNull();
  });

  it('solto do mapa (registro sobrescrito): não aparece em `elsewhere` e a próxima mensagem o encerra, sem bloquear', async () => {
    const alive = new Set<number>();
    const killed: number[] = [];
    const { manager, spawns, chats, lines } = await boot({
      live: () => [...alive].map((pid) => sdk(pid)),
      isAlive: (pid) => alive.has(pid),
      kill: async (pid) => {
        killed.push(pid);
        alive.delete(pid);
      },
    });
    await manager.send('p', 's', null, 'oi');
    const stray = spawns[0]!.pid;
    alive.add(stray);
    chats.delete('s'); // o registro em memória se perdeu, o processo segue vivo
    expect((await manager.snapshot('p', 's')).elsewhere).toBeNull();
    await manager.send('p', 's', null, 'de novo'); // não é "outra conversa": abre aqui
    expect(killed).toEqual([stray]);
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.texts).toEqual(['de novo']);
    expect(lines.some((l) => l.includes('processo duplicado do Claudio’s Club'))).toBe(true);
  });

  it('depois que o processo sai, o pid sai da conta (pid reaproveitado por outro programa volta a contar como de fora)', async () => {
    let pid = 0;
    const { manager, spawns, chats } = await boot({ live: () => (pid ? [sdk(pid)] : []) });
    await manager.send('p', 's', null, 'oi');
    pid = spawns[0]!.pid;
    chats.get('s')!.stop();
    await vi.waitFor(() => expect(chats.get('s')!.running).toBe(false));
    expect((await manager.snapshot('p', 's')).elsewhere).toMatchObject({ pid, orphan: false });
  });

  it('processo de fora (app do Claude ou terminal) segue bloqueando o envio e aparecendo com Trazer/Assumir', async () => {
    const outside: Live = { sessionId: 's', pid: 99_101, alive: true, entrypoint: 'claude-desktop', status: 'waiting', startedAt: null };
    const { manager, spawns } = await boot({ live: () => [outside] });
    expect((await manager.snapshot('p', 's')).elsewhere).toMatchObject({ pid: 99_101, entrypoint: 'claude-desktop', orphan: false });
    await expect(manager.send('p', 's', null, 'oi')).rejects.toThrow(/feche lá|aberta/i);
    expect(spawns).toHaveLength(0);
  });

  it('de fora e do Club ao mesmo tempo: o de fora continua sendo mostrado', async () => {
    let own = 0;
    const outside: Live = { sessionId: 's', pid: 99_102, alive: true, entrypoint: 'cli', status: 'waiting', startedAt: null };
    const { manager, spawns } = await boot({ live: () => (own ? [sdk(own), outside] : []) });
    await manager.send('p', 's', null, 'oi');
    own = spawns[0]!.pid;
    expect((await manager.snapshot('p', 's')).elsewhere).toMatchObject({ pid: 99_102 });
  });
});

describe('envio depois das esperas', () => {
  it('a conversa fechou durante a espera da folga de cota: reabre e a mensagem vai para o processo novo (não se perde no que saiu)', async () => {
    let calls = 0;
    let stop: () => void = () => {};
    const { manager, spawns, chats } = await boot({
      quotaBoost: async () => {
        if (++calls === 2) {
          stop();
          await vi.waitFor(() => expect(chats.get('s')!.running).toBe(false)); // o processo antigo saiu
        }
        return null;
      },
    });
    await manager.send('p', 's', null, 'primeira');
    stop = () => chats.get('s')!.stop();
    await manager.send('p', 's', null, 'segunda');
    expect(spawns).toHaveLength(2);
    expect(spawns[0]!.texts).toEqual(['primeira']);
    expect(spawns[1]!.texts).toEqual(['segunda']);
  });
});
