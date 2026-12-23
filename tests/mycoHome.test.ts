import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mycoHomeOf } from '../server/mycoHome';

// A pasta de estado só é um caminho absoluto. Antes, `MYCO_HOME` com o texto `undefined` (o que `process.env.X = undefined` grava) virava um caminho
// relativo e o pareamento era gravado em `undefined/secrets/pairing.key`, na pasta de onde o servidor foi iniciado.

const HOME = path.join(os.homedir(), '.myco');

describe('pasta de estado (MYCO_HOME)', () => {
  it('sem a variável, cai no ~/.myco absoluto (o caminho do pareamento sai absoluto também)', () => {
    expect(mycoHomeOf({})).toBe(HOME);
    expect(path.isAbsolute(path.join(mycoHomeOf({}), 'secrets', 'pairing.key'))).toBe(true);
  });

  it('o texto "undefined", o vazio e o só com espaços caem no ~/.myco, nunca numa pasta relativa', () => {
    for (const value of ['undefined', '', '   ']) {
      expect(mycoHomeOf({ MYCO_HOME: value }), JSON.stringify(value)).toBe(HOME);
    }
    expect(path.isAbsolute(path.join(mycoHomeOf({ MYCO_HOME: 'undefined' }), 'secrets'))).toBe(true);
  });

  it('caminho absoluto vale como está', () => {
    const dir = path.resolve('meu-myco');
    expect(mycoHomeOf({ MYCO_HOME: dir })).toBe(dir);
  });

  it('MYCO_HOME relativo cai no ~/.myco e avisa uma vez, sem o valor', async () => {
    vi.resetModules();
    const fresh = await import('../server/mycoHome');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(fresh.mycoHomeOf({ MYCO_HOME: 'segredo-relativo' })).toBe(HOME);
      expect(fresh.mycoHomeOf({ MYCO_HOME: 'undefined' })).toBe(HOME);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('segredo-relativo');
    } finally {
      warn.mockRestore();
    }
  });
});
