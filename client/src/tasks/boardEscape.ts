/** O que o Esc faz no quadro. Com um diálogo aberto (cancelar/apagar, versão, ajustes) o Esc é dele e o quadro não reage. */
export interface BoardEscapeState {
  closing: boolean;
  releaseOpen: boolean;
  settingsOpen: boolean;
  /** Há uma tarefa aberta no detalhe. */
  selected: boolean;
}

export type BoardEscapeAction = 'none' | 'back' | 'close';

export function boardEscapeAction(key: string, s: BoardEscapeState): BoardEscapeAction {
  if (key !== 'Escape' || s.closing || s.releaseOpen || s.settingsOpen) return 'none';
  return s.selected ? 'back' : 'close';
}
