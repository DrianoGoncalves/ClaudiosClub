import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AGING_MS, RANK, RESERVE_MS, STARVED_MS, acquire, currentHolder, release, reserve, waitingOrder } from '../scripts/hooks/heavy-lock.mjs';
import { HeavyAbortedError, cachedCheck, withHeavyLock } from '../server/heavyQueue';
import { removeTemp } from './support/tmp';

// A fila de validação pesada com prioridade (mescla > prova > terminal) e o tempo: o orçamento de execução começa quando a vez chega, e o teto da espera desiste sem tirar a vaga.

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fila-prioridade-'));
afterAll(() => removeTemp(root)); // no Windows, `rm` seco dá ENOTEMPTY/EBUSY com handle aberto: com novas tentativas e sem lançar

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
    const t0 = Date.now() - 60_000; // chegadas de um minuto atrás: nenhuma envelheceu (ver `AGING_MS`)
    const all = [waiter('terminal', RANK.terminal, t0 + 1), waiter('prova-A', RANK.proof, t0 + 2), waiter('mescla', RANK.merge, t0 + 3), waiter('prova-B', RANK.proof, t0 + 4)];
    await sleep(100);
    await release(dir, 'segura');
    await Promise.all(all);
    expect(order).toEqual(['mescla', 'prova-A', 'prova-B', 'terminal']);
  });

  it('quem espera 2 prazos sobe para a classe da mescla, mas a mescla de origem vem antes das envelhecidas (t-37668a); passou de 4 prazos, a envelhecida passa à frente dela', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const order: string[] = [];
    const waiter = (key: string, rank: number, arrivedAt: number) =>
      acquire({ dir, key, pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, rank, arrivedAt }).then(async () => {
        order.push(key);
        await release(dir, key);
      });
    // Prova (que voltou, com a chegada de horas atrás) e terminal passaram de `AGING_MS` (classe 0, `since` mais antigo que o da mescla): a mescla nova passa as duas. A prova de 4 prazos passa a mescla.
    const all = [
      waiter('terminal', RANK.terminal, Date.now() - AGING_MS - 1_000),
      waiter('prova-envelhecida', RANK.proof, Date.now() - AGING_MS - 2_000),
      waiter('mescla', RANK.merge, Date.now()),
      waiter('prova-faminta', RANK.proof, Date.now() - STARVED_MS - 1_000),
    ];
    await sleep(100);
    await release(dir, 'segura');
    await Promise.all(all);
    expect(order).toEqual(['prova-faminta', 'mescla', 'prova-envelhecida', 'terminal']);
  });

  it('critério 3: com mescla chegando sem parar, o terminal pega a vaga em 4 prazos (relógio e vivo injetados)', async () => {
    const dir = await dirOf();
    const T0 = 1_700_000_000_000;
    let t = T0; // relógio simulado: cada passo do laço é um minuto
    const now = () => t;
    const alive = () => true;
    const ctl = new AbortController();
    const base = { dir, pid: process.pid, leaseMs: 10 * 3_600_000, maxWaitMs: Infinity, pollMs: 5, now, alive, signal: ctl.signal };
    let terminalAt = -1;
    const pending: Promise<unknown>[] = [acquire({ ...base, key: 'segura', rank: RANK.merge, arrivedAt: T0 })];
    pending.push(
      acquire({ ...base, key: 'terminal', rank: RANK.terminal, arrivedAt: T0 }).then((g) => {
        // `waitedMs` é o relógio simulado até a vez (a chamada começou em T0): não depende de quando este `then` roda.
        if (g.acquired) terminalAt = g.waitedMs / 60_000;
      }),
    );
    // Espera o registro de cada espera aparecer na fila (e a vaga mudar de mãos), em vez de contar com um tempo fixo.
    const queued = (k: string) => fs.stat(path.join(dir, 'espera', `${createHash('sha256').update(k).digest('hex').slice(0, 32)}.json`)).then(() => true, () => false);
    const until = async (ok: () => Promise<boolean>) => {
      for (let i = 0; i < 5_000 && !(await ok()); i++) await sleep(2);
    };
    await until(() => queued('terminal'));
    for (let m = 1; m <= 120 && terminalAt < 0; m++) {
      t = T0 + m * 60_000;
      pending.push(acquire({ ...base, key: `mescla-${m}`, rank: RANK.merge, arrivedAt: t })); // chega mais uma mescla antes de a vaga sair
      await until(() => queued(`mescla-${m}`));
      const h = await currentHolder(dir, { now: t, alive });
      if (h) await release(dir, h.key); // a vez passa a quem está na frente agora
      // A vaga solta fica livre um instante: só conta como passada quando outro a pega (não quando ninguém a segura).
      await until(async () => {
        if (terminalAt >= 0) return true;
        const cur = await currentHolder(dir, { now: t, alive });
        return cur !== null && cur.key !== h?.key;
      });
    }
    ctl.abort();
    await Promise.allSettled(pending);
    // Envelhece em 4 prazos (104 min, `STARVED_MS`): antes disso as mesclas passam (a de origem vem antes da envelhecida); no minuto 104 o terminal vai à classe -1, à frente de qualquer mescla.
    expect(terminalAt).toBe(STARVED_MS / 60_000);
  });

  it('a trava e a espera gravam quem e o quê quando conhecidos; comando, caminho e token nunca entram', async () => {
    const dir = await dirOf();
    const info = { project: 'Painel', staffId: 'ada-215f', taskId: 't-1', title: 'Fila', kind: 'prova' as const, command: 'npm test -- x', token: 'segredo' };
    await acquire({ dir, key: 'a', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, label: 'npm test', info });
    const holder = await currentHolder(dir);
    expect(holder?.info).toEqual({ project: 'Painel', staffId: 'ada-215f', taskId: 't-1', title: 'Fila', kind: 'prova' });
    expect(JSON.stringify(holder)).not.toMatch(/segredo|npm test -- x/);
    // Quem espera: o registro leva o mesmo quadro, e o que não é conhecido fica de fora (sem `info` quando nada é).
    const waiting = acquire({ dir, key: 'b', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, info: { project: 'Painel', kind: 'terminal' } });
    // Espera o registro da espera aparecer (sob carga 60 ms não bastam: `readdir` vazio dava `readFile` do próprio diretório, EISDIR).
    let file = '';
    for (let i = 0; i < 500 && !file; i++) {
      file = (await fs.readdir(path.join(dir, 'espera')).catch(() => [] as string[])).find((n) => n.endsWith('.json')) ?? '';
      if (!file) await sleep(20);
    }
    expect(file).not.toBe('');
    expect(JSON.parse(await fs.readFile(path.join(dir, 'espera', file), 'utf8')).info).toEqual({ project: 'Painel', kind: 'terminal' });
    await release(dir, 'a');
    await waiting;
    await release(dir, 'b');
    await acquire({ dir, key: 'c', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    expect(await currentHolder(dir)).not.toHaveProperty('info');
    await release(dir, 'c');
  });

  it('withHeavyLock leva quem e o quê à trava que pega; sem `info`, a trava sai sem o campo', async () => {
    const dir = await dirOf();
    let seen: unknown = null;
    const info = { project: 'Painel', taskId: 't-47034f', title: 'Fila', staffId: 'ada-215f', kind: 'mescla' as const };
    await withHeavyLock('npm test', async () => (seen = await currentHolder(dir)), { label: 'testes', leaseMs: 60_000, dir, info });
    expect(seen).toMatchObject({ info });
    await withHeavyLock('npm test', async () => (seen = await currentHolder(dir)), { label: 'testes', leaseMs: 60_000, dir });
    expect(seen).not.toHaveProperty('info');
  });

  it('quem espera recebe, no aviso, quem segura (projeto, card, título, funcionário e tipo), e a lista da máquina traz só isso, na ordem da fila', async () => {
    const dir = await dirOf();
    const prova = { project: 'Painel', taskId: 't-1', title: 'Fila', staffId: 'ada-215f', kind: 'prova' as const };
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, label: 'npm test', info: prova });
    const waits: unknown[] = [];
    const pending = withHeavyLock('npm test', async () => 1, { label: 'testes', leaseMs: 60_000, dir, onWait: (w) => waits.push(w) });
    for (let i = 0; i < 500 && waits.length === 0; i++) await sleep(10); // o aviso sai quando a espera começa (a máquina pode estar cheia)
    expect(waits[0]).toMatchObject({ holderInfo: prova });
    // Três esperas de projetos diferentes: a lista da máquina tem as três na ordem da fila, sem comando (que leva um segredo), sem pid nem caminho.
    const ctl = new AbortController();
    const now = Date.now();
    const base = { dir, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, signal: ctl.signal };
    const others = [
      acquire({ ...base, key: 'terminal-x', pid: process.pid, label: 'npm test -- --token=SEGREDO', rank: RANK.terminal, arrivedAt: now - 120_000, info: { project: 'Outro', staffId: 'leo', kind: 'terminal' } }),
      acquire({ ...base, key: 'mescla-x', pid: process.pid, label: 'npm test', rank: RANK.merge, arrivedAt: now - 30_000, info: { project: 'Outro', taskId: 't-9', title: 'Mescla de outro', kind: 'mescla' } }),
      acquire({ ...base, key: 'prova-x', pid: process.pid, label: 'npx vitest run', rank: RANK.proof, arrivedAt: now - 60_000, info: prova }),
    ];
    // Espera as quatro esperas (as três e a do `withHeavyLock` da linha de cima) aparecerem: a máquina pode estar cheia.
    let list = await waitingOrder(dir);
    for (let i = 0; i < 500 && list.length < 4; i++) {
      await sleep(10);
      list = await waitingOrder(dir);
    }
    // A do `withHeavyLock` não tem `info` (o servidor sem projeto): não tem tipo.
    expect(list.map((w) => w.kind)).toEqual(['mescla', 'prova', 'terminal', undefined]);
    expect(list[0]).toEqual({ project: 'Outro', taskId: 't-9', title: 'Mescla de outro', kind: 'mescla', since: new Date(now - 30_000).toISOString() });
    expect(JSON.stringify(list)).not.toMatch(/SEGREDO|vitest|token|pid|\\/);
    ctl.abort();
    await Promise.all(others);
    await release(dir, 'segura');
    await pending;
  });

  it('critério 8: a prova retida pelo teto (reserva com a hora em que foi pedida) pega a vaga antes do terminal que chegou depois', async () => {
    const dir = await dirOf();
    const pedida = Date.now() - 10 * 60_000; // a 3ª prova foi pedida há 10 min e só agora cabe no teto
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    await reserve(dir, { owner: 'prova:P:t3', since: pedida, info: { project: 'P', taskId: 't3', kind: 'prova' }, pid: process.pid });
    const order: string[] = [];
    const terminal = acquire({ dir, key: 'terminal-1', owner: 'conv-t', label: 'npm test', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, rank: RANK.terminal, arrivedAt: Date.now() }).then(async () => {
      order.push('terminal');
      await release(dir, 'terminal-1');
    });
    await sleep(60);
    await release(dir, 'segura');
    // Vaga livre, mas a reserva da prova está na frente: o terminal não pega.
    await sleep(120);
    expect(await currentHolder(dir)).toBeNull();
    // A prova roda (mesmo dono, comando qualquer): leva a vez de quando foi pedida, e vai antes do terminal.
    const prova = acquire({ dir, key: 'prova-3', owner: 'prova:P:t3', label: 'npm test', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, rank: RANK.proof }).then(async () => {
      order.push('prova');
      await release(dir, 'prova-3');
    });
    await Promise.all([terminal, prova]);
    expect(order).toEqual(['prova', 'terminal']);
  });

  it('R6: a reserva da prova retida só barra o terminal: as provas em voo e a mescla passam por ela, e a reserva nunca envelhece', async () => {
    const dir = await dirOf();
    const now = Date.now();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    // A 3ª prova retida foi pedida há 40 min (mais de 2 prazos): se a reserva envelhecesse, passaria à frente das mesclas.
    await reserve(dir, { owner: 'prova:P:t3', since: now - 40 * 60_000, info: { project: 'P', taskId: 't3', kind: 'prova' }, pid: process.pid });
    const ctl = new AbortController();
    const base = { dir, pid: process.pid, leaseMs: 600_000, maxWaitMs: Infinity, pollMs: 20, signal: ctl.signal };
    const order: string[] = [];
    const run = (key: string, p: Promise<{ acquired: boolean }>) =>
      p.then(async (g) => {
        if (!g.acquired) return;
        order.push(key);
        await release(dir, key);
      });
    // Duas provas em voo (donos `prova:*`, esperando a vez) e uma mescla que chegou depois delas.
    const waiting = [
      run('prova-a', acquire({ ...base, key: 'prova-a', owner: 'prova:P:t1', rank: RANK.proof, arrivedAt: now - 120_000, label: 'npm test' })),
      run('prova-b', acquire({ ...base, key: 'prova-b', owner: 'prova:P:t2', rank: RANK.proof, arrivedAt: now - 60_000, label: 'npm test' })),
      run('mescla', acquire({ ...base, key: 'mescla', rank: RANK.merge, arrivedAt: now - 30_000, label: 'npm test' })),
    ];
    // O terminal chega por último: a reserva barra só ele.
    const terminal = run('terminal', acquire({ ...base, key: 'terminal', rank: RANK.terminal, arrivedAt: now, label: 'npm test', owner: 'conv-t' }));
    let queued = 0;
    for (let i = 0; i < 500 && queued < 5; i++) {
      await sleep(10);
      queued = (await waitingOrder(dir)).length;
    }
    await release(dir, 'segura');
    await Promise.all(waiting);
    await sleep(120);
    expect(order).toEqual(['mescla', 'prova-a', 'prova-b']); // as provas em voo e a mescla passaram pela reserva
    expect(await currentHolder(dir)).toBeNull(); // o terminal segue barrado enquanto a prova retida não roda
    ctl.abort();
    await terminal;
    expect(order).not.toContain('terminal');
  });

  it('a reserva de uma prova some sem renovação (o tick a renova): quem chega depois não fica preso nela', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    // Reservada há mais que `RESERVE_MS` e não renovada: não segura a vez.
    await reserve(dir, { owner: 'prova:P:t9', since: 1, pid: process.pid, now: Date.now() - RESERVE_MS - 1_000 });
    const pending = acquire({ dir, key: 'vez', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, rank: RANK.terminal, arrivedAt: Date.now() });
    await sleep(60);
    await release(dir, 'segura');
    expect((await pending).acquired).toBe(true);
    await release(dir, 'vez');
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

  it('a repetição do pedido negado (mesma conversa, mesmo comando) mantém a vez de quando chegou', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    // A conversa 1 é negada no teto (150 ms) e repete o mesmo comando com chave nova, depois que a conversa 2 já está na fila.
    const negada = await acquire({ dir, key: 'c1-1', owner: 'conv-1', label: 'npm test', pid: process.pid, leaseMs: 60_000, maxWaitMs: 150, pollMs: 20 });
    expect(negada.acquired).toBe(false);
    const order: string[] = [];
    const outra = acquire({ dir, key: 'c2-1', owner: 'conv-2', label: 'npm test', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20 }).then(async () => {
      order.push('conv-2');
      await release(dir, 'c2-1');
    });
    await sleep(30);
    const repete = acquire({ dir, key: 'c1-2', owner: 'conv-1', label: 'npm test', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20 }).then(async () => {
      order.push('conv-1');
      await release(dir, 'c1-2');
    });
    await sleep(100);
    await release(dir, 'segura');
    await Promise.all([outra, repete]);
    expect(order).toEqual(['conv-1', 'conv-2']);
  });

  it('o registro negado de quem não repetiu a tempo (ou de processo morto) não segura a vez', async () => {
    const dir = await dirOf();
    await acquire({ dir, key: 'segura', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity });
    const stale = path.join(dir, 'espera', `${createHash('sha256').update('antigo').digest('hex').slice(0, 32)}.json`);
    await fs.mkdir(path.dirname(stale), { recursive: true });
    // Negado há mais que `REPEAT_MS`, com o dono vivo: não repetiu a tempo, então a vez é de quem vem depois.
    await fs.writeFile(stale, JSON.stringify({ key: 'antigo', owner: 'conv-1', label: 'npm test', rank: RANK.terminal, since: 1, pid: process.pid, kept: true, seen: 1 }));
    const pending = acquire({ dir, key: 'vez', owner: 'conv-2', label: 'npm test', pid: process.pid, leaseMs: 60_000, maxWaitMs: Infinity, pollMs: 20, arrivedAt: 5 });
    await sleep(100);
    await release(dir, 'segura');
    expect((await pending).acquired).toBe(true);
    await expect(fs.stat(stale)).rejects.toMatchObject({ code: 'ENOENT' });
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
