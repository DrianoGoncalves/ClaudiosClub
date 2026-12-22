import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AccountUsage, ChatSnapshot, Engine, EngineOverride, HeldMessage, Project, StaffProfile, Task, UsageStopHit } from '../shared/model';
import type { ToolAdapter } from '../server/adapters/types';
import { buildHandoff } from '../server/fallbackHandoff';
import { StaffService } from '../server/staff/service';
import { offEngineFallback } from '../server/taskFallback';
import { TaskService } from '../server/tasks';
import { removeTemp } from './support/tmp';

// Codex desligado nas configurações (t-0e6763): a ficha com principal Codex e secundário Claude roda a tarefa no Claude, pelo mesmo mecanismo da troca por limite (`Task.fallback`, motivo
// 'engine-off'), e volta ao Codex na próxima retomada depois de ele ser religado. Ficha sem secundário Claude segue como antes (não abre). A revisão com o Codex desligado tem teste próprio.

// A trava de consumo e a config leem MYCO_HOME: uma pasta temporária (senão vale o ~/.myco de quem roda os testes).
const home = await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  const dir = nodePath.join(os.tmpdir(), `myco-codexofffb-home-${process.pid}-${Date.now()}`);
  process.env.MYCO_HOME = dir;
  return dir;
});

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-codexofffb-'));
});
afterAll(() => removeTemp(root, home));

const NOW = Date.now();
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const stopOf = (): UsageStopHit => ({ kind: 'five_hour', percentUsed: 96, limit: 95, resetsAt: iso(NOW + 120 * MIN) });
const held = (text: string, extra: Partial<HeldMessage> = {}): HeldMessage => ({ id: `h-${Math.random().toString(16).slice(2, 8)}`, at: iso(NOW), text, reason: 'espera', ...extra });

interface Opts {
  /** O Codex ligado nas configurações. Mutável: o teste liga e desliga no meio (`c.codex.on`). */
  codexOn?: boolean;
  /** O secundário da ficha (padrão: Claude `opus`); `null` = a ficha não tem secundário. */
  secondary?: { engine: Engine; model: string } | null;
  /** A conversa de trabalho está num turno agora. */
  working?: boolean;
  /** A linha de parada da empresa por motor (padrão: nenhuma). */
  stop?: Partial<Record<Engine, UsageStopHit>>;
  /** A pré-checagem da conversa no secundário falha com este erro. */
  assertError?: string;
  tasks?: Array<Partial<Task> & { id: string }>;
}

