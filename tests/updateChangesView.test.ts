import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UpdateLocalChanges } from '../shared/model';
import { UpdateBlockedPanel, UpdateDiscardedNotice } from '../client/src/toolbar/UpdateChanges';

const changes: UpdateLocalChanges = {
  target: 'v1.7.0',
  head: 'abc1234',
  allIntegrated: false,
  backupRoot: '/home/x/.myco/update-backups',
  files: [
    { path: 'server/a.ts', state: 'modified', kind: 'integrated', why: 'history', reason: 'A versão já traz.', touched: true },
    { path: 'client/b.css', state: 'modified', kind: 'own', why: 'differs', reason: 'Só existe aqui.', touched: true },
  ],
};

describe('tela do Atualizar travado', () => {
  it('lista os arquivos classificados, avisa o que se perde e mostra a cópia e o botão', () => {
    const html = renderToStaticMarkup(createElement(UpdateBlockedPanel, { changes, busy: false, error: null, onDiscard: () => {} }));
    expect(html).toContain('server/a.ts');
    expect(html).toContain('client/b.css');
    expect(html).toContain('já está na versão nova');
    expect(html).toContain('mudança sua');
    expect(html).toContain('1 mudança(s) sua(s) saem da pasta');
    expect(html).toContain('/home/x/.myco/update-backups');
    expect(html).toContain('Descartar e atualizar');
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });
  it('desliga o botão enquanto trabalha e quando há arquivo que não descarta', () => {
    const busy = renderToStaticMarkup(createElement(UpdateBlockedPanel, { changes, busy: true, error: 'falhou', onDiscard: () => {} }));
    expect(busy).toMatch(/<button[^>]*disabled/);
    expect(busy).toContain('falhou');
    const stuck: UpdateLocalChanges = { ...changes, files: [{ path: 'novo.ts', state: 'other', kind: 'own', why: 'unsupported', reason: 'arquivo novo', touched: false }] };
    const html = renderToStaticMarkup(createElement(UpdateBlockedPanel, { changes: stuck, busy: false, error: null, onDiscard: () => {} }));
    expect(html).toMatch(/<button[^>]*disabled/);
    expect(html).toContain('git stash');
  });
});

describe('aviso do que o Atualizar descartou', () => {
  it('mostra os arquivos, o que era mudança própria e onde ficou a cópia', () => {
    const html = renderToStaticMarkup(createElement(UpdateDiscardedNotice, { discarded: { files: ['server/a.ts', 'client/b.css'], own: ['client/b.css'], backup: '/home/x/.myco/update-backups/2026' } }));
    expect(html).toContain('O Atualizar descartou arquivos');
    expect(html).toContain('server/a.ts');
    expect(html).toContain('client/b.css');
    expect(html).toContain('mudança sua');
    expect(html).toContain('/home/x/.myco/update-backups/2026');
    expect(html).not.toContain('<button');
  });
});
