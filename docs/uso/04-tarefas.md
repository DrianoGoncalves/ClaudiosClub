# Tarefas

Tarefa é um pedido de trabalho para um funcionário. Cada tarefa tem uma conversa própria com ele, e o quadro mostra em que pé ela está.

## Abrir o quadro

- No painel do projeto, botão **Tarefas**.
- No nó do projeto no quadro, o selo de tarefas em revisão também abre o quadro.
- O título é "Tarefas · {nome do projeto}". O quadro relê as tarefas a cada 5 segundos.
- Fecha pelo **×** ou com Esc. Com um cartão aberto, Esc fecha só o cartão.
- No cabeçalho: **Pausar projeto** (ao lado do título; veja **Pausar o projeto**), **Agendamentos** (ver 05) e **Nova tarefa**.

## Métricas do projeto

- No painel do projeto, aba **Métricas** (entre Equipe e Ferramentas).
- Filtro de período: **Hoje**, **7 dias** (padrão), **1 mês** ou **Tudo**.
- Números: **Feitas**, **Assertividade** (% das entregas aprovadas na primeira revisão, sem reprovação), **Reprovações**, **Canceladas**, **Abertas agora** (não depende do período) e **Economia da equipe** (US$, quando há conversa com preço).
- Três tabelas: **Quem mais executou** (feitas, de primeira, assertividade), **Quem mais revisou** (revisões) e **Quem mais economizou** (US$ e %).
- Não há atualização automática: troque o período ou reabra a aba para reler.

## Card = código

O quadro mostra só **trabalho de código**: um card é uma entrega em arquivos do projeto, e é isso que vai para revisão.

- **O plano é uma fase do card**, não outro card. Com a tarefa pedindo plano primeiro (ver abaixo), o plano aparece no próprio cartão, em **Fazendo** (selo **Plano para aprovar**), e você decide no cartão de plano do chat.
- **Pergunta e análise vão por conversa.** Para tirar uma dúvida, pedir uma análise ou discutir uma ideia, converse com o funcionário; não crie um card para isso.
- **O follow-up do revisor também fica na conversa**: aparece como balão na conversa de trabalho da tarefa, não como card (veja **Follow-up de revisão**).
- Um card que termina o turno **sem editar nenhum arquivo** não vai para revisão: fica marcado **Sem código** (veja **Card sem código**).

## Colunas

| Coluna | O que quer dizer |
| --- | --- |
| **Aguardar** | Parada. Não começa sozinha nem entra na fila. O campo **Motivo (opcional)** fica no cartão. |
| **A fazer** | Deve ser iniciada. Com responsável, começa sozinha (ou entra na fila dele). Sem responsável, espera. Para não começar, deixe em **Aguardar**. |
| **Fazendo** | Trabalhando. Inclui as tarefas com plano para aprovar (selo **Plano para aprovar**). |
| **Revisão** | Ele terminou um turno. Confira a entrega. Cartão com subtarefa aberta não vem para cá (veja **Subtarefas**). |
| **Finalizado** | Revisão concluída. |

- Para mudar de coluna, arraste o cartão, ou no detalhe use **Mover para a coluna** (opções "mover: ...").
- Em **Finalizado**, tarefa sem mudança há mais de 7 dias vai para **Ver arquivadas (n)**. Mudar de coluna tira do arquivo.
- O selo **Não publicado** aparece em **Finalizado** nos projetos com funcionário que tem servidor. Ele não some quando o deploy é pedido.

## Criar tarefa

1. Clique em **Nova tarefa**.
2. Preencha **Título** (até 120 caracteres), **O que precisa ser feito** e **Quem cuida**.
3. Opcional: marque **Revisão automática** e escolha **Quem revisa** (outro funcionário do projeto).
4. Escolha:
   - **Criar e começar**: cria e manda para ele numa conversa nova. Precisa de **Quem cuida**. Se ele estiver ocupado, a tarefa entra na fila dele.
   - **Só criar**: cria em **Aguardar**.
   - **Cancelar**: não cria nada.

### Pela API (criar e editar)

`POST /api/projects/<id>/tasks` com `x-myco: 1` e `x-myco-token`, e um JSON com `title`, `description` (o pedido e o que não mexer), `acceptance` (o critério de pronto), `staffId`, `requestedBy` (o seu id), `start: true` e `idempotencyKey` (8 a 100 caracteres: letras, números e `. _ : -`). Opcionais: `goal` (o porquê), `planFirst` (plano antes de editar) e `blockedBy` (ids que precisam terminar antes; só dependência real). Na mesma pessoa a fila já ordena; entre pessoas diferentes só `blockedBy` garante a ordem.

- Sem resposta ou com erro: repita com a mesma chave. A mesma chave com outro conteúdo é 409.
- `idempotentReplay: true` é a tarefa de antes (nada novo foi criado). `startError` é o começo que falhou depois de gravar: a fila retoma sozinha, **não crie outra**. `warnings` é só aviso de possível duplicata (título parecido, à mesma pessoa, há pouco).
- Editar (quem pediu, ou o gestor de quem faz): `POST /api/projects/<id>/tasks/<id da tarefa>` com um JSON só com o que muda (`title`, `description`, `acceptance`, `goal`, `blockedBy`, `staffId`, `planFirst`). Vale em Aguardar e A fazer, antes de a conversa da tarefa existir; depois é 409 e o complemento vai para a pessoa na conversa. 503: a vez de quem faz está ocupada e nada foi gravado; repita em instantes.

## Começar e fila

- Cartão sem conversa: botão **Começar**. Com o funcionário ocupado, o botão vira **Pôr na fila**.
- Arrastar ou mover um cartão com responsável para **A fazer** faz o mesmo que **Começar**: começa na hora, ou entra na fila dele.
- Cada funcionário faz uma tarefa por vez. A posição aparece no cartão ("2º na fila de Beakman") e no detalhe. Para mudar a ordem, veja **Ordem da fila** abaixo.
- Quando ele fica livre, o Club manda primeiro os ajustes guardados e depois a próxima da fila.
- **tirar da fila** desfaz a entrada na fila.
- Mensagem enviada à conversa de uma tarefa enquanto ele está ocupado fica guardada ("{n} ajuste esperando") e vai quando ele termina.
- Se o consumo estiver no limite na hora de começar, a tarefa fica na fila e tenta de novo.
- Na coluna **A fazer**, todo aviso de espera do cartão ("Depende de …", "Aguardando recursos", ajuste guardado e dúvida com o gestor) aparece em laranja: é o motivo de a tarefa não andar. Nas outras colunas, inclusive **Aguardar** (selos e o campo do motivo), os avisos ficam neutros. O amarelo segue sendo o que depende de você.
- A **posição na fila** ("2º na fila de Beakman") não é aviso: fica no visual padrão, sem laranja, em qualquer coluna.
- **Cartão bloqueado por outra tarefa**: o selo (no cartão) e o aviso do painel, na seção **Esperas e fila**, trazem uma linha por dependência, em vez de um "bloqueado" genérico, com o título, o id e um link **Abrir t-xxxx** para ela. Dependência em andamento mostra só a coluna ("Depende de “Tela de perfil” (t-1a2b3c): em Fazendo"). Dependência já aprovada, mas ainda não juntada ao projeto, mostra o motivo e há quanto tempo, como o servidor o registrou ("Depende de “API de login” (t-1a2b3c): aprovada, junção parada há 2d: arquivo server/auth.ts sem commit no principal"): **parada** é a mescla automática que só você destrava (**Mesclar** no card dela); **esperando** é a que o Club tenta de novo sozinho (principal com arquivo sem commit, ou outro card aberto no caminho). No painel, a frase seguinte diz quem age: você, o card no caminho ou ninguém. Aprovada sem motivo de espera (a junção está só andando) não aparece no selo: sobra a posição na fila. A tarefa só começa quando a dependência fica **Finalizada** e, se o código dela foi feito numa worktree, já **juntado ao projeto**: dependência pronta sem juntar (por exemplo, você a levou a **Pronto** à mão) continua segurando, e a fila do funcionário e a caixa dizem "espera t-xxxx ser juntada ao projeto". Juntar pelo card (**Mesclar**) solta a espera; se você juntou com `git merge` na mão, o Claudio's Club reconhece em até 1 minuto, quando o commit da entrega já está no projeto.
- Se a conversa parar no meio do trabalho (por exemplo, o servidor reiniciou), o Club retoma uma vez. Se parar de novo, a tarefa vai para **Revisão** com "conversa parou sem terminar" no histórico.
- Exceção: se ela parou no meio de uma ação que mexe fora do projeto (push, deploy, comando no servidor, MCP que escreve), o Club não retoma sozinho, porque não dá para saber se a ação aconteceu. A tarefa vai para **Aguardar** com o motivo, e a conversa aparece em **Inbox**. Confira e mande uma mensagem para seguir.
- Fora o reinício do servidor (acima), se a conversa cair por falha passageira (API sobrecarregada, erro 5xx, limite de taxa, queda de conexão) ou o processo cair no meio do turno, o Club retoma sozinho, com espera crescente (30 s, 2 min e 8 min, com uma variação de até 20%) e até 3 tentativas (1, quando o processo caiu sem causa conhecida). Se o próprio erro pede uma espera maior, vale a maior, até 15 min; acima disso não é falha passageira e não retoma. Enquanto a retomada está marcada, a tarefa fica em **Fazendo** e o cartão ganha o selo **Retomando em 42s · 2/3** (a tentativa 2 de 3). Passou da hora e ainda aparece: **Retomando agora**, o envio está em curso. O selo não é laranja: o laranja é só da coluna **A fazer**. Passando o mouse, o selo traz o motivo e a hora; no detalhe da tarefa, a frase inteira. Quando as tentativas se esgotam e a tarefa vai para **Aguardar**, arrastá-la de volta para **A fazer** (ou escrever na conversa) devolve as 3 tentativas e limpa o aviso de parada: se a falha voltar, ela conta de novo desde a tentativa 1, com a espera de 30 s. O motivo da queda vem no histórico com o erro real: "falha de conexão com a API" só aparece quando o erro mostra a rede ou a API (por exemplo, DNS fora do ar); uma falha passageira sem esse sinal diz isso e traz o texto do erro.
- O selo some quando a retomada sai, quando você manda uma mensagem na conversa (isso cancela a retomada) ou quando as tentativas acabam. Acabando as tentativas, ou se a conversa parou no meio de uma ação que mexe fora do projeto, a tarefa vai para **Aguardar** como na exceção acima, e a conversa aparece em **Inbox**. O que é e o que não é retomado sozinho, e o aviso no chat, estão no capítulo 03 (**Retomada automática**). Para desligar: **Configurações** → **Conversa** → **Retomar sozinho quando a conversa cair por falha passageira** (nível **Avançado**; padrão ligado).
- O responsável só pode ser trocado antes de começar. Depois, aparece "A tarefa já começou com este funcionário".

## Ordem da fila

A fila de cada funcionário anda na ordem em que os cartões entraram, até alguém reordenar. Quem entra depois vai para o fim. Em **A fazer**, cada cartão da fila mostra a posição ("1º na fila de Beakman"). A posição conta também os cartões bloqueados e os esperando nova tentativa: eles são pulados na hora de começar, mas não perdem o lugar.

| Quem | O que pode na ordem da fila |
| --- | --- |
| **Você** | Qualquer cartão da fila de qualquer funcionário: arrastar até a posição que quiser (ao topo, ao fim ou no meio). |
| **O gestor** (o funcionário que pediu o cartão) | Só os cartões que ele pediu, e só subir ou descer um lugar entre eles. Passar na frente de um cartão que outra pessoa pediu é só seu. |
| **O funcionário que faz a tarefa** | Não muda a ordem: só sugere (subir, descer ou ir ao topo, com o motivo). A sugestão vira aviso na conversa de quem pediu o cartão e nota no histórico dele, e a ordem não muda. Cartão pedido por você: ele diz a sugestão a você na conversa. |

- **Arrastar**: a ordem muda arrastando o cartão até a posição, sem botões. Leve-o sobre outro cartão da **mesma** fila: na metade de cima dele, o cartão entra **antes**; na de baixo, **depois**. Um traço azul na borda do alvo mostra onde ele vai entrar, e o cartão arrastado fica esmaecido. Cartão de outro funcionário não aceita (a fila de cada um é separada), nem o lugar onde o cartão já está. Soltar na coluna, fora de um cartão, continua só mudando de coluna. No celular, segure o cartão um instante e arraste; o navegador do aparelho é quem decide se aceita esse gesto.
- **Teclado**: com o cartão em foco (Tab), **Alt + ↑** sobe um lugar na fila e **Alt + ↓** desce um lugar. É o único caminho sem arrastar.
- No detalhe do cartão aparece "Posição na fila de Beakman: 2 de 4", só para consulta; a ordem se muda no quadro.
- Só cartão que está na fila tem ordem: em **A fazer**, com responsável, esperando a vez dele. Cartão em **Aguardar**, fora da fila ("tirar da fila"), sem responsável ou já em andamento não se reordena. Sozinho na fila, também não.
- **Histórico**: cada movimento deixa uma nota no histórico do cartão movido, com quem mexeu e de onde para onde ("fila de Beakman reordenada por você: posição 3 → 1 de 4"; no caso do gestor, o nome dele). A sugestão do funcionário também aparece lá ("Beakman sugeriu passar para o topo da fila: …").
- Se a ordem mudou enquanto você olhava (o quadro relê a cada 5 segundos), o Club recusa o que já não vale ("já é o primeiro da fila", "a tarefa saiu da fila") e a mensagem aparece no quadro; nada é movido pela metade.
- Ao tirar o cartão da fila, mudar de coluna ou trocar o responsável, ele perde a posição e, ao voltar, entra no fim.

### Pela API (ordem da fila)

Quem pediu o cartão sobe ou desce um lugar entre os que pediu: `POST /api/projects/<id>/tasks/<id da tarefa>/order` com `{"step": "up"}` ou `{"step": "down"}`, e os cabeçalhos `x-myco: 1` e `x-myco-token`. Passar na frente de um cartão de outro pedido é só do usuário (403 para o gestor). Quem faz a tarefa não muda a ordem: manda `{"suggest": "up" | "down" | "top", "reason": "<motivo>"}`, que vira aviso a quem pediu. Uma sugestão por tarefa a cada 10 minutos.

## Mover entre Aguardar e A fazer (o gestor)

O gestor que pediu um cartão pode movê-lo entre **Aguardar** e **A fazer**, sem esperar por você. Antes, o cartão criado parado (sem **começar**) só andava quando você o arrastava, e a fila do funcionário ficava presa. As outras colunas continuam só suas.

| Quem | O que pode |
| --- | --- |
| **Você** | Qualquer cartão, em qualquer coluna, pelo quadro. Nada mudou. |
| **O gestor** (o funcionário que pediu o cartão) | Só os cartões que ele pediu, só entre **Aguardar** e **A fazer** (nos dois sentidos), e só os que ainda **não começaram** (sem conversa, plano, entrega nem histórico de trabalho). |
| **Os demais** (quem faz a tarefa, o revisor, outro gestor) | Nada. |

- **De Aguardar para A fazer**: só se foi o próprio gestor quem deixou o cartão parado: criado sem começar, ou levado por ele a **Aguardar**. Ele segue o caminho normal de **Começar**: começa na hora ou entra na fila do funcionário, e respeita dependências (**Esperando: …**), dúvida aberta, projeto pausado, versão em preparo e o limite de consumo (fica na fila e tenta de novo).
- **De A fazer para Aguardar**: o cartão sai da fila do funcionário e fica parado, como se ele o tivesse criado sem começar.
- **O que só você move**: cartão que foi para **Aguardar** por outro motivo (impasse de revisão, ação cortada ou de efeito incerto, erro do motor, plano recusado, limite de consumo, conversa caída) ou porque você o deixou lá; o cartão que você criou (inclusive o de follow-up decidido por você, o criado pela extensão do Chrome e o **Manual e doc da versão**, que entra na fila sozinho). O gestor recebe uma recusa com o motivo.
- **O que não existe por aqui**: **Planejando**, **Fazendo**, **Revisão**, **Finalizado** e **Cancelada**. Passar por elas sem revisão é caminho só seu. Para tirar do trabalho um cartão que já começou, o gestor usa o **pedido de cancelamento** (capítulo abaixo).
- **Histórico**: cada movimento deixa uma nota com o nome do gestor ("movida de Aguardar para A fazer por Gio (quem pediu a tarefa)"), no mesmo selo "automático" dos avisos do Club.
- Cartão parado em **Aguardar** há tempo, de antes desta regra e sem outra marca, vale a mesma conta: se foi criado pelo gestor e ninguém mais mexeu, ele ainda o move.
- Para o gestor, no Claude é a ferramenta `tarefa_mover` do MCP de tarefa, e no Codex a mesma rota (`POST /tasks/{id}/move`) pelo terminal; as duas estão explicadas na ficha dele, em **Sua equipe**. A edição da tarefa (título, descrição, critério) segue sem mudar de coluna.

