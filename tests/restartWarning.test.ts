import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { RestartInterruptions } from '../shared/model';
import toolbar from '../client/src/i18n/toolbar';
import { hasWorkInProgress, RestartWarning, type RestartWarningMode } from '../client/src/toolbar/RestartWarning';

const list: RestartInterruptions = {
  chats: [
    { sessionId: 's1', staff: { id: 'a', name: 'Beakman' }, project: { id: 'p', name: 'claudios' }, task: { id: 't1', title: 'Aviso de reinício', role: 'work' }, busy: true, background: false },
    { sessionId: 's2', staff: null, project: { id: 'p', name: 'claudios' }, task: null, busy: false, background: true },
  ],
  tasks: [
    { id: 't1', title: 'Aviso de reinício', project: { id: 'p', name: 'claudios' }, kind: 'doing', staff: { id: 'a', name: 'Beakman' }, live: true },
    { id: 't2', title: 'Revisar login', project: { id: 'p', name: 'claudios' }, kind: 'review', staff: { id: 'b', name: 'Denzel' }, live: false },
  ],
};
const render = (mode: RestartWarningMode, working: { busy: number; background: number }, l: RestartInterruptions | null) =>
  renderToStaticMarkup(createElement(RestartWarning, { mode, working, list: l }));

describe('aviso de Reiniciar / Atualizar', () => {
  it('Reiniciar com trabalho: não perde, custo pequeno, quem é cortado e o que não volta', () => {
    const html = render('restart', { busy: 1, background: 1 }, list);
    expect(html).toContain('Você não perde o trabalho');
    expect(html).toContain('No Reiniciar, em geral pouco');
    expect(html).not.toContain('bem mais');
    expect(html).toContain('1 no meio de um turno');
    expect(html).toContain('Beakman');
    expect(html).toContain('Você'); // conversa direta
    expect(html).toContain('só segundo plano');
    expect(html).toContain('Tarefas em Fazendo');
    expect(html).toContain('Revisões em andamento');
    expect(html).toContain('Revisar login');
    expect(html).toContain('O que não volta sozinho');
    expect(html).toContain('<details');
    expect(html).not.toContain('npm run setup'); // só no Atualizar
  });

  it('Atualizar: destaca o custo maior em conversas longas e diz o que fazer se a instalação falhar', () => {
    const html = render('update', { busy: 1, background: 0 }, list);
    expect(html).toContain('bem mais');
    expect(html).toContain('conversas longas custam mais');
    expect(html).toContain('is-update');
    // Com o Club no ar o npm install não roda (trava do AGENTS.md): primeiro parar, depois o setup, sem "reinicie".
    expect(html).toContain('npm run daily:stop');
    expect(html).toContain('npm run setup');
    expect(html.indexOf('npm run daily:stop')).toBeLessThan(html.indexOf('npm run setup'));
    expect(html).not.toContain('e reinicie');
  });

  it('sem trabalho em andamento não renderiza nada (aviso curto, sem lista vazia)', () => {
    expect(render('restart', { busy: 0, background: 0 }, { chats: [], tasks: [] })).toBe('');
    expect(render('update', { busy: 0, background: 0 }, null)).toBe('');
    expect(hasWorkInProgress({ busy: 0, background: 0 }, { chats: [], tasks: [] })).toBe(false);
  });

  it('a lista não chegou: mostra as contagens e o que não volta, sem nomes', () => {
    const html = render('restart', { busy: 2, background: 0 }, null);
    expect(html).toContain('2 no meio de um turno');
    expect(html).toContain('O que não volta sozinho');
    expect(html).not.toContain('Conversas interrompidas');
  });

  it('o aviso existe nos três idiomas, sem texto vazio', () => {
    const cut = Object.keys(toolbar['pt-BR']).filter((k) => k.startsWith('toolbar.cut'));
    expect(cut.length).toBeGreaterThanOrEqual(15);
    for (const lang of ['pt-BR', 'en', 'es'] as const) {
      const m = toolbar[lang] as Record<string, string>;
      for (const k of cut) expect(m[k], `${lang} ${k}`).toBeTruthy();
      const fail = m['toolbar.cutInstallFail']!;
      expect(fail.indexOf('daily:stop'), lang).toBeGreaterThan(-1);
      expect(fail.indexOf('daily:stop'), lang).toBeLessThan(fail.indexOf('npm run setup'));
    }
  });
});
