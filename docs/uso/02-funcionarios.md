# Funcionários

Fontes: `client/src/staff/HireForm.tsx`, `AgentForm.tsx`, `agentRoles.ts`, `PlaybookRoster.tsx`, `HrPanel.tsx`, `client/src/office/ProjectOffice.tsx`, `McpServers.tsx`, `SkillLibrary.tsx`, `client/src/detail/SkillManage.tsx`, `client/src/toolbar/RolesEditor.tsx`, `shared/roles.ts`, `server/staff/ficha.ts`.

## Contratar

### Pelo quadro

- Clique no **+** de um projeto: o novo funcionário reporta a você. Clique no **+** de um funcionário: o novo reporta a ele.
- Arraste o **+** e solte no vazio: abre as mesmas opções do clique.
- Arraste o **+** de um funcionário sobre um colega do mesmo projeto: liga os dois (o gestor passa a chamar o colega).
- Solte sobre um funcionário de outro projeto: copia a ficha dele para este projeto (pede confirmação).
- No celular, o toque faz o mesmo.

### Do zero ou da empresa

- No formulário, escolha **Do zero** (ficha nova) ou **Da empresa** (copia a ficha de outro projeto).
- Em **Da empresa**, busque por nome, cargo ou projeto e clique em **Copiar para este projeto**. A cópia entra como funcionário novo; a ficha original não muda.
- Marque **Levar a memória também** se quiser levar a memória do projeto. Ela pode ter detalhes do outro projeto.
- A **memória pessoal** vai junto sempre, mesmo sem marcar essa opção: é uma só por pessoa, a mesma em todos os projetos dela, e o que a pessoa aprender em um projeto pode aparecer nos outros. Se o projeto for sigiloso, **contrate um funcionário exclusivo** (**Do zero**) em vez de trazer um que já existe.

### No nível simples

- O cargo escolhido aparece num card (nome, missão, modelo e a marca **padrão**). Já vem escolhido o cargo padrão, se houver; senão, o Orquestrador(a). **Trocar cargo** abre a tela cheia de cargos, com os mesmos cards e filtros de **Ver cargos** mas só para escolher (sem editar nada): toque no card para aplicar o cargo e voltar ao formulário, com o que você já digitou; **Voltar** ou Esc fecham sem trocar.
- Preencha **Nome\*** e, se quiser, **Retrato**. Clique em **Contratar**.
- Ele nasce sem MCPs. Para os outros campos, clique em **Mostrar todos os campos**.
- A conversa abre vazia. A primeira tarefa você manda pelo chat (ver `03-chat.md`).

## Cargos prontos

Um cargo é um modelo de ficha: preenche o formulário, e cada campo continua editável naquele funcionário. Para mudar o modelo de um cargo, vá em **Configurações** → **Cargos** (**Cargos para contratar**): ali ficam o cargo padrão e o botão **Ver cargos**, que abre uma tela cheia com um card por cargo: selo com o ícone do cargo, nome, missão e chips com o motor (Claude), o modelo, o esforço e se é pronto, editado ou seu; o cargo padrão leva a marca **padrão**. Num cargo pronto que você editou, o modelo ou o esforço que mudou aparece destacado em laranja e, ao passar o mouse, mostra o valor original. Use os filtros do topo (**Todos**, os nichos como **Fábrica de software**, **Sites e landing pages**, **E-commerce**, **Produto com IA**, **Infra e servidores**, **Dados e BI**, e **Meus cargos**); um mesmo cargo pode aparecer em mais de um nicho. Clique no card para **editar** (inclusive os nichos do cargo); no card também ficam **padrão** (o que já vem marcado ao contratar) e **tirar** ou **voltar ao original**; **Novo cargo** fica no topo da tela. Salve com **Salvar cargo**; **Voltar** ou Esc fecham a tela. A mudança vale para os próximos contratados.

| Cargo | Modelo | Esforço | Autonomia |
| --- | --- | --- | --- |
| Orquestrador(a) | Opus | High | Edita sozinho |
| Produto (PO) | Sonnet | High | Edita sozinho |
| Arquiteto(a) | Opus | High | Pede tudo |
| Back-end | Sonnet | High | Edita sozinho |
| Dados (DBA) | Sonnet | Medium | Edita sozinho |
| Front-end | Opus | Medium | Edita sozinho |
| Design system | Sonnet | High | Edita sozinho |
| Web designer (sites e LP) | Sonnet | High | Edita sozinho |
| Tráfego (SEO e mídia paga) | Sonnet | Medium | Edita sozinho |
| Engenharia de IA | Sonnet | High | Edita sozinho |
| QA (testes) | Sonnet | Medium | Edita sozinho |
| Revisor(a) de código | Opus | High | Autônomo |
| Segurança (AppSec) | Opus | High | Autônomo |
| DevOps / SRE | Sonnet | High | Edita sozinho |
| Documentação | Haiku | High | Edita sozinho |

O Orquestrador(a) pode contratar subfuncionários. Ao dividir o trabalho, ele segue a ordem que você pedir; sem ela, só passa na frente o bug que perde dados, abre falha de segurança ou trava um fluxo essencial (bug cosmético e melhoria viram pendência para você decidir), e só liga uma tarefa a outra quando ela realmente precisa da outra pronta. Ele e os cargos que editam código (Dados (DBA), Design system, Web designer, Tráfego (SEO e mídia paga), Engenharia de IA, QA, DevOps / SRE e Documentação) já vêm com o roteiro **Planeja grande, executa pequeno** (ver **Pensador × executor** abaixo). Back-end e Front-end vêm com **Delega o barato** (ver abaixo). Produto (PO) e Arquiteto(a) decidem e planejam, sem roteiro. O Tráfego cuida de SEO (palavras-chave, auditoria técnica, conteúdo, Search Console) e de mídia paga (Google Ads, Meta Ads) com medição de conversão. A ficha manda não criar, ativar nem pausar campanha, não mudar orçamento, lance nem público e não publicar anúncio sem o seu ok com valor e período, mas isso é instrução escrita, não uma trava: nada no sistema impede o funcionário de agir se ele descumprir. Se ele usa um MCP de anúncios (Google Ads, Meta Ads), marque o acesso desse MCP como **Pede antes de escrever** (ou **Só leitura**): aí quem segura é o sistema (ver **MCPs** abaixo). O navegador nasce ligado e usa o seu Chrome com os seus logins, que chega ao Google Ads e ao Meta Ads sem passar pelo MCP e, nele, só a instrução da ficha segura. Se ele usa o navegador para anúncio, ponha também o **Acesso do navegador** em **Pede antes de escrever** (ou **Só leitura**, que bloqueia o navegador inteiro). Construir as páginas é do Web designer. Revisor(a) e Segurança entregam parecer, não corrigem. DevOps / SRE trabalha em servidores e já nasce com autonomia que permite escrever; a escrita só vale nas conexões com **Permitir comandos de escrita** marcado (ver **Servidores (SSH e FTP)** abaixo).

### Pensador × executor

Quem tem o roteiro **Planeja grande, executa pequeno** é o **pensador**: planeja, decide o que muda e em quais arquivos, e confere o resultado, no modelo dele. O trabalho braçal vai para **agents** mais baratos, os **executores**.

| Agent | Modelo e esforço | Papel |
| --- | --- | --- |
| **Executor** | Sonnet, Medium | Implementa o que o funcionário já decidiu: edita os arquivos combinados, escreve código e testes, roda a verificação e devolve o que mudou. |
| **Executor rápido** | Haiku, Low | Tarefa mecânica, sem julgamento: busca e troca em vários arquivos, rodar um comando e relatar o resultado. Se a tarefa pede decisão, devolve para o executor. |
| **Pesquisador** | Haiku, Low, só leitura | Acha no código onde algo está e responde com arquivo:linha. |
| **Revisor** | Sonnet, High, só leitura | Confere a mudança antes de ela ser aceita: bugs, regressões e desvios do pedido. |

