import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowPolicy, InboxItem } from '../shared/model';
import { PERMISSION_TIMEOUT_LIMIT } from '../server/chat/projectPermissions';
import { FlowPolicyInput, applyFlowInput, legacyPolicy } from '../server/flowPolicy';
import { DEFAULT_TASK_LIMITS, taskBudgetReason } from '../server/taskBudgets';
import { stuckText } from '../client/src/inbox/taskAlerts';
import { useFlowCompletion, type FlowCompletionState } from '../client/src/tasks/BoardReview';
import { FlowPermissions } from '../client/src/tasks/FlowPermissions';
import { budgetWhat } from '../client/src/tasks/budgetWait';
import {
  DEFAULT_LIMITS,
  PERMISSION_TIMEOUT_STOP,
  budgetKindOf,
  checkRule,
  isWideRule,
  limitsPatch,
  minutesOfMs,
  msOfMinutes,
  parseDeadline,
  parseLimit,
} from '../client/src/tasks/flowLimits';
import staffMessages from '../client/src/i18n/staff';
import taskMessages from '../client/src/i18n/tasks';
import { all, mountHooks, tag, textOf } from './support/mountHooks';

// Tela das permissões liberadas, do prazo e dos tetos acumulados por tarefa: as regras da tela contra as do servidor de verdade (server/flowPolicy.ts, server/taskBudgets.ts).

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

const stored = (p: Partial<FlowPolicy> = {}): FlowPolicy => ({ ...legacyPolicy(false), source: 'stored', mode: 'custom', completion: 'owner', completionChosen: true, ...p });
const flowOf = (policy: FlowPolicy | null, extra: Partial<FlowCompletionState> = {}): FlowCompletionState => ({ policy, error: null, saving: false, save: async () => {}, saveLimits: async () => true, ...extra });
const html = (policy: FlowPolicy | null) => renderToStaticMarkup(createElement(FlowPermissions, { flow: flowOf(policy), save: async () => true }));

describe('regras da tela = regras do servidor', () => {
  it('os padrões e o teto de negações são os do servidor (a cópia da tela não se afasta)', () => {
    expect(DEFAULT_LIMITS).toEqual(DEFAULT_TASK_LIMITS);
    expect(PERMISSION_TIMEOUT_STOP).toBe(PERMISSION_TIMEOUT_LIMIT);
  });

  it.each([
    'Edit',
    'Write',
    'WebFetch',
    'mcp__myco-git__git_push',
    'Bash(npm test)',
    'WebFetch(domain:github.com)',
    'Edit(*)',
    '  Read  ',
    'Bash',
    'Bash(*)',
    'PowerShell',
    'AskUserQuestion',
    'ExitPlanMode',
    'bypassPermissions',
    'Bash(a,b)',
    '1Edit',
    'Edit()',
    'Edit(x',
    '<script>alert(1)</script>',
    'a'.repeat(241),
    '',
  ])('aceita ou recusa %j como o servidor', (rule) => {
    const server = FlowPolicyInput.safeParse({ permissions: { allow: [rule], timeoutMs: 60_000 } }).success;
    expect(checkRule(rule, []).ok).toBe(server);
  });

  it('aponta o motivo da recusa: vazia, repetida, lista cheia, comando solto, reservada', () => {
    expect(checkRule('  ', [])).toEqual({ ok: false, error: 'empty' });
    expect(checkRule('Edit', ['Edit'])).toEqual({ ok: false, error: 'dup' });
    expect(checkRule('Edit', Array.from({ length: 30 }, (_, i) => `T${i}`))).toEqual({ ok: false, error: 'full' });
    expect(checkRule('Bash', [])).toEqual({ ok: false, error: 'shell' });
    expect(checkRule('ExitPlanMode', [])).toEqual({ ok: false, error: 'reserved' });
    expect(checkRule('a b', [])).toEqual({ ok: false, error: 'format' });
  });

  it('regra sem padrão entre parênteses (ou só com *) é ampla; a com padrão não', () => {
    for (const r of ['Write', 'Edit', 'WebFetch', 'mcp__myco-git__git_push', 'Edit(*)', 'Edit(**)']) expect(isWideRule(r), r).toBe(true);
    for (const r of ['Bash(npm test)', 'WebFetch(domain:github.com)', 'Edit(src/**)']) expect(isWideRule(r), r).toBe(false);
    expect(checkRule(' Write ', [])).toEqual({ ok: true, rule: 'Write', wide: true });
  });

  it('prazo em minutos inteiros de 1 a 1440; teto inteiro de 0 para cima', () => {
    expect(parseDeadline('15')).toBe(15);
    for (const bad of ['0', '1441', '1.5', '-1', '', 'abc']) expect(parseDeadline(bad), bad).toBeNull();
    expect(parseLimit('0')).toBe(0);
    for (const bad of ['-1', '1.5', '', 'x']) expect(parseLimit(bad), bad).toBeNull();
    expect(minutesOfMs(msOfMinutes(7))).toBe(7);
    const ok = FlowPolicyInput.safeParse({ permissions: { allow: [], timeoutMs: msOfMinutes(1440) }, taskLimits: { minutes: 0 } });
    expect(ok.success).toBe(true);
  });

  it('só os tetos que mudaram vão ao servidor; campo inválido não grava nada', () => {
    const draft = { conversations: '50', minutes: '0', retries: '30', rejections: '15' };
    expect(limitsPatch(undefined, draft)).toEqual({ minutes: 0 });
    expect(limitsPatch({ minutes: 0 }, draft)).toEqual({});
    expect(limitsPatch(undefined, { ...draft, retries: '' })).toBeNull();
  });
});

