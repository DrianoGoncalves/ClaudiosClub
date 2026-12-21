import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { ChatSnapshot, Engine, EngineOverride, HeldMessage, StaffProfile, Task, TurnCapHit } from '../shared/model';
import { RESUME_TEXT } from '../server/chat/items';
import { ChatClosingError } from '../server/chat/manager';
import { isSessionMissingError, sessionLost } from '../server/chat/sessionLost';
import { buildHandoff } from '../server/fallbackHandoff';
import { TaskService } from '../server/tasks';
import { removeTemp } from './support/tmp';

// Conversa de tarefa que perdeu o transcript no motor (caso t-becc90, 27/11): retomá-la dava "erro sem detalhe" a cada vez. Aqui, a detecção (`sessionLost`) e o que a tarefa faz:
// abre conversa nova com o contexto do card, registra no histórico e segue. A conversa que existe segue sendo retomada como sempre.

let root: string;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-lostsession-'));
});
afterAll(() => removeTemp(root));

const NOW = Date.now();
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const LABEL: Record<Engine, string> = { claude: 'Claude', codex: 'Codex' };

// ---- Detecção --------------------------------------------------------------------------------------------------------------------------------------------------

describe('sessionLost: a sessão ainda existe no motor?', () => {
  const ID = '20a28a82-ddfe-4736-8ccd-f5a4502ae6c9';
  const THREAD = '019b0000-aaaa-7bbb-8ccc-000000000001';
  const saved = process.env.CODEX_HOME;
  afterEach(() => {
    if (saved === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = saved;
  });

  async function dirs(name: string) {
    const base = path.join(root, name);
    const claudeProjectsDir = path.join(base, 'projects');
    const runDir = path.join(base, 'run');
    await fs.mkdir(path.join(claudeProjectsDir, 'C--proj'), { recursive: true });
    await fs.mkdir(runDir, { recursive: true });
    return { base, claudeProjectsDir, runDir, registryFile: path.join(base, 'registry.json') };
  }
  const deps = (d: Awaited<ReturnType<typeof dirs>>, alive = false) => ({ claudeProjectsDir: d.claudeProjectsDir, runDir: d.runDir, registryFile: d.registryFile, alive: () => alive });

  it('Claude: sem nenhum .jsonl com o id = perdida; com o transcript (na pasta do projeto ou de uma worktree) = existe', async () => {
    const d = await dirs('claude');
    expect(await sessionLost(deps(d), ID, 'claude')).toBe(true);
    await fs.mkdir(path.join(d.claudeProjectsDir, 'C--proj--claude-worktrees-card'), { recursive: true });
    await fs.writeFile(path.join(d.claudeProjectsDir, 'C--proj--claude-worktrees-card', `${ID}.jsonl`), '{}\n');
    expect(await sessionLost(deps(d), ID, 'claude')).toBe(false);
    // Outra conversa continua sem transcript.
    expect(await sessionLost(deps(d), 'outra-sessao', 'claude')).toBe(true);
  });

  it('processo vivo: o motor a tem na memória, então nunca é perdida (mesmo sem transcript)', async () => {
    const d = await dirs('viva');
    expect(await sessionLost(deps(d, true), ID, 'claude')).toBe(false);
  });

  it('na dúvida vale como existente: pasta de transcripts ilegível, id que não é só letras, números e hífen', async () => {
    const d = await dirs('duvida');
    expect(await sessionLost({ ...deps(d), claudeProjectsDir: path.join(d.base, 'nao-existe') }, ID, 'claude')).toBe(false);
    expect(await sessionLost(deps(d), '../../etc/passwd', 'claude')).toBe(false);
    expect(await sessionLost(deps(d), '', 'claude')).toBe(false);
  });

  it('Codex: sem rollout (ou sem threadId conhecido) = perdida; com o rollout = existe; sem a pasta de sessões do Codex não se afirma nada', async () => {
    const d = await dirs('codex');
    process.env.CODEX_HOME = path.join(d.base, 'codex-home');
    // Sem a pasta de sessões (outra CODEX_HOME, Codex fora): não dá para dizer que sumiu.
    expect(await sessionLost(deps(d), ID, 'codex')).toBe(false);
    const day = path.join(process.env.CODEX_HOME, 'sessions', '2026', '11', '25');
    await fs.mkdir(day, { recursive: true });
    // Sem threadId nenhum: o Codex abriria uma conversa vazia no lugar da retomada.
    expect(await sessionLost(deps(d), ID, 'codex')).toBe(true);
    // threadId conhecido, rollout ausente.
    await fs.mkdir(path.join(d.runDir, ID), { recursive: true });
    await fs.writeFile(path.join(d.runDir, ID, 'codex-thread.json'), JSON.stringify({ threadId: THREAD }));
    expect(await sessionLost(deps(d), ID, 'codex')).toBe(true);
    await fs.writeFile(path.join(day, `rollout-2026-11-25T10-00-00-${THREAD}.jsonl`), '{}\n');
    expect(await sessionLost(deps(d), ID, 'codex')).toBe(false);
  });

  it('o erro do motor que diz "sessão inexistente" é reconhecido; erro comum não', () => {
    for (const e of ['No conversation found with session ID: 20a28a82', 'session 123 not found', 'Conversation not found', 'thread abc not found', 'sessão não encontrada neste projeto']) expect(isSessionMissingError(e)).toBe(true);
    for (const e of ['sem detalhe', 'prompt is too long', 'Not logged in', 'rate limit']) expect(isSessionMissingError(e)).toBe(false);
  });
});

// ---- A tarefa --------------------------------------------------------------------------------------------------------------------------------------------------

interface Opts {
  /** O motor da ficha (o principal). */
  engine?: Engine;
  /** O motor em que a conversa de trabalho abriu (a entrada da sessão); diferente da ficha = a ficha trocou de motor com ela aberta. */
  workEngine?: Engine;
  /** Conversas que o motor perdeu (mutável). */
  lost?: Set<string>;
  working?: boolean;
  sendError?: () => Error | undefined;
  /** Sem a dependência `sessionLost` (o servidor de antes): a retomada segue como sempre. */
  noCheck?: boolean;
  stop?: { current: Extract<TurnCapHit, { kind: 'engine' }> | null };
}

const request = { kind: 'user', id: 'u1', text: 'faz o botão de exportar', at: iso(NOW) };
const DELIVERY = { at: iso(NOW - 20 * MIN), summary: 'Exportei o CSV; faltou o teste de borda.' };
const REJECTION = {
  round: 1,
  at: iso(NOW - 10 * MIN),
  deliveryAt: DELIVERY.at,
  reviewer: { staffId: 'rui-1', name: 'Rui', sessionId: 'rev' },
  block: 'ok' as const,
  blockers: [{ id: 'R1', where: 'export.ts:12', problem: 'escapa mal as aspas', proof: 'teste com aspas' }],
};

/** Um card de Ana no principal, com plano, entrega, reprovação e commit, cuja conversa de trabalho é `sess-1`. */
async function club(name: string, tasks: Array<Partial<Task> & { id: string }>, opts: Opts = {}) {
  const primary = opts.engine ?? 'claude';
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, '.myco'), { recursive: true });
  const at = iso(NOW - 60 * MIN);
  const full = tasks.map((t) => ({
    title: t.id,
    description: 'exportar em CSV',
    goal: 'o financeiro baixa o relatório',
    acceptance: 'o CSV abre no Excel',
    status: 'doing',
    staffId: 'ana-1',
    sessionId: 'sess-1',
    plan: 'Plano: 1) exportador 2) botão',
    branch: 'myco/ana-1',
    pr: null,
    createdAt: at,
    updatedAt: at,
    history: [{ at, status: 'doing', by: 'auto', note: 'começou' }],
    sessions: [{ id: 'sess-1', role: 'work', staffId: 'ana-1', engine: opts.workEngine ?? primary, at }],
    delivery: DELIVERY,
    checkpoint: { sha: 'abc1234def5678', at: DELIVERY.at },
    rejections: [REJECTION],
    ...t,
  }));
  const file = path.join(dir, '.myco', 'tasks.json');
  await fs.writeFile(file, JSON.stringify(full));
  const ana = { id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false, engine: primary, model: 'modelo-pri' } as unknown as StaffProfile;
  const lost = opts.lost ?? new Set<string>();
  const sent: unknown[][] = []; // conversa nova (deps.send)
  const sentTo: unknown[][] = []; // conversa que já existe (deps.sendTo)
  const overrides: Array<[string, unknown]> = [];
  const stopped: string[] = [];
  const checked: string[] = [];
  let n = 0;
  const svc = new TaskService({
    projectPath: async (id) => (id === 'p' ? dir : null),
    projectIds: async () => ['p'],
    readProfile: async (_p, id) => (id === 'ana-1' ? ana : null),
    apiUrl: 'http://127.0.0.1:4848',
    send: async (...args: unknown[]) => {
      sent.push(args);
      const err = opts.sendError?.();
      if (err) throw err;
      return `sess-novo-${++n}`;
    },
    sendTo: async (...args: unknown[]) => {
      sentTo.push(args);
      return String(args[1]);
    },
    branchFor: async () => 'myco/ana-1',
    setOverride: (sid, override) => overrides.push([sid, override]),
    stopSession: (sid) => stopped.push(sid),
    cancelContinue: async () => null,
    isSessionWorking: () => opts.working ?? false,
    isWorking: () => false,
    ...(opts.stop && { engineStop: () => opts.stop!.current, holdEngine: () => {} }),
    ...(!opts.noCheck && {
      sessionLost: async (sid: string, engine: Engine) => {
        checked.push(`${sid}:${engine}`);
        return lost.has(sid);
      },
    }),
    snapshot: async (_p, sid) => ({ sessionId: sid, history: [request, { kind: 'user', id: 'u2', text: 'use CSV, não XLSX', at: iso(NOW) }, { kind: 'assistant', id: 'a1', text: 'parei no exportador', at: iso(NOW) }], live: null }) as unknown as ChatSnapshot,
    log: () => {},
  });
  const list = async () => (await svc.list('p'))!;
  const task = async (id = tasks[0]!.id) => (await list()).find((t) => t.id === id)!;
  const patch = async (id: string, change: Partial<Task>) => {
    const all = JSON.parse(await fs.readFile(file, 'utf8')) as Task[];
    await fs.writeFile(file, JSON.stringify(all.map((t) => (t.id === id ? { ...t, ...change } : t))));
  };
  return { svc, sent, sentTo, overrides, stopped, checked, lost, list, task, patch, primary };
}