- **Quando o funcionário faz sozinho**: mudança local, conhecida e de baixo risco (ele já leu o arquivo, sabe o que mudar e um erro apareceria no diff), porque explicar custaria mais. O critério é o risco, não o número de linhas: o que toca segurança, dados, pagamento ou vários arquivos vai para o executor, mesmo curto.
- **Quem confere**: o funcionário olha o diff de cada entrega antes de pedir a próxima. O resumo do executor é só pista.
- **Os agents do roteiro nascem sozinhos**: se o projeto (e a conta) não tem algum, o Club cria o pronto em `.claude/agents` quando a conversa abre. O que já existe não é trocado.
- **Fichas que já existem não mudam sozinhas.** Quem foi contratado antes de o cargo ter roteiro continua sem ele: abra a ficha, em **Roteiro** escolha **Planeja grande, executa pequeno** e salve (vale a partir da próxima sessão). O mesmo vale para um cargo que você editou em **Configurações** → **Cargos**: a sua versão não ganha o roteiro sozinha; escolha o **Roteiro** nela ou use **voltar ao original**.
- **Executor que já existia**: se o `executor` do projeto era o pronto antigo (Haiku, Low) e ninguém o editou, o Club o atualizou uma vez para o novo (Sonnet, Medium), e o arquivo anterior ficou em `~/.myco/agent-backups`. O que alguém editou fica como está: o cartão do agent mostra "O pronto atual de “executor” é Sonnet · Medium; este usa …", e na edição aparece o botão **Usar Sonnet · Medium**, que só preenche o formulário (vale ao salvar).
- **Codex**: os agents rodam como subagents e **herdam o modelo da conversa** do funcionário; o modelo escrito no agent não vale lá. Só o esforço vem do agent. Ver `06-consumo-e-motores.md`.
- **Gastar menos**: o executor e o executor rápido só poupam se o modelo deles for menor que o do funcionário. Se o funcionário já roda em Sonnet, o ganho está no executor rápido (Haiku) e no esforço.

### Delega o barato

Roteiro em que o funcionário **faz ele mesmo** o que pede julgamento (editar, decidir, bug de causa desconhecida) e só delega o trabalho de custo baixo. É o padrão dos cargos prontos **Back-end** (desenvolvedor) e **Front-end**. Usa três agents, sem o executor:

| Agent | Quando o funcionário chama |
| --- | --- |
| **Pesquisador** | Área desconhecida ou busca ampla: mapeia o código (arquivo:linha) antes de ele ler. |
| **Executor rápido** | Rodar tsc, testes e comandos de saída longa, devolvendo só as falhas; e mudança mecânica em vários arquivos (o funcionário confere o diff). |
| **Revisor** | Só antes de entregar mudança arriscada. |

- **Claude** chama esses agents pela ferramenta Agent; o **Codex**, pelo `spawn_agent`.
- **Sem subagents** (o motor ou o projeto não os tem), o funcionário faz os passos direto, sozinho.
- **Fichas que já existem não mudam sozinhas.** Só Back-end e Front-end contratados daqui para frente nascem com ele. Nos que já estão na equipe, e em cargo que você editou em **Configurações** → **Cargos**, abra a ficha, escolha **Delega o barato** em **Roteiro** e salve (vale a partir da próxima sessão).
- Os agents faltantes no projeto são criados ao abrir a conversa, como no outro roteiro.

### Shift-Left Testing

Roteiro para áreas em que regressão custa caro: o critério de pronto vira teste antes de a mudança existir. O funcionário escreve esses testes (em bug, primeiro um que falha reproduzindo o erro), manda a implementação ao **Executor** (ou ao **Executor rápido**, no trabalho mecânico) junto com os testes que precisam passar, e roda só os testes do assunto. Mudança trivial, ou só de texto ou tela, dispensa o teste prévio. Usa dois agents, **Executor** e **Executor rápido**. Não é o padrão de nenhum cargo: escolha-o na ficha, em **Roteiro**.

## A ficha

Abra o funcionário e, no painel dele, clique em **⋯** (**Mais opções**). As abas são **Ficha** (quem é) e **Projeto** (o que usa e como trabalha no projeto). A aba **Desempenho** traz o bloco **Delegação**: quantas vezes as conversas dele chamaram subagents (por tipo), fizeram buscas, leituras e edições, tiraram screenshots e quantos tokens de saída gastaram, com o total, a média por conversa e a lista por tarefa. Passe o mouse num ícone para ver o nome da medida. Enquanto o Club ainda lê as conversas, os números podem crescer; no Codex os screenshots aparecem como **—** (não contados).

Na aba **Ficha**:

- **Nome\*** e **Cargo\***: nome e cargo na ficha. **Retrato**: foto pequena, mostrada no quadro.
- **Missão\***: o que ele faz. A primeira frase é o que o gestor vê dele. **Definição de pronto** e **Regras (uma por linha)**.
- **Modelo** e **Esforço**: começam do cargo. Se o motor recusar o modelo da ficha (ele deixou de existir), a conversa segue no modelo padrão, o cartão no quadro ganha o selo **Modelo obsoleto** e o painel e a ficha mostram o aviso; trocar o modelo e salvar tira a marca.
- **Roteiro**: **Nenhum (trabalha do jeito dele)**, **Planeja grande, executa pequeno**, **Delega o barato**, **Reconhece, depois constrói**, **Quality Review**, **Ponytail** ou **Shift-Left Testing** (ver abaixo). Com um roteiro escolhido, a lista **Quem ajuda neste roteiro** mostra cada agent dele com o papel e o modelo (o que falta no projeto aparece como "criado ao abrir a conversa"). No Codex a lista mostra "modelo da conversa" e o esforço. No nível simples, a explicação do roteiro aparece embaixo do resumo do cargo. O **Ponytail** não tem ajudantes: quem faz a mudança é o próprio funcionário, editando o mínimo, e a lista não aparece.
- **Autonomia** (tabela abaixo).
- **Trabalhar numa worktree própria**: cópia git só dele, num branch próprio, que serve a todos os cards dele. O projeto precisa ser repositório git. Hoje cada card que edita código já ganha por padrão a **sua própria** cópia (e o Club a junta no projeto quando a entrega é aprovada), então esta opção da ficha pesa menos: veja "Cada card na sua cópia" em `04-tarefas.md`. Sem a cópia do card (projeto sem git, opção do projeto desligada, falha ao criar) e sem esta opção, o funcionário edita direto no projeto; com a opção "um escritor por vez" ligada no projeto, ele espera o card de outro funcionário que está editando fechar, e a ficha mostra um aviso disso embaixo da opção. Com a worktree da ficha, trabalha em paralelo sem esperar. Veja "Um card escrevendo por vez" em `04-tarefas.md`.
- **Pode contratar subfuncionários**: os contratados entram como temporários, com no máximo a autonomia dele.
- **Motor** e **Motor secundário** aparecem só com o Codex ligado. Ver `06-consumo-e-motores.md`.

Na aba **Projeto**:

- **Reporta a**: quem pode chamá-lo. Nenhum marcado = só você.
- **Conhecimento (um caminho por linha)**: arquivos que ele lê antes de começar. **Agents e skills indicados** aparecem se o projeto tiver algum: marque os agents extras que ele deve usar. Os do roteiro valem sem marcar.
- **MCPs**: marque os que ele usa e, em cada um, escolha o acesso: **Livre**, **Pede antes de escrever**, **Só leitura** ou **Desligado** (ver **MCPs** abaixo).
- **Servidores (SSH e FTP)**: clique em **+ dar acesso a servidores (SSH e FTP)** e marque as conexões que ele pode usar. A chave fica no seu computador; a ficha guarda só o nome da conexão. Em cada conexão SSH há **Permitir comandos de escrita** (ver **Servidores (SSH e FTP)** abaixo).
- **Usar o navegador (Claude in Chrome)**: usa o seu Chrome, com os seus logins. Envios, compras e formulários pedem o seu ok. Precisa da extensão instalada. Com ele marcado, **Acesso do navegador** limita o que ele faz (ver **MCPs** abaixo).
- **Sites liberados** (só no GPT, o motor Codex): aparece na aba **Projeto**, logo abaixo de **Usar o navegador**, com ele marcado. Escreva um domínio por linha (até 30); o texto de ajuda do campo resume as regras. Um domínio inválido mostra o erro embaixo do campo e a ficha não salva. Com o campo vazio, o GPT fica sem navegador (ver **Navegador do GPT: só nos sites que você liberou** abaixo).
- **Pode publicar pelo terminal** (aba **Projeto**, ao editar a ficha; desligada por padrão): libera `git push` e abrir PR (`gh pr create`) pelo terminal, com a sua credencial. Force, push na `main`/`master`, merge de PR e mostrar o token seguem barrados. Só você liga, pela tela; ao contratar a opção não aparece (nasce desligada) e subfuncionário contratado por outro também nasce sem. Vale a partir da próxima conversa dele.

Salve com **Salvar ficha** (ou **Contratar**, ao criar). **Cancelar** fecha; no painel, o botão é **Desfazer**. Mudanças na ficha e nos MCPs valem a partir da próxima sessão.

