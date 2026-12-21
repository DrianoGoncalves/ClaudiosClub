import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestRun } from '../shared/model';
import { readProofConfig } from '../server/deliveryProofs';
import { IDLE_EVERY_MS, IDLE_QUIET_MS, IdleSuite, type IdleSuiteDeps } from '../server/idleSuite';
import { suiteKey, type BaselineStore } from '../server/proofBaseline';
import { spawnTests } from '../server/taskCode';

const HEAD = 'a'.repeat(40);
const T0 = Date.parse('2026-12-01T00:00:00Z');
const run = (over: Partial<TestRun> = {}): TestRun => ({ command: 'npm test', ok: true, output: '', ms: 1, at: new Date().toISOString(), ...over });

/** Um Club falso: relógio na mão, testes que esperam o fim pedido (ou o `signal`), baseline na memória. */
function setup(over: Partial<IdleSuiteDeps> = {}) {
  let clock = T0;
  const store: BaselineStore = {};
  const recorded: { sha: string; run: TestRun }[] = [];
  const runs: { signal: AbortSignal; finish: (r: TestRun) => void }[] = [];
  const deps: IdleSuiteDeps = {
    runTests: vi.fn(
      (_dir: string, _cmd: string, signal: AbortSignal) =>
        new Promise<TestRun>((resolve) => {
          runs.push({ signal, finish: resolve });
          signal.addEventListener('abort', () => resolve(run({ ok: false, aborted: true })), { once: true });
        }),
    ),
    detectTest: async () => 'npm test',
    hasGithubCi: async () => false,
    readConfig: async () => ({}),
    head: async () => HEAD,
    clean: async () => true,
    heavyBusy: async () => false,
    readBaseline: async () => store,
    recordSuite: async (_dir, sha, r) => {
      recorded.push({ sha, run: r });
      store[suiteKey(sha)] = { at: new Date(clock).toISOString(), ids: r.failureIds ?? [], complete: true };
    },
    now: () => clock,
    ...over,
  };
  const idle = new IdleSuite(deps);
  return { idle, deps, store, recorded, runs, advance: (ms: number) => (clock += ms) };
}

afterEach(() => vi.restoreAllMocks());

