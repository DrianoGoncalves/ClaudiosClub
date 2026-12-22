/**
 * Marca do item `permission` da caixa que é pergunta com opções (AskUserQuestion): aprovar sem as respostas vale "não respondeu", então a caixa não a decide,
 * só abre a conversa. O servidor a põe em `permissionInboxItem`; a tela a lê em `permissionRequestOf`.
 */
export interface WithAsk {
  ask?: true;
}
