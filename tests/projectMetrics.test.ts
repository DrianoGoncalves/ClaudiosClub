import { describe, expect, it } from 'vitest';
import type { Rejection, SavingsReport, Task } from '../shared/model';
import { doneAt, metricsSince, projectMetrics, staffSavings } from '../client/src/projectMetrics';

// Agora fixo: 26/11/2026 às 15:00 (hora local). Datas dos testes são montadas em hora local para não depender do fuso.
const NOW = new Date(2026, 10, 26, 15, 0);
const at = (day: number, hour = 12) => new Date(2026, 10, day, hour).toISOString();

/** Tarefa mínima; arrays entram congelados para provar que nada é alterado. */
const task = (over: Partial<Task>): Task =>
  Object.freeze({
    id: 't',
    title: 'x',
    description: '',
    status: 'todo',
    staffId: null,
    sessionId: null,
    plan: null,
    branch: null,
    pr: null,
    createdAt: at(1),
    updatedAt: at(1),
    history: Object.freeze([]),
    ...over,
  }) as Task;

const hist = (...entries: Array<[Task['status'], string]>) =>
  Object.freeze(entries.map(([status, when]) => ({ at: when, status, by: 'you' as const }))) as Task['history'];

const done = (id: string, day: number, over: Partial<Task> = {}) =>
  task({ id, status: 'done', updatedAt: at(day), history: hist(['doing', at(day - 1)], ['done', at(day)]), ...over });

describe('metricsSince', () => {
  it('null = tudo', () => {
    expect(metricsSince(null, NOW)).toBeNull();
  });

  it('1 = meia-noite de hoje (hora local)', () => {
    expect(metricsSince(1, NOW)).toBe(new Date(2026, 10, 26).getTime());
  });

  it('7 = meia-noite de hoje − 6 dias', () => {
    expect(metricsSince(7, NOW)).toBe(new Date(2026, 10, 20).getTime());
  });

  it('a fronteira é meia-noite: 00:00 de hoje entra, 23:59 de ontem não', () => {
    const since = metricsSince(1, NOW)!;
    expect(Date.parse(at(26, 0))).toBeGreaterThanOrEqual(since);
    expect(Date.parse(new Date(2026, 10, 25, 23, 59).toISOString())).toBeLessThan(since);
  });
});

describe('doneAt', () => {
  it('usa o at da última entrada done do histórico', () => {
    const t = task({
      status: 'done',
      updatedAt: at(9),
      history: hist(['done', at(3)], ['review', at(4)], ['done', at(5)]),
    });
    expect(doneAt(t)).toBe(at(5));
  });

  it('sem entrada done (histórico cortado) e status done: cai no updatedAt', () => {
    const t = task({ status: 'done', updatedAt: at(7), history: hist(['doing', at(6)]) });
    expect(doneAt(t)).toBe(at(7));
  });

  it('nunca foi pronta: null', () => {
    const t = task({ status: 'review', updatedAt: at(7), history: hist(['doing', at(6)], ['review', at(7)]) });
    expect(doneAt(t)).toBeNull();
  });

  it('reaberta depois de pronta: mantém o at da entrega (última done do histórico)', () => {
    const t = task({ status: 'doing', updatedAt: at(8), history: hist(['done', at(6)], ['doing', at(8)]) });
    expect(doneAt(t)).toBe(at(6));
  });
});

describe('projectMetrics: entregas e acerto de primeira', () => {
  it('reprovada por reworkRounds ou por rejections não conta como primeira', () => {
    const tasks = [
      done('ok', 26),
      done('retrabalho', 26, { reworkRounds: 2 }),
      done('rejeitada', 26, { rejections: [{ round: 1 } as Rejection] }),
    ];
    const m = projectMetrics(tasks, null);
    expect(m.done).toBe(3);
    expect(m.firstPass).toBe(1);
    expect(m.accuracy).toBeCloseTo(1 / 3);
    expect(m.rework).toBe(2);
  });

  it('accuracy é null sem entrega no período', () => {
    const m = projectMetrics([task({ status: 'doing' })], null);
    expect(m.done).toBe(0);
    expect(m.accuracy).toBeNull();
  });

  it('filtra entregas pelo período (done de ontem fica fora de hoje)', () => {
    const tasks = [done('hoje', 26), done('ontem', 25)];
    const m = projectMetrics(tasks, metricsSince(1, NOW));
    expect(m.done).toBe(1);
  });

  it('abertas: conta sem filtro de período, só estados abertos', () => {
    const tasks = [
      task({ id: 'a', status: 'waiting' }),
      task({ id: 'b', status: 'todo' }),
      task({ id: 'c', status: 'planning' }),
      task({ id: 'd', status: 'doing' }),
      task({ id: 'e', status: 'review' }),
      done('f', 1),
      task({ id: 'g', status: 'cancelled', updatedAt: at(1) }),
    ];
    expect(projectMetrics(tasks, metricsSince(1, NOW)).open).toBe(5);
  });
});

