import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { TaskCi } from '../shared/ci';
import type { StaffProfile, Task } from '../shared/model';
import { CardCi } from '../client/src/tasks/CardCi';
import { TasksBoard } from '../client/src/tasks/TasksBoard';

// O CI do GitHub no cartão do quadro: marca do GitHub + um desenho por estado (não só cor), texto no title/aria-label, link do run só quando houver e for do GitHub.

const run = 'https://github.com/exemplo/loja/actions/runs/1';
const ci = (state: TaskCi['state'], over: Partial<TaskCi> = {}): TaskCi => ({ state, at: '2026-12-22T10:00:00.000Z', ...over });
const html = (c?: TaskCi) => renderToStaticMarkup(createElement(CardCi, { ci: c }));

const ana = { id: 'ana', name: 'Ana', role: 'Dev', portrait: null, updatedAt: '2026-12-22T10:00:00.000Z', servers: [], reportsTo: [] } as unknown as StaffProfile;
const task = (over: Partial<Task> = {}): Task =>
  ({ id: 't1', title: 'Exportar em CSV', description: 'x', status: 'done', staffId: 'ana', sessionId: 's1', plan: null, branch: null, pr: null, history: [], createdAt: '2026-12-22T09:00:00.000Z', updatedAt: new Date().toISOString(), ...over }) as Task;
const board = (over: Partial<Task>) =>
  renderToStaticMarkup(createElement(TasksBoard, { projectId: 'p', projectName: 'Projeto', staff: [ana], costs: null, onClose: () => {}, onOpenStaff: () => {}, onChanged: () => {}, initialTasks: [task(over)] }));

describe('CardCi', () => {
  it('os quatro estados têm texto e desenho próprios (não dependem só da cor)', () => {
    const marks = {
      queued: 'esperando o push',
      running: 'rodando os testes',
      success: 'passou',
      failure: 'falhou',
    } as const;
    const shapes = new Set<string>();
    for (const [state, text] of Object.entries(marks)) {
      const out = html(ci(state as TaskCi['state']));
      expect(out).toContain(`is-${state}`);
      expect(out).toContain(`aria-label="CI do GitHub: ${state === 'queued' ? 'mesclado, ' : ''}${text}"`);
      expect(out).toContain(`title="CI do GitHub: ${state === 'queued' ? 'mesclado, ' : ''}${text}"`);
      // a marca do GitHub (preenchida) + o desenho do estado (a segunda <svg>)
      expect(out.match(/<svg/g)).toHaveLength(2);
      shapes.add(out.replace(/^.*?<\/svg>/, '').replace(/class="[^"]*"/g, ''));
    }
    expect(shapes.size).toBe(4);
  });

  it('o estado infra (CI não rodou até o fim) é distinto dos quatro', () => {
    const out = html(ci('infra'));
    expect(out).toContain('is-infra');
    expect(out).toContain('não rodou até o fim');
    expect(out).not.toContain(html(ci('failure')).replace(/^.*?<\/svg>/, ''));
  });

  it('com link do GitHub: <a> que abre o run com noopener; sem link: só o ícone, sem <a>', () => {
    const linked = html(ci('running', { url: run }));
    expect(linked).toContain(`<a class="task-ci is-running`);
    expect(linked).toContain(`href="${run}"`);
    expect(linked).toContain('target="_blank"');
    expect(linked).toContain('rel="noopener noreferrer"');
    expect(linked).toContain('abrir no GitHub');
    const bare = html(ci('running'));
    expect(bare).not.toContain('<a ');
    expect(bare).not.toContain('href=');
    expect(bare).toContain('role="img"');
  });

  it('link que não é do GitHub é ignorado', () => {
    for (const url of ['https://evil.example/run', 'javascript:alert(1)', 'http://github.com/x']) {
      expect(html(ci('success', { url }))).not.toContain('href=');
    }
  });

  it('sem estado de CI: nada', () => {
    expect(html(undefined)).toBe('');
  });
});

describe('cartão do quadro com CI', () => {
  it('card com ci mostra o ícone com o estado; card sem ci fica igual (nenhum .task-ci)', () => {
    const withCi = board({ ci: ci('failure', { url: run }) });
    expect(withCi).toContain('class="task-ci is-failure');
    expect(withCi).toContain('aria-label="CI do GitHub: falhou · abrir no GitHub"');
    // fora do botão do cartão: link não cabe dentro de botão
    const card = withCi.slice(withCi.indexOf('<button class="task-card'), withCi.indexOf('</button>', withCi.indexOf('<button class="task-card')));
    expect(card).not.toContain('task-ci');

    const without = board({});
    expect(without).not.toContain('task-ci');
    expect(without).toContain('Exportar em CSV');
  });

  it('o link do selo fica fora de qualquer <button> e preso ao cartão (mesmo bloco, logo depois do botão)', () => {
    const out = board({ ci: ci('success', { url: run }) });
    const a = out.indexOf('<a class="task-ci');
    expect(a).toBeGreaterThan(-1);
    // nenhum <button> aberto na posição do <a>: o último <button ...> antes dele já fechou
    const openBefore = (out.slice(0, a).match(/<button[\s>]/g) ?? []).length;
    const closedBefore = (out.slice(0, a).match(/<\/button>/g) ?? []).length;
    expect(openBefore).toBe(closedBefore);
    // preso: entre o fim do botão do cartão e o selo não fecha nenhum bloco (o selo é do mesmo bloco do cartão, não do vão entre cartões)
    const cardStart = out.indexOf('<button class="task-card');
    expect(cardStart).toBeGreaterThan(-1);
    const cardEnd = out.indexOf('</button>', cardStart) + '</button>'.length;
    expect(cardEnd).toBeLessThanOrEqual(a);
    expect(out.slice(cardEnd, a)).not.toContain('</div>');
  });

  it('o selo mostra a palavra curta do estado (o title não aparece no toque)', () => {
    expect(board({ ci: ci('failure') })).toContain('<span class="task-ci-text">falhou</span>');
    expect(html(ci('success'))).toContain('<span class="task-ci-text">passou</span>');
  });
});
