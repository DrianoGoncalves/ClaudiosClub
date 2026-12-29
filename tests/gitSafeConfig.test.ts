import { describe, expect, it } from 'vitest';
import { assertSafeConfig, GitMcpError } from '../server/staff/gitSafe';

// `git config --list --show-scope -z`: cada entrada é `escopo NUL chave NL valor NUL`.
const configOf = (...entries: Array<[string, string, string]>): string =>
  entries.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join('');
const run = (raw: string) => async () => raw;

describe('assertSafeConfig: chaves de branch que o gh grava são só metadado', () => {
  it('aceita gh-merge-base na config local', async () => {
    const raw = configOf(['local', 'branch.feat/x.gh-merge-base', 'main']);
    await expect(assertSafeConfig(run(raw), '/proj')).resolves.toBeUndefined();
  });
});

describe('assertSafeConfig: chaves fora da lista continuam recusadas', () => {
  it.each([
    ['branch.feat/x.qualquercoisa', '1'],
    ['filter.lfs.clean', 'x'],
    ['core.fsmonitor', 'x'],
  ])('recusa %s com GitMcpError', async (key, value) => {
    const raw = configOf(['local', key, value]);
    await expect(assertSafeConfig(run(raw), '/proj')).rejects.toThrow(GitMcpError);
  });
});
