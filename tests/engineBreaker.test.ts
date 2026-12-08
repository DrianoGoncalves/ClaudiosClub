import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChatManager } from '../server/chat/manager';
import { classifyTurnError, isAuthFailure, isAuthText } from '../server/chat/turnRetry';
import { EngineBreaker, probeDelayMs, TRIAL_PASS_MS, type BreakerEngine, type TrialRef } from '../server/engineBreaker';
import { loginStopOf, TaskService } from '../server/tasks';
import type { StaffProfile, Task } from '../shared/model';
import { removeTemp } from './support/tmp';

// Disjuntor de login por motor (incidentes de 06/12 e 07/12): o erro de login da CLI (também só em texto, como a assinatura bloqueada) abre o disjuntor do motor;
// a fila não começa tarefa nele (o outro motor segue); a sonda com backoff meia-abre com UMA tarefa de teste; o turno que passa do login fecha e as paradas
// por login (campo estruturado ou motivo antigo em texto) voltam pela fila; erro de login de novo reabre no degrau seguinte.

let root: string;
let n = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-engine-breaker-'));
});
afterAll(() => removeTemp(root));

const SUBSCRIPTION = 'Your organization has disabled Claude subscription access for Claude Code. Please contact your administrator.';
const OAUTH = 'Failed to authenticate: OAuth session expired and could not be refreshed';

describe('classificação: erro de login/conta pelo texto do erro da CLI', () => {
  it('as frases da CLI no erro do turno valem (fromResult) e não são passageiras', () => {
    for (const text of [SUBSCRIPTION, OAUTH, 'OAuth session expired', 'Invalid API key · Please run /login', 'Please run /login', 'API Error: 401 could not be refreshed']) {
      expect(isAuthFailure({ text }, true), text).toBe(true);
      expect(classifyTurnError({ text }), text).toBeNull();
    }
    // O erro do Codex (JSON) também, pela mensagem de dentro.
    expect(isAuthFailure({ text: JSON.stringify({ type: 'error', error: { message: 'Invalid API key provided' } }) }, true)).toBe(true);
  });

  it('sem fromResult (queda do processo, stderr) o texto não conta; o sinal estruturado vale sempre', () => {
    expect(isAuthFailure({ text: OAUTH })).toBe(false);
    expect(isAuthFailure({ text: 'x', kind: 'authentication_failed' })).toBe(true);
  });

  it('texto que só cita a frase (no meio de um parágrafo, ou longo) não conta; erro que não é de login também não', () => {
    const prose = 'Revisei o fluxo de login do app: quando o token vence, a tela mostra "Please run /login" e o usuário entra de novo. Ajustei o teste para cobrir isso.';
    expect(isAuthText(prose)).toBe(false);
    expect(isAuthFailure({ text: prose }, true)).toBe(false);
    expect(isAuthText(`${'x'.repeat(500)} Failed to authenticate`)).toBe(false);
    expect(isAuthFailure({ text: 'prompt is too long' }, true)).toBe(false);
    expect(isAuthFailure({ text: 'API Error: 529 Overloaded' }, true)).toBe(false);
  });
});

// ---- ChatManager: o fim do turno avisa o disjuntor ----

function fakeClaude(pid: number) {
  const stdout = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout, stderr: new PassThrough(), pid });
  return { proc, emit: (ev: object) => stdout.write(JSON.stringify(ev) + '\n') };
}

function managerWithBreaker() {
  const dir = path.join(root, `m-${++n}`);
  const procs: Array<ReturnType<typeof fakeClaude>> = [];
  const calls: Array<{ engine: BreakerEngine; verdict: 'auth' | 'pass'; error?: string }> = [];
  const m = new ChatManager({
    transcriptsDir: dir,
    usageFile: path.join(dir, 'usage.json'),
    listLive: async () => [],
    resolve: async (_p, sid) => ({ sessionId: sid ?? 'sx', cwd: '.', args: [] }),
    spawnImpl: () => {
      const f = fakeClaude(7000 + procs.length);
      procs.push(f);
      return f.proc as never;
    },
    engineBreaker: { turnEnded: (engine, verdict, error) => void calls.push({ engine, verdict, ...(error && { error }) }) },
    random: () => 0.5,
    log: () => {},
  });
  const start = async () => {
    await m.send('p', 's1', 'ana', 'faça a tarefa');
    return procs.at(-1)!;
  };
  return { m, calls, start };
}

const settle = () => new Promise((r) => setTimeout(r, 30));

