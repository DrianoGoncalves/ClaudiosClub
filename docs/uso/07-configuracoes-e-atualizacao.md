# Configurações e atualização

## Abrir as configurações

- Engrenagem no topo, ou Ctrl+, (vírgula).
- O painel tem o campo **Buscar configurações**. O que aparece depende do **Nível de uso**.
- No **Simples**, as configurações vêm em cartões por tema, cada um com ícone. Cada item tem título em linguagem comum, uma frase do que muda para você e o controle ao lado (os interruptores mostram **Ligado** ou **Desligado**). Os temas são **Nível de uso**, **Aparência**, **Quadro**, **Conversas**, **Gasto e limites**, **Internet e Chrome**, **Segurança e atualização** e **Ajuda e sobre**. Para ver o resto, use **Passar para o nível Avançado** (no fim da lista) ou escolha **Avançado** em **Nível de uso**.
- No **Avançado**, a lista é técnica, com os grupos **Geral**, **Quadro**, **Conversa**, **Consumo**, **Fila de tarefas**, **Cargos**, **MCPs** e **Créditos**. Dentro de **Geral** há as seções **Ajuda**, **Internet e GPT**, **Extensão do Chrome** e **Sistema**. Só aparecem no Avançado: **Servidor**, **Monitor de CPU e memória**, **Mostrar o escopo do usuário** e os **MCPs**.
- Os nomes dos grupos e dos itens nas tabelas abaixo são os do **Avançado**. Os mesmos itens existem no Simples, com o título em linguagem comum (por exemplo, **Idioma** fica em **Aparência**, e **Atualizações** em **Segurança e atualização**).

## Perfil de uso

**Perfil de uso** fica logo abaixo de **Nível de uso**, no Simples e no Avançado (grupo **Geral**). Um clique ajusta de uma vez as configurações de gasto, de limites e de uso da máquina:

| Perfil | Para quem | O que muda |
| --- | --- | --- |
| **Equilibrado** | Quem quer os padrões do Club | Os valores de fábrica. |
| **Economia de tokens** | Quem quer gastar menos da cota | Sem títulos por IA; conversa nova quando o assunto fecha (contexto menor); teto de 200 ferramentas e 60 min por turno; trava de consumo em 80% (5 h) e 90% (7 dias); no máximo 3 conversas trabalhando. |
| **PC leve** | Computador modesto (pouca RAM, HD) | No máximo 2 conversas trabalhando; reserva de 2 GB de RAM livre; espera também a CPU baixar; sem títulos por IA. |
| **Máxima qualidade** | Quem quer o melhor resultado e tem máquina com folga | Usa a folga da cota para subir o esforço (**Otimizar assinatura**); teto de 1.000 ferramentas e 240 min por turno; trava de consumo em 95% e 97%; até 4 conversas trabalhando. |

- Antes de aplicar, o Club mostra a lista do que muda, item por item (de → para), e pede confirmação.
- Se você mexer à mão em algum desses itens, nenhum perfil fica marcado e aparece **Personalizado**. Escolher um perfil troca esses itens de novo.
- **Privacidade e segurança não mudam** com o perfil: **Usar o Codex (GPT)**, **Permitir que o GPT use meu Chrome**, **Permitir acesso à internet** e **Bloquear o Claudio’s Club no navegador dos funcionários** seguem do jeito que você deixou. O modelo e o esforço de cada funcionário também não mudam: são da ficha dele.

## Itens mais usados