/** Projeto com a ficha Caio (principal Codex) e os fakes do TaskService. As tarefas de `tasks` nascem em "a fazer", com a conversa `sess-cod` no Codex, no meio do trabalho. */
async function club(name: string, o: Opts = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const at = iso(NOW - 30 * MIN);
  const file = path.join(dir, '.myco', 'tasks.json');
  await fs.writeFile(
    file,
    JSON.stringify(
      (o.tasks ?? []).map((t) => ({
        title: t.id,
        description: 'exportar em CSV',
        status: 'doing',
        staffId: 'cod-1',
        sessionId: 'sess-cod',
        plan: null,
        branch: null,
        pr: null,
        createdAt: at,
        updatedAt: at,
        history: [],
        sessions: [{ id: 'sess-cod', role: 'work', staffId: 'cod-1', engine: 'codex', at }],
        ...t,
      })),
    ),
  );
  const secondary = o.secondary === undefined ? { engine: 'claude' as Engine, model: 'opus' } : o.secondary;
  const caio = { id: 'cod-1', name: 'Caio', role: 'Dev', autonomy: 'acceptEdits', worktree: false, engine: 'codex', model: 'gpt-6-sol', ...(secondary && { fallback: secondary }) } as unknown as StaffProfile;
  const codex = { on: o.codexOn ?? false };
  const working = { now: o.working ?? false };
  const sent: Array<{ text: string; force: boolean; override?: EngineOverride }> = [];
  const sentTo: unknown[][] = [];
  const stopReads: Engine[] = [];
  const limitReads: Engine[] = [];
  const cleared: string[] = [];
  const stopped: string[] = [];
  const cancelled: string[] = [];
  let n = 0;
  const svc = new TaskService({
    projectPath: async () => dir,
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => (id === 'cod-1' ? caio : null),
    apiUrl: 'http://127.0.0.1:4848',
    send: async (...args: unknown[]) => {
      const [, , text, force, override] = args as [string, string, string, boolean, EngineOverride | undefined];
      sent.push({ text, force, ...(override && { override }) });
      return `sess-novo-${++n}`;
    },
    sendTo: async (...args: unknown[]) => {
      sentTo.push(args);
      return String(args[1]);
    },
    branchFor: async () => 'main',
    clearOverride: (sid) => cleared.push(sid),
    stopSession: (sid) => stopped.push(sid),
    cancelContinue: async (sid) => {
      cancelled.push(sid);
      return null;
    },
    settleLimit: async () => {},
    assertRunnable: async () => {
      if (o.assertError) throw new Error(o.assertError);
    },
    readLimit: async (engine) => {
      limitReads.push(engine);
      return null;
    },
    stopHit: async (_p, _s, engine) => {
      stopReads.push(engine);
      return o.stop?.[engine] ?? null;
    },
    isSessionWorking: () => working.now,
    isWorking: () => false,
    codexOn: async () => codex.on,
    lastText: () => null,
    snapshot: async (_p, sid) =>
      ({ sessionId: sid, history: [{ kind: 'user', id: 'u1', text: 'faz o botão de exportar', at: iso(NOW) }, { kind: 'user', id: 'u2', text: 'use CSV, não XLSX', at: iso(NOW) }, { kind: 'assistant', id: 'a1', text: 'parei no exportador', at: iso(NOW) }], live: null }) as unknown as ChatSnapshot,
  });
  const list = async () => (await svc.list('p'))!;
  const task = async (id = o.tasks?.[0]?.id ?? 't') => (await list()).find((t) => t.id === id)!;
  const hold = async (id: string, text: string, extra: Partial<HeldMessage> = {}) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Task[];
    await fs.writeFile(file, JSON.stringify(all.map((t) => (t.id === id ? { ...t, held: [...(t.held ?? []), held(text, extra)] } : t))));
  };
  return { svc, sent, sentTo, stopReads, limitReads, cleared, stopped, cancelled, list, task, hold, codex, working };
}

const notesOf = (t: Task) => t.history.map((h) => h.note ?? '');
const OFF_NOTE = 'Codex desligado nas configurações: passou para o motor secundário (Claude) em conversa nova, com o resumo da anterior';
const BACK_NOTE = 'motor principal liberado: voltou ao Codex em conversa nova, com o resumo da anterior';

describe('offEngineFallback: a decisão da troca por Codex desligado', () => {
  const ficha = (over: Partial<StaffProfile> = {}) => ({ engine: 'codex' as const, fallback: { engine: 'claude' as const, model: 'opus' }, ...over });
  it('ficha do Codex com secundário Claude e Codex desligado: troca', () => {
    expect(offEngineFallback({ task: null, profile: ficha(), codexOn: false })).toMatchObject({ ok: true });
  });
  it('Codex ligado, ficha do Claude, sem secundário Claude ou tarefa que já trocou: não troca (e diz por quê)', () => {
    expect(offEngineFallback({ task: null, profile: ficha(), codexOn: true })).toEqual({ ok: false, reason: 'o Codex está ligado' });
    expect(offEngineFallback({ task: null, profile: ficha({ engine: 'claude' }), codexOn: false }).ok).toBe(false);
    expect(offEngineFallback({ task: null, profile: ficha({ fallback: undefined }), codexOn: false }).ok).toBe(false);
    expect(offEngineFallback({ task: null, profile: ficha({ fallback: { engine: 'codex', model: 'm' } }), codexOn: false }).ok).toBe(false);
    expect(offEngineFallback({ task: { fallback: { engine: 'claude', model: 'opus', from: 'codex', at: 1, fromSession: null, reason: 'engine-off' } }, profile: ficha(), codexOn: false }).ok).toBe(false);
  });
});