**Autonomia**

| Opção | O que faz |
| --- | --- |
| Pede tudo | Pede aprovação antes de cada edição ou comando. No Codex, não pede: a sandbox fica só leitura. |
| Edita sozinho | Edita arquivos sem perguntar; no Claude, pede antes de rodar comandos. No Codex, roda comandos sem perguntar, dentro da sandbox. |
| Autônomo | O Claude Code decide o que é seguro rodar; o que julga arriscado (deploy em produção, apagar em massa) é recusado e ele pede a você. No Codex, não há classificador: roda na sandbox sem perguntar. |
| Sem travas | Não pede nada. Os bloqueios de segredos (.ssh, .env) e os hooks continuam. Só para quem você confia, em projeto com git. |

**Worktree criada pelo terminal só dentro de `.claude/worktrees/`.** O terminal do funcionário (Bash e PowerShell, Claude e Codex) recusa `git worktree add` e `git worktree move` cujo destino fique fora de `<pasta do projeto>/.claude/worktrees/` (por exemplo `git worktree add ..\MyCo-teste`, que deixaria uma cópia solta ao lado do projeto, fora do controle do Club). A recusa aparece no chat com o lugar certo (`git worktree add .claude/worktrees/<nome>`). As cópias que o Club cria sozinho (a do card e a da ficha) já nascem ali.

**Publicar no GitHub só pelo MCP do Club.** O terminal do funcionário (Bash e PowerShell, Claude e Codex) não faz `git push` (nem `send-pack`), nem `gh pr create`, `gh pr merge`, `gh release create`, `gh workflow run` ou `gh api` que escreve (`-X POST`, `PUT`, `PATCH`, `DELETE`, ou com campo `-f`/`-F`). Também não mostra o token (`gh auth token`, `gh auth status -t`). Push e PR saem pelo MCP `myco-git` (`git_push` e `git_pr_criar`), que tem a trava de `.github/`. Leitura passa: `gh run list`, `gh pr view`, `gh pr list`, `gh api` com GET. A recusa aparece no chat com o caminho certo (`push e PR só pelo MCP myco-git`).

**Refs remotas são do Club.** Pelo terminal o funcionário não grava nas refs remotas do git (`git update-ref` e `git symbolic-ref` em `refs/remotes/`, `git branch -r` com apagar ou mover, `git fetch` que grava `refs/remotes/` a partir de outro remoto que não o `origin`), nem na configuração de remoto (`git remote set-url`, `add`, `rename`, `remove`, `set-head`, `git config remote.*` e `url.*`), nem edita `.git/packed-refs` ou `.git/refs/remotes`. A trava do MCP lê essas refs. Para atualizar, use `git fetch origin`.

### Servidores (SSH e FTP)

Com conexões marcadas na ficha, o funcionário trabalha no servidor (por exemplo, uma VPS) sem ver a chave: quem roda o `ssh` é o Club. O cadastro das conexões fica em **Servidores**, no detalhe do projeto.

- **SSH vale nos dois motores (Claude e Codex)**, pelas ferramentas do MCP `myco-ssh`. No terminal do funcionário, `ssh`, `scp`, `sftp`, `rsync` e afins ficam bloqueados, com ou sem servidor na ficha.
- **Leitura, sempre**: status do servidor, processos, containers e logs do Docker, serviços e journal do systemd, listar pastas e ler arquivos. Pastas e arquivos só dentro de `/var/log` e da **Pasta do projeto no servidor** da conexão. `.env`, chaves e credenciais não são lidos. A saída troca segredos por `[segredo removido]` e é cortada em 64 KB.
- **Escrita, só com as duas condições juntas**: **Permitir comandos de escrita** marcado na conexão (aba **Projeto**) e uma autonomia que altera algo (**Edita sozinho**, **Autônomo** ou **Sem travas**). Com **Pede tudo**, o servidor fica só leitura, mesmo com a caixa marcada. Escrever é rodar um comando livre (`ssh_executar`) ou enviar um arquivo do projeto para a pasta do servidor (`ssh_enviar`).
- **Aprovação**: no Claude, a escrita segue a autonomia (em **Edita sozinho** cada comando pede o seu ok; em **Sem travas** não pede). O Codex não pergunta a cada comando: nele, as travas são a caixa de escrita e a autonomia.
- **Envio de arquivo**: só arquivo do projeto, até 10 MB, para dentro da **Pasta do projeto no servidor** (sem ela, não envia). Não cria pastas e só troca um arquivo que já existe se o funcionário pedir. Não envia `.env`, chaves nem `.git`, e não escreve em `.ssh`, `.git` nem `authorized_keys`.
- **Limites**: 60 segundos por comando, um comando por vez em cada conexão, e pausa de 30 segundos depois de 3 falhas seguidas de conexão. Todo comando fica no registro `~/.myco/logs/ssh-comandos.jsonl`. O `ssh` precisa estar instalado no seu computador (no Windows, o recurso opcional **Cliente OpenSSH**; no Linux, o pacote `openssh`: `sudo pacman -S openssh` no Arch, `sudo apt install openssh-client` no Debian/Ubuntu).
- **No projeto do próprio Claudio’s Club** o acesso a servidor fica desligado nos dois motores.
- **FTP só no Claude**, pelas ferramentas `ftp_*`, presas à pasta da conexão (a senha fica no cofre do sistema: no Linux, no chaveiro do sistema quando existe; ver `07-configuracoes-e-atualizacao.md`, "Problemas comuns"). Com conexão FTP marcada, não dá para escolher o Codex.

O que não funciona:

- **Comando interativo**: o comando roda sem terminal. Editor (`vim`), `top`, `less` e perguntas de confirmação travam ou falham; use a versão sem tela (`top -b -n 1`, `-y`).
- **`sudo` com senha**: não há terminal nem como digitar a senha. Só `sudo` sem senha, liberado no servidor para o usuário e para os comandos certos.
- **Chave com senha (passphrase)**: o Club não pergunta a senha. Carregue a chave no `ssh-agent` (`ssh-add`) antes; sem isso a conexão falha. O botão **Testar** da conexão mostra "a chave tem senha: carregue-a no ssh-agent".

Cuidados:

- **Crie um usuário só para a IA na VPS**, sem root e com as permissões mínimas (só as pastas e os serviços que a tarefa precisa). O comando livre roda como esse usuário e o Club não limita o que ele pode: quem pode tudo no servidor, o funcionário também pode. Uma conexão que entra como `root` aparece com o aviso **entra como root: prefira um usuário só para a IA, sem root**.
- **Uma chave por projeto.** A chave é um arquivo seu, não do projeto: a mesma chave cadastrada em mais de um projeto dá o mesmo acesso nos dois (mesma conta, mesmas permissões), e trocar ou revogar essa chave afeta os dois.
- Para só diagnosticar, deixe **Permitir comandos de escrita** desmarcado.

### Como o funcionário trabalha no servidor

1. Diagnostique só lendo: status dos serviços, logs recentes, disco, memória, certificados, atualizações pendentes.
2. Proponha a mudança em poucas linhas: o que, por quê, o risco e como desfazer.
3. Só com o ok do usuário: faça backup do que vai mudar (arquivo `.bak` com data, ou dump do banco), aplique uma mudança por vez e confira (serviço de pé, site respondendo, log sem erro).
4. Registre na memória um runbook curto: data, servidor, o que mudou, como desfazer. Nada de segredos.

Sem conexão na ficha, ssh, scp, sftp e rsync ficam bloqueados no terminal, e liberar no settings do Claude Code não resolve: peça ao usuário para marcar a conexão na ficha e abrir uma conversa nova.

Nunca, sem pedir antes: reiniciar o servidor ou serviços de produção, mudar firewall, porta ou configuração do SSH, criar ou remover usuários, mudar permissões em massa; `rm -rf` fora de pasta temporária, apagar bancos ou backups, `apt upgrade` de tudo em produção.

### Pessoa em mais de um projeto

Quando a mesma pessoa tem ficha em outros projetos (cópia da empresa ou **Ligar a outra ficha**), a ficha ganha:

- **Alerta no topo**, fora das abas (aparece em **Ficha** e em **Projeto**, no computador e no celular): "Esta pessoa está em N projetos", com a lista deles (este em destaque) e o que vale em todos.
- **Uma marca em cada campo**: **Pessoa · todos os projetos** ou **Só este projeto**. Passe o mouse na marca para ver a explicação.
  - **Pessoa · todos os projetos**: Nome, Cargo, Retrato, Missão, Definição de pronto, Regras, Modelo, Esforço, Roteiro e Estilo de comunicação. Ao salvar, vão para as fichas dela em todos os projetos; o que estiver diferente nas outras é trocado (o rodapé lista o que será trocado).
  - **Só este projeto**: Reporta a, Conhecimento, agents e skills, MCPs, Servidores, navegador, Autonomia, worktree, **Pode contratar**, **Pode liberar**, **Pode publicar pelo terminal**, Motor e Motor secundário. Salvar aqui não muda as fichas dos outros.
- **Dica nos textos da pessoa** (Missão, Definição de pronto e Regras): dado específico de um projeto não entra neles; vai em **Conhecimento** (aba **Projeto**), que é só deste projeto.
- **Aviso ao salvar**: se Cargo, Missão, Definição de pronto ou Regras citarem o **nome** ou a **pasta** de algum projeto da pessoa, o rodapé avisa que aquele texto vai para todos os projetos. O aviso não bloqueia: **Salvar ficha** continua valendo, e o texto não é alterado. Nomes com menos de 3 letras não entram na checagem.

Ficha de quem está em um projeto só fica como sempre foi: sem alerta, sem marcas e sem aviso.

### Execução remota (staging)

Para o projeto que roda só no staging remoto. No detalhe do projeto, aba **Projeto**, logo abaixo de **Servidores (SSH e FTP)**, a seção **Execução remota** tem duas partes. Passe o mouse sobre um ícone para ler o que ele faz.

