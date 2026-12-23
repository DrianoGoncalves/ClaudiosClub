import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MYCO_HOME } from '../server/config';
import { TEST_RUN_PREFIX } from './support/tmpSweep';

// O globalSetup (tests/support/globalTmp.ts) aponta MYCO_HOME para a pasta da rodada: a bateria nunca lê nem grava a ~/.myco da máquina.
describe('MYCO_HOME da bateria: pasta da rodada, nunca a ~/.myco real', () => {
  it('o worker vê um MYCO_HOME diferente de ~/.myco, dentro da pasta da rodada', () => {
    const home = path.resolve(MYCO_HOME);
    const run = path.dirname(home);
    expect(process.env.MYCO_HOME).toBe(MYCO_HOME);
    expect(home).not.toBe(path.join(os.homedir(), '.myco'));
    // Dentro dos testes, o os.tmpdir() já é a própria pasta da rodada (globalTmp.ts aponta TEMP para ela).
    expect(run).toBe(path.resolve(os.tmpdir()));
    expect(path.basename(run).startsWith(TEST_RUN_PREFIX)).toBe(true);
  });

  it('o processo filho herda o mesmo MYCO_HOME', () => {
    const seen = execFileSync(process.execPath, ['-e', 'process.stdout.write(process.env.MYCO_HOME ?? "")']).toString();
    expect(seen).toBe(MYCO_HOME);
  });
});