### Pela API (mover)

`POST /api/projects/<id>/tasks/<id da tarefa>/move` com `{"to": "todo"}` (Aguardar → A fazer) ou `{"to": "waiting"}` (de volta). Só o cartão que você pediu e que ainda não começou; o resto é 403 ou 409, com o motivo. No Claude, a ferramenta `tarefa_mover` faz o mesmo.

## Pausar o projeto

Fila grande e você quer o time parado para focar em outro projeto? **Pausar projeto** segura tudo o que começaria sozinho, em um clique (mais a confirmação).

- **Onde pausar**: no quadro de tarefas, o botão **Pausar projeto** fica ao lado do título (no celular, só o ícone de pausa, as duas barras). No painel do projeto, o ícone de pausa fica entre Arquivos e Arquivar.
- **Onde retomar**: os mesmos dois (o botão vira **Retomar projeto**) e o botão de play no cabeçalho da sala no quadro, ao lado do selo de tarefas. Esse botão só aparece com o projeto pausado.
- **Confirmação**: ao pausar, o Club pergunta e explica o que vai acontecer. Retomar não pergunta.
- **O que para**: nada novo começa sozinho. A fila de cada funcionário, as rotinas, os despertadores, o "continue" do limite de uso, a retomada depois do reinício do servidor e a troca de motor esperam. Mensagens de um funcionário ou de uma decisão automática para outro (o ajuste de uma reprovação, a resposta do gestor) também esperam.
- **A revisão continua**: a entrega que já chegou em **Revisão** é revisada normalmente, mesmo pausado, e o veredito fica gravado. Só o ajuste de uma reprovação espera para ir ao funcionário; ao retomar, ele segue.
- **O que está rodando**: termina o turno atual e para ali. Nada é interrompido no meio e a tarefa fica onde está (em **Fazendo**, por exemplo).
- **O que continua valendo**: as suas ações. Conversar com um funcionário, mover um cartão e **Começar** seguem funcionando.
- **Como aparece**: faixa azul no topo do quadro ("Projeto pausado desde hoje às 14:32" e o que isso faz), selo **Pausado** no cabeçalho da sala no quadro (abaixo do nome) e no painel do projeto, e o botão vira **Retomar projeto** (ícone de play, em azul cheio). O selo também aparece com o projeto sem nenhuma tarefa aberta.
- **Retomar**: a fila segue na ordem de antes e a rodada começa na hora. O "continue", os despertadores e as rotinas saem no próximo ciclo deles.
- **Fica gravado**: a pausa sobrevive ao reinício do servidor. Vale para esta máquina (não vai para o repositório) e é do projeto inteiro, não de um funcionário.
- **Só você**: só o navegador do Club pausa ou retoma. Funcionário e conversa de tarefa recebem recusa (403). A única exceção é a pausa de versão, abaixo.
- **Se der erro** (sem conexão com o servidor, projeto que sumiu, falha ao gravar): o Club mostra um aviso no idioma da tela e o estado fica como estava.

## Versão

O botão **Versão**, no cabeçalho do quadro, abre a página da versão (tela cheia, por cima do quadro). Ela tem duas abas: **Versão** e **Histórico**.

- **Abrir**: marque as tarefas pendentes (Aguardar, A fazer, Fazendo, Revisão) que entram. As bloqueadoras abertas de cada uma entram junto, marcadas como **dependência**. O número vem sugerido a partir da última tag (ex.: depois de `v1.5.1`, `1.5.2`); dá para trocar. Uma versão aberta por projeto, até 50 tarefas.
- **Card de manual e doc**: marcado por padrão. Escolha quem cuida dele. Ele fica em **Aguardar** e entra na fila sozinho quando as outras tarefas da versão ficam prontas.
- **Enquanto a versão está aberta**: só as tarefas dela saem da fila. As de fora esperam em **A fazer** com a nota "fora da versão". As que já estavam em **Fazendo** ou **Revisão** terminam, mas **a mescla delas espera**: o checkout é um só, e a mescla levaria código não marcado para a versão. O seu **Começar** continua valendo. Uma faixa no quadro mostra "Versão X aberta · N de M prontas".
- **Atenção, card sem cópia própria**: a tarefa de fora que já estava em **Fazendo** e edita direto no projeto (sem cópia do card nem worktree da ficha) muda o checkout direto, sem mescla para segurar. O que ela entregar antes da preparação entra na versão.
- **Reprovada**: fica na versão e volta para ajuste, como sempre. A página mostra quantas vezes voltou e o botão **Tirar**.
- **Cancelada**: sai da conta sozinha. Se outra tarefa da versão depende dela, essa fica **Travada** e a versão não fecha até você tirar a dependente ou resolver a dependência.
- **Pôr e tirar**: até preparar, **Pôr mais tarefas na versão** e **Tirar** mudam o escopo. Tirar uma bloqueadora de que outra tarefa da versão ainda depende é recusado.
- **Hotfix**: em **Pôr mais tarefas na versão**, **Furar como hotfix** deixa uma tarefa urgente começar e mesclar com a versão aberta, sem que a versão espere por ela. Se ficar pronta antes da preparação, entra no changelog marcada como `[hotfix]`.
- **Preparar (sozinho)**: quando todas ficam em **Pronto** (com worktree, isso já inclui a mescla), o Club roda as provas, sobe o número no `package.json` e no `package-lock.json` e faz o commit local "Versão X" só desses dois arquivos. A partir daí a fila e as mesclas de fora voltam a andar. O build não roda aqui: ele mexeria no `dist/` e reiniciaria o servidor do `daily:start`.
- **As provas**: a checagem de tipos do projeto (o script `typecheck`, ou o `tsc`) e, com vitest, só os testes relacionados aos arquivos de código mudados desde a última tag. Sem tag, com nomes de arquivo fora do comum ou com mais de 400 arquivos, roda a suíte inteira. A comparação com o baseline (falha antiga não contar) vem com a t-7b0e91.
- **Se a preparação falhar** (tipos ou testes vermelhos, ou `package.json` mexido sem commit): nada é commitado, o motivo e a saída aparecem na página e num aviso da caixa, e o Club não tenta de novo sozinho. Use **Tentar de novo** ou **Preparar sem as provas** (fica registrado).
- **Descartar a preparação**: antes de publicar, um commit novo volta só o número no `package.json` e no lock (o resto desses arquivos fica). A versão volta a ficar aberta, com a trava. Nada de reset nem de reescrever história; depois de publicada, não dá.
- **Publicar (push e PR)**: com confirmação. Envia o commit da versão para a branch `release/X` no GitHub (nunca force, nunca a `main`) e abre o PR para a `main`, com os títulos das tarefas no corpo. Commits feitos depois da preparação não vão juntos. A mescla do PR é sempre sua.
- **Quem publica**: push, PR, release e tag saem só pelo MCP `myco-git` ou pelo Club com você. O terminal do funcionário não tem a credencial do GitHub (ver Funcionários → MCPs). Exceção: a ficha com a chave **Pode publicar pelo terminal** (você liga, pela tela) publica um branch de trabalho (`git push origin <branch>`) e abre PR (`gh pr create`) pelo terminal, sem force, sem `main`/`master` e sem mexer em `.github/`; o merge segue só seu.
- **Criar tag vX**: depois de mesclar o PR no GitHub. O Club confere que o PR foi mesclado, cria a tag anotada no commit da mescla (com o changelog e quem publicou) e a envia. **É a tag que publica a versão**: as instalações do Club passam a ver a atualização. A versão fecha aqui.
- **Quem publica** (no topo da página, vale para o projeto): é o portão `publish` da **política de fluxo** do projeto, gravado junto com os outros portões (fora do projeto, onde o agente não grava). **Só você** (o padrão, e o do preset Manual); **o funcionário abre o PR e a tag espera o seu ok** (preset Supervisionado); ou **ele publica o PR e a tag sozinho**, e você é avisado (preset Automático). Uma política escolhida antes deste portão vale como "só você" até você escolher de novo. Mudar o portão aqui deixa a política como "personalizada". O funcionário precisa da permissão **Pode versionar e fazer deploy** na ficha e de autonomia auto ou sem travas. Ele só pede pela API; quem roda o git é o servidor, com as mesmas travas do myco-git. **Desligar publicação por funcionários** volta ao "Só você" na hora e recusa um pedido de tag pendente.
- **Pedido de tag**: no modo do meio, a tag pedida pelo funcionário aparece na página (**Aprovar e criar a tag** ou **Recusar pedido**) e na caixa.
- **Rastro**: cada passo (abrir, escopo, hotfix, preparar, descartar, publicar, pedir e criar a tag) fica no **Registro** da versão, com quem fez. Publicações e preparações automáticas viram aviso na caixa por 7 dias. A tag guarda quem publicou.
- **Cancelar versão**: a fila e as mesclas de fora voltam. Um commit de versão já feito fica (para desfazê-lo, descarte antes).
- **Histórico**: a lista das versões publicadas (as tags `vX.Y.Z`), da mais nova para a mais velha, com data, commit e, ao abrir, o resumo e as tarefas que entraram. A lista de tarefas vem do bloco "Tarefas:" da mensagem da tag (que o fluxo **Versão** grava); numa tag criada à mão, sem esse bloco, vem dos títulos dos commits com "(t-xxxxxx)" desde a tag anterior (o título é o do quadro, quando o cartão existe). A primeira tag, sem anterior, aparece sem a lista.
- **Só você**: abrir, mudar, hotfix, preparar, descartar, o modo e cancelar são só pelo navegador do Club. Funcionário recebe recusa (403); publicar e a tag seguem o modo acima.
- **Status do CI**: com o PR publicado, a página mostra o CI do PR e, depois da mescla, o do commit da mescla, com as checagens. No **Histórico**, ao abrir uma versão, aparece o CI do commit dela. No detalhe do cartão com PR do repositório do projeto, também. O Club lê do GitHub só quando você abre a tela (e de minuto em minuto enquanto o CI roda), com o login do `gh` desta máquina. Sem login ou sem rede, aparece "status do CI indisponível".
- **A tag espera o CI**: com o CI do commit da mescla vermelho ou rodando, a tag é recusada. Com o status indisponível, só você cria a tag, com **Criar a tag sem conferir o CI** (confira no GitHub antes).
- **Deploy como código**: com `.github/workflows/deploy.yml` no projeto (contrato em `docs/deploy.md`) e o origin no GitHub, o **Pedir deploy** do cartão dispara esse workflow com o commit mesclado da tarefa, e a aba **Histórico** traz **Deploy de vX** (a tag mais nova) e **Voltar para vY (versão anterior)**, que dispara com a tag anterior. Escolha o ambiente: staging ou produção, e produção pede o seu ok. O Club acompanha a execução só enquanto ela roda e mostra o resultado (no ar, falhou) com o link do log, no cartão e na versão, e avisa na caixa quando termina. Usa o login do `gh` desta máquina (com a permissão "workflow"); o disparo vai uma vez só, e se a rede cair no meio, confira no GitHub antes de repetir. Sem o workflow, ou fora do GitHub, o **Pedir deploy** segue pela conversa com o funcionário de infra, como antes. Só você dispara.
- **CI**: um PR por versão. O CI do repositório já cancela a rodada anterior da mesma branch e pula os passos pesados quando só muda documentação (sem `paths-ignore`, que travaria PR só de docs: a `main` exige o check "test").

### Pausa de versão (pela API)

A pausa com prazo continua existindo para o funcionário com a permissão **Pode versionar e fazer deploy**, pela API. Ela não aparece mais como controle no quadro; quando alguém a liga, a faixa e o selo abaixo aparecem e o botão **Encerrar pausa** a desliga.

- **O que barra**: o mesmo que a pausa comum: nada novo começa (fila, início de tarefa, rotinas, despertadores, troca de motor).
- **O que deixa terminar**: o turno em andamento, a revisão da entrega e o ajuste de um cartão em **Fazendo**, **Planejando** ou **Revisão**, como numa reprovação.
- **Saída**: sai sozinha no prazo ou quando **Encerrar pausa** é usado; a fila segue como na retomada da pausa comum. A saída vira um aviso na caixa por 24 horas.
- **Como aparece**: faixa com "Pausa de versão · faltam N min", quem ligou e a hora em que sai, e selo **Pausa de versão** com o tempo restante.
- **Quem liga**: você, pelo Club, e o funcionário com a permissão **Pode versionar e fazer deploy** (pede o prazo, de 1 a 120 minutos). Quem encerra: você ou quem ligou; outro funcionário recebe recusa (403).
- **Com pausa comum ligada**: a pausa de versão é recusada (409) e a comum segue; o mesmo vale para a pausa de versão de outra pessoa. A pausa comum não muda.

### Versão e deploy pela API

Só com a permissão "Pode versionar e fazer deploy" (o usuário liga). Com `x-myco: 1` e `x-myco-token`:

- `POST .../version-pause` com `{"minutes": de 1 a 120}`: pausa de versão. Nada novo começa enquanto dura (fila, rotinas, despertador, troca de motor); o que já está em andamento termina. 409 se o projeto já está em pausa comum ou em pausa de outra pessoa. `POST .../version-pause/end` encerra a sua antes do prazo.
- `GET .../release`: o estado (`mode`, `release.prepared`, `release.published`).
- `POST .../release/publish`: push da versão preparada para `release/<versão>` e PR para main. Só nos modos `staff-pr` e `staff-all` e com autonomia auto ou sem travas.
- `POST .../release/merge`: no `staff-pr` pede autorização ao usuário; no `staff-all` mescla e avisa. Precisa do job test do PR verde e de o head ser o commit preparado.
- `POST .../release/tag`: depois da mescla. No `staff-all` cria e envia a tag; no `staff-pr` pede autorização.

Quem roda o git é o servidor: não faça push de tag nem para main.

## Plano para aprovar

Se a tarefa pede o plano primeiro (ver **Plano primeiro**, abaixo), ao começar ela vai para **Planejando**. No quadro ela aparece em **Fazendo**, com o selo **Plano para aprovar**. Você decide no cartão de plano do chat:

| Botão | Efeito |
| --- | --- |
| **Aprovar e executar** | Vai para **Fazendo** e executa. O plano fica guardado no cartão (**Plano aprovado**). |
| **Pedir mudanças** | Continua só planejando. Escreva o que mudar. |
| **Recusar plano** | Não executa. A tarefa vai para **Aguardar**, e quem pediu a tarefa é avisado. |

### Plano primeiro (card que pede o plano antes de editar)

Quem cria a tarefa pela API manda `"planFirst": true` (ou `false` para dispensar; o campo também se edita antes de a tarefa começar). Sem o campo, o Club reconhece na descrição frases como "comece pelo plano" ou "plano primeiro". O funcionário, em qualquer ficha que edita e nos dois motores (Claude e Codex), termina o turno com o plano escrito e sem editar arquivos. Em mudança de complexidade alta, o plano compara 2 a 3 alternativas, escolhe uma e diz o motivo. Esse plano **não é uma entrega**: o card vai para **Planejando** com o plano pendente de quem pediu, sem abrir revisão, sem contar rodada e sem registrar reprovação.

- **Pedida por um gestor:** o plano chega na conversa em que ele pediu, com os dois caminhos. Ele decide com `POST /api/projects/<projeto>/tasks/<id>/plan`: `{"decision": "approve"}` (o card segue em **Fazendo**, no mesmo card, com o plano guardado em **Plano aprovado**; `note` opcional acrescenta uma observação) ou `{"decision": "reject", "reason": "<o que ajustar>"}` (o motivo vai ao funcionário, o card volta a **Fazendo** e ele entrega o plano de novo). Só quem pediu e o usuário decidem (403 para os outros; 409 se o card não espera plano).
- **Pedida por você, ou se o aviso ao gestor não chegou em 30 minutos:** o plano vira um item de **card parado** na caixa de entrada, com o começo do plano, e um bloco **Plano para decidir** no painel da tarefa, com o plano inteiro. Nos dois lugares há dois botões de ícone (o texto aparece ao passar o mouse): o **visto** aprova, com uma observação opcional (**Observação (opcional)**), e o **X** recusa, abrindo o campo **Motivo da recusa**, obrigatório (o botão de enviar só liga com o motivo escrito). Decidido, o item sai da caixa. Se o plano já foi decidido por outro caminho, a tela avisa e relê. A decisão é a mesma rota. Quando quem decide é o gestor que pediu o card ou a IA, o painel mostra o plano e quem decide, sem os botões.
- - **Card sem critério de pronto** (qualquer card sem **Critério de aceite**: criado por você, por um gestor ou vindo de um follow-up; fora os cards automáticos e os de rotina, e os que já têm conversa): ao começar, ele **sempre** pede o plano primeiro, mesmo com `"planFirst": false` (a falta de critério vale mais). O funcionário termina o plano com o bloco **Critério de pronto proposto:** (essa linha sozinha, seguida de itens numerados e checáveis, proporcionais ao risco, com o que depende de você marcado **Conferência do dono**; no máximo 2000 caracteres). Ao **aprovar o plano**, esse critério passa a ser o **Critério de aceite** do card, na tela e pela API. Plano sem o bloco (ou sem itens numerados) **não é aprovado**: a aprovação responde 409 com o motivo, o card continua em **Planejando** e você recusa pedindo o critério. Quando a IA decide o plano, ela reprova o que vem sem critério. Card que já tem critério segue como sempre.
- Uma mensagem na conversa do card também devolve o funcionário ao trabalho, mas só a aprovação grava o plano. Enquanto espera a decisão, o card (do fim do turno ou pelo cartão de plano de cima) **não prende o funcionário**: os outros cards dele começam. Decidido com o funcionário em outro card, a decisão fica guardada e o card volta para **A fazer**; na vez dele, retoma na mesma conversa (aprovado, segue para **Fazendo**; recusado, volta a **Planejando** para ajustar o plano).

