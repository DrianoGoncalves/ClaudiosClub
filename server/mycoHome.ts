import os from 'node:os';
import path from 'node:path';

/**
 * A pasta de estado do Claudio’s Club (MYCO_HOME; sem ele, ~/.myco). Só vale um caminho absoluto: `process.env.X = undefined` grava o texto
 * `undefined`, e um caminho relativo cai no cwd (foi assim que apareceu a pasta `undefined/` na raiz do repo, com `secrets/pairing.key`).
 */
export function mycoHomeOf(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MYCO_HOME?.trim();
  if (raw && path.isAbsolute(raw)) return raw;
  return path.join(os.homedir(), '.myco');
}
