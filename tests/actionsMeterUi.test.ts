import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ActionsMeterBadgeView } from '../client/src/actionsMeter/ActionsMeterBadge';
import { ActionsMeterControlView } from '../client/src/actionsMeter/ActionsMeterControl';
import { meterBadge, meterLevel, type MeterResponse, type MeterView } from '../client/src/actionsMeter/meterRules';
import { route } from '../scripts/preview/mockApi';

// Medidor de minutos do GitHub Actions na tela: as regras do selo (oculto, falta autorizar, %, sem permissão, erro; atenção a partir de 75%, alerta a partir de 90%)
// e o passo de autorização das Configurações. O servidor está em tests/actionsMeter.test.ts.

const ok = (percent: number | null, over: Partial<Extract<MeterView, { state: 'ok' }>> = {}): MeterView => ({ state: 'ok', percent, used: 2208, included: 2400, unit: 'min', note: null, readAt: '2026-12-29T10:00:00.000Z', ...over });
/** Os projetos de teste: `priv` tem repositório privado; `pub` é público (ou de privacidade desconhecida) e não entra na lista. */
const PRIV = 'priv';
const PUB = 'pub';
const resp = (view: MeterView): MeterResponse => ({ ...view, privateProjectIds: [PRIV] });
const rules = (view: MeterView | null | undefined, projectId = PRIV) => meterBadge(view ? resp(view) : view, projectId);
const badge = (view: MeterView | null | undefined, projectId = PRIV) => renderToStaticMarkup(createElement(ActionsMeterBadgeView, { view: view ? resp(view) : view, projectId }));
const control = (view: MeterView | null | undefined, copied = false) => renderToStaticMarkup(createElement(ActionsMeterControlView, { view, copied, onCopy: () => {} }));

describe('meterLevel', () => {
  it('atenção em 75 e alerta em 90 (limites inclusivos)', () => {
    expect([0, 74, 75, 89, 90, 100].map(meterLevel)).toEqual(['normal', 'normal', 'attention', 'attention', 'alert', 'alert']);
  });
});

describe('meterBadge', () => {
  it('oculto: desligado, sem leitura, servidor sem a rota e "ligado sem %"', () => {
    expect(rules({ state: 'desligado' })).toBeNull();
    expect(rules(undefined)).toBeNull();
    expect(rules(null)).toBeNull();
    expect(rules(ok(null, { note: 'nenhum projeto com repositório privado: nada a medir' }))).toBeNull();
  });

  it('cada estado vira um selo próprio', () => {
    expect(rules({ state: 'falta-autorizar', command: 'gh auth refresh', code: null, url: null })).toEqual({ kind: 'auth' });
    expect(rules({ state: 'sem-permissao', reason: 'x' })).toEqual({ kind: 'no-permission', reason: 'x' });
    expect(rules({ state: 'erro', reason: 'y' })).toEqual({ kind: 'error', reason: 'y' });
    expect(rules(ok(80))).toMatchObject({ kind: 'percent', percent: 80, level: 'attention' });
  });

  it('repositório público (fora da lista de privados): sem selo em nenhum estado, mesmo com % calculado', () => {
    for (const view of [ok(92), ok(80), ok(50), { state: 'falta-autorizar', command: 'c', code: null, url: null } as MeterView, { state: 'erro', reason: 'y' } as MeterView]) {
      expect(rules(view, PUB)).toBeNull();
      expect(rules(view, PRIV)).not.toBeNull();
    }
  });

  it('resposta sem a lista (servidor antigo) ou com a lista vazia: nenhum projeto mostra o selo', () => {
    expect(meterBadge(ok(92) as MeterResponse, PRIV)).toBeNull();
    expect(meterBadge({ ...ok(92), privateProjectIds: [] }, PRIV)).toBeNull();
  });
});

describe('ActionsMeterBadgeView', () => {
  it('desligado ou sem %: nada no HTML', () => {
    expect(badge({ state: 'desligado' })).toBe('');
    expect(badge(ok(null))).toBe('');
    expect(badge(undefined)).toBe('');
  });

  it('projeto público: nada no HTML (mesmo a 92%); projeto privado: o selo com o mesmo estado', () => {
    expect(badge(ok(92), PUB)).toBe('');
    expect(badge({ state: 'sem-permissao', reason: 'r' }, PUB)).toBe('');
    expect(badge(ok(92), PRIV)).toContain('data-level="alert"');
    expect(badge(ok(75), PRIV)).toContain('data-level="attention"');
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
    expect(route('GET', '/api/actions-meter').body).toMatchObject({ state: 'ok', percent: 92, privateProjectIds: ['-exemplo-loja-demo'] });
    expect(route('GET', '/api/config').body).toMatchObject({ actionsMeter: true });
  });
});