### Pela API (plano)

Quem pediu decide com `POST .../tasks/<id da tarefa>/plan`: `{"decision": "approve"}` (ela segue neste card e implementa; `note` opcional) ou `{"decision": "reject", "reason": "<o que ajustar>"}` (volta a ela, que entrega o plano de novo). Só quem pediu e o usuário decidem (403 para os outros; 409 se o card não espera plano). O plano não é entrega: não há revisão nem reprovação antes da aprovação.

## Selo "Precisa de você" no cartão

Cartão parado por uma ação sua na caixa de entrada ganha o selo amarelo **Precisa de você**, com o motivo ao passar o mouse e para leitores de tela (plano para aprovar, pedido de permissão, dúvida, revisão que não andou, ajuste que não chega ao funcionário, card sem código, espera por outra tarefa parada). É o mesmo amarelo dos avisos de "precisa de você" da caixa. Clicar no cartão abre o detalhe, onde está a ação. O selo some sozinho quando você resolve o item. Ação que é do gestor (dúvida por opções antes de chegar a você) não mostra o selo; aviso da caixa que não trava o cartão também não. O mesmo selo aparece no cabeçalho do projeto (com a contagem de tudo da sala que espera você) e no cartão do funcionário (só ponto e número, com o motivo ao passar o mouse): vêm dos avisos da caixa que pedem uma decisão sua (plano, permissão, resposta, dúvida, tarefa parada, follow-up); erro, segredo e rotina não contam. Com um plano esperando, a ação principal do painel da tarefa abre a conversa onde você o aprova.

### Abrir a caixa pelo selo (organograma)

No organograma, o selo do cabeçalho do projeto e o do cartão do funcionário são botões (também por teclado: Tab e Enter). Clicar abre a **caixa de entrada** já filtrada: no do projeto, só o que espera você naquela sala; no do funcionário, só o que espera você dele (os itens dele e os das conversas dele). A lista tem exatamente os itens que o selo conta, e o número ao lado do nome do filtro é o do selo. Os botões de cada item são os de sempre da caixa. Para ver tudo, use o **×** do filtro (**Limpar filtro e ver tudo**). Fechar a caixa também tira o filtro. O número do botão **Inbox** continua contando tudo o que está pendente na caixa (inclui avisos que não pedem decisão sua, como erro e rotina), por isso pode ser maior que o do selo. O selo do cartão de tarefa não abre a caixa.

### Próxima ação no painel

Todo cartão com o selo **Precisa de você** abre o painel com o bloco **Próxima ação** no topo, na mesma faixa amarela de "Precisa de você": o que se espera de você, o **Motivo**, a **Recomendação** (o que fazer e por quê, em uma frase) e o botão da ação. Vale para todos os tipos de espera: plano, permissão, dúvida, revisão que não andou, ajuste que não chega, card sem código e espera por outra tarefa. O botão leva ao cartão da decisão no próprio painel (dúvida, revisão, aviso de "sem código"), ao pedido de permissão ou à conversa do responsável. Se o card tem outros pedidos seus além do da próxima ação, eles aparecem abaixo, em **Também espera você**. Card sem ação sua não mostra o bloco.

Quando o card espera **outra tarefa parada**, a ação é nela: o bloco mostra o título e o id da bloqueadora, o motivo da parada e a recomendação, e o botão **Abrir a tarefa …** abre o painel dela, onde está o que destravar. Se a bloqueadora foi aprovada e a mescla automática parou (por exemplo, o projeto principal tinha arquivos alterados sem commit), o motivo traz o que o Club registrou e a recomendação é mesclar a tarefa dela; se foi por principal sujo, confira antes se ele está limpo. Essa bloqueadora aprovada também aparece no selo **Depende de …** do cartão, com o motivo da junção e há quanto tempo (ver "Cartão bloqueado por outra tarefa").

## Esperando sua permissão

Quando a conversa de uma tarefa em **Fazendo** pede uma permissão e espera você responder, o cartão ganha o selo laranja **Esperando sua permissão: <ferramenta>** e o botão **Responder no chat**, que abre a conversa já no cartão do pedido (o detalhe da tarefa tem o mesmo botão). Passados 15 minutos o selo vira **Parada: esperando sua permissão: <ferramenta> · há N min**, com borda mais grossa, e o gestor que pediu a tarefa recebe um aviso, só informativo: a permissão é sua. O selo some quando você permite ou nega.

- Pergunta com opções não entra aqui (o gestor a responde), e o Codex não tem cartão de permissão.
- Tarefa com plano para aprovar já mostra **Plano para aprovar**: o selo de permissão só aparece nela depois dos 15 minutos.
- O card registrado automaticamente não mostra o selo: a conversa é sua, você está nela.

## Entrega e revisão

- Quando o turno dele termina, a tarefa vai para **Revisão** sozinha, exceto se ainda houver subtarefa aberta (veja **Subtarefas**). Se o código está numa worktree (a cópia do card ou a da ficha), o Club faz um commit nela com o título da tarefa.
- Mensagem sua na conversa da tarefa, com ela em **Revisão**, volta a tarefa para **Fazendo**.
- A seção **Código, revisão e deploy** mostra o que mudou, o **Resumo da entrega** e o diff.
- No detalhe da tarefa, **Custo da tarefa**, **Bloqueada por** e **Código, revisão e deploy** abrem recolhidas, cada uma com um resumo de uma linha: o custo total; quantas tarefas bloqueiam esta e quantas seguem em aberto; o veredito (ou quem está revisando) e os testes. Clique no título, ou use **Enter** ou **Espaço** nele, para abrir.
- **Aprovar entrega** (em **Revisão**) manda a tarefa direto para **Finalizado**. Em card editado direto no projeto, esse botão não roda testes nem mescla. Em card com cópia própria, ele pede a junção (testes na cópia, depois o projeto): só vai a **Finalizado** se ela entrar (veja **Cada card na sua cópia**).
- Acima dos botões, em **Revisão**, um resumo de três linhas mostra o que falta antes de aprovar: os bloqueadores ainda abertos (os da última reprovação, que a entrega atual ainda não fechou), o resultado dos testes e do tsc desta entrega, e se esta entrega teve revisão (e de quem).
- **Reprovar entrega** (o botão do **X**, ao lado de **Aprovar entrega**; o nome aparece ao passar o mouse) devolve a tarefa ao responsável. Escreva o **motivo** (obrigatório); com **outro impedimento** você soma itens (cada um vira R1, R2… para o responsável responder), e em cada um o **onde** é opcional. Não precisa dar prova nem arquivo:linha. Vale também com o limite de revisões automáticas atingido. Se a entrega mudou desde que você abriu o painel, ou a revisão automática ainda está rodando, a tela explica e o card é relido; enviar de novo o mesmo texto não reprova duas vezes.

### Delegar revisão (manual)

Na seção **Revisão**, escolha **Quem revisa** e clique em **Delegar revisão** (ou **Delegar nova revisão**). O revisor responde com APROVADO ou REPROVADO na primeira linha.

Quando a revisão automática para (o item **parada** em **Inbox**), o mesmo pedido sai da caixa, sem abrir o cartão: o link **Delegar revisão** no item abre o seletor com os mesmos funcionários do cartão (o responsável da tarefa não entra), e o botão **Delegar revisão** dentro do seletor faz o pedido. Cada caso tem o seu botão: revisão parada → **Revisar** (abre o cartão) e **Delegar revisão** (pede ali mesmo); ajuste que não chegou ao funcionário → **Reenviar ajuste**, sem atalho de revisão. Se já há uma revisão pedida e sem resposta, o cartão não deixa escolher outro revisor, e a caixa também não mostra o atalho; uma revisão substituída por uma entrega nova não conta como pedida.

- **Aprovado só com a revisão inteira verde.** A Revisão tem três etapas, nesta ordem: as **provas** do Club (tsc e testes relacionados), o **revisor** e, no projeto com conclusão por IA, a **mescla automática** (testes sobre o projeto principal). O card só está **aprovado** quando todas passaram; antes disso está **em revisão, na etapa** em que parou (o servidor expõe a etapa e o resultado de cada uma em eviewStage). Em projeto sem mescla automática, aprovado = provas + revisor. Se a mescla falha por culpa do card, a aprovação do revisor fica gravada, mas **superada** por aquela entrega (o histórico diz que o revisor tinha aprovado) e o card deixa de contar como aprovado. A entrega seguinte que **só resolve o conflito** (junta o principal no branch do card, ou refaz sobre ele) volta direto à mescla automática, com a decisão de antes (a aprovação do revisor, ou o trade-off que quem pediu aceitou no limite de revisões): sem nova revisão e sem nova decisão de limite, e as rodadas de revisão não mudam. O histórico diz "conflito resolvido em <commit>, mescla retomada com a aprovação de <data>". O Club confere pelo diff do card contra o principal: igual ao já aprovado, fora dos arquivos em conflito. Se a entrega traz mudança de código além do conflito (ou o git não deixa conferir), vale o caminho de sempre (nova revisão; no limite, quem pediu decide) e o histórico diz que houve mudança além da resolução do conflito.
- Aprovada: vai para **Finalizado**. Se o código ainda está numa worktree sem mesclar, fica em **Revisão** ("aprovada; falta mesclar a worktree"); com a cópia própria do card, a junção roda quando você usa **Aprovar entrega** (ou sozinha, se a política escolheu a conclusão por IA).
- Reprovada: os ajustes voltam para quem fez, e a tarefa volta para **Fazendo**. Se ele estiver ocupado, o ajuste fica guardado e a tarefa segue em **Revisão**.
- **Aprovada por você depois de uma reprovação**: se a tarefa ficou reprovada (por exemplo, no limite de revisões) e você usa **Aprovar entrega**, o selo do cartão e a linha de resumo de **Código, revisão e deploy** passam a dizer **Aprovada por você**, no lugar de **Reprovada por <revisor>**. A reprovação continua no histórico da tarefa; se o revisor reprovar de novo depois da sua aprovação, volta a valer a dele.
- O revisor não muda o código: só revisa.

#### Como a reprovação chega (itens numerados)