| Item | Grupo | O que faz |
| --- | --- | --- |
| **Idioma** | Geral | Português (Brasil), English ou Español. Vale neste navegador e recarrega a página. |
| **Títulos de conversa por IA** | Conversa | Ligado por padrão: o Club pede ao Haiku (o modelo mais leve do Claude) um título curto para cada conversa com assunto livre, e isso gasta um pouco da cota da assinatura. Desmarque para não gastar: a lista passa a mostrar o começo do assunto. Os títulos que você escreveu em **Renomear conversa** continuam valendo. No Simples: **Dar título às conversas com IA**. |
| **Retomar sozinho quando a conversa cair por falha passageira** | Conversa (avançado) | Ligado por padrão: se a conversa de um funcionário parar por falha passageira (API sobrecarregada, erro 5xx, limite de taxa, queda de conexão) ou o processo cair no meio do turno, ela segue sozinha, com espera de 30 s, 2 min e 8 min e até 3 tentativas por turno. Não retoma erro de login, cobrança nem limite de uso, e não repete uma ação que mexia fora do projeto: nesses casos avisa em **Inbox**. Desligado, a conversa fica parada até você mandar mensagem. Detalhes na página 03. Só no Avançado; no Simples a retomada fica ligada. |
| **Usar o Codex (GPT)** | Geral, seção Internet e GPT (avançado) | Liga o Codex. Ao ligar, o Club instala o Codex CLI se ele faltar. Gasta a cota do seu ChatGPT. |
| **Modelo do GPT** | Geral, seção Internet e GPT (avançado) | Modelo do Codex usado nas perguntas ao GPT. **Padrão do Codex** deixa o Codex escolher. Só aparece com o Codex ligado. |
| **Token da extensão (sem clicar em Permitir)** | Geral, seção Internet e GPT (avançado) | Campo de senha só de escrita para o token da extensão Playwright MCP Bridge, logo abaixo de **Permitir que o GPT use meu Chrome**. Com ele o GPT conecta ao seu Chrome sem o **Permitir**. Onde achar o token e o risco: "Chrome do GPT: token da extensão" abaixo. |
| **Avisar quando os minutos do GitHub Actions estiverem acabando** | Consumo (avançado) | Desligado por padrão. Ligado, mostra em % no quadro e no painel do projeto quanto da cota do mês já foi usada. Ligar pede ao `gh` a permissão `user`. Passo a passo: "Minutos do GitHub Actions" abaixo. |
| **Avisos e tarefa rápida no Chrome** | Geral, seção Extensão do Chrome | Baixa a extensão do Chrome, mostra como instalar, gera o código de pareamento e lista os pareamentos, com **Revogar**. Ver a página 09. |
| **Atualizações** | Geral, seção Sistema | Mostra a versão e tem **Procurar agora**. Ver "Atualizar o Club" abaixo. |
| **Bloquear o Claudio’s Club no navegador dos funcionários** | Geral (avançado) | Ligado por padrão: o navegador do funcionário (que é o seu, já pareado) não abre a tela do Club, para ele não aprovar nem mesclar no seu lugar. Vale para qualquer endereço que mostre a tela do Club, não só a porta do servidor: `claudio.localhost`, e também `localhost` e `127.0.0.1` na porta do Vite do `npm run dev` (5173). Desligue só para testar o próprio Club. Para o funcionário ver uma tela sem o servidor, use a prévia (`npm run preview:ui`, `http://127.0.0.1:5199`, com dados fictícios): ela segue aberta. Vale para conversas novas; no Codex a lista de endereços fica fixa ao abrir a conversa, então suba o `npm run dev` antes dela. |
| **Servidor** | Geral, seção Sistema (avançado) | **Reiniciar** e **Parar o Clube dos Claudios**. Ao parar, as conversas abertas fecham e as rotinas param até o servidor voltar. |
| **Parar ao fechar a aba** | Geral, seção Sistema (avançado) | Desligado por padrão: fechar a aba ou o navegador deixa o servidor rodando em segundo plano. Ligado, o Clube dos Claudios para sozinho cerca de 30 segundos depois que a **última** aba dele fechar. Recarregar (F5), navegar dentro do app ou fechar só uma de várias abas não para. Para do mesmo jeito que o botão **Parar**: as conversas em andamento são interrompidas (ficam salvas) e as rotinas só voltam quando você iniciar o servidor de novo. Se o servidor subir sem nenhuma aba aberta (início automático, `npm run daily:start`), ele não para por isso: só conta depois que uma aba o abriu. |

Se você não acha **Usar o Codex (GPT)**, mude **Nível de uso** para **Avançado**.

## Codex

1. Ligue **Usar o Codex (GPT)** em Geral. O Club instala o Codex se faltar.
2. Na linha **Codex**, no topo do quadro (ou nas configurações):
   - **Instalar o Codex**, se o CLI não está instalado. Enquanto instala, aparece "Instalando Codex…".
   - **Codex desconectado - Entrar** (botão vermelho), se está sem login. O login abre no navegador. A tela espera até 3 minutos ("Codex · aguardando login…").