describe('Codex desligado: a tarefa começa no secundário Claude', () => {
  it('início da fila: abre no Claude (override do secundário), a tarefa guarda a troca e o histórico diz o motivo; o limite do Codex nem é lido', async () => {
    const c = await club('inicio', { tasks: [{ id: 't', status: 'todo', sessionId: null, sessions: [], queuedAt: iso(NOW - MIN) }] as never });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.override).toEqual({ engine: 'claude', model: 'opus' });
    expect(c.sent[0]!.text).toContain('Você está no motor secundário (Claude) porque o Codex está desligado nas configurações.');
    const t = await c.task();
    expect(t.status).toBe('doing');
    expect(t.fallback).toMatchObject({ engine: 'claude', model: 'opus', from: 'codex', fromSession: null, reason: 'engine-off' });
    expect(t.sessions).toContainEqual(expect.objectContaining({ id: t.sessionId, role: 'work', staffId: 'cod-1', engine: 'claude' }));
    expect(notesOf(t)).toContain('Codex desligado nas configurações: começou no motor secundário (Claude)');
    expect(c.limitReads).not.toContain('codex');
  });

  it('a trava de consumo que vale é a do Claude: a linha de parada do Codex não segura a fila, a do Claude sim (estado da fila e partida)', async () => {
    const pronta = { id: 't', status: 'todo', sessionId: null, sessions: [], queuedAt: iso(NOW - MIN) } as never;
    // Só o Codex na linha de parada: a fila não mostra limite, e a partida abre no Claude.
    const a = await club('inicio-parada-codex', { tasks: [pronta], stop: { codex: stopOf() } });
    expect((await a.svc.queueStates('p'))!.find((q) => q.staffId === 'cod-1')!.state).not.toBe('usage-limit');
    expect(a.stopReads).not.toContain('codex');
    await a.svc.kickStaff('p', 'cod-1');
    expect(a.sent).toHaveLength(1);
    // O Claude na linha de parada: a fila mostra o limite dele (o `stopHit` é lido no Claude).
    const b = await club('inicio-parada-claude', { tasks: [pronta], stop: { claude: stopOf() } });
    expect((await b.svc.queueStates('p'))!.find((q) => q.staffId === 'cod-1')!.state).toBe('usage-limit');
    expect(b.stopReads).toEqual(['claude']);
  });

  it('a conversa no Claude não abre (trava de consumo, sandbox…): a tarefa espera na fila com o motivo, sem enviar e sem trocar', async () => {
    const c = await club('inicio-barrado', { assertError: 'o Claude passou da linha de parada', tasks: [{ id: 't', status: 'todo', sessionId: null, sessions: [], queuedAt: iso(NOW - MIN) }] as never });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(0);
    const t = await c.task();
    expect(t.status).toBe('todo');
    expect(t.fallback).toBeUndefined();
    expect(t.fallbackBlocked).toMatchObject({ engine: 'claude', from: 'codex', detail: 'o Claude passou da linha de parada' });
  });

  it('Codex ligado: começa no Codex, como sempre (sem override, sem troca, sem nota)', async () => {
    const c = await club('inicio-ligado', { codexOn: true, tasks: [{ id: 't', status: 'todo', sessionId: null, sessions: [], queuedAt: iso(NOW - MIN) }] as never });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.override).toBeUndefined();
    const t = await c.task();
    expect(t.fallback).toBeUndefined();
    expect(notesOf(t).join('|')).not.toContain('Codex desligado');
  });

  it('ficha do Codex SEM secundário Claude: segue o motor da ficha (sem override nem troca; é o envio que recusa, com a mensagem de sempre)', async () => {
    const c = await club('inicio-sem-secundario', { secondary: null, tasks: [{ id: 't', status: 'todo', sessionId: null, sessions: [], queuedAt: iso(NOW - MIN) }] as never });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.override).toBeUndefined();
    expect((await c.task()).fallback).toBeUndefined();
  });
});

