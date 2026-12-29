# Segurança do Claudio's Club

Este documento diz o que o Club protege, de quem, onde cada proteção mora e o que ainda não cobre.

## O que protegemos

- Segredos do dono: chaves de acesso remoto, `.env`, senhas de FTP, tokens de MCP e `~/.claude.json`.
- Os projetos do dono: código e git.
- Quadro, fichas e políticas (`~/.myco`).
- A sessão do navegador do dono.

## De quem

1. Site malicioso aberto no navegador do dono (CSRF, DNS rebinding).
2. Outro usuário ou processo da mesma máquina.
3. O próprio funcionário (agente) errando ou sob prompt injection (página, arquivo, mensagem de outro funcionário).
4. Funcionário de um projeto alcançando outro projeto.

**Fora do escopo:** malware rodando como o próprio usuário e máquina já comprometida.

## Como e onde protegemos

**Rede**
- O servidor escuta só em 127.0.0.1 (`server/index.ts`). O sandbox do Codex usa 127.0.0.2 (`server/callers.ts`).

**Porta de entrada única: `server/gate.ts`**
- Só aceita Host local (anti DNS rebinding) e só GET/POST.
- POST exige o cabeçalho `x-myco`.
- Rota de funcionário exige `x-myco-token` da conversa e fica presa ao projeto dela (`server/apiPolicy.ts`).
- Recusas vão para o log.

**Tela do dono**
- Pareamento por cookie HMAC. A chave fica em `~/.myco/secrets/pairing.key`.
- Código de uso único, válido por 2 minutos, confirmado no terminal (`server/pairing.ts`).

**Extensão do navegador**
- Só o Origin dela é aceito, só rotas permitidas e Bearer revogável (`server/gate.ts`, `server/extension/tokens.ts`).

**Bloqueios por ficha** (`server/staff/ficha.ts`, `secretDenyRules` e `REMOTE_TOOLS`)
- Negam pastas de chaves, `.vps`, `~/.myco/secrets`, memória pessoal, `~/.claude.json`, backups, `.env` reais e `*.pem`/`*.key`.
- Negam programas de acesso remoto no terminal.

**Hooks** (`scripts/hooks/`, lista em `server/staff/launch.ts`)
- `remote-guard.mjs`, `git-guard.mjs`, `mcp-write-guard.mjs`, `memory-guard.mjs`, `club-guard.mjs`.
- `club-guard.mjs` barra a porta do servidor, `claudio.localhost` e as origens registradas em `<MYCO_HOME>/run/origins` (o Vite do dev, 5173; `scripts/hooks/club-origins.mjs`). Não vê redirecionamento feito pela página.

**Execução local por projeto** (`server/localExecPolicy.ts`, `scripts/hooks/local-exec-lib.mjs`, `scripts/hooks/local-exec-guard.mjs`)
- Política por projeto em `<MYCO_HOME>/local-exec-policies.json`, fora do projeto: ligada/desligada e a lista de comandos (padrão: `docker`, `docker-compose`, `podman`, `nerdctl`). Só a tela grava (`POST /api/projects/:id/local-exec`); a ficha não edita o arquivo.
- Claude: o hook nega o comando em posição de comando (início de cada segmento depois de `;`, `&&`, `||`, `|`, `&`, `$(`, `(`, `{`, ou depois de `sudo`, `npx`, `cmd /c`, `wsl`, `Start-Process`/`start`), e o Docker Desktop por `Start-Process`/caminho. `--disallowedTools` nega o início do comando. Erro de leitura da entrada nega (fail-closed). Política estragada = ligada com a lista padrão.
- Codex: **lacuna**. A regra vai só no prompt da ficha (a mesma linha do Claude), sem hook. O Codex com `hooks.json` na conta não roda hook de nenhum tipo (ver `server/chat/codexArgs.ts`, `accountHooksFile`), e no Windows a sandbox não nega o pipe do Docker. A tela recebe o aviso `codexWarning`: "No Codex a política é só instrução, não bloqueio." Se o Codex passar a rodar os hooks da conta, a regra do Claude vale no Codex sem mudar nada aqui (ainda sem hook próprio: o hook do Codex é uma tarefa à parte).
- Lacunas do Claude (não são barreira de segurança, é proteção operacional da máquina): o que um script do projeto sobe (`npm run`, Makefile, `package.json` que chama `docker compose`); interpretadores (`node -e`, `python -c`, `powershell -Command`, `bash -c`) e `-EncodedCommand`; a escrita no arquivo da política por Bash (`echo >`), que só o `Edit`/`Write` nega. Ligar vale na próxima conversa (a regra de `--disallowedTools` é da abertura); desligar vale na hora para o hook.