3. Conectado, a linha mostra só o texto verde **Codex Conectado** (sem ícone nem botão); a versão fica na dica ao passar o mouse. No celular, os textos encurtam: "Codex ✓" e "Codex · Entrar" (o texto completo continua na dica e na leitura de tela).
4. Com o Codex ligado, o GPT é usado em três casos: funcionário que roda no motor Codex, pergunta ao GPT e segunda opinião nas tarefas. A segunda opinião envia o diff para a OpenAI.
5. Com o Codex desligado, quem roda no Codex e tem o **Claude como motor secundário** na ficha segue no Claude: a tarefa começa e retoma numa conversa nova nele, e a conversa direta também; ligado de novo, a próxima retomada volta ao Codex. Sem esse secundário, as conversas de quem roda no Codex não abrem. Numa conversa direta de ficha que já é do Claude, a mensagem segue numa conversa nova no Claude (ver 06, **Codex desligado: o secundário Claude assume**).

## Chrome do GPT: token da extensão

Com **Permitir que o GPT use meu Chrome** ligado, a extensão **Playwright MCP Bridge** pergunta **Permitir** (Allow) a cada pedido do GPT, e se você não vê a pergunta na hora, ela se perde. O token da extensão tira essa pergunta.

1. No Chrome, clique no **ícone da extensão** Playwright MCP Bridge, abra a página **Manage clients** e copie o valor de `PLAYWRIGHT_MCP_EXTENSION_TOKEN`.
2. Em **Configurações** → **Geral** (avançado), no item **Token da extensão (sem clicar em Permitir)**, logo abaixo de **Permitir que o GPT use meu Chrome**, cole o token no campo de senha e clique no ícone **Salvar token** (a dica aparece ao passar o mouse). O estado muda para **Configurado**.
3. Para trocar, cole um token novo e salve. Para tirar, clique no ícone da lixeira (**Apagar token**): volta **Não configurado**.

- **Com token**: o GPT se conecta ao seu Chrome logado **sem nenhum clique**. Vale para as conversas que abrirem depois de salvar.
- **Sem token**: tudo segue como antes, com o **Permitir** a cada pedido.
- O campo é **só de escrita**: depois de salvo, o valor fica no cofre do Club e **nunca volta para a tela** (nem no campo, nem na página). Só o navegador do Club salva ou apaga o token; funcionário não consegue.
- **Risco aceito**: o token dá **controle do Chrome sem o Permitir**, e **qualquer programa rodando com o mesmo usuário do Windows consegue ler o token** do ambiente dos processos do Club durante a conversa. Quem não aceitar isso deixa o campo **vazio**.

## Minutos do GitHub Actions

O CI de um repositório **privado** gasta uma cota de minutos por mês na conta do GitHub. Quando ela acaba, o CI para de rodar (ou passa a ser cobrado). Este aviso mostra, em %, quanto da cota já foi usado.

1. Em **Configurações** → **Consumo** (avançado), ligue **Avisar quando os minutos do GitHub Actions estiverem acabando**. Vem **desligado** e, desligado, o Club não consulta nem pede nada ao GitHub.
2. Ligar pede ao `gh` (o GitHub CLI desta máquina) a permissão **`user`**: é a que deixa ler a cobrança da conta. Se ela já estiver lá, não pede de novo.
3. Se faltar, o item mostra o passo de autorização: um **código** (`XXXX-XXXX`), o link da página do GitHub para digitar o código e, de reserva, o comando `gh auth refresh -h github.com -s user` com o ícone **Copiar comando**. Confirme no GitHub; a tela atualiza sozinha.

O **selo** aparece no **painel do projeto** (ao lado das etiquetas, como **CLAUDE.md**) e no **cabeçalho do quadro de tarefas**, **só nos projetos de repositório privado**: no projeto de repositório público (que não gasta a cota) e naquele em que o Club não conseguiu saber se o repositório é privado, o selo não aparece, mesmo com a opção ligada. É só um ícone com o %; a frase completa aparece ao passar o mouse:

