import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ActionsMeterBadgeView } from '../client/src/actionsMeter/ActionsMeterBadge';
import { ActionsMeterControlView } from '../client/src/actionsMeter/ActionsMeterControl';
import { meterBadge, meterLevel, type MeterView } from '../client/src/actionsMeter/meterRules';
import { route } from '../scripts/preview/mockApi';

// Medidor de minutos do GitHub Actions na tela: as regras do selo (oculto, falta autorizar, %, sem permissão, erro; atenção a partir de 75%, alerta a partir de 90%)
// e o passo de autorização das Configurações. O servidor está em tests/actionsMeter.test.ts.

const ok = (percent: number | null, over: Partial<Extract<MeterView, { state: 'ok' }>> = {}): MeterView => ({ state: 'ok', percent, used: 2208, included: 2400, unit: 'min', note: null, readAt: '2026-12-29T10:00:00.000Z', ...over });
const badge = (view: MeterView | null | undefined) => renderToStaticMarkup(createElement(ActionsMeterBadgeView, { view }));
const control = (view: MeterView | null | undefined, copied = false) => renderToStaticMarkup(createElement(ActionsMeterControlView, { view, copied, onCopy: () => {} }));

describe('meterLevel', () => {
  it('atenção em 75 e alerta em 90 (limites inclusivos)', () => {
    expect([0, 74, 75, 89, 90, 100].map(meterLevel)).toEqual(['normal', 'normal', 'attention', 'attention', 'alert', 'alert']);
  });
});

describe('meterBadge', () => {
  it('oculto: desligado, sem leitura, servidor sem a rota e "ligado sem %"', () => {
    expect(meterBadge({ state: 'desligado' })).toBeNull();
    expect(meterBadge(undefined)).toBeNull();
    expect(meterBadge(null)).toBeNull();
    expect(meterBadge(ok(null, { note: 'nenhum projeto com repositório privado: nada a medir' }))).toBeNull();
  });

  it('cada estado vira um selo próprio', () => {
    expect(meterBadge({ state: 'falta-autorizar', command: 'gh auth refresh', code: null, url: null })).toEqual({ kind: 'auth' });
    expect(meterBadge({ state: 'sem-permissao', reason: 'x' })).toEqual({ kind: 'no-permission', reason: 'x' });
    expect(meterBadge({ state: 'erro', reason: 'y' })).toEqual({ kind: 'error', reason: 'y' });
    expect(meterBadge(ok(80))).toMatchObject({ kind: 'percent', percent: 80, level: 'attention' });
  });
});

describe('ActionsMeterBadgeView', () => {
  it('desligado ou sem %: nada no HTML', () => {
    expect(badge({ state: 'desligado' })).toBe('');
    expect(badge(ok(null))).toBe('');
    expect(badge(undefined)).toBe('');
  });

  it('92%: nível de alerta, o % visível e a frase inteira no title e no aria-label', () => {
    const html = badge(ok(92));
    expect(html).toContain('data-level="alert"');
    expect(html).toContain('>92%<');
    expect(html).toContain('title="Minutos do GitHub Actions: 92% da cota do mês (2208 de 2400 min). Alerta: a cota está quase no fim."');
    expect(html).toContain('aria-label="Minutos do GitHub Actions: 92% da cota do mês');
  });

  it('50%, 75% e 100%: normal, atenção e cota acabada', () => {
    expect(badge(ok(50))).toContain('data-level="normal"');
    expect(badge(ok(75))).toContain('data-level="attention"');
    expect(badge(ok(75))).toContain('A cota está acabando.');
    expect(badge(ok(100))).toContain('A cota acabou: o que passar disso é cobrado.');
  });

  it('sem unidade ou sem cota inclusa: o % aparece sem o parêntese de minutos', () => {
    const html = badge(ok(60, { used: null, included: null, unit: null }));
    expect(html).toContain('60% da cota do mês.');
    expect(html).not.toContain('(');
  });

  it('falta autorizar, sem permissão e erro: só o desenho (sem número), com a frase no title', () => {
    const auth = badge({ state: 'falta-autorizar', command: 'c', code: null, url: null });
    expect(auth).toContain('data-level="auth"');
    expect(auth).toContain('falta autorizar o gh');
    expect(auth).not.toContain('meter-badge-num');
    const noPerm = badge({ state: 'sem-permissao', reason: 'os repositórios privados são de organização' });
    expect(noPerm).toContain('data-level="no-permission"');
    expect(noPerm).toContain('sem permissão. os repositórios privados são de organização');
    const err = badge({ state: 'erro', reason: 'o gh desta máquina não está logado' });
    expect(err).toContain('data-level="error"');
    expect(err).toContain('o gh desta máquina não está logado');
  });

  it('o texto do servidor entra escapado', () => {
    expect(badge({ state: 'erro', reason: '<img src=x onerror=alert(1)>' })).not.toContain('<img');
  });
});

describe('ActionsMeterControlView', () => {
  const needs = (code: string | null, url: string | null): MeterView => ({ state: 'falta-autorizar', command: 'gh auth refresh -h github.com -s user', code, url });

  it('falta autorizar: mostra o código, o link da página do GitHub e o comando de reserva', () => {
    const html = control(needs('ABCD-1234', 'https://github.com/login/device'));
    expect(html).toContain('ABCD-1234');
    expect(html).toContain('href="https://github.com/login/device"');
    expect(html).toContain('gh auth refresh -h github.com -s user');
    expect(html).toContain('aria-label="Copiar comando"');
  });

  it('sem código ainda: só o comando; endereço fora do GitHub não vira link', () => {
    const none = control(needs(null, null));
    expect(none).not.toContain('Código');
    expect(none).toContain('gh auth refresh');
    expect(control(needs('ABCD-1234', 'https://evil.example/login/device'))).not.toContain('href=');
    expect(control(needs('ABCD-1234', 'https://github.com.evil.example/login/device'))).not.toContain('href=');
  });

  it('estados de leitura', () => {
    expect(control(undefined)).toContain('Lendo');
    expect(control({ state: 'desligado' })).toBe('');
    expect(control(null)).toBe('');
    expect(control(ok(92))).toContain('92% da cota do mês (2208 de 2400 min)');
    expect(control(ok(null, { note: 'ainda sem leitura' }))).toContain('sem % para mostrar agora: ainda sem leitura');
    expect(control({ state: 'sem-permissao', reason: 'r1' })).toContain('Sem permissão: r1');
    expect(control({ state: 'erro', reason: 'r2' })).toContain('role="alert"');
  });
});

describe('prévia (npm run preview:ui)', () => {
  it('a rota do medidor devolve 92% e a config liga a opção', () => {
    expect(route('GET', '/api/actions-meter').body).toMatchObject({ state: 'ok', percent: 92 });
    expect(route('GET', '/api/config').body).toMatchObject({ actionsMeter: true });
  });
});
