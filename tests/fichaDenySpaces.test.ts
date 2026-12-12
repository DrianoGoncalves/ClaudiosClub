import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StaffProfile } from '../shared/model';
import { removeTempSync } from './support/tmp';

// Regras de bloqueio da ficha com espaço no caminho: a regra não pode sair quebrada na linha de comando (`--disallowedTools`), então o espaço vira `?`
// (um caractere qualquer, como já faz consultDenyRules). Antes, a regra com espaço caía fora da lista.

const ficha = { servers: [] } as unknown as StaffProfile;
const PATH_RULE = /^(Read|Edit|Write|NotebookEdit)\(/;

describe('regras da ficha com espaço no caminho', () => {
  let saved: string | undefined;
  let base: string | null = null;

  afterEach(() => {
    if (saved === undefined) delete process.env.MYCO_HOME;
    else process.env.MYCO_HOME = saved;
    saved = undefined;
    vi.resetModules();
    if (base) removeTempSync(base);
    base = null;
  });

  it('chave com espaço no nome da pasta entra com `?` no lugar do espaço', async () => {
    const { secretDenyRules } = await import('../server/staff/ficha');
    const rules = secretDenyRules(ficha, ['C:\\chaves do time\\deploy.key']);
    expect(rules).toContain('Read(//c/chaves?do?time/deploy.key)');
    expect(rules.filter((r) => PATH_RULE.test(r) && /\s/.test(r))).toEqual([]);
  });

  it('pasta do Club com espaço (MYCO_HOME): as regras de pessoas, cofre e execução saem válidas, sem espaço', async () => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'myco-ficha-espaco-'));
    saved = process.env.MYCO_HOME;
    process.env.MYCO_HOME = path.join(base, 'Meu Club');
    vi.resetModules();
    const { secretDenyRules } = await import('../server/staff/ficha');
    const rules = secretDenyRules(ficha);
    expect(rules.some((r) => r.startsWith('Read(') && r.includes('Meu?Club/people/**'))).toBe(true);
    expect(rules.some((r) => r.includes('Meu?Club/run/**/mcp.json'))).toBe(true);
    expect(rules.filter((r) => PATH_RULE.test(r) && /\s/.test(r))).toEqual([]);
  });
});