describe('Codex desligado: a retomada abre no Claude (os pontos de retomada passam por `backToPrimary`)', () => {
  it('ajuste guardado: conversa nova no Claude com o resumo da anterior e o ajuste no fim; a antiga sai da tarefa (sem "continue", parada) e a nota fica no histórico', async () => {
    const c = await club('ajuste', { tasks: [{ id: 't', held: [held('mude o nome do arquivo')] }] });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(1);
    const text = c.sent[0]!.text;
    expect(c.sent[0]!.override).toEqual({ engine: 'claude', model: 'opus', autonomy: 'acceptEdits' });
    expect(text).toContain('Você é o substituto desta tarefa');
    expect(text).toContain('rodava no motor Codex, que está desligado nas configurações');
    expect(text).toContain('no motor Claude (o secundário da ficha, modelo opus)');
    expect(text).toContain('use CSV, não XLSX');
    expect(text).toContain('parei no exportador');
    expect(text.endsWith('## Retomada: o que chegou agora\n\nmude o nome do arquivo')).toBe(true);
    expect(c.sentTo).toHaveLength(0);
    const t = await c.task();
    expect(t.sessionId).toBe('sess-novo-1');
    expect(t.fallback).toMatchObject({ engine: 'claude', from: 'codex', fromSession: 'sess-cod', reason: 'engine-off' });
    expect(t.sessions).toContainEqual(expect.objectContaining({ id: 'sess-novo-1', role: 'work', engine: 'claude' }));
    expect(notesOf(t)).toContain(OFF_NOTE);
    expect(t.held).toEqual([]);
    expect(c.cancelled).toEqual(['sess-cod']);
    expect(c.cleared).toEqual(['sess-cod']);
    expect(c.stopped).toEqual(['sess-cod']);
  });

  it('fila ("a fazer" com conversa): a vez dele retoma em conversa nova no Claude; só a trava do Claude vale (a do Codex não segura, a do Claude sim)', async () => {
    const livre = await club('fila', { tasks: [{ id: 't', status: 'todo', queuedAt: iso(NOW - MIN) }], stop: { codex: stopOf() } });
    await livre.svc.kickStaff('p', 'cod-1');
    expect(livre.sent).toHaveLength(1);
    expect(livre.sent[0]!.text).toContain('A tarefa voltou para "A fazer" e chegou a sua vez');
    expect(livre.sent[0]!.override).toMatchObject({ engine: 'claude', model: 'opus' });
    const t = await livre.task();
    expect(t).toMatchObject({ status: 'doing', sessionId: 'sess-novo-1', queuedAt: null });
    expect(t.fallback).toMatchObject({ reason: 'engine-off', fromSession: 'sess-cod' });
    expect(t.history.at(-1)!.note).toMatch(/retomada na fila, em conversa nova no motor secundário \(o Codex está desligado\), com Caio/);
    expect(notesOf(t)).toContain(OFF_NOTE);
    expect(livre.stopReads).not.toContain('codex');

    const barrada = await club('fila-claude-barrado', { tasks: [{ id: 't', status: 'todo', queuedAt: iso(NOW - MIN) }], stop: { claude: stopOf() } });
    await barrada.svc.kickStaff('p', 'cod-1');
    expect(barrada.sent).toHaveLength(0);
    expect(barrada.sentTo).toHaveLength(0);
    expect(await barrada.task()).toMatchObject({ status: 'todo', sessionId: 'sess-cod' });
  });

  it('reinício (resume do boot): a conversa no Codex é devolvida numa conversa nova no Claude, sem reabrir a antiga', async () => {
    const c = await club('reinicio', { tasks: [{ id: 't' }] });
    expect(await c.svc.resumeOnPrimary('p', 'sess-cod', 'O servidor reiniciou: continue.')).toBe(true);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.text.endsWith('O servidor reiniciou: continue.')).toBe(true);
    expect((await c.task()).fallback).toMatchObject({ reason: 'engine-off' });
    // Codex ligado: nada a fazer, o resume segue na conversa de sempre.
    const d = await club('reinicio-ligado', { codexOn: true, tasks: [{ id: 't' }] });
    expect(await d.svc.resumeOnPrimary('p', 'sess-cod', 'x')).toBe(false);
    expect(d.sent).toHaveLength(0);
  });

  it('ajuste com imagem: vai sem ela, com o aviso (esperar não adianta: o Codex pode ficar desligado); com carimbo de outro funcionário, segue à antiga', async () => {
    const c = await club('ajuste-imagem', { tasks: [{ id: 't', held: [held('olhe isto', { images: ['data:image/png;base64,AAAA'] })] }] });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.text).toContain('A mensagem tinha 1 imagem(ns) que não dá para levar a uma conversa nova');
    const d = await club('ajuste-origem', { tasks: [{ id: 't', held: [held('do gestor', { origin: 'Gil (Gerente)' })] }] });
    await d.svc.kickStaff('p', 'cod-1');
    expect(d.sent).toHaveLength(0);
    expect(d.sentTo).toHaveLength(1);
    expect((await d.task()).fallback).toBeUndefined();
  });

  it('turno em andamento no Codex: não se mata nem se troca no meio dele; a troca é da próxima retomada', async () => {
    const c = await club('turno', { working: true, tasks: [{ id: 't', held: [held('x')] }] });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(0);
    expect(c.stopped).toEqual([]);
    expect(c.cancelled).toEqual([]);
    const t = await c.task();
    expect(t.sessionId).toBe('sess-cod');
    expect(t.fallback).toBeUndefined();
    // Acabado o turno, a próxima retomada troca.
    c.working.now = false;
    await c.hold('t', 'y');
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(1);
    expect((await c.task()).fallback).toMatchObject({ reason: 'engine-off' });
  });

  it('a conversa no Claude não abre na retomada: segue na antiga, com a nota do motivo, e a tarefa não troca', async () => {
    const c = await club('retomada-barrada', { assertError: 'sandbox indisponível', tasks: [{ id: 't', held: [held('a')] }] });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(0);
    const t = await c.task();
    expect(t.fallback).toBeUndefined();
    expect(t.sessionId).toBe('sess-cod');
    expect(notesOf(t).filter((x) => x.includes('a troca para Claude não abre (sandbox indisponível)'))).toHaveLength(1);
  });

  it('ficha do Codex SEM secundário Claude: a retomada vai à conversa de sempre (que recusa com a mensagem de sempre), sem conversa nova nem troca', async () => {
    const c = await club('retomada-sem-secundario', { secondary: null, tasks: [{ id: 't', held: [held('x')] }] });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(0);
    expect(c.sentTo).toHaveLength(1);
    expect(c.sentTo[0]![1]).toBe('sess-cod');
    const t = await c.task();
    expect(t.fallback).toBeUndefined();
    expect(notesOf(t).join('|')).not.toContain('Codex desligado');
  });
});

