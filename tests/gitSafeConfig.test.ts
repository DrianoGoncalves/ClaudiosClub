import { describe, expect, it } from 'vitest';
import { assertSafeConfig, GitMcpError } from '../server/staff/gitSafe';

// `git config --list --show-scope -z`: cada entrada é `escopo NUL chave NL valor NUL`.
const configOf = (...entries: Array<[string, string, string]>): string =>
  entries.map(([scope, key, value]) => `${scope}\0${key}\n${value}\0`).join('');
const run = (raw: string) => async () => raw;

describe('assertSafeConfig: chaves de metadado que o gh e a extensão do VS Code gravam', () => {
  // github-pr-owner-number: extensão do VS Code (microsoft/vscode-pull-request-github, pullRequestGitHelper.ts:21), não o gh.
  // gh-merge-base: gh (pkg/cmd/issue/develop, git/client.go:24). remote.*.gh-resolved: gh (pkg/cmd/repo/clone, pr/create).
  it('aceita github-pr-owner-number e gh-merge-base na config local', async () => {
    const raw = configOf(
      ['local', 'branch.feat/x.github-pr-owner-number', 'Dono#repo#5'],
      ['local', 'branch.feat/x.gh-merge-base', 'main'],
    );
    await expect(assertSafeConfig(run(raw), '/proj')).resolves.toBeUndefined();
  });

  it('aceita remote.<nome>.gh-resolved na config local', async () => {
    const raw = configOf(['local', 'remote.origin.gh-resolved', 'base']);
    await expect(assertSafeConfig(run(raw), '/proj')).resolves.toBeUndefined();
  });
});

describe('assertSafeConfig: chaves fora da lista continuam recusadas', () => {
  it.each([
    ['branch.feat/x.qualquercoisa', '1'],
    ['filter.lfs.clean', 'x'],
    ['core.fsmonitor', 'x'],
    ['remote.origin.uploadpack', 'evil'],
  ])('recusa %s com GitMcpError', async (key, value) => {
    const raw = configOf(['local', key, value]);
    await expect(assertSafeConfig(run(raw), '/proj')).rejects.toThrow(GitMcpError);
  });
});
