import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemorySuggestion } from '../client/src/api';
import staffMsgs from '../client/src/i18n/staff';
import { MemoryReview, MemoryReviewBody } from '../client/src/staff/MemoryReview';
import { groupByFile, lineRange, onReviewToggle, type ReviewState } from '../client/src/staff/reviewSuggestions';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Sugestões do avaliador de memória na ficha (rota `memory-review` do servidor): lista agrupada por arquivo, gravidade alta primeiro, estado vazio e
// leitura só ao abrir a seção.

const html = (el: ReturnType<typeof createElement>) => renderToStaticMarkup(el);
const noop = () => {};
const sug = (over: Partial<MemorySuggestion> = {}): MemorySuggestion => ({ arquivo: '.myco/staff/ada.memory.md', linha: 3, tipo: 'referencia', gravidade: 'media', motivo: 'Cita a tarefa t-aaaaaa, que não existe no quadro.', ...over });
const body = (state: ReviewState) => html(createElement(MemoryReviewBody, { state, onJump: noop }));

describe('lista de sugestões', () => {
  const items = [
    sug({ gravidade: 'baixa', linha: 9, tipo: 'git', motivo: 'Tem um hash de commit nesta linha.' }),
    sug({ arquivo: 'memória pessoal', gravidade: 'alta', linha: 4, tipo: 'segredo', motivo: 'Parece uma credencial escrita na memória.' }),
    sug({ gravidade: 'media', linha: 3 }),
  ];

  it('agrupa por arquivo, com a gravidade alta (possível segredo) primeiro', () => {
    const groups = groupByFile(items);
    expect(groups.map((g) => g.arquivo)).toEqual(['memória pessoal', '.myco/staff/ada.memory.md']);
    expect(groups[1]?.items.map((s) => s.gravidade)).toEqual(['media', 'baixa']);
    const out = body({ kind: 'ready', items });
    expect(out.indexOf('is-alta')).toBeLessThan(out.indexOf('is-media'));
    expect(out.indexOf('is-media')).toBeLessThan(out.indexOf('is-baixa'));
    expect(out).toContain('Parece uma credencial escrita na memória.');
    expect(out).toContain('linha 4');
  });

  it('o ir-à-linha é só ícone com o texto no title e no aria-label, e só na memória pessoal', () => {
    const out = body({ kind: 'ready', items });
    expect(out.match(/title="Ir à linha \d+ no editor da memória pessoal"/g)).toHaveLength(1);
    expect(out).toContain('title="Ir à linha 4 no editor da memória pessoal" aria-label="Ir à linha 4 no editor da memória pessoal"');
    expect(out).toContain('title="Gravidade Alta"');
  });

  it('o motivo vai como texto (nada de HTML vindo do servidor)', () => {
    const out = body({ kind: 'ready', items: [sug({ motivo: '<img src=x onerror=alert(1)>' })] });
    expect(out).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(out).not.toContain('<img');
  });

  it('arquivo sem linha mostra "arquivo inteiro"', () => {
    expect(body({ kind: 'ready', items: [sug({ linha: null, tipo: 'limite' })] })).toContain('arquivo inteiro');
  });
});

describe('estados da seção', () => {
  it('sem sugestão: uma linha dizendo que a memória está em ordem', () => {
    const out = body({ kind: 'ready', items: [] });
    expect(out).toContain('A memória está em ordem: nada a limpar.');
    expect(out).not.toContain('memrev-item');
  });

  it('carregando e erro', () => {
    expect(body({ kind: 'loading' })).toContain('Conferindo a memória…');
    expect(body({ kind: 'error', message: 'Não deu para carregar as sugestões.' })).toContain('role="alert"');
    expect(body({ kind: 'idle' })).toBe('');
  });

  it('a seção fechada não mostra lista nem pede nada (só o título e a dica)', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const out = html(createElement(MemoryReview, { projectId: 'p-1', staffId: 'ada', onJump: noop }));
    expect(out).toContain('Sugestões para a memória');
    expect(out).not.toContain('memrev-list');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('leitura só ao abrir a seção', () => {
  const stubFetch = (sugestoes: MemorySuggestion[]) => {
    const fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ sugestoes }), clone() { return this; } }));
    vi.stubGlobal('fetch', fetch);
    vi.stubGlobal('window', { dispatchEvent: vi.fn() });
    return fetch;
  };

  it('abrir chama a rota da ficha e entrega a lista; fechar não chama nada', async () => {
    const fetch = stubFetch([sug({ gravidade: 'alta', tipo: 'segredo' })]);
    const seen: ReviewState[] = [];
    onReviewToggle(false, { kind: 'idle' }, 'p-1', 'ada-215f', (s) => seen.push(s), 'falhou');
    expect(fetch).not.toHaveBeenCalled();
    onReviewToggle(true, { kind: 'idle' }, 'p-1', 'ada-215f', (s) => seen.push(s), 'falhou');
    await vi.waitFor(() => expect(seen.at(-1)?.kind).toBe('ready'));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0] as unknown as [string])[0]).toBe('/api/projects/p-1/staff/ada-215f/memory-review');
    expect(seen.map((s) => s.kind)).toEqual(['loading', 'ready']);
  });

  it('abrir com um pedido em andamento não pede de novo; falha vira a mensagem de erro', async () => {
    const fetch = stubFetch([]);
    onReviewToggle(true, { kind: 'loading' }, 'p-1', 'ada-215f', noop, 'falhou');
    expect(fetch).not.toHaveBeenCalled();
    const bad = vi.fn(async () => ({ ok: false, status: 500, clone() { return this; } }));
    vi.stubGlobal('fetch', bad);
    const seen: ReviewState[] = [];
    onReviewToggle(true, { kind: 'idle' }, 'p-1', 'ada-215f', (s) => seen.push(s), 'falhou');
    await vi.waitFor(() => expect(seen.at(-1)?.kind).toBe('error'));
    expect(seen.at(-1)).toEqual({ kind: 'error', message: 'falhou' });
  });
});

describe('lineRange', () => {
  it('acha o começo e o fim da linha no texto do campo', () => {
    const text = 'um\ndois\ntrês';
    expect(lineRange(text, 2)).toEqual({ start: 3, end: 7 });
    expect(text.slice(3, 7)).toBe('dois');
    expect(lineRange(text, 4)).toBeNull();
    expect(lineRange(text, 0)).toBeNull();
  });
});

describe('textos nos 3 idiomas', () => {
  it('en e es têm todas as chaves memrev.*', () => {
    const pt = Object.keys(staffMsgs['pt-BR'] as Record<string, string>).filter((k) => k.startsWith('memrev.'));
    expect(pt.length).toBeGreaterThan(10);
    for (const lang of ['en', 'es'] as const) {
      const msgs = staffMsgs[lang] as Record<string, string>;
      for (const k of pt) expect(msgs[k], `${lang} ${k}`).toBeTruthy();
    }
  });
});