| O que aparece | Significado |
| --- | --- |
| Nada | Opção desligada, ou ligada mas sem número para mostrar (por exemplo, nenhum projeto com repositório privado). |
| Medidor cinza com **%** | Menos de 75% da cota. |
| Medidor laranja com **%** | **Atenção**, a partir de 75%. |
| Medidor vermelho, em negrito, com **%** | **Alerta**, a partir de 90%. Em 100% a cota acabou e o que passar disso é cobrado. |
| Cadeado tracejado | Falta autorizar o `gh` (permissão `user`). O passo está nas Configurações. |
| Triângulo tracejado cinza | Sem permissão: por exemplo, os repositórios privados são de uma organização, e o medidor só lê a conta pessoal. |
| Triângulo tracejado vermelho | Erro de leitura (por exemplo, o `gh` desta máquina não está logado). O motivo vem na dica. |

- O número é da **conta**, não de um projeto: é o mesmo em todos os selos que aparecem (os dos projetos privados). O Club não vai ao GitHub quando você abre a tela; ele lê por trás, no máximo de 3 em 3 horas, e a tela só relê o que ele já guardou.
- O Club também manda um aviso do projeto, uma vez por mês e por faixa (75%, 90% e 100%).
- O token do `gh` fica só no servidor: nunca vai para a tela.

## Claude

- Na linha **Claude**, no topo, o status é um elemento só: **Claude Conectado** (texto verde, sem botão) é o estado normal, com o CLI logado pela assinatura. A dica ao passar o mouse traz o detalhe ("CLI logado pela assinatura").
- **Claude desconectado - Entrar** (botão vermelho) aparece quando o CLI está deslogado. Sem o `claude` no computador, o texto vermelho diz "Claude desconectado - CLI não encontrado".
- **Claude sessão expirada - Entrar** (botão vermelho) aparece quando uma conversa do Claude recusou o login (o OAuth expirou), mesmo com o CLI ainda mostrando a credencial salva. Sai do verde na hora, e volta ao normal quando você entra de novo pelo botão (o Club vê a credencial nova) ou quando uma conversa do Claude conclui um turno.
- **Claude via API - Entrar pela assinatura** (botão com borda âmbar) aparece quando o CLI está logado pela API, e não pela assinatura.

## Atualizar o Club

Em linguagem simples:

- Quando sai uma versão nova, o topo do quadro mostra **Nova versão**. O Club confere ao subir e depois a cada 6 horas.
- **Atualizar** leva o código até a versão publicada no GitHub (uma tag `vX.Y.Z`). Ele só avança e não apaga nada seu. Se as dependências mudaram, instala. Depois reinicia.
- O Club segue as versões publicadas, não a branch principal. O que foi mesclado na principal só chega quando a versão sai.
- Com o vigia (o processo que sobe o servidor de novo), o botão é **Atualizar e reiniciar**. A página recarrega sozinha quando o servidor novo responde.
- Sem o vigia, o botão é **Atualizar**. Depois, reinicie à mão: "pare e rode `npm run daily:start` na pasta dele".
- **Procurar agora** busca no GitHub. Só busca de novo uma vez por minuto.

O botão **Atualizar** fica desligado nestes casos, com o motivo escrito na tela:

| Motivo na tela | O que fazer |
| --- | --- |
| "há arquivos do Clube dos Claudios mudados à mão: guarde ou desfaça (git stash) para atualizar por aqui" | Guarde (`git stash`) ou desfaça as mudanças nos arquivos do Club, e tente de novo. Arquivo novo que o git ainda não conhece não impede. |
| "este código tem commits que a {versão} não tem: atualize pelo terminal (git merge {versão})" | O Club simulou a mescla e ela sai limpa (ou o Git é anterior ao 2.38 e não deu para simular). Faça a atualização pelo terminal, com o comando indicado. |
| "Este código tem commits que a {versão} não tem, e mesclá-la aqui vai dar conflito em {N} arquivos. Com conflito sem resolver, o Clube dos Claudios nem sobe. …" | **Não** rode o `git merge` na pasta do Club. O aviso lista os primeiros arquivos que dariam conflito. Mescle numa pasta separada (ver "Mesclar a versão numa pasta separada", abaixo). |
| "Esta cópia não veio de um git clone do GitHub: para atualizar, baixe de novo" | Baixe o Club de novo, pelo git clone do GitHub. |

### Mesclar a versão numa pasta separada

Quando a sua branch tem commits que a versão não tem, o Club simula o `git merge` antes de avisar (Git 2.38 ou mais novo). A simulação não mexe na pasta. Se ela acusa conflito, a mescla na pasta do Club deixa os arquivos com as marcas `<<<<<<<` e o servidor não sobe até resolver.

