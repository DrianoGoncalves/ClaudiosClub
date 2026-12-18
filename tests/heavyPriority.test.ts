import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { RANK, acquire, currentHolder, release } from '../scripts/hooks/heavy-lock.mjs';
import { HeavyAbortedError, cachedCheck, withHeavyLock } from '../server/heavyQueue';

// A fila de validação pesada com prioridade (mescla > prova > terminal) e o tempo: o orçamento de execução começa quando a vez chega, e o teto da espera desiste sem tirar a vaga.

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fila-prioridade-'));
afterAll(() => fs.rm(root, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
const dirOf = async () => {
  const dir = path.join(root, `d${n++}`);
  await fs.mkdir(dir, { recursive: true });
  return dir;
};

describe('fila de validação: quem pega a vaga livre', () => {
  it('com a vaga ocupada: mescla > prova > terminal, e entre provas, quem chegou antes', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const order: string[] = [];
    const waiter = (key: string, rank: number, arrivedAt: number) =>
      acquire({ dir, key, pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, rank, arrivedAt }).then(async () => {
        order.push(key);
        await release(dir, key);
      });
    // Chegam nesta ordem (o `arrivedAt` diz quando cada uma começou a esperar): terminal, prova A, mescla, prova B.
    const all = [waiter('terminal', RANK.terminal, 1), waiter('prova-A', RANK.proof, 2), waiter('mescla', RANK.merge, 3), waiter('prova-B', RANK.proof, 4)];
    await sleep(100);
    await release(dir, 'segura');
    await Promise.all(all);
    expect(order).toEqual(['mescla', 'prova-A', 'prova-B', 'terminal']);
  });

  it('a entrada de quem já morreu na fila não segura a vez de quem vem depois', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    // Um registro de espera de prioridade máxima, de um processo que não existe (o nome do arquivo é o do `waitFile` do heavy-lock).
    const ghost = path.join(dir, 'espera', `${createHash('sha256').update('fantasma').digest('hex').slice(0, 32)}.json`);
    await fs.mkdir(path.dirname(ghost), { recursive: true });
    await fs.writeFile(ghost, JSON.stringify({ key: 'fantasma', rank: RANK.merge, since: 1, pid: 999_999, label: '' }));
    const pending = acquire({ dir, key: 'vez', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, rank: RANK.terminal, arrivedAt: 5 });
    await sleep(100);
    await release(dir, 'segura');
    expect((await pending).acquired).toBe(true);
    await expect(fs.stat(ghost)).rejects.toMatchObject({ code: 'ENOENT' });
    await release(dir, 'vez');
  });

  it('o teto da espera desta chamada: passou, `HeavyAbortedError`, o comando não roda e a vaga segue de quem segurava', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    let ran = false;
    await expect(
      withHeavyLock(
        'npm test',
        async () => {
          ran = true;
          return 1;
        },
        { label: 't', leaseMs: 60_000, dir, waitMaxMs: 150 },
      ),
    ).rejects.toBeInstanceOf(HeavyAbortedError);
    expect(ran).toBe(false);
    expect(await currentHolder(dir)).toMatchObject({ key: 'segura' });
    expect(await fs.readdir(path.join(dir, 'espera'))).toEqual([]);
    await release(dir, 'segura');
  });
});

describe('fila de validação: quem não quer mais a vez (card que saiu da entrega)', () => {
  it('`stillWanted` falso na espera: `HeavyAbortedError`, `run` não roda e a vaga segue de quem segurava', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const run = vi.fn(async () => 'rodou');
    const stillWanted = vi.fn(async () => false);
    await expect(withHeavyLock('npm test', run, { label: 't', leaseMs: 60_000, dir, stillWanted })).rejects.toBeInstanceOf(HeavyAbortedError);
    expect(stillWanted).toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(await currentHolder(dir)).toMatchObject({ key: 'segura' });
    expect(await fs.readdir(path.join(dir, 'espera'))).toEqual([]);
    await release(dir, 'segura');
  });

  it('`stillWanted` verdadeiro: a espera segue e a prova roda quando a vez chega', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const run = vi.fn(async () => 'rodou');
    const pending = withHeavyLock('npm test', run, { label: 't', leaseMs: 60_000, dir, stillWanted: async () => true, rank: RANK.proof });
    await sleep(100);
    await release(dir, 'segura');
    expect(await pending).toBe('rodou');
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('`stillWanted` que lança conta como "quer": a espera segue e a prova roda (não roda sem a fila)', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const run = vi.fn(async () => 'rodou');
    const pending = withHeavyLock('npm test', run, {
      label: 't',
      leaseMs: 60_000,
      dir,
      stillWanted: async () => {
        throw new Error('quadro ilegível');
      },
    });
    await sleep(100);
    await release(dir, 'segura');
    expect(await pending).toBe('rodou');
  });
});

describe('fila de validação: a resposta de "ainda quer" vale por um prazo', () => {
  it('lê o quadro de novo só depois do prazo', async () => {
    let t = 0;
    let ok = true;
    const check = vi.fn(async () => ok);
    const wanted = cachedCheck(check, 30_000, () => t);
    expect(await wanted()).toBe(true);
    ok = false;
    t = 10_000;
    expect(await wanted()).toBe(true); // dentro do prazo: não relê
    expect(check).toHaveBeenCalledTimes(1);
    t = 30_000;
    expect(await wanted()).toBe(false);
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe('fila de validação: o tempo de execução', () => {
  it('começa quando a vez chega: a espera não come o `runBudgetMs`', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const pending = withHeavyLock(
      'npm test',
      async (_held, runSignal) => {
        await sleep(50);
        return runSignal.aborted;
      },
      { label: 't', leaseMs: 60_000, dir, runBudgetMs: 150, rank: RANK.proof },
    );
    // A espera passa do orçamento (150 ms); a execução (50 ms) não.
    await sleep(400);
    await release(dir, 'segura');
    expect(await pending).toBe(false);
  });

  it('acaba com o comando rodando: o `runSignal` aborta quando o orçamento de execução passa', async () => {
    const dir = await dirOf();
    const aborted = await withHeavyLock('npm test', (_held, runSignal) => new Promise<boolean>((resolve) => runSignal.addEventListener('abort', () => resolve(true))), {
      label: 't',
      leaseMs: 60_000,
      dir,
      runBudgetMs: 100,
    });
    expect(aborted).toBe(true);
  });
});