describe('ChatManager: o fim do turno alimenta o disjuntor', () => {
  it('assinatura bloqueada só em texto (06/12): vira erro de login (`auth`), não erro genérico', async () => {
    const h = managerWithBreaker();
    const p = await h.start();
    p.emit({ type: 'result', is_error: true, subtype: 'success', result: SUBSCRIPTION });
    await settle();
    expect(h.calls).toEqual([{ engine: 'claude', verdict: 'auth', error: expect.stringContaining('disabled Claude subscription access') }]);
    expect(h.m.engineStopOf('s1')).toMatchObject({ why: 'auth', engine: 'claude' });
  });

  it('o assistente escrever a frase não é erro de login: o turno bom passa', async () => {
    const h = managerWithBreaker();
    const p = await h.start();
    p.emit({ type: 'assistant', message: { id: 'a1', model: 'claude', content: [{ type: 'text', text: 'Please run /login: é o que a tela mostra quando o token vence.' }] } });
    p.emit({ type: 'result', is_error: false, result: 'Please run /login: é o que a tela mostra quando o token vence.' });
    await settle();
    expect(h.calls).toEqual([{ engine: 'claude', verdict: 'pass' }]);
    expect(h.m.engineStopOf('s1')).toBeNull();
  });
});

// ---- EngineBreaker sozinho ----

function breaker(opts: { probe?: boolean[]; trials?: Array<TrialRef | null> } = {}) {
  const clock = { t: 1_000_000 };
  const timers: Array<{ at: number; fn: () => void; off: boolean }> = [];
  const probes = [...(opts.probe ?? [])];
  const trials = [...(opts.trials ?? [])];
  const log: string[] = [];
  const resumedAll: BreakerEngine[] = [];
  const probed: BreakerEngine[] = [];
  const b = new EngineBreaker({
    probe: async (e) => {
      probed.push(e);
      return probes.shift() ?? false;
    },
    resumeOne: async (_e, mark) => {
      const t = trials.shift() ?? null;
      if (t) mark(t);
      return t;
    },
    resumeAll: async (e) => {
      resumedAll.push(e);
      return 1;
    },
    trialRunning: async () => true,
    now: () => clock.t,
    random: () => 0.5,
    log: (l) => log.push(l),
    setTimer: (fn, ms) => {
      const t = { at: clock.t + ms, fn, off: false };
      timers.push(t);
      return () => void (t.off = true);
    },
  });
  /** Avança o relógio até o próximo temporizador ligado e o dispara. */
  const next = async () => {
    const t = timers.filter((x) => !x.off).sort((a, c) => a.at - c.at)[0];
    if (!t) throw new Error('sem temporizador');
    t.off = true;
    clock.t = t.at;
    t.fn();
    await settle();
  };
  return { b, clock, log, resumedAll, probed, next, timers };
}

