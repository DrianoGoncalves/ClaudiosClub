import os from 'node:os';
import path from 'node:path';

let warned = false;

/**
 * A pasta de estado do Claudio’s Club (MYCO_HOME; sem ele, ~/.myco). Só vale um caminho absoluto: `process.env.X = undefined` grava o texto
 * `undefined`, e um caminho relativo cai no cwd (foi assim que apareceu a pasta `undefined/` na raiz do repo, com `secrets/pairing.key`).
 */
export function mycoHomeOf(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.MYCO_HOME?.trim();
  if (raw && path.isAbsolute(raw)) return raw;
  // Um MYCO_HOME que não é caminho absoluto (ou o texto `undefined`) não é ignorado em silêncio: quem o definiu para isolar um teste ou um dev
  // gravaria nos dados reais. Avisa uma vez, sem o valor.
  if (raw && !warned) {
    warned = true;
    console.warn('[myco] MYCO_HOME não é um caminho absoluto: usando a pasta padrão (~/.myco)');
  }
  return path.join(os.homedir(), '.myco');
}
