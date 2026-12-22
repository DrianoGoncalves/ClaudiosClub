import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCK_FILE, waitingSince } from '../scripts/hooks/heavy-lock.mjs';
import { capReason, capText, TurnBudget } from '../server/chat/turnCap';
import { removeTemp } from './support/tmp';

// Espera da vez na fila de validação pesada: o relógio do turno para enquanto a conversa espera a máquina (o hook do terminal,
// heavy-guard.mjs), como no pedido seu; o comando que roda de fato conta. O teto de ferramentas não muda.

const MIN = 60_000;
const HOOK = fileURLToPath(new URL('../scripts/hooks/heavy-guard.mjs', import.meta.url));

describe('TurnBudget: espera da vez não conta para o teto de minutos', () => {
  it('espera maior que o teto restante não dispara o teto de minutos', () => {
    const b = new TurnBudget();
    b.setCaps({ maxTools: 0, maxMinutes: 3 });
    b.begin(0);
    b.setQueued(true, 0);
    expect(b.check(10 * MIN)).toBeNull(); // 10 min na fila: nada conta
    b.setQueued(false, 10 * MIN);
    expect(b.check(10 * MIN + 1000)).toBeNull(); // a vez chegou: o relógio ainda não andou
  });

  it('sem espera, dispara como hoje (e a nota diz 0 min de fila)', () => {
    const b = new TurnBudget();
    b.setCaps({ maxTools: 0, maxMinutes: 3 });
    b.begin(0);
    expect(b.check(3 * MIN)).toBeNull();
    expect(b.check(3 * MIN + 1000)).toEqual({ kind: 'minutes', limit: 3, queueMin: 0 });
  });

  it('o comando que roda depois de ganhar a vez conta para o teto', () => {
    const b = new TurnBudget();
    b.setCaps({ maxTools: 0, maxMinutes: 3 });
    b.begin(0);
    b.setQueued(true, 0);
    b.setQueued(false, 10 * MIN); // ganhou a vez
    expect(b.check(13 * MIN)).toBeNull(); // 3 min de trabalho: no limite, não passou
    expect(b.check(13 * MIN + 1000)).toEqual({ kind: 'minutes', limit: 3, queueMin: 10 });
  });

  it('a espera ainda aberta conta na nota (queueMinutes)', () => {
    const b = new TurnBudget();
    b.setCaps({ maxTools: 0, maxMinutes: 3 });
    b.begin(0);
    b.setQueued(true, 0);
    expect(b.queueMinutes(5 * MIN)).toBe(5);
    b.setQueued(false, 5 * MIN);
    expect(b.queueMinutes(9 * MIN)).toBe(5);
  });

  it('pedido seu e espera da vez ao mesmo tempo não contam duas vezes', () => {
    const b = new TurnBudget();
    b.setCaps({ maxTools: 0, maxMinutes: 3 });
    b.begin(0);
    b.setPaused(true, 0);
    b.setQueued(true, 0);
    b.setPaused(false, 2 * MIN); // você respondeu, mas a fila segue
    b.setQueued(false, 5 * MIN);
    expect(b.elapsedMs(6 * MIN)).toBe(1 * MIN);
  });

  it('teto de ferramentas segue igual (a espera não muda a conta de ferramentas)', () => {
    const b = new TurnBudget();
    b.setCaps({ maxTools: 2, maxMinutes: 0 });
    b.begin(0);
    b.setQueued(true, 0);
    b.countTool('a');
    b.countTool('b');
    b.countTool('c');
    expect(b.check(20 * MIN)).toEqual({ kind: 'tools', limit: 2 });
  });
});

describe('a nota do teto diz quanto foi espera de fila', () => {
  it('minutos: diz os minutos de fila; sem o dado (versão antiga), não diz', () => {
    expect(capText({ kind: 'minutes', limit: 180, queueMin: 100 })).toContain('Esperou 100 min na fila de validação');
    expect(capReason({ kind: 'minutes', limit: 180, queueMin: 100 })).toContain('100 min na fila de validação');
    expect(capText({ kind: 'minutes', limit: 180 })).not.toContain('fila');
  });
});

describe('espera da vez na fila (espera/ da trava)', () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-espera-'));
  });
  afterAll(() => removeTemp(root));

  /** Um registro de espera como o `acquire` do heavy-lock.mjs grava em `espera/`. */
  const waiter = async (dir: string, name: string, rec: { owner: string | null; since: number; pid: number }) => {
    await fs.mkdir(path.join(dir, 'espera'), { recursive: true });
    await fs.writeFile(path.join(dir, 'espera', `${name}.json`), JSON.stringify({ key: name, rank: 2, label: 'tsc', ...rec }));
  };

  it('diz desde quando a conversa espera; conta a conversa e os subagents dela; o hook morto não conta', async () => {
    const dir = path.join(root, 'fila');
    await waiter(dir, 'a', { owner: 'conv-1', since: 2000, pid: 111 });
    await waiter(dir, 'b', { owner: 'conv-1:agente', since: 1000, pid: 222 });
    await waiter(dir, 'c', { owner: 'conv-10', since: 500, pid: 333 }); // outra conversa que começa igual: não é a mesma
    expect(waitingSince(dir, 'conv-1', { alive: () => true })).toBe(1000); // a mais antiga entre as vivas
    expect(waitingSince(dir, 'conv-1', { alive: (pid) => pid === 111 })).toBe(2000); // o hook de 222 morreu
    expect(waitingSince(dir, 'conv-1', { alive: () => false })).toBeNull();
    expect(waitingSince(dir, 'sem-espera', { alive: () => true })).toBeNull();
  });

  it('o hook entra na fila com a conversa e sai ao devolver a negativa', async () => {
    const dir = path.join(root, 'hook');
    await fs.mkdir(dir, { recursive: true });
    const now = Date.now();
    // Trava ocupada por este processo, com prazo longo: o hook espera até o limite (4 s) e nega.
    await fs.writeFile(path.join(dir, LOCK_FILE), JSON.stringify({ key: 'outro', owner: null, pid: process.pid, label: 'tsc', since: now, expiresAt: now + 600_000 }));
    const child = spawn(process.execPath, [HOOK, dir, 'pre'], {
      env: { ...process.env, MYCO_SESSION_ID: 'conv-hook', MYCO_HEAVY_WAIT_MAX_MS: '4000' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c.toString()));
    const exited = new Promise((resolve) => child.on('exit', resolve));
    child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'npx tsc --noEmit' }, session_id: 'x' }));

    const started = Date.now();
    while (waitingSince(dir, 'conv-hook') === null && Date.now() - started < 3000) await new Promise((r) => setTimeout(r, 50));
    expect(waitingSince(dir, 'conv-hook')).not.toBeNull(); // esperando: a marca está lá
    await exited;
    expect(out).toContain('"permissionDecision":"deny"');
    expect(waitingSince(dir, 'conv-hook')).toBeNull(); // saiu: a marca sumiu
  }, 15_000);
});
