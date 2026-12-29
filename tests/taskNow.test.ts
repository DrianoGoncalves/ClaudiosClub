import { promises as fs, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { dueMerges, holdsNoTurn } from '../server/mergeOrder';
import { AUTO_MERGE_MAX_TRIES, BACKGROUND_WAIT_MS } from '../server/retryPolicy';
import { NOW_PRIORITY, deriveNow, nowCtx, withNow, type NowInputs } from '../server/taskNow';
import { TaskService } from '../server/tasks';
import { AUTO_REVIEW_ROUNDS, TASK_NOW_CODES, type StaffProfile, type Task, type TaskNow } from '../shared/model';
import { removeTemp } from './support/tmp';

// t-5cbf1c: o estado "agora" de cada card (`Task.now`), derivado no servidor: código, desde, próximo, quem age, posição na fila. Tabela de casos por código; prioridade com 2+ esperas;
// fila da mescla igual à da varredura; espera sem hora confiável não inventa "desde"; custo (sem git, sem gravar no quadro, tarefa cancelada fora).

// Conta toda chamada de processo externo (git é um deles): a leitura do quadro com `now` não pode abrir nenhum.
const spawned = vi.hoisted(() => ({ n: 0 }));
vi.mock('node:child_process', async (orig) => {
  const m = await orig<typeof import('node:child_process')>();
  const wrap =
    <F extends (...a: never[]) => unknown>(f: F) =>
    (...a: Parameters<F>) => {
      spawned.n++;
      return f(...a);
    };
  const wrapped = { ...m, spawn: wrap(m.spawn), spawnSync: wrap(m.spawnSync), exec: wrap(m.exec), execFile: wrap(m.execFile), execFileSync: wrap(m.execFileSync), execSync: wrap(m.execSync), fork: wrap(m.fork) };
  return { ...wrapped, default: wrapped };
});

const AT = Date.parse('2026-12-17T12:00:00.000Z');
/** A hora `min` minutos depois (ou antes, negativo) de `AT`. */
const at = (min: number): string => new Date(AT + min * 60_000).toISOString();

let n = 0;
const card = (over: Partial<Task> = {}): Task =>
  ({ id: `t-${String(++n).padStart(6, '0')}`, title: 'Card', description: '', status: 'doing', staffId: 'ana', sessionId: 's-work', plan: null, branch: null, pr: null, createdAt: at(-600), updatedAt: at(-1), history: [], ...over }) as unknown as Task;
const hist = (...h: Array<[number, Task['status']]>): Task['history'] => h.map(([min, status]) => ({ at: at(min), status, by: 'auto' as const }));

const inputs = (tasks: Task[], over: Partial<NowInputs> = {}): NowInputs => ({ at: AT, tasks, deliveries: [], usage: new Map(), buildMark: null, ...over });
/** O `now` do card `t` no quadro `[t, ...others]`. */
const nowOf = (t: Task, others: Task[] = [], over: Partial<NowInputs> = {}): TaskNow | undefined => deriveNow(t, nowCtx(inputs([t, ...others], over)));

const DELIVERY = at(-60);
const reviewing = (over: Partial<Task> = {}): Task => card({ status: 'review', sessionId: 's-work', reviewerId: 'rev', delivery: { at: DELIVERY, summary: 's' }, history: hist([-50, 'review']), ...over });
const handoff = (over: Record<string, unknown> = {}) => ({ staffId: 'rev', sessionId: 's-rev', at: at(-45), ...over });
const approved = (over: Partial<Task> = {}): Task => reviewing({ review: handoff({ doneAt: at(-40), verdict: 'approved' }) as Task['review'], ...over });
const autoMerge = (over: Record<string, unknown> = {}): Task['autoMerge'] => ({ verdict: { sessionId: 's-rev', deliveryAt: DELIVERY }, sha: 'abc1234', by: 'Rui', since: at(-30), ...over }) as Task['autoMerge'];
const merged = (min: number) => ({ at: at(min), sha: 'abc1234', branch: 'myco/x', base: 'main' });

describe('o contrato: todo código tem lugar na prioridade, e só um', () => {
  it('NOW_PRIORITY é uma permutação de TASK_NOW_CODES', () => {
    expect([...NOW_PRIORITY].sort()).toEqual([...TASK_NOW_CODES].sort());
    expect(new Set(NOW_PRIORITY).size).toBe(NOW_PRIORITY.length);
  });

  it('todo código principal da lista aparece em pelo menos um caso da tabela (as marcas só em `also`)', () => {
    const seen = new Set(TABLE.map(([, , , code]) => code));
    const missing = TASK_NOW_CODES.filter((c) => c !== 'cancel-pending' && c !== 'cap-accepted' && !seen.has(c));
    expect(missing).toEqual([]);
  });
});

// [nome, card, os outros cards do quadro, o código esperado, o que mais vale, as entradas extras]
type Case = [string, () => Task, () => Task[], string, Partial<TaskNow>, Partial<NowInputs>?];
const none = (): Task[] => [];

const TABLE: Case[] = [
  // ---- Aguardar e gerais
  ['waiting: desde a entrada na coluna (histórico), nunca o updatedAt', () => card({ status: 'waiting', history: hist([-50, 'waiting']), updatedAt: at(-1) }), none, 'waiting', { actor: 'owner', since: at(-50), next: { event: 'owner-decision' } }],
  ['waiting sem histórico: sem hora confiável', () => card({ status: 'waiting', history: [], updatedAt: at(-1) }), none, 'waiting', { since: null }],
  ['impasse: quem pediu decide', () => card({ status: 'waiting', requestedBy: 'ger', history: hist([-5, 'waiting']), impasse: { at: at(-4), round: 1, why: 'repeated', reviewer: { staffId: 'rev', name: 'Rui' }, items: [] } }), none, 'impasse', { actor: 'manager', actorId: 'ger', since: at(-4) }],
  ['impasse de card do dono: o dono decide', () => card({ status: 'waiting', history: hist([-5, 'waiting']), impasse: { at: at(-4), round: 1, why: 'undecided', reviewer: { staffId: 'rev', name: 'Rui' }, items: [] } }), none, 'impasse', { actor: 'owner' }],
  ['engineStop', () => card({ status: 'waiting', requestedBy: 'ger', engineStop: { since: at(-9), why: 'auth', engine: 'claude', error: 'x' } }), none, 'engine-stop', { actor: 'manager', since: at(-9) }],
  ['waitCut', () => card({ status: 'waiting', waitCut: { at: at(-8) } }), none, 'wait-cut', { actor: 'owner', since: at(-8) }],
  ['blocked: a tarefa que segura, sem hora', () => card({ status: 'todo', blockedBy: ['t-b'] }), () => [card({ id: 't-b', status: 'doing', staffId: 'bia' })], 'blocked', { actor: 'system', since: null, next: { task: 't-b' } }],
  ['blocked-cancelled: o dono decide', () => card({ status: 'todo', blockedBy: ['t-b'] }), () => [card({ id: 't-b', status: 'cancelled' })], 'blocked-cancelled', { actor: 'owner', next: { task: 't-b' } }],
  ['blocked: a cancelada que o dono mandou esperar segue como espera comum', () => card({ status: 'todo', blockedBy: ['t-b'], ackCancelled: [{ id: 't-b', at: at(-3) }] }), () => [card({ id: 't-b', status: 'cancelled' })], 'blocked', { actor: 'system' }],
  ['blocked-merge: pronta, mas o código ainda está na worktree', () => card({ status: 'waiting', blockedBy: ['t-b'], history: hist([-5, 'waiting']) }), () => [card({ id: 't-b', status: 'done', codeAt: { where: 'worktree', branch: 'myco/b' }, checkpoint: { sha: 'abc', at: at(-9) } })], 'blocked-merge', { actor: 'owner', next: { task: 't-b' } }],
  ['paused: projeto pausado segura a partida', () => card({ status: 'todo', queuedAt: at(-20), projectPaused: { at: at(-15) } }), none, 'paused', { actor: 'owner', since: at(-15), next: { event: 'owner-resume' } }],
  ['paused: pausa de versão tem a hora de voltar', () => card({ status: 'todo', queuedAt: at(-20), projectPaused: { at: at(-15), mode: 'version', until: at(30) } }), none, 'paused', { next: { at: at(30) } }],
  ['usage-limit: o limite de consumo barra a cabeça da fila; sem hora do começo', () => card({ id: 't-q1', status: 'todo', queuedAt: at(-20) }), none, 'usage-limit', { actor: 'system', since: null, next: { at: at(120) } }, { usage: new Map([['ana', { taskId: 't-q1', resetsAt: at(120) }]]) }],
  ['fallback-blocked: espera o limite do motor baixar', () => card({ status: 'todo', queuedAt: at(-20), fallbackBlocked: { reason: 'other', detail: 'x', engine: 'codex', from: 'claude', since: at(-18), until: at(45) } }), none, 'fallback-blocked', { since: at(-18), next: { at: at(45) } }],
  ['fallback-blocked vencido não vale', () => card({ status: 'todo', queuedAt: at(-20), fallbackBlocked: { reason: 'other', detail: 'x', engine: 'codex', from: 'claude', since: at(-90), until: at(-1) } }), none, 'queued', {}],
  // ---- A fazer
  ['queued: posição 1 com o funcionário ocupado aponta o card dele', () => card({ id: 't-q1', status: 'todo', sessionId: null, queuedAt: at(-20) }), () => [card({ id: 't-busy', status: 'doing' })], 'queued', { actor: 'staff', actorId: 'ana', since: at(-20), position: 1, of: 1, next: { task: 't-busy' } }],
  ['queued: posição 1 e funcionário livre: a próxima rodada', () => card({ status: 'todo', sessionId: null, queuedAt: at(-20) }), none, 'queued', { position: 1, next: { event: 'next-tick' } }],
  ['resource-wait: o card que segura a vaga', () => card({ status: 'todo', sessionId: null, queuedAt: at(-20), resourceWait: { reason: 'cpu', since: at(-7), holder: 't-h' } }), none, 'resource-wait', { since: at(-7), next: { task: 't-h' } }],
  ['resource-wait sem holder: espera o recurso', () => card({ status: 'todo', sessionId: null, queuedAt: at(-20), resourceWait: { reason: 'cpu', since: at(-7) } }), none, 'resource-wait', { next: { event: 'resources' } }],
  ['start-retry: a hora da próxima tentativa', () => card({ status: 'todo', sessionId: null, queuedAt: at(-20), startRetry: { attempts: 1, firstAt: at(-6), nextAt: at(4) } }), none, 'start-retry', { since: at(-6), next: { at: at(4) } }],
  ['held: ajuste guardado com a hora da próxima tentativa', () => card({ status: 'todo', held: [{ id: 'h1', at: at(-12), text: 'x', reason: 'Bia está ocupada', nextAt: at(2) }] }), none, 'held', { actor: 'system', since: at(-12), next: { at: at(2) } }],
  ['held sem nextAt: espera o funcionário ficar livre', () => card({ status: 'todo', held: [{ id: 'h1', at: at(-12), text: 'x', reason: 'ocupado' }] }), none, 'held', { next: { event: 'staff-free' } }],
  ['merge-bounced: a mescla voltou ao responsável', () => card({ status: 'doing', held: [{ id: 'h1', at: at(-12), text: 'x', reason: 'conflito', mergeBounce: true }] }), none, 'merge-bounced', { actor: 'staff', since: at(-12) }],
  ['idle: tirada da fila pelo dono', () => card({ status: 'todo', sessionId: null, unqueued: true }), none, 'idle', { actor: 'owner', since: null }],
  ['idle: a varredura a põe na fila', () => card({ status: 'todo', sessionId: null }), none, 'idle', { actor: 'system', next: { event: 'next-tick' } }],
  // ---- Fazendo e planejando
  ['planning', () => card({ status: 'planning', history: hist([-30, 'planning']) }), none, 'planning', { actor: 'staff', since: at(-30) }],
  ['plan-wait do gestor', () => card({ status: 'planning', requestedBy: 'ger', planWait: { since: at(-11), text: 'plano', to: 'manager' } }), none, 'plan-wait', { actor: 'manager', actorId: 'ger', since: at(-11), next: { event: 'manager-answer' } }],
  ['plan-wait decidido pela IA: o revisor', () => card({ status: 'planning', planWait: { since: at(-11), text: 'plano', to: 'owner', ai: { by: 'reviewer', staffId: 'rev', hash: 'h', since: at(-11) } } }), none, 'plan-wait', { actor: 'reviewer', actorId: 'rev', next: { event: 'review-verdict' } }],
  ['working: desde a entrada em Fazendo', () => card({ history: hist([-100, 'todo'], [-90, 'doing']) }), none, 'working', { actor: 'staff', actorId: 'ana', since: at(-90), next: null }],
  ['adjusting: rodada N de AUTO_REVIEW_ROUNDS, com as reaberturas', () => card({ delivery: { at: DELIVERY, summary: 's' }, reviewRounds: 2, capReopens: 1, rejections: [{ round: 2, at: at(-30), deliveryAt: DELIVERY, reviewer: { staffId: 'rev', name: 'Rui', sessionId: 's' }, block: 'ok', blockers: [] }] }), none, 'adjusting', { since: at(-30), round: { n: 2, max: AUTO_REVIEW_ROUNDS }, reopens: 1 }],
  ['question-pending: a próxima tentativa de levar ao gestor', () => card({ question: { id: 'q', source: 'text', status: 'open', askedAt: at(-9), pending: { attempts: 1, firstAt: at(-8), nextAt: at(1) } } }), none, 'question-pending', { actor: 'system', since: at(-8), next: { at: at(1) } }],
  ['question-open: com o gestor', () => card({ requestedBy: 'ger', question: { id: 'q', source: 'text', status: 'open', askedAt: at(-9), managerSession: 'm' } }), none, 'question-open', { actor: 'manager', actorId: 'ger', since: at(-9) }],
  ['question-open: dúvida sobre um 🔴 vai ao revisor', () => card({ question: { id: 'q', source: 'text', status: 'open', askedAt: at(-9), managerSession: 'm', to: 'reviewer', reviewerId: 'rev' } }), none, 'question-open', { actor: 'reviewer', actorId: 'rev' }],
  ['question-escalated: o dono', () => card({ question: { id: 'q', source: 'text', status: 'escalated', askedAt: at(-90), escalatedAt: at(-20) } }), none, 'question-escalated', { actor: 'owner', since: at(-20) }],
  ['contest: o revisor mantém ou retira cada 🔴', () => card({ contest: { round: 1, at: at(-6), items: [], reply: 'x', reviewer: { staffId: 'rev', name: 'Rui' } } }), none, 'contest', { actor: 'reviewer', actorId: 'rev', since: at(-6), next: { event: 'review-verdict' } }],
  ['permission-wait: o dono', () => card({ permissionWait: { tool: 'Bash', since: at(-3), stuck: false } }), none, 'permission-wait', { actor: 'owner', since: at(-3) }],
  ['retry: a hora da retomada automática, sem hora do começo', () => card({ retry: { attempt: 2, max: 3, at: at(1), kind: 'transient', error: 'sobrecarga' } }), none, 'retry', { actor: 'system', since: null, next: { at: at(1) }, round: { n: 2, max: 3 } }],
  ['background-wait: o prazo do segundo plano', () => card({ backgroundWait: { since: at(-5), ids: ['b'], label: 'npm test' } }), none, 'background-wait', { since: at(-5), next: { at: new Date(AT - 5 * 60_000 + BACKGROUND_WAIT_MS).toISOString() } }],
  ['awaiting-subtasks: a primeira subtarefa aberta', () => card({ id: 't-pai', awaitingSubtasks: { since: at(-4) } }), () => [card({ id: 't-filho', status: 'doing', parentTaskId: 't-pai', staffId: 'bia' })], 'awaiting-subtasks', { actor: 'system', since: at(-4), next: { task: 't-filho' } }],
  ['no-code: quem pediu decide', () => card({ requestedBy: 'ger', noCode: { since: at(-7), to: 'manager' } }), none, 'no-code', { actor: 'manager', actorId: 'ger', since: at(-7) }],
  ['no-code para o dono', () => card({ noCode: { since: at(-7), to: 'owner' } }), none, 'no-code', { actor: 'owner' }],
  // ---- Revisão
  ['delivering: a entrega em processamento', () => card({ id: 't-d', status: 'review', history: hist([-2, 'review']) }), none, 'delivering', { actor: 'system', since: at(-3) }, { deliveries: [{ taskId: 't-d', staffId: 'ana', phase: 'tests', since: at(-1), startedAt: at(-3) }] }],
  ['heavy-wait: a suíte espera a vez, com quem segura', () => card({ id: 't-d', status: 'review' }), none, 'heavy-wait', { actor: 'system', since: at(-1), holder: 'suíte de t-zzz', next: { event: 'heavy-queue' } }, { deliveries: [{ taskId: 't-d', staffId: 'ana', phase: 'heavy-wait', since: at(-1), startedAt: at(-3), holder: 'suíte de t-zzz' }] }],
  ['proof-wait: sem posição (a trava não é FIFO), com quantos esperam e quem segura', () => reviewing({ id: 't-p1', proofWait: { since: at(-9), deliveryAt: DELIVERY, kind: 'queue', reason: 'fila cheia', tries: 0, retry: { attempts: 1, firstAt: at(-9), nextAt: at(3) } } }), () => [reviewing({ id: 't-p2', proofWait: { since: at(-8), deliveryAt: DELIVERY, kind: 'queue', reason: 'fila cheia', tries: 0, retry: { attempts: 1, firstAt: at(-8), nextAt: at(4) } } }), reviewing({ id: 't-p3' })], 'proof-wait', { actor: 'system', since: at(-9), next: { at: at(3) }, waiting: 3, holder: 'suíte de t-zzz' }, { deliveries: [{ taskId: 't-p3', staffId: 'ana', phase: 'heavy-wait', since: at(-2), startedAt: at(-4), holder: 'suíte de t-zzz' }] }],
  ['proof-wait com hora inválida: sem hora, nunca inventada', () => reviewing({ proofWait: { since: 'lixo', deliveryAt: DELIVERY, kind: 'error', reason: 'x', tries: 1, retry: { attempts: 1, firstAt: at(-9), nextAt: at(3) } } }), none, 'proof-wait', { since: null }],
  ['reviewing: o revisor, desde o pedido', () => reviewing({ review: handoff() as Task['review'] }), none, 'reviewing', { actor: 'reviewer', actorId: 'rev', since: at(-45), next: { event: 'review-verdict' } }],
  ['reviewing: a revisão ainda sai (revisor marcado, nada aberto), desde a entrada em Revisão', () => reviewing({ history: hist([-5, 'review']) }), none, 'reviewing', { actor: 'reviewer', actorId: 'rev', since: at(-5) }],
  ['review-retry: a revisão automática não começou', () => reviewing({ reviewRetry: { attempts: 2, firstAt: at(-4), nextAt: at(2), deliveryAt: DELIVERY } }), none, 'review-retry', { actor: 'system', since: at(-4), next: { at: at(2) } }],
  ['review-lost: ninguém revisou há mais de 30 min', () => reviewing({ history: hist([-40, 'review']) }), none, 'review-lost', { actor: 'owner', since: at(-40), next: { event: 'owner-decision' } }],
  ['cap-wait: o limite de rodadas com quem pediu, e as reaberturas', () => reviewing({ requestedBy: 'ger', reviewRounds: 3, capReopens: 1, review: handoff({ doneAt: at(-40), verdict: 'rejected' }) as Task['review'], capWait: { since: at(-35), deliveryAt: DELIVERY, sha: null, to: 'manager', items: [] } }), none, 'cap-wait', { actor: 'manager', actorId: 'ger', since: at(-35), round: { n: 3, max: AUTO_REVIEW_ROUNDS }, reopens: 1 }],
  ['cap-wait do dono', () => reviewing({ reviewRounds: 3, review: handoff({ doneAt: at(-40), verdict: 'rejected' }) as Task['review'], capWait: { since: at(-35), deliveryAt: DELIVERY, sha: null, to: 'owner', items: [] } }), none, 'cap-wait', { actor: 'owner' }],
  ['owner-gate: aprovada, falta o dono', () => approved({ ownerGate: { deliveryAt: DELIVERY, since: at(-39), why: 'approved', by: 'Rui' } }), none, 'owner-gate', { actor: 'owner', since: at(-39), next: { event: 'owner-decision' } }],
  ['owner-gate: sem revisor, a revisão é do dono', () => reviewing({ reviewerId: null, history: hist([-12, 'review']) }), none, 'owner-gate', { actor: 'owner', since: at(-12) }],
  ['merge-queued: na vez, sem ninguém na frente', () => approved({ autoMerge: autoMerge() }), none, 'merge-queued', { actor: 'system', since: at(-30), position: 1, of: 1, next: { event: 'merge-turn' } }],
  ['merge-wait-card: espera o card do meio do caminho', () => approved({ autoMerge: autoMerge({ wait: { why: 'open-card', detail: 'x', since: at(-8) } }) }), none, 'merge-wait-card', { since: at(-8), next: { event: 'card-approved' } }],
  ['merge-wait-dirty: espera o principal limpo', () => approved({ autoMerge: autoMerge({ wait: { why: 'main-dirty', detail: 'x', since: at(-8) } }) }), none, 'merge-wait-dirty', { next: { event: 'main-clean' } }],
  ['merge-wait-red: espera o principal ficar verde', () => approved({ autoMerge: autoMerge({ wait: { why: 'main-red', detail: 'x', since: at(-8) } }) }), none, 'merge-wait-red', { next: { event: 'main-green' } }],
  ['merge-retry: nova tentativa com teto', () => approved({ autoMerge: autoMerge({ retry: { attempts: 2, firstAt: at(-9), nextAt: at(6) } }) }), none, 'merge-retry', { since: at(-9), next: { at: at(6) }, round: { n: 2, max: AUTO_MERGE_MAX_TRIES } }],
  ['merging: tocando o principal', () => approved({ autoMerge: autoMerge({ merging: at(-2) }) }), none, 'merging', { actor: 'system', since: at(-2), next: null }],
  ['merge-wait-machine: o `merging` espera a vez na fila da máquina, com quem segura (t-37668a)', () => approved({ id: 't-mw', autoMerge: autoMerge({ merging: at(-20) }) }), none, 'merge-wait-machine', { actor: 'system', since: at(-18), holder: 'testes de myco-card-t-zzz', next: { event: 'heavy-queue' } }, { mergeWaits: new Map([['t-mw', { since: at(-18), holder: 'testes de myco-card-t-zzz' }]]) }],
  ['merge-stopped: só o dono segue', () => approved({ autoMerge: autoMerge({ stopped: { detail: 'sem commit', at: at(-3) } }) }), none, 'merge-stopped', { actor: 'owner', since: at(-3), next: { event: 'owner-decision' } }],
  // ---- Finalizado
  ['done-unmerged: pronta, o código ainda está na worktree', () => card({ status: 'done', history: hist([-9, 'done']), codeAt: { where: 'worktree', branch: 'myco/x' }, checkpoint: { sha: 'abc', at: at(-20) } }), none, 'done-unmerged', { actor: 'owner', since: at(-9) }],
  ['merged-restart: mesclado depois do build no ar', () => card({ status: 'done', merged: merged(10) }), none, 'merged-restart', { actor: 'owner', since: at(10), next: { event: 'owner-restart' } }, { buildMark: AT }],
  ['live: mesclado e o build no ar é mais novo', () => card({ status: 'done', merged: merged(-10) }), none, 'live', { actor: 'system', since: at(-10), next: null }, { buildMark: AT }],
  ['done: em outro projeto não há "reiniciar"', () => card({ status: 'done', merged: merged(10) }), none, 'done', { since: at(10) }],
];

describe('o estado "agora" por código (tabela de casos)', () => {
  it.each(TABLE)('%s', (_name, make, others, code, expected, extra) => {
    const t = make();
    const now = nowOf(t, others(), extra);
    expect(now).toMatchObject({ code, ...expected });
    // O contrato é só código e referência: nenhum texto pronto.
    expect(JSON.stringify(now)).not.toMatch(/\s{2,}|detail|reason/);
  });
});

describe('espera sem hora confiável não inventa "desde"', () => {
  it('as esperas sem hora gravada saem com since null, mesmo com o updatedAt à mão', () => {
    const noClock: Array<[string, Task, Partial<NowInputs>?]> = [
      ['blocked', card({ status: 'todo', blockedBy: ['t-b'], updatedAt: at(-1) })],
      ['idle', card({ status: 'todo', updatedAt: at(-1) })],
      ['retry', card({ retry: { attempt: 1, max: 3, at: at(1), kind: 'unknown', error: 'x' }, updatedAt: at(-1) })],
      ['waiting', card({ status: 'waiting', updatedAt: at(-1) })],
    ];
    for (const [code, t] of noClock) {
      const others = code === 'blocked' ? [card({ id: 't-b', status: 'doing', staffId: 'bia' })] : [];
      const now = nowOf(t, others);
      expect(now?.code).toBe(code);
      expect(now?.since).toBeNull();
    }
  });

  it('nenhum since é o updatedAt: mudar o updatedAt não muda o since', () => {
    const base = card({ status: 'waiting', history: hist([-50, 'waiting']) });
    expect(nowOf({ ...base, updatedAt: at(-1) })!.since).toBe(at(-50));
    expect(nowOf({ ...base, updatedAt: at(-500) })!.since).toBe(at(-50));
  });
});

describe('prioridade com duas ou mais esperas ao mesmo tempo', () => {
  it('a decisão do dono vence o que está andando, e o resto vai em also pela prioridade', () => {
    const t = card({
      question: { id: 'q', source: 'text', status: 'escalated', askedAt: at(-90), escalatedAt: at(-20) },
      permissionWait: { tool: 'Bash', since: at(-3), stuck: false },
      held: [{ id: 'h', at: at(-12), text: 'x', reason: 'r' }],
      history: hist([-90, 'doing']),
    });
    expect(nowOf(t)).toMatchObject({ code: 'question-escalated', actor: 'owner', also: ['permission-wait', 'held', 'working'] });
  });

  it('a espera que se resolve sozinha vence a fila: blocked antes de resource-wait antes de queued', () => {
    const t = card({ status: 'todo', sessionId: null, queuedAt: at(-20), blockedBy: ['t-b'], resourceWait: { reason: 'cpu', since: at(-7) } });
    expect(nowOf(t, [card({ id: 't-b', status: 'doing', staffId: 'bia' })])).toMatchObject({ code: 'blocked', also: ['resource-wait', 'queued'] });
  });

  it('projeto pausado vence a fila (nada começa pausado)', () => {
    const t = card({ status: 'todo', sessionId: null, queuedAt: at(-20), projectPaused: { at: at(-15) } });
    expect(nowOf(t)).toMatchObject({ code: 'paused', also: ['queued'] });
  });

  it('em revisão: o dono (owner-gate) vence as provas esperando, e estas vencem a revisão em curso', () => {
    const proofWait = { since: at(-9), deliveryAt: DELIVERY, kind: 'queue' as const, reason: 'x', tries: 0, retry: { attempts: 1, firstAt: at(-9), nextAt: at(3) } };
    const open = reviewing({ proofWait, review: handoff() as Task['review'] });
    expect(nowOf(open)).toMatchObject({ code: 'proof-wait', also: ['reviewing'] });
    const gated = approved({ proofWait, ownerGate: { deliveryAt: DELIVERY, since: at(-39), why: 'approved' } });
    expect(nowOf(gated)).toMatchObject({ code: 'owner-gate', also: ['proof-wait'] });
  });

  it('mescla parada vence a espera por card e a vez', () => {
    const t = approved({ autoMerge: autoMerge({ stopped: { detail: 'x', at: at(-3) }, wait: { why: 'open-card', detail: 'x', since: at(-8) } }) });
    expect(nowOf(t)).toMatchObject({ code: 'merge-stopped' });
  });

  it('also guarda no máximo 3 esperas e sempre acrescenta as marcas (cancel-pending, cap-accepted)', () => {
    const t = card({
      status: 'todo',
      sessionId: null,
      queuedAt: at(-20),
      blockedBy: ['t-b'],
      projectPaused: { at: at(-15) },
      resourceWait: { reason: 'cpu', since: at(-7) },
      startRetry: { attempts: 1, firstAt: at(-6), nextAt: at(4) },
      held: [{ id: 'h', at: at(-12), text: 'x', reason: 'r' }],
      cancelRequest: { by: 'ger', reason: 'x', at: at(-1), status: 'pending' },
      delivery: { at: DELIVERY, summary: 's' },
      capAccepted: { at: at(-50), by: 'Ger', deliveryAt: DELIVERY, sha: null, justification: 'ok', items: [] },
    });
    const now = nowOf(t, [card({ id: 't-b', status: 'doing', staffId: 'bia' })])!;
    expect(now.code).toBe('paused');
    expect(now.also).toEqual(['blocked', 'resource-wait', 'start-retry', 'cancel-pending', 'cap-accepted']);
  });

  it('a marca sozinha nunca vira o código principal', () => {
    const now = nowOf(card({ cancelRequest: { by: 'ger', reason: 'x', at: at(-1), status: 'pending' }, history: hist([-9, 'doing']) }))!;
    expect(now.code).toBe('working');
    expect(now.also).toEqual(['cancel-pending']);
  });
});

describe('fila do funcionário (A fazer)', () => {
  it('a posição segue a ordem real da fila (queueRank antes de queuedAt) e cada card aponta o da frente', () => {
    const a = card({ id: 't-a', status: 'todo', sessionId: null, queuedAt: at(-30) });
    const b = card({ id: 't-b', status: 'todo', sessionId: null, queuedAt: at(-20), queueRank: 1 });
    const c = card({ id: 't-c', status: 'todo', sessionId: null, queuedAt: at(-10), queueRank: 2 });
    const busy = card({ id: 't-busy', status: 'doing' });
    const tasks = [a, b, c, busy];
    const at3 = (t: Task) => deriveNow(t, nowCtx(inputs(tasks)))!;
    expect(at3(b)).toMatchObject({ code: 'queued', position: 1, of: 3, next: { task: 't-busy' } });
    expect(at3(c)).toMatchObject({ position: 2, of: 3, next: { task: 't-b' } });
    expect(at3(a)).toMatchObject({ position: 3, of: 3, next: { task: 't-c' } });
  });

  it('a fila de cada funcionário é contada à parte', () => {
    const a = card({ id: 't-a', status: 'todo', sessionId: null, queuedAt: at(-30), staffId: 'ana' });
    const z = card({ id: 't-z', status: 'todo', sessionId: null, queuedAt: at(-30), staffId: 'zé' });
    expect(nowOf(a, [z])).toMatchObject({ position: 1, of: 1 });
    expect(nowOf(z, [a])).toMatchObject({ position: 1, of: 1 });
  });

  it('o limite de consumo vale só para a cabeça da fila; o resto segue na fila', () => {
    const a = card({ id: 't-a', status: 'todo', sessionId: null, queuedAt: at(-30) });
    const b = card({ id: 't-b', status: 'todo', sessionId: null, queuedAt: at(-20) });
    const over = { usage: new Map([['ana', { taskId: 't-a', resetsAt: null }]]) };
    expect(nowOf(a, [b], over)).toMatchObject({ code: 'usage-limit', next: { event: 'next-tick' } });
    expect(nowOf(b, [a], over)).toMatchObject({ code: 'queued', position: 2 });
  });
});

describe('fila da mescla: a posição é a da varredura', () => {
  const m = (id: string, sinceMin: number, over: Record<string, unknown> = {}): Task => approved({ id, autoMerge: autoMerge({ since: at(sinceMin), ...over }) });

  it('1 mesclando e 3 esperando a vez: posição 1..3 na ordem de autoMerge.since, e todos apontam quem mescla', () => {
    const mergingNow = m('t-m', -90, { merging: at(-5) });
    const late = m('t-c', -10);
    const early = m('t-a', -60);
    const mid = m('t-b', -30);
    const tasks = [mergingNow, late, early, mid];
    const c = nowCtx(inputs(tasks));
    expect(deriveNow(mergingNow, c)).toMatchObject({ code: 'merging', since: at(-5) });
    expect(deriveNow(early, c)).toMatchObject({ code: 'merge-queued', position: 1, of: 3, next: { task: 't-m' } });
    expect(deriveNow(mid, c)).toMatchObject({ position: 2, of: 3, next: { task: 't-m' } });
    expect(deriveNow(late, c)).toMatchObject({ position: 3, of: 3, next: { task: 't-m' } });
  });

  it('igual à ordem em que a varredura (`dueMerges`) enfileira, sem os que não ocupam a vez nem o que mescla', () => {
    const tasks = [
      m('t-1', -10),
      m('t-2', -50),
      m('t-3', -40, { wait: { why: 'main-dirty', detail: 'x', since: at(-8) } }),
      m('t-4', -70, { retry: { attempts: 2, firstAt: at(-9), nextAt: at(30) } }),
      m('t-5', -45),
      m('t-6', -45),
      m('t-7', -80, { merging: at(-1) }),
      m('t-8', -20, { stopped: { detail: 'x', at: at(-3) } }),
    ];
    const asked = tasks.filter((t) => t.autoMerge && !t.autoMerge.stopped);
    // O que a varredura enfileira (a lista que `sweepMerges` percorre), menos o que não usa a vez e o que já mescla.
    const real = dueMerges(asked, AT).filter((t) => !t.autoMerge!.merging && !holdsNoTurn(t.autoMerge!)).map((t) => t.id);
    expect(real).toEqual(['t-2', 't-5', 't-6', 't-1']);
    const c = nowCtx(inputs(tasks));
    const positions = tasks.map((t) => [t.id, deriveNow(t, c)!] as const).filter(([, now]) => now.code === 'merge-queued').sort((a, b) => a[1].position! - b[1].position!);
    expect(positions.map(([id]) => id)).toEqual(real);
    expect(positions.map(([, now]) => now.position)).toEqual([1, 2, 3, 4]);
    expect(positions.every(([, now]) => now.of === 4)).toBe(true);
    // Os que esperam outra coisa dizem isso, sem posição que prometa vez.
    expect(deriveNow(tasks[2]!, c)).toMatchObject({ code: 'merge-wait-dirty' });
    expect(deriveNow(tasks[2]!, c)!.position).toBeUndefined();
    expect(deriveNow(tasks[3]!, c)).toMatchObject({ code: 'merge-retry', next: { at: at(30) } });
    expect(deriveNow(tasks[7]!, c)).toMatchObject({ code: 'merge-stopped' });
  });

  it('sem ninguém mesclando: o primeiro espera a vez e o seguinte aponta o da frente', () => {
    const a = m('t-a', -60);
    const b = m('t-b', -30);
    const c = nowCtx(inputs([b, a]));
    expect(deriveNow(a, c)).toMatchObject({ position: 1, next: { event: 'merge-turn' } });
    expect(deriveNow(b, c)).toMatchObject({ position: 2, next: { task: 't-a' } });
  });

  it('empate de autoMerge.since: a ordem do quadro, como o sort estável da varredura', () => {
    const a = m('t-a', -30);
    const b = m('t-b', -30);
    const c = nowCtx(inputs([b, a]));
    expect(deriveNow(b, c)!.position).toBe(1);
    expect(deriveNow(a, c)!.position).toBe(2);
    expect(dueMerges([b, a], AT).map((t) => t.id)).toEqual(['t-b', 't-a']);
  });

  it('a varredura (`sweepMerges`) usa a mesma ordem: nenhum sort próprio por autoMerge.since', () => {
    const src = readFileSync(path.join(__dirname, '..', 'server', 'tasks.ts'), 'utf8');
    const sweep = src.slice(src.indexOf('private async sweepMerges'), src.indexOf('private async mergeOne'));
    expect(sweep).toContain('dueMerges(');
    expect(sweep).not.toMatch(/autoMerge!?\.since\.localeCompare/);
  });
});

describe('as etapas aprovadas pelo dono', () => {
  it('aguardando provas: sem position/of, com holder, quantos esperam e desde quando', () => {
    const t = reviewing({ proofWait: { since: at(-9), deliveryAt: DELIVERY, kind: 'queue', reason: 'fila', tries: 0, retry: { attempts: 1, firstAt: at(-9), nextAt: at(3) } } });
    const now = nowOf(t, [], { deliveries: [{ taskId: 't-outro', staffId: 'bia', phase: 'heavy-wait', since: at(-2), startedAt: at(-4), holder: 'suíte de t-zzz' }] })!;
    expect(now).toMatchObject({ code: 'proof-wait', since: at(-9), holder: 'suíte de t-zzz', waiting: 2 });
    expect('position' in now).toBe(false);
    expect('of' in now).toBe(false);
  });

  it('mesclado, falta reiniciar: o build no ar é anterior ao merged.at; depois do reinício vira "no ar"', () => {
    const t = card({ status: 'done', merged: merged(0) });
    expect(nowOf(t, [], { buildMark: AT - 60_000 })).toMatchObject({ code: 'merged-restart', actor: 'owner' });
    expect(nowOf(t, [], { buildMark: AT + 60_000 })).toMatchObject({ code: 'live' });
  });
});

describe('cancelada fica fora', () => {
  it('a cancelada não ganha `now` e sai como o mesmo objeto', () => {
    const dead = card({ status: 'cancelled', cancelledAt: at(-5) });
    const open = card({ history: hist([-9, 'doing']) });
    const out = withNow([dead, open], inputs([]));
    expect(out[0]).toBe(dead);
    expect(out[0]!.now).toBeUndefined();
    expect(out[1]!.now?.code).toBe('working');
  });

  it('a pronta arquivada (a tela a esconde) também não calcula, salvo a que espera o dono juntar o código', () => {
    const old = card({ status: 'done', archived: true, merged: merged(-9000) });
    expect(withNow([old], inputs([], { buildMark: AT }))[0]).toBe(old);
    const waiting = card({ status: 'done', archived: true, history: hist([-9000, 'done']), codeAt: { where: 'worktree', branch: 'myco/x' }, checkpoint: { sha: 'abc', at: at(-9100) } });
    expect(withNow([waiting], inputs([]))[0]!.now?.code).toBe('done-unmerged');
  });

  it('não altera o quadro lido (objeto novo com `now`, o original intacto e congelado)', () => {
    const t = Object.freeze(card({ history: hist([-9, 'doing']) })) as Task;
    const out = withNow([t], inputs([]));
    expect(out[0]).not.toBe(t);
    expect(t.now).toBeUndefined();
  });
});

// ---- Custo: sem git, sem gravar no quadro, a consulta de consumo guardada por 30 s.
describe('custo da leitura do quadro com `now`', () => {
  let root: string;
  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'myco-now-'));
  });
  afterAll(() => removeTemp(root));

  /** Um quadro de `closed` tarefas fechadas e `open` abertas (fila de 8 funcionários, em andamento, revisão com mescla, aguardando). */
  function board(closed: number, open: number): Task[] {
    const out: Task[] = [];
    for (let i = 0; i < closed; i++) out.push(card({ id: `t-c${i}`, status: i % 19 === 0 ? 'cancelled' : 'done', staffId: `x${i % 30}`, merged: i % 19 === 0 ? null : merged(-1000 - i), history: hist([-2000, 'done']), ...(i >= 100 && { archived: true }) }));
    for (let i = 0; i < open; i++) {
      const k = i % 5;
      if (k < 2) out.push(card({ id: `t-o${i}`, status: 'todo', sessionId: null, staffId: `s${i % 8}`, queuedAt: at(-500 + i) }));
      else if (k === 2) out.push(card({ id: `t-o${i}`, status: 'doing', staffId: `d${i}`, history: hist([-30, 'doing']) }));
      else if (k === 3) out.push(approved({ id: `t-o${i}`, staffId: `r${i}`, autoMerge: autoMerge({ since: at(-400 + i) }) }));
      else out.push(card({ id: `t-o${i}`, status: 'waiting', staffId: `w${i}`, history: hist([-20, 'waiting']) }));
    }
    return out;
  }

  const profile = (id: string) => ({ id, name: id, role: 'Back-end', autonomy: 'acceptEdits', worktree: false, engine: 'claude' }) as StaffProfile;
  function service(h: { stopHit: number; readProfile: number }) {
    return new TaskService({
      projectPath: async () => root,
      projectIds: async () => ['p'],
      readProfile: async (_p, id) => {
        h.readProfile++;
        return profile(id);
      },
      send: async () => 's',
      branchFor: async () => null,
      stopHit: async () => {
        h.stopHit++;
        return { kind: 'five_hour', percentUsed: 99, limit: 90, resetsAt: at(120) };
      },
    });
  }

  it('2.000 tarefas (100 abertas): sem processo externo, sem gravar, cancelada intacta, consumo consultado uma vez por funcionário e guardado', async () => {
    const tasks = board(1900, 100);
    const h = { stopHit: 0, readProfile: 0 };
    const svc = service(h);
    const read = () => svc.nowInputs('p', tasks);
    const spawnedBefore = spawned.n;

    const t0 = performance.now();
    const first = await read();
    const t1 = performance.now();
    const out = withNow(tasks, first);
    const t2 = performance.now();
    const again = await read();
    const t3 = performance.now();
    withNow(tasks, again);
    const t4 = performance.now();

    // Fechada fora: a cancelada e a pronta arquivada são o mesmo objeto (nada calculado); a pronta recente só compara datas.
    const untouched = tasks.filter((t) => t.status === 'cancelled' || t.archived);
    expect(untouched.length).toBeGreaterThan(1_700);
    for (const t of untouched) expect(out[tasks.indexOf(t)]).toBe(t);
    expect(out.filter((t) => t.status === 'done' && t.now).length).toBeGreaterThan(0);
    // Toda aberta ganhou `now`.
    const openOut = out.filter((t) => t.status !== 'done' && t.status !== 'cancelled');
    expect(openOut).toHaveLength(100);
    expect(openOut.every((t) => !!t.now)).toBe(true);
    // Consumo: 8 funcionários com fila e ninguém em andamento = 8 consultas, e a segunda leitura (dentro dos 30 s) não consulta de novo.
    expect(h.stopHit).toBe(8);
    expect(h.readProfile).toBe(8);
    expect(first.usage.size).toBe(8);
    expect(again.usage.size).toBe(8);
    // Nenhum git (nenhum processo externo) e nenhuma gravação: a pasta do projeto nem ganhou `.myco`.
    expect(spawned.n - spawnedBefore).toBe(0);
    await expect(fs.stat(path.join(root, '.myco'))).rejects.toThrow();

    console.log(`[custo now] 2000 tarefas / 100 abertas: nowInputs ${(t1 - t0).toFixed(1)} ms (1ª, 8 consultas de consumo) e ${(t3 - t2).toFixed(1)} ms (2ª, guardada); withNow ${(t2 - t1).toFixed(1)} ms e ${(t4 - t3).toFixed(1)} ms; stopHit ${h.stopHit}; processos externos ${spawned.n - spawnedBefore}`);
    expect(t2 - t1).toBeLessThan(2_000);
  });
});
