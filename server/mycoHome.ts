import os from 'node:os';
import path from 'node:path';
import { isInside } from './adapters/claude/paths';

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

/**
 * A casa de dados está dentro da pasta temporária? Só a prova de tela (scripts/sandboxRun.ts) põe a casa lá: nesse caso a
 * descoberta de projetos inclui os da temporária (o padrão exclui). A casa do dono (~/.myco) nunca cai aqui.
 */
export function homeInTemp(home = mycoHomeOf(), tmp = os.tmpdir()): boolean {
  return isInside(home, tmp);
}

/** Calculado na subida do processo: a casa de dados não muda depois (ver `homeInTemp`). */
export const HOME_IN_TEMP = homeInTemp();
