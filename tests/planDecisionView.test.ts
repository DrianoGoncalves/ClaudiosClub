import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import tasksMsgs from '../client/src/i18n/tasks';
import staffMsgs from '../client/src/i18n/staff';
import { InboxMenu } from '../client/src/inbox/InboxMenu';
import { alertAction, isTaskAlert, stuckPlanOf, stuckText, taskIdOf } from '../client/src/inbox/taskAlerts';
import { ownerAsks } from '../client/src/tasks/detailActions';
import { PLAN_NOTE_MAX, planDecisionBody, planOfOwner, planWaitOf } from '../client/src/tasks/planDecision';
import { PlanDecisionForm } from '../client/src/tasks/PlanDecisionForm';
import { TaskPlanBlock } from '../client/src/tasks/TaskPlanBlock';
import { TasksBoard } from '../client/src/tasks/TasksBoard';
import type { InboxItem, Task } from '../shared/model';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Plano primeiro (`Task.planWait`): quem pediu o card decide pela rota `POST .../tasks/<id>/plan`. Na tela: o bloco no painel da tarefa e o item `stuck.planWait` da caixa, os dois com os botões
// Aprovar (nota opcional) e Recusar (motivo obrigatório) quando a decisão é sua (`to: 'owner'`).

const AT = '2026-11-26T10:00:00Z';
const PLAN = '1. Ler `server/index.ts`\n2. Criar o `PlanDecisionForm`\n3. <img src=x onerror=alert(1)>';
const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const noop = () => {};
const nameOf = (id: string | null) => ({ ana: 'Ana', beto: 'Beto' })[id ?? ''] ?? null;
const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't-aaaaaa', title: 'Botões do plano', description: 'd', status: 'planning', staffId: 'beto', sessionId: 'sess-w', requestedBy: null, createdAt: AT, updatedAt: AT, history: [], plan: null, branch: null, pr: null, ...over }) as Task;
const waiting = (over: Partial<NonNullable<Task['planWait']>> = {}, taskOver: Partial<Task> = {}) => task({ planWait: { since: AT, text: PLAN, to: 'owner', ...over }, ...taskOver });

describe('o plano que espera decisão', () => {
  it('vale só em "planejando" (mover o card a desfaz)', () => {
    expect(planWaitOf(waiting())).toMatchObject({ to: 'owner' });
    expect(planWaitOf(waiting({}, { status: 'doing' }))).toBeNull();
    expect(planWaitOf(task())).toBeNull();
  });

  it('é decisão sua só com `to: owner` e sem decisor IA', () => {
    expect(planOfOwner(waiting())).not.toBeNull();
    expect(planOfOwner(waiting({ to: 'manager' }))).toBeNull();
    expect(planOfOwner(waiting({ ai: { by: 'manager', staffId: 'ana', hash: 'h', since: AT } as never }))).toBeNull();
    expect(planOfOwner(task())).toBeNull();
  });

  it('entra na faixa "precisa de você" do painel só quando é sua', () => {
    expect(ownerAsks({ task: waiting(), hasPermission: false, plan: null }).map((a) => a.card)).toEqual(['plan']);
    expect(ownerAsks({ task: waiting({ to: 'manager' }), hasPermission: false, plan: null })).toEqual([]);
  });
});

describe('o corpo da decisão', () => {
  it('recusar exige o motivo (o servidor devolve 400 sem ele): vazio ou só espaço é null', () => {
    expect(planDecisionBody('reject', '')).toBeNull();
    expect(planDecisionBody('reject', '  \n ')).toBeNull();
    expect(planDecisionBody('reject', ' Falta o teste ')).toEqual({ decision: 'reject', reason: 'Falta o teste' });
  });

  it('aprovar aceita a nota e vai sem ela quando vazia (o servidor recusa `reason` na aprovação: nunca vai)', () => {
    expect(planDecisionBody('approve', '')).toEqual({ decision: 'approve' });
    expect(planDecisionBody('approve', ' Pode seguir ')).toEqual({ decision: 'approve', note: 'Pode seguir' });
    expect(planDecisionBody('approve', 'x')).not.toHaveProperty('reason');
  });

  it('o que passa do teto do servidor é cortado', () => {
    const body = planDecisionBody('reject', 'a'.repeat(PLAN_NOTE_MAX + 50)) as { reason: string };
    expect(body.reason).toHaveLength(PLAN_NOTE_MAX);
  });

  it('sai pela rota do plano da tarefa, com o corpo da decisão', async () => {
    const fetch = vi.fn(() => Promise.resolve(new Response(JSON.stringify({ id: 't-aaaaaa' }), { status: 200 })));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    const { api } = await import('../client/src/api');
    await api.decidePlan('p-1', 't-aaaaaa', { decision: 'reject', reason: 'Falta o teste' });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/projects/p-1/tasks/t-aaaaaa/plan');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ decision: 'reject', reason: 'Falta o teste' });
  });
});