- **Itens numerados**: o revisor que reprova lista cada bloqueador (🔴) numa linha própria, com id fixo (**R1**, **R2**…), o `arquivo:linha`, o problema e **como provar** que foi corrigido. Quem fez a tarefa recebe esses itens no topo do ajuste, como lista para conferir, e o texto do revisor vem depois. Nenhum 🔴 é cortado do texto do revisor; só trecho sem 🔴 sai se o texto for grande, e o aviso diz quanto. Na lista guardada no card, cada campo do item é resumido (arquivo até 200 caracteres; problema e prova até 600), sem aviso.
- **Base do 🔴**: cada linha do bloco traz, no 5º campo, em que o 🔴 se apoia: **item N** do critério de pronto da tarefa, **bug**, **regressão**, **segurança** ou **conferência do dono**. 🔴 com base inválida (item que o critério não tem, ou item N em tarefa sem critério de pronto) é **rebaixado a 🟡** pelo Club: vira observação, não reprova nem volta ao funcionário como pendência (o ajuste só o cita). Se **nenhum** 🔴 do bloco trouxer o campo de base (formato antigo), o Club trata como a falha de **Sem o bloco**: pede a revisão de novo uma vez; se a segunda resposta (a do re-pedido por esse motivo) também vier sem base, rebaixa, aprova a entrega, anota na história quais itens foram rebaixados e avisa quem pediu a tarefa. Reprovações gravadas antes do campo existir continuam sendo lidas normalmente.
- **Conferência do dono**: quando a prova depende de algo que nenhum agente tem (seu login, deploy, produção, aparelho físico), o revisor marca a base **conferência do dono**. Ela **não reprova**: sem outro 🔴 válido, a entrega é aprovada e o que conferir fica gravado na tarefa (`ownerChecks`, com o texto do que conferir) para você ver depois. Com outro 🔴 válido, a tarefa volta ao funcionário só por ele; a conferência do dono vai citada, sem ser dele, e já fica gravada na tarefa: a revisão seguinte pode aprovar sem repeti-la, e a pendência continua lá (acumula entre as rodadas, sem duplicar o mesmo item). **Na tela:** no painel do card aprovado (em Revisão ou Concluído) aparece o bloco **Para você conferir**, com o texto de cada item e como conferir; marque a caixa de cada item que você verificou (a marca fica gravada, e desmarcar reabre o item). No quadro, o card com item pendente leva um selo discreto com o ícone de conferido e a contagem de itens que faltam; ele some quando todos estão marcados. Marcar **não move o card** e não trava a conclusão. Se algo **não bateu**, o botão de desfazer do bloco leva o card de volta para A fazer (de Revisão, o Club pergunta o motivo antes). Só você, pela tela, marca (um funcionário ou agent recebe 403).
- **Da 3ª revisão em diante, só o item aberto reprova**: depois de duas reprovações, o 🔴 com **id novo** (que a reprovação anterior não tinha) é rebaixado a 🟡 pelo Club e **não reprova**; ele vira um **follow-up** para quem pediu o card decidir (você, se o card é seu). Seguem reprovando o item que já estava aberto, o item do critério de pronto, a segurança e a premissa que falta. O revisor recebe esse aviso no pedido de revisão. Assim a revisão não devolve o card a cada rodada com um problema novo até bater o limite.
- **O ajuste abre em conversa nova**: a reprovação não volta para a conversa que fez a entrega (que acumula contexto e tende a repetir a abordagem que falhou). O Club abre uma conversa **nova**, no mesmo motor (Claude ou Codex) e na pasta do card, com o pedido completo (título, descrição, meta e critério), as reprovações anteriores com o que o funcionário respondeu a cada uma, o relatório da entrega reprovada, o que quem pediu e você disseram depois do pedido, a branch, a pasta e o commit da entrega, e a reprovação desta rodada inteira no fim (inclusive a exigência de premissa a partir da 3ª). A conversa anterior só é encerrada: continua na lista de conversas da tarefa e nada é apagado. O histórico do card registra a troca.
- **Quando a conversa antiga continua**: se ela tem algo vivo, o ajuste vai para ela, como antes. É o caso de turno em andamento, agente ou comando rodando em segundo plano, dúvida sem resposta, contestação aberta e resposta guardada a um cartão pendente (o histórico do card diz o motivo). Ficha em modo **plano** também fica na antiga, porque a conversa nova abriria sem poder editar. Alteração ainda sem commit **não** conta como estado vivo: a pasta do card é a mesma. Se a conversa nova não abrir (limite de consumo, por exemplo), o ajuste vai para a antiga, com uma nota no histórico. Seguem como antes: o ajuste da mescla automática, o ajuste guardado enquanto o funcionário estava em outra tarefa e as mensagens que você escreve no chat da tarefa.
- **Ajuste guardado e devolução da mescla**: o ajuste de uma reprovação que ficou guardado (o funcionário em outra tarefa, ou o projeto pausado) abre a conversa nova do mesmo jeito quando chega a vez dele, e a devolução da mescla automática (conflito ou teste vermelho) também, com o aviso de que a mescla falhou no lugar do de reprovação. Só vale para o ajuste sozinho: se junto dele estiver a resposta de uma dúvida, o aviso de outro funcionário ou outro ajuste, tudo vai para a conversa anterior, como antes.
- **🔴 só com prova**: o pedido de revisão (nos dois motores) orienta que um 🔴 traga o **comando executado e a saída** que mostra a falha, ou o **item do critério de pronto** (ou o trecho do guia) que não foi cumprido, citando o trecho. Achado só de leitura ou suposição, sem execução nem item do critério, vale no máximo 🟡 e não reprova. É um pedido ao revisor, não um filtro do Club: o Club não confere a prova.
- **A regra de um 🔴 vira teste**: o ajuste da reprovação orienta quem fez a tarefa a transformar a regra que pode se repetir em **teste, lint ou checagem** dentro do próprio ajuste. Só vira linha em **Lições da revisão** do `SPEC.md` a regra que exige julgamento e não dá para checar, e aí com um exemplo da falha (máximo de 15 lições, como antes).
- **Resposta item a item**: o Club pede que, ao terminar, o funcionário responda uma linha por item (`R1: feito — onde e a prova`, `R1: não feito — por quê` ou, se a prova só o dono consegue dar, `R1: prova inviável — por quê`; veja **Contestação**), sem pular nenhum. O Club guarda essa resposta na tarefa para a próxima revisão e avisa o revisor de qual item ficou sem citação. Sem a lista (veja **Sem o bloco**), a linha começa pelo `arquivo:linha` do 🔴 em vez do id.
- **Dúvida sobre um item**: se um item é ambíguo ou contradiz o pedido, o funcionário não o implementa; faz o que não depende dele e termina com `DÚVIDA: R2 — …`. Essa dúvida vai ao **revisor que reprovou**, e só ele responde (mantém o item ou o reformula; se a decisão é sua, ele pode passá-la a você); ela não vai a quem pediu a tarefa. Só vai ao revisor se a dúvida **começa** pelo id do item (sem a lista, pelo 🔴) e acontece no turno de ajuste, antes da resposta; se o revisor é quem pediu a tarefa, a dúvida já ia a ele.
- **Revisor que roda no Codex e cai**: se a conversa dele no Codex cai e a retomada automática se esgota, a dúvida (ou o pedido de revisão) passa **na hora, uma vez só**, para o **mesmo revisor no Claude**: mesma ficha, só leitura, a mesma dúvida e o mesmo commit da entrega. O cartão registra o motor e o motivo no histórico ("passada a … no Claude"). A conversa antiga não responde mais (a resposta dela é recusada) e, se o servidor reiniciar no meio, nada se repete. Se o Claude também não abre, o caso segue o prazo abaixo.
- **Revisor sem resposta no prazo**: passados 30 minutos sem resposta à dúvida (ou sem veredito, depois do novo pedido), o aviso vai a **quem pediu a tarefa**, não direto a você. Ele só **encaminha**: devolve ao mesmo revisor (conversa nova, prazo recomeça), pede a outro revisor ou passa a você, com a ferramenta `tarefa_encaminhar_revisor` (ou o curl do aviso). Ele **não** responde a dúvida, não aprova e não tira o 🔴: a reprovação vale até um veredito válido do revisor. Sem encaminhar em 30 minutos, vai para você (dúvida **aguardando você**, ou item **parada** na revisão). Se a tarefa foi pedida por você, ou por quem é o responsável ou o revisor, ou o gestor já encaminhou 2 vezes, vai direto a você.
- **Rodada seguinte**: na nova revisão, o Club entrega ao revisor os itens anteriores e a resposta do funcionário, e **pede que ele confira esses primeiro** (`R1: RESOLVIDO` ou `NÃO RESOLVIDO`). O Club pede também que item não resolvido volte com o **mesmo id** e que os novos sigam a numeração (se um id já usado e fechado reaparecer, o Club só anota um aviso). A regra de item **novo** é um **pedido ao revisor**, não um filtro do Club: ele deve reprovar por item novo só se for bug, regressão, falha de segurança ou critério de aceite descumprido, e tratar preferência nova (estilo, outro jeito de fazer) como follow-up. O Club não recusa nem separa os 🔴 por tipo.
- **Segunda reprovação seguida: atacar a premissa**: a 1ª reprovação do card segue como sempre. A partir da **2ª reprovação seguida**, o ajuste que volta ao funcionário exige, **antes de qualquer novo ajuste**, escrever em **uma frase a premissa** que as tentativas anteriores assumiram e **testá-la** com uma observação que daria outro resultado se ela fosse falsa (rodar um comando, ler o código, reproduzir o erro). Na resposta, a primeira linha é `PREMISSA: <a frase> — observação: <o que fez e o que viu>`. O Club **não tenta saber se é a "mesma falha"** (o 🔴 não traz o item do critério): vale para toda 2ª reprovação seguida e as seguintes. Na nova revisão (a **3ª rodada** em diante), o revisor recebe o aviso de que a linha veio ou não, e a rubrica manda **reprovar com 🔴 a entrega sem a premissa escrita e testada**. Vale para Claude e Codex e para todos os projetos. Não muda o limite de revisões, o impasse nem a contagem de rodadas.
- **Sem o bloco**: REPROVADO sem a lista, ou com ela fora do formato, **não vale como reprovação**: nada vai a quem fez a tarefa e nenhuma rodada é contada. O Club pede a revisão de novo, **uma vez por entrega**, numa **conversa nova** do revisor (com o pedido completo, o motivo no topo e o formato exigido); a conversa antiga deixa de valer, e o que ela disser depois é ignorado. Se a nova também vier sem a lista, ou não abrir, o card fica em **Revisão**, aparece como **parada** (**Delegar revisão**) e quem pediu a tarefa recebe um aviso. Vale para qualquer revisor que responde por conversa (outra IA ou gestor). A reprovação que **você** faz na tela é uma mensagem na conversa da tarefa e não passa por essa regra. O revisor que não consegue revisar (sem contexto) deve escrever **SEM CONTEXTO** na primeira linha, em vez de reprovar: cai no caso "revisão sem veredito" da tabela de paradas.
- **Revisor que não achou o código**: se o revisor não consegue ler a entrega (a referência citada não existe, o caminho não abre, o diff vem vazio), ele escreve **SEM ENTREGA** na primeira linha em vez de reprovar. É **falha do Claudio's Club, não de quem fez a tarefa**: não vira reprovação, não conta rodada nem contestação. Na 1ª vez o Club refaz a referência e repete o pedido; na 2ª o card fica em **Revisão**, aparece como **parada** com a frase "sem revisão por falha do Claudio's Club: o revisor não achou o código da entrega", e quem pediu a tarefa escolhe entre **Delegar revisão** e conferir o código. A conversa de revisão lê a cópia do card só para **ler**: ela não edita arquivo, e o terminal dela não tem os comandos que escrevem (apagar, copiar, mover, `Set-Content`, `git checkout` e parecidos).
- O card guarda as últimas **10** reprovações.

### Revisão automática

- Com **Revisão automática** marcada na tarefa, ao entregar, o revisor escolhido revisa sozinho, com o mesmo veredito. Para todas as tarefas do projeto de uma vez, use o revisor padrão do quadro (abaixo).
- O Club faz no máximo **3** revisões automáticas por tarefa (o cartão mostra `n/3`). Depois disso, o que sobrar fica com você, anotado no histórico.
- Levar o cartão de **Revisão** para **A fazer** (arrastando ou pelo seletor **mover: A fazer** do detalhe) abre o pedido **Voltar para A fazer**, com o campo **O que ajustar (opcional)** (até 1000 caracteres). **Voltar para A fazer** move o cartão com o motivo; **Voltar**, o **Esc** ou um clique fora fecham o pedido e o cartão fica em **Revisão**. A volta reabre o trabalho: o responsável retoma **a mesma conversa** e recebe o motivo (se você der um), os 🔴 ainda abertos da última reprovação, o que segurava o cartão e o aviso de que o código da entrega já está na branch do cartão (continuar, não refazer). Se o cartão estava no limite de **3**, o pedido avisa que a volta **reabre o cartão com mais uma revisão automática**: as rodadas voltam a **2**, a próxima entrega tem uma revisão automática, e a volta conta como reabertura do limite.
- Precisa de outro funcionário no projeto. Se quem pediu a tarefa é o revisor, ele recebe só o resultado.
- Quando um funcionário passa várias tarefas a outros, ele só é avisado das aprovadas quando todas as tarefas que ele pediu fecharem: aí recebe uma única mensagem com a lista. O quadro mostra cada aprovação normalmente.
- Reprovação, limite de revisões, bloqueio e falha avisam na hora.

### Revisor padrão do quadro

Cada projeto tem, no cabeçalho do quadro de tarefas, o botão de ajustes (ícone de controles, **Ajustes do quadro**) que abre um diálogo (Esc ou × fecha). A primeira linha do diálogo diz se a **Revisão automática do quadro** está ligada e quem revisa. Nele: o botão **Ligada/Desligada** e **Responsável pela revisão**, um funcionário do projeto. Ao ligar, vale o último responsável gravado (ou o primeiro da lista, se ele saiu do projeto). A escolha fica no próprio projeto e vale para as tarefas que chegarem em **Revisão** depois.

Quem revisa cada tarefa em **Revisão**:

1. O revisor apontado na tarefa (**Revisão automática** + **Quem revisa** no formulário ou no detalhe). Esse tem prioridade sobre o quadro.
2. Senão, com o quadro ligado, o responsável do quadro revisa o que **outro** funcionário fez.
3. Se o responsável do quadro foi quem fez a tarefa, ela fica com você: o cartão ganha o selo amarelo **Você aprova ou reprova** e o detalhe explica o porquê. Aprove com **Aprovar entrega**; para reprovar, use o botão **Reprovar entrega** (o **X**) e diga o motivo (a tarefa volta para **Fazendo**).
4. Com o quadro desligado e sem revisor na tarefa, nada muda: ninguém revisa sozinho, e você decide (ou usa **Delegar revisão**).

O limite de **3** revisões automáticas por tarefa vale também aqui; passando dele, o que sobrar fica com você (mesmo selo).

#### Concluir sozinho quando o revisor aprovar

Logo abaixo do revisor, no mesmo painel, a linha **Concluir sozinho quando o revisor aprovar** é o portão **conclusão** da **política de fluxo** do projeto (a mesma do **Quem publica** da página de versões; fica gravada fora do projeto, onde o agente não grava, e só muda por esta tela).

- **Ligada**: aprovada pelo revisor, a tarefa vai para **Finalizado** e a worktree é mesclada no projeto principal **sem o seu clique**. Sem isto, todo aprovado com worktree fica em **Revisão** com "falta mesclar".
- **Principal com mudança sem commit**: a mescla só espera quando o projeto principal tem sujo (alterado, no índice ou arquivo novo) **num arquivo que ela altera**. O resto que estiver sujo (docs de outros cartões, edições suas) fica como está e não trava nada. Com colisão, o cartão fica em **Revisão** com "junção em espera", listando só os arquivos que colidem e o cartão aberto dono de cada um; quando você commita ou guarda, a mescla segue sozinha, sem limite de tentativas. Conflito e teste vermelho continuam devolvendo o cartão ao responsável.
- **Teste instável**: antes de devolver por teste vermelho, a mescla repete uma vez só os arquivos que falharam. Passou na repetição: o cartão vai a **Finalizado** com a nota "teste instável: …" e o teste entra na lista de instáveis do projeto (veja **Cada card na sua cópia**). Falhou de novo, ou sem lista de arquivos na saída: devolve como antes.
- **Aprovado antes de ligar**: ao ligar esta opção (e quando o Club inicia), os cartões que já estavam aprovados esperando "falta mesclar" entram na mescla automática, uma vez, com os testes de sempre.
- **Desligada**: o revisor continua revisando, mas a tarefa aprovada espera a sua aprovação. Nada é concluído nem mesclado sem você.
- **Ao ligar a revisão automática ou escolher o revisor**, a linha vem **ligada por padrão**, mas só se você ainda não tinha escolhido: uma escolha sua já gravada (inclusive desligada) nunca é sobrescrita. Se a gravação falhar, o revisor fica gravado e a linha mostra o erro e o valor real.
- **Valor padrão do projeto**: enquanto você não escolhe, a linha aparece **desligada** e avisa "você ainda não escolheu", porque nesse estado o Club não mescla sozinho. Um clique em **Ligada** grava a sua escolha e liga de fato; escolher aqui passa a valer como decisão sua.
- **Sem revisor** (revisão do quadro desligada e nenhum revisor apontado na tarefa), nada conclui sozinho: a tarefa espera você, mesmo com a linha ligada.
- Os **presets** (Manual, Supervisionado, Automático) e os portões de **plano** e **commit** ainda não têm tela própria; o commit automático é o botão do mesmo painel.

### Card registrado automaticamente

Quando um funcionário altera código do projeto numa conversa que não é de nenhuma tarefa, o Club cria sozinho um card para registrar o trabalho:

- Nasce em **Fazendo**, ligado à conversa, e vai para **Revisão** quando o turno termina. O cartão leva o selo discreto **Registrado automaticamente**.
- O detalhe mostra **Arquivos alterados nesta conversa (n)**, na ordem em que foram editados, sem o que fica em `.myco/` nem o que está fora do projeto. A lista para em 300 arquivos.
- A revisão segue a regra acima (revisor do quadro, ou você).
- **Só alteração de código é detectada**: o Club vê as edições feitas pelas ferramentas de edição do funcionário. O que mudou só pelo terminal (`sed`, `node -e`, scripts) não gera card nem entra na lista.

### Follow-up de revisão

Quando o revisor aprova e ainda vê uma melhoria (uma limpeza, um risco menor, uma ideia que merece outra tarefa), ele registra um **follow-up** na tarefa. É só um registro: **nada vira card sozinho**.

- **Quando o revisor usa**: só para melhoria **posterior**, que não invalida a aprovação. Falha que invalida a aprovação (bug, regressão, critério não cumprido) continua sendo **reprovar**, não follow-up.
- **Quem decide**: o gestor que pediu a tarefa, pela conversa dele, ou você, pela tela. O follow-up vai para você quando foi você quem pediu a tarefa, quando o gestor saiu do projeto ou quando o aviso a ele não chegou em 30 minutos. O autor não decide o próprio follow-up. Pela tela você decide também o que está com o gestor (o servidor aceita os dois); vale quem decidir primeiro, e o outro recebe o aviso de que já foi decidido.
- **Na conversa**: quando foi você quem pediu a tarefa e ela tem conversa, o follow-up aparece como **balão na conversa de trabalho da tarefa**, depois da última mensagem. Só você o vê: não é mensagem da conversa e o funcionário nunca o lê. O balão traz o que importa para decidir:
  - o selo **Vale fazer** ou **Opcional** (o "vale fazer" vem antes);
  - o título em linguagem simples e **Se não fizer:** (o que acontece sem o ajuste);
  - o **tamanho** (pequeno, médio ou grande) e **quem faria**;
  - o **Critério de pronto sugerido** pelo revisor (um item por linha), quando ele mandou um; o mesmo bloco aparece no item da caixa e no detalhe da tarefa;
  - **Detalhes técnicos**, fechado: o achado e o plano do revisor.
- **Na caixa**: o item **follow-up** mostra a recomendação e **abre essa conversa** ao clicar. Follow-up de tarefa que um gestor pediu, ou de tarefa sem conversa, abre o card.
- **No quadro**: o cartão não mostra o texto do follow-up, só um selo: **N follow-ups, M vale fazer** (sem nenhum "vale fazer", **N follow-ups abertos**; amarelo quando algum espera você). Enquanto houver follow-up aberto, o selo **Aprovada** do cartão não aparece, porque a tarefa não está toda resolvida; quando todos forem decididos, ele volta. O detalhe da tarefa traz o resumo no topo e o botão **Abrir conversa**, que leva ao balão (sem conversa, o detalhe mostra o follow-up e as saídas ali mesmo).
- **Follow-up antigo**, sem os campos acima (título, recomendação, "se não fizer", tamanho), aparece com o texto, como antes. Um e outro seguem a mesma regra para as saídas: no detalhe, enquanto estiver aberto e não esperar na conversa, você vê **Criar card** e **Descartar** (ou **Revisar** e **Concluir**), mesmo que esteja com o gestor (a nota diz quem pediu a tarefa).
- **Critério de pronto**: o revisor manda junto o critério que sugere (itens numerados e checáveis; o que depende de você, como login ou deploy, vem marcado **Conferência do dono**). O card criado herda esse critério, e você o confere e ajusta antes de criar o card (veja **Criar card**, abaixo). Se ficar sem critério (o follow-up não trouxe um, como os antigos, ou você o apagou no formulário), o card **começa pelo plano**: vai para **Planejando**, o funcionário propõe o critério no plano e, ao aprovar o plano, o critério vira o do card (veja **Card sem critério de pronto**, em **Plano primeiro**). Card antigo que ficou em **Aguardar** por falta de critério segue o mesmo caminho quando você o move para **A fazer**.
- **No detalhe da tarefa**, cada follow-up traz quem achou (ou **revisão**, se a ficha dele saiu do projeto; a caixa chama do mesmo jeito), quando, com quem está (ou quem decidiu e quando) e o selo **Aberto**, **Virou card** ou **Descartado**. O follow-up **aberto** (que ainda espera decisão) aparece com **texto e borda azuis**; os já decididos ficam neutros. Depois de decidido, o follow-up que tem os campos acima continua mostrando o selo da recomendação, o título e o **Se não fizer:**, e não só o texto. Cada decisão também entra no **Histórico** da tarefa.

Em cada follow-up aberto (no balão, na caixa ou no detalhe) há duas saídas:

