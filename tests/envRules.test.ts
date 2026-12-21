import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { EnvVault } from '../client/src/files/EnvVault';
import { REVEAL_MS, isEnvPath, valueRows, varNameProblem } from '../client/src/files/envRules';

describe('quais arquivos abrem no cofre', () => {
  it('aceita .env e .env.*, em qualquer pasta e caixa', () => {
    for (const p of ['.env', '.env.local', '.env.production', 'api/.env', 'a/b/.ENV', '.env.example']) expect(isEnvPath(p), p).toBe(true);
  });

  it('chave e certificado seguem só com abrir fora', () => {
    for (const p of ['.env.pem', '.env.key', 'x/.env.p12', 'id.pem', 'server.key', 'cert.pfx']) expect(isEnvPath(p), p).toBe(false);
  });

  it('não pega nome parecido', () => {
    for (const p of ['env', 'my.env', '.envrc', 'env.ts', '.env/ok.txt', '']) expect(isEnvPath(p), p).toBe(false);
  });
});

describe('nome de variável nova', () => {
  it('barra vazio, inválido e repetido', () => {
    expect(varNameProblem('', [])).toBe('empty');
    expect(varNameProblem('   ', [])).toBe('empty');
    expect(varNameProblem('1ABC', [])).toBe('invalid');
    expect(varNameProblem('A-B', [])).toBe('invalid');
    expect(varNameProblem('A B', [])).toBe('invalid');
    expect(varNameProblem('API_KEY', ['API_KEY'])).toBe('exists');
  });

  it('aceita letras, números, _ e ponto', () => {
    expect(varNameProblem('API_KEY', ['OUTRA'])).toBeNull();
    expect(varNameProblem('_x.y1', [])).toBeNull();
    expect(varNameProblem(' DB_URL ', [])).toBeNull();
  });
});

describe('cofre na tela', () => {
  it('o prazo do valor revelado é de 30 s', () => {
    expect(REVEAL_MS).toBe(30_000);
  });

  it('o campo do valor tem de 1 a 6 linhas', () => {
    expect(valueRows('')).toBe(1);
    expect(valueRows('a\nb\nc')).toBe(3);
    expect(valueRows('1\n2\n3\n4\n5\n6\n7\n8')).toBe(6);
  });

  it('abre sem valor nenhum na tela e com o aviso das extensões', () => {
    const html = renderToStaticMarkup(createElement(EnvVault, { projectId: 'p', path: '.env', outside: { busy: false, onOpen: () => {} } }));
    expect(html).toContain('env-notice');
    expect(html).not.toContain('<textarea');
    expect(html).not.toContain('type="password"');
  });
});
