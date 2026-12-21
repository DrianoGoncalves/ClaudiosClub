import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';

/**
 * Cria (se faltar) `<home>/discard` (registro de autoria, histórico, configuração) e `<home>/backups/discard` (as cópias), modo 0700, no boot e antes de qualquer conversa de funcionário:
 * a sandbox do Codex só nega a pasta que já existe na partida (ver `codexDenyPaths`).
 */
export function ensureDiscardDir(home: string): string {
  const dir = path.join(home, 'discard');
  for (const d of [dir, path.join(home, 'backups', 'discard')]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(d, 0o700);
  }
  return dir;
}
