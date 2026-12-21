// Cofre do .env (aba de arquivos): regras puras da tela. O valor nunca passa por aqui: só nomes, caminhos e prazos.

/** Quanto tempo um valor revelado fica na tela sem ninguém mexer. */
export const REVEAL_MS = 30_000;

const ENV_NAME = /^\.env(\..+)?$/i;
const KEY_EXT = /\.(pem|key|p12|pfx|keystore)$/i;
const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_.]*$/;

/** Arquivo de variáveis (`.env`, `.env.local`…) que abre no cofre; chave e certificado com esse prefixo (`.env.pem`) seguem só com "abrir fora". */
export function isEnvPath(path: string): boolean {
  const name = path.split('/').filter(Boolean).at(-1) ?? '';
  return ENV_NAME.test(name) && !KEY_EXT.test(name);
}

export type VarNameProblem = 'empty' | 'invalid' | 'exists';

/** Confere o nome de uma variável nova antes de enviar (o servidor confere de novo). */
export function varNameProblem(name: string, existing: readonly string[]): VarNameProblem | null {
  const n = name.trim();
  if (!n) return 'empty';
  if (!VAR_NAME.test(n)) return 'invalid';
  if (existing.includes(n)) return 'exists';
  return null;
}

/** Linhas do campo do valor revelado: uma por quebra, de 1 a 6. */
export const valueRows = (value: string): number => Math.min(6, Math.max(1, value.split('\n').length));
