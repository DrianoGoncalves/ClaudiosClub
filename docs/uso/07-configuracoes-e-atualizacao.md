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
   - **Entrar no Codex**, se está sem login. O login abre no navegador. A tela espera até 3 minutos ("aguardando login…").
3. Conectado, o ícone mostra "Codex conectado" com a versão.
4. Com o Codex ligado, o GPT é usado em três casos: funcionário que roda no motor Codex, pergunta ao GPT e segunda opinião nas tarefas. A segunda opinião envia o diff para a OpenAI.
5. Com o Codex desligado, as conversas de quem roda no Codex não abrem. Numa conversa direta de ficha que já é do Claude, a mensagem segue numa conversa nova no Claude (ver 06).

## Claude

- Na linha **Claude**, no topo: "CLI logado pela assinatura" é o estado normal.
- **Entrar no Claude** aparece quando o CLI está deslogado.
- **Entrar pela assinatura** aparece quando o CLI está logado pela API, e não pela assinatura.

## Atualizar o Club

Em linguagem simples:

- Quando sai uma versão nova, o topo do quadro mostra **Nova versão**. O Club confere ao subir e depois a cada 6 horas.
- **Atualizar** leva o código até a versão publicada no GitHub (uma tag `vX.Y.Z`). Ele só avança. Se as dependências mudaram, instala. Depois reinicia. Arquivo seu que o git não acompanha (novo ou ignorado) nunca é apagado. Mudança sua nos arquivos do Club tem regra própria: veja "Arquivos do Club mudados à mão", abaixo.
- O Club segue as versões publicadas, não a branch principal. O que foi mesclado na principal só chega quando a versão sai.
- Com o vigia (o processo que sobe o servidor de novo), o botão é **Atualizar e reiniciar**. A página recarrega sozinha quando o servidor novo responde.
- Sem o vigia, o botão é **Atualizar**. Depois, reinicie à mão: "pare e rode `npm run daily:start` na pasta dele".
- **Procurar agora** busca no GitHub. Só busca de novo uma vez por minuto.

### Reiniciar ou Atualizar com trabalho em andamento

Se há conversa trabalhando ou tarefa em **Fazendo**, o aviso de **Reiniciar** e de **Atualizar e reiniciar** (com o vigia) explica o que acontece. Sem trabalho em andamento, o aviso continua curto. **Atualizar** sem o vigia não reinicia o servidor e não mostra esse aviso.

- **Você não perde o trabalho.** As conversas ficam salvas e os arquivos já editados ficam no disco. Quem estava no meio de um turno volta sozinho, de onde parou, e as tarefas em **Fazendo** são retomadas uma vez. O que você digitou e não enviou na caixa do chat também fica: o rascunho é guardado na aba e volta quando a página recarrega.
- **Pode gastar mais do limite de uso.** O passo que estava rodando é cortado e refeito. No **Reiniciar** o gasto extra costuma ser pequeno. No **Atualizar** pode ser bem maior: se a versão nova mudar a ficha ou as ferramentas, cada conversa retomada relê o histórico inteiro sem desconto, e conversas longas custam mais.
- **Quem é cortado** fica em **Ver detalhes**: as conversas (com o funcionário e o projeto), as tarefas em **Fazendo** e as revisões em andamento.
- **O que não volta sozinho:** agents em segundo plano morrem e recomeçam do zero; uma ação com efeito fora do projeto cortada no meio (push, deploy) não é refeita e vai para a **Inbox**; nada é retomado se o projeto está pausado, se o limite de uso acabou ou se o Club ficar fora por mais de 30 minutos.
- **No Atualizar:** se a instalação de dependências falhar, o código novo já fica no lugar e o Club segue no ar, sem reiniciar. Pare o Club (**Parar** ou `npm run daily:stop`) e rode `npm run setup` na pasta dele: o setup instala e sobe o Club de novo.

### Reiniciar ou atualizar quando todos ficarem livres

Na tela:

- **A escolha.** Com trabalho em andamento, o aviso de **Reiniciar** e o de **Atualizar e reiniciar** trazem **Quando aplicar?**: **Esperar todos ficarem livres (recomendado)**, já marcado, ou **Agora** (corta quem trabalha, como descrito acima). Sem trabalho em andamento não há o que escolher.
- **A faixa de espera.** Esperando, uma faixa no topo mostra o que falta (quantos em turno, com agents em segundo plano ou operações do Club) e o **tempo restante**, com **Aplicar agora** (pede confirmação, porque corta quem ainda trabalha) e **Cancelar**. Quando todos ficam livres ela avisa que vai aplicar em instantes; já aplicando, some os botões. Se o prazo vence sem aplicar, a faixa avisa que nada foi feito.
- **O interruptor.** Em **Configurações > Atualizações**, **Atualizar sozinho quando todos estiverem livres** vem **desligado**. Ligado, aplica a versão nova no primeiro momento livre, não corta ninguém e depois avisa.
- **Atualização feita.** Depois de uma atualização, automática ou manual, uma faixa mostra **Atualizado (de → para)**, as novidades (notas e o que entrou) e fica até você clicar em **Entendi**.
- **Falha.** Se a automática (ou a manual com espera) não deu, a faixa mostra o motivo e o que fazer, e fica até você ver.

