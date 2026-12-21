import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UpdateDoneNotice, UpdateFailureNotice, WhenFreeWaiting } from '../shared/model';
import { RestartWarning } from '../client/src/toolbar/RestartWarning';
import { AutoUpdateToggle } from '../client/src/toolbar/UpdateNotice';
import { DoneView, EndedView, FailureView, WaitingView } from '../client/src/toolbar/WhenFreeBanner';
import { formatRemaining, leftCount, nextReloadArmed, shouldReload } from '../client/src/toolbar/whenFree';

const noop = () => {};
const waiting = (over: Partial<WhenFreeWaiting> = {}): WhenFreeWaiting => ({
  mode: 'manual', action: 'update', phase: 'waiting', target: 'v1.7.0', since: '2026-12-21T10:00:00Z', deadline: '2026-12-21T10:30:00Z', holding: true,
  left: { busy: 2, background: 1, inFlight: 0, operations: [] }, sessionIds: [], waitingOwner: 0, freeSince: null, ...over,
});

describe('Reiniciar/Atualizar quando todos ficarem livres (tela)', () => {
  it('1. o aviso com trabalho em andamento oferece esperar (marcado) e agora', () => {
    for (const mode of ['restart', 'update'] as const) {
      const html = renderToStaticMarkup(createElement(RestartWarning, { mode, working: { busy: 1, background: 0 }, list: null, onChoose: noop }));
      expect(html).toContain('Esperar todos ficarem livres (recomendado)');
      expect(html).toContain('>Agora<');
      expect(html).toMatch(/type="radio"[^>]*checked=""[^>]*\/><span><strong>Esperar/);
    }
    // sem trabalho em andamento não há o que escolher
    expect(renderToStaticMarkup(createElement(RestartWarning, { mode: 'restart', working: { busy: 0, background: 0 }, list: null, onChoose: noop }))).toBe('');
    // sem o vigia (sem onChoose) não oferece espera
    expect(renderToStaticMarkup(createElement(RestartWarning, { mode: 'update', working: { busy: 1, background: 0 }, list: null }))).not.toContain('Esperar todos');
  });

  it('2. a espera mostra quantos faltam, tempo restante, aplicar agora e cancelar', () => {
    const w = waiting();
    const html = renderToStaticMarkup(createElement(WaitingView, { waiting: w, nowMs: Date.parse('2026-12-21T10:20:00Z'), onApplyNow: noop, onCancel: noop }));
    expect(leftCount(w.left)).toBe(3);
    expect(html).toContain('para atualizar para v1.7.0');
    expect(html).toContain('Faltam 3');
    expect(html).toContain('2 no meio de um turno');
    expect(html).toContain('Tempo restante: 10:00');
    expect(html).toContain('Aplicar agora');
    expect(html).toContain('Cancelar');
    expect(formatRemaining('2026-12-21T10:30:00Z', Date.parse('2026-12-21T10:29:18Z'))).toBe('0:42');
    // aplicando: sem botões
    const applying = renderToStaticMarkup(createElement(WaitingView, { waiting: waiting({ phase: 'applying' }), nowMs: 0, onApplyNow: noop, onCancel: noop }));
    expect(applying).not.toContain('Aplicar agora');
    expect(applying).toContain('fechado para trabalho novo');
    // automático: sem prazo
    const auto = renderToStaticMarkup(createElement(WaitingView, { waiting: waiting({ mode: 'auto', deadline: null }), nowMs: 0, onApplyNow: noop, onCancel: noop }));
    expect(auto).toContain('Atualização automática para v1.7.0');
    expect(auto).toContain('Sem prazo');
    expect(renderToStaticMarkup(createElement(EndedView, { ended: { kind: 'timeout', mode: 'manual', action: 'restart', at: 'x' }, onDismiss: noop }))).toContain('Passou o prazo');
  });

  it('3. o interruptor da atualização automática vem desligado, com a explicação', () => {
    const html = renderToStaticMarkup(createElement(AutoUpdateToggle, { daemon: true, initial: false }));
    expect(html).toContain('Atualizar sozinho quando todos estiverem livres');
    expect(html).toContain('Desligado por padrão');
    expect(html).toContain('não corta ninguém');
    expect(html).not.toMatch(/checked/);
    expect(renderToStaticMarkup(createElement(AutoUpdateToggle, { daemon: false, initial: true }))).toMatch(/checked/);
    expect(renderToStaticMarkup(createElement(AutoUpdateToggle, { daemon: false, initial: false }))).toContain('não há reinício');
  });

  it('4. "atualização feita" mostra de, para e as novidades', () => {
    const done: UpdateDoneNotice = { from: 'v1.6.5', to: 'v1.7.0', at: 'x', mode: 'auto', installed: false, notes: 'Esperar para atualizar', commits: [{ hash: 'abc1234', subject: 'Tela de espera', at: 'x' }] };
    const html = renderToStaticMarkup(createElement(DoneView, { done, onSeen: noop }));
    expect(html).toContain('Atualizado (v1.6.5 → v1.7.0)');
    expect(html).toContain('sozinho');
    expect(html).toContain('Esperar para atualizar');
    expect(html).toContain('abc1234');
    expect(html).toContain('Entendi');
    // manual imediato (guardado pela tela): sem modo
    expect(renderToStaticMarkup(createElement(DoneView, { done: { from: 'a', to: 'b', notes: null, commits: [] }, onSeen: noop }))).toContain('O Club se atualizou.');
  });

  it('5. a falha mostra o motivo e o que fazer', () => {
    const failure: UpdateFailureNotice = { at: 'x', mode: 'auto', action: 'update', target: 'v1.7.0', kind: 'install', error: 'npm install falhou', changedCode: true, hint: 'Pare o Club e rode npm run setup.' };
    const html = renderToStaticMarkup(createElement(FailureView, { failure, onSeen: noop }));
    expect(html).toContain('A atualização automática não foi feita');
    expect(html).toContain('Motivo: npm install falhou');
    expect(html).toContain('já está no disco');
    expect(html).toContain('O que fazer: Pare o Club e rode npm run setup.');
    expect(html).toContain('role="alert"');
  });
});

