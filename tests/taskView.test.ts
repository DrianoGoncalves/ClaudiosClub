import { describe, expect, it } from 'vitest';
import type { Task } from '../shared/model';
import { IDS_MAX, LITE_HISTORY, LITE_TEXT, liteTask, parseIds, pickTasks } from '../server/taskView';
import { fullText, taskFinished } from '../client/src/tasks/followUpNotice';
import { groupWants, panelTask, taskQuery } from '../client/src/tasks/taskWant';

const SAFE = /^[a-z0-9-]{1,40}$/;
const big = (n: number, c = 'x') => c.repeat(n);

function task(id: string, over: Partial<Task> = {}): Task {
  return {
    id,
    title: `tarefa ${id}`,
    description: 'desc',
    status: 'done',
    staffId: 's-1',
    sessionId: null,
    plan: null,
    branch: null,
    pr: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    history: [{ at: '2026-12-01T10:00:00.000Z', status: 'todo', by: 'you' }],
    ...over,
  };
}

const heavyClosed = () =>
  task('t-1', {
    description: big(900),
    plan: big(900),
    acceptance: big(900),
    history: Array.from({ length: 25 }, (_, i) => ({ at: `2026-12-01T10:${String(i).padStart(2, '0')}:00.000Z`, status: 'doing' as const, by: 'auto' as const, note: big(300) })),
    tests: { command: 'vitest', ok: false, output: big(6000), ms: 10, at: '2026-12-02T09:00:00.000Z' },
    delivery: { at: '2026-12-02T09:30:00.000Z', summary: big(2500), notes: { 'a.ts': 'por quê' } },
    followUps: [{ id: 'f-aaaaaa', by: 's-2', at: '2026-12-02T09:40:00.000Z', text: big(4000), status: 'open', to: 'manager' }],
  });

describe('liteTask (a lista leve)', () => {
  it('a tarefa aberta sai como está (mesmo objeto, sem marca)', () => {
    for (const status of ['waiting', 'todo', 'planning', 'doing', 'review'] as const) {
      const open = task('t-a', { status, tests: { command: 'x', ok: true, output: big(5000), ms: 1, at: 'a' } });
      expect(liteTask(open)).toBe(open);
    }
  });

  it('a fechada perde o texto pesado, mantém a forma e leva `lite`', () => {
    for (const status of ['done', 'cancelled'] as const) {
      const full = { ...heavyClosed(), status };
      const before = JSON.stringify(full);
      const lite = liteTask(full);
      expect(JSON.stringify(full)).toBe(before); // a tarefa lida nunca é alterada no lugar
      expect(lite.lite).toBe(true);
      expect(lite.tests).toMatchObject({ command: 'vitest', ok: false, output: '' });
      expect(lite.delivery).toEqual({ at: '2026-12-02T09:30:00.000Z', summary: '' });
      expect(lite.history).toHaveLength(LITE_HISTORY);
      expect(lite.history.every((h) => h.note === undefined)).toBe(true);
      expect(lite.history.at(-1)!.at).toBe(full.history.at(-1)!.at);
      expect(lite.description).toHaveLength(LITE_TEXT);
      expect(lite.plan).toHaveLength(LITE_TEXT);
      expect(lite.acceptance).toHaveLength(LITE_TEXT);
      expect(lite.followUps![0]).toMatchObject({ id: 'f-aaaaaa', by: 's-2' });
      expect(lite.followUps![0]!.text).toHaveLength(LITE_TEXT);
      expect(JSON.stringify(lite).length).toBeLessThan(JSON.stringify(full).length / 5);
    }
  });

  it('mantém da entrega e das reprovações o que o cartão lê (`delivery.at`, a última reprovação)', () => {
    const rej = (round: number) => ({ round, at: `2026-12-0${round}T00:00:00.000Z`, deliveryAt: null, reviewer: { staffId: 's', name: 'n', sessionId: 'x' }, block: 'ok' as const, blockers: [] });
    const lite = liteTask(task('t-r', { rejections: [rej(1), rej(2), rej(3)], delivery: { at: 'D', summary: 's', lastEdit: { at: 'E', file: 'f.ts' } } }));
    expect(lite.rejections).toHaveLength(1);
    expect(lite.rejections![0]!.round).toBe(3);
    expect(lite.delivery).toEqual({ at: 'D', summary: '', lastEdit: { at: 'E', file: 'f.ts' } });
  });

  it('fechada pequena e sem campo pesado também leva a marca, sem inventar campo', () => {
    const lite = liteTask(task('t-p'));
    expect(lite.lite).toBe(true);
    expect(lite.tests).toBeUndefined();
    expect(lite.delivery).toBeUndefined();
    expect(lite.followUps).toBeUndefined();
    expect(lite.description).toBe('desc');
  });
});

