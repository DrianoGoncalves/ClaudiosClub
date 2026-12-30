import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

// O hook de acesso remoto no terminal (scripts/hooks/remote-guard.mjs) rodado de verdade, e a entrada que o staffSettings põe nele.

// MYCO_HOME de teste: o staffSettings não toca no ~/.myco de quem roda os testes.
await vi.hoisted(async () => {
  const os = await import('node:os');
  const nodePath = await import('node:path');
  process.env.MYCO_HOME = nodePath.join(os.tmpdir(), `myco-remoteguard-home-${process.pid}-${Date.now()}`);
});

const { staffSettings, REMOTE_GUARD_MATCHER } = await import('../server/staff/launch');

const hook = fileURLToPath(new URL('../scripts/hooks/remote-guard.mjs', import.meta.url));

/** Roda o hook com o evento (ou o texto cru); devolve o que ele escreveu ('' = não respondeu). */
const run = (input: unknown) => execFileSync(process.execPath, [hook], { input: typeof input === 'string' ? input : JSON.stringify(input) }).toString();
const decision = (out: string) => (out === '' ? null : JSON.parse(out).hookSpecificOutput.permissionDecision);
const reason = (out: string) => JSON.parse(out).hookSpecificOutput.permissionDecisionReason as string;
const bash = (command: unknown) => ({ tool_name: 'Bash', tool_input: { command }, permission_mode: 'bypassPermissions' });
const ps = (command: unknown) => ({ tool_name: 'PowerShell', tool_input: { command }, permission_mode: 'auto' });

// 'ssh h' em UTF-16LE, em base64 (16 caracteres): o formato que o `-enc` do PowerShell recebe.
const ENC = Buffer.from('ssh h', 'utf16le').toString('base64');

describe('hook de acesso remoto: nega ssh, scp e afins no terminal', () => {
  it.each([
    ['ssh h', bash('ssh h')],
    ['/usr/bin/ssh h', bash('/usr/bin/ssh h')],
    ['C:\\Windows\\System32\\OpenSSH\\ssh.exe h', bash('C:\\Windows\\System32\\OpenSSH\\ssh.exe h')],
    ['bash -c "ssh h ls"', bash('bash -c "ssh h ls"')],
    ['powershell -c "scp a h:/b" (Bash)', bash('powershell -c "scp a h:/b"')],
    ['cmd /c sftp h', bash('cmd /c sftp h')],
    ['env ssh h', bash('env ssh h')],
    ['echo h | xargs ssh', bash('echo h | xargs ssh')],
    ['git -c core.sshCommand=x push', bash('git -c core.sshCommand=x push')],
    ['GIT_SSH_COMMAND=x git push', bash('GIT_SSH_COMMAND=x git push')],
    ['rsync -e ssh a h:b', bash('rsync -e ssh a h:b')],
    ['SSH h (maiúsculo)', bash('SSH h')],
    ['plink.exe h (PowerShell)', ps('plink.exe h')],
    ['pwsh -enc <base64 de ssh h>', bash(`pwsh -enc ${ENC}`)],
    ['pwsh -EncodedCommand <base64> (PowerShell)', ps(`pwsh -EncodedCommand ${ENC}`)],
    ["& 'ssh.exe' h (PowerShell)", ps("& 'ssh.exe' h")],
  ])('%s: deny', (_, ev) => {
    const out = run(ev);
    expect(decision(out)).toBe('deny');
    expect(reason(out)).toMatch(/^\[MyCo\] O Claudio’s Club bloqueia ssh, scp, sftp e rsync no terminal/);
    expect(reason(out)).toContain('mcp__myco-ssh__ssh_*');
    expect(reason(out)).toContain('ferramenta Grep');
  });

  it('comando que não é texto: deny', () => {
    expect(decision(run(bash(42)))).toBe('deny');
    expect(decision(run(bash(null)))).toBe('deny');
    expect(decision(run({ tool_name: 'Bash', tool_input: {} }))).toBe('deny');
  });
});