- **Criar card**: são dois toques. O primeiro abre o formulário, com **Responsável**, **Título**, **Descrição** e **Critério de pronto** já preenchidos e editáveis (o responsável é o que o revisor sugeriu; a descrição é o achado inteiro; o critério é o que o revisor sugeriu); o segundo, em **Criar card** dentro dele, confirma. O texto que estiver em **Critério de pronto** na hora de confirmar é o do card: deixado como veio, vale o sugerido; editado, vale o seu; apagado, o card fica sem critério. Com o campo vazio, ele começa pelo plano (o funcionário propõe o critério e você aprova junto com o plano). O card nasce em **Aguardar**: você manda começar depois, no quadro. O follow-up passa a mostrar um link para ele.
- **Descartar**: não vira card. Escolha o motivo: **Não vale o custo**, **Já resolvido**, **Fora do escopo** ou **Outro motivo** (texto livre, uma linha). O motivo aparece no follow-up.

Quando a tarefa de origem já está **Finalizado** (a aprovação costuma fechá-la), o balão e o item da caixa mostram o selo **Finalizado**, e as saídas passam a ser:

- **Revisar**: cria o card de ajuste para o responsável da tarefa (o mesmo formulário do **Criar card**).
- **Concluir**: encerra o follow-up sem card, na hora; ele some da caixa. Fica no histórico como "concluído sem ajuste".

**Criar card**, **Revisar** e **Descartar** pedem confirmação; **Concluir** age na hora. **Decidido não se reabre**: quem tentar decidir de novo (você pela tela e o gestor pela conversa, por exemplo) recebe o aviso de que já foi decidido. Depois de decidir, a tela diz o que foi feito (por exemplo, "Card t-… criado em Aguardar"), porque o balão e o item da caixa somem.

As saídas só ligam depois que a tarefa de origem é lida (ela diz se está **Finalizado** e traz o achado inteiro): até lá a tela mostra **Lendo a tarefa de origem**. Se a leitura falha, as saídas continuam desligadas e a tela tenta de novo a cada 20 segundos.

#### Pela API (follow-up)

`POST .../tasks/<id da tarefa>/followup` com `x-myco: 1`, `x-myco-token` e um JSON com `text` (o achado e o plano técnico, até 4000 caracteres), `idempotencyKey` (uma chave única por follow-up, 8 a 100 caracteres), `recommendation` (`worth`, vale fazer, ou `optional`), `title` (uma linha em linguagem leiga), `impact` (o que acontece com o usuário se não for feito, até 400 caracteres), `size` (`small`, `medium` ou `large`), `staffId` (quem faria) e `acceptance` (o critério sugerido, até 2000 caracteres, com quebras de linha).

Regras do critério: (a) itens numerados e checáveis, cada um com a prova que quem faz consegue rodar; (b) proporcional ao risco (ajuste pequeno cabe em uma linha); (c) sem pedir tsc nem testes que o Club já anexa à entrega; (d) item que depende do dono (login, deploy, produção, conta real) marcado como "Conferência do dono". Sem `acceptance`, o card nasce sem critério e começa pelo plano.

Se a resposta não chegar, repita com a mesma chave e o mesmo conteúdo (não duplica; a mesma chave com outro conteúdo é 409). Quem revisou a tarefa ou é o responsável por ela registra (403 nas outras), mesmo sem equipe.

### Card sem código

Card é para trabalho de código. Se o funcionário **termina o turno sem editar nenhum arquivo** (e sem ter pedido subtarefa), o card **não vai para revisão**: fica em **Fazendo**, com o selo **Sem código**, e deixa de ocupar o funcionário (a fila dele anda).

- **Quem decide**: quem pediu o card. O gestor, pela conversa dele; ou você, quando foi você quem pediu (também quando o gestor saiu do projeto ou o aviso a ele não chegou em 30 minutos). Com você, o selo fica amarelo.
- **No detalhe**: o bloco **Terminou sem editar código** mostra o que o funcionário disse ao terminar (a análise ou a resposta costuma estar aí) e, quando é com você, **Concluir sem código** (pede o motivo), **Cancelar** (abre o diálogo de cancelar, com o motivo) e **Devolver ao responsável**.
- **Na caixa** (rótulo **parada**): a frase diz que o card terminou sem editar código, **ver o que ele disse** abre o resumo, e os botões são **Concluir sem código** (pede o motivo), **Cancelar** (pede o motivo) e **Devolver ao responsável**.
- **Devolver ao responsável** manda uma mensagem na conversa de trabalho dele: o card sai de "sem código" e ele volta a trabalhar. Se a conversa não existe mais, o aviso diz para cancelar o card. Se a mensagem ficou guardada (o funcionário está ocupado em outra tarefa e a recebe quando terminar), a tela avisa em texto comum, sem ser erro: não mande de novo.
- No diálogo de **Cancelar**, o card sem código diz que o turno já terminou (não há o que interromper), em vez do aviso de tarefa em andamento.
- **Concluir sem código** (quando a resposta já resolve o pedido: a resposta era a entrega, o pedido já estava atendido, a premissa era falsa): leva o card a **Finalizado** como concluído, não como falha, com o motivo (até 500 caracteres) guardado como resolução, e libera quem espera por ele. Sem revisão, mescla nem commit. O gestor que pediu o card usa a rota `POST .../tasks/<id>/close-no-code` (corpo `{"reason": "..."}`) ou a ferramenta `tarefa_concluir_sem_codigo` do MCP `myco-tarefa`, e o aviso ao gestor traz essa saída como a primeira opção. Em projeto que reserva o "pronto" a você, o gestor recebe 403 e só você conclui. Você conclui pela tela (veja abaixo), que usa a mesma rota.
- **Concluir sem código pela tela**: no painel do card, o botão com o ícone de **✓** (nome **Concluir sem código** ao passar o mouse), ao lado de **Devolver ao responsável**, abre um diálogo que pede o **motivo** (obrigatório, até 500 caracteres; o servidor confere de novo). O botão é neutro, sem o vermelho de cancelar: concluir não é falha. Na **caixa**, o item **parada** traz o mesmo **Concluir sem código**, com o mesmo diálogo. Ele vale também quando o aviso está com o gestor (você pode decidir por ele). O card vai para **Finalizado**.
- **Em Finalizado**, o card concluído assim leva o selo cinza **Sem código** (passe o mouse para ler o motivo) e, no painel, o bloco **Concluído sem código** mostra quem decidiu (você ou o gestor), quando e o **motivo**, em texto comum. O cinza é de propósito: concluído não é erro nem espera, ao contrário do amarelo do card que ainda espera você.
- Mover o card de coluna também desfaz a marca.

#### Pela API (card sem código)

`POST .../tasks/<id da tarefa>/close-no-code` com `{"reason": "<por que a resposta já resolve, em uma frase>"}`: conclui como concluído (não como falha) e libera quem depende dele. `POST .../tasks/<id da tarefa>/review-anyway` com `{}`: manda revisar mesmo assim, se ela pode ter editado por um caminho que o Club não vê (script, shell).

### Contestando a revisão

Quando um card **reprovado** volta do funcionário **sem nenhuma edição** (ele discorda do 🔴 ou diz que a prova já existia), não é rodada nova: o card fica em **Fazendo** e quem espera é o **revisor**, não o funcionário.

- **No cartão**: selo com uma **ampulheta** e **Contestando**. Com o mouse (ou o foco do teclado) sobre o cartão, o rótulo vira o texto do estado: a reprovação contestada e quem confere.
- **No detalhe**: o bloco **Contestação da revisão** mostra o mesmo texto e, por item, o que o funcionário respondeu (e **mantido** ou **retirado**, quando o revisor já decidiu).
- **O revisor decide**: o revisor que reprovou recebe os itens da reprovação dele e a resposta do funcionário a cada um (sem refazer a revisão) e diz, item a item, **mantido** ou **retirado**. Retirou todos os 🔴: a aprovação segue. Manteve algum: o ajuste volta ao funcionário (se ele estiver ocupado, fica guardado e o card segue em **Revisão**). Item sem resposta não é retirado: o revisor é perguntado uma vez de novo.
- **Não conta no limite**: a contestação não é rodada de revisão nova, então não entra nas **3** revisões automáticas.
- **Segundo impasse** (o revisor mantém o item e o funcionário contesta de novo sem editar, ou o revisor não decide): o card vai para **Aguardar** com o selo **Impasse**, e o texto diz **quem decide**: quem pediu o card. Com você, o selo fica amarelo.
- **Prova inviável, impasse na primeira contestação**: se o funcionário responde `R1: prova inviável — …` (a prova que o revisor pede só o dono consegue dar) e reentrega sem editar, o revisor mantém ou retira o item como de costume. Retirou: a aprovação segue. **Manteve**: o card vai para **Aguardar** com o selo **Impasse** já na primeira contestação, sem esperar o segundo, e quem pediu o card decide como abaixo.
- **Quem pediu decide, sem esperar o dono**: o funcionário que pediu o card (o gestor) recebe o aviso com os dois lados e decide pela rota `POST .../tasks/<id>/impasse` (ou pela ferramenta `tarefa_decidir_impasse` do MCP `myco-tarefa`, no Claude), com o motivo. **O responsável tem razão** (`accept`): o card volta a **Revisão** marcado como aprovado e segue a aprovação de sempre (testes, mescla automática e a política de conclusão do projeto). **O revisor tem razão** (`return`): os itens em disputa vão ao funcionário como ajuste, numa rodada nova (o card volta a **Fazendo**). Outro funcionário, inclusive o responsável e o revisor, não decide (403), e um card que já saiu do impasse recusa a decisão (409). O histórico do card registra quem decidiu, a decisão e o motivo. Você continua podendo decidir pelo quadro (devolver o card ao funcionário ou dá-lo por pronto).
- Para perguntar ou pedir uma análise, converse com o funcionário em vez de criar um card.

## Dúvida do funcionário

Em tarefa pedida por um gestor, o funcionário que não consegue decidir sozinho escreve uma linha `DÚVIDA:` ou faz uma pergunta com opções. A tarefa não entrega enquanto a dúvida está aberta, e o cartão ganha o selo **Dúvida**:

| Selo | Com quem está |
| --- | --- |
| **Dúvida · aguardando {gestor}** (neutro) | Com quem pediu a tarefa. Ele responde pela própria conversa; você não precisa fazer nada. |
| **Dúvida · aguardando você** (amarelo) | É sua: o gestor passou a decisão para você, ou não respondeu a tempo (ver abaixo). |

### Responder pelo cartão

Abra o cartão da tarefa. O bloco **Dúvida do funcionário** (com borda amarela quando é com você) mostra a pergunta e como responder:

- **Dúvida escrita**: escreva no campo **Sua resposta** (até 2000 caracteres) e clique em **Responder**.
- **Dúvida por opções**: marque uma opção em cada pergunta (nas que dizem "Dá para marcar mais de uma opção", quantas quiser) e clique em **Responder**. O botão só liga com todas as perguntas respondidas. Se nenhuma opção serve, responda na conversa do funcionário.
- A resposta fecha a dúvida (o bloco passa a "Respondida por você") e chega ao funcionário na conversa da tarefa. Se ele estiver ocupado com outra tarefa, ela espera a vez dele, como um ajuste guardado.
- Se o gestor respondeu primeiro, o bloco mostra a resposta dele e o Club avisa que já foi respondida: ninguém responde duas vezes.
- Se **você** responde antes do gestor (dúvida ainda com ele ou já escalada), o Club avisa a conversa dele, com uma linha: "O usuário já respondeu à dúvida de {funcionário} na tarefa {título}: {resposta}. Não precisa responder." Assim ele não segue analisando uma dúvida fechada. O aviso **não acorda nem abre conversa**: entra no turno que ele já tem em andamento (Claude) ou na próxima mensagem dele (conversa parada ou fechada, e sempre no Codex). Vale também para a dúvida ao revisor. Se o aviso falhar, a sua resposta ao funcionário não é afetada. Se o Club reiniciar antes de ele escrever, o aviso se perde e ele só descobre ao tentar responder (a mensagem de que você já respondeu).
- Sem o navegador pareado, o botão não funciona e aparece o aviso de pareamento (ver 01).
- Só o bloco com o selo **aguardando você** tem o campo. Com o gestor, ele é só leitura.

### O funcionário não fica parado esperando você

Enquanto a dúvida está com você (**aguardando você**), o cartão mostra o que isso faz com a fila do funcionário:

| Aviso no cartão | O que significa |
| --- | --- |
| **Pausada, espera a sua resposta** (caixa pontilhada), com "{funcionário} seguiu para “{tarefa}”" | Nada foi editado ainda. A tarefa espera você sem prender o funcionário, e a próxima de **A fazer** dele começa. Se não há outra, o aviso diz que ele está sem outra tarefa. |
| **Ocupando {funcionário} até você responder** (caixa contínua), com "Já há edição nesta tarefa" | Ele já editou arquivo nesta tarefa e fica nela até você responder, para não largar no meio. |

- A regra vale só para dúvida **com você**. Dúvida com o gestor (selo neutro) segue ocupando o funcionário como antes.
- **Ter worktree não libera**: ter cópia própria (da ficha ou do card) não muda a regra. O que decide é ter ou não edição.
- **Só edição vista pelo Club conta**: o Club enxerga as ferramentas de edição do funcionário. Quem mudou arquivo só pelo terminal (`sed`, `node -e`, scripts) não aparece como edição, e a tarefa é tratada como "nada editado" e pausa.
- Se a sua resposta chega com o funcionário já em outra tarefa, ela fica guardada (selo de ajuste guardado) e vai antes da próxima da fila dele, quando ele ficar livre.
- O mesmo aviso aparece no topo do detalhe da tarefa, com o texto da regra ao passar o mouse.

## Subtarefas

Um funcionário que delega pela própria conversa (por exemplo, o orquestrador pedindo trabalho a outros) cria **subtarefas** do cartão em que está trabalhando.

- **Subtarefa** é a tarefa pedida pela conversa de trabalho de um cartão. Tarefa pedida de outra conversa, ou criada por você na tela, não é subtarefa. O Club grava o vínculo sozinho na criação, e ele não se edita.
- Enquanto houver subtarefa **aberta** (fora de **Finalizado** e **Cancelada**), o cartão **não vai para Revisão**: o fim de turno dele o deixa em **Fazendo**, aguardando, e ele **não ocupa a fila** do funcionário (a próxima de **A fazer** começa, como na dúvida com você). Subtarefa cancelada conta como fechada.
- Quando a última fecha, o resultado chega à conversa do cartão e, no fim de turno seguinte, ele vai para **Revisão**. Mensagem sua na conversa do cartão desfaz a espera: ele volta a trabalhar.

| Onde | O que aparece |
| --- | --- |
| **Cartão que aguarda** | Selo **Aguardando N subtarefas** (pontilhado, sem laranja) e, colada embaixo do cartão, uma bandeja com um link por subtarefa aberta e o status dela num selo, ligados ao cartão por uma linha em árvore. Cartão e bandeja são um bloco só: selecionar o cartão contorna os dois. |
| **Subtarefa** | Na bandeja colada embaixo do cartão, o link **Subtarefa de “Cartão”** com o status do cartão de origem. Uma subtarefa que também delegou mostra o cartão de origem e, depois, as próprias subtarefas. |
| **Detalhe** | No topo, um bloco com todas as subtarefas (as fechadas também), "2 de 3 abertas" e, se o cartão aguarda, a regra acima. Na subtarefa, o bloco **Subtarefa do card** com o link de origem. |

- Clicar num link abre o detalhe daquela tarefa, no mesmo painel (no celular, no lugar do detalhe atual).
- O selo **Aguardando** só aparece depois que o funcionário termina o turno com subtarefa aberta. Antes disso, o cartão segue em **Fazendo** e o detalhe só lista as subtarefas.
- Se o cartão de origem foi apagado, a subtarefa mostra só o código dele e "fora do quadro".

## A fila se recupera sozinha

A fila não precisa de você para andar. Quando uma entrega falha por um motivo passageiro (limite de consumo, envio que não chegou, conversa fechada), o Club tenta de novo sozinho, com espera crescente (1, 2, 4, 8 e depois 15 minutos, com uma pequena variação). Só chama você quando o motivo não passa sozinho ou quando o prazo abaixo estoura.

