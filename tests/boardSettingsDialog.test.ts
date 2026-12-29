import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BoardReview, type BoardReviewState } from '../client/src/tasks/BoardReview';
import { boardEscapeAction, type BoardEscapeState } from '../client/src/tasks/boardEscape';
import { all, buttons, mountHooks } from './support/mountHooks';

const review: BoardReviewState = { config: { autoReview: false, reviewerId: null }, missing: false, error: null, saving: false, save: async () => true };
const idle: BoardEscapeState = { closing: false, releaseOpen: false, settingsOpen: false, selected: false };

describe('Esc no quadro (boardEscapeAction)', () => {
  it('sem diálogo: fecha o detalhe, depois o quadro', () => {
    expect(boardEscapeAction('Escape', { ...idle, selected: true })).toBe('back');
    expect(boardEscapeAction('Escape', idle)).toBe('close');
  });
  it('com os Ajustes abertos o quadro não reage (nem detalhe nem fechar)', () => {
    expect(boardEscapeAction('Escape', { ...idle, settingsOpen: true })).toBe('none');
    expect(boardEscapeAction('Escape', { ...idle, settingsOpen: true, selected: true })).toBe('none');
  });
  it('cancelar/apagar e a página da versão também seguram o Esc; outra tecla não faz nada', () => {
    expect(boardEscapeAction('Escape', { ...idle, closing: true })).toBe('none');
    expect(boardEscapeAction('Escape', { ...idle, releaseOpen: true })).toBe('none');
    expect(boardEscapeAction('Enter', idle)).toBe('none');
  });
  it('o diálogo de Concluir sem código (closingNoCode) segura o Esc do quadro, com ou sem detalhe aberto', () => {
    // O TasksBoard soma `closingNoCode` ao `closing` do guarda; o Esc é do diálogo (useEscape), não do detalhe nem do quadro.
    const board = readFileSync(join(__dirname, '..', 'client', 'src', 'tasks', 'TasksBoard.tsx'), 'utf8');
    expect(board).toContain('closing: !!closing || !!returning || !!closingNoCode');
    const closingNoCode = 't-aaaaaa';
    const state = (selected: boolean): BoardEscapeState => ({ ...idle, closing: !!closingNoCode, selected });
    expect(boardEscapeAction('Escape', state(true))).toBe('none');
    expect(boardEscapeAction('Escape', state(false))).toBe('none');
    // Fechado o diálogo, o Esc volta ao detalhe.
    expect(boardEscapeAction('Escape', { ...idle, selected: true })).toBe('back');
  });
});

describe('Ajustes do quadro: diálogo', () => {
  const listeners = new Set<(e: { key: string }) => void>();
  vi.stubGlobal('document', {
    addEventListener: (_: string, fn: (e: { key: string }) => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: (e: { key: string }) => void) => listeners.delete(fn),
  });
  afterEach(() => listeners.clear());

  it('Esc com o diálogo aberto fecha só o diálogo: o onClose do quadro não é chamado', async () => {
    const closeSettings = vi.fn();
    const closeBoard = vi.fn();
    await mountHooks(BoardReview, { review, staff: [], onClose: closeSettings }).runEffects();
    // O quadro, com `settingsOpen` ligado, usa o mesmo guarda do TasksBoard.
    const board = (e: { key: string }) => boardEscapeAction(e.key, { ...idle, settingsOpen: true }) === 'close' && closeBoard();
    listeners.add(board);
    for (const fn of [...listeners]) fn({ key: 'Escape' });
    expect(closeSettings).toHaveBeenCalledTimes(1);
    expect(closeBoard).not.toHaveBeenCalled();
  });

  it('× e clique no fundo fecham; clique dentro do diálogo não', () => {
    const onClose = vi.fn();
    const tree = mountHooks(BoardReview, { review, staff: [], onClose }).view();
    buttons(tree).find((b) => b.props['aria-label'])!.props.onClick();
    expect(onClose).toHaveBeenCalledTimes(1);
    const backdrop = all(tree).find((e) => String(e.props.className) === 'modal-backdrop')!;
    const root = {};
    backdrop.props.onMouseDown({ target: {}, currentTarget: root });
    expect(onClose).toHaveBeenCalledTimes(1);
    backdrop.props.onMouseDown({ target: root, currentTarget: root });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});
