import { describe, expect, it } from 'vitest';
import type { Caller } from '../server/callers';
import { wakeOwnedBy } from '../server/chat/wakeAccess';

// O despertador é da conversa do token: a conversa A não agenda nem cancela na B (403 nas rotas wake e wake/cancel, em server/index.ts); a própria segue;
// a tela (sem token, o dono) segue como antes.

const tokenA = { staffId: 'ana', projectId: 'p1', sessionId: 's-ana', engine: 'claude' } as Caller;

describe('despertador só na própria conversa', () => {
  it('token da conversa A em wake ou wake/cancel da conversa B: não é dono (403)', () => {
    expect(wakeOwnedBy(tokenA, 's-bob')).toBe(false);
  });

  it('token da própria conversa: segue', () => {
    expect(wakeOwnedBy(tokenA, 's-ana')).toBe(true);
  });

  it('sem token (a tela, o dono): segue como antes, em qualquer conversa do projeto', () => {
    expect(wakeOwnedBy(null, 's-ana')).toBe(true);
    expect(wakeOwnedBy(null, 's-bob')).toBe(true);
  });
});
