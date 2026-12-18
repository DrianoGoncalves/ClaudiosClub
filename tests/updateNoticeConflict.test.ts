import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { UpdateStatus } from '../shared/model';
import toolbar from '../client/src/i18n/toolbar';
import { ConflictFiles, blockedReason } from '../client/src/toolbar/UpdateNotice';

// Em 03/12/2026 o aviso "atualize pelo terminal (git merge v1.6.3)" levou a uma mescla com conflito em 29 arquivos, e o Club não subia.
// Com a mescla simulada no servidor (UpdateStatus.merge), o aviso só manda mesclar aqui quando ela é limpa.

const status = (o: Partial<UpdateStatus>): UpdateStatus => ({
  supported: true,
  current: 'v1.5.0',
  latest: 'v1.6.3',
  behind: 40,
  diverged: true,
  merge: null,
  dirty: false,
  notes: null,
  commits: [],
  checkedAt: null,
  error: null,
  ...o,
});

const list = (s: UpdateStatus) => renderToStaticMarkup(createElement(ConflictFiles, { status: s }));

describe('aviso do botão de atualizar com commits próprios', () => {
  it('mescla limpa, ou sem simulação (merge null): o aviso de sempre, sem lista de arquivos', () => {
    const plain = 'Este código tem commits que a v1.6.3 não tem: atualize pelo terminal (git merge v1.6.3).';
    for (const merge of [{ conflicts: 0, files: [] }, null]) {
      const s = status({ merge });
      expect(blockedReason(s)).toBe(plain);
      expect(list(s)).toBe('');
    }
  });

  it('com conflito: a contagem e a orientação da worktree, sem oferecer o git merge', () => {
    const r = blockedReason(status({ merge: { conflicts: 29, files: ['server/index.ts'] } }))!;
    expect(r).toContain('vai dar conflito em 29 arquivos');
    expect(r).toContain('git worktree add');
    expect(r).toContain('nem sobe');
    expect(r).not.toContain('git merge');
    expect(blockedReason(status({ merge: { conflicts: 1, files: ['a.ts'] } }))).toContain('conflito em 1 arquivo.');
  });

  it('com conflito: lista curta (5 arquivos) e "e mais N" para o resto', () => {
    const files = Array.from({ length: 8 }, (_, i) => `server/f${i}.ts`);
    const html = list(status({ merge: { conflicts: 29, files } }));
    expect(html).toContain('Arquivos que dariam conflito (29):');
    expect(html).toContain('server/f4.ts');
    expect(html).not.toContain('server/f5.ts');
    expect(html).toContain('e mais 24…');
  });

  it('arquivo mudado à mão vem antes (sem lista); em dia, nada', () => {
    const dirty = status({ dirty: true, merge: { conflicts: 3, files: ['a.ts'] } });
    expect(blockedReason(dirty)).toContain('mudados à mão');
    expect(list(dirty)).toBe('');
    expect(blockedReason(status({ diverged: false, behind: 2 }))).toBeNull();
  });

  it('os 3 idiomas têm o aviso de conflito, com os mesmos campos e a worktree', () => {
    for (const lang of ['pt-BR', 'en', 'es'] as const) {
      const d = toolbar[lang] as Record<string, string>;
      const text = d['toolbar.updateDivergedConflict']!;
      for (const piece of ['{latest}', '{files}', 'git worktree add']) expect(text, `${lang}: ${piece}`).toContain(piece);
      expect(d['toolbar.updateFilesMany'], lang).toContain('{n}');
      expect(d['toolbar.updateFilesOne'], lang).toBeTruthy();
      expect(d['toolbar.updateConflictList'], lang).toContain('{n}');
    }
  });
});
