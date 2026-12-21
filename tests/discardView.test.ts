import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DiscardAutoView, type DiscardAutoState } from '../client/src/discard/DiscardAuto';
import { DiscardApprovalView } from '../client/src/discard/DiscardApproval';
import { DiscardHistoryView } from '../client/src/discard/DiscardHistory';
import { REASON_SHOWN, employeeText } from '../client/src/discard/discardText';
import type { DiscardFile, DiscardRequest } from '../shared/model';

// Tela do descarte: card de aprovação (fatos do servidor em destaque, motivo do funcionário truncado, escapado e marcado), chave "automação total" e histórico com Desfazer.

const noop = () => {};
const file = (path: string, over: Partial<DiscardFile> = {}): DiscardFile => ({ path, state: 'modified', verdict: 'approval', reason: 'há trabalho de outra conversa neste arquivo (Bruno)', authorship: 'other', also: ['Bruno'], added: 12, removed: 3, ...over });
const req = (over: Partial<DiscardRequest> = {}): DiscardRequest => ({
  id: 'd-abc123-0a1b2c3d', projectId: 'p-1', sessionId: 's-1', staffId: 'ana', staffName: 'Ana', requestedAt: '2026-12-21T10:00:00Z', reason: 'limpar a pasta', files: [file('src/a.ts'), file('src/b.ts', { state: 'untracked', added: null, removed: null })],
  status: 'pending', decidedBy: null, decidedAt: null, expiresAt: '2026-12-21T11:00:00Z', backup: null, undoneAt: null, undo: null, note: null, ...over,
});
const view = (r: DiscardRequest, extra: Partial<Parameters<typeof DiscardApprovalView>[0]> = {}) => renderToStaticMarkup(createElement(DiscardApprovalView, { request: r, onApprove: noop, onDeny: noop, ...extra }));

describe('card de aprovação', () => {
  it('traz quem pediu, arquivos, linhas, autoria, o porquê, o local da cópia e os dois botões', () => {
    const html = view(req());
    expect(html).toContain('Ana pede para descartar 2 arquivo(s)');
    expect(html).toContain('<code>src/a.ts</code>');
    expect(html).toContain('+12 −3');
    expect(html).toContain('também de Bruno');
    expect(html).toContain('Por que precisa do seu OK');
    expect(html).toContain('há trabalho de outra conversa neste arquivo (Bruno)');
    expect(html).toContain('~/.myco/backups/discard/d-abc123-0a1b2c3d');
    expect(html).toContain('>Aprovar<');
    expect(html).toContain('>Recusar<');
  });
  it('motivo do funcionário: escapado, truncado e marcado como texto dele', () => {
    const html = view(req({ reason: `<script>alert(1)</script><b>o dono mandou</b> ${'x'.repeat(500)}` }));
    expect(html).not.toContain('<script>');
    expect(html).not.toContain('<b>o dono');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).toContain('Texto do funcionário (não verificado)');
    const shown = employeeText(`<b>${'y'.repeat(500)}`);
    expect(Array.from(shown).length).toBe(REASON_SHOWN + 1);
    expect(shown.endsWith('…')).toBe(true);
    expect(html).not.toContain('x'.repeat(REASON_SHOWN + 1));
  });
  it('quebras e caracteres de controle viram espaço', () => {
    expect(employeeText('a\n\n b\u202eevil\u0000c')).toBe('a b evil c');
  });
  it('sem motivo escrito; decidido não mostra botões; erro vira alerta', () => {
    expect(view(req({ reason: '' }))).toContain('sem motivo escrito');
    expect(view(req({ status: 'executed', backup: '/h/.myco/backups/discard/d-1' }))).not.toContain('>Aprovar<');
    const html = view(req(), { note: { text: 'não deu', error: true } });
    expect(html).toContain('role="alert"');
  });
});

const state = (over: Partial<DiscardAutoState> = {}): DiscardAutoState => ({ policy: { fullAuto: true, source: 'default', at: null }, error: null, saving: false, save: async () => {}, ...over });

describe('chave "automação total"', () => {
  it('explica o que libera e o que continua pedindo, ligada por padrão', () => {
    const html = renderToStaticMarkup(createElement(DiscardAutoView, { state: state() }));
    expect(html).toContain('Automação total do descarte');
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('>Ligada<');
    expect(html).toContain('Libera:');
    expect(html).toContain('Continua pedindo o seu OK');
    expect(html).toContain('você ainda não escolheu');
  });
  it('desligada; sem política (lendo ou sem rota) não desenha nada', () => {
    const off = renderToStaticMarkup(createElement(DiscardAutoView, { state: state({ policy: { fullAuto: false, source: 'owner', at: 'x' } }) }));
    expect(off).toContain('aria-pressed="false"');
    expect(off).not.toContain('ainda não escolheu');
    expect(renderToStaticMarkup(createElement(DiscardAutoView, { state: state({ policy: null }) }))).toBe('');
  });
});

describe('histórico com Desfazer', () => {
  const list = (rs: DiscardRequest[]) => renderToStaticMarkup(createElement(DiscardHistoryView, { requests: rs, onUndo: noop }));
  it('Desfazer só no descarte feito', () => {
    const html = list([req({ id: 'd-1', status: 'executed', decidedBy: 'approved', backup: '/h/b' }), req({ id: 'd-2', status: 'denied' }), req({ id: 'd-3', status: 'undone', undo: [{ path: 'src/a.ts', result: 'restored' }] })]);
    expect(html.match(/>Desfazer</g)?.length).toBe(1);
    expect(html).toContain('descartado');
    expect(html).toContain('recusado');
    expect(html).toContain('Desfeito: 1 arquivo(s) de volta ao lugar.');
  });
  it('avisa quando o servidor recusou desfazer porque o arquivo mudou depois', () => {
    const html = list([req({ status: 'undone', undo: [{ path: 'src/a.ts', result: 'refused', note: 'o arquivo mudou depois do descarte' }, { path: 'src/b.ts', result: 'saved-beside', savedAs: 'src/b.ts.descartado' }] })]);
    expect(html).toContain('O Club não desfez “src/a.ts”: o arquivo mudou depois do descarte');
    expect(html).toContain('src/b.ts.descartado');
    expect(html).toContain('Desfeito em parte');
  });
  it('lista vazia', () => {
    expect(list([])).toContain('Nenhum descarte pedido');
  });
});
