import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clientChanged, clientMissing } from '../scripts/lib';
import { MERGE_POLL_MS, QUICK_EXITS_BEFORE_REBUILD, startSteps, supervise, takeFlag, type SupervisorDeps } from '../scripts/supervisor';
import { removeTempSync, tempDirs } from './support/tmp';

const tmp = tempDirs();

// O vigia: código novo só entra pelo botão. Queda sobe a mesma versão; mudança de arquivo não reinicia nada.

type Exit = { code: number | null; restart?: boolean; stop?: boolean; ranMs?: number };

/** Vigia de mentira: cada subida consome uma saída da lista (com o que acontece nela). */
function fake(exits: Exit[], versions: string[][] = [['v1'], ['v2'], ['v3']], extra: Partial<SupervisorDeps> = {}) {
  let clock = 0;
  let stop = false;
  let restart = false;
  const calls = { prepare: 0, repair: 0, runs: [] as string[][], logs: [] as string[], sleeps: [] as number[] };
  const deps: SupervisorDeps = {
    shouldStop: () => stop,
    takeRestartRequest: () => {
      const r = restart;
      restart = false;
      return r;
    },
    prepare: async () => versions[calls.prepare++] ?? ['vN'],
    repair: async () => {
      calls.repair++;
    },
    run: async (args) => {
      calls.runs.push(args);
      const e = exits.shift() ?? { code: 0, stop: true };
      clock += e.ranMs ?? 60_000;
      restart = !!e.restart;
      stop = !!e.stop;
      return e.code;
    },
    log: (l) => calls.logs.push(l),
    sleep: async (ms) => {
      calls.sleeps.push(ms);
    },
    now: () => clock,
    ...extra,
  };
  return { deps, calls, requestStop: () => void (stop = true) };
}