describe('pickTasks e parseIds (o que a conversa, a caixa e o detalhe pedem)', () => {
  const list = [
    task('t-1', { sessionId: 'sess-a', followUps: [{ id: 'f-bbbbbb', by: 's', at: 'a', text: big(4000), status: 'open', to: 'manager' }] }),
    task('t-2', { sessions: [{ id: 'sess-a', role: 'review', staffId: null, engine: 'claude', at: 'a' }] }),
    task('t-3'),
    task('t-4', { status: 'doing' }),
  ];

  it('por id devolve a tarefa inteira (texto do follow-up completo), na ordem da lista', () => {
    const got = pickTasks(list, { ids: ['t-4', 't-1'] });
    expect(got.map((t) => t.id)).toEqual(['t-1', 't-4']);
    expect(got[0]).toBe(list[0]);
    expect(got[0]!.followUps![0]!.text).toHaveLength(4000);
  });

  it('pela conversa acha quem a tem em `sessionId` ou em `sessions`; une com os ids', () => {
    expect(pickTasks(list, { session: 'sess-a' }).map((t) => t.id)).toEqual(['t-1', 't-2']);
    expect(pickTasks(list, { session: 'sess-a', ids: ['t-3'] }).map((t) => t.id)).toEqual(['t-1', 't-2', 't-3']);
  });

  it('sem nada pedido, nada vem; id que não existe não quebra', () => {
    expect(pickTasks(list, {})).toEqual([]);
    expect(pickTasks(list, { ids: [], session: '' })).toEqual([]);
    expect(pickTasks(list, { ids: ['t-99'] })).toEqual([]);
  });

  it('parseIds: valida o formato, tira repetidos e respeita o teto', () => {
    expect(parseIds(null, SAFE)).toEqual([]);
    expect(parseIds('', SAFE)).toEqual([]);
    expect(parseIds('t-1,t-2,t-1', SAFE)).toEqual(['t-1', 't-2']);
    expect(parseIds('t-1,../x', SAFE)).toBeNull();
    expect(parseIds('T-1', SAFE)).toBeNull();
    const many = Array.from({ length: IDS_MAX + 1 }, (_, i) => `t-${i}`);
    expect(parseIds(many.join(','), SAFE)).toBeNull();
    expect(parseIds(many.slice(0, IDS_MAX).join(','), SAFE)).toHaveLength(IDS_MAX);
  });
});

describe('o detalhe e o follow-up seguem inteiros (o que a conversa e a caixa leem)', () => {
  it('o texto inteiro, o "Finalizado" e o responsável vêm da tarefa pedida por id, não da lista leve', () => {
    const full = heavyClosed();
    const [byId] = pickTasks([full], { ids: ['t-1'] });
    expect(fullText(byId, 'f-aaaaaa', 'cortado')).toHaveLength(4000);
    expect(taskFinished(byId)).toBe(true);
    expect(byId!.staffId).toBe('s-1');
    // a prévia da lista é o que NÃO serve para o balão: por isso a conversa não a usa
    expect(fullText(liteTask(full), 'f-aaaaaa', 'cortado')).toHaveLength(LITE_TEXT);
  });
});

describe('taskQuery e groupWants (o que o client pede)', () => {
  it('sem pedido, a rota completa; lite, ids e conversa viram a query certa', () => {
    expect(taskQuery()).toBe('');
    expect(taskQuery({ lite: true })).toBe('?lite=1');
    expect(taskQuery({ ids: ['t-1', 't-2'] })).toBe('?ids=t-1%2Ct-2');
    expect(taskQuery({ session: 's-1' })).toBe('?session=s-1');
    expect(taskQuery({ ids: ['t-1'], session: 's-1' })).toBe('?ids=t-1&session=s-1');
    expect(taskQuery({ lite: true, ids: ['t-1'] })).toBe('?ids=t-1'); // filtro vence lite: o servidor devolve inteira
  });

  it('agrupa por projeto, sem repetir id, e não pede nada sem tarefa nem conversa', () => {
    expect(groupWants([])).toEqual([]);
    expect(groupWants([{ projectId: 'p' }, { projectId: 'q', session: null }])).toEqual([]);
    expect(
      groupWants([
        { projectId: 'q', taskId: 't-2' },
        { projectId: 'p', session: 'sess' },
        { projectId: 'q', taskId: 't-1' },
        { projectId: 'q', taskId: 't-2' },
      ]),
    ).toEqual([
      { projectId: 'p', ids: [], session: 'sess' },
      { projectId: 'q', ids: ['t-1', 't-2'], session: null },
    ]);
  });
});

describe('panelTask (o painel do quadro)', () => {
  const open = task('t-o', { status: 'doing' });
  const closedLite = liteTask(heavyClosed());
  const detail = heavyClosed();
  const list = [open, closedLite];

  it('aberta abre direto com o que a lista trouxe', () => {
    expect(panelTask(list, null, 't-o')).toBe(open);
  });

  it('fechada só abre com o detalhe inteiro: sem ele, o painel não abre (nada de editar a prévia)', () => {
    expect(panelTask(list, null, 't-1')).toBeNull();
    expect(panelTask(list, detail, 't-1')).toBe(detail);
    expect(panelTask(list, detail, 't-1')!.description).toHaveLength(900);
  });

  it('detalhe de outra tarefa, ou ainda prévia, não vale', () => {
    expect(panelTask(list, task('t-9'), 't-1')).toBeNull();
    expect(panelTask(list, closedLite, 't-1')).toBeNull();
  });

  it('sem seleção, lista nula ou tarefa que sumiu: nada', () => {
    expect(panelTask(list, detail, null)).toBeNull();
    expect(panelTask(null, detail, 't-1')).toBeNull();
    expect(panelTask(list, detail, 't-sumiu')).toBeNull();
  });
});