describe('motivo de limite acumulado', () => {
  it('lê o motivo que o servidor grava, com e sem o prefixo da caixa; texto parecido escrito à mão não conta', () => {
    for (const [kind, what] of [['conversations', 'conversas'], ['minutes', 'minutos'], ['retries', 'retentativas'], ['rejections', 'reprovações']] as const) {
      const reason = taskBudgetReason(kind);
      expect(budgetKindOf(reason)).toBe(kind);
      expect(budgetKindOf(`em Aguardar: ${reason}`)).toBe(kind);
      expect(budgetWhat(reason)).toBe(what);
    }
    expect(budgetKindOf('falhou: limite acumulado (minutos) e mais')).toBeNull();
    expect(budgetKindOf('esperando o dono')).toBeNull();
    expect(budgetKindOf(null)).toBeNull();
  });

  it('a caixa diz qual teto parou a tarefa e o que fazer; outro motivo de Aguardar segue com a frase de sempre', () => {
    const item = (reason: string) =>
      ({ kind: 'stuck', summary: 'resumo', stuck: { taskId: 't-1', taskTitle: 'Tarefa X', reason, selfHeals: false, humanAction: 'decide', since: '2026-12-17T10:00:00Z' } }) as unknown as InboxItem;
    const text = stuckText(item(`em Aguardar: ${taskBudgetReason('minutes')}`));
    expect(text).toContain('Tarefa X');
    expect(text).toContain('limite acumulado de minutos');
    expect(stuckText(item('em Aguardar: esperando o cliente'))).toBe('“Tarefa X” está em Aguardar e espera sua decisão');
  });

  it('o inglês e o espanhol têm os mesmos textos novos', () => {
    for (const lang of ['pt-BR', 'en', 'es'] as const) {
      expect(taskMessages[lang]['tasks.budgetStopped']).toContain('{what}');
      expect(taskMessages[lang]['tasks.permDeadlineRule']).toContain('{n}');
      expect(staffMessages[lang]['inbox.stuck.budget']).toContain('{what}');
    }
  });
});