describe('os botões', () => {
  const form = () => html(createElement(PlanDecisionForm, { onDecide: noop }));

  it('só ícones: o texto está no title (hover) e no aria-label; Aprovar leva a nota opcional', () => {
    const out = form();
    expect(out).toContain('aria-label="Aprovar plano"');
    expect(out).toContain('title="Aprovar o plano: o responsável implementa neste mesmo card"');
    expect(out).toContain('aria-label="Recusar plano"');
    expect(out).toContain('Observação (opcional)');
    expect(out).not.toContain('>Aprovar plano<');
    expect(out).not.toContain('>Recusar plano<');
    expect(out.match(/<button/g)).toHaveLength(2);
    expect(out).not.toContain('role="alert"');
  });

  it('decisão em andamento: os botões ficam parados; o erro da última tentativa aparece como alerta', () => {
    const out = html(createElement(PlanDecisionForm, { onDecide: noop, busy: true, error: 'o plano já foi decidido ou o card mudou: leia de novo' }));
    expect(out.match(/disabled=""/g)).toHaveLength(2);
    expect(out).toContain('role="alert"');
    expect(out).toContain('o plano já foi decidido');
  });
});

describe('bloco do painel', () => {
  const block = (t: Task) => html(createElement(TaskPlanBlock, { projectId: 'p-1', task: t, nameOf, onChanged: noop }));

  it('com você: o plano inteiro e os botões Aprovar e Recusar', () => {
    const out = block(waiting());
    expect(out).toContain('Plano para decidir');
    expect(out).toContain('1. Ler `server/index.ts`');
    expect(out).toContain('aria-label="Aprovar plano"');
    expect(out).toContain('aria-label="Recusar plano"');
  });

  it('o plano é texto puro: HTML nele não vira marcação', () => {
    const out = block(waiting());
    expect(out).not.toContain('<img');
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
  });

  it('com o gestor ou com a IA: o plano e o aviso de quem decide, sem botões', () => {
    const manager = block(waiting({ to: 'manager' }, { requestedBy: 'ana' }));
    expect(manager).toContain('Ana pediu este card e decide o plano pela conversa dele');
    expect(manager).toContain('1. Ler `server/index.ts`');
    expect(manager).not.toContain('<button');
    const ai = block(waiting({ ai: { by: 'reviewer', staffId: 'ana', hash: 'h', since: AT } as never }));
    expect(ai).toContain('A decisão deste plano é da IA');
    expect(ai).not.toContain('<button');
  });

  it('sem plano esperando (ou fora de "planejando"), nada', () => {
    expect(block(task())).toBe('');
    expect(block(waiting({}, { status: 'doing' }))).toBe('');
  });
});

describe('no quadro', () => {
  const render = (t: Task) => {
    const out = html(createElement(TasksBoard, { projectId: 'p-1', projectName: 'Projeto', staff: [], costs: null, onClose: noop, onOpenStaff: noop, onChanged: noop, initialTasks: [t], initialTaskId: t.id }));
    const at = out.indexOf('<aside class="task-detail">');
    expect(at).toBeGreaterThan(0);
    return out.slice(at);
  };

  it('o detalhe do card com plano seu leva o bloco, os botões e a linha na faixa "precisa de você"; sem plano, nenhum', () => {
    const detail = render(waiting());
    expect(detail).toContain('task-plan-box');
    expect(detail).toContain('aria-label="Aprovar plano"');
    expect(detail).toContain('O plano espera sua decisão: aprovar ou recusar');
    expect(detail.match(/aria-label="Aprovar plano"/g)).toHaveLength(1);
    const plain = render(task());
    expect(plain).not.toContain('task-plan-box');
    expect(plain).not.toContain('aria-label="Aprovar plano"');
  });

  it('plano do gestor: o bloco aparece, sem botões e sem a faixa', () => {
    const detail = render(waiting({ to: 'manager' }, { requestedBy: 'ana' }));
    expect(detail).toContain('task-plan-box');
    expect(detail).not.toContain('aria-label="Aprovar plano"');
    expect(detail).not.toContain('O plano espera sua decisão');
  });
});

