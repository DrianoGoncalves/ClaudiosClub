import { describe, expect, it } from 'vitest';
import type { Autonomy } from '../shared/model';
import { AUTO_MAX_FILES, decideFile, decideRequest, type DecideCtx } from '../server/discard/decide';
import type { FileFacts } from '../server/discard/inspect';
import type { Proof } from '../server/discard/ledger';

// A regra pura do descarte (server/discard/decide.ts): fatos + quem pede → as quatro saídas.

const facts = (path: string, o: Partial<FileFacts> = {}): FileFacts => ({
  path, state: 'modified', problem: null, changed: true, work: 'w', workMode: '100644', headBlob: 'h', indexBlob: 'h', stagedDiffers: false, added: 3, removed: 1, integrated: false, integratedReason: null, ...o,
});
const ctx = (o: Partial<DecideCtx> = {}): DecideCtx => ({ autonomy: 'bypassPermissions', fullAuto: true, breakerOpen: false, busy: new Map(), proofs: new Map(), names: (s) => `Conversa ${s}`, ...o });
const own: Proof = { authorship: 'own', others: [] };
const proofs = (...entries: [string, Proof][]) => new Map(entries);

describe('decideFile: bloqueio e espera vêm antes de tudo', () => {
  it('problema de caminho, segredo, link ou ignorado: bloqueio, mesmo com autoria provada e "sem travas"', () => {
    const f = decideFile(facts('.env', { problem: 'arquivo de segredo' }), ctx({ proofs: proofs(['.env', own]) }));
    expect(f).toMatchObject({ verdict: 'block', reason: 'arquivo de segredo' });
  });

  it('sem mudança: bloqueio ("nada a descartar")', () => {
    expect(decideFile(facts('a', { changed: false }), ctx())).toMatchObject({ verdict: 'block' });
  });

  it('outra conversa trabalhando no arquivo: espera, com o nome; a espera vence a aprovação', () => {
    const f = decideFile(facts('a'), ctx({ busy: new Map([['a', ['Bia']]]), proofs: proofs(['a', { authorship: 'other', others: ['s2'] }]) }));
    expect(f).toMatchObject({ verdict: 'wait' });
    expect(f.reason).toContain('Bia');
  });
});

describe('decideFile: automático só com prova do servidor', () => {
  it('"já está no destino": automático em acceptEdits, auto e sem travas; manual e autonomia desconhecida pedem o dono', () => {
    const integrated = facts('a', { integrated: true, integratedReason: 'a versão já traz' });
    for (const a of ['acceptEdits', 'auto', 'bypassPermissions'] as Autonomy[]) expect(decideFile(integrated, ctx({ autonomy: a })), a).toMatchObject({ verdict: 'auto', basis: 'destination' });
    expect(decideFile(integrated, ctx({ autonomy: 'manual' }))).toMatchObject({ verdict: 'approval' });
    expect(decideFile(integrated, ctx({ autonomy: undefined }))).toMatchObject({ verdict: 'approval' });
  });

  it('só desta conversa: automático apenas em "sem travas" com a automação total ligada', () => {
    const p = proofs(['a', own]);
    expect(decideFile(facts('a'), ctx({ proofs: p }))).toMatchObject({ verdict: 'auto', basis: 'authorship' });
    expect(decideFile(facts('a'), ctx({ proofs: p, fullAuto: false }))).toMatchObject({ verdict: 'approval' });
    for (const a of ['acceptEdits', 'auto', 'manual', undefined] as (Autonomy | undefined)[]) expect(decideFile(facts('a'), ctx({ proofs: p, autonomy: a })), String(a)).toMatchObject({ verdict: 'approval' });
  });

  it('autoria desconhecida ou de outra conversa: aprovação do dono, nunca automático (nem em "sem travas" com automação total)', () => {
    expect(decideFile(facts('a'), ctx())).toMatchObject({ verdict: 'approval', authorship: 'unknown' });
    expect(decideFile(facts('a'), ctx({ proofs: proofs(['a', { authorship: 'unknown', others: [] }]) }))).toMatchObject({ verdict: 'approval' });
    const other = decideFile(facts('a'), ctx({ proofs: proofs(['a', { authorship: 'other', others: ['s2'] }]) }));
    expect(other).toMatchObject({ verdict: 'approval', authorship: 'other', also: ['Conversa s2'] });
  });

  it('arquivo novo sem autoria: aprovação (não bloqueio)', () => {
    expect(decideFile(facts('n', { state: 'untracked', headBlob: null, indexBlob: null }), ctx())).toMatchObject({ verdict: 'approval' });
  });

  it('índice com conteúdo que o disco não tem: aprovação, mesmo "já no destino" e mesmo com autoria provada', () => {
    const f = facts('a', { stagedDiffers: true, integrated: true });
    expect(decideFile(f, ctx({ proofs: proofs(['a', own]) }))).toMatchObject({ verdict: 'approval' });
  });
});

describe('decideRequest: o pedido inteiro', () => {
  const ownAll = (paths: string[]) => proofs(...paths.map((p) => [p, own] as [string, Proof]));

  it('o pior veredito manda: bloqueio > espera > aprovação > automático (o pedido é atômico)', () => {
    const paths = ['a', 'b', 'c', 'd'];
    const base = ctx({ proofs: ownAll(paths) });
    expect(decideRequest(paths.slice(0, 1).map((p) => facts(p)), base).decision).toBe('auto');
    expect(decideRequest([facts('a'), facts('b')], ctx({ proofs: ownAll(['a']) })).decision).toBe('approval');
    expect(decideRequest([facts('a'), facts('b')], ctx({ proofs: ownAll(['a', 'b']), busy: new Map([['b', ['Bia']]]) })).decision).toBe('wait');
    expect(decideRequest([facts('a'), facts('b', { problem: 'x' })], ctx({ proofs: ownAll(['a', 'b']), busy: new Map([['a', ['Bia']]]) })).decision).toBe('blocked');
  });

  it(`lote com mais de ${AUTO_MAX_FILES} arquivos, ou mais de 1000 linhas, ou arquivo que não dá para medir: aprovação`, () => {
    const many = Array.from({ length: AUTO_MAX_FILES + 1 }, (_, i) => `f${i}`);
    expect(decideRequest(many.map((p) => facts(p)), ctx({ proofs: ownAll(many) })).decision).toBe('approval');
    expect(decideRequest(many.slice(0, AUTO_MAX_FILES).map((p) => facts(p, { added: 1, removed: 0 })), ctx({ proofs: ownAll(many) })).decision).toBe('auto');
    expect(decideRequest([facts('a', { added: 900, removed: 200 })], ctx({ proofs: ownAll(['a']) })).decision).toBe('approval');
    expect(decideRequest([facts('a', { added: null, removed: null })], ctx({ proofs: ownAll(['a']) })).decision).toBe('approval');
  });

  it('disjuntor aberto: tudo que seria automático vai ao dono, com o motivo', () => {
    const out = decideRequest([facts('a')], ctx({ proofs: ownAll(['a']), breakerOpen: true }));
    expect(out.decision).toBe('approval');
    expect(out.files[0]!.reason).toMatch(/disjuntor/);
  });
});