| O que travou | O que o Club faz sozinho | Quando chama você |
| --- | --- | --- |
| **Dúvida que não chegou ao gestor** | Tenta de novo no ritmo acima, sem contar como uma dúvida nova. | Em 30 minutos sem chegar, ou na hora se a falha não passa sozinha (por exemplo, a tarefa já teve 3 dúvidas): vira **aguardando você**. O Club segue tentando o gestor; quem responder primeiro fecha. |
| **Dúvida sem resposta do gestor** | Espera. | Passados 30 minutos: vira **aguardando você**. |
| **Dúvida ao revisor sem resposta** | Se a conversa dele no Codex caiu, passa ao mesmo revisor no Claude. Sem resposta em 30 minutos, vai a quem pediu a tarefa, que só encaminha (devolver, pedir a outro ou passar a você). | Sem encaminhamento em mais 30 minutos (ou se quem pediu é você, o responsável ou o revisor): vira **aguardando você**. |
| **Revisão automática que não começou** | Tenta começar de novo no ritmo acima. | Em 30 minutos sem começar: item **parada**. |
| **Revisão sem veredito**, ou revisor que parou | Pede a revisão de novo uma vez, depois de uns 10 minutos, em **conversa nova** do revisor com o pedido completo (a antiga deixa de valer). Revisor do Codex cuja conversa caiu passa antes ao mesmo revisor no Claude. | Se o revisor responde de novo sem veredito, ou 30 minutos depois do novo pedido: vai a quem pediu a tarefa, que só encaminha (devolver ao revisor, pedir a outro ou passar a você); sem encaminhamento em mais 30 minutos, ou se a tarefa é sua: item **parada**. |
| **REPROVADO sem a lista de bloqueadores** | Não vai ao executor nem conta rodada: a revisão é pedida de novo uma vez, em conversa nova (ver **Sem o bloco**). | Se repetir (ou a conversa nova não abrir): item **parada**, e quem pediu a tarefa é avisado. |
| **Ajuste guardado que não chega** | Não trava a fila: o funcionário segue com a próxima tarefa, e o ajuste é tentado de novo (a falha repetida entra uma vez só no histórico). | Depois de 5 falhas: item **parada**. |
| **Aviso ao gestor** (quando ele passou várias tarefas e espera todas fecharem) | Tarefa parada não segura o aviso. Ele sai no máximo 2 horas depois, e o que falhar no envio é reenviado. | Nunca. |
| **Conversa esperando o limite de consumo, e a leitura do limite falha** | Depois de 3 falhas seguidas, deixa de esperar e retoma. | Nunca. |

Tarefa **em Aguardar** nunca anda sozinha: se outra depende dela, o item pede que você decida.

### Motor secundário: ida e volta

Se o principal bate o limite e a ficha tem motor secundário, a tarefa segue nele (selo **no secundário** no cartão). Isso **não é definitivo**: quando o limite libera, a tarefa volta ao motor principal, em conversa nova, **na próxima retomada** do trabalho dela. O limite liberar não move nada por si: a volta vem com a vez dela na fila, o reinício do servidor, uma conversa que parou ou a reprovação feita pelo revisor automático (esses quatro sem ação sua), ou com uma ação sua que retoma o trabalho (o ajuste que você manda na conversa para reprovar, a resposta a uma dúvida).

- O selo **no secundário** some e, enquanto a tarefa está aberta, o cartão mostra **voltou ao principal: {motor}**.
- O detalhe escreve a volta (**Voltou ao {motor} em {data e hora}…**), e o **Histórico** guarda a nota "motor principal liberado: voltou ao {motor} em conversa nova, com o resumo da anterior".
- Se a conversa nova não abrir, a tarefa segue no secundário (o selo continua) e o histórico diz o motivo.

**Quando é a ficha que troca de motor** (o dono muda Codex ↔ Claude com a tarefa aberta e a conversa de trabalho dela é do motor antigo): o Club não retoma a conversa antiga. A retomada abre uma **conversa nova no motor atual**, com o contexto do card, e o **Histórico** guarda a nota "a ficha trocou de motor ({antigo} → {novo}): a sessão {id} não foi retomada; aberta {id novo}, com o contexto do card". Vale para o card comum e aberto, sem turno em andamento; a conversa avulsa não entra (ela segue numa conversa nova pelo aviso **Conversa em outro motor**). Se o turno terminar em erro (inclusive o de login) com a conversa ainda de outro motor, o aviso vai a quem pediu a tarefa (o gestor) e não manda retomar por mensagem: orienta pedir ao dono para **mover a tarefa para "A fazer"** no quadro, o que abre conversa nova no motor atual.

Regras da troca e da volta: `06-consumo-e-motores.md`.

### O que aparece em "Inbox"

Cada item abre o cartão da tarefa e traz a ação. Sem **×**: o item some sozinho quando o problema acaba (o aviso de commit tem o botão **Ignorar**).

| Rótulo | O que quer dizer | Ação |
| --- | --- | --- |
| **dúvida** | A dúvida de uma tarefa está **aguardando você**. Mostra a tarefa e a primeira pergunta. | **Responder**: abre o cartão, onde se responde. |
| **parada** | A revisão não começou ou ficou sem veredito, ou o ajuste não chegou ao funcionário. | **Revisar** (abre o cartão: aprove com **Aprovar entrega**, ou mande o ajuste na conversa para reprovar), **Delegar revisão** (no item de revisão parada: abre ali mesmo o seletor **Quem revisa**, com os mesmos funcionários do cartão, e **Delegar revisão** pede a revisão sem abrir o cartão; o item some quando o pedido sai, e a caixa diz a quem foi) ou **Reenviar ajuste** (age na hora, sem abrir o cartão: zera as falhas e tenta de novo; o item some se o ajuste chegou). |
| **sobras** / **falhou** (commit automático) | O commit automático da tarefa deixou arquivos de fora e nenhum card aberto mexe neles (**sobras**, selo **pede ação**), ou o git falhou (**falhou**). Detalhes em **Commit automático** → **Avisos de commit na caixa**. | **Revisar sobras** ou **Ignorar** (sobras); **Abrir card** ou **Ignorar** (falhou). |
| **bloqueada** | Uma tarefa espera outra que não anda. | Se a outra se recupera sozinha, nada a fazer. Se só você resolve, o link abre o cartão da tarefa que segura: **Responder** (dúvida com você), **Revisar**, **Ver ajuste** (o reenvio é no item **parada** dela) ou **Decidir** (a que segura está em **Aguardar**, no limite de revisões automáticas ou sem responsável). Se ela foi cancelada: **Liberar**, **Cancelar junto** ou **Continuar esperando** (some por 7 dias). |
| **não começou** | Cartão em **A fazer** parado há mais de 2 dias, fora da fila e sem bloqueio. | **Começar** ou **Cancelar**. |
| **parada** (sem código) | O card terminou o turno sem editar código e a decisão é sua (veja **Card sem código**). Mostra a tarefa; **ver o que ele disse** abre o resumo do funcionário. | **Concluir sem código** (pede o motivo; a resposta já resolve), **Cancelar** (pede o motivo) ou **Devolver ao responsável** (age na hora). |
| **follow-up** | O revisor aprovou e deixou uma melhoria para depois, e a decisão é sua (veja **Follow-up de revisão**). Mostra o selo **Vale fazer** ou **Opcional** (e **Finalizado**, se a tarefa já fechou) e o título; um clique no item abre a conversa de trabalho da tarefa, onde está o balão. Follow-up antigo mostra a primeira linha do texto, e **ver o texto inteiro** abre o resto (até 600 caracteres). | **Abrir card**, **Criar card** e **Descartar** (decide na hora, sem abrir o cartão) ou, com a tarefa Finalizada, **Revisar** e **Concluir**. |

Clicar no item abre o quadro de tarefas do projeto já no cartão; o **follow-up** abre a conversa de trabalho da tarefa (sem conversa, o cartão). Com **avisar no sistema** ligado, cada item novo também vira uma notificação.

## Testes, mesclar e deploy

- **Rodar testes**: aparece se o projeto tem comando de teste (`npm test`, `composer test` ou `phpunit`). O cartão mostra **Testes** com "passaram" ou "falharam". Se falhou, **Saída dos testes** mostra o fim do log.
- **Mesclar em {base}** (só com código em worktree): pede confirmação, roda os testes e mescla. Teste vermelho desfaz a mescla. Com a cópia própria do card, é a mesma junção do **Aprovar entrega** (veja **Cada card na sua cópia**): os testes rodam na cópia e o projeto só é movido se passarem. Se não há teste para rodar, o Club pergunta se mescla mesmo assim. Depois de mesclada, a tarefa vai para **Finalizado** e mostra "mesclada em ... (commit)".
- **Entrega externa**: quando o código do card está em **outro repositório** (uma pasta que o `.gitignore` do projeto ignora, ou um repositório git dentro da pasta do card) e a entrega real é uma PR de lá, o detalhe do card mostra o aviso **Entrega externa**. Esse card não grava commit no branch dele, não oferece **Mesclar em {base}** nem tenta a mescla automática; **Aprovar entrega** o manda direto para **Finalizado**, sem mexer no projeto. O tsc e os testes do projeto não rodam nele (a prova aparece como indisponível, sem segurar a aprovação): a revisão é pela PR. O link da PR vai para o campo **PR** do card quando a entrega cita um único link `https://github.com/…/pull/N` (ou você o cola). Num card **misto** (parte neste projeto, parte em outro), o aviso vira **Parte externa**: só a parte deste projeto é commitada e mesclada, e os arquivos de fora ficam de fora.
- **Testes reaproveitados na mescla**: se a entrega já passou nos testes e nada mudou desde então (mesma árvore de arquivos, mesmo comando de testes, mesmas dependências e mesmo ambiente), a mescla não roda os testes de novo; a prova do card diz "reaproveitado", com a execução, a árvore e a hora de origem. Se o principal avançou ou qualquer coisa difere, os testes rodam como sempre, e o card guarda a espera na fila, a duração e quantos arquivos de teste rodaram.
- **Mescla automática sem testes**: a mescla automática nunca pula testes. Projeto sem comando de teste, e sem o CI do GitHub no lugar deles (origin no GitHub, workflow em `.github/workflows` e sem testes locais pedidos), nem tenta a mescla automática: ao aprovar, o card fica em **Revisão** marcado como "Mescla manual (projeto sem testes)", sem alerta na caixa e sem aviso ao funcionário. A mescla é sua, pelo botão **Mesclar** do card (que pede a confirmação "sem testes"). Os cards que já estavam parados por esse motivo (com o alerta aceso) viram mescla manual no próximo tick, e o alerta some. Quando o projeto ganha o comando de teste ou passa a usar o CI, o aviso sai e, com a conclusão por IA ligada, a mescla é pedida sozinha no tick, uma vez, sem aprovar de novo; no modo CI a mescla registra que os testes ficaram para o CI do GitHub. Projeto com testes: nada muda. Quando a mescla automática para por outro motivo (política desligada, pasta do card mudada, sem commit de entrega), o card guarda o motivo e as ações possíveis em `mergeNotice` (a faixa na tela vem depois) e a caixa continua avisando.
- **Pedir deploy** (em tarefa **Finalizado** ou mesclada): escolha **Quem faz o deploy**. Só aparecem funcionários com servidor na ficha. O checklist pede backup, estado antes e depois, e runbook. Ele pede confirmação antes de qualquer passo que não tem volta.
- **Pedir ao Codex** (segunda opinião): aparece só com **Usar o Codex (GPT)** ligado. Ver 06.

### Uma suíte pesada por vez

A suíte completa de testes e o `tsc` do projeto inteiro gastam memória e processador. Por isso rodam **uma por vez no computador**: quem chega com outra em andamento espera a vez.

- **Vale para**: o **Rodar testes**, os testes da revisão e da mescla (do Club) e o terminal dos funcionários, no Claude e no Codex. Se dois pedem a suíte juntos, o segundo espera o primeiro acabar.
- **Quem pega a vez primeiro**: a **mescla de card aprovado** vem antes da **prova da entrega** (a que pede a revisão), e as duas antes do **terminal** do funcionário. Dentro de cada grupo, vale a ordem de chegada. Até duas repetições de prova por vez; as outras entram quando uma delas acaba.
- **Passa direto**: o que não roda teste (listar, versão, ajuda) e qualquer outro comando. Teste de um arquivo ou com filtro espera a vez, como a suíte inteira.
- **A espera não conta nos 10 minutos** dos testes do Club, nem no orçamento de 12 minutos das provas da entrega (que conta só o que roda), nem no tempo mostrado no cartão.
- **Limite da espera**: a mescla e as provas do Club esperam a vez sem limite; a prova que não consegue a vez em 5 minutos volta como "aguardando provas" e entra na fila de novo, sem contar como falha. No terminal do funcionário, 13 minutos: passou disso, o comando é negado (nunca roda sem a vez) e pode ser repetido. Em card com provas automáticas, a fila ocupada nega o comando na hora, sem esperar: a entrega segue, e as provas do Club rodam os testes. Trava de um processo que morreu ou que passou do prazo vale como esquecida e é ignorada.
- **Em segundo plano não**: no terminal do funcionário, a suíte completa tem de rodar em primeiro plano; em segundo plano o comando é negado.
- **Onde aparece a espera**: no quadro, uma bolinha laranja no topo de **Fazendo** diz, ao passar o mouse ou tocar, "testes de … esperando a vez (a suíte de … roda agora)", desde que horas e quantos cartões esperam atrás (veja **Estado da fila de cada funcionário**, abaixo). No terminal do funcionário aparece "Esperei N s a vez: outra validação pesada rodava…", e o Club registra `[fila] … esperando a vez` no log do servidor.

### Usar o CI do GitHub (push depois da mescla)

No **detalhe do projeto**, a seção **Usar o CI do GitHub** tem um botão **Ligada/Desligada**, por projeto, que só muda pela tela (um funcionário não consegue mudar). **Ligado por padrão**: o projeto com `origin` no GitHub e workflow em `.github/workflows` deixa os testes pesados para o GitHub Actions. Desligar grava no computador (`~/.myco/github-ci.json`), fora do repositório, e o projeto volta a testar tudo aqui.

- **Modo CI** (botão ligado, `origin` no GitHub, `.github/workflows` e um branch onde o Club pode empurrar):
  - **Entrega**: roda aqui só os testes do tema do card (os que o card criou ou alterou e os de `tests/` que citam o nome de um arquivo mudado), **até 15 testes diretos**. Acima de 15, com mudança de configuração (dependências, `tsconfig`, configuração do vitest/vite, `.env`) ou sem nenhum teste direto do tema, a prova de testes sai **indisponível** com o motivo, terminando em "fica(m) para o CI do GitHub". O `tsc` do projeto inteiro também não roda aqui.
  - **Mescla**: nenhum teste roda na máquina; o cartão registra que os testes ficaram para o CI do GitHub do lote (suíte inteira e `tsc`).
  - **Não existe "zero teste aqui"**: mesmo no modo CI, a entrega roda os testes do tema (até 15), que são rápidos e pegam o erro antes da revisão.
- **Testa aqui, como antes**, quando: o botão está desligado; o `origin` não é do GitHub; não há workflow; o HEAD está destacado; o branch atual é protegido (`main`, `master` ou o padrão do GitHub, onde o Club nunca empurra, então o CI não rodaria); ou o Club não sabe o branch padrão do `origin` (resolva com `git remote set-head origin --auto` no projeto).
- **Mescla aqui num projeto com workflows**: se a mescla roda na máquina (fora do modo CI) e o card tem mais de 15 testes diretos, ela roda o `tsc` e os 15 testes mais ligados aos arquivos mudados; a nota do cartão diz quantos ficaram para o CI do PR. Sem workflows, roda tudo.
- **Testes aqui temporários**: se o CI não pôde rodar (push recusado ou sem rede por um tempo, nenhuma checagem, checagem que não termina, run cancelado ou com tempo esgotado, cobrança do GitHub Actions), o projeto volta a testar aqui, a caixa avisa o motivo e os cards do lote que ficaram sem CI recebem a prova feita aqui. O push continua (um por janela) e o primeiro resultado de verdade (verde ou falha de teste) devolve o projeto ao modo CI. A cobrança vale para a conta do GitHub: os repositórios privados dela também testam aqui até um deles ter resultado.
- **O CI no cartão do quadro**: o cartão mesclado no modo CI ganha, logo abaixo dele, um selo com a marca do GitHub e um desenho do estado (a cor ajuda, mas o desenho basta). Passe o mouse (ou use o leitor de tela) para ler o texto. Cartão sem CI não muda.
  - **Ampulheta** (tracejado): mesclado, esperando o push.
  - **Arco girando** (azul): o CI está rodando os testes.
  - **Visto** (verde): o CI passou.
  - **X** (vermelho, borda grossa): o CI falhou num teste.
  - **Aviso** (tracejado): o CI não rodou até o fim e o cartão recebeu a prova feita aqui.
  - Quando o GitHub já mostrou a checagem, o selo é um link que abre o run no GitHub.
  - **O selo é do lote, não do cartão**: o CI roda por push, e um run cobre todos os cartões mesclados na mesma janela de 10 minutos. Vermelho em vários cartões do mesmo lote não prova que cada um causou a falha: abra o run e veja qual teste falhou.
