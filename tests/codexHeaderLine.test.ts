import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CodexUsage } from '../shared/model';
import { CodexUsageLine } from '../client/src/toolbar/Toolbar';

// Linha do Codex no header geral: o status de login é um elemento só (texto verde "Codex Conectado" ou botão vermelho
// "Codex desconectado - Entrar"), sem ícone; o botão "Instalar" aparece sozinho quando não há Codex.

const base: CodexUsage = { connected: false, reason: null, detail: null, limits: [], updatedAt: null, version: null, upgradeCommand: null };
const html = (codex: Partial<CodexUsage>) => renderToStaticMarkup(createElement(CodexUsageLine, { codex: { ...base, ...codex } }));

describe('linha do Codex no header', () => {
  it('não instalado: botão de instalar, sem o status de login', () => {
    const out = html({ reason: 'not_installed' });
    expect(out).toContain('btn-login');
    expect(out).not.toContain('conn-status');
    expect(out).not.toContain('conn-off');
  });

  it('instalado e sem login: só o botão vermelho "Codex desconectado - Entrar", sem ícone', () => {
    const out = html({ reason: 'not_logged_in' });
    expect(out).toContain('<button type="button" class="conn-status conn-off"');
    expect(out).toContain('Codex desconectado - Entrar');
    expect(out).toContain('aria-label="Codex desconectado - Entrar');
    expect(out).toContain('Codex · Entrar');
    expect(out).not.toContain('<svg');
    expect(out).not.toContain('btn-login');
  });

  it('conectado: só o texto verde "Codex Conectado", sem botão nem ícone', () => {
    const out = html({ connected: true, version: { installed: '0.5.0', latest: null, outdated: false } as CodexUsage['version'] });
    expect(out).toContain('<span class="conn-status conn-ok"');
    expect(out).toContain('Codex Conectado');
    expect(out).toContain('aria-label="Codex conectado (0.5.0)"');
    expect(out).not.toContain('<button');
    expect(out).not.toContain('<svg');
  });

  it('lendo pela primeira vez não pisca vermelho; erro vira texto vermelho sem botão', () => {
    const loading = html({ reason: 'loading' });
    expect(loading).toContain('conn-wait');
    expect(loading).not.toContain('conn-off');
    const error = html({ reason: 'error' });
    expect(error).toContain('<span class="conn-status conn-off"');
    expect(error).not.toContain('<button');
  });
});