const held = (text: string, extra: Partial<HeldMessage> = {}): HeldMessage => ({ id: 'h1', at: iso(NOW), text, reason: 'espera', ...extra });
const LOST_NOTE = /^conversa anterior perdida: aberta nova/;

describe('conversa de trabalho perdida: o ajuste guardado vai numa conversa nova com o contexto do card', () => {
  for (const engine of ['claude', 'codex'] as const) {
    it(`${LABEL[engine]}: abre conversa nova (sem override), com o pedido, o critério, o plano, a entrega, o motivo de volta, o branch e o commit; o card segue e o histórico registra a troca`, async () => {
      const c = await club(`ajuste-${engine}`, [{ id: 't', held: [held('mude o nome do arquivo')] }], { engine, lost: new Set(['sess-1']) });
      await c.svc.kickStaff('p', 'ana-1');
      expect(c.sent).toHaveLength(1);
      const args = c.sent[0]!;
      // Contrato de deps.send: 0 a 3 (projeto, funcionário, texto, força), 4 a 7 vazios, 8 a decisão de provas do card (ver sendTaskConversation).
      expect(args).toHaveLength(9);
      expect(args[4]).toBeUndefined(); // sem override: a conversa nova é o motor da ficha
      expect(args[8]).toBe(true);
      expect(args[1]).toBe('ana-1');
      expect(args[3]).toBe(false);
      const text = String(args[2]);
      expect(text).toContain('Você é o substituto desta tarefa');
      expect(text).toContain(`A conversa anterior desta tarefa se perdeu: o motor ${LABEL[engine]} não encontrou mais o histórico dela`);
      expect(text).toContain(`em conversa nova, no motor ${LABEL[engine]} (modelo modelo-pri)`);
      expect(text).toContain('exportar em CSV');
      expect(text).toContain('Critério de aceite: o CSV abre no Excel');
      expect(text).toContain('Plano: 1) exportador 2) botão');
      expect(text).toContain('Exportei o CSV; faltou o teste de borda.');
      expect(text).toContain('R1 export.ts:12: escapa mal as aspas');
      expect(text).toContain('Branch: myco/ana-1');
      expect(text).toContain('Commit da entrega: abc1234def5678');
      expect(text).toContain('use CSV, não XLSX');
      expect(text).toContain('parei no exportador');
      expect(text.endsWith('## Retomada: o que chegou agora\n\nmude o nome do arquivo')).toBe(true);
      // O ajuste NÃO foi também para a conversa que não existe.
      expect(c.sentTo).toHaveLength(0);
      const t = await c.task();
      expect(t.sessionId).toBe('sess-novo-1');
      expect(t.status).toBe('doing');
      expect(t.held).toEqual([]);
      expect(t.sessions).toContainEqual(expect.objectContaining({ id: 'sess-novo-1', role: 'work', staffId: 'ana-1', engine }));
      expect(t.sessions).toContainEqual(expect.objectContaining({ id: 'sess-1' }));
      // O histórico do card diz que a conversa foi trocada.
      expect(t.history.map((h) => h.note).filter((n) => n && LOST_NOTE.test(n))).toHaveLength(1);
      expect(t.history.map((h) => h.note)).toContain('conversa anterior perdida: aberta nova, com o contexto do card');
      expect(c.stopped).toEqual(['sess-1']);
    });
  }

  it('a conversa existe: o ajuste vai para ela, como sempre (nenhuma conversa nova, nenhuma nota)', async () => {
    const c = await club('existe', [{ id: 't', held: [held('mude o nome do arquivo')] }], { lost: new Set() });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(0);
    expect(c.sentTo).toHaveLength(1);
    expect(c.sentTo[0]![1]).toBe('sess-1');
    const t = await c.task();
    expect(t.sessionId).toBe('sess-1');
    expect(t.history.map((h) => h.note).join('|')).not.toContain('perdida');
    expect(c.stopped).toEqual([]);
  });

  it('sem a dependência (o servidor de antes) ou com a conversa num turno: nada é conferido e nada muda', async () => {
    const a = await club('sem-dep', [{ id: 't', held: [held('x')] }], { noCheck: true, lost: new Set(['sess-1']) });
    await a.svc.kickStaff('p', 'ana-1');
    expect(a.sent).toHaveLength(0);
    expect(a.sentTo).toHaveLength(1);
    const b = await club('turno', [{ id: 't', held: [held('x')] }], { working: true, lost: new Set(['sess-1']) });
    await b.svc.kickStaff('p', 'ana-1');
    expect(b.sent).toHaveLength(0);
    expect(b.checked).toEqual([]);
    expect(b.sentTo).toHaveLength(1);
  });

  it('erro ao conferir a sessão: vale como existente (a retomada segue na conversa de sempre)', async () => {
    const c = await club('erro-conferir', [{ id: 't', held: [held('x')] }]);
    const broken = new TaskService({
      projectPath: async () => path.join(root, 'erro-conferir'),
      projectIds: async () => ['p'],
      readProfile: async () => ({ id: 'ana-1', name: 'Ana', autonomy: 'acceptEdits', worktree: false } as unknown as StaffProfile),
      send: async () => 'x',
      sendTo: async (...args: unknown[]) => String(c.sentTo.push(args)),
      branchFor: async () => 'main',
      sessionLost: async () => {
        throw new Error('disco ocupado');
      },
    });
    await broken.kickStaff('p', 'ana-1');
    expect(c.sentTo).toHaveLength(1);
    expect(c.sent).toHaveLength(0);
  });

  it('imagem do ajuste não vai a uma conversa nova (abre só com texto): a mensagem vai sem ela, com o aviso', async () => {
    const c = await club('imagem', [{ id: 't', held: [held('olhe isto', { images: ['data:image/png;base64,AAAA'] })] }], { lost: new Set(['sess-1']) });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(1);
    expect(String(c.sent[0]![2])).toContain('A mensagem tinha 1 imagem(ns) que não dá para levar a uma conversa nova');
    expect(c.sentTo).toHaveLength(0);
  });

  it('a conversa nova não abre: o ajuste segue na antiga (erro como antes) e o histórico diz por quê, uma vez só', async () => {
    const c = await club('falha', [{ id: 't', held: [held('a')] }], { lost: new Set(['sess-1']), sendError: () => new Error('motor indisponível') });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(1);
    expect(c.sentTo).toHaveLength(1);
    expect(c.sentTo[0]![1]).toBe('sess-1');
    const t = await c.task();
    expect(t.sessionId).toBe('sess-1');
    expect(t.history.map((h) => h.note).filter((n) => n?.includes('a nova não abriu (motor indisponível)'))).toHaveLength(1);
    expect(c.stopped).toEqual([]);
  });

  it('servidor reiniciando (ChatClosingError): segue para a antiga, sem nota de falha', async () => {
    const c = await club('fechando', [{ id: 't', held: [held('a')] }], { lost: new Set(['sess-1']), sendError: () => new ChatClosingError() });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sentTo).toHaveLength(1);
    expect((await c.task()).history.map((h) => h.note).join('|')).not.toContain('não abriu');
  });

  it('tarefa no motor secundário (troca por limite) com a conversa perdida: a nova abre no mesmo secundário, com o override, e a troca segue valendo', async () => {
    const fallback = { engine: 'codex' as const, model: 'modelo-sec', from: 'claude' as const, at: NOW - 30 * MIN, fromSession: 'sess-velha', reason: 'limit-mid' as const };
    const c = await club('secundario', [{ id: 't', fallback, sessions: [{ id: 'sess-1', role: 'work', staffId: 'ana-1', engine: 'codex', at: iso(NOW - 30 * MIN) }], held: [held('x')] }], { lost: new Set(['sess-1']) });
    // O principal segue no limite: a volta ao principal não é o que acontece aqui (nenhuma leitura de limite no fake).
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]![4]).toEqual({ engine: 'codex', model: 'modelo-sec' });
    expect(String(c.sent[0]![2])).toContain('o motor Codex não encontrou mais o histórico dela');
    expect(c.overrides).toEqual([['sess-novo-1', { engine: 'codex', model: 'modelo-sec' }]]);
    const t = await c.task();
    expect(t.sessionId).toBe('sess-novo-1');
    expect(t.fallback).toMatchObject({ engine: 'codex', fromSession: 'sess-velha' });
    expect(t.sessions).toContainEqual(expect.objectContaining({ id: 'sess-novo-1', engine: 'codex' }));
  });
});