Faça a mescla numa worktree (outra pasta do mesmo repositório). O Club segue no ar enquanto você resolve. Troque `v1.6.3` pela versão do aviso:

```
git worktree add -b mescla-v1.6.3 ../claudios-mescla
cd ../claudios-mescla
git merge v1.6.3
```

Resolva os conflitos lá, rode `git add` nos arquivos e `git commit`. Depois, na pasta do Club:

```
git merge --ff-only mescla-v1.6.3
git worktree remove ../claudios-mescla
git branch -d mescla-v1.6.3
```

O código novo só entra no ar pelo **Reiniciar** das configurações. Se o `package-lock.json` mudou, pare o Club (`npm run daily:stop`), rode `npm install` e suba de novo (`npm run daily:start`). Nunca rode `npm install` com o Club no ar. Já rodou o `git merge` na pasta do Club e deu conflito? `git merge --abort` desfaz.

## Problemas comuns

| Sintoma ou mensagem | O que fazer |
| --- | --- |
| "Não consegui buscar no GitHub: {erro}" | Sem rede, ou o GitHub está fora. Tente **Procurar agora** depois. |
| "o Clube dos Claudios não voltou em 3 min: veja o log com npm run daily:status" | Rode `npm run daily:status` para ver o log. |
| "mescla com conflito em andamento ({N} arquivos: ...): o servidor não sobe com as marcas de conflito no código" (log e página de início) | Você rodou `git merge` na pasta do Club e deu conflito. O vigia não fica religando o servidor: escreve o motivo e espera. Na pasta do Club, `git status` mostra os arquivos. Resolva e faça o commit, ou desfaça com `git merge --abort`. Quando a mescla acabar, o vigia sobe o Club sozinho, em até 10 segundos, com o código que estiver na pasta. Para mesclar sem derrubar o Club, use uma pasta separada (`git worktree add`). |
| "o código foi atualizado (...), mas o npm install falhou" | Rode `npm run setup` no terminal. |
| "consumo: instale o myco-tap" | Rode `npm run mod:install`. |
| "consumo: abra uma sessão nova no app" | Abra uma sessão nova no app e mande uma mensagem. |
| "`claude` não encontrado no PATH" ou **Claude desconectado - CLI não encontrado** | O comando `claude` precisa estar acessível no terminal do computador. |
| **Codex CLI não instalado** | Clique em **Instalar o Codex**. |
| **Codex desconectado - Entrar** (ou **Codex sem login**, na dica) | Clique no botão. |
| "Codex: sem leitura" ou "Não deu para ler os limites do Codex" | Tente de novo. Se continuar, confira o login do Codex. |
| "atualize: {comando}" (Codex) | Rode o comando mostrado. Há uma versão nova do Codex CLI. |
| "O terminal dos funcionários no Codex não funciona nesta máquina" (Windows) | A política de senha do Windows trava a sandbox do Codex. Abra o PowerShell como administrador e rode `net accounts /minpwage:0` (o aviso tem o botão **Copiar**). Ver `06-consumo-e-motores.md`, "Codex no Windows". |
| Linha `[cofre] Sem chaveiro do sistema (...)` no log do servidor (Linux) | As senhas (FTP e valores de MCP) ficam no chaveiro do sistema (Secret Service). Sem ele, o Club segue funcionando, mas guarda em arquivo protegido só por permissão (0600, sem cifra). Quem salva pela tela também vê o aviso **Salvo, mas sem cifra**, no formulário de FTP e no de MCP, até clicar em **Entendi**. Para cifrar: instale o `secret-tool` (pacote `libsecret-tools` ou `libsecret`) e um chaveiro (GNOME Keyring, KWallet ou KeePassXC) e reinicie o Club. As senhas que estavam em arquivo migram sozinhas na subida (o log diz quantas). `MYCO_VAULT_KEYRING=off` desliga o chaveiro. Só vale na pasta padrão `~/.myco`; com `MYCO_HOME` diferente, use `MYCO_VAULT_KEYRING=on`. |
| Dúvida sobre o que falta para rodar | Rode `npm run doctor`. Ele só lê e mostra o que falta. |
