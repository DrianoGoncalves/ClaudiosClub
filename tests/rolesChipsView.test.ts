import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { BUILTIN_ROLES, type RoleEntry } from '../shared/roles';

// O vitest roda sem DOM: o portal vira o próprio conteúdo para dar para renderizar a tela.
vi.mock('react-dom', async (orig) => ({ ...(await orig<typeof import('react-dom')>()), createPortal: (c: unknown) => c }));
vi.stubGlobal('document', { body: {}, documentElement: {}, querySelector: () => null });
const { RolesScreen, RoleChips, changedFromBuiltin, modelShort } = await import('../client/src/toolbar/RolesEditor');

const base = BUILTIN_ROLES.find((r) => r.id === 'orquestrador')!;
const entry = (over: Partial<RoleEntry> = {}): RoleEntry => ({ ...base, builtin: true, edited: false, isDefault: false, ...over });

describe('Cargos: chips de modelo e esforço', () => {
  it('mostra motor, modelo, esforço e origem no card', () => {
    const html = renderToStaticMarkup(createElement(RoleChips, { r: entry() }));
    expect(html).toContain('is-engine');
    expect(html).toContain('>Claude<');
    expect(html).toContain('>Opus<');
    expect(html).toContain('title="Opus (mais recente)"');
    expect(html).toContain('High');
    expect(html).toContain('>pronto<');
    expect(html).not.toContain('is-changed');
  });

  it('pronto editado: destaca o que mudou e põe o original no hover', () => {
    const r = entry({ edited: true, model: 'sonnet', effort: null });
    expect(changedFromBuiltin(r)).toMatchObject({ model: true, effort: true });
    const html = renderToStaticMarkup(createElement(RoleChips, { r }));
    expect(html).toContain('>Sonnet<');
    expect(html).toContain('original: Opus (mais recente)');
    expect(html).toContain('original: High');
    expect(html.match(/is-changed/g)!.length).toBe(3); // modelo, esforço e a origem "editado"
  });

  it('editado sem mexer em modelo/esforço: só a origem fica destacada', () => {
    const html = renderToStaticMarkup(createElement(RoleChips, { r: entry({ edited: true }) }));
    expect(html.match(/is-changed/g)!.length).toBe(1);
    expect(html).not.toContain('original:');
  });

  it('cargo seu e sem esforço: origem "seu" e esforço em tom apagado, sem destaque de ajuste', () => {
    const r = entry({ id: 'meu', label: 'Meu', builtin: false, effort: null });
    expect(changedFromBuiltin(r).was).toBeNull();
    const html = renderToStaticMarkup(createElement(RoleChips, { r }));
    expect(html).toContain('is-dim');
    expect(html).toContain('>seu<');
    expect(html).not.toContain('is-changed');
  });

  it('o nome curto do modelo corta o sufixo entre parênteses', () => {
    expect(modelShort('opus')).toBe('Opus');
    expect(modelShort('')).toBe('Padrão do Claude Code');
    expect(modelShort('claude-x-1')).toBe('claude-x-1');
  });

  it('a tela mostra selo e chips por cargo, e o selo "padrão" só no cargo padrão', () => {
    const roles = [entry({ isDefault: true }), entry({ id: 'x', label: 'Outro', builtin: false })];
    const html = renderToStaticMarkup(createElement(RolesScreen, { roles, onClose: () => {} }));
    expect(html.match(/role-seal/g)!.length).toBe(2);
    expect(html.match(/role-chips/g)!.length).toBe(2);
    expect(html.match(/role-chip is-default/g)!.length).toBe(1);
    expect(html).toContain('roles-card is-default');
  });
});