- **Push depois da mescla** (só no modo CI): depois que uma tarefa (ou a pasta de trabalho de um funcionário) é mesclada no branch atual do projeto, o Club empurra esse branch com `git push origin <branch>`, em segundo plano, sem atrasar a fila.
  - **Nunca com force. Nunca em `main`, `master` nem no branch padrão do GitHub** (nesse caso o aviso diz para publicar por PR).
  - **Agrupado**: no máximo um push a cada 10 minutos por projeto; as mesclas desse intervalo saem juntas no push seguinte. Falha de rede: tenta três vezes com espera crescente e, se não der, tenta de novo na próxima janela.
  - **Recusado** (o remoto tem commits que você não tem, falta de credencial, projeto sem `origin` no GitHub): o Club **não insiste** e deixa um **aviso na caixa**. O mesmo motivo só avisa de novo depois de 6 horas.
  - **Lote que muda `.github/workflows` não sai**: workflow escrito por um funcionário rodaria no GitHub com os segredos do repositório; você confere e empurra à mão.
- **CI do commit empurrado**: o Club acompanha as checagens daquele commit pelo login do `gh` desta máquina. **Vermelho**: aviso na caixa com o link da checagem que falhou e os **cards mesclados desde o último CI verde**. Verde: nada a avisar (e a lista de cards zera). Sem nenhuma checagem em 15 minutos: aviso de que o branch parece não ter CI. Checagem que não termina em 90 minutos: aviso. Sem login do `gh`, sem acesso ou sem rede: aviso de que não dá para acompanhar o CI daqui.
- **A tela** mostra, junto do botão, se o `origin` é do GitHub, se há workflows, o último push, se há mescla esperando o próximo push, o commit em acompanhamento e quantos cards entraram desde o último CI verde.
- Nenhum token aparece em tela, aviso ou log.

### Provas da entrega: lote de testes menor

Quando um funcionário entrega código, o Club roda a checagem de tipos e os testes ligados aos arquivos alterados (os que o card alterou e os que importam o código dele direto) e anexa o resultado ao pedido de revisão. O corte de tempo de cada rodada é o padrão do Club (10 minutos) ou o `timeoutSec` do projeto em `.myco/proofs.json`.

- **Arquivo central**: se os testes diretos passam de 15 (o caso de um card que mexe em `server/tasks.ts`), a prova já começa por um **lote reduzido** com os 15 mais ligados ao card (os que ele alterou, depois os de mesmo nome do arquivo, depois os demais em ordem). O comando é o mesmo da mescla, só com menos testes. A prova diz "REDUZIDA ao tema do card: os testes diretos do card eram N (teto 15) e rodaram 15" e que a suíte inteira fica no CI do PR.
- **Rodada cortada por tempo não se repete com o mesmo lote**: a tentativa seguinte roda a **metade** dos testes que foram cortados (15, 8, 4, 2, 1), e a prova diz que a rodada anterior foi cortada e que este lote é menor. A fila cheia e o corte do tsc não mexem no lote. Cortada num lote que não encolhe (um teste só, `vitest related`, comando de testes próprio do projeto), a prova sai **indisponível**, sem segurar o card nem se repetir.
- **O que vale**: a prova reduzida vale como passada só para os testes que rodou; o restante roda no CI do PR e na junção, e o revisor confere à mão o que os arquivos fazem e esses testes não exercitam. Ser reduzida não reprova a entrega.
- **Não muda**: a fila de uma suíte por vez, o orçamento total das provas e o CI. No projeto em que você declarou que a suíte inteira roda no CI do PR, vale a redução ao tema de **Cada card na sua cópia**.

### Estado da fila de cada funcionário

No topo das colunas **Fazendo** e **Revisão**, o quadro mostra uma bolinha por funcionário ocupado, para você ver por que a fila dele não anda sem investigar. Passe o mouse, use o teclado (Tab) ou toque na bolinha para ler a frase; toque fora, `Esc` ou rolar a fecha. Com o filtro por funcionário, só a dele. Atualiza sozinho a cada poucos segundos. Os cartões em **Fazendo** e **Revisão** também mostram o retrato (ou as iniciais) do responsável ao lado do nome; nas outras colunas fica o ícone de pessoa.

- **Bolinha normal** (andamento): em **Fazendo**, quem trabalha num cartão ou numa conversa e quem tem uma entrega recém-começada; em **Revisão**, quem está revisando um cartão (o pedido de revisão ainda sem resposta). Cada um aparece com o retrato (ou as iniciais); em **Revisão** o retrato leva uma bolinha azul no canto, para distinguir quem revisa de quem executa (revisor fora da equipe, como um subagent, fica só com a bolinha). A frase diz o que a pessoa faz e quantos cartões esperam atrás.
- **Bolinha laranja com halo** (a fila está parada, visível sem passar o mouse), em **Fazendo**: **esperando a máquina folgar** (com o motivo, ex.: pouca memória), **parada pelo limite de consumo**, **testes esperando a vez** (outra suíte pesada roda; diz quem) e **entrega em processamento há mais de 3 minutos** (resumo e commit; a fila só anda quando terminar). Cada uma traz "desde HH:MM" e o motivo.
- **Sem bolinha**: funcionário livre e projeto pausado (a faixa azul de cima já avisa).
### Commit automático

No cabeçalho do quadro, em **Ajustes do quadro**, o botão **Commit automático** (desligado por padrão, por projeto, só pela tela). Ligado, quando uma tarefa vai para **Finalizado** o Club faz **um commit local** com os arquivos que ela alterou. **Nunca faz push.** A mensagem é sempre `<título da tarefa> (<id>)`, sem IA, e os hooks do repositório rodam como num commit seu.

- **O que entra**: os arquivos que a tarefa alterou (a lista **Arquivos alterados** do cartão) e que ainda têm mudança no git. Arquivo novo, apagado e renomeado entram; o nome vale como está (espaço, `[ ]` e `*` incluídos).
- **O que fica de fora** (e adia o commit da tarefa inteira, veja **Nunca commit parcial**; o cartão diz por quê):
  - arquivo que **outra tarefa ainda não encerrada** também alterou (o diff da revisão dela continua inteiro; quando ela acabar, o arquivo entra no commit dela);
  - arquivo que **você gravou no editor do Club depois** da última edição da tarefa (**editado por você**);
  - arquivo de segredo (`.env`, chaves), de dependência ou build, e arquivo em conflito ou que você deixou *staged* com mudança nova por cima.
- **O seu índice não muda**: o commit sai de um índice à parte. O que você deixou *staged* não entra e continua *staged*; o `git status` não fica ao contrário.
- **Nunca commit parcial**: se algum arquivo da tarefa ficaria de fora (por qualquer um dos motivos acima), o Club **não commita nada**: o commit da tarefa inteira fica **adiado**. Um commit sem esses arquivos levaria, por exemplo, o teste sem o código de que ele depende. O aviso diz **por quê** (cada arquivo com o motivo) e **o que libera**: quando o card que também alterou o arquivo termina, o Club tenta de novo sozinho e commita a tarefa inteira; nos motivos que dependem de você (editado por você, *staged*, conflito, segredo) ele confere de tempos em tempos (a cada 10 minutos) e sai quando o arquivo deixa de ter mudança no git. Arquivo que simplesmente já não tem mudança no git (você commitou, ou desfez) não conta como de fora. Enquanto está adiado, o botão **Commitar sobras** não vale (levaria só o resto).
- **Resultado no cartão**: o **SHA** (`commit 1a2b3c4`) quando tudo entrou, ou **commit adiado** (nada commitado, com a lista dos arquivos e o motivo de cada um). **Falhou** (hook que recusou, identidade do git, `index.lock`) ou **adiado** vira um aviso na caixa, em um de três estados (veja **Avisos de commit na caixa**, abaixo). A tarefa fica pronta do mesmo jeito: falha de commit nunca trava nada.
- **Avisos de commit na caixa**: quando o commit sai parcial ou falha, o estado do aviso é calculado a cada leitura, olhando os cards abertos e o `git status` de agora:

  | Estado | Quando | O que você vê | O que fazer |
  | --- | --- | --- | --- |
  | **Aguardando** | Algum arquivo de fora ainda é mexido por um card aberto. | Só ciência, sem item na caixa: o selo no cartão (**aguardando {cards}, nada a fazer**, com a dica) e, no topo da caixa, a linha **Commit de N tarefas aguardando outro card fechar. Nada a fazer.** | Nada. Pode seguir. Quando esses cards fecharem, o aviso passa para **pronto**, na caixa. |
  | **Pronto para revisar** (selo **pede ação**, âmbar; rótulo **sobras**) | Nenhum card aberto mexe nos arquivos de fora e eles seguem com mudança no git. | Item com a frase da tarefa, os arquivos de fora (até 5, depois "…e mais N") e o motivo de cada um. | **Revisar sobras** ou **Ignorar**. |
  | **Falhou** (selo **falhou**, vermelho) | O git recusou, o repositório não estava em condição (merge ou rebase no meio, HEAD solto, lista no limite) ou o commit saiu mas o índice não foi refeito. | Item com o motivo. | **Abrir card** (vê o motivo no cartão) ou **Ignorar**. A caixa não commita nada nesse estado: resolva no git. |

  Sem nenhum arquivo de fora com mudança no git (você commitou à mão, ou desfez), não há estado: o item ganha o selo **Resolvido** (veja **Resolvido** na caixa).
- **Revisar sobras**: abre, no próprio item, o painel **O que seria commitado (HEAD …)**, lido do disco e do git na hora. Cada arquivo mostra a letra (novo, alterado, apagado) e se **entra no commit** ou **fica de fora: resolva no git** (segredo ou dependência, conflito, ou *staged* por você com mudança nova por cima: esses nunca vão pelo botão e não mostram diff). Dos que entram, **ver diff** mostra o texto (binário e arquivo acima de 64 KB, ou além de 400 KB no total, saem sem diff e marcados; o commit leva o arquivo inteiro de qualquer jeito). Arquivo que um card **cancelado** tocou traz a nota "pode ter mudança do card cancelado": o cancelamento não trava, então confira o diff.
  - **Commitar sobras** pede confirmação (“em um commit local, nunca vai ao servidor remoto”) e faz **um** commit `Sobras de <título> (<id>)` só com esses arquivos. **Fechar** sai sem commitar. Depois do commit, a caixa mostra "Commit abc1234 feito com N arquivo(s)" e o aviso some, ou segue com o que sobrou.
  - O servidor confere tudo de novo ao confirmar e **recusa com o motivo** (e o painel relê) se os arquivos mudaram desde que você viu o diff, se um card voltou a mexer neles, se o git recusou (hook) ou se nada mais tem mudança. Nada é commitado antes da sua confirmação.
- **Ignorar**: só dispensa o aviso da caixa. **Não** commita nada, **não** desfaz nada e os arquivos seguem como estão no disco e no git; o cartão continua mostrando o resultado do commit (SHA ou **commit parcial**, com a lista). O aviso não volta para o mesmo commit.
- **Quando não commita** (e diz o motivo): sem lista de arquivos (edição só por terminal não é vista), lista no limite de 300 arquivos (pode estar cortada), repositório no meio de merge ou rebase, HEAD destacado, projeto que não é repositório git. Tarefa de **worktree** tem o fluxo de mesclar e fica de fora. Ligar depois não commita tarefas que já estavam prontas, e a mesma entrega nunca gera dois commits.
- **Limite conhecido**: o Club só sabe o que foi gravado pelo **editor do Club** (aba de arquivos). Edição feita em **outro editor** (VS Code, vim…) ou pelo terminal não é detectada: o arquivo entra no commit da tarefa como se fosse dela. Se você edita o mesmo arquivo fora do Club, desligue o commit automático ou revise com `git show`.

### Cada card na sua cópia (worktree por card)

Opção do projeto, **ligada por padrão** (só um `false` gravado em `.myco/board.json`, na chave `cardWorktree`, a desliga). Cada card que edita código trabalha numa **cópia git só dele**, na pasta `.claude/worktrees/myco-card-{id}`, no branch `myco-card/{id}`, criada a partir do HEAD do projeto quando o card começa. O funcionário não mexe na pasta principal. `node_modules` e `vendor` entram na cópia por junção (sem copiar), e só se o git os ignora. Cada card ganha uma porta própria da faixa 43000–43999 para servidor de tela. A cópia nasce e morre com o card: ela é diferente da **Trabalhar numa worktree própria** da ficha, que é uma só por funcionário e serve a todos os cards dele.

- **Aprovar = juntar**: o código só entra no projeto quando a entrega é aprovada. O Club traz o HEAD do projeto para a cópia do card (por merge), roda os testes **na cópia**, e só então move o projeto, sem tocar nele antes. Se o projeto andou durante os testes (commit seu, outro card junto), atualiza e testa de novo.
- **Testes reduzidos ao tema do card** (só no projeto em que **você** declarou, na política de fluxo, que a suíte inteira roda no CI do PR: `testScope.suiteInCi` na rota `flow-policy`, só pelo Club): quando os testes ligados aos arquivos do card passam do teto (100 arquivos de teste), a entrega e a junção rodam só os testes que o card criou ou alterou e os que importam direto o código alterado, sem puxar os de arquivo central (importado direto por mais de 40 testes). A prova e o histórico dizem "reduzida", quantos arquivos o `related` pedia, quantos rodaram e que a suíte inteira fica no CI. Tema vazio: a prova da entrega sai **indisponível** (nunca verde) e a junção segue sem teste, com o motivo no histórico. Sem a declaração, nada muda.
- **Quem aprova**: o **Aprovar entrega** do dono (em **Revisão**, ou arrastando para **Finalizado**) já vale como pedido de junção, que roda na hora, sem veredito nem política de conclusão. A aprovação do revisor só junta sozinha quando a política de fluxo do projeto escolheu a conclusão por IA; senão a tarefa fica em **Revisão** ("aprovada; falta mesclar a worktree") esperando o seu **Aprovar entrega**. Sem testes no projeto a junção não roda (o Club recusa, e os testes se confirmam pelo **Mesclar**); sem commit de entrega gravado, também não.
- **O que acontece quando a junção não entra**:

| Situação | O que o Club faz |
|---|---|
| **Conflito** com o que está no projeto | O projeto não é tocado. O conflito fica aberto na cópia do card, com os marcadores nos arquivos, e o card **volta ao funcionário** (**Fazendo**) com a lista dos arquivos. Ele resolve, commita, roda os testes e entrega de novo. |
| **Teste vermelho** com o projeto dentro | Antes de devolver, o Club repete **uma vez** só os arquivos que falharam (veja **Teste instável na mescla**). Se falham de novo, ou a saída não traz a lista de arquivos, nada entra: o card volta ao funcionário (**Fazendo**) com a saída dos testes. |
| **Testes passaram do tempo-limite** ou falha passageira de git | Não é falha de teste: o Club tenta de novo sozinho, com espera crescente, até um teto. |
| **Arquivo do card com mudança sua, sem commit, no projeto** | O card **não vai a Finalizado**: fica em **Revisão** com o motivo (os arquivos) e a junção espera, sem teto, até você commitar ou guardar a mudança; ela roda sozinha depois. Passada **1 h** de espera, a caixa avisa: o card aparece como parado, sem botão, com o motivo (os arquivos e de quem são) e quantos cards esperam por ele. O aviso some sozinho quando a junção entra ou o principal fica limpo. Mudança sua em arquivo que o card não toca não impede nada. |
| **Sem testes** ou **sem commit de entrega** | A junção para com o motivo; repetir não resolveria. |

- **Principal vermelho (a falha não é do card)**: quando os testes da mescla ficam vermelhos mesmo depois da repetição, antes de devolver o card ao funcionário o Club roda **só os arquivos que falharam** no projeto principal **sem o card** (um checkout do último commit, dentro da mesma vez da fila de validação). Se **falham lá também**, o card **não volta para Fazendo**, **não gasta rodada de revisão** e a aprovação do revisor continua valendo: ele fica em **Revisão, na etapa mescla**, esperando. Quem pediu a tarefa recebe o aviso (e o dono vê na caixa) com os testes e o **último commit que os tocou**. Quando o principal muda (alguém commita a correção), a mescla **retoma sozinha** e entra se os testes passarem. Se os testes falham **só com o card** (ou o Club não consegue provar o contrário), é o teste vermelho de sempre: devolve ao responsável, e a aprovação do revisor fica superada.
- **Teste instável na mescla**: teste que falha sem relação com o card não devolve um card aprovado ao funcionário. Quando os testes da mescla ficam vermelhos, o Club lê da saída do vitest quais arquivos falharam e roda de novo, **uma vez só**, apenas esses arquivos, na mesma pasta e no mesmo commit, dentro da mesma vez da fila de validação pesada (nada de rajada: uma repetição por mescla, mesmo que o projeto ande no meio).
  - **Passou na repetição**: a mescla segue e o card vai a **Finalizado**. O histórico ganha a nota "teste instável: arquivo > suíte > teste (falhou na mescla e passou na repetição)", e o Club registra o teste na lista de instáveis do projeto, para alguém consertar. O veredito não muda.
  - **Falhou de novo**, ou a saída não trouxe a lista de arquivos (outro executor que não o vitest, arquivos demais, falha fora de teste): nada muda, é o teste vermelho de sempre, com a saída da primeira rodada.
  - **A lista de instáveis** fica em `.myco/flaky-tests.json` do projeto (fora do git): o teste, quantas vezes aconteceu, a primeira e a última vez e o último card. Guarda os 200 mais recentes.
  - Vale para a junção do **Aprovar entrega**, para a mescla automática e para o botão **Mesclar**: é o mesmo caminho.