describe('vigia (scripts/supervisor.ts)', () => {
  it('queda: sobe de novo a mesma versão, sem gerar pacote', async () => {
    const { deps, calls } = fake([{ code: 1 }, { code: -1073741818 }, { code: 0, stop: true }]);
    await supervise(deps);
    expect(calls.prepare).toBe(1);
    expect(calls.repair).toBe(2);
    expect(calls.runs).toEqual([['v1'], ['v1'], ['v1']]);
    expect(calls.logs[0]).toMatch(/saiu \(código 1\).*mesma versão/);
  });

  it('botão Reiniciar: subida completa, com o código atual', async () => {
    const { deps, calls } = fake([{ code: 0, restart: true }, { code: 0, stop: true }]);
    await supervise(deps);
    expect(calls.prepare).toBe(2);
    expect(calls.runs).toEqual([['v1'], ['v2']]);
    expect(calls.logs[0]).toMatch(/reinício pedido pelo config/);
  });

  it('Parar: não religa', async () => {
    const { deps, calls } = fake([{ code: 0, stop: true, restart: true }]);
    await supervise(deps);
    expect(calls.runs).toHaveLength(1);
    expect(calls.prepare).toBe(1);
  });

  it(`${QUICK_EXITS_BEFORE_REBUILD} quedas seguidas na subida: desiste da versão no ar e gera a do disco`, async () => {
    const quick = { code: 1, ranMs: 1_000 };
    const { deps, calls } = fake([quick, quick, quick, { code: 0, stop: true }]);
    await supervise(deps);
    expect(calls.runs).toEqual([['v1'], ['v1'], ['v1'], ['v2']]);
    expect(calls.prepare).toBe(2);
  });

  it('queda depois de um tempo no ar zera a contagem (não gera)', async () => {
    const quick = { code: 1, ranMs: 1_000 };
    const { deps, calls } = fake([quick, quick, { code: 1, ranMs: 120_000 }, quick, quick, { code: 0, stop: true }]);
    await supervise(deps);
    expect(calls.prepare).toBe(1);
  });

  describe('mescla do git com conflito em andamento', () => {
    const quick = { code: 1, ranMs: 1_000 };
    const MSG = 'mescla com conflito em andamento (2 arquivos: a.ts, b.ts)';
    /** `mergeConflict` que devolve as respostas em ordem (a última repete) e conta as consultas. */
    const answers = (...list: (string | null | Error)[]) => {
      const f = Object.assign(
        async (): Promise<string | null> => {
          const a = list[Math.min(f.calls++, list.length - 1)] ?? null;
          if (a instanceof Error) throw a;
          return a;
        },
        { calls: 0 },
      );
      return f;
    };
    const blocked = () => {
      const reports: (string | null)[] = [];
      return { reports, reportBlocked: (m: string | null) => void reports.push(m) };
    };

    it('caiu na subida com conflito: não religa, avisa uma vez e sobe quando a mescla acaba', async () => {
      const b = blocked();
      const mc = answers(MSG, MSG, MSG, null);
      const { deps, calls } = fake([quick, { code: 0, stop: true }], undefined, { mergeConflict: mc, ...b });
      await supervise(deps);
      // 1ª consulta decide; 3 esperas de 10 s com o conflito; a 4ª encontra a mescla acabada.
      expect(calls.sleeps.filter((ms) => ms === MERGE_POLL_MS)).toHaveLength(3);
      expect(calls.runs).toEqual([['v1'], ['v2']]); // subida completa (prepare de novo), não repair
      expect(calls.prepare).toBe(2);
      expect(calls.repair).toBe(0);
      expect(b.reports).toEqual([MSG, null]);
      expect(calls.logs.filter((l) => l.includes(MSG))).toHaveLength(1); // uma vez, apesar de 3 conferências
      expect(calls.logs.some((l) => /mescla com conflito acabou/.test(l))).toBe(true);
      expect(calls.logs.some((l) => /religando/.test(l))).toBe(false);
    });

    it('o motivo mudou (menos arquivos): grava e loga de novo', async () => {
      const b = blocked();
      const MSG1 = 'mescla com conflito em andamento (1 arquivo: a.ts)';
      const { deps, calls } = fake([quick, { code: 0, stop: true }], undefined, { mergeConflict: answers(MSG, MSG1, MSG1, null), ...b });
      await supervise(deps);
      expect(b.reports).toEqual([MSG, MSG1, null]);
      expect(calls.logs.filter((l) => l.startsWith('ainda não sobe'))).toEqual([`ainda não sobe: ${MSG1}`]);
    });

    it('sem mescla: o comportamento de sempre (repair e "mesma versão")', async () => {
      const b = blocked();
      const mc = answers(null);
      const { deps, calls } = fake([quick, { code: 0, stop: true }], undefined, { mergeConflict: mc, ...b });
      await supervise(deps);
      expect(calls.repair).toBe(1);
      expect(calls.prepare).toBe(1);
      expect(calls.runs).toEqual([['v1'], ['v1']]);
      expect(calls.logs[0]).toMatch(/saiu \(código 1\).*mesma versão/);
      expect(b.reports).toEqual([]);
      expect(mc.calls).toBe(1); // consultou uma vez, não ficou esperando
      expect(calls.logs.some((l) => /mescla/.test(l))).toBe(false);
    });

    it('queda depois de um tempo no ar não consulta a mescla', async () => {
      const mc = answers(MSG);
      const { deps, calls } = fake([{ code: 1, ranMs: 120_000 }, { code: 0, stop: true }], undefined, { mergeConflict: mc });
      await supervise(deps);
      expect(mc.calls).toBe(0);
      expect(calls.runs).toEqual([['v1'], ['v1']]);
    });

    it('pedido de reinício pelo config tem prioridade: nem consulta a mescla', async () => {
      const b = blocked();
      const mc = answers(MSG);
      const { deps, calls } = fake([{ ...quick, restart: true }, { code: 0, stop: true }], undefined, { mergeConflict: mc, ...b });
      await supervise(deps);
      expect(mc.calls).toBe(0);
      expect(calls.prepare).toBe(2);
      expect(calls.logs[0]).toMatch(/reinício pedido pelo config/);
      expect(b.reports).toEqual([]);
    });

    it('pedido de parar interrompe a espera: não sobe nem apaga o aviso por conta própria', async () => {
      const b = blocked();
      let stopNow: () => void = () => {};
      const { deps, calls, requestStop } = fake([quick], undefined, {
        mergeConflict: answers(MSG),
        ...b,
        sleep: async (ms) => {
          calls.sleeps.push(ms);
          if (ms === MERGE_POLL_MS) stopNow();
        },
      });
      stopNow = requestStop;
      await supervise(deps);
      expect(calls.runs).toEqual([['v1']]);
      expect(b.reports).toEqual([MSG]); // quem apaga na parada é o daemon (saveLastExit(null))
    });

    it('git que falha ou demora (erro ou null) na 1ª consulta: segue como queda comum', async () => {
      const { deps, calls } = fake([quick, { code: 0, stop: true }], undefined, { mergeConflict: answers(new Error('git: not found')) });
      await supervise(deps);
      expect(calls.runs).toEqual([['v1'], ['v1']]);
      expect(calls.logs.some((l) => /mescla/.test(l))).toBe(false);
      expect(calls.logs[0]).toMatch(/mesma versão/);
    });

    it('conferência que falha durante a espera: continua esperando, sem derrubar o vigia', async () => {
      const b = blocked();
      const { deps, calls } = fake([quick, { code: 0, stop: true }], undefined, { mergeConflict: answers(MSG, new Error('timeout'), new Error('timeout'), null), ...b });
      await supervise(deps);
      expect(calls.sleeps.filter((ms) => ms === MERGE_POLL_MS)).toHaveLength(3);
      expect(b.reports).toEqual([MSG, null]);
      expect(calls.runs).toHaveLength(2);
    });

    it('falha ao gravar o aviso da página: vai para o log e a espera segue', async () => {
      const { deps, calls } = fake([quick, { code: 0, stop: true }], undefined, {
        mergeConflict: answers(MSG, null),
        reportBlocked: () => {
          throw new Error('disco cheio');
        },
      });
      await supervise(deps);
      expect(calls.logs.filter((l) => l.includes('disco cheio')).length).toBeGreaterThan(0);
      expect(calls.runs).toHaveLength(2);
    });
  });

  it('mudança de arquivo com o servidor no ar não reinicia', async () => {
    const dir = tmp.sync('myco-vigia-');
    const file = path.join(dir, 'index.ts');
    fs.writeFileSync(file, 'v1');
    let stop = false;
    let exit: (code: number) => void = () => {};
    const runs: string[][] = [];
    let prepares = 0;
    const done = supervise({
      shouldStop: () => stop,
      takeRestartRequest: () => false,
      prepare: async () => (prepares++, ['v1']),
      repair: async () => {},
      run: (args) => {
        runs.push(args);
        return new Promise((resolve) => (exit = resolve));
      },
      log: () => {},
      sleep: async () => {},
    });
    await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(file, `v${i + 2}`);
      fs.utimesSync(file, new Date(), new Date(Date.now() + i * 1000));
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(runs).toHaveLength(1);
    expect(prepares).toBe(1);
    stop = true;
    exit(0);
    await done;
  });
});