describe('recarregar quando o servidor novo sobe (depois da espera)', () => {
  it('startedAt igual não recarrega; diferente recarrega; só uma vez; sem leitura não recarrega', () => {
    expect(shouldReload('t1', 't1')).toBe(false);
    expect(shouldReload('t1', 't2')).toBe(true);
    expect(shouldReload('t1', 't2', true)).toBe(false); // sem laço
    expect(shouldReload(null, 't2')).toBe(false);
    expect(shouldReload('t1', null)).toBe(false);
  });
});

describe('vigia de recarga (quando liga e quando continua ligada)', () => {
  const loaded = Date.parse('2026-12-21T10:00:00Z');
  it('1. espera → null continua ligada', () => {
    let armed = nextReloadArmed(false, { waiting: true, doneAt: null }, loaded);
    expect(armed).toBe(true);
    armed = nextReloadArmed(armed, { waiting: false, doneAt: null }, loaded); // servidor novo: waiting null
    expect(armed).toBe(true);
  });
  it('2. done novo (posterior ao carregamento) liga, mesmo sem ter visto a espera', () => {
    expect(nextReloadArmed(false, { waiting: false, doneAt: '2026-12-21T10:05:00Z' }, loaded)).toBe(true);
  });
  it('3. done antigo, já presente no carregamento, não liga', () => {
    expect(nextReloadArmed(false, { waiting: false, doneAt: '2026-12-21T09:00:00Z' }, loaded)).toBe(false);
    expect(nextReloadArmed(false, { waiting: false, doneAt: null }, loaded)).toBe(false);
  });
  it('4. startedAt igual não recarrega e não entra em laço', () => {
    expect(shouldReload('t1', 't1')).toBe(false);
    expect(shouldReload('t1', 't2')).toBe(true);
    expect(shouldReload('t1', 't2', true)).toBe(false);
  });
});