Só com o vigia. Em vez de cortar quem trabalha, o Club espera.

- **Manual.** Você pede **Reiniciar** ou **Atualizar e reiniciar** e escolhe esperar. O Club segura trabalho novo (a fila de tarefas, o "continue" do limite, o despertador e a retomada por falha esperam; nada se perde), espera todos ficarem livres e aplica sozinho. As suas mensagens seguem, e o que já está em turno termina. Tem prazo (30 minutos, até 240): vencido, a espera é cancelada e **nada é aplicado**. **Aplicar agora** não espera (corta o que estiver rodando, como o Reiniciar de hoje) e **Cancelar** solta tudo.
- **Automático.** A opção **Atualizar sozinho quando todos estiverem livres** vem desligada. Ligada, quando sai uma versão nova o Club a aplica no primeiro momento livre. Enquanto espera, ele não segura o seu trabalho nem tem prazo. Só na hora de aplicar (de segundos a poucos minutos, com o Club fechado) a fila de tarefas, o "continue", o despertador e a retomada esperam, e saem depois. Depois mostra **atualização feita** (de qual versão para qual, e as novidades) até você ver.
- **Livre** quer dizer: nenhuma conversa em turno nem com agents ou comandos em segundo plano, nenhuma mensagem a caminho e nenhuma mescla, teste, fila de commits, versão ou despacho de deploy do próprio Club em curso, por 15 segundos seguidos. Conversa que só espera a sua permissão ou resposta não conta: ela volta sozinha com o pedido refeito.
- Na hora de aplicar, o Club fecha para trabalho novo e confere de novo. Se algo entrou nesse instante, abre outra vez e segue esperando. Só então atualiza (git e instalação de dependências) e reinicia. Nessa janela (de alguns segundos a poucos minutos) uma mensagem nova recebe "o Claudio’s Club está reiniciando; tente de novo em instantes".
- Rotinas não são seguradas. Uma ocorrência que cai com o Club fechado aparece como "pulada" no histórico, com alerta; a rotina em modo tarefa cria o cartão e ele começa depois do reinício.
- **Se falhar** (pasta com mudança local, sem rede, versão que não dá só para avançar, merge ou instalação), o Club reabre, **não reinicia** e deixa um aviso com o que fazer. O automático não tenta de novo a mesma versão (falha de rede é a exceção: a próxima busca, em até 6 horas, tenta de novo).

O botão **Atualizar** fica desligado nestes casos, com o motivo escrito na tela:

| Motivo na tela | O que fazer |
| --- | --- |
| "há N arquivo(s) mudado(s) à mão que a {versão} não tem (...)" | São mudanças suas que a versão não traz. Veja a lista (cada arquivo diz se já está na versão ou é seu) e escolha **descartar e atualizar**, ou guarde com `git stash`. Veja "Arquivos do Club mudados à mão", abaixo. |
| "este código tem commits que a {versão} não tem: atualize pelo terminal (git merge {versão})" | Faça a atualização pelo terminal, com o comando indicado. |
| "Esta cópia não veio de um git clone do GitHub: para atualizar, baixe de novo" | Baixe o Club de novo, pelo git clone do GitHub. |

## Arquivos do Club mudados à mão

Quando há arquivos do código do Club alterados à mão (o que o `git status` mostra como modificado), o Atualizar não recusa de cara: ele vê cada arquivo contra a versão de destino (a tag que o próprio Club escolhe).

| Tipo | O que é | O que o Atualizar faz |
| --- | --- | --- |
| **Já está na versão** | O arquivo daqui é igual a uma versão dele que já está na versão de destino, **ou** a versão já traz a mesma mudança (o merge de 3 vias, com o commit daqui como base, dá exatamente o arquivo da versão, sem conflito). | Guarda uma cópia de segurança, descarta e atualiza sozinho, sem perguntar. O log do servidor lista os arquivos e a pasta da cópia. |
| **Mudança própria** | Qualquer outro caso: conflito com a versão, mudança que a versão não tem, arquivo apagado que a versão mantém, mudança só de permissão (executável). | Não descarta sozinho: para e devolve a lista, cada arquivo com o tipo e o motivo. **Descartar e atualizar**, que só a tela do dono aciona (funcionário e chamada de fora são recusados), descarta todos, também com a cópia antes. |