// O item da caixa: o servidor manda `stuck.planWait` + `stuck.summary` (o começo do plano) quando quem pediu é você (ou o aviso ao gestor se perdeu).
describe('item da caixa', () => {
  const stuck = (over: Partial<NonNullable<InboxItem['stuck']>> = {}): InboxItem => ({
    id: 'stuck:t-aaaaaa:decide',
    kind: 'stuck',
    projectId: 'p-1',
    projectName: 'MyCo',
    sessionId: 'sess-w',
    staffId: 'beto',
    name: 'Beto',
    summary: '“Botões do plano” está parada: espera a decisão do plano',
    at: AT,
    stuck: { taskId: 't-aaaaaa', taskTitle: 'Botões do plano', reason: 'r', selfHeals: false, humanAction: 'decide', since: AT, planWait: true, summary: PLAN, ...over },
  });

  it('é reconhecido pela marca `planWait`; o "stuck" comum não é', () => {
    expect(stuckPlanOf(stuck())?.summary).toBe(PLAN);
    expect(stuckPlanOf(stuck({ planWait: undefined }))).toBeNull();
    expect(stuckPlanOf({ kind: 'error' })).toBeNull();
  });

  it('a frase diz que o plano espera a decisão; o "Decidir" que só abre o card sai (a caixa mostra os botões)', () => {
    expect(stuckText(stuck())).toBe('“Botões do plano” entregou o plano e espera sua decisão');
    expect(alertAction(stuck())).toBeNull();
    expect(alertAction(stuck({ planWait: undefined }))?.action).toBe('decide');
    expect(stuckText(stuck({ planWait: undefined }))).toContain('está em Aguardar');
  });

  it('segue sendo item de tarefa: abre o card e não pinta de amarelo a conversa do funcionário', () => {
    expect(taskIdOf(stuck())).toBe('t-aaaaaa');
    expect(isTaskAlert(stuck())).toBe(true);
  });
});

describe('a caixa aberta', () => {
  const item = (over: Partial<NonNullable<InboxItem['stuck']>> = {}): InboxItem => ({
    id: 'stuck:t-aaaaaa:decide',
    kind: 'stuck',
    projectId: 'p-1',
    projectName: 'MyCo',
    sessionId: 'sess-w',
    staffId: 'beto',
    name: 'Beto',
    summary: '“Botões do plano” está parada',
    at: AT,
    stuck: { taskId: 't-aaaaaa', taskTitle: 'Botões do plano', reason: 'r', selfHeals: false, humanAction: 'decide', since: AT, planWait: true, summary: PLAN, ...over },
  });
  const menu = (i: InboxItem) =>
    html(createElement(InboxMenu, { inbox: { items: [i], notify: false, canNotify: false, setNotify: async () => {}, dismiss: async () => {}, refresh: async () => {} }, titleOf: new Map(), onOpen: noop, initialOpen: true }));

  it('o item de plano mostra o começo do plano e os botões Aprovar e Recusar, e não o "Decidir" que só abre o card', () => {
    const out = menu(item());
    expect(out).toContain('entregou o plano e espera sua decisão');
    expect(out).toContain('1. Ler `server/index.ts`');
    expect(out).toContain('aria-label="Aprovar plano"');
    expect(out).toContain('aria-label="Recusar plano"');
    expect(out).not.toContain('>Decidir<');
    // O plano que coube inteiro no item não pede o link para o card.
    expect(out).not.toContain('Abrir o card');
  });

  it('plano cortado no item (1500 caracteres): leva o link para ler o inteiro no card', () => {
    expect(menu(item({ summary: 'x'.repeat(1500) }))).toContain('Só o começo do plano. Abrir o card');
  });

  it('a parada comum não leva os botões do plano', () => {
    const out = menu(item({ planWait: undefined, summary: undefined }));
    expect(out).not.toContain('aria-label="Aprovar plano"');
    expect(out).toContain('>Decidir<');
  });
});

describe('textos nos 3 idiomas', () => {
  const vars = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

  it('en e es têm as chaves do plano (tela e caixa), com os mesmos {parâmetros}', () => {
    for (const [msgs, re, expected] of [
      [tasksMsgs, /^tasks\.(plan[A-Z]|askPlan$)/, 17],
      [staffMsgs, /^inbox\.(stuck\.plan$|plan\.)/, 3],
    ] as const) {
      const pt = msgs['pt-BR'] as Record<string, string>;
      const keys = Object.keys(pt).filter((k) => re.test(k));
      expect(keys).toHaveLength(expected);
      for (const locale of ['en', 'es'] as const) {
        for (const key of keys) {
          const text = (msgs[locale] as Record<string, string>)[key];
          expect(text, `${locale} ${key}`).toBeTruthy();
          expect(vars(text!), `${locale} ${key}`).toEqual(vars(pt[key]!));
        }
      }
    }
  });
});