describe('hook de acesso remoto: as refs remotas do git (.git/packed-refs, .git/refs/remotes) não são gravadas pelo terminal', () => {
  it.each([
    ['Set-Content .git/packed-refs x (PowerShell)', ps('Set-Content .git/packed-refs x')],
    ['echo abc > .git/refs/remotes/origin/main (Bash)', bash('echo abc > .git/refs/remotes/origin/main')],
    ['cp a.txt .git\\refs\\remotes\\origin\\main (PowerShell)', ps('cp a.txt .git\\refs\\remotes\\origin\\main')],
    ['Remove-Item .git/refs/remotes/origin/x (PowerShell)', ps('Remove-Item .git/refs/remotes/origin/x')],
    ['tee -a .git/packed-refs (Bash)', bash('tee -a .git/packed-refs')],
  ])('%s: deny', (_, ev) => {
    const out = run(ev);
    expect(decision(out)).toBe('deny');
    expect(reason(out)).toContain('As refs remotas do git');
  });

  it.each([
    ['cat .git/packed-refs', bash('cat .git/packed-refs')],
    ['Get-Content .git/packed-refs (PowerShell)', ps('Get-Content .git/packed-refs')],
    ['ls .git/refs/remotes', bash('ls .git/refs/remotes')],
    ['git for-each-ref refs/remotes', bash('git for-each-ref refs/remotes')],
    ['echo "packed-refs" (texto, sem .git)', bash('echo "packed-refs"')],
  ])('%s: passa', (_, ev) => {
    expect(run(ev)).toBe('');
  });
});

describe('hook de acesso remoto: deixa passar o resto', () => {
  it.each([
    ['npm test', bash('npm test')],
    ['git push', bash('git push')],
    ['npx vitest run tests/sshMcp.test.ts', bash('npx vitest run tests/sshMcp.test.ts')],
    ['ssh-keygen -l -f x.pub', bash('ssh-keygen -l -f x.pub')],
    ['echo sshd', bash('echo sshd')],
    ['pwsh sem comando codificado', ps('pwsh -NoProfile -Command "Get-ChildItem"')],
  ])('%s: sem saída', (_, ev) => {
    expect(run(ev)).toBe('');
  });

  it('outra ferramenta: não responde', () => {
    expect(run({ tool_name: 'Read', tool_input: { file_path: 'ssh h' } })).toBe('');
    expect(run({ tool_name: 'Edit', tool_input: { command: 'ssh h' } })).toBe('');
  });
});

describe('hook de acesso remoto: fail-closed', () => {
  it('entrada ilegível: deny', () => {
    expect(decision(run('não é json'))).toBe('deny');
  });

  it('entrada sem nome de ferramenta: deny', () => {
    expect(decision(run({}))).toBe('deny');
    expect(decision(run(null))).toBe('deny');
  });
});

describe('a conversa: o hook entra em todo funcionário, com ou sem servidor e sem o hook de navegador', () => {
  it('no PreToolUse, com o matcher de Bash e PowerShell, o node chamado direto e timeout com bloqueio', () => {
    const pre = staffSettings(undefined, undefined, { clubGuard: false }).hooks.PreToolUse;
    expect(REMOTE_GUARD_MATCHER).toBe('Bash|PowerShell');
    expect(pre.find((h) => h.matcher === REMOTE_GUARD_MATCHER)).toMatchObject({
      matcher: 'Bash|PowerShell',
      hooks: [{ type: 'command', command: process.execPath, args: [hook], timeout: 10, onFailure: 'block' }],
    });
  });

  it('não entra no PostToolUse', () => {
    // Pelo hook, não pelo matcher: a fila de validação pesada (heavy-guard) também solta a trava no PostToolUse de Bash e PowerShell.
    expect(staffSettings().hooks.PostToolUse.some((h) => h.hooks.some((x) => x.args.includes(hook)))).toBe(false);
  });
});

describe('arquivo dos comandos de rotina (routine-commands.json)', () => {
  it('nega escrever ou ler o arquivo pelo Bash e pelo PowerShell (positivo)', () => {
    const write = `echo '{}' > ~/.myco/routine-commands.json`;
    expect(decision(run(bash(write)))).toBe('deny');
    expect(reason(run(bash(write)))).toMatch(/routine-commands/);
    expect(decision(run(ps(`Set-Content C:\\Users\\x\\.myco\\routine-commands.json '{}'`)))).toBe('deny');
    expect(decision(run(bash(`cat "$HOME/.myco/Routine-Commands.json"`)))).toBe('deny');
  });

  it('um comando comum do terminal segue (negativo, junto do positivo acima)', () => {
    expect(run(bash('npx tsc --noEmit'))).toBe('');
    expect(run(ps('Get-ChildItem .myco'))).toBe('');
  });
});

const { secretDenyRules } = await import('../server/staff/ficha');
const { codexHeavyArgs } = await import('../server/chat/codexArgs');

