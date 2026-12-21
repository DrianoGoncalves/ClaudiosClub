import type { UpdateLocalChanges } from '../shared/model';

/** O Atualizar recusou ou falhou; a mensagem já é para o dono (400 na API). */
export class UpdateError extends Error {}

/**
 * O Atualizar parou por causa de mudança local que não pode descartar sozinho (409 na API, com a lista classificada em `changes`):
 * o dono decide pelo "descartar e atualizar" (POST /api/update/discard), que só a tela dele chama.
 */
export class UpdateBlockedError extends UpdateError {
  constructor(
    message: string,
    readonly changes: UpdateLocalChanges,
  ) {
    super(message);
  }
}