describe('subida completa x queda (startSteps)', () => {
  let root: string;
  const built = () => path.join(root, 'dist', 'client', 'index.html');
  const touch = (f: string, at: number) => fs.utimesSync(f, at / 1000, at / 1000);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-steps-'));
    fs.mkdirSync(path.join(root, 'client'), { recursive: true });
    fs.mkdirSync(path.join(root, 'shared'), { recursive: true });
    fs.mkdirSync(path.join(root, 'dist', 'client', 'assets'), { recursive: true });
    fs.writeFileSync(path.join(root, 'client', 'App.tsx'), 'x');
    fs.writeFileSync(path.join(root, 'dist', 'client', 'assets', 'a.js'), '');
    fs.writeFileSync(built(), '<script src="/assets/a.js"></script>');
    const old = Date.now() - 60_000;
    touch(path.join(root, 'client', 'App.tsx'), old);
    touch(built(), old + 1000);
  });
  afterEach(() => removeTempSync(root));

  const io = () => {
    const builds = { n: 0 };
    const steps = startSteps({
      clientChanged: () => clientChanged(root),
      clientMissing: () => clientMissing(root),
      buildClient: () => void builds.n++,
      serverArgs: async () => ['dist/server.mjs'],
    });
    return { steps, builds };
  };

  it('cliente em dia: nem o botão gera', async () => {
    const { steps, builds } = io();
    expect(clientChanged(root)).toBe(false);
    expect(await steps.prepare()).toEqual(['dist/server.mjs']);
    expect(builds.n).toBe(0);
  });

  it('cliente mudou: o botão gera; a queda, não', async () => {
    touch(path.join(root, 'client', 'App.tsx'), Date.now());
    const { steps, builds } = io();
    await steps.repair();
    expect(builds.n).toBe(0);
    await steps.prepare();
    expect(builds.n).toBe(1);
  });

  it('build do cliente sumiu (ou pela metade): até a queda gera, senão não há tela', async () => {
    fs.rmSync(path.join(root, 'dist', 'client', 'assets', 'a.js'));
    const { steps, builds } = io();
    expect(clientMissing(root)).toBe(true);
    await steps.repair();
    expect(builds.n).toBe(1);
  });

  it('pedido de reinício: consumido uma vez', () => {
    const flag = path.join(root, 'daemon.restart');
    expect(takeFlag(flag)).toBe(false);
    fs.writeFileSync(flag, '');
    expect(takeFlag(flag)).toBe(true);
    expect(takeFlag(flag)).toBe(false);
  });
});