describe('Codex religado: a próxima retomada volta ao Codex, e o liga/desliga não faz laço', () => {
  it('desliga → troca; liga → a próxima retomada volta ao Codex (conversa nova sem override, troca limpa); desliga de novo → uma troca nova por mudança de estado', async () => {
    const c = await club('vai-e-volta', { tasks: [{ id: 't', held: [held('um')] }] });
    await c.svc.kickStaff('p', 'cod-1'); // Codex desligado: vai ao Claude
    expect((await c.task()).sessionId).toBe('sess-novo-1');

    c.codex.on = true;
    await c.hold('t', 'dois');
    await c.svc.kickStaff('p', 'cod-1'); // Codex ligado: volta
    expect(c.sent).toHaveLength(2);
    expect(c.sent[1]!.override).toBeUndefined(); // o motor da ficha, como numa partida
    expect(c.sent[1]!.text).toContain('O trabalho volta para o motor Codex, em conversa nova (modelo gpt-6-sol)');
    let t = await c.task();
    expect(t.sessionId).toBe('sess-novo-2');
    expect(t.fallback).toBeUndefined();
    expect(t.sessions).toContainEqual(expect.objectContaining({ id: 'sess-novo-2', engine: 'codex' }));
    expect(notesOf(t)).toContain(BACK_NOTE);

    c.codex.on = false;
    await c.hold('t', 'tres');
    await c.svc.kickStaff('p', 'cod-1'); // desligado outra vez: vai de novo
    expect(c.sent).toHaveLength(3);
    t = await c.task();
    expect(t.sessionId).toBe('sess-novo-3');
    expect(t.fallback).toMatchObject({ reason: 'engine-off', fromSession: 'sess-novo-2' });
    expect(notesOf(t).filter((x) => x === OFF_NOTE)).toHaveLength(2);
    expect(notesOf(t).filter((x) => x === BACK_NOTE)).toHaveLength(1);
  });

  it('com o Codex ainda desligado, a tarefa no Claude não tenta voltar nem troca de novo: os ajustes vão à conversa do Claude, sem conversa nova e sem nota repetida', async () => {
    const c = await club('sem-laco', { tasks: [{ id: 't', held: [held('um')] }] });
    await c.svc.kickStaff('p', 'cod-1');
    for (const text of ['dois', 'tres', 'quatro']) {
      await c.hold('t', text);
      await c.svc.kickStaff('p', 'cod-1');
    }
    expect(c.sent).toHaveLength(1);
    expect(c.sentTo.map((a) => a[1])).toEqual(['sess-novo-1', 'sess-novo-1', 'sess-novo-1']);
    const t = await c.task();
    expect(notesOf(t).filter((x) => x === OFF_NOTE)).toHaveLength(1);
    expect(notesOf(t).join('|')).not.toContain('motor principal liberado');
    expect(notesOf(t).join('|')).not.toContain('não abriu');
  });

  it('ligar e desligar o Codex sem retomada no meio não grava nada na tarefa', async () => {
    const c = await club('liga-desliga', { tasks: [{ id: 't' }] });
    const antes = await c.task();
    for (const on of [true, false, true, false]) {
      c.codex.on = on;
      await c.svc.kickStaff('p', 'cod-1');
    }
    expect(await c.task()).toEqual(antes);
    expect(c.sent).toHaveLength(0);
  });

  it('troca por limite feita com o Codex como principal e o Codex desligado depois: não tenta voltar a um motor que não abre', async () => {
    const at = iso(NOW - 30 * MIN);
    const c = await club('limite-depois-desligado', {
      tasks: [{ id: 't', sessionId: 'sess-sec', sessions: [{ id: 'sess-sec', role: 'work', staffId: 'cod-1', engine: 'claude', at }] as never, fallback: { engine: 'claude', model: 'opus', from: 'codex', at: NOW - 30 * MIN, fromSession: 'sess-cod', reason: 'limit-mid' }, held: [held('x')] }],
    });
    await c.svc.kickStaff('p', 'cod-1');
    expect(c.sent).toHaveLength(0);
    expect(c.sentTo[0]![1]).toBe('sess-sec');
    expect(notesOf(await c.task()).join('|')).not.toContain('não abriu');
  });
});

