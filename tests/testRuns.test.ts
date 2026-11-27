import { spawn, type ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isAlive, killTree } from '../server/chat/registry';
import { removeTemp } from './support/tmp';
import { procsComMarca } from './support/procs';

// Árvore dos testes (server/testRuns): o que sai quando o pai sai, a recolha de rodada cujo servidor já saiu. Windows: o que depende de CIM e
// de `start /b`; a parte pura (descendantsOf) roda em todo lugar.

// MYCO_HOME de teste: os registros de rodada (run/testes) ficam aqui, não no ~/.myco de quem roda os testes.
const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-runs-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

const { descendantsOf, killRunTree, recordRun, sweepTestRuns } = await import('../server/testRuns');
const { runTests } = await import('../server/taskCode');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const recordsDir = path.join(home, 'run', 'testes');
let tmp: string;

beforeAll(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-runs-'));
  await fs.writeFile(path.join(tmp, 'keep.js'), 'setInterval(() => {}, 1000);\n');
});
afterAll(() => removeTemp(tmp, home));

async function gone(pid: number) {
  for (let i = 0; i < 50 && isAlive(pid); i++) await sleep(100);
  return !isAlive(pid);
}

/** Um node que fica vivo até ser encerrado (o papel de um processo da rodada). */
function keep(): ChildProcess {
  const file = path.join(tmp, 'keep.js');
  return spawn(process.execPath, [file], { stdio: 'ignore', windowsHide: true });
}

/** O pid de um processo que já saiu (um dono morto). */
function deadPid(): Promise<number> {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, ['-e', ''], { stdio: 'ignore', windowsHide: true });
    c.on('exit', () => resolve(c.pid ?? 0));
  });
}

async function records(): Promise<string[]> {
  return (await fs.readdir(recordsDir).catch(() => [] as string[])).sort();
}

describe('descendantsOf (a lista)', () => {
  it('acha o neto cujo pai (o elo do meio) já saiu; a raiz não entra', () => {
    const rows = [
      { pid: 10, parent: 1, created: 'a' },
      { pid: 11, parent: 10, created: 'b' },
      { pid: 12, parent: 11, created: 'c' },
      { pid: 13, parent: 99, created: 'd' },
    ];
    expect(descendantsOf(rows, 10).map((r) => r.pid)).toEqual([11, 12]);
    expect(descendantsOf(rows, 11).map((r) => r.pid)).toEqual([12]);
  });
});

describe.runIf(process.platform === 'win32')('árvore de teste no Windows', () => {
  it('pai sai com neto vivo: a rodada volta sem esperar o neto, e o neto sai', async () => {
    const dir = path.join(tmp, 'neto');
    const marca = `neto-${process.pid}-${Date.now()}`;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${marca}.js`), 'console.log(process.pid); setInterval(() => {}, 1000);\n');
    try {
      const started = Date.now();
      const res = await runTests(dir, `start "" /b "${process.execPath}" ${marca}.js`, 60_000);
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(res.ok).toBe(true);
      const pid = Number(res.output.split(/\s/)[0]);
      expect(Number.isInteger(pid) && pid > 0, `o neto não imprimiu o pid: ${JSON.stringify(res.output)}`).toBe(true);
      expect(await gone(pid)).toBe(true);
      expect(await procsComMarca(marca)).toEqual([]);
    } finally {
      for (const pid of await procsComMarca(marca)) await killTree(pid);
    }
  }, 90_000);

  it('neto que perdeu o pai antes da raiz não trava a rodada: ela fecha no prazo de graça (o neto segue; não é achado)', async () => {
    const dir = path.join(tmp, 'gap');
    const marca = `gap-${process.pid}-${Date.now()}`;
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, `${marca}.js`), 'setInterval(() => {}, 1000);\n');
    try {
      // O cmd do meio abre o node e sai; a raiz segue 2 s. Quando a raiz sai, o node já não tem pai vivo na lista: não é achado, mas segura o pipe.
      const cmd = `cmd /d /s /c "cmd /d /c "start "" /b "${process.execPath}" ${marca}.js" & ping -n 3 127.0.0.1 >nul"`;
      const started = Date.now();
      const res = await runTests(dir, cmd, 60_000);
      expect(Date.now() - started).toBeLessThan(40_000);
      expect(res.ok).toBe(true);
    } finally {
      for (const pid of await procsComMarca(marca)) await killTree(pid);
    }
  }, 90_000);

  it('recolha: só a raiz registrada cujo dono morreu sai; não registrado, PID reutilizado e dono vivo ficam', async () => {
    await fs.rm(recordsDir, { recursive: true, force: true });
    const dead = await deadPid();
    const victim = keep();
    const bystander = keep();
    const reused = keep();
    const mine = keep();
    try {
      await recordRun('a-dono-morto', victim.pid!, dead);
      await recordRun('b-dono-vivo', mine.pid!, process.pid);
      // PID reutilizado: o registro tem outra data de criação, então o processo atual não é o da rodada.
      await fs.mkdir(recordsDir, { recursive: true });
      await fs.writeFile(
        path.join(recordsDir, 'c-reutilizado.json'),
        JSON.stringify({ id: 'c-reutilizado', root: reused.pid, created: '2000-01-01T00:00:00.0000000+00:00', owner: dead, startedAt: '' }),
      );

      expect(await sweepTestRuns()).toBe(1);
      expect(await gone(victim.pid!)).toBe(true);
      expect(isAlive(bystander.pid!)).toBe(true);
      expect(isAlive(reused.pid!)).toBe(true);
      expect(isAlive(mine.pid!)).toBe(true);
      expect(await records()).toEqual(['b-dono-vivo.json']);
    } finally {
      for (const c of [victim, bystander, reused, mine]) if (c.pid && isAlive(c.pid)) await killTree(c.pid);
    }
  }, 90_000);

  it('killRunTree: mata a raiz viva (e a árvore dela)', async () => {
    const root = keep();
    const pid = root.pid!;
    await killRunTree(pid, true);
    expect(await gone(pid)).toBe(true);
  }, 60_000);
});