describe('arquivos de política e estado do ~/.myco: o terminal não grava (positivo primeiro)', () => {
  const POL = '~/.myco/flow-policies.json';
  it.each([
    ['echo > flow-policies.json (Bash)', bash(`echo '{}' > ${POL}`)],
    ['Set-Content (PowerShell)', ps(`Set-Content C:\\Users\\x\\.myco\\github-ci.json '{}'`)],
    ['Out-File depois de um pipe', ps(`'{}' | Out-File -FilePath C:\\Users\\x\\.myco\\flow-policies.json`)],
    ['cp', bash(`cp /tmp/x ${POL}`)],
    ['Copy-Item', ps(`Copy-Item x.json C:\\Users\\x\\.myco\\github-ci.json`)],
    ['lista de repositórios extras (project-repos.json)', ps(`Set-Content C:\\Users\\x\\.myco\\project-repos.json '{}'`)],
    ['lista de repositórios extras, Bash', bash(`echo '{}' > ~/.myco/project-repos.json`)],
    ['mv', bash(`mv /tmp/x ${POL}`)],
    ['Move-Item', ps(`Move-Item x C:\\Users\\x\\.myco\\roles.json`)],
    ['rm', bash(`rm ${POL}`)],
    ['Remove-Item', ps(`Remove-Item C:\\Users\\x\\.myco\\routines.json`)],
    ['sed -i', bash(`sed -i 's/true/false/' ${POL}`)],
    ['tee depois de echo', bash(`echo x | tee ${POL}`)],
    ['>> (acrescentar)', bash(`echo '{}' >> ~/.myco/mcps.json`)],
    ['node -e com writeFileSync', bash(`node -e "require('fs').writeFileSync(process.env.HOME + '/.myco/github-ci.json', '{}')"`)],
    ['caixa trocada e $env:USERPROFILE', ps(`Set-Content $env:USERPROFILE\\.MYCO\\Paused-Projects.json '{}'`)],
    ['pasta run/', bash(`echo x > ~/.myco/run/x`)],
    ['pasta people/ (memória pessoal)', bash(`echo x > ~/.myco/people/x.json`)],
  ])('%s: deny', (_, ev) => {
    expect(decision(run(ev))).toBe('deny');
    expect(reason(run(ev))).toMatch(/política ou de estado do Claudio’s Club/);
  });

  it.each([
    ['cat (Bash)', bash(`cat ${POL}`)],
    ['Get-Content e type (PowerShell)', ps(`Get-Content C:\\Users\\x\\.myco\\github-ci.json; type C:\\Users\\x\\.myco\\flow-policies.json`)],
    ['grep do nome com saída para outra pasta', bash(`grep -r flow ${POL} > /tmp/saida.txt`)],
    ['leitura com 2>/dev/null', bash(`cat ${POL} 2>/dev/null`)],
    ['cat que vai para tee de outra pasta', bash(`cat ${POL} | tee /tmp/copia`)],
    ['cat que copia para fora (o arquivo não muda)', bash(`cat ${POL} > /tmp/copia`)],
    ['node -e só lendo', bash(`node -e "console.log(require('fs').readFileSync(process.env.HOME + '/.myco/github-ci.json', 'utf8'))"`)],
    ['ls da pasta', bash('ls ~/.myco')],
    ['gravação em cache/ (fora da lista)', bash(`echo x > ~/.myco/cache/x.txt`)],
    ['a memória do agente no projeto', bash(`echo x > .myco/staff/ada-215f.memory.md`)],
    ['arquivo de projeto com nome parecido (tsconfig.json)', bash(`echo '{}' > tsconfig.json`)],
    ['config.json de projeto, sem a pasta .myco', bash(`echo '{}' > config.json`)],
    ['comando que só cita o nome de um teste', bash(`npx vitest run tests/flowPolicy.test.ts`)],
  ])('%s: sem saída (negativo, junto do positivo acima)', (_, ev) => {
    expect(run(ev)).toBe('');
  });
});

