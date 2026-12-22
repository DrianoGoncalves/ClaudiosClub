import type { Caller } from '../callers';

/**
 * O despertador é da própria conversa: o token de uma conversa agenda ou cancela só na conversa dele. A tela (sem token, o dono) segue como antes.
 * Usado nas rotas `wake` e `wake/cancel` (server/index.ts), depois da prova de que a conversa é do projeto (assertSessionOf).
 */
export function wakeOwnedBy(caller: Pick<Caller, 'sessionId'> | null, sessionId: string): boolean {
  return !caller || caller.sessionId === sessionId;
}