**Staging remoto** (`server/stagingPolicy.ts`, `server/staff/stagingScript.ts`, `server/staff/sshMcp.ts`)
- Config por projeto em `<MYCO_HOME>/staging.json`, fora do projeto: conexão SSH, script de deploy no VPS, URL e checagem de saúde. O script e o comando de saúde rodam no VPS, então quem edita o arquivo ganha shell lá: só a tela grava (`POST /api/projects/:id/staging`, `/staging/list`, `/staging/delete`, todas `fromBrowser` e fora de `apiPolicy.ts`), e `--disallowedTools` nega `Edit`/`Write` nele. Arquivo ausente, estragado ou fora do formato = sem staging.
- `staging_subir(branch)` (MCP `myco-ssh`) só existe para a ficha com a conexão de staging. Valida a branch (`validBranchName`), resolve o SHA no origin com o git travado de `gitSafe.ts` e roda só `<deployScript> <sha>` dentro de um lock `mkdir` no VPS (com prazo, vale entre sessões e máquinas). Nunca comando livre. Exige autonomia que escreve (`plan`/`manual` recusam), nos dois motores; não exige `sshWrite`. Em `--allowedTools` do Claude: o deploy não pede confirmação (staging, não produção; o consentimento é marcar a conexão na ficha).
- Lacuna: o `Edit`/`Write` negado não cobre escrita por Bash (`echo >`) nem por interpretador; quem tem Bash fora da sandbox pode regravar `staging.json`. Mesma lacuna da política de execução local, mas aqui o efeito é shell no VPS de staging. Mitigação: usuário do VPS só de staging, sem root, só com permissão de rodar o script (o grupo `docker` equivale a root).

**Servidor remoto**
- Só pelos MCPs `myco-ssh` e `myco-ftp`, e só nas conexões marcadas na ficha.
- Escrita exige permissão de escrita e autonomia (`server/staff/launch.ts`, `server/staff/sshMcp.ts`, `server/staff/ftpMcp.ts`).

**Cofre de segredos** (`~/.myco/secrets`, `server/secretVault.ts`)
- DPAPI no Windows. No Linux, o chaveiro do sistema (Secret Service, pelo `secret-tool`; `server/secretKeyring.ts`): o arquivo do cofre guarda só o marcador `v1:keyring:<id>`. Sem chaveiro (servidor sem sessão gráfica, `secret-tool` ausente, bloqueado), cai para arquivo 0600/0700 sem cifra, com aviso no log e na resposta de salvar. macOS: só o arquivo. O valor entra só por stdin (em base64).
- Segredos antigos em arquivo (`v1:file:`) seguem lidos e migram para o chaveiro na subida do servidor, cada um conferido por leitura antes de o arquivo virar marcador; falha deixa o arquivo como estava. `MYCO_VAULT_KEYRING=off` desliga; só a casa padrão `~/.myco` usa o chaveiro (`=on` liga com `MYCO_HOME` personalizado).
- A ficha dos funcionários nega `Bash(secret-tool:*)` (o chaveiro destravado lista tudo). Terminal ainda fura (lacuna 1).
- MCPs da biblioteca: env e cabeçalhos saem do cofre na subida (`server/staff/mcpLaunch.ts`).
- Segredo na saída de comando: a origem é rastreada por HMAC, sem expor o valor (`server/chat/secretOrigin.ts`).

**Git**
- `.gitignore` exclui `.env*`, `.vps/`, `.myco/`, `faces/`, `PLANO.md`, `.claude/worktrees`, `.claude/settings.local.json` e `.claude/agents`.
- O MCP `myco-git` commita só os caminhos informados, nunca dá push em main/master nem force. O merge é do dono.
- Chave por ficha "Pode publicar pelo terminal" (`canPublish`, t-f0c4af; só o dono liga, pela tela; padrão desligado; selada como `canRelease`): o terminal mantém a credencial do GitHub e o `git-guard` roda com `--publish`, que libera só `git push origin <branch>` e `gh pr create`. Segue barrado: force, main/master, apagar branch remoto, `--all`/`--tags`, outro remoto, `gh pr merge`, token do gh, mudança em `.github/` (conferida contra `refs/remotes/origin/main|master`; sem base ou com erro do git, barra) e as outras regras do hook. O terminal do Codex não tem rede para o GitHub. Ver a lacuna 6.

**Navegador**
- Navegador do dono (Claude in Chrome): regras só no prompt da ficha (veja lacuna 3).
- Navegador limpo (`myco-navegador`, sem cookies) para todo o resto.

## Lacunas conhecidas (riscos residuais)

1. **Terminal fura os bloqueios.** Eles valem para Read/Edit, não para Bash/PowerShell: quem tem terminal lê arquivo bloqueado por outro comando. Mitigação: chave com senha ou agente e usuário sem root no servidor.
2. **O cofre não protege de processo do próprio usuário.**
3. **Navegador do dono sem barreira técnica.** São só instruções ao modelo. Prompt injection em página com sessão logada é o maior risco residual.
4. **Regra com espaço no caminho não vale.** Sobra só o bloqueio por nome. Correção em outro card.
5. **Falsos negativos dos hooks `git-guard` e `remote-guard`:** comando montado, binário renomeado, socket aberto por Node ou Python.
6. **Ficha com a chave de publicar é voto de confiança.** Com a credencial no ambiente do terminal, `printenv GH_TOKEN` (se o token estiver na variável), a leitura do login do `gh` (`~/.config/gh/hosts.yml`) ou um script em Node ou Python a alcançam: o `git-guard` só recusa a forma direta do comando. A chave vale a partir da próxima conversa: desligá-la não tira a credencial de uma conversa já aberta (o ambiente do processo é fixo). Mitigação: ligar só para quem o dono confia; guardar o login do `gh` e do Git no cofre do sistema (keyring/Git Credential Manager), não em variável de ambiente.

## Reportar vulnerabilidade

- Use o GitHub Security Advisories do repositório ("Report a vulnerability"). **Nunca** abra issue pública.
- Versão suportada: só a última publicada.
- Resposta por melhor esforço, sem prazo garantido.