describe('o handoff da troca por Codex desligado', () => {
  it('diz que o Codex está desligado, o modelo do Claude e não cita limite de uso', () => {
    const text = buildHandoff({
      task: { id: 't', title: 'Exportar', description: 'exportar em CSV' },
      from: { engine: 'codex', reason: 'engine-off', resetsAt: null },
      to: { engine: 'claude', model: 'opus' },
      userMessages: [],
      lastAssistantText: null,
      git: null,
      memoryPath: '.myco/staff/cod-1.memory.md',
      closing: [],
      notes: [],
    });
    expect(text).toContain('rodava no motor Codex, que está desligado nas configurações e não abre agora');
    expect(text).toContain('no motor Claude (o secundário da ficha, modelo opus)');
    expect(text).not.toContain('limite de uso');
  });
});

describe('o motor da conversa (chatSpawn): sem o desvio do servidor, a ficha do Codex segue sem abrir com a mensagem de sempre', () => {
  const projectPath = () => path.join(root, 'staff-proj');
  const project = (): Project => ({ id: 'proj-id', path: projectPath(), name: 'proj', exists: true, worktreeOf: null, hasClaudeMd: false, agentCount: 0, skillCount: 0, sessionCount: 0, lastActivityAt: null });
  const adapter = { listProjects: async () => [project()] } as unknown as ToolAdapter;
  const noUsage = async (): Promise<AccountUsage> => ({ tapInstalled: true, limits: [], updatedAt: null });
  const service = (codexEnabled: boolean) =>
    new StaffService(adapter, { runDir: path.join(root, 'run'), claudeConfigFile: path.join(root, 'claude.json'), mycoUrl: 'http://127.0.0.1:4848', readUsage: noUsage, codexEnabled: async () => codexEnabled });

  it('ficha do Codex sem secundário Claude, Codex desligado: não abre (a mensagem de sempre), e com o override do secundário abre no Claude', async () => {
    await fs.mkdir(projectPath(), { recursive: true });
    const p = (await service(true).hire('proj-id', { name: 'Caio Codex', role: 'Dev', mission: 'Implementar', autonomy: 'acceptEdits', launch: false, engine: 'codex', model: 'gpt-6-sol' }, true))!.profile;
    const off = service(false);
    await expect(off.chatSpawn('proj-id', null, p.id)).rejects.toThrow('O Codex está desligado nas configurações: ligue "Usar o Codex (GPT)" para abrir conversas de quem roda no Codex (ou troque o motor da ficha para o Claude).');
    const spawn = (await off.chatSpawn('proj-id', null, p.id, undefined, { engine: 'claude', model: 'opus' }))!;
    expect(spawn.engine).toBeUndefined(); // Claude
    expect(spawn.codex).toBeUndefined();
  });
});