describe('FlowPermissions: o que aparece', () => {
  it('desligado: explica a espera sem prazo, mostra a limitação do Codex e os tetos com os padrões', () => {
    const out = html(stored());
    expect(out).toMatch(/aria-pressed="false"[^>]*>Desligada</);
    expect(out).toContain('sem prazo, como sempre');
    expect(out).toContain('No Codex a lista e o prazo não se aplicam');
    for (const n of ['50', '480', '30', '15']) expect(out).toContain(`value="${n}"`);
    expect(out).toContain('0 desliga o teto');
    expect(out).toContain('vai para Aguardar com o motivo');
    expect(out).not.toContain('Prazo da espera');
  });

  it('ligado: lista, prazo em minutos e a frase de que o prazo NEGA, nunca libera', () => {
    const out = html(stored({ permissions: { allow: ['Bash(npm test)'], timeoutMs: msOfMinutes(20) } }));
    expect(out).toMatch(/aria-pressed="true"[^>]*>Ligada</);
    expect(out).toContain('<code>Bash(npm test)</code>');
    expect(out).toContain('value="20"');
    expect(out).toContain('o pedido é NEGADO, nunca liberado');
    expect(out).toContain('Depois de 3 pedidos negados');
    expect(out).toContain('No Codex a lista e o prazo não se aplicam');
  });

  it('regra ampla salva ganha o aviso de que libera a ferramenta inteira; a estreita, não', () => {
    const wide = html(stored({ permissions: { allow: ['Write', 'mcp__myco-git__git_push'], timeoutMs: 60_000 } }));
    expect(wide.match(/class="flow-wide/g)).toHaveLength(2);
    expect(wide).toContain('Regra sem padrão entre parênteses libera a ferramenta inteira');
    const narrow = html(stored({ permissions: { allow: ['Bash(npm test)'], timeoutMs: 60_000 } }));
    expect(narrow).not.toContain('libera a ferramenta inteira');
  });

  it('a regra vem como texto: marcação dentro dela é escapada', () => {
    const out = html(stored({ permissions: { allow: ['x<img src=1 onerror=alert(1)>'], timeoutMs: 60_000 } }));
    expect(out).not.toContain('<img');
    expect(out).toContain('x&lt;img');
  });

  it('botões só com ícone levam o texto no title e no aria-label (alt no hover)', () => {
    const tree = mountHooks(FlowPermissions, { flow: flowOf(stored({ permissions: { allow: ['Write'], timeoutMs: 60_000 } })), save: async () => true }).view();
    const icons = tag(tree, 'button').filter((b) => !textOf(b).trim() && b.props['aria-pressed'] === undefined);
    expect(icons.length).toBeGreaterThanOrEqual(4);
    for (const b of icons) {
      expect(b.props.title).toBeTruthy();
      expect(b.props['aria-label']).toBe(b.props.title);
    }
  });
});

describe('FlowPermissions: gravar', () => {
  it('ligar grava a lista vazia com o prazo de partida; desligar grava null', async () => {
    const save = vi.fn(async () => true);
    const click = (policy: FlowPolicy) => {
      const tree = mountHooks(FlowPermissions, { flow: flowOf(policy), save }).view();
      const toggle = tag(tree, 'button').find((b) => b.props['aria-pressed'] !== undefined)!;
      (toggle.props.onClick as () => void)();
    };
    click(stored());
    expect(save).toHaveBeenLastCalledWith({ permissions: { allow: [], timeoutMs: msOfMinutes(15) } });
    click(stored({ permissions: { allow: ['Edit'], timeoutMs: 60_000 } }));
    expect(save).toHaveBeenLastCalledWith({ permissions: null });
  });

  it('adicionar manda a lista inteira com a regra aparada; regra inválida não chama o servidor e mostra o motivo', async () => {
    const save = vi.fn(async () => true);
    const m = mountHooks(FlowPermissions, { flow: flowOf(stored({ permissions: { allow: ['Edit'], timeoutMs: 60_000 } })), save });
    const input = () => all(m.view()).find((e) => e.type === 'input' && e.props.placeholder)!;
    const submit = async (text: string) => {
      input().props.onChange({ target: { value: text } });
      const form = tag(m.view(), 'form')[0]!;
      await form.props.onSubmit({ preventDefault: () => {} });
    };
    await submit('  Bash(npm test) ');
    expect(save).toHaveBeenCalledWith({ permissions: { allow: ['Edit', 'Bash(npm test)'], timeoutMs: 60_000 } });

    save.mockClear();
    await submit('Bash');
    expect(save).not.toHaveBeenCalled();
    expect(textOf(m.view())).toContain('Bash ou PowerShell sem padrão');
  });

  it('remover manda a lista sem a regra; salvar o prazo manda minutos em ms; salvar tetos manda só o que mudou', async () => {
    const save = vi.fn(async () => true);
    const m = mountHooks(FlowPermissions, { flow: flowOf(stored({ permissions: { allow: ['Edit', 'Write'], timeoutMs: 60_000 } })), save });
    const remove = tag(m.view(), 'button').find((b) => String(b.props.title).includes('Write'))!;
    (remove.props.onClick as () => void)();
    expect(save).toHaveBeenLastCalledWith({ permissions: { allow: ['Edit'], timeoutMs: 60_000 } });

    const numbers = () => tag(m.view(), 'input').filter((i) => i.props.type === 'number');
    expect(numbers().map((n) => n.props.value)).toEqual(['1', '50', '480', '30', '15']);
    const press = (title: string) => (tag(m.view(), 'button').find((b) => b.props.title === title)!.props.onClick as () => void)();

    numbers()[0]!.props.onChange({ target: { value: '30' } });
    press('Salvar prazo');
    expect(save).toHaveBeenLastCalledWith({ permissions: { allow: ['Edit', 'Write'], timeoutMs: 1_800_000 } });

    numbers()[2]!.props.onChange({ target: { value: '0' } });
    press('Salvar limites');
    expect(save).toHaveBeenLastCalledWith({ taskLimits: { minutes: 0 } });  });
});

describe('useFlowCompletion.saveLimits', () => {
  function fakeServer(initial: FlowPolicy, status = 200) {
    let current = initial;
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return json(current);
      if (status !== 200) return json({ error: 'só pela tela' }, status);
      const { source: _s, ...next } = applyFlowInput(current, JSON.parse(String(init.body))) as FlowPolicy;
      current = { ...next, source: 'stored' };
      return json(current);
    });
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    return { get: () => current, posts: () => fetch.mock.calls.filter((c) => (c[1] as RequestInit | undefined)?.method === 'POST').map((c) => JSON.parse(String((c[1] as RequestInit).body))) };
  }
  const mount = () => {
    const m = mountHooks((p: { id: string }) => useFlowCompletion(p.id), { id: 'p-1' });
    return { ...m, state: () => m.view() as FlowCompletionState };
  };

  it('lista, prazo e tetos gravam e a tela mostra o que o servidor devolveu', async () => {
    const srv = fakeServer(legacyPolicy(false));
    const m = mount();
    await m.runEffects();
    expect(await m.state().saveLimits!({ permissions: { allow: ['Edit'], timeoutMs: msOfMinutes(10) } })).toBe(true);
    expect(await m.state().saveLimits!({ taskLimits: { minutes: 0, rejections: 5 } })).toBe(true);
    expect(srv.posts()).toEqual([{ permissions: { allow: ['Edit'], timeoutMs: 600_000 } }, { taskLimits: { minutes: 0, rejections: 5 } }]);
    expect(srv.get()).toMatchObject({ source: 'stored', mode: 'custom', permissions: { allow: ['Edit'], timeoutMs: 600_000 }, taskLimits: { minutes: 0, rejections: 5 } });
    expect(m.state().policy).toMatchObject({ permissions: { allow: ['Edit'] }, taskLimits: { minutes: 0, rejections: 5 } });
    expect(await m.state().saveLimits!({ permissions: null })).toBe(true);
    expect(m.state().policy?.permissions).toBeUndefined();
  });

  it('403: devolve false, mostra o erro e volta ao estado real do servidor', async () => {
    const srv = fakeServer(legacyPolicy(false), 403);
    const m = mount();
    await m.runEffects();
    expect(await m.state().saveLimits!({ taskLimits: { minutes: 10 } })).toBe(false);
    expect(m.state().error).toContain('só pela tela');
    expect(m.state().policy?.taskLimits).toBeUndefined();
    expect(srv.get().taskLimits).toBeUndefined();
  });
});
