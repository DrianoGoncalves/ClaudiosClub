import { deleteSecret, getSecret, hasSecret, setSecret, type VaultOptions } from '../secretVault';
import { StaffError } from './store';

// Token da extensão do Chrome (Playwright MCP em modo extensão): com ele, o Chrome não pede o "Permitir" a cada conversa. Fica no cofre
// (server/secretVault.ts). A rota só devolve se está configurado; o valor vai ao processo do Codex, nunca aos args, ao log nem à resposta.

/** Id do token no cofre. */
export const CHROME_TOKEN_SECRET = 'chrome-extension-token';
/** Caracteres imprimíveis sem espaço, até 512: o formato do token da extensão não é documentado, então só se barra o que não cabe numa variável. */
const TOKEN = /^[\x21-\x7e]{1,512}$/;

const requireBrowser = (fromBrowser: boolean) => {
  if (!fromBrowser) throw new StaffError('o token da extensão do Chrome só é alterado pelo Claudio’s Club');
};

/** Só se está configurado. O valor não sai daqui. */
export async function chromeTokenStatus(o?: VaultOptions): Promise<{ configured: boolean }> {
  return { configured: await hasSecret(CHROME_TOKEN_SECRET, o) };
}

/** Guarda o token (com `token` no corpo). A mensagem de erro nunca cita o valor. */
export async function saveChromeToken(body: unknown, fromBrowser: boolean, o?: VaultOptions): Promise<{ configured: true; vaultWarning?: string }> {
  requireBrowser(fromBrowser);
  const raw = body && typeof body === 'object' ? (body as { token?: unknown }).token : undefined;
  const token = typeof raw === 'string' ? raw.trim() : '';
  if (!TOKEN.test(token)) throw new StaffError('token inválido: cole o token da extensão, sem espaços (até 512 caracteres)');
  try {
    const { warning } = await setSecret(CHROME_TOKEN_SECRET, token, o);
    return warning ? { configured: true, vaultWarning: warning } : { configured: true };
  } catch {
    throw new StaffError('não deu para guardar o token no cofre');
  }
}

/** Apaga o token. A próxima conversa volta a pedir o "Permitir" (a que já está aberta mantém o valor até sair). */
export async function removeChromeToken(fromBrowser: boolean, o?: VaultOptions): Promise<{ configured: false }> {
  requireBrowser(fromBrowser);
  await deleteSecret(CHROME_TOKEN_SECRET, o);
  return { configured: false };
}

/**
 * O token para a execução do Codex, ou null (não há, é inválido, ou o cofre não abriu). Falha fechada para o token: sem ele, o Chrome
 * volta ao "Permitir" de sempre. O aviso não cita o valor nem a mensagem do cofre (que pode trazer um trecho dele).
 */
export async function readChromeToken(o?: VaultOptions): Promise<string | null> {
  try {
    const token = await getSecret(CHROME_TOKEN_SECRET, o);
    return token && TOKEN.test(token) ? token : null;
  } catch {
    console.warn('[staff] o token da extensão do Chrome não abriu no cofre: a conversa segue sem ele (o Chrome pede o ok de sempre)');
    return null;
  }
}