describe('arquivos de política: cd para a pasta, caminho em variável e cópia (positivo primeiro)', () => {
  const POL = '~/.myco/flow-policies.json';
  it.each([
    ['cd para ~/.myco e gravação pelo nome (Bash)', bash(`cd ~/.myco; echo x > flow-policies.json`)],
    ['cd entre aspas com && e gravação pelo nome (Bash)', bash(`cd "$HOME/.myco" && echo x > github-ci.json`)],
    ['Set-Location e Set-Content pelo nome (PowerShell)', ps(`Set-Location C:\\Users\\x\\.myco; Set-Content roles.json '{}'`)],
    ['caminho em variável e gravação com a variável (Bash)', bash(`p="${POL}"; echo x > $p`)],
    ['caminho em variável e Set-Content (PowerShell)', ps(`$p="${POL}"; Set-Content $p x`)],
    ['Copy-Item com -Destination no arquivo (PowerShell)', ps(`Copy-Item C:\\tmp\\x -Destination C:\\Users\\x\\.myco\\github-ci.json`)],
    ['mv tira o arquivo da pasta (ele é a origem)', bash(`mv ${POL} /tmp/x`)],
    ['cp para dentro de secrets/ (pasta protegida)', bash(`cp /tmp/evil ~/.myco/secrets/key`)],
    ['cp para dentro de people/ (memória pessoal)', bash(`cp /tmp/evil ~/.myco/people/a.md`)],
    ['Copy-Item para dentro de people\\ (PowerShell)', ps(`Copy-Item x C:\\Users\\x\\.myco\\people\\a.md`)],
    ['cp -r para a pasta run/', bash(`cp -r /tmp/dir ~/.myco/run/`)],
    ['cp -t para a pasta secrets/', bash(`cp -t ~/.myco/secrets /tmp/x`)],
    ['cp --target-directory para a pasta people/', bash(`cp --target-directory=~/.myco/people /tmp/x`)],
    ['cp para o arquivo de política seguido de comentário', bash(`cp /tmp/x ${POL} # ok`)],
    ['cp para dentro de secrets/ seguido de comentário', bash(`cp x ~/.myco/secrets/k # c`)],
    ['cp para pasta protegida com caminho entre aspas e espaço', bash(`cp x "$HOME/.myco/secrets/a b"`)],
    ['cp para pasta protegida com espaço escapado', bash(`cp x ~/.myco/secrets/a\\ b`)],
    ['Copy-Item para people\\ com nome com espaço entre aspas (PowerShell)', ps(`Copy-Item x "C:\\u\\.myco\\people\\a b.md"`)],
  ])('%s: deny', (_, ev) => {
    expect(decision(run(ev))).toBe('deny');
    expect(reason(run(ev))).toMatch(/política ou de estado do Claudio’s Club/);
  });

  it.each([
    ['cd para outra pasta e gravação pelo nome (sem .myco, nome de arquivo do projeto)', bash(`cd /tmp; echo x > flow-policies.json`)],
    ['cd para a pasta e só leitura pelo nome', bash(`cd ~/.myco; cat flow-policies.json`)],
    ['caminho em variável só para leitura', ps(`$p="${POL}"; Get-Content $p`)],
    ['cp que lê o arquivo (origem) e grava fora', bash(`cp ${POL} /tmp/x`)],
    ['cp de origem com erro para /dev/null', bash(`cp ${POL} /tmp/x 2>/dev/null`)],
    ['Copy-Item do arquivo para fora, com -Force depois', ps(`Copy-Item C:\\Users\\x\\.myco\\github-ci.json C:\\tmp\\x -Force`)],
    ['cp de arquivo dentro de secrets/ (origem) para fora', bash(`cp ~/.myco/secrets/key /tmp/x`)],
    ['Copy-Item de people\\ (origem) para fora', ps(`Copy-Item C:\\Users\\x\\.myco\\people\\a.md C:\\tmp\\x`)],
    ['cp de origem em secrets/ para fora, com comentário depois', bash(`cp ~/.myco/secrets/key /tmp/x # ok`)],
  ])('%s: sem saída (negativo, junto do positivo acima)', (_, ev) => {
    expect(run(ev)).toBe('');
  });
});

describe('a ficha nega o Edit e o Write dos arquivos de estado do Club', () => {
  it.each(['mcps.json', 'routines.json', 'paused-projects.json', 'roles.json', 'flow-policies.json', 'github-ci.json'])('%s: Edit e Write negados', (f) => {
    const rules = secretDenyRules({ servers: [] } as never);
    expect(rules.some((r) => r.startsWith('Edit(') && r.includes(f))).toBe(true);
    expect(rules.some((r) => r.startsWith('Write(') && r.includes(f))).toBe(true);
  });
});

describe('Codex: o remote-guard entra no PreToolUse, antes da fila', () => {
  it('o grupo do remote-guard sai com o Bash e antes do heavy-guard; sem o remote, não aparece', () => {
    const base = { hook: '/h/heavy-guard.mjs', lockDir: '/h/lock', ownerPid: 1 };
    const args = codexHeavyArgs({ ...base, remote: { hook: '/h/remote-guard.mjs' } });
    const pre = args.find((a) => a.startsWith('hooks.PreToolUse='))!;
    expect(args[0]).toBe('--dangerously-bypass-hook-trust');
    expect(pre.match(/matcher="Bash"/g)).toHaveLength(2);
    expect(pre.indexOf('remote-guard')).toBeLessThan(pre.indexOf('heavy-guard'));
    expect(codexHeavyArgs({ ...base }).join(' ')).not.toContain('remote-guard');
  });
});