describe('conversa de trabalho perdida: os outros pontos de retomada', () => {
  it('fila ("a fazer" com conversa): a vez dele abre a conversa nova e o card segue em "fazendo"', async () => {
    const c = await club('fila', [{ id: 't', status: 'todo', queuedAt: iso(NOW - MIN) }], { lost: new Set(['sess-1']) });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(1);
    expect(String(c.sent[0]![2])).toContain('se perdeu');
    expect(String(c.sent[0]![2]).endsWith('retome-a de onde parou (o que já foi feito vale).')).toBe(true);
    expect(c.sentTo).toHaveLength(0);
    const t = await c.task();
    expect(t).toMatchObject({ status: 'doing', sessionId: 'sess-novo-1', queuedAt: null });
    expect(t.history.map((h) => h.note)).toEqual(expect.arrayContaining([expect.stringMatching(LOST_NOTE), expect.stringMatching(/retomada na fila, em conversa nova \(a anterior se perdeu\)/)]));
  });

  it('fila com a conversa existente: retoma nela, como hoje', async () => {
    const c = await club('fila-existe', [{ id: 't', status: 'todo', queuedAt: iso(NOW - MIN) }]);
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(0);
    expect(c.sentTo).toHaveLength(1);
    expect(c.sentTo[0]![1]).toBe('sess-1');
    expect(await c.task()).toMatchObject({ status: 'doing', sessionId: 'sess-1' });
  });

  it('órfã (a conversa parou no meio do turno e some do motor): a retomada vai numa conversa nova', async () => {
    const c = await club('orfa', [{ id: 't', status: 'doing', updatedAt: iso(NOW - 10 * MIN) }], { lost: new Set(['sess-1']) });
    await c.svc.tick(new Date(NOW));
    expect(c.sent).toHaveLength(1);
    expect(String(c.sent[0]![2]).endsWith(RESUME_TEXT)).toBe(true);
    expect(c.sentTo).toHaveLength(0);
    expect((await c.task()).sessionId).toBe('sess-novo-1');
  });

  it('resume do reinício (`resumeOnPrimary`): conversa perdida vai numa conversa nova (true: a antiga não é retomada); a que existe, não (false)', async () => {
    const c = await club('reinicio', [{ id: 't' }], { lost: new Set(['sess-1']) });
    expect(await c.svc.resumeOnPrimary('p', 'sess-1', 'O servidor reiniciou: retome.')).toBe(true);
    expect(c.sent).toHaveLength(1);
    expect(String(c.sent[0]![2]).endsWith('O servidor reiniciou: retome.')).toBe(true);
    expect((await c.task()).sessionId).toBe('sess-novo-1');
    const d = await club('reinicio-existe', [{ id: 't' }]);
    expect(await d.svc.resumeOnPrimary('p', 'sess-1', 'O servidor reiniciou: retome.')).toBe(false);
    expect(d.sent).toHaveLength(0);
  });
});

