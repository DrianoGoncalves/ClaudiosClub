import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { RANK, acquire, currentHolder, release, waitingOrder } from '../scripts/hooks/heavy-lock.mjs';
import { dropConversation, heavyTreeOf, listProcesses, type ProcRow } from '../server/heavyQueue';

// Critério 9: a conversa fecha, a árvore do pedido de terminal é encerrada e a vez é solta; terminal sem sessão e prova/mescla do Club não são tocados.

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fila-fechar-'));
afterAll(() => fs.rm(root, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const dirOf = async () => {
  const dir = path.join(root, `d${n++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
};

describe('a conversa fecha: a vez e a validação dela', () => {
  it('a lista de processos é a da máquina de verdade (o próprio processo do teste aparece, com o pai e a hora de início)', async () => {
    const rows = await listProcesses();
    const me = rows.find((r) => r.pid === process.pid);
    expect(me).toBeDefined();
    expect(me?.ppid).toBeGreaterThan(0);
    expect(Math.abs((me?.started ?? 0) - Date.now())).toBeLessThan(24 * 3_600_000);
  });

  it('encerra a validação pesada da árvore do pedido de terminal e solta a vez; a prova do Club e o terminal sem sessão seguem', async () => {
    const dir = await dirOf();
    const since = Date.now();
    // A conversa c1 segura a vaga com um pedido de terminal (o pid do dono é o processo do Claude, que não se mata).
    await acquire({ dir, key: 'c1-vez', owner: 'c1', pid: process.pid, leaseMs: 600_000, maxWaitMs: Infinity, label: 'npx vitest run', info: { project: 'P', staffId: 'ada', kind: 'terminal' } });
    const ctl = new AbortController();
    const base = { dir, pid: process.pid, leaseMs: 600_000, maxWaitMs: Infinity, pollMs: 20, signal: ctl.signal };
    const waiting = [
      acquire({ ...base, key: 'prova-club', rank: RANK.proof, info: { project: 'P', taskId: 't-1', kind: 'prova' } }),
      acquire({ ...base, key: 'terminal-sem-sessao', label: 'npm test', info: { kind: 'terminal' } }),
      // Um subagent da c1 (dono `c1:<agente>`, não o mesmo dono da vez: a mesma conversa com o mesmo dono reaproveita a trava, ver `attempt`).
      acquire({ ...base, key: 'c1-espera', owner: 'c1:sub', label: 'npm test', info: { project: 'P', kind: 'terminal' } }),
    ];
    await sleep(60);
    // A árvore de c1: a validação pesada que começou depois da vez (9001 e o neto 9005) morre; o resto da máquina não.
    const rows: ProcRow[] = [
      { pid: 9001, ppid: process.pid, started: since + 1_000, command: 'node node_modules/vitest/vitest.mjs run' },
      { pid: 9005, ppid: 9001, started: since + 2_000, command: 'node node_modules/typescript/bin/tsc -p .' },
      { pid: 9002, ppid: process.pid, started: since - 600_000, command: 'npx vitest run' }, // antes da vez: não é desta validação
      { pid: 9003, ppid: 1, started: since + 1_000, command: 'npx vitest run' }, // fora da árvore
      { pid: 9004, ppid: process.pid, started: since + 1_000, command: 'git status' }, // não é validação pesada
    ];
    expect(heavyTreeOf(process.pid, rows, since).sort()).toEqual([9001, 9005]);

    const killed: number[] = [];
    const out = await dropConversation('c1', { dir, list: async () => rows, kill: (pid) => killed.push(pid) });
    expect(out.released).toBe(true);
    expect(killed.sort()).toEqual([9001, 9005]);
    // A vez de c1 saiu: quem vem depois a pega (a prova do Club, na frente do terminal sem sessão), e a espera de c1 sumiu da fila.
    let holder = null;
    for (let i = 0; i < 500 && holder === null; i++) {
      await sleep(10);
      holder = await currentHolder(dir);
    }
    expect(holder).toMatchObject({ key: 'prova-club' });
    expect((await waitingOrder(dir)).map((w) => w.kind)).toEqual(['terminal']);
    await release(dir, 'prova-club');
    ctl.abort();
    await Promise.all(waiting);
  });

  it('sem pedido de terminal com a sessão (e sem vez) nada é encerrado nem solto', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'club-prova', pid: process.pid, leaseMs: 600_000, maxWaitMs: Infinity, info: { kind: 'prova' } });
    const killed: number[] = [];
    const rows: ProcRow[] = [{ pid: 9100, ppid: process.pid, started: Date.now(), command: 'npx vitest run' }];
    expect(await dropConversation('c2', { dir, list: async () => rows, kill: (pid) => killed.push(pid) })).toEqual({ released: false, killed: [] });
    expect(await dropConversation(null, { dir, list: async () => rows, kill: (pid) => killed.push(pid) })).toEqual({ released: false, killed: [] });
    expect(killed).toEqual([]);
    expect(await currentHolder(dir)).toMatchObject({ key: 'club-prova' }); // a prova do Club segue com a vaga
    await release(dir, 'club-prova');
  });
});
