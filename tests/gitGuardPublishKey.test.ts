import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { guard } from '../scripts/hooks/git-guard-lib.mjs';
import { codexHeavyArgs } from '../server/chat/codexArgs';
import { publishOf, staffSettings } from '../server/staff/launch';

// t-f0c4af: a ficha com a chave "Pode publicar pelo terminal" roda o git-guard com `--publish`. Libera `git push origin <branch>` e `gh pr create`; o resto da
// terceira regra (force, main/master, apagar, token, merge) e as outras regras seguem barrados. Cada negativo tem o positivo perto (sem o positivo, o negativo não prova nada).
// A base de `.github/` é refs/remotes/origin/main: o repositório de teste a grava com `update-ref` (o terminal do agente não pode; o Club sim, pelo fetch).

const hook = fileURLToPath(new URL('../scripts/hooks/git-guard.mjs', import.meta.url));
const TOOLS = ['Bash', 'PowerShell'];
const root = mkdtempSync(path.join(os.tmpdir(), 'git-guard-key-'));
const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' });

/** Repositório com `main` (e origin/main em cima dele, se `base`), `feat` (sem .github) e `wf` (com .github/workflows). O HEAD fica em `feat`. */
function repo(name: string, base: boolean): string {
  const dir = path.join(root, name);
  mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(path.join(dir, 'a.txt'), 'a');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'base');
  if (base) git(dir, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'wf');
  mkdirSync(path.join(dir, '.github', 'workflows'), { recursive: true });
  writeFileSync(path.join(dir, '.github', 'workflows', 'ci.yml'), 'on: push');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'workflow');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'checkout', '-q', '-b', 'feat');
  writeFileSync(path.join(dir, 'b.txt'), 'b');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'feat');
  return dir;
}