- **Na tela:** quando o Atualizar para, abre uma caixa **O Atualizar parou: há arquivos mudados à mão** com a lista (cada arquivo marcado **já está na versão nova** ou **mudança sua**), o aviso de quantas mudanças suas saem da pasta, a pasta da cópia de segurança e o botão vermelho **Descartar e atualizar**. O clique nesse botão é a confirmação. Se algum arquivo só o terminal resolve, o botão fica desligado e a caixa diz qual.
- **Aviso depois:** quando o Atualizar descarta arquivos (sozinho ou pelo botão), a tela de "Atualizado" lista quais e onde ficou a cópia. Depois do reinício aparece **Descartou N** no topo do quadro, com a mesma lista, até você fechar.
- **Onde fica a cópia:** `~/.myco/backups/atualizar/<data>-<commit>-<versão>/`, com `patch.diff` (o que estava mudado; para pôr de volta, `git apply patch.diff` na pasta do Club), `files/` (o conteúdo de cada arquivo daqui, como estava) e `meta.json` (o commit daqui, a versão de destino e a lista). A pasta é criada quando o Club sobe, só para você (modo 0700), e a conversa dos funcionários não lê nem grava nela (nem no Claude, nem no Codex).
- **Cópia falhou:** nada é descartado, e a mensagem diz o motivo.
- **Nunca apaga arquivo que o git não acompanha** (novo, ignorado). Se a versão trouxer um arquivo com o nome de um seu não rastreado, o git recusa e o seu fica.
- **Fica para o terminal:** caminho com link simbólico ou fora da pasta do Club, arquivo novo ainda não commitado, renomeado ou em conflito de merge. O Atualizar não copia nem descarta esses (`git stash` resolve).
- Entre ver a lista e confirmar, se os arquivos mudarem (ou o commit daqui mudar), o descarte é recusado e a lista nova volta; nada é descartado.

## Problemas comuns

| Sintoma ou mensagem | O que fazer |
| --- | --- |
| "Não consegui buscar no GitHub: {erro}" | Sem rede, ou o GitHub está fora. Tente **Procurar agora** depois. |
| "o Clube dos Claudios não voltou em 3 min: veja o log com npm run daily:status" | Rode `npm run daily:status` para ver o log. |
| "o código foi atualizado (...), mas o npm install falhou" | Pare o Club (**Parar** ou `npm run daily:stop`) e rode `npm run setup` na pasta dele; o setup instala e sobe o Club de novo. |
| "consumo: instale o myco-tap" | Rode `npm run mod:install`. |
| "consumo: abra uma sessão nova no app" | Abra uma sessão nova no app e mande uma mensagem. |
| "`claude` não encontrado no PATH" ou **CLI não encontrado** | O comando `claude` precisa estar acessível no terminal do computador. |
| **Codex CLI não instalado** | Clique em **Instalar o Codex**. |
| **Codex sem login** | Clique em **Entrar no Codex**. |
| "Codex: sem leitura" ou "Não deu para ler os limites do Codex" | Tente de novo. Se continuar, confira o login do Codex. |
| "atualize: {comando}" (Codex) | Rode o comando mostrado. Há uma versão nova do Codex CLI. |
| "O terminal dos funcionários no Codex não funciona nesta máquina" (Windows) | A política de senha do Windows trava a sandbox do Codex. Abra o PowerShell como administrador e rode `net accounts /minpwage:0` (o aviso tem o botão **Copiar**). Ver `06-consumo-e-motores.md`, "Codex no Windows". |
| Linha `[cofre] Sem chaveiro do sistema (...)` no log do servidor (Linux) | As senhas (FTP e valores de MCP) ficam no chaveiro do sistema (Secret Service). Sem ele, o Club segue funcionando, mas guarda em arquivo protegido só por permissão (0600, sem cifra). Quem salva pela tela também vê o aviso **Salvo, mas sem cifra**, no formulário de FTP e no de MCP, até clicar em **Entendi**. Para cifrar: instale o `secret-tool` (pacote `libsecret-tools` ou `libsecret`) e um chaveiro (GNOME Keyring, KWallet ou KeePassXC) e reinicie o Club. As senhas que estavam em arquivo migram sozinhas na subida (o log diz quantas). `MYCO_VAULT_KEYRING=off` desliga o chaveiro. Só vale na pasta padrão `~/.myco`; com `MYCO_HOME` diferente, use `MYCO_VAULT_KEYRING=on`. |
| Dúvida sobre o que falta para rodar | Rode `npm run doctor`. Ele só lê e mostra o que falta. |