- **Card sem mudança de código** (análise, pesquisa): não há o que juntar. A aprovação o leva direto a **Finalizado** e a cópia é apagada.
- **Junto**: a cópia e o branch são apagados (o branch só sai se já está todo no projeto). Se a pasta está em uso (no Windows, arquivo aberto), o motivo fica no card e o Club tenta apagar de novo sozinho.
- **Cancelado**: o trabalho **fica guardado** e a cópia é apagada. O que havia na cópia, commitado e não commitado, vai para `refs/myco/cancelled/{id}`; `git branch resgate refs/myco/cancelled/{id}` o traz de volta. O Club **confere** que o resgate foi gravado antes de apagar: se não deu (git ocupado, ref travado), nada é apagado, a pasta e o branch seguem com o trabalho, o motivo fica no card, quem pediu é avisado e o Club tenta de novo sozinho.
- **Quando o card edita direto no projeto**: só quando o projeto não comporta uma cópia: não é repositório git ou o repositório ainda não tem nenhum commit. O card começa assim mesmo, edita no projeto como antes, e o motivo fica no card e no aviso que o funcionário recebe. Também edita no projeto, sem motivo, com a opção desligada, em card criado automaticamente, em card que já tinha começado fora de uma cópia de card e na troca de motor no meio do turno.
- **Quando a cópia não nasce** (projeto com git e a opção ligada): pouco espaço em disco (o piso é o maior entre 1 GB e cinco vezes o tamanho dos arquivos versionados), git que não respondeu ou erro ao criar a cópia. O card **não começa e não edita o projeto**: vai para **Aguardar**, com a causa (o espaço livre, a primeira linha do erro do git) e o que fazer (por exemplo, "libere espaço em disco e mova o card para A fazer"). Quem pediu a tarefa é avisado. Não há nova tentativa sozinha: resolva e mova o card para **A fazer**.
- **Aprovada com a cópia do card apagada**: se a pasta sumiu (apagada por fora) e o código do card ainda não está no projeto, a aprovação do revisor fica registrada, mas o card **não vai a Finalizado**: fica em **Revisão**, a caixa mostra o motivo e quem pediu é avisado. O branch, se ainda existe, guarda o trabalho: recupere-o ou cancele o card.
- **Mesclar** (botão do dono) com conflito: igual ao **Aprovar entrega**. O projeto não é tocado, o conflito fica aberto na cópia do card e o card volta ao funcionário com a lista dos arquivos.
- **Cópias que sobraram**: ao subir, o Club confere as pastas de cards já cancelados ou finalizados que ficaram e as apaga (o cancelado guarda o trabalho em `refs/myco/cancelled/{id}` antes). Card finalizado sem a junção e com código na pasta não é apagado: o motivo fica anotado no card. Pasta sem card no quadro não é tocada.
- **Quando desligar**: com a opção desligada, os cards que começam daí em diante editam direto no projeto (quem já começou segue onde está). Só faz sentido em projeto pequeno, com um funcionário por vez, ou quando o disco não comporta uma cópia por card. Quem edita direto perde o isolamento: dois cards na mesma pasta misturam arquivos, e passam a valer o commit automático e **Um card escrevendo por vez**, abaixo.
- **Onde ligar e desligar**: no quadro de tarefas do projeto, clique no botão de ícone **Opções do quadro** (na barra do quadro). No modal que abre, a linha **Cada card na sua cópia (worktree)** tem o botão **Ligada** / **Desligada** e, embaixo, o texto da regra. A escolha é gravada em `.myco/board.json` (chave `cardWorktree`) e só essa tela a grava: a API recusa a gravação fora dela.
- **No cartão**: o card que edita direto no projeto mostra **Editando direto no projeto: {motivo}** (selo no cartão e nota no painel da tarefa; o motivo vem do Club em português, ex.: o projeto não é repositório git).
- **Com a opção ligada**, a linha **Um card escrevendo por vez** (no mesmo modal) avisa: "Com cada card na sua cópia, esta vaga só segura os cards que caem em edição direta no projeto."

### Projeto com mais de um repositório git (repos extras)

Quando o projeto tem, além do repositório da raiz, um **clone separado dentro da pasta dele** (exemplo: o app novo em `_refactor_app/ai-webapp`, que o `.gitignore` do projeto ignora), você declara esse clone como **repositório extra**. Sem declaração, o projeto funciona como sempre (só a raiz) e nada muda.

- **Quem declara**: só você, pela tela do Club. O funcionário não declara repositório por nenhum caminho: a rota recusa quem não é a tela (403), o arquivo da lista (`~/.myco/project-repos.json`, fora do projeto) é negado à ficha e ao terminal, e o myco-git recebe a lista numa política que só o Club grava. **Onde fica a tela**: no detalhe do projeto, aba **Projeto**, a seção **Repositórios git extras** (logo abaixo de **Usar o CI do GitHub**). Cada repositório declarado aparece com a pasta do clone, a descrição e o `owner/repo` do `origin` (lido do clone, para você conferir que é o repositório certo). Para declarar, escreva a **pasta do clone relativa à pasta do projeto** (ex.: `_refactor_app/ai-webapp`) e a descrição e clique no ícone **+** (**Declarar repositório**); para tirar, clique no ícone da lixeira (**Tirar … da lista**) e confirme. Se o Club recusar (a pasta não existe, o `origin` não é do github.com…), o motivo aparece em vermelho embaixo do formulário e nada é gravado. Por baixo, a tela usa a rota `POST /api/projects/{id}/repos` com a lista **inteira** (`GET` lê a lista).
- **O que o Club confere ao declarar** (qualquer falha recusa, com o motivo, e nada é gravado): o caminho é relativo à pasta do projeto, existe, não passa por link simbólico nem junção e não é a raiz; a pasta tem `.git` como pasta (clone próprio, não worktree nem submódulo); a config local do clone só tem chaves seguras; o `origin` é do github.com. Até 8 repositórios. O `id` é o nome da última pasta (`ai-webapp`). O `owner/repo` do `origin` fica **fixado** na declaração: se o `origin` do clone for trocado depois, o myco-git recusa push e PR até você declarar de novo.
- **Escolher no card**: ao criar o card (botão de nova tarefa do quadro), o seletor **Repositório** (**Raiz do projeto (padrão)** ou um dos extras) diz em qual repositório extra ele trabalha, além da raiz; **o seletor só aparece quando o projeto tem repositório extra declarado**, e a escolha vale só na criação. Por baixo, vai o campo `repo` (id do repositório declarado); id que você não declarou é recusado. O card ganha, junto da cópia da raiz, a **cópia do repositório extra** no mesmo caminho relativo (`<cópia do card>/_refactor_app/ai-webapp`), no branch `myco-card/{id}` do clone, saída do HEAD do clone (o Club **não busca o remoto**: confirme que o clone está em dia). Editar o caminho equivalente na pasta principal é barrado, como no resto do projeto, e o texto de partida diz o caminho certo.
- **Publicar**: commit, push e PR do repositório extra saem pelo MCP `myco-git`, com o argumento `extra` (o id do repositório declarado). Valem as mesmas regras de sempre (nunca main/master nem force, `.github/` não muda por aqui, autonomia da ficha) e a conferência da config do repositório vale em cada um. O terminal do funcionário continua sem publicar.
- **Fim do card**: a mescla do Club **não junta** o repositório extra (a entrega dele é a PR). Ao apagar a cópia do card (junto ou cancelado), o que estava na cópia do extra é commitado no branch `myco-card/{id}` **do clone**, que **nunca é apagado** pelo Club (apague à mão depois da PR mesclada). Se não deu para guardar o trabalho, nada é apagado e o motivo fica no card.
- **Se o repositório saiu da lista** antes de o card começar, o card fica em **Aguardar** com o motivo; declare de novo e mova para **A fazer**.

### Um card escrevendo por vez (opção "um escritor por vez")

Opção do projeto, **desligada por padrão**. Liga e desliga só pela tela: no quadro de tarefas, clique no botão de ícone **Opções do quadro**; no modal que abre, a linha **Um card escrevendo por vez** tem um botão **Ligada** / **Desligada** e, embaixo, o texto da regra. Ligada, só **um card por vez** edita código no checkout principal (a pasta do próprio projeto). **Vale só para o card que edita direto no projeto**: o card que ganhou a sua cópia (seção anterior) não entra na fila, nem o de funcionário com **Trabalhar numa worktree própria**. Na prática, só pesa quando a cópia por card não vale (projeto sem git, opção desligada, falha ao criar).

- **Por quê**: o commit automático por tarefa só leva os arquivos do próprio card. Com dois cards editando a mesma pasta ao mesmo tempo, os arquivos se misturam e o commit de um fica parcial (veja "O que fica de fora" acima). Com um card por vez, cada commit sai limpo.
- **Quem espera**: card que edita direto no projeto, de funcionário **sem** **Trabalhar numa worktree própria**. Se outro funcionário já tem um card editando, o card dele fica na fila e só começa quando o do outro fechar. O card que acabou de ficar pronto segura a vaga até a tentativa de commit terminar.
- **Quem não espera**: card com cópia própria, funcionário **com** **Trabalhar numa worktree própria**, card só de plano (ainda não edita) e card criado automaticamente.
- **Mesma pessoa**: a fila de cada funcionário já anda um card por vez; a regra vale entre funcionários diferentes.
- **No quadro**: o card que espera mostra o selo **Aguardando recursos: a vaga de escrita deste projeto está com “{título}” ({id}, fazendo)**. O texto diz quem ocupa a vaga e em que fase está (fazendo, em revisão, em Aguardar ou pronto com o commit automático ainda rodando). Ele começa sozinho quando a vaga libera ou a opção é desligada.
- **Na ficha** (aba **Ficha**, ao lado de **Trabalhar numa worktree própria**): um aviso diz o efeito. Sem worktree e opção ligada: "Sem worktree, edita direto no projeto e espera…". Sem worktree e opção desligada: "…junto com os outros". Com worktree: "Com worktree própria, trabalha em paralelo numa cópia só dele, sem esperar ninguém."
- **Quando ligar a worktree**: quando a cópia por card não vale no projeto (veja acima) e dois ou mais funcionários costumam editar ao mesmo tempo, esperar um pelo outro custa caro. Ela pesa disco, não memória, e o projeto precisa ser repositório git. Mas tarefa de worktree tem o fluxo de **Mesclar** e não entra no commit automático.

## Cancelar tarefa

Cancelar fecha a tarefa sem entrega: ela não conta como pronta, o histórico e a conversa ficam guardados, e dá para **Reabrir** (volta para **A fazer**, sem começar sozinha). Quem depende dela continua esperando: cancelada bloqueia.

**Cancelar não desfaz nada.** Arquivos já alterados no projeto, mescla e deploy já publicado continuam como estão. A cópia própria do card é a exceção: ela é apagada, e o trabalho fica guardado em `refs/myco/cancelled/{id}` (veja **Cada card na sua cópia**). Branch e worktree da ficha continuam como estão. Se a tarefa estava em andamento, o turno em andamento é interrompido (e o da revisão ou do deploy, se houver).

### Quem pode cancelar o quê

| Quem | O que pode |
| --- | --- |
| **Você** | Qualquer tarefa que não esteja pronta nem cancelada, pelo botão **Cancelar tarefa** no detalhe. O motivo é opcional, e para cada tarefa que espera por ela você escolhe **Liberar**, **Cancelar junto** ou **Continuar esperando**. |
| **O funcionário que faz a tarefa** | A própria, e só pela conversa da tarefa (por exemplo, quando você pede lá). Também aceita o pedido de cancelamento (abaixo), cancelando, ou o recusa dizendo por quê. |
| **Quem pediu a tarefa** (o gestor) | A que **nunca começou** (sem conversa, plano, entrega nem ajuste guardado: em **Aguardar** ou **A fazer** sem ter andado), direto e com motivo obrigatório. A que **já começou** ele não cancela: pede o cancelamento a quem a faz. Mover o cartão entre **Aguardar** e **A fazer** também é dele (veja **Mover entre Aguardar e A fazer**). |
| **O revisor e qualquer outro funcionário** | Nada. Não há botão de cancelar para eles. |

O botão **Cancelar tarefa** e o diálogo dele não mudaram: é o único caminho da tela, e fica disponível em toda tarefa aberta, mesmo com um pedido de cancelamento esperando.

### Pedido de cancelamento

Quando o gestor quer cancelar uma tarefa que já começou, ele manda um pedido com o motivo (obrigatório). O pedido chega na conversa de quem faz a tarefa, que decide:

- **Aceita**: cancela a tarefa. O pedido passa a **aceito**.
- **Recusa**: diz por quê. O pedido passa a **recusado**, a tarefa segue e o gestor é avisado. Ele só pede de novo depois de uns 10 minutos.
- A tarefa fica pronta antes de alguém decidir: o pedido fica **sem efeito**.
- Você cancelando pela tela também aceita o pedido que estiver esperando ("Aceito por você").
- Cada tarefa tem no máximo um pedido esperando decisão. Se quem faz a tarefa está em outra, o pedido espera a vez dele; se a entrega falhar, o Club tenta de novo sozinho. Reabrir a tarefa limpa o pedido.

O que aparece no quadro:

| Onde | O que mostra |
| --- | --- |
| Selo **Pedido de cancelamento de {gestor}** (neutro) no cartão | Há um pedido esperando a decisão de quem faz a tarefa. Passando o mouse, o motivo. Você não precisa fazer nada. |
| Selo **Cancelamento recusado** (neutro) no cartão | Quem faz a tarefa recusou. Passando o mouse, o porquê. |
| Bloco **Pedido de cancelamento** no detalhe (tracejado enquanto espera, contínuo depois de decidido) | Quem pediu e há quanto tempo (a data e a hora ao passar o mouse), o **motivo**, onde o pedido está (já na conversa de quem faz, esperando a vez dele, ou entrega falhou), e a decisão: **aceito**, **recusado** (com o **porquê**) ou **sem efeito**. Esperando ou recusado, lembra que você pode cancelar já. |

Os selos não ficam laranja nem amarelo: a decisão é de quem faz a tarefa. O amarelo continua sendo o que depende de você.

### Cancelada por quem pediu

Tarefa cancelada vai para o grupo recolhido **Canceladas (n)**, no fim de **Finalizado**. O cartão mostra **Cancelada por {nome}** e o motivo; o detalhe, o nome, a data e o motivo. Quando quem cancelou foi um funcionário, o nome vem com o papel: **(quem pediu a tarefa)** ou **(quem fazia a tarefa)**. Se foi você, aparece "você".

### Possível duplicata

Ao criar uma tarefa pela tela com título parecido (as mesmas palavras, ou 80% delas em comum, com pelo menos 3 palavras) ao mesmo responsável nos últimos 10 minutos, o quadro mostra o aviso amarelo **Possível duplicata**, com a tarefa parecida, a coluna dela e quando foi criada.

- **A tarefa nova foi criada mesmo assim.** O aviso não impede nada: com **Criar e começar**, a nova já começou.
- **Ver** abre a parecida; **Ver a nova** abre a que você acabou de criar. Se foi engano, cancele uma das duas em **Cancelar tarefa**.
- **Entendi** fecha o aviso. Ele também sai ao clicar em **Nova tarefa** de novo. Tarefa de rotina e card registrado automaticamente não entram na comparação.

### Pela API (cancelar)

Quem pediu manda `POST /api/projects/<id>/tasks/<id da tarefa>/cancel` com `{"reason": "<por quê, em uma frase>"}` se a pessoa ainda não começou: cancela na hora. Se ela já começou (ou parou, mas já teve conversa), o cancelamento direto é 409: use `.../cancel-request` com o mesmo corpo. Ela decide: aceitar cancela; recusar diz o motivo. Recusado, não insista: outro pedido só depois de 10 minutos. Cancelar não desfaz arquivos nem libera quem depende da tarefa.

## Editar, apagar e id

- Editáveis: **Título**, **Descrição**, **Quem cuida**, **Revisão automática**, **Quem revisa** e **PR** (link https). O botão **Salvar** aparece quando título, descrição ou PR mudam.
- **Apagar tarefa** pede confirmação. A conversa continua com o funcionário.
- Se o funcionário é excluído, as tarefas abertas dele ficam sem responsável ("responsável excluído" no histórico).
- O **ID da tarefa** aparece no cartão e no topo do detalhe. Tem o formato `t-` seguido de 6 caracteres hexadecimais. É o código para citar numa dúvida.
- **Histórico** lista cada mudança, marcada como "automático" ou "você".