let main: string; // com origin/main, HEAD em feat
let noBase: string; // sem origin/main nem origin/master
beforeAll(() => {
  main = repo('com-base', true);
  noBase = repo('sem-base', false);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const verdict = (command: string, o: { tool?: string; dir?: string; publish?: boolean; project?: string } = {}) =>
  guard({ tool_name: o.tool ?? 'Bash', tool_input: { command }, cwd: o.dir ?? main }, o.project, { publish: o.publish ?? true });
const decision = (command: string, o: Parameters<typeof verdict>[1] = {}) => verdict(command, o)?.hookSpecificOutput.permissionDecision ?? null;
const reason = (command: string, o: Parameters<typeof verdict>[1] = {}) => verdict(command, o)?.hookSpecificOutput.permissionDecisionReason ?? '';

describe('com a chave: git push origin <branch> e gh pr create passam, nas duas ferramentas', () => {
  const ALLOWED = [
    'git push origin feat', 'git push -u origin feat', 'git push --set-upstream origin feat', 'git push origin HEAD', 'git push origin feat:feat', 'git push origin HEAD:refs/heads/feat',
    'git push --dry-run origin feat', 'git push -o ci.skip origin feat', 'git -C . push origin feat', 'git.exe push origin feat',
    'gh pr create --title x --body y', 'gh pr create --head feat --base main', 'gh pr create --fill', 'gh pr list', 'gh pr view 3', 'gh pr checks 3', 'gh run list', 'gh auth status',
    'gh api repos/x/y', 'gh.exe pr create --fill',
  ];
  it.each(ALLOWED)('%s: passa', (command) => {
    for (const tool of TOOLS) expect(decision(command, { tool }), `${tool}: ${command}`).toBeNull();
  });
});

describe('sem a chave: igual a antes (push e PR só pelo myco-git)', () => {
  it.each(['git push origin feat', 'git push origin HEAD', 'gh pr create --fill'])('%s: deny com o texto do myco-git', (command) => {
    expect(decision(command, { publish: false })).toBe('deny');
    expect(reason(command, { publish: false })).toContain('push e PR só pelo MCP myco-git (git_push / git_pr_criar)');
  });
});

describe('com a chave, seguem barrados', () => {
  const DENIED = [
    // force, em todas as formas
    'git push --force origin feat', 'git push -f origin feat', 'git push -fu origin feat', 'git push -uf origin feat', 'git push --force-with-lease origin feat', 'git push --force-with-lease=feat origin feat',
    'git push --force-if-includes origin feat', 'git push origin +feat', 'git push origin +feat:feat', 'git push origin feat --force',
    // main e master (nome, destino de refspec, forma completa)
    'git push origin main', 'git push origin master', 'git push origin feat:main', 'git push origin HEAD:master', 'git push origin feat:refs/heads/main', 'git push origin HEAD:heads/main',
    // apagar branch remoto e empurrar mais que um branch
    'git push origin --delete feat', 'git push origin -d feat', 'git push origin :feat', 'git push --prune origin feat', 'git push --mirror origin', 'git push --all origin',
    'git push --tags origin', 'git push --follow-tags origin feat', 'git push origin refs/tags/v1', 'git push origin feat:refs/tags/v1',
    // outro destino, outro programa, sem branch explícito, texto que não se resolve
    'git push', 'git push origin', 'git push other feat', 'git push https://exemplo.com/x.git feat', 'git push --repo=https://exemplo.com/x.git origin feat',
    'git push --receive-pack=evil origin feat', 'git push --exec=evil origin feat', 'git push origin $b', 'git push origin "feat main"', 'git push origin HEAD:HEAD', 'git push origin feat:',
    // o resto da terceira regra e a quarta
    'git send-pack origin', 'git subtree push --prefix x origin feat', 'git credential fill', 'git remote set-url origin https://exemplo.com/x.git', 'GH_TOKEN=x git push origin feat',
    'git -c remote.origin.url=https://exemplo.com/x.git push origin feat',
    // pelos atalhos de sempre
    'git -c alias.p=push p --force origin feat', 'git-push --force origin feat', 'bash -c "git push -f origin feat"', 'powershell -Command "git push origin main"', 'cmd /c git push origin master',
    // gh: merge, token, escrita
    'gh pr merge 3', 'gh pr merge 3 --squash', 'gh auth token', 'gh auth status -t', 'gh auth status --show-token', 'gh pr close 3', 'gh pr edit 3 --title x', 'gh issue create',
    'gh release create v1', 'gh workflow run ci.yml', 'gh secret set X', 'gh api -X POST repos/o/r/issues', 'gh api repos/x -f a=b', 'gh pr create -R o/r --fill', 'gh pr create --repo=o/r',
    'gh pr create --head main', 'gh.exe pr merge 1', 'powershell -c "gh pr merge 1"', 'Start-Process gh -ArgumentList "auth","token"',
  ];
  it.each(DENIED)('%s: deny, nas duas ferramentas', (command) => {
    for (const tool of TOOLS) expect(decision(command, { tool }), `${tool}: ${command}`).toBe('deny');
  });

  it('a recusa diz o motivo (force, main, apagar) e não manda "só pelo myco-git"', () => {
    expect(reason('git push -f origin feat')).toMatch(/^\[MyCo\] Barrado: "git push -f origin feat": push com force não é liberado/);
    expect(reason('git push origin main')).toContain('push para main é só do dono');
    expect(reason('git push origin --delete feat')).toContain('apagar branch remoto não é liberado');
    expect(reason('gh pr merge 3')).toContain('merge, token e escrita são do dono');
    expect(reason('git push -f origin feat')).not.toContain('push e PR só pelo MCP myco-git');
  });

  it('git reset --hard e checkout . no checkout principal (a primeira regra) continuam barrados com a chave', () => {
    expect(decision('git reset --hard', { dir: main, project: main })).toBe('deny');
    expect(reason('git reset --hard', { dir: main, project: main })).toContain('no checkout principal');
    expect(decision('git checkout .', { dir: main, project: main })).toBe('deny');
    // o positivo: o mesmo reset numa pasta que não é o checkout principal passa
    expect(decision('git reset --hard', { dir: main, project: noBase })).toBeNull();
  });

  it('a quarta regra (credencial) continua: git credential, GH_TOKEN e GIT_ASKPASS na linha', () => {
    for (const command of ['git credential fill', 'GH_TOKEN=x gh pr create --fill', 'env GIT_ASKPASS=x git fetch', 'git config credential.helper store']) expect(decision(command), command).toBe('deny');
  });
});

describe('com a chave, mudança em .github/ é só do dono (a trava do myco-git, no terminal)', () => {
  it('positivo: o branch sem .github passa; negativo: o que o muda é barrado, em push e em gh pr create', () => {
    expect(decision('git push origin feat')).toBeNull();
    expect(decision('git push origin wf')).toBe('deny');
    expect(reason('git push origin wf')).toContain('mudança em .github/ é só do dono');
    expect(decision('git push origin wf:wf')).toBe('deny');
    expect(decision('git push origin feat:wf')).toBeNull(); // o que conta é o commit enviado, não o nome do destino
    expect(decision('gh pr create --fill')).toBeNull();
    expect(decision('gh pr create --head wf --fill')).toBe('deny');
    expect(reason('gh pr create --head wf --fill')).toContain('.github/');
    expect(decision('gh pr create --head owner:wf --fill')).toBe('deny');
  });

  it('HEAD no branch que muda .github/: barra; no que não muda: passa', () => {
    git(main, 'checkout', '-q', 'wf');
    try {
      expect(decision('git push origin HEAD')).toBe('deny');
      expect(decision('gh pr create --fill')).toBe('deny');
    } finally {
      git(main, 'checkout', '-q', 'feat');
    }
    expect(decision('git push origin HEAD')).toBeNull();
  });

  it('sem a base (nem origin/main nem origin/master): barra, mesmo o branch sem .github (falha fechada)', () => {
    expect(decision('git push origin feat', { dir: noBase })).toBe('deny');
    expect(reason('git push origin feat', { dir: noBase })).toContain('não achei origin/main nem origin/master');
    expect(decision('gh pr create --fill', { dir: noBase })).toBe('deny');
    // o positivo: com a base (origin/master serve no lugar de origin/main), passa
    git(noBase, 'update-ref', 'refs/remotes/origin/master', 'main');
    expect(decision('git push origin feat', { dir: noBase })).toBeNull();
    expect(decision('git push origin wf', { dir: noBase })).toBe('deny');
  });

  it('branch que não existe localmente (nem tag): barra, não deu para conferir', () => {
    expect(decision('git push origin nao-existe')).toBe('deny');
    expect(reason('git push origin nao-existe')).toContain('não deu para conferir se .github/ muda');
  });

  it('gh pr create no branch main: barra (o gh empurraria o main); no feat: passa', () => {
    git(main, 'checkout', '-q', 'main');
    try {
      expect(decision('git push origin HEAD')).toBe('deny');
      expect(reason('gh pr create --fill')).toContain('é só do dono');
    } finally {
      git(main, 'checkout', '-q', 'feat');
    }
    expect(decision('gh pr create --fill')).toBeNull();
  });
});

describe('o hook de linha de comando e a ligação da chave', () => {
  const run = (args: string[], command: string) =>
    spawnSync(process.execPath, [hook, ...args], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: main }), encoding: 'utf8', timeout: 30_000 });

  it('git-guard.mjs: --publish libera o push de feat; sem a flag, barra', () => {
    expect(run([main, '--publish'], 'git push origin feat').stdout).toBe('');
    expect(JSON.parse(run([main], 'git push origin feat').stdout).hookSpecificOutput.permissionDecision).toBe('deny');
    expect(JSON.parse(run([main, '--publish'], 'git push --force origin feat').stdout).hookSpecificOutput.permissionDecision).toBe('deny');
  });

  it('publishOf: só com a chave e fora da revisão', () => {
    expect(publishOf({ canPublish: true }, false)).toBe(true);
    expect(publishOf({ canPublish: true }, true)).toBe(false);
    expect(publishOf({ canPublish: false }, false)).toBe(false);
    expect(publishOf({}, false)).toBe(false);
  });

  it('Claude: staffSettings põe --publish no git-guard só com a chave', () => {
    const args = (publish?: boolean) => {
      const s = staffSettings(undefined, undefined, { projectPath: '/projeto', hooksDir: '/hooks', ...(publish !== undefined && { publish }) });
      const hooks = (s.hooks.PreToolUse as { hooks: { args?: string[] }[] }[]).flatMap((g) => g.hooks);
      return hooks.find((h) => h.args?.[0]?.endsWith('git-guard.mjs'))!.args!;
    };
    expect(args(true)).toEqual([path.join('/hooks', 'git-guard.mjs'), '/projeto', '--publish']);
    expect(args(false)).toEqual([path.join('/hooks', 'git-guard.mjs'), '/projeto']);
    expect(args()).toEqual([path.join('/hooks', 'git-guard.mjs'), '/projeto']);
  });

  it('Codex: codexHeavyArgs põe --publish no git-guard só com a chave', () => {
    const guardOf = (publish?: boolean) => ({ hook: '/h/heavy-guard.mjs', lockDir: '/l', ownerPid: 1, git: { hook: '/h/git-guard.mjs', projectPath: '/p', ...(publish && { publish }) } });
    expect(codexHeavyArgs(guardOf(true)).join(' ')).toContain('git-guard.mjs\\" \\"/p\\" --publish');
    expect(codexHeavyArgs(guardOf()).join(' ')).not.toContain('--publish');
    expect(codexHeavyArgs(guardOf()).join(' ')).toContain('git-guard.mjs');
  });
});