describe('projectMetrics: canceladas', () => {
  it('conta canceladas no período (cancelledAt, com fallback no updatedAt)', () => {
    const tasks = [
      task({ id: 'hoje', status: 'cancelled', cancelledAt: at(26) }),
      task({ id: 'ontem', status: 'cancelled', cancelledAt: at(25) }),
      task({ id: 'sem-data', status: 'cancelled', updatedAt: at(26) }),
    ];
    expect(projectMetrics(tasks, metricsSince(1, NOW)).cancelled).toBe(2);
    expect(projectMetrics(tasks, null).cancelled).toBe(3);
  });
});

describe('projectMetrics: ranking de executores', () => {
  it('ordena por entregas desc e, no empate, por acerto desc; ignora staffId null', () => {
    const tasks = [
      // c: 3 entregas, 1 de primeira (33%)
      done('c1', 26, { staffId: 'c' }),
      done('c2', 26, { staffId: 'c', reworkRounds: 1 }),
      done('c3', 26, { staffId: 'c', reworkRounds: 1 }),
      // a: 2 entregas, 1 de primeira (50%)
      done('a1', 26, { staffId: 'a' }),
      done('a2', 26, { staffId: 'a', reworkRounds: 3 }),
      // b: 2 entregas, 2 de primeira (100%): vence a no empate
      done('b1', 26, { staffId: 'b' }),
      done('b2', 26, { staffId: 'b' }),
      // sem ficha: fica de fora
      done('nada', 26),
    ];
    const { executors } = projectMetrics(tasks, null);
    expect(executors.map((e) => e.staffId)).toEqual(['c', 'b', 'a']);
    expect(executors[0]).toEqual({ staffId: 'c', done: 3, firstPass: 1, accuracy: 1 / 3, rework: 2 });
    expect(executors[1]).toEqual({ staffId: 'b', done: 2, firstPass: 2, accuracy: 1, rework: 0 });
    expect(executors[2]).toEqual({ staffId: 'a', done: 2, firstPass: 1, accuracy: 0.5, rework: 3 });
  });
});

describe('projectMetrics: revisores', () => {
  it('conta pares únicos (tarefa, revisor) de sessões de revisão no período', () => {
    const sess = (id: string, role: 'work' | 'review' | 'question', staffId: string | null, when: string) => ({
      id,
      role,
      staffId,
      engine: 'claude' as const,
      at: when,
    });
    const tasks = [
      task({
        id: 'T1',
        status: 'review',
        sessions: [
          sess('s1', 'review', 'r1', at(26, 9)),
          sess('s2', 'review', 'r1', at(26, 10)), // mesmo par (T1, r1): não soma de novo
          sess('s3', 'review', 'r2', at(26, 11)),
          sess('s4', 'work', 'r1', at(26, 12)), // trabalho não conta
          sess('s5', 'review', 'r1', at(25, 9)), // fora do período
        ],
      }),
      task({
        id: 'T2',
        status: 'done',
        updatedAt: at(26),
        sessions: [sess('s6', 'review', 'r1', at(26, 13)), sess('s7', 'review', null, at(26, 13))],
      }),
    ];
    const { reviewers } = projectMetrics(tasks, metricsSince(1, NOW));
    expect(reviewers).toEqual([
      { staffId: 'r1', reviews: 2 },
      { staffId: 'r2', reviews: 1 },
    ]);
  });
});

describe('staffSavings', () => {
  const report = Object.freeze({
    since: null,
    scanning: false,
    sessions: Object.freeze([
      { projectId: 'p', sessionId: 's1', usd: 2, executorUsd: 1, asPlannerUsd: 5, discardedUsd: 0, runs: 2 },
      { projectId: 'p', sessionId: 's2', usd: 1, executorUsd: 1, asPlannerUsd: null, discardedUsd: 0, runs: 1 },
      { projectId: 'p', sessionId: 's3', usd: 4, executorUsd: 0, asPlannerUsd: 4, discardedUsd: 0, runs: 0 },
    ]),
  }) as SavingsReport;

  it('asPlannerUsd null não entra em savedUsd/baseUsd; quem tem runs > 0 aparece', () => {
    const rows = staffSavings([{ staffId: 'a', sessionIds: ['s2'] }], report);
    expect(rows).toEqual([{ staffId: 'a', savedUsd: 0, baseUsd: 0, savedPct: null, runs: 1 }]);
  });

  it('runs 0 fica fora da lista', () => {
    const rows = staffSavings([{ staffId: 'd', sessionIds: ['s3'] }], report);
    expect(rows).toEqual([]);
  });

  it('sessão em dois funcionários conta só para o último; ordena por economia desc', () => {
    const team = [
      { staffId: 'a', sessionIds: ['s1', 's2'] },
      { staffId: 'b', sessionIds: ['s1'] }, // s1 fica com b
      { staffId: 'c', sessionIds: ['s9'] }, // sem sessão no relatório
    ];
    const rows = staffSavings(team, report);
    expect(rows).toEqual([
      { staffId: 'b', savedUsd: 3, baseUsd: 5, savedPct: 0.6, runs: 2 },
      { staffId: 'a', savedUsd: 0, baseUsd: 0, savedPct: null, runs: 1 },
    ]);
  });
});