describe('a ficha trocou de motor com a conversa de trabalho aberta: a tarefa abre conversa nova no motor atual', () => {
  for (const [from, to] of [['codex', 'claude'], ['claude', 'codex']] as const) {
    it(`conversa do ${LABEL[from]} com a ficha no ${LABEL[to]}: o ajuste vai numa conversa nova no ${LABEL[to]}; a antiga não recebe nada e para; o histórico registra a troca e o motivo`, async () => {
      const c = await club(`troca-${from}-${to}`, [{ id: 't', held: [held('mude o nome do arquivo')] }], { engine: to, workEngine: from });
      await c.svc.kickStaff('p', 'ana-1');
      expect(c.sent).toHaveLength(1);
      expect(c.sentTo).toHaveLength(0);
      const t = await c.task();
      expect(t.sessionId).toBe('sess-novo-1');
      expect(t.sessions).toContainEqual(expect.objectContaining({ id: 'sess-novo-1', role: 'work', staffId: 'ana-1', engine: to }));
      expect(t.history.map((h) => h.note)).toContain(`a ficha trocou de motor (${LABEL[from]} → ${LABEL[to]}): a sessão sess-1 não foi retomada; aberta sess-novo-1, com o contexto do card`);
      expect(c.stopped).toEqual(['sess-1']);
    });
  }

  it('conversa do motor da ficha: segue nela como sempre (nenhuma conversa nova, nenhuma nota de troca)', async () => {
    const c = await club('mesmo-motor', [{ id: 't', held: [held('x')] }], { engine: 'claude' });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(0);
    expect(c.sentTo).toHaveLength(1);
    expect((await c.task()).history.map((h) => h.note).join('|')).not.toContain('ficha trocou de motor');
  });

  it('conversa num turno: a troca espera o turno acabar (segue a conversa dela)', async () => {
    const c = await club('troca-turno', [{ id: 't', held: [held('x')] }], { engine: 'claude', workEngine: 'codex', working: true });
    await c.svc.kickStaff('p', 'ana-1');
    expect(c.sent).toHaveLength(0);
    expect(c.sentTo).toHaveLength(1);
  });

  it('o aviso do turno com erro não manda retomar numa conversa de outro motor: manda devolver a tarefa para "A fazer"', async () => {
    const ana = { id: 'ana-1', name: 'Ana', engine: 'claude' } as unknown as StaffProfile;
    const stop = { since: iso(NOW), why: 'error', engine: 'codex', error: 'sem detalhe' };
    type Writer = { engineStopText(p: string, t: Task, s: unknown, worker: StaffProfile | null, manager: StaffProfile): string };
    const troca = await club('aviso-troca', [{ id: 't' }], { engine: 'claude', workEngine: 'codex' });
    const text = (troca.svc as unknown as Writer).engineStopText('p', await troca.task(), stop, ana, ana);
    expect(text).toContain('peça ao dono para mover a tarefa para “A fazer” no quadro: abre conversa nova no Claude');
    expect(text).not.toContain('chat/send');
    const mesmo = await club('aviso-mesmo', [{ id: 't' }], { engine: 'codex', workEngine: 'codex' });
    const same = (mesmo.svc as unknown as Writer).engineStopText('p', await mesmo.task(), { ...stop, engine: 'codex' }, { ...ana, engine: 'codex' } as StaffProfile, ana);
    expect(same).toContain('chat/send');
    expect(same).not.toContain('peça ao dono para mover');
  });
});