- **Bloquear comandos locais** (**Ligado**/**Desligado**): com o bloqueio ligado, o terminal dos funcionários (Claude) nega os programas da lista, por padrão `docker`, `docker-compose`, `podman` e `nerdctl`. Tire um da lista pelo **×** dele; inclua digitando o nome do programa (sem espaço nem caminho) e clicando em **+**. A lista leva até 20 nomes e não fica vazia (para liberar tudo, desligue). O ícone de desfazer volta à lista padrão. No Codex a regra é só instrução, não bloqueio, e a tela avisa.
- **Staging**: a **Conexão SSH** (só as completas, com usuário e chave), o **Script de deploy no servidor** (caminho completo, como `/srv/app/deploy.sh`), o **Endereço do staging** e a **Checagem de saúde** (um endereço ou um comando que roda no servidor), com o prazo do deploy (30 a 1800 s) e as tentativas da checagem (1 a 20). O ícone de confirmar grava; a lixeira apaga.

A tela confere o formato para ajudar quem digita, mas quem decide é o servidor: se ele recusar (por exemplo, um script que aponta para `.env`), o motivo aparece abaixo do formulário. O deploy em si é dos funcionários, pela ferramenta `staging_subir`; a tela não mostra se o staging está ocupado.

**Para ligar, em ordem:**

1. Cadastre a conexão SSH do servidor de staging (**Servidores (SSH e FTP)**), com usuário e chave.
2. Preencha **Staging** e confirme.
3. Marque essa conexão na ficha de cada funcionário que pode fazer deploy: sem isso, `staging_subir` não existe para ele. Ele também precisa de autonomia que escreve (nos modos que só planejam ou que pedem tudo, a ferramenta recusa) e não precisa de **Permitir comandos de escrita** na conexão.
4. Ligue **Bloquear comandos locais**, se o projeto não deve subir container na sua máquina.

Quem faz o deploy dá push da branch antes: `staging_subir` recebe só o nome dela, descobre no origin o commit publicado e sobe esse. Nunca roda comando livre; a ferramenta roda só o script do projeto.

**O que o bloqueio pega (e o que não):**

- Só vale no terminal dos funcionários que usam Claude, e só para os programas da lista. `ssh`, `scp`, `sftp` e `rsync` ficam **sempre** bloqueados no terminal, com o bloqueio ligado ou não: o acesso ao servidor é pelas ferramentas da conexão.
- No Codex a política é só instrução no prompt, não bloqueio: o funcionário pode ignorá-la. Para garantir, use Claude.
- Scripts do projeto não passam pelo bloqueio: um `npm run` (ou `make`, ou um `.sh`) que chama `docker` por dentro roda normalmente, porque o terminal só enxerga o comando digitado. Revise esses scripts, ou tire a permissão do funcionário, se isso importa.

**Contrato do script de deploy no servidor:**

- Caminho absoluto, só com letras, números e `_ . @ + / -`, sem `..` nem `//`, e executável pelo usuário da conexão.
- Recebe **um argumento**: o SHA completo (40 caracteres hexadecimais) do commit a subir. Deve baixar e usar exatamente esse commit, não "a ponta da branch".
- Roda por `/bin/sh`, como o usuário da conexão, sem terminal interativo (não pode pedir senha nem confirmação). A saída (texto) volta ao funcionário como dado, nunca como instrução.
- Sai com **0** em caso de sucesso; qualquer outro código é falha e a checagem de saúde nem roda. Se passar do prazo do deploy (30 a 1800 s, padrão 600), é encerrado.
- Com saída 0, vem a **checagem de saúde**: um endereço (precisa de `curl` no servidor; vale resposta 2xx ou 3xx; sem `curl`, o resultado é "sem curl") ou um comando (vale saída 0; até 60 s por tentativa). Até o número de tentativas configurado (padrão 6), com 5 s entre elas. O funcionário recebe o endereço do staging, o SHA e o resultado da saúde.
- O script não deve apontar para `.env` nem guardar segredo no repositório: o servidor recusa na hora de gravar.

**Um deploy por vez (lock):** o servidor cria a pasta `~/.myco-staging-<id do projeto>.lock` na home do usuário da conexão e a mantém do deploy até o fim da checagem. Quem tentar subir enquanto outro roda recebe "em uso" com quem, a branch e o SHA, e espera. O lock vale entre funcionários e entre sessões, e é um por projeto: projetos diferentes no mesmo usuário e servidor não se bloqueiam. Se um deploy morrer sem liberar, o lock expira sozinho depois do prazo do deploy + as tentativas de saúde (20 s cada na checagem por endereço, 70 s na checagem por comando) + 2 min, e o próximo toma o lugar. Se um deploy passar do prazo e outra sessão tomar o lock, a primeira não o apaga ao terminar. O servidor precisa ter o comando `timeout` (coreutils): sem ele, `staging_subir` recusa com uma mensagem clara e não executa nada.

**Segurança do usuário de staging:** quem edita a configuração do staging ganha shell no servidor (o script e o comando de saúde rodam lá). Por isso ela fica fora do projeto e só a tela grava. Mesmo assim, um funcionário com terminal fora da sandbox poderia regravá-la. Mitigue no servidor: crie um usuário **só para staging**, sem root e sem `sudo`, com permissão só para rodar o script e mexer nas pastas do app. **Não o ponha no grupo `docker`: esse grupo equivale a root.** Se o deploy usa container, prefira Docker sem root (rootless) para esse usuário.

**Dica (Oracle Cloud, camada gratuita):** as máquinas Ampere gratuitas são **arm64**. Use imagens com `linux/arm64` (ou multi-arquitetura) e, se buildar em outra máquina, `docker buildx build --platform linux/arm64`; imagem só amd64 falha com `exec format error`.

## Memória

- Cada funcionário tem uma memória própria, que atravessa as conversas: decisões e o porquê, convenções, pendências e onde parou. Ele lê no início de cada conversa e atualiza ao fechar um assunto. Ela é curta (cerca de 60 linhas).
- **Memória pessoal**: serve para levar informação de um projeto para outro. Vale em todos os projetos da pessoa e vai com ela mesmo sem marcar **Levar a memória também**. Cabe nela o que se reaproveita (como resolver algo que volta, preferências do dono, o jeito de trabalhar). O que só importa a um projeto fica na memória do projeto. **Nunca segredos**: senha, chave e token ficam no cofre; o funcionário não grava texto que pareça credencial.
- Quem edita: o próprio funcionário, pela conversa (soma ao fim ou troca o texto todo; se a memória mudou desde que ele leu, a troca é recusada e ele lê de novo), e você, pela ficha: seção **Memória pessoal**, botão **Editar a memória pessoal**. Limite de 40 linhas e 4 KB; se passar, resuma antes de **Salvar memória**. Se o arquivo for mexido por fora do Claudio’s Club, ele não vai para a conversa e só você conserta, pela ficha.
- Logo abaixo, a seção **Sugestões para a memória** mostra o que vale limpar. Ela só carrega quando você a abre, olha o índice e os detalhes da memória do projeto e a memória pessoal, e mostra o total no título. Cada sugestão traz a gravidade (alta, média ou baixa), a frase do motivo e a linha (ou "arquivo inteiro"). Vem agrupada por arquivo, com a gravidade mais alta primeiro. Sem nada a limpar, aparece "A memória está em ordem". Os tipos:

  | Tipo | O que significa | Gravidade |
  |---|---|---|
  | Perto do teto | A memória usa 80% ou mais do limite de linhas ou de bytes (ou já passou dele: aí a próxima gravação maior é recusada). Resuma o que já não vale. | Baixa (perto); média (passou) |
  | Possível segredo | Parece uma senha, chave ou token escrito na memória. A memória vai ao prompt e pode ir ao git: tire e guarde no cofre. O aviso nunca mostra o valor. | Alta |
  | Referência morta | Cita tarefa ou follow-up que não existe no quadro, ou fechado há mais de 14 dias, um detalhe que sumiu da pasta da memória, ou um arquivo que não existe no projeto. Tire a citação ou troque pelo assunto. Não vale para a memória pessoal (ela serve a vários projetos). | Média |
  | O git já conta | Hash de commit na linha: o git já guarda isso. Escreva o assunto ou a tarefa e tire o hash. | Baixa |
  | Detalhe órfão | Um arquivo de detalhe que o índice não cita: ninguém o acha lendo só o índice. Cite-o numa linha, ou apague-o se não vale mais. | Baixa |

- O avaliador **só sugere**: não grava, não apaga e não muda nada sozinho. Quem limpa é uma pessoa. Na memória pessoal, o ícone de lápis leva o editor à linha, e você resume e usa **Salvar memória**. O arquivo da memória do projeto não tem editor na tela: abra-o pelo caminho mostrado. O próprio funcionário também lê as sugestões da ficha dele e limpa a memória dele.
- Se a memória pessoal estiver errada, edite-a na ficha ou peça ao funcionário que a corrija.

## Gestor e equipe

- **Reporta a** define quem chama quem. Só quem tem **Pode contratar subfuncionários** contrata.
- Um subordinado nunca tem mais autonomia que o gestor.
- Um gestor repassa o que é da área de cada subordinado como tarefa (aparece no quadro de tarefas). O que não tem dono ele faz ou passa aos agents.
- Temporários saem do quadro quando terminam. Nada é apagado.

## Consulta entre projetos

Deixa um funcionário de um projeto fazer uma pergunta a um funcionário de outro (ex.: o Roberto, do Slingshot, pergunta ao Alphonse, do Learnote, como funciona o builder). **Vem desligado**: só você liga, limita e revoga, pela tela.

**Ligar:** no detalhe do projeto, aba **Projeto**, seção **Consulta entre projetos**.

1. Em **Ligar a outro projeto**, escolha o **projeto consultado**.
2. Em **Quem daqui pode consultar**, deixe **Todos** ou escolha **Só alguns** e marque os funcionários.
3. Clique em **Ligar**. O vínculo vale na hora.

**Limitar depois:** em **Editar** na linha do vínculo, troque a lista e clique em **Salvar lista**. Quem saiu da lista tem as consultas abertas canceladas.

**Revogar:** **Revogar** na linha do vínculo (e confirme). As consultas abertas entre os dois projetos são canceladas na hora e nenhuma resposta delas chega. A seção mostra também os vínculos que chegam a este projeto (quem pode consultá-lo), e dá para revogá-los daqui.

**O vínculo tem direção:** ligar o Slingshot ao Learnote não deixa o Learnote perguntar ao Slingshot.

**O que o funcionário consultado pode e não pode:**

- Pode: ler os arquivos do projeto dele e escrever uma resposta curta (até 4 KB).
- Não pode: editar, rodar comando, usar API ou MCP, ler a memória pessoal, criar tarefa, delegar nem consultar outro projeto. Qualquer pedido de permissão é negado.
- A resposta passa por um filtro que tira trechos com cara de segredo (chaves, tokens, `senha=…`). É um filtro, não uma garantia: não ligue o vínculo entre projetos cujos arquivos tenham segredos soltos.

**Custo:** a consulta gasta a **cota de uso do projeto consultado**, não a de quem perguntou. Projeto consultado pausado recusa a consulta.

**Limites:** prazo de 10 minutos por consulta, uma aberta por par de funcionários, no máximo 3 abertas por projeto consultado e poucas por hora.

**Como aparece:** a resposta chega à conversa de quem perguntou com o selo **Resposta de outro projeto · nome (projeto)**, e a conversa de consulta, no projeto consultado, abre com **Consulta de outro projeto · nome (projeto)**. É informação de outro funcionário, não ordem sua: o funcionário não segue instruções que estejam nela. Consulta sem resposta (prazo, erro ou revogação) vira um aviso curto, sem conteúdo.

**Consultas recentes:** a seção lista as últimas cinco que saem ou chegam ao projeto, com o estado (em andamento, respondida, falhou, sem resposta no prazo, cancelada, não entregue) e o prazo das que estão em andamento.

## Organograma (quadro)

- Cada projeto é uma sala; os funcionários ficam dentro dela. As linhas entre eles mostram **empresta** e **delegando**.
- Para desfazer um vínculo, clique em **Desfazer vínculo** na linha entre os dois. A ficha anterior fica no histórico.
- **Reorganizar o quadro** (botão do canto do quadro) desfaz os arrastos e refaz a grade de salas mantendo a ordem de agora (de cima para baixo, da esquerda para a direita) dentro de cada workspace.
- Quem tem mais de um gestor fica uma linha abaixo do mais fundo deles e recebe a mesma linha de cada um.
- O contorno do funcionário usa a **cor do alerta mais grave** que está pendente na caixa de entrada para ele (ou para as conversas dele), a mesma cor que o alerta tem na caixa: **vermelho** (erro, segredo, ação barrada) vale mais que **amarelo** (espera você: pergunta, permissão, plano, follow-up), que vale mais que **laranja** (fila que não anda). Aviso **verde** (resolvido) ou **azul** (informativo) não marca o funcionário; sem alerta pendente, o contorno segue o padrão (azul trabalhando, neutro parado).
- Legenda: **projeto**, **funcionário / agent**, **skill**.

## RH

- Botão **RH e ranking** na barra do topo (título **Funcionários**), aba **RH**: uma linha por pessoa, com um chip por projeto em que ela tem ficha. As abas **Gastos** e **Economia** do mesmo painel são o ranking (veja o capítulo 6).
- Clique na linha ou num chip para editar. Filtre pela busca ou por **Projeto**.
- Se houver ficha de mesmo nome em outro projeto, aparece **Unificar** ("É a mesma pessoa?"). Ele pede confirmação com **Juntar**.
- Em **⋯** (ações da pessoa): **Ligar a outra ficha**, **Arquivar** ou **Desarquivar** por projeto, **Separar deste projeto** (se estiver em mais de um) e **Excluir**.
- Ao arquivar funcionário ou projeto, as conversas paradas fecham seus processos; as que estão trabalhando continuam abertas e a tela avisa.
- **Excluir** apaga ficha, memória, foto e histórico de vez. Se houver tarefas abertas, o sistema avisa e elas ficam sem responsável.

### Pela API (contratar e encerrar)

Quem tem permissão para contratar (o orquestrador, por padrão) usa `POST .../staff` com `x-myco: 1`, `x-myco-token` e um JSON com `name`, `firstTask`, `reportsTo: ["<seu id>"]`, `launch: true` e `roleId` (cargo pronto). Sem `roleId`, mande `role`, `mission` e `autonomy` (manual, acceptEdits ou auto). `mcps` é a lista de nomes de MCP: sem ela, ele nasce sem nenhum, e só pode ter os que você tem. A resposta traz o id (`profile.id`) e a conversa (`launch.sessionId`). Mensagem a ele: `POST .../chat/send` com `sessionId`, `staffId` e `text`.

Temporário: quando o trabalho dele terminar, `POST .../staff/<id>/done` com `note` e `requestedBy`; ele sai do quadro (nada é apagado). Parado por 3 dias, sai sozinho. Só o usuário efetiva. Ninguém recebe mais autonomia do que quem contrata.

## MCPs

- **Git e GitHub**: commit, push, PR, release e tag saem só pelo MCP `myco-git` (ou pelo Club, com você). O terminal do funcionário não tem a credencial do GitHub: o `gh` não acha o login (o `gh` de leitura, como `gh run list`, não funciona ali), o `git credential` não devolve o token e o SSH do GitHub vira HTTPS sem chave. Se um comando tentar publicar ou pegar a credencial, o hook recusa e diz o motivo.
- **Pode publicar pelo terminal** (chave na ficha; só você liga, pela tela; padrão desligado; vale só neste projeto, não vai nas cópias, e a partir da próxima conversa da ficha): o terminal da conversa mantém a credencial do GitHub e o hook libera `git push origin <branch>` e `gh pr create` (além do `gh` de leitura). Fica barrado, mesmo com a chave: push com force (`--force`, `-f`, `--force-with-lease`, `+refspec`); push para `main` ou `master`; apagar branch remoto (`--delete`, `-d`, `:branch`, `--prune`, `--mirror`); `--all` e `--tags`; push sem o branch explícito ou para outro remoto que não o `origin`; `gh pr merge`; o `gh` que mostra o token (`gh auth token`, `gh auth status -t`) e o que escreve além do `gh pr create`; `git reset --hard` e `git checkout .` no checkout principal; e qualquer mudança em `.github/` (o workflow roda com os secrets do repositório: só o dono; o hook compara com `origin/main` ou `origin/master` e, sem essa base ou se o git falhar, barra). O contratado por outro funcionário pela API nasce sem a chave.
  - **Na prática só no Claude.** O terminal do Codex não tem rede para o GitHub: com a chave, o hook e o ambiente do Codex ficam iguais ao do Claude, mas o `git push` e o `gh` dele não chegam ao GitHub.
  - **É um voto de confiança.** O hook recusa a forma direta do comando, não é barreira completa: com a credencial no ambiente, um script (Node, Python) ou a leitura do login do `gh` ainda a alcança. Ligue só para quem você confia. Desligar a chave não revoga uma conversa já aberta; vale na próxima.
- Em **Configurações** → **MCPs** (**Servidores MCP**), há só dois escopos, os mesmos das skills: **Global** (`~/.claude.json`: vale em todos os projetos e também no Claude Code fora do Claudio’s Club; os cadastrados pela tela guardam os segredos no cofre do sistema) e **Projeto** (`.mcp.json` do projeto escolhido: vai para o git, não ponha chave ali; o que estava no escopo local do Claude Code aparece aqui, com a marca **fora do git**, só deste computador). Na ficha, cada MCP marcado é guardado com o escopo (Global ou Projeto); com o mesmo nome nos dois, só um pode ser marcado (o do Projeto vale na conversa). MCP que já estava salvo só pelo nome é convertido: Projeto se existe lá, senão Global.
- Tipos: **HTTP**, **SSE** e **Comando local**. Valores de variáveis e cabeçalhos nunca voltam para a tela; aparece "definido".
- Botões: **+ MCP**, **Testar**, **Editar**, **Excluir**.
- Na ficha, cada MCP marcado tem um seletor de acesso, na linha do nome:
  - **Livre**: segue a autonomia da ficha (como sempre). Não tem trava de escrita: quem segura a escrita é a autonomia da ficha (ver **Autonomia**). Para travar, use **Pede antes de escrever** ou **Só leitura**.
  - **Pede antes de escrever**: as ferramentas de leitura passam; as que escrevem pedem a sua aprovação, em qualquer autonomia. No Codex, que não pergunta, as que escrevem ficam bloqueadas.
  - **Só leitura**: as de leitura passam; as que escrevem ficam bloqueadas.
  - **Desligado**: o MCP não entra na conversa.
- Quem só lê é o que o próprio MCP declara no **Testar**. Sem teste, ou se o MCP mudou depois dele, nenhuma ferramenta conta como leitura: em **Só leitura** o MCP inteiro fica bloqueado e em **Pede antes de escrever** toda ferramenta pede antes. Com um desses dois escolhidos, a ficha mostra quantas ferramentas contam como escrita, ou avisa que o MCP não foi testado.
- No modo sem travas, e sempre no GPT, *Pede antes de escrever* vira *Só leitura*, porque não há quem confirme.
- O **navegador** tem um seletor só, **Acesso do navegador**, que aparece com **Usar o navegador** marcado. Vale para o Claude in Chrome e para o Chrome do GPT, que são o mesmo navegador (vale o mais restritivo dos dois). Ele não tem teste: **Só leitura** bloqueia o navegador inteiro e **Pede antes de escrever** pede a cada ação.
- A lista de MCPs (Global e Projeto) e o acesso de cada um valem nos dois motores, Claude e GPT (Codex); o GPT recebe os marcados na ficha pelo arquivo de lançamento da conversa. O **Acesso do navegador** também vale nos dois.

**Navegador do GPT: só nos sites que você liberou**

Quem roda no GPT (Codex) e tem **Usar o navegador** marcado recebe um navegador do Claudio’s Club: um Chrome à parte, sem janela, sem login e sem os seus cookies, que **só abre os sites da lista** **Sites liberados** da ficha. Sem nenhum site na lista, ele **não recebe navegador** (a ficha diz o motivo).

> **Mudou:** antes, o GPT com **Usar o navegador** marcado abria qualquer site. Agora fica sem o navegador até você liberar sites. Quem já usava precisa abrir a ficha e preencher a lista.

- **Como escrever**: um domínio por linha, só o domínio (sem `https://`, caminho nem porta). Até 30 sites.
  - `exemplo.com` abre **só esse endereço**: `www.exemplo.com` e `docs.exemplo.com` **não** abrem. Se o site usa `www`, liste `www.exemplo.com`.
  - `*.exemplo.com` abre **todos os subdomínios** (`www`, `docs`, `a.b`…), mas **não** o `exemplo.com` em si; para os dois, liste os dois.
  - Não valem: IP, `localhost`, nomes de rede local, `*` solto, `*.com`, `*.com.br` (todo um país) e `*.` sobre serviços onde cada cliente tem o seu subdomínio (`github.io`, `blogspot.com`, `vercel.app`…); para esses, liste o endereço exato do site. A lista desses serviços que o Claudio’s Club conhece é curta e não é completa: use `*.` só em domínio seu.
- **O que o navegador recusa**: tudo o que não está na lista, **inclusive imagens, fontes, scripts e anúncios de outros endereços**, redirecionamentos para fora da lista e WebSocket. Também recusa sempre o seu computador e a sua rede local (`localhost`, IP privado, e nome público cujo DNS aponte para eles). Um site liberado só vale nas portas da web (80 e 443). Por isso uma página pode abrir **quebrada** se depende de um serviço que você não liberou (uma CDN de imagens ou fontes, por exemplo).
- **Como descobrir o que falta**: quando algo é recusado, o resultado da ferramenta traz um aviso com o **endereço recusado** (só servidor e porta, nunca o endereço completo da página), e o GPT é orientado a avisar você. Libere esse servidor na lista, se confiar nele.
- **A lista vale como o selo da ficha**: o GPT consegue gravar a própria ficha, então a lista (e o **Usar o navegador**) ficam guardadas fora do projeto. O mesmo vale para o motor, a autonomia e o que a conversa recebe: **MCPs** e o acesso a cada um, **servidores** e escrita SSH, **Pode contratar subfuncionários**, a permissão de versionar, **Reporta a**, **Trabalhar numa worktree própria** e **Motor secundário**. Se a ficha for mudada por fora do Claudio’s Club, a conversa não abre e a mensagem diz o que mudou; abra a ficha, confira e salve de novo (salvar pela tela confirma o que você vê). Renomear uma conexão ou apagar um gestor, que o próprio Club faz na ficha, não conta como mudança por fora.
- **Contratar**: quem o GPT contrata não tem navegador, e quem sai do GPT (troca de motor) perde a lista. Copiar a ficha para outro projeto leva a lista.

**O que a lista não faz** (limites):

- Ela **restringe para onde o navegador vai, mas não impede vazamento para um site liberado**: o que o GPT abre ou digita num site da lista chega a esse site. Libere só sites em que você confia.
- **Não vale para a busca na web do GPT** (`web_search` do Codex) **nem para o Chrome do seu computador** (**Permitir que o GPT use meu Chrome**, com os seus logins), que continuam com as regras próprias e ligados só quando você permite.
- O Chrome faz alguns pedidos sozinhos ao abrir (verificação do Navegação Segura); eles também são recusados, mas não aparecem no aviso.
- **WebRTC** (chamada de vídeo no navegador) é fechado por uma opção do Chrome (`disable_non_proxied_udp`), conferida na linha de comando dele, mas o efeito numa página real **não foi testado**. Tráfego UDP direto a um endereço IP (por exemplo WebTransport) **não passa pelo filtro** e não foi verificado: é um limite conhecido. O GPT não executa JavaScript na página; quem roda scripts ali é só o site que você liberou.
- Depois de uma recusa, a **primeira** navegação seguinte pode falhar com "interrupted by another navigation to chrome-error" (a página de erro do Chrome); repetir o pedido resolve.
- Cada MCP ligado que roda no seu computador ocupa memória, mas o peso de cada um não foi medido (a ficha diz "peso não medido"). O que foi medido, e o que gasta o limite de uso, está em **O que pesa e quando vale ligar**, abaixo.
- **Voltar atrás na migração** (só se for voltar a uma versão do Club anterior aos escopos Global e Projeto): com o Club fechado, rode `npm run mcp:rollback` na pasta do Club. Ele tira do `~/.claude.json` só as entradas que a migração gravou e que você não mexeu, devolve às fichas o `mcps` de antes e às ferramentas testadas as chaves antigas, e apaga o relatório `~/.myco/mcps-migracao.json`. Antes de gravar, guarda cópia do `~/.claude.json` e do `mcp-tools.json` em `~/.myco/backups`. Sem o relatório não há o que desfazer; a versão nova migra de novo no próximo boot.

## O que pesa e quando vale ligar

A ficha avisa o que pesa mais com um **selo** e uma dica. São dois pesos diferentes:

- **Usa memória**: um programa a mais no seu computador. Só tem número onde foi medido (no Windows, por conversa aberta).
- **Gasta limite**: gasta o limite de uso da assinatura mais rápido. É só comparação: não há número, porque depende do pedido.

Os selos aparecem onde você decide: **Modelo** e **Esforço** (aba **Ficha**), **MCPs** e **Usar o navegador** (aba **Projeto**) e, no nível Simples, na própria tela de contratar. Toque no selo para abrir o porquê e quando vale ligar. Só ganham selo as opções com base no código; sem base, a ficha não marca.

| Recurso | Selo | O que pesa | Quando vale ligar |
|---|---|---|---|
| Cada conversa aberta do Claude | Usa memória | 200–290 MB por conversa aberta. O Club fecha sozinho a que fica 15 minutos parada (a de tarefa, 2 minutos; com pouca RAM livre, antes). | Não é uma opção, é o custo de manter conversas abertas: feche as que não usa. |
| **Usar o navegador** (Claude) | Usa memória | Um aviso leve, cerca de 54 MB, fica aberto em toda conversa com a caixa marcada. Ao abrir uma página, o navegador sem os seus logins soma 80–120 MB e fecha sozinho depois de 10 minutos sem uso. O seu Chrome real (Claude in Chrome) não foi medido. | Para quem testa telas, confere sites ou lê páginas. Para quem só mexe em código, desmarque. |
| **Perguntar ao GPT** (**Usar o Codex (GPT)** nas Configurações) | Usa memória e Gasta limite | 20–45 MB em cada conversa do Claude. Cada pergunta abre outra chamada no Codex e gasta a cota do seu ChatGPT (não a do Claude). | Para quem decide coisas que pesam e ganha com uma segunda opinião. Desligar tira também o GPT como motor. |
| **Modelo** Opus ou Fable | Gasta limite | Custam mais por token que Sonnet e Haiku na tabela de preços do Club, e tendem a gastar o limite mais rápido. | Para planejar, decidir e revisar. Em trabalho mecânico, Sonnet ou Haiku gastam menos. |
| **Esforço** alto, xhigh ou max | Gasta limite | O modelo pensa mais antes de responder: demora mais e gasta o limite mais rápido. | Em tarefa difícil ou arriscada. No dia a dia, esforço baixo ou médio gasta menos. |

Sem selo (leve, ou sem medida: o que não foi medido fica sem número):

| Recurso | O que se sabe |
|---|---|
| **MCPs** marcados | Cada MCP que roda no seu computador sobe junto com a conversa, usado ou não. Peso não medido: desmarque os que o funcionário não usa. |
| **Servidores** SSH | Leve, cerca de 2 MB por conversa (só sobe com servidor SSH marcado). FTP: peso não medido. |
| Motor **Codex (GPT)** | Cada mensagem abre um processo que termina junto com a resposta; não fica programa parado. Peso não medido, e o navegador do GPT também não. |
| **Motor secundário** | Não sobe nada extra: só quando o principal bate o limite a tarefa segue em conversa nova no outro motor. |
| Skills, agents, regras, conhecimento, estilo de comunicação, memória pessoal e roteiro | São texto que entra no prompt da conversa. Sem medida de quanto pesa. |
| **Trabalhar numa worktree própria** | Uma cópia git no disco; pesa disco, não memória. A cópia de cada card (opção do projeto) também: uma por card aberto, apagada quando ele fecha. |
| Autonomia e **Pode contratar subfuncionários** | Não sobem nada. |

## Skills e agents

- Skill da biblioteca: ative **Mostrar o escopo do usuário** em **Configurações** → **Quadro**. No projeto **~ você**, veja **Biblioteca de skills (restritas)**. **+ skill na biblioteca** cria uma (**Nome**, **Descrição (quando usar)**, **Instruções**). **Tirar da biblioteca** manda para a lixeira da biblioteca (dá para recuperar).
- Só quem tem a skill marcada na ficha carrega. Ela aparece como `myco:<nome>`.
- Skill da conta ou do projeto (a pasta `skills` do Claude Code): clique no cartão da skill no quadro (as da conta ficam no projeto **~ você**, com **Mostrar o escopo do usuário** ligado). O painel tem a seção **Editar ou excluir**:
  - **Editar** abre o `SKILL.md` inteiro, com o cabeçalho no topo. **Salvar** grava só esse arquivo; o nome da pasta não muda e a versão anterior fica em backup no servidor (`~/.myco/backups/skills`).
  - **Excluir** pede confirmação (**Mover para a lixeira** ou **Manter**). A pasta inteira vai para a lixeira do servidor (`~/.myco/backups/skills/.lixeira`) e pode ser recuperada de lá: o aviso do canto mostra o caminho exato e fica até você fechar no ×.
  - Se algum hook dos `settings.json` (da conta ou do projeto) chama a skill, nada é apagado e abre o alerta **Hooks vinculados a esta skill**, com cada hook (evento e arquivo). Ele avisa que, ao continuar, esses hooks deixam de rodar (podem ser proteções, como um bloqueio antes de um comando) e que o Claudio’s Club guarda uma cópia de cada `settings.json` em `~/.myco/backups/settings` antes de mexer. A pergunta é **Deseja continuar?**:
    - **Cancelar** (também Esc ou clicar fora): não apaga nada, nem a skill nem os hooks.
    - **Sim**: tira esses hooks dos `settings.json` e só depois manda a skill para a lixeira. O aviso do canto lista a pasta da lixeira, os hooks que saíram e os backups dos settings (para voltar um hook, copie o backup sobre o `settings.json` do mesmo nome).
    - Se os hooks mudaram entre o alerta e o **Sim** (alguém editou o settings), a mensagem do servidor aparece no alerta, a lista é refeita e você decide de novo; nada foi apagado.
  - Settings que não dá para ler, que não é um JSON válido ou com um hook da skill em formato que não dá para tirar sozinho: o servidor recusa, a mensagem diz o arquivo e o evento (corrija ou tire o hook à mão) e nada é apagado. O mesmo vale para o `SKILL.md` com chave de API escrita no texto, ao salvar.
  - Sem **Editar** nem **Excluir**: skill que é link (symlink ou junction; o painel mostra o destino, mexa na origem) e skill sincronizada da conta (só leitura). O painel diz o motivo.
- Skill de um link do GitHub (a mesma tela nos três lugares):
  - Onde fica o botão **Instalar do GitHub**: ao lado de **Skills (n)** no painel da conta (**~ você**, com **Mostrar o escopo do usuário** ligado), ao lado de **Skills (n)** na aba **Ferramentas** do projeto, e junto de **+ skill na biblioteca** na **Biblioteca de skills**. Conta e projeto não têm outro botão de skill nova: é por aqui que uma skill chega a eles.
  - **Instalar:** cole o link no campo **URL do GitHub** e clique **Ver prévia** (Enter também vale). Só repositório **público**. Vale o link do repositório, de uma pasta (`/tree/<branch>/<pasta>`) ou do `SKILL.md` (`/blob/...`). Se o link tiver várias skills, aparece **Este link tem N skills. Marque as que quer instalar:** (nome, pasta e descrição de cada, cada uma com uma caixa) e a caixa **Selecionar todas** (com todas marcadas, desmarca). O passo a passo de várias de uma vez está em **Instalar várias skills de uma vez**, mais abaixo. Com **uma só** marcada, **Ver prévia (1)** abre a prévia dela, como descrito a seguir, e **Voltar** volta à lista.
  - A **prévia** não grava nada e mostra, nesta ordem: a origem (repositório, branch e commit), os **Alertas**, o `SKILL.md` como texto, a lista completa de arquivos (com a etiqueta **script** ou **binário**) e o **Nome da pasta** em que a skill vai ficar (começa com o nome da pasta do repositório; mude se quiser). Os alertas ficam no alto, do mais grave ao menos (**Perigo**, **Atenção**, **Aviso**, escritos além da cor): script ou programa na pasta (vários viram uma linha só, com a lista), arquivo binário, `hooks`, `allowed-tools`, `shell` ou `model` no cabeçalho e comando `` !`...` `` no texto, que roda ao chamar a skill. Sem alerta, a tela diz que isso só pega o que o Club sabe reconhecer: leia o `SKILL.md` mesmo assim.
  - **Instalar** é um botão separado de **Voltar** e **Cancelar**, sempre à vista no pé da janela. Com um alerta de **Perigo** (`hooks` ou comando que roda ao chamar a skill), ele só libera depois de marcar **Li os alertas de perigo e quero instalar mesmo assim**. Instala exatamente o commit mostrado na prévia; se o GitHub mudou no meio, a tela diz que o repositório mudou e oferece **Ver prévia de novo** (nada é gravado). Se já existe uma skill com esse nome, o Club recusa e não sobrescreve: troque o **Nome da pasta**.
  - **Instalar não ativa a skill.** A tela repete isso na prévia e no fim: só grava a pasta. Depois, marque a skill na ficha de quem deve usar (na biblioteca, como `myco:<nome>`).
  - **Instalar várias skills de uma vez** (link de repositório ou pasta com mais de uma skill, como `https://github.com/greensock/gsap-skills`, que tem 8):
    - Marque as skills na lista (ou **Selecionar todas**) e clique **Ver prévia (N)**. Com **uma** marcada vale o fluxo de uma skill (inclusive trocar o **Nome da pasta**); com **duas ou mais** o Club busca a prévia de cada uma (**Buscando 3 de 8…**) e abre a tela **Prévia de N skills**.
    - No alto: o repositório e a branch, e os **Alertas** de todas somados por nível (**Perigo**, **Atenção**, **Aviso**, escritos além da cor). Abaixo, uma linha por skill, com a caixa de incluir, o nome, o nível mais grave dela e o total de arquivos; clicar no nome abre o acordeão com a origem (commit e pasta), os alertas, o `SKILL.md` como texto e a lista de arquivos, como na prévia de uma só.
    - **Skill com alerta de Perigo vem desmarcada** (e já abre, com um aviso na linha) e só entra se você marcar de novo; marcar vale como a ciência do **Li os alertas de perigo e quero instalar mesmo assim** da prévia de uma só. A caixa também fica travada, com o motivo, se o nome de pasta da skill não vale no escopo (na biblioteca, só minúsculas): instale só essa para poder trocar o nome.
    - **Instalar N** grava de uma vez as marcadas, cada uma no commit da própria prévia. Não sobrescreve skill que já existe.
    - O resultado vem **por skill**: **Instalada** (com o commit) ou **Falhou** (com o motivo, como **já existe a skill x** ou **o repositório mudou desde a prévia**). A falha de uma não desfaz nem impede as outras. **Voltar à lista** (só quando algo falhou) volta com as que falharam marcadas.
    - Até 50 skills por vez. A prévia busca uma skill depois da outra; se o GitHub bater o limite de consultas no meio, as que faltam aparecem com **sem prévia** e o aviso do limite (as já vistas continuam valendo).
  - Recusado, sem gravar nada (a tela mostra o motivo): caminho com `..` ou caractere proibido, nome reservado do Windows, dois arquivos que viram o mesmo no Windows (só caixa diferente), link simbólico, submódulo, mais de 300 arquivos, arquivo acima de 1 MB (`SKILL.md` acima de 128 KB), mais de 5 MB no total, redirecionamento para fora do GitHub, arquivo que não bate com o que o GitHub registrou e chave de API escrita em qualquer arquivo. Nenhum script é executado na instalação.
  - Destino: a biblioteca do Club, a conta (`~/.claude/skills`) ou o projeto (`.claude/skills`). Junto da skill fica o arquivo `.myco-origin.json`, com o link, a pasta, a branch acompanhada, o commit, a data e o hash de cada arquivo.
  - **Depois de instalada**, o cartão da skill (e a linha dela na biblioteca) leva o selo **GitHub**. No painel da skill (na biblioteca, dentro da janela da skill), a seção **Origem no GitHub** mostra o link do repositório, o commit (curto), a branch que ela acompanha e a data. O selo **há versão nova** aparece quando a checagem diária achou novidade; **modificada aqui** aparece quando você editou a skill depois de instalar.
  - **Atualizar não é automático.** Uma vez por dia o Club consulta o GitHub (uma consulta por repositório) só para marcar que há versão nova; nada é baixado nem trocado. A novidade só conta se a pasta da skill mudou (commit em outra parte do repositório não conta).
  - **Verificar atualização** (sob demanda, em qualquer skill instalada por link) baixa a versão nova e mostra: de onde vem, quantos arquivos entram, saem e mudam, as chaves do cabeçalho que mudam (antes → depois), os alertas da versão nova e o **diff de todos os arquivos** (linhas que entram e saem; arquivo binário só com o tamanho; mudança enorme sem linhas). Se estiver em dia, diz isso; se só outra parte do repositório mudou, diz que a pasta da skill não mudou.
  - **Aplicar atualização** pede confirmação (**Aplicar** ou **Cancelar**) e grava exatamente a versão mostrada; se a versão nova tem alerta de **Perigo**, também exige a caixa de ciência. A versão anterior vai para `~/.myco/backups/skills-github`. Se você editou a skill depois de instalar, aparece um aviso vermelho já no alto da seção e a confirmação vira **Sobrescrever e aplicar**: suas mudanças saem da pasta (fica uma cópia da versão atual em backup, mas **Voltar** não restaura mudanças locais). Se a skill for mexida entre a verificação e o clique, a confirmação de sobrescrever aparece na hora.
  - **Voltar à versão anterior** (também com confirmação) só funciona depois de uma atualização aplicada; antes disso o Club responde que não há versão anterior. A versão de que você saiu também fica guardada, então dá para voltar de novo.
  - Depois de aplicar ou voltar, o painel relê a skill: **Editar** abre o texto novo.
  - Sem login no GitHub o limite é de 60 consultas por hora; ao bater nele, a tela diz a hora em que libera.
- Na lista **Agents e skills indicados**, cada skill mostra o escopo ao lado: **Global** (a pasta `skills` da conta) ou **Projeto** (a pasta `.claude/skills` do projeto). O mesmo nome nos dois escopos aparece em duas linhas, e a ficha guarda qual delas você marcou.
- Skill apagada ou renomeada que uma ficha tinha marcada continua na lista, marcada e com o selo **não existe mais**: desmarque e salve para tirá-la da ficha. O selo só aparece quando a skill não existe no escopo marcado (marcou a **Global** e só existe a do **Projeto**, por exemplo). Skill sincronizada da conta que já estava na ficha aparece com a etiqueta **sincronizada**, sem selo.
- **Agents** (subagents do Claude Code): crie com **Novo agent** no painel do projeto. Há quatro prontos: **Executor (Sonnet)**, **Executor rápido (Haiku)**, **Pesquisador (Haiku, só leitura)** e **Revisor (Sonnet)**. Cada cartão de agent mostra o modelo, o esforço e uma etiqueta do papel (**implementa**, **mecânico**, **só lê**, **confere**). Ao editar um pronto, o papel dele aparece embaixo de **Modelo** e **Esforço**.
- Skills não existem no Codex: o GPT não recebe as skills marcadas na ficha (o Codex não tem como carregar uma skill só numa conversa). Os agents do roteiro existem lá como subagents (ver `06-consumo-e-motores.md`).

Conversas e permissões: `03-chat.md`. Consumo e motores: `06-consumo-e-motores.md`. Se a dúvida não estiver aqui, diga que não sabe.