describe('suíte ociosa', () => {
  it('só roda ocioso: sem os 10 min de silêncio, com trabalho marcado ou com a fila pesada ocupada, não começa', async () => {
    const s = setup();
    expect(await s.idle.consider('/p')).toEqual({ started: false, why: 'recent' });
    s.advance(IDLE_QUIET_MS);
    const end = s.idle.markBusy();
    expect(await s.idle.consider('/p')).toEqual({ started: false, why: 'busy' });
    end();
    expect(await s.idle.consider('/p')).toEqual({ started: false, why: 'recent' });
    s.advance(IDLE_QUIET_MS);
    const heavy = setup({ heavyBusy: async () => true });
    heavy.advance(IDLE_QUIET_MS);
    expect(await heavy.idle.consider('/p')).toEqual({ started: false, why: 'heavy' });
    const dirty = setup({ clean: async () => false });
    dirty.advance(IDLE_QUIET_MS);
    expect(await dirty.idle.consider('/p')).toEqual({ started: false, why: 'dirty' });
    // Desligada (sem `enable`): nada.
    expect(await new IdleSuite().consider('/p')).toEqual({ started: false, why: 'off' });

    const v = await s.idle.consider('/p');
    expect(v.started).toBe(true);
    expect(s.deps.runTests).toHaveBeenCalledWith('/p', 'npm test', expect.any(AbortSignal));
    expect(await s.idle.consider('/q')).toEqual({ started: false, why: 'running' });
    s.runs[0]!.finish(run({ ok: false, failureIds: ['tests/a.test.ts > quebra'] }));
    await (v as { done: Promise<void> }).done;
    expect(s.recorded).toEqual([{ sha: HEAD, run: expect.objectContaining({ failureIds: ['tests/a.test.ts > quebra'] }) }]);
  });

  it('uma vez por HEAD e no máximo uma a cada N horas', async () => {
    let head = HEAD;
    const s = setup({ head: async () => head });
    s.advance(IDLE_QUIET_MS);
    const v = await s.idle.consider('/p');
    s.runs[0]!.finish(run());
    await (v as { done: Promise<void> }).done;
    // Mesmo HEAD: nunca de novo, nem passado o intervalo.
    s.advance(IDLE_EVERY_MS);
    expect(await s.idle.consider('/p')).toEqual({ started: false, why: 'done-head' });
    // HEAD novo dentro do intervalo: espera.
    s.advance(-IDLE_EVERY_MS + 60_000);
    head = 'b'.repeat(40);
    expect(await s.idle.consider('/p')).toEqual({ started: false, why: 'interval' });
    s.advance(IDLE_EVERY_MS);
    expect((await s.idle.consider('/p')).started).toBe(true);

    // A suíte completa que outra via gravou (a mescla) também conta: HEAD já gravado, ou gravado há pouco.
    const m = setup();
    m.advance(IDLE_QUIET_MS);
    m.store[suiteKey(HEAD)] = { at: new Date(0).toISOString(), ids: [], complete: true };
    expect(await m.idle.consider('/p')).toEqual({ started: false, why: 'done-head' });
    const r = setup({ head: async () => 'c'.repeat(40) });
    r.advance(IDLE_QUIET_MS);
    r.store[suiteKey(HEAD)] = { at: new Date(T0).toISOString(), ids: [], complete: true };
    expect(await r.idle.consider('/p')).toEqual({ started: false, why: 'interval' });
  });

  it('atividade nova mata a rodada e nada é gravado; a morta não conta como tentativa', async () => {
    const s = setup();
    s.advance(IDLE_QUIET_MS);
    const v = await s.idle.consider('/p');
    const signal = s.runs[0]!.signal;
    const end = s.idle.markBusy(); // uma prova ou mescla começou
    expect(signal.aborted).toBe(true);
    await (v as { done: Promise<void> }).done;
    expect(s.recorded).toEqual([]);
    expect(s.idle.running()).toBe(false);
    end();
    // O tick vendo tarefa em Fazendo também mata.
    s.advance(IDLE_QUIET_MS);
    const again = await s.idle.consider('/p');
    expect(again.started).toBe(true);
    s.idle.activity();
    expect(s.runs[1]!.signal.aborted).toBe(true);
    await (again as { done: Promise<void> }).done;
    expect(s.recorded).toEqual([]);

    // O principal que andou durante a rodada: a árvore testada não é a do commit, não grava.
    let head = HEAD;
    const moved = setup({ head: async () => head });
    moved.advance(IDLE_QUIET_MS);
    const w = await moved.idle.consider('/p');
    head = 'd'.repeat(40);
    moved.runs[0]!.finish(run());
    await (w as { done: Promise<void> }).done;
    expect(moved.recorded).toEqual([]);
  });

  it('opt-out no proofs.json, projeto sem testes e projeto com CI do GitHub não rodam (o CI roda com `idleSuite: true`)', async () => {
    const cases: [Partial<IdleSuiteDeps>, string][] = [
      [{ readConfig: async () => ({ idleSuite: false }) }, 'opt-out'],
      [{ readConfig: async () => null }, 'config'],
      [{ readConfig: async () => ({ tests: false }) }, 'no-tests'],
      [{ detectTest: async () => null }, 'no-tests'],
      [{ hasGithubCi: async () => true }, 'ci'],
    ];
    for (const [over, why] of cases) {
      const s = setup(over);
      s.advance(IDLE_QUIET_MS);
      expect(await s.idle.consider('/p')).toEqual({ started: false, why });
      expect(s.deps.runTests).not.toHaveBeenCalled();
    }
    const forced = setup({ hasGithubCi: async () => true, readConfig: async () => ({ idleSuite: true }) });
    forced.advance(IDLE_QUIET_MS);
    expect((await forced.idle.consider('/p')).started).toBe(true);
  });

  it('o proofs.json aceita `idleSuite` (booleano)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-idle-'));
    try {
      await fs.mkdir(path.join(dir, '.myco'));
      await fs.writeFile(path.join(dir, '.myco', 'proofs.json'), JSON.stringify({ idleSuite: false }));
      expect(await readProofConfig(dir)).toEqual({ ok: true, config: { idleSuite: false } });
      await fs.writeFile(path.join(dir, '.myco', 'proofs.json'), JSON.stringify({ idleSuite: 'não' }));
      expect((await readProofConfig(dir)).ok).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a rodada de prioridade baixa troca a prioridade do shell para abaixo do normal (os filhos herdam)', async () => {
    const set = vi.spyOn(os, 'setPriority').mockImplementation(() => {});
    const r = await spawnTests(process.cwd(), 'node -e "0"', 30_000, null, undefined, null, true);
    expect(r.ok).toBe(true);
    expect(set).toHaveBeenCalledWith(expect.any(Number), os.constants.priority.PRIORITY_BELOW_NORMAL);
    set.mockClear();
    await spawnTests(process.cwd(), 'node -e "0"', 30_000, null, undefined, null);
    expect(set).not.toHaveBeenCalled();
  });
});