describe('turno que terminou em erro: conversa perdida pelo erro', () => {
  const blind = (engine: Engine = 'claude'): Extract<TurnCapHit, { kind: 'engine' }> => ({ kind: 'engine', why: 'error', engine, error: 'sem detalhe' });

  it('o motor diz que a sessão não existe: a tarefa não vai para Aguardar, abre a conversa nova e segue', async () => {
    const stop = { current: { kind: 'engine', why: 'error', engine: 'claude', error: 'No conversation found with session ID: 20a28a82' } as Extract<TurnCapHit, { kind: 'engine' }> };
    const c = await club('motor-diz', [{ id: 't' }], { stop });
    await c.svc.onTurnDone('sess-1');
    expect(c.sent).toHaveLength(1);
    const text = String(c.sent[0]![2]);
    expect(text).toContain('se perdeu');
    expect(text).toContain('terminou o turno com erro (No conversation found with session ID: 20a28a82)');
    const t = await c.task();
    expect(t).toMatchObject({ status: 'doing', sessionId: 'sess-novo-1' });
    expect(t.engineStop).toBeUndefined();
    expect(t.history.map((h) => h.note).find((n) => n && LOST_NOTE.test(n))).toContain('o motor não achou a sessão');
  });

  for (const engine of ['claude', 'codex'] as const) {
    it(`${LABEL[engine]}: "erro sem detalhe" com o histórico sumido: a conversa nova abre já no 1º erro, o card segue em "fazendo" e a nota diz que o histórico não foi encontrado`, async () => {
      const stop = { current: blind(engine) };
      const c = await club(`sem-hist-${engine}`, [{ id: 't' }], { stop, engine, lost: new Set(['sess-1']) });
      await c.svc.onTurnDone('sess-1');
      expect(c.sent).toHaveLength(1);
      expect(String(c.sent[0]![2])).toContain('perdeu o histórico no motor');
      // O mesmo erro chegando de novo (aviso repetido) não abre outra conversa.
      await c.svc.onTurnDone('sess-1');
      expect(c.sent).toHaveLength(1);
      const t = await c.task();
      expect(t).toMatchObject({ status: 'doing', sessionId: 'sess-novo-1' });
      expect(t.engineStop).toBeUndefined();
      expect(t.history.map((h) => h.note).find((n) => n && LOST_NOTE.test(n))).toContain('histórico não encontrado no motor');
    });

    it(`${LABEL[engine]}: "erro sem detalhe" com histórico: o 1º vai para Aguardar como antes; o 2º, com o card em Aguardar por esse erro, abre a conversa nova e não para de novo`, async () => {
      const stop = { current: blind(engine) };
      const c = await club(`sem-detalhe-${engine}`, [{ id: 't' }], { stop, engine });
      await c.svc.onTurnDone('sess-1');
      expect(c.sent).toHaveLength(0);
      expect(await c.task()).toMatchObject({ status: 'waiting', sessionId: 'sess-1', engineStop: { error: 'sem detalhe' } });
      // A conversa termina de novo com outro erro (turno novo, outro objeto de erro), sem o card voltar a "fazendo" à mão.
      stop.current = blind(engine);
      await c.svc.onTurnDone('sess-1');
      expect(c.sent).toHaveLength(1);
      expect(String(c.sent[0]![2])).toContain('se perdeu');
      const t = await c.task();
      expect(t).toMatchObject({ status: 'doing', sessionId: 'sess-novo-1' });
      expect(t.engineStop).toBeUndefined();
      expect(t.history.map((h) => h.note).find((n) => n && LOST_NOTE.test(n))).toContain('o erro sem detalhe se repetiu na mesma conversa');
    });
  }

  it('card parado por erro do motor, com outra tarefa dele já em fazendo: a conversa nova não o leva a fazendo; ele entra na fila (a fazer), com a conversa nova registrada', async () => {
    const stop = { current: blind() };
    const c = await club('dois-cards', [{ id: 't' }, { id: 'outra', sessionId: 'sess-2' }], { stop });
    await c.svc.onTurnDone('sess-1');
    expect(await c.task()).toMatchObject({ status: 'waiting', engineStop: { error: 'sem detalhe' } });
    stop.current = blind();
    await c.svc.onTurnDone('sess-1');
    expect(c.sent).toHaveLength(1);
    const t = await c.task();
    expect(t).toMatchObject({ status: 'todo', sessionId: 'sess-novo-1' });
    expect(t.engineStop).toBeUndefined();
    expect(t.queuedAt).toBeTruthy();
    expect(t.history.map((h) => h.note).some((n) => n?.includes('já trabalha em outra tarefa: entrou na fila'))).toBe(true);
    expect(await c.task('outra')).toMatchObject({ status: 'doing', sessionId: 'sess-2' });
  });

  for (const engine of ['claude', 'codex'] as const) {
    it(`${LABEL[engine]}: aviso repetido do mesmo erro "sem detalhe" (sem turno novo) com histórico: não troca a conversa, o card segue em Aguardar`, async () => {
      const stop = { current: blind(engine) };
      const c = await club(`aviso-repetido-${engine}`, [{ id: 't' }], { stop, engine });
      await c.svc.onTurnDone('sess-1');
      await c.svc.onTurnDone('sess-1');
      expect(c.sent).toHaveLength(0);
      expect(await c.task()).toMatchObject({ status: 'waiting', sessionId: 'sess-1', engineStop: { error: 'sem detalhe' } });
    });
  }

  it('a conversa nova que também erra sem detalhe não abre outra em laço: vai para Aguardar, com a nota', async () => {
    const stop = { current: { ...blind(), error: 'No conversation found with session ID: x' } };
    const c = await club('laco', [{ id: 't' }], { stop });
    await c.svc.onTurnDone('sess-1');
    expect(c.sent).toHaveLength(1);
    stop.current = blind();
    await c.svc.onTurnDone('sess-novo-1');
    await c.patch('t', { status: 'doing', engineStop: undefined, waitReason: null });
    stop.current = blind();
    await c.svc.onTurnDone('sess-novo-1');
    expect(c.sent).toHaveLength(1);
    const t = await c.task();
    expect(t).toMatchObject({ status: 'waiting', sessionId: 'sess-novo-1' });
    expect(t.history.map((h) => h.note).some((n) => n?.includes('sem outra troca, segue em Aguardar'))).toBe(true);
  });

  it('histórico sumido e a conversa nova também erra: não abre outra; o card vai a Aguardar com a nota', async () => {
    const stop = { current: blind() };
    const c = await club('laco-sumido', [{ id: 't' }], { stop, lost: new Set(['sess-1']) });
    await c.svc.onTurnDone('sess-1');
    expect(c.sent).toHaveLength(1);
    stop.current = blind();
    await c.svc.onTurnDone('sess-novo-1');
    expect(c.sent).toHaveLength(1);
    expect(await c.task()).toMatchObject({ status: 'waiting', sessionId: 'sess-novo-1', engineStop: { error: 'sem detalhe' } });
  });

  it('erro de login e erro comum (não é sem detalhe nem sessão inexistente): vai para Aguardar, sem conversa nova', async () => {
    const stop = { current: { kind: 'engine', why: 'auth', engine: 'claude', error: 'Not logged in' } as Extract<TurnCapHit, { kind: 'engine' }> };
    const c = await club('auth', [{ id: 't' }], { stop });
    await c.svc.onTurnDone('sess-1');
    stop.current = { kind: 'engine', why: 'error', engine: 'claude', error: 'prompt is too long' };
    await c.patch('t', { status: 'doing', engineStop: undefined, waitReason: null });
    await c.svc.onTurnDone('sess-1');
    expect(c.sent).toHaveLength(0);
    expect((await c.task()).status).toBe('waiting');
  });
});

describe('o handoff da conversa perdida', () => {
  it('buildHandoff com `lost`: o aviso diz que o histórico sumiu (não que o motor bateu no limite) e o estado do card vem em blocos; o vazio não entra', () => {
    const text = buildHandoff({
      task: { id: 't-1', title: 'Exportar CSV', description: 'exportar' },
      from: { engine: 'claude', reason: 'lost', resetsAt: null },
      to: { engine: 'claude', model: 'm' },
      card: [
        { title: 'Plano aprovado', text: 'Plano: 1) a 2) b' },
        { title: 'Última entrega', text: '' },
      ],
      userMessages: [],
      lastAssistantText: null,
      git: null,
      memoryPath: '.myco/staff/ana.memory.md',
    });
    expect(text).toContain('se perdeu: o motor Claude não encontrou mais o histórico dela');
    expect(text).not.toContain('bateu no limite');
    expect(text).toContain('## Plano aprovado');
    expect(text).toContain('Plano: 1) a 2) b');
    expect(text).not.toContain('## Última entrega');
  });
});