describe('EngineBreaker', () => {
  it('backoff: 1, 2, 4, 8 min… teto 15 min, com jitter de ±20%', () => {
    expect([1, 2, 3, 4, 5, 9].map((s) => probeDelayMs(s, () => 0.5))).toEqual([60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
    expect(probeDelayMs(1, () => 0)).toBe(48_000);
    expect(probeDelayMs(1, () => 1)).toBe(72_000);
  });

  it('primeiro erro de login abre só aquele motor, com motivo e desde quando; o outro segue livre; turno bom com ele aberto não fecha', () => {
    const h = breaker();
    h.b.turnEnded('claude', 'auth', OAUTH);
    expect(h.b.gate('claude')).toEqual({ since: new Date(h.clock.t).toISOString(), reason: 'login do Claude caiu: aguardando o login voltar' });
    expect(h.b.gate('codex')).toBeNull();
    expect(h.b.state('claude')).toMatchObject({ phase: 'open', step: 1, nextProbeAt: h.clock.t + 60_000 });
    expect(h.log.at(-1)).toMatch(/Claude: disjuntor abriu/);
    h.b.turnEnded('claude', 'pass');
    expect(h.b.state('claude')?.phase).toBe('open');
    // Outro erro de login com ele já aberto não mexe no degrau.
    h.b.turnEnded('claude', 'auth', OAUTH);
    expect(h.b.state('claude')?.step).toBe(1);
  });

  it('sonda sem login sobe o degrau (1 → 2 → 4 min); com login meia-abre com UMA tarefa de teste, que é a única a passar', async () => {
    const trial = { projectId: 'p', taskId: 't-1' };
    const h = breaker({ probe: [false, false, true], trials: [trial] });
    h.b.turnEnded('claude', 'auth', OAUTH);
    await h.next();
    expect(h.b.state('claude')).toMatchObject({ phase: 'open', step: 2, nextProbeAt: h.clock.t + 120_000 });
    expect(h.log.at(-1)).toMatch(/sonda: ainda sem login; próxima em 120 s/);
    await h.next();
    expect(h.b.state('claude')).toMatchObject({ phase: 'open', step: 3, nextProbeAt: h.clock.t + 240_000 });
    await h.next();
    expect(h.probed).toEqual(['claude', 'claude', 'claude']);
    expect(h.b.state('claude')).toMatchObject({ phase: 'half-open', trial });
    expect(h.b.gate('claude', 't-1')).toBeNull();
    expect(h.b.gate('claude', 't-2')).not.toBeNull();
    expect(h.b.gate('claude')).not.toBeNull();
    expect(h.resumedAll).toEqual([]);
  });

  it('meia-abertura: o turno que passa do login fecha e devolve as demais à fila', async () => {
    const h = breaker({ probe: [true], trials: [{ projectId: 'p', taskId: 't-1' }] });
    h.b.turnEnded('claude', 'auth', OAUTH);
    await h.next();
    h.b.turnEnded('claude', 'pass');
    expect(h.b.state('claude')).toBeNull();
    expect(h.b.gate('claude')).toBeNull();
    await settle();
    expect(h.resumedAll).toEqual(['claude']);
    expect(h.log.at(-1)).toMatch(/Claude: disjuntor fechou/);
  });

  it('meia-abertura: erro de login de novo reabre no degrau seguinte, sem devolver as demais', async () => {
    const h = breaker({ probe: [false, true], trials: [{ projectId: 'p', taskId: 't-1' }] });
    h.b.turnEnded('claude', 'auth', OAUTH);
    const since = h.b.state('claude')!.since;
    await h.next();
    await h.next();
    expect(h.b.state('claude')?.phase).toBe('half-open');
    h.b.turnEnded('claude', 'auth', SUBSCRIPTION);
    expect(h.b.state('claude')).toMatchObject({ phase: 'open', step: 3, since, nextProbeAt: h.clock.t + 240_000, trial: null });
    expect(h.log.at(-1)).toMatch(/disjuntor reabriu/);
    expect(h.resumedAll).toEqual([]);
  });

  it('sem tarefa parada para testar: a sonda boa fecha direto', async () => {
    const h = breaker({ probe: [true], trials: [null] });
    h.b.turnEnded('codex', 'auth', 'Invalid API key');
    await h.next();
    expect(h.b.state('codex')).toBeNull();
    expect(h.resumedAll).toEqual(['codex']);
  });

  it('tarefa de teste que segue trabalhando sem veredito por TRIAL_PASS_MS: passou do login, fecha', async () => {
    const h = breaker({ probe: [true], trials: [{ projectId: 'p', taskId: 't-1' }] });
    h.b.turnEnded('claude', 'auth', OAUTH);
    await h.next();
    const at = h.clock.t;
    await h.next();
    expect(h.clock.t - at).toBe(TRIAL_PASS_MS);
    expect(h.b.state('claude')).toBeNull();
    expect(h.resumedAll).toEqual(['claude']);
  });

  it('boot (`recheck`): abre e sonda já', async () => {
    const h = breaker({ probe: [false] });
    h.b.recheck('claude', 'tarefas paradas antes do reinício');
    expect(h.b.state('claude')).toMatchObject({ phase: 'open', nextProbeAt: h.clock.t });
    await h.next();
    expect(h.probed).toEqual(['claude']);
    expect(h.b.state('claude')?.step).toBe(2);
  });
});

// ---- TaskService: a fila trava só o motor afetado; as paradas por login voltam ----

const profile = (id: string, name: string, engine: 'claude' | 'codex') => ({ id, name, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, reportsTo: [], engine }) as unknown as StaffProfile;

async function board(name: string) {
  const dir = path.join(root, name);
  await fs.mkdir(dir, { recursive: true });
  const people: Record<string, StaffProfile> = { 'ana-1': profile('ana-1', 'Ana', 'claude'), 'bia-1': profile('bia-1', 'Bia', 'codex'), 'gio-1': profile('gio-1', 'Gio', 'claude') };
  const h = { gate: null as null | ((engine: 'claude' | 'codex', taskId?: string) => { since: string; reason: string } | null), sent: [] as string[], n: 0 };
  const svc = new TaskService({
    projectPath: async (id) => (id === 'p' ? dir : null),
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => people[id] ?? null,
    send: async (_p, staffId) => `${staffId}-${++h.n}`,
    branchFor: async () => null,
    isWorking: () => false,
    sendTo: async (_p, session) => {
      h.sent.push(session);
      return session;
    },
    engineGate: (engine, taskId) => h.gate?.(engine, taskId) ?? null,
    lastText: () => 'ok',
    apiUrl: 'http://127.0.0.1:4848',
    sandboxApiUrl: 'http://127.0.0.2:4848',
    log: () => {},
  });
  const file = path.join(dir, '.myco', 'tasks.json');
  const all = async () => (await svc.list('p'))!;
  const get = async (id: string) => (await all()).find((t) => t.id === id)!;
  const create = async (title: string, staffId: string) => (await svc.create('p', { title, description: 'Faça.', staffId }, 'gio-1', 'gio-s'))!.id;
  /** Põe a tarefa em Aguardar como o servidor deixa: com conversa, o motivo e (se houver) o campo estruturado. */
  const park = async (id: string, staffId: string, mark: Partial<Task>, at: string) => {
    const raw = JSON.parse(await fs.readFile(file, 'utf8')) as Array<Record<string, unknown>>;
    const t = raw.find((x) => x.id === id)!;
    Object.assign(t, { status: 'waiting', sessionId: `${staffId}-old-${id}`, queuedAt: null, updatedAt: at, ...mark });
    await fs.writeFile(file, JSON.stringify(raw));
  };
  return { svc, h, all, get, create, park };
}

describe('TaskService: trava da fila por motor e retomada das paradas por login', () => {
  it('motor sem login: a fila não começa tarefa nele (estado engine-login); a do outro motor começa', async () => {
    const b = await board('trava');
    const claudeDown = { since: '2026-12-07T10:40:00.000Z', reason: 'login do Claude caiu: aguardando o login voltar' };
    b.h.gate = (engine) => (engine === 'claude' ? claudeDown : null);
    const ana = await b.create('Da Ana', 'ana-1');
    const bia = await b.create('Da Bia', 'bia-1');
    await b.svc.tick();
    await vi.waitFor(async () => expect((await b.get(bia)).status).toBe('doing'));
    const a = await b.get(ana);
    expect(a.status).toBe('todo');
    expect(a.queuedAt).toBeTruthy();
    expect(a.sessionId).toBeFalsy();
    const q = (await b.svc.queueStates('p'))!.find((x) => x.staffId === 'ana-1');
    expect(q).toMatchObject({ state: 'engine-login', taskId: ana, since: claudeDown.since, detail: claudeDown.reason });
    // O login voltou: a mesma fila começa.
    b.h.gate = null;
    await b.svc.tick();
    await vi.waitFor(async () => expect((await b.get(ana)).status).toBe('doing'));
  });

  it('loginStopOf: campo estruturado, erro genérico com texto da CLI de login e motivo antigo em texto; o resto não', () => {
    const base = { status: 'waiting' } as Task;
    expect(loginStopOf({ ...base, engineStop: { since: 'x', why: 'auth', engine: 'codex', error: 'not logged in' } })).toBe('codex');
    expect(loginStopOf({ ...base, engineStop: { since: 'x', why: 'error', engine: 'claude', error: SUBSCRIPTION } })).toBe('claude');
    expect(loginStopOf({ ...base, engineStop: { since: 'x', why: 'error', engine: 'claude', error: 'prompt is too long' } })).toBeNull();
    expect(loginStopOf({ ...base, waitReason: `erro de autenticação do Claude (${OAUTH}): sem entrega; o dono precisa entrar de novo no Claude` })).toBe('claude');
    expect(loginStopOf({ ...base, waitReason: `o Claude terminou o turno com erro (${SUBSCRIPTION.slice(0, 160)}): sem entrega` })).toBe('claude');
    expect(loginStopOf({ ...base, waitReason: 'o Claude terminou o turno com erro (prompt is too long): sem entrega' })).toBeNull();
    expect(loginStopOf({ ...base, waitReason: 'Ana pediu para parar: Please run /login' })).toBeNull();
    expect(loginStopOf({ ...base, status: 'todo', waitReason: `erro de autenticação do Claude (${OAUTH})` } as Task)).toBeNull();
  });

  it('meia-abertura com o disjuntor real: volta UMA (a mais antiga); fechado, as demais voltam pela fila (uma por pessoa); a parada por outro motivo e a do outro motor ficam', async () => {
    const b = await board('retomada');
    const ids = {
      structured: await b.create('Estruturada', 'ana-1'),
      legacyAuth: await b.create('Antiga, autenticação', 'ana-1'),
      legacyGeneric: await b.create('Antiga, assinatura', 'gio-1'),
      other: await b.create('Outro motivo', 'gio-1'),
      codex: await b.create('Do Codex', 'bia-1'),
    };
    await b.park(ids.legacyAuth, 'ana-1', { waitReason: `erro de autenticação do Claude (${OAUTH}): sem entrega; o dono precisa entrar de novo no Claude` }, '2026-12-07T10:40:00.000Z');
    await b.park(ids.structured, 'ana-1', { waitReason: 'erro de autenticação do Claude (x)', engineStop: { since: '2026-12-07T10:41:00.000Z', why: 'auth', engine: 'claude', error: OAUTH } }, '2026-12-07T10:41:00.000Z');
    await b.park(ids.legacyGeneric, 'gio-1', { waitReason: `o Claude terminou o turno com erro (${SUBSCRIPTION.slice(0, 160)}): sem entrega` }, '2026-12-06T18:18:00.000Z');
    await b.park(ids.other, 'gio-1', { waitReason: 'o Claude terminou o turno com erro (prompt is too long): sem entrega' }, '2026-12-06T18:00:00.000Z');
    await b.park(ids.codex, 'bia-1', { engineStop: { since: '2026-12-07T10:42:00.000Z', why: 'auth', engine: 'codex', error: 'not logged in' } }, '2026-12-07T10:42:00.000Z');

    const timers: Array<() => void> = [];
    const br = new EngineBreaker({
      probe: async () => true,
      resumeOne: async (e, mark) => (await b.svc.resumeLoginStops(e, 1, mark))[0] ?? null,
      resumeAll: async (e) => (await b.svc.resumeLoginStops(e)).length,
      log: () => {},
      random: () => 0.5,
      setTimer: (fn) => (timers.push(fn), () => {}),
    });
    b.h.gate = (e, taskId) => br.gate(e, taskId);
    br.turnEnded('claude', 'auth', OAUTH);
    await br.probe('claude');
    // A mais antiga (06/12, do Gio) é a de teste: passa pela trava e retoma a conversa dela.
    expect(br.state('claude')).toMatchObject({ phase: 'half-open', trial: { projectId: 'p', taskId: ids.legacyGeneric } });
    await vi.waitFor(async () => expect((await b.get(ids.legacyGeneric)).status).toBe('doing'));
    expect(b.h.sent).toEqual([`gio-1-old-${ids.legacyGeneric}`]);
    const trial = await b.get(ids.legacyGeneric);
    expect(trial.waitReason).toBeFalsy();
    expect(trial.history.some((x) => x.status === 'todo' && x.by === 'auto' && /login do Claude voltou/.test(x.note ?? ''))).toBe(true);
    for (const id of [ids.structured, ids.legacyAuth, ids.codex, ids.other]) expect((await b.get(id)).status).toBe('waiting');

    // O turno de teste passou do login: fecha e as demais do Claude voltam pela fila; a Ana pega uma (a mais antiga), a outra espera a vez dela.
    br.turnEnded('claude', 'pass');
    expect(br.state('claude')).toBeNull();
    await vi.waitFor(async () => expect((await b.get(ids.legacyAuth)).status).toBe('doing'));
    const structured = await b.get(ids.structured);
    expect(structured.status).toBe('todo');
    expect(structured.queuedAt).toBe('2026-12-07T10:41:00.000Z');
    expect(structured.engineStop).toBeUndefined();
    expect((await b.get(ids.other)).status).toBe('waiting');
    expect((await b.get(ids.codex)).status).toBe('waiting');
  });

  it('hasLoginStops: só o motor que tem parada por login', async () => {
    const b = await board('tem');
    const id = await b.create('Do Codex', 'bia-1');
    await b.park(id, 'bia-1', { engineStop: { since: '2026-12-07T10:42:00.000Z', why: 'auth', engine: 'codex', error: 'not logged in' } }, '2026-12-07T10:42:00.000Z');
    expect(await b.svc.hasLoginStops('codex')).toBe(true);
    expect(await b.svc.hasLoginStops('claude')).toBe(false);
  });
});
