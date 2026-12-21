# Guia do projeto

> A equipe consulta este arquivo em caso de dúvida.
>
> Se tiver informação privada (senhas, dados de clientes, endereços internos),
> não escreva aqui: ponha o arquivo no `.gitignore`.

## Visão

Uma plataforma que organiza projetos e estipula funcionários com memórias persistentes para trabalhar com multi motores de IA. Simulando uma software factory, permite automatizar e centralizar o workflow de maneira visual e profissional.

## Problema que resolve

Unifica as memórias de AI Dev e integra com Codex e Claude signatures. Permite enxergar todo o fluxo de trabalho dos agentes de maneira visual e dedicado, melhorando a consistência, qualidade e economia de tokens.

## Escopo

<!--
O que o projeto faz. Uma função principal por linha.
-->
Organiza equipes de IAs (funcionario) como se fosse uma empresa
Permite memória compartilhada entre motores de LLM e reutilização por funcionário
Organiza tasks em filas de dev por funcionário
CI/CD automatizado
Otimização de consumo de tokens
Possibilita projetos diversos, em várias frentes, moldando fichas dos funcionários
linux & windows platform

## Fora do escopo

<!--
O que o projeto não faz, mesmo que alguém peça.
Evita trabalho que contraria a visão.
-->
Não é serviço hospedado nem multiusuário: roda na máquina do dono, só em 127.0.0.1
Não substitui o Claude Code nem o Codex: orquestra os dois
Não sugere gasto pago nem publicidade

## Princípios e regras inegociáveis

<!--
Regras que não se quebram por conveniência.
Ex.: dados sensíveis só no servidor; dependência nova só com aprovação.
-->
Dados sensíveis apenas em .env com gitignore garantido
Não usar dependencias pagas sem permissão explicita.
Pedir autorização informando bonus e onus antes de instalar alguma dependencia nova
Quando uma doc conflitar com pedido, deve questionar o usuario e registrar a decisão.


## Automação

<!--
O que a equipe faz sozinha e o que sempre espera o dono.
O que não estiver em "Pode sozinho" nem for claramente parte dele: pergunte antes.
-->

Pode sozinho (desde que o pedido esteja claro; pedido vago → perguntas de contexto antes de começar, nunca supor):
- criar, ordenar e passar tarefas entre funcionários; planejar e aprovar plano de tarefa que ele mesmo pediu
- editar código e docs do repositório, rodar tsc, testes e build local
- revisar, reprovar, devolver ajustes, aprovar e juntar o card na branch de trabalho quando provas, revisor e mescla estão verdes
- commit local, push e PR em branch que não é `main`/`master`
- descartar mudança não commitada da pasta principal, a pedido de funcionário pela rota do Club, só no que o servidor prova (já está no destino; ou é só da conversa de quem pede, em "sem travas" com a "automação total" do projeto ligada), sempre com cópia de segurança e Desfazer
- registrar follow-up (quem decide se vira card segue a regra do follow-up)
- gravar em "Lições da revisão" a regra que saiu de um 🔴, como o pedido de revisão orienta (única exceção à trava do guia abaixo)

Nunca sozinho (pede ao dono, com bônus e ônus, e espera):
- mesclar na `main`, publicar versão (tag, release) e qualquer deploy
- `push --force`, reescrever histórico, apagar branch remota
- instalar, trocar ou remover dependência
- apagar dados, o quadro, conversas ou a memória de outro funcionário
- ler, mover ou gravar segredos (`.env*`, chaves, `undefined/secrets/`)
- gasto pago, publicidade ou serviço externo novo
- mudar este guia (`SPEC.md`) fora de "Lições da revisão": propõe, o dono decide
- reiniciar ou atualizar o Claudio's Club. Exceção: se o dono ligar, uma vez e na tela dele, "atualizar sozinho quando todos estiverem livres", o Club aplica só a versão já publicada, só com o vigia e só quando ninguém está em turno nem com segundo plano; deixa o aviso "atualização feita" até o dono ver. Desligado por padrão; falha vira aviso e não repete a mesma versão. Mudança própria do dono nunca é descartada por esse caminho: o `UpdateBlockedError` vira aviso e ele decide no Atualizar, com a lista
- descartar mudança não commitada que o servidor não prova ser da própria conversa (autoria desconhecida ou de outra conversa): vai ao dono como card de aprovação; autorização escrita no chat nunca vale


## Glossário

<!--
Termos do projeto e o que significam, para todos falarem a mesma língua.
-->
Funcionário - Agentes com memória persistente que exerce um cargo dentro de um projeto, não confundir com agente básicos (executor, revisador etc) ou skills.

## Decisões

<!--
Cada decisão com data e o porquê.
Ex.: 2026-11-06: SQLite, porque o cliente não tem servidor de banco.
-->

- 2026-11-25: cada funcionário tem duas memórias: a do projeto (só daquele projeto) e a pessoal (a mesma em todos os projetos dele). As duas são editáveis pelo próprio funcionário durante a conversa e pelo usuário na ficha. A pessoal existe para levar o que ele aprendeu de um projeto para outro. Não há memória compartilhada entre funcionários diferentes.
- 2026-11-25: projeto sigiloso usa funcionário exclusivo, mas isso é só recomendação e nada bloqueia. Trazer um funcionário existente avisa que a memória pessoal vai junto. A responsabilidade de reaproveitar o funcionário depois é do usuário.
- 2026-11-25: estilo de comunicação trata do jeito de escrever no chat, e roteiro trata do jeito de trabalhar. "Ponytail" (código mínimo, inspirado em github.com/DietrichGebert/ponytail, MIT) é roteiro, com texto próprio e não o plugin original, porque assim vale igual no Claude e no Codex e não depende de terceiro. Atalho com limite conhecido leva o marcador `ponytail:` no comentário.
- 2026-11-26: plataforma é desktop-first, com i18n em pt-br prioritário. O layout é pensado para desktop; o celular segue utilizável (responsivo), e a prova a 360 px só é exigida quando o critério de pronto pedir.
- 2026-12-03: o fluxo roda sem intervenção do dono no que a seção "Automação" diz "Pode sozinho"; o que ela lista em "Nunca sozinho", ou não deixa claro, espera o dono. O histórico do card não é vetorizado: cada etapa deve gravar um resumo estruturado (decisão, motivo, itens reprovados) e o detalhe fica disponível sob demanda (a implementar: t-12e11e, t-4ce360, t-61ced7), porque o histórico de um card é pequeno e ordenado, e busca por semelhança perderia a ordem e exigiria modelo de embedding (dependência e carga na máquina).
- 2026-12-21: atualizar o Club sozinho é exceção a "Nunca sozinho" e só existe se o dono ligar a opção `autoUpdateWhenFree` (desligada por padrão; só ele altera, pela tela). Aplica só versão já publicada (tag), só com o vigia, e só no primeiro momento em que nenhuma conversa está em turno ou com segundo plano, nenhuma mensagem está a caminho e nenhuma operação do próprio Club (mescla, testes, fila de commits, versão, despacho de deploy) está em curso, por 15 s seguidos; uma conversa que só espera resposta ou permissão do dono não conta (volta sozinha). Fecha o Club para trabalho novo antes de mexer no git e no npm, e o `npm install` da versão publicada faz parte do que o dono autorizou ao ligar. Deixa o aviso "atualização feita" (de, para, novidades) até o dono ver; falha (pasta suja, rede, divergência, merge, npm) vira aviso visível e o automático não tenta de novo a mesma versão. Arquivo do Club mudado à mão que a versão não tem (`UpdateBlockedError`) nunca é descartado por esse caminho, manual ou automático: o aviso diz que há mudanças locais e manda ao Atualizar, que mostra a lista e só descarta com a confirmação do dono (só o que a versão já traz sai sozinho, com cópia de segurança); ambos os botões de Atualizar (`POST /api/update` e `/api/update/discard`) recusam durante a aplicação e abandonam a espera. O Reiniciar e o Atualizar do dono também ganham "quando todos ficarem livres" (segura trabalho novo, tem prazo, "aplicar agora" e cancelar). Porquê: reiniciar com gente trabalhando corta turnos e gasta o limite de uso de novo (a conversa cortada volta e relê tudo). Aplicar a atualização pelo vigia, em vez do servidor, ficou para depois.
- 2026-12-03: prioridade entre projetos por peso (alta, média, baixa), que divide as vagas de conversa, a fila de testes e a cota dos motores; projeto baixo que espera demais sobe de nível (envelhecimento) e o dono pode marcar um card como urgente, que passa à frente. Nada interrompe um turno em andamento, e o esforço segue o peso do card, não o do projeto. Ainda não implementado (hoje só há prioridade por mensagem): o card entra depois que a parada de card com motivo e a integração visível do código fecharem.
- 2026-12-21: funcionário descarta mudança não commitada da pasta principal só pela rota do Club (`POST /api/projects/:id/discard`, com o token da conversa); o git cru (`reset --hard`, `checkout`/`restore`, `clean`, `stash`) segue barrado pelo hook, cuja mensagem aponta a rota. Existe porque a regra de segurança tem de dar dimensão de responsabilidade, não impedir quem escolheu a automação total. O servidor decide por risco e o pedido é inteiro (o pior veredito manda): **automático** só o que ele prova (a mudança já está no destino, ou é só desta conversa pelo registro de edições que ele mesmo faz, em `bypassPermissions` com a "automação total" do projeto ligada); **aprovação** (card do dono, uso único, presa aos arquivos, ao conteúdo e ao HEAD, vale 1 h) para autoria desconhecida ou de outra conversa e para quem não está em "sem travas"; **espera** (409, tentar de novo) se outra conversa viva edita o arquivo; **bloqueio** (409) para segredo (`.env*`, `*.pem`, `*.key`), ignorado pelo git, fora do repositório, symlink, merge/rebase em andamento ou cópia que falhou. Antes de descartar há cópia byte a byte em `~/.myco/backups/discard/` (30 dias), quarentena por `rename` atômico e conferência de hash; o histórico guarda quem pediu, o motivo, os arquivos, a decisão e a cópia; o Desfazer é só da tela do dono e recusa sobrescrever arquivo que mudou depois (grava ao lado, `.descartado`). Quem é, a autonomia e a autoria vêm do servidor (token, modo do processo, fluxo das ferramentas Edit/Write/MultiEdit e `add` do Codex), nunca do corpo do pedido, da ficha ou do transcript; edição por shell nunca prova autoria. Disjuntor: mais de 5 pedidos automáticos ou 40 arquivos por conversa numa hora mandam tudo ao dono. A "automação total" é por projeto, padrão LIGADA, gravada e assinada em `~/.myco/discard/` (fora do projeto e negada à ficha e ao Codex), só a tela do dono muda; arquivo ilegível ou adulterado a desliga. Limite conhecido: o Claude em "sem travas" com shell lê o cofre e poderia forjar autoria ou o destino; a rota não lhe dá mais poder do que o shell dele já tem, e o descarte cai na quarentena, na cópia, no disjuntor e no Desfazer.

## Dúvidas em aberto

<!--
O que ainda não foi decidido. Quando resolver, passe para Decisões.
-->

- 2026-12-03: ideias para depois, ainda sem card: permissão por funcionário (arquivos, comandos, MCP, servidores) com revisão forte em autenticação, banco e deploy, e cuidado com prompt injection de página ou issue; limite de carga da máquina inteira (testes, builds, conversas); matriz de paridade Claude × Codex com troca automática no limite de uso; backup e restauração do quadro pela tela; reprovação repetida vira proposta de lição para o dono aprovar; projeto novo em minutos (modelo de equipe, assistente do guia, Linux).

## Lições da revisão

<!--
Regras que saíram de um 🔴 da revisão e valem para o projeto todo, uma por linha, com data.
No máximo 15: ao passar disso, junte ou tire as que ficaram velhas.
Ex.: 2026-11-06: toda rota que grava confere o cabeçalho x-myco.
-->

- 2026-11-20: `.myco/` está no `.gitignore`, então o revisor que lê pelo diff não vê os prints: na entrega liste o caminho absoluto de cada print com a hora de gravação e, na rodada de ajuste, regrave-os depois da última edição do CSS.
- 2026-11-20: quando a tela tiver versão celular, nela a ação de decisão do dono (rodapé fixo, Aprovar, Responder) nunca some com o foco em campo ou o teclado aberto; o corpo é que encolhe e rola. "Com o teclado aberto" se prova no navegador nos dois modelos (layout que encolhe: viewport baixo; teclado que só cobre: `visualViewport` reduzido), não só com regra de CSS; no segundo o rodapé precisa seguir `visualViewport` (`client/src/tasks/useKeyboardInset.ts`).
- 2026-11-20 (ampliada 2026-11-21): toda entrega que edita código traz a saída de `npx tsc --noEmit` e a contagem dos testes do tema, mesmo quando o pedido veio pela conversa e não por card; print de tela só vale se for posterior ao último mtime de `client/src/styles.css` (arquivo compartilhado, outras tarefas regravam).
- 2026-11-20 (ampliada em 2026-11-26): teste que simula "parada resolvida" (`stuckState`, caixa, selos derivados) parte de um estado resolvido de verdade (revisão aberta, veredito, resposta dada), não de tirar só o campo que causou a parada. Trava de retomada preserva Cancelar e Pronto quando autorizados. Teste as duas decisões com o card já parado.
- 2026-11-25 (substitui a de 21/11): card com cópia (worktree do card ou do funcionário) edita TUDO nela, `docs/uso/` e `client/public/manual.html` inclusive, e nunca aplica à mão na pasta principal: a revisão lê a cópia (`codeAt`) e o Club junta na aprovação; documentação aplicada na principal suja o checkout e trava a mescla automática. Só quem trabalha SEM cópia (opção desligada, sem git, card automático, card já começado no principal) edita a principal, e aí o diff dela é o que a revisão lê.
- 2026-11-21: critério "o botão X faz Y" se prova acionando o handler (onClick/onSubmit) e conferindo a chamada que sai (rota e corpo), não só o HTML renderizado; sem jsdom, use o despachante de hooks mínimo de `tests/followUpDecideFlow.test.ts`. Botões de ação fora do `ActionBar` seguem a mesma ordem (secundárias primeiro, a primária por último no DOM; na versão celular a primária ocupa a largura, embaixo), conferida em cada estado (fechado e aberto).
- 2026-11-28: diálogo novo aberto sobre tela que já escuta Esc no `document` (quadro, detalhe) entra no guarda desse listener e nas dependências do efeito; senão um Esc fecha os dois. Regra pura em `client/src/tasks/boardEscape.ts`, testada com o diálogo aberto.
- 2026-11-21: regra de token de CSS (fonte, cor, espaçamento) cobre também o shorthand (`font: 700 9px`); varra e teste todas as formas, não só a declaração isolada (`font-size:`).
- 2026-11-24: passo do `tick` que decide pelo quadro e só depois lê o git/rede (ex.: `autoLeft` → `redoDone` em modo `auto`) tem de gravar a tentativa em TODA saída que chega à leitura cara e não faz nada (sem mudança, já no HEAD, erro); recusa "comum" que não grava deixa o candidato verdadeiro e o tick repete a leitura a cada volta. O teste conta as chamadas da leitura (`vi.mock` com `vi.fn(original)`) em ticks seguidos.
- 2026-11-24: todo caminho que leva um card a "pronto" (coluna pelo dono ou API, aprovação do revisor, mescla automática) tem de passar pela junção do código quando ele está numa worktree, e a junção que não pode rodar deixa o card fora de "pronto" COM o motivo e tenta de novo sozinha (`approveCardByOwner`/`mergeOne` em `server/tasks.ts`); entregar só o caminho que dá 409 reabre o caso de 23/11 (card Finalizado com commit fora do principal). Entrega de função com critério de aceite numerado leva um teste com git real por item, no mesmo commit.
- 2026-11-24: texto novo em `server/deliveryRules.ts` (rubrica, `REQUIRED_PROOFS_LINE`) entra na ficha do gestor, inclusive a do Codex, que não pode ter `pesquisador|executor|revisor` (`tests/codexEngine.test.ts:1052`): diga "quem executou" ou "o funcionário"; ao mexer em texto de ficha rode `tests/codexEngine.test.ts` junto com `tests/deliveryRules.test.ts` (que agora guarda as palavras nos dois textos).
- 2026-11-25: na entrega, a prova (a linha do `tsc`, os arquivos de teste com a contagem de cada um) vai na própria linha do critério, nunca "ver item N abaixo": quem revisa vê só o começo do texto e o resto sai cortado, e critério sem prova visível reprova. Teste que falhou por tempo esgotado sob carga entra na entrega com o motivo e a rodada isolada que passou.
- 2026-11-25: critério de print "A e B lado a lado ou em sequência" pede UMA imagem com os dois, não um arquivo por coluna; no quadro a 360 px as colunas rolam na horizontal, então no harness de print empilhe as colunas por CSS (diga na entrega que o empilhamento é só do print).
- 2026-11-23: ao mudar o que toda conversa recebe por padrão (mcp.json, `--allowedTools`, ficha), rode TODOS os testes que leem `mcp.json`/`chatSpawn`/`prepareRun` (`grep` em `tests/`), não só os que citam a função alterada: o `codexConsultor.test.ts` esperava "sem MCP = null" e ficou velho.
- 2026-12-02: todo caminho que abre conversa em outro motor (troca automática, envio que muda de motor) confere a trava de consumo do motor de destino, não só a do override da conversa: a rota checa só o motor do override, então o que cai fora dele (Claude barrado numa conversa trocada para o Codex) passa pela conferência própria do caminho (`checkUsage` em `server/directFallback.ts`).

- 2026-11-26: rodada de testes (`runTests`) só é julgada pelo resumo do vitest quando o resumo é o fim do comando: uma chamada só do vitest, por LISTA DE PERMISSÃO (`vitest`/`npx vitest`/`.bin/vitest`, ou `npm test` cujo script é só `vitest …`; pnpm, yarn, make, `node script` e o resto ficam de fora), sem `&&`/`||`/`;`/`|` nem `pre`/`post`, e nenhuma saída depois da linha `Duration` (fora os avisos de fechamento do próprio vitest); encadeado, `posttest` ou segunda rodada ficam como antes (`singleVitestRun`, `TestScan.greenSummary`). Atalho que aprova pelo que já foi impresso precisa de teste com a etapa seguinte viva e em silêncio.

- 2026-11-25: classificar mensagem por origem (quem enviou), nunca só pelo texto: o que decide o balão (usuário × plataforma) é uma marca posta pelo servidor (`[MyCo]`, `platformTaskText` em `server/chat/items.ts`), e o mesmo texto digitado pelo usuário tem que seguir como dele (teste com os dois casos).
- 2026-11-27: no Windows, PID não identifica processo: o `ParentProcessId` aponta para o PID do pai mesmo depois que ele morre, e esse PID pode ser reutilizado. Antes de matar um processo achado pela lista (filho, neto, raiz registrada), conferir a data de criação: o filho nasceu depois do pai, e a raiz é a mesma (data igual). Sem a data, não mata.

- 2026-11-27: trava de dono (posse de projeto, `server/projectOwner.ts`) nunca deixa "quem chegar primeiro" registrar o que ainda não tem dono: o ambiente de teste roda o mesmo código e chega antes; só a casa padrão (`~/.myco`) registra, e a prova cobre a ordem teste → principal, não só principal → teste.
- 2026-11-27: o que a tela diz sobre um estado (servidor reiniciando × parou) sai da mesma fonte (`client/src/serverStatus.ts`) em todo lugar: aviso, erros das ações e modais; teste com o limite vencido, não só o aviso.
- 2026-11-27: aviso que explica um estado ("por que parou") se prova no fluxo inteiro do usuário: onde nasce, em que tela aparece naquele momento (a subida que o produz é a que redireciona) e quando some (parada de propósito, cópia velha em cache); teste a página rodando (`tests/startPageExit.test.ts`), não só o texto renderizado.
- 2026-12-21: quem fecha o Club para trabalho novo (`chats.closing()`) fora do `shutdown` (atualizar sozinho, reiniciar quando livre) segura também o "continue", o despertador e a retomada (`holdOr` nos três `AutoContinue`) do fechamento até a reabertura, e o `AutoContinue` não apaga a pendência de um envio recusado por `ChatClosingError`: sem isso o despertador se perdia e o `failed` chamava `tasks.onTurnDone` como se o turno tivesse acabado. Prova: `apply` pendente com `holdOr(gate, …)` devolvendo true e voltando a false (`tests/applyWhenFree.test.ts`).

## Desempenho: regras que não podem voltar atrás

O Claudio's Club roda numa máquina comum (Windows, 4 núcleos, HDD, pouca RAM livre) ao lado de vários agentes. Em 22/11/2026 o servidor chegou a
responder rotas triviais em 30 s e arquivos estáticos em 99 s. As causas medidas estão abaixo, com a regra que impede cada uma de voltar. Quem mexer
nessas áreas confere a regra antes de entregar; mudar uma delas pede medição (antes e depois) no pedido de revisão.

### 1. O quadro (`.myco/tasks.json` e o arquivo morto) é lido uma vez por versão do arquivo

- O quadro são dois arquivos: o ativo (`.myco/tasks.json`) e o arquivo morto (`.myco/tasks-arquivo.json`), com as tarefas fechadas (prontas ou canceladas) sem mudança há mais de 6 h (`MYCO_COLD_AFTER_HOURS` troca). O ativo é regravado inteiro, com fsync, a cada mudança; o morto quase nunca muda.
- Toda leitura passa por `readTasks` (os dois arquivos juntos, cada um guardado por versão do arquivo: mtime, ctime, tamanho e inode) ou por `readActiveTasks` (só o ativo). Não ler nenhum dos dois por outro caminho em rota ou rotina.
- `readActiveTasks` só em caminho que olha tarefa aberta e não procura tarefa por id vindo de fora, nem dependência, pai/filho, idempotência ou pronta com pendência (commit, vaga de escrita, aviso da caixa). Na dúvida, `readTasks`: a cancelada do morto ainda bloqueia quem espera por ela.
- Toda gravação passa por `mutate` (que descarta o guardado do arquivo gravado). Nunca gravar nenhum dos dois fora dele. A mudança de arquivo segue a ordem de `writeBoard`: o morto ganha a tarefa (e a cópia dele sai) antes de o ativo perdê-la; o ativo ganha a reaberta antes de o morto perdê-la. Em nenhum instante, nem numa queda de energia, a tarefa fica fora dos dois; repetida nos dois, vale a do ativo. Tarefa do morto que muda volta ao ativo: a única gravação que decide é a do ativo.
- Entrada no morto no máximo uma vez por hora por projeto; saída na hora. Quem lê durante uma mudança de arquivo recebe o quadro de antes dela, sem esperar as gravações.
- Tarefa lida nunca é alterada no lugar: sempre objeto novo (`{ ...t, campo }`). O guardado é o mesmo para todos os leitores; nos testes ele vem congelado e a alteração no lugar quebra o teste. As do morto vêm congeladas sempre: a gravação descobre o que mudou nele pela identidade dos objetos.
- Arquivo mexido há menos de 3 s não é guardado (o mtime do Windows anda em degraus de ~15,6 ms: duas gravações seguidas de mesmo tamanho dariam a mesma versão).

*Por quê:* o arquivo passa de 5 MB; reler e refazer o parse a cada listagem, rodada da fila e mudança era o maior gasto de CPU do servidor. Com o fsync (regra 6), regravar os 6,3 MB custava 204 ms (mediana no HDD); só o ativo (0,23 MB, em 24/11/2026), 67 ms.

### 2. Caminho quente sem varrer transcripts

- Achar a pasta de um projeto e a lista de projetos do quadro no caminho das tarefas usa `adapter.projectPath` / `adapter.boardProjectIds` (só a descoberta e um `access`).
- `adapter.listProjects()` (que faz `stat` de todo transcript do `~/.claude/projects`, mais de mil arquivos) não entra em caminho chamado por tarefa, por cartão ou por polling.
- Rota de polling que precisa da lista de projetos (caixa, aviso de commit, turnos, `/api/git`, agendamentos) usa `projectsLite()` (`adapter.listProjectsLite`: id, pasta, nome, existe, worktree; só a descoberta e um `access` por pasta). O `listProjects` completo fica no `/api/board`, no `/api/projects` e no que o dono pede. Em 25/11/2026 a caixa (a cada 5 s) refazia o resumo quase a cada leitura (~1.350 `stat`), e com o disco ocupado até o `/api/live` (2 ms de trabalho) levava 4,5 s. Trava: `tests/projectsCache.test.ts`.
- O `/api/board` lê o começo e o fim de cada transcript **uma vez por versão do arquivo** (`transcriptFacts` em `server/adapters/claude/sessions.ts`, com a mesma janela de 3 s da regra 1). O que muda sem mexer no transcript (ao vivo, `custom-title.json`, subagents) é lido a cada montagem e não entra no guardado.

*Por quê:* o `stat` em rajada ocupava o pool de I/O do Node, e a leitura e a gravação do quadro ficavam esperando atrás dele. Em 23/11/2026 o `/api/board` era a rota mais lenta (até 5,7 min com o HDD 100% ocupado): cada montagem relia 2 × 64 KB de ~600 transcripts.

### 3. Git e CLIs nas leituras da tela: uma vez por projeto, com teto e prazo

- Leitura de tela (caixa, contador de commits pendentes, aviso de commit parcial, estado do git das salas) consulta o git **uma vez por projeto por leitura**: o estado do repositório e o `status` de todos os caminhos juntos, divididos entre os cartões e entre os chamadores que perguntam ao mesmo tempo. (No aviso de commit parcial: t-56749a, em revisão. Na caixa, o `pendingChanges` do resolvedor: `planejado`.)
- Proibido: git por cartão, por aviso ou por item dentro de `Promise.all`. Com 49 avisos, isso eram ~540 `git.exe` por leitura, três leituras ao mesmo tempo, a cada 30 s.
- `planejado` Processo externo de fundo (git das leituras, `claude auth status`) tem teto de quantos rodam juntos, prazo de execução que mata o processo e prazo de espera: quem passou do prazo desiste sem rodar, em vez de acumular. (Hoje o teto existe só nas leituras do aviso de commit, na t-56749a, em revisão.)
- `planejado` Quem desiste por prazo (`settleWithin` e afins) não deixa processo rodando por trás. A leitura seguinte não abre outra por cima da que ainda roda: junta-se a ela.
- O que o dono pede (commit, mesclar, painel de código, `@` arquivos, começar tarefa) não espera trabalho de fundo.
- CLI pesado consultado pela tela guarda o resultado: o `claude auth status` vale 5 min; só o fluxo de login pede de novo na hora (`fresh`).

*Como conferir:* com o app aberto e o quadro parado, contar os `git.exe` vivos (devem ser poucos, nunca dezenas) e olhar o log `[lento]`.

### 4. Polling da tela não pode crescer com o tamanho do quadro

- Rota chamada em polling (a cada 3 a 20 s) responde do que já está em memória ou com custo fixo por projeto, nunca proporcional ao número de tarefas com processo externo.
- Leituras estáveis no cliente (`client/src/api.ts`): resposta com o mesmo texto devolve o mesmo objeto (tarefas, filas, consumo), e o React não redesenha. O `board` fica de fora de propósito: o redesenho dele atualiza o "há X min".
- GETs iguais em voo dividem uma ida ao servidor; toda escrita muda a geração, e a releitura depois de gravar nunca recebe a resposta de um GET que saiu antes.
- O quadro de tarefas limita os grupos longos (Pronto, arquivadas, canceladas: 40 por vez, com "Mostrar mais"). As colunas de trabalho em andamento ficam inteiras. O relógio de 30 s mantém o tempo relativo certo.

### 5. Rotinas periódicas sem reentrada

- A rodada da fila de tarefas (60 s) roda uma por vez. Rodada presa há mais de 10 min é liberada com aviso no log, para não desligar a rede de segurança.
- Rotina nova com `setInterval` que faz I/O ou sobe processo segue o mesmo padrão: uma de cada vez.

### 6. Gravação atômica tolerante ao Windows e à queda de energia

- O rename do `writeAtomic` tenta por pelo menos ~3 s (backoff com jitter) antes de desistir: no HDD, o antivírus segura o destino por mais que meio segundo. A desistência vai para o log; ela nunca é silenciosa.
- O `writeAtomic` força os dados no disco (`sync`) **antes** do rename. Sem isso, uma queda de energia logo depois deixa o arquivo com o tamanho certo e só zeros: em 23/11/2026 o `tasks.json` do MyCo (6,3 MB) voltou assim, e só foi recuperado varrendo o disco inteiro. Custo medido no HDD para esses 6,3 MB: de 22 para 205 ms por gravação (mediana). Encolher o arquivo (tirar as tarefas prontas antigas) é o que baixa esse custo; tirar o `sync`, não. Foi o que o arquivo morto fez (regra 1).
- Quem vai gravar o quadro lê de forma estrita (`readTasksForWrite`): arquivo preso que não solta vira `StateBusyError`, e quadro que não lê como lista vira `BoardCorruptError`. Nunca `[]`. Antes, as duas viravam lista vazia, e a gravação seguinte trocava o quadro inteiro por quase nada.
- O quadro tem cópias em `.myco/backups/tasks/` (no máximo uma a cada 10 min; ficam as 6 mais novas e a última de cada dia por 7 dias). Arquivo que não lê como lista é guardado ao lado (`tasks.json.corrompido-<data>`) e volta a cópia boa mais nova, ou a última versão lida pelo servidor. Sem nenhuma das duas, as gravações são recusadas até o arquivo ser consertado. Qualquer desses casos vira aviso na caixa "precisa de mim" (`server/boardGuard.ts`).
- O arquivo morto tem a mesma proteção, com cópias em `.myco/backups/tasks-arquivo/`: uma a cada entrada de tarefa nele (sem o limite de 10 min, e antes de a tarefa sair do ativo; sem a cópia, a entrada fica para depois). Morto que já existiu (tem cópia) e sumiu conta como estragado e volta da cópia. Estragado sem conserto trava o quadro inteiro, como o ativo: nada aparece e nada é gravado (sem ele, a fila liberaria quem espera por uma cancelada que está nele). Para zerar o quadro de propósito, com o servidor parado, apague também `.myco/backups/tasks-arquivo/`.

### 7. Estáticos e subida

- `/assets/` (nome com hash do build) é imutável por 1 ano; o resto (`index.html`, `sw.js`, ícones) é `no-cache` com ETag/Last-Modified e responde 304. O imutável é decidido pelo caminho já resolvido, nunca pelo texto pedido.
- Sem compressão: o servidor só escuta no loopback (127.0.0.1); comprimir só atrasaria a primeira carga.
- O vigia e o `daily` sobem o servidor com `UV_THREADPOOL_SIZE=16` (respeitando valor já definido).

### 8. Medir antes de mudar

- Pedido acima de 2 s vai para o log como `[lento] MÉTODO caminho status em N ms`, sem a query (pode levar código ou token) e sem o SSE.
- Mudança que afeta essas regras traz no pedido de revisão o número de antes e de depois: tempo da rota, processos git por leitura, atraso do event loop.

### 9. Testes em camadas

- Na entrega e na mescla, com vitest e a lista dos arquivos mudados, rodam só os testes ligados a eles: `vitest related … --passWithNoTests --maxWorkers=2` (`scopedTestCommand` em `server/taskCode.ts`). A suíte inteira roda no CI do PR e no botão "rodar testes" do cartão. `MYCO_FULL_TESTS=1` força a suíte inteira.
- Fora do CI, a suíte do Club roda com no máximo 2 processos de teste (`maxWorkers` no `vitest.config.ts`; `MYCO_TEST_WORKERS` troca o número).
- **Toda rodada de testes espera a vez na fila de validação pesada**, com arquivo ou filtro também (`isHeavyCommand` em `scripts/hooks/heavy-lock.mjs`). "É a suíte inteira?" é outra pergunta (`isFullSuiteCommand`), usada pela nova rodada só dos arquivos que falharam. Só o que não roda teste (`vitest list`, versão, ajuda) passa direto.

*Por quê:* a suíte inteira (372 arquivos, ~6.800 testes) levava de 10 a 30 min por entrega nesta máquina, duas vezes por tarefa (entrega e mescla). Com 3 processos de ~350 MB ao lado dos funcionários, o Windows paginava no HDD. No CI ela roda em ~3 min. Em 25/11/2026, três funcionários rodavam "só este arquivo" ao mesmo tempo, fora da fila (~1 GB cada), mais uma suíte do Club.

### 10. Conversa parada sai quando falta memória

- Com a RAM livre abaixo do `minFreeRamGb` da config (o mesmo mínimo da fila), a rodada do `reap` (a cada minuto) fecha a conversa parada há mais tempo, uma por rodada, sem esperar os 15 min (`server/chat/memoryPressure.ts`). Parada é sem turno, sem pergunta ou permissão pendente e sem tarefa em segundo plano, e há mais de 2 min. A sessão fica no disco: a próxima mensagem reabre.
- Conversa de tarefa (trabalho, revisão, deploy) parada fecha em 2 min (`TASK_CHAT_IDLE_MS`): o próximo passo dela vem do Club, minutos ou horas depois. A sua conversa, e a de card automático, seguem com 15 min.
- Antes de abrir um processo novo do Claude com a RAM curta, a abertura fecha até 2 conversas paradas e espera elas saírem (`makeRoom`, com teto de espera). O pedido de revisão novo não fecha nada: recusa com "aguardando memória" **antes** de preparar a conversa, e o `retryReviews` tenta de novo com backoff. O Codex fica fora: parado, ele não segura processo.
- Conversa fechando (`isClosing`: o processo ainda não saiu) não recebe nada: quem vai mandar espera sair e reabre. Duas aberturas da mesma conversa ao mesmo tempo dividem um processo só (`ChatManager.opening`).

*Por quê:* cada conversa aberta segura o Claude Code (~580 MB) até 15 min depois do último turno. Em 25/11/2026, 7 conversas abertas (4 paradas) numa máquina de 8 GB: 16,6 GB em uso, disco 0% ocioso e até 4 mil páginas por segundo no HDD.

### 11. Quem o sistema mata quando falta memória (Linux, systemd do usuário)

- O Club nunca roda como um bloco só. O `systemd-oomd` mata a **folha de cgroup** mais pesada de `app.slice` (pressão de memória acima de 50% por 20 s); se vigia, servidor e conversas dividem um escopo, ele mata os três de uma vez e ninguém religa. Por isso, no Linux com systemd do usuário (`server/scopeCommand.ts`): o **vigia** (`scripts/daemon.ts`) roda no próprio escopo `app-claudios-<hora>` com `ManagedOOMPreference=omit` e `OOMPolicy=continue`; o **servidor** no dele (`app-claudios-server-<hora>`, `avoid`); cada **conversa do Claude** no dela (`app-claudios-chat-<casa>-<hora>-<sessão>`, `--scope`: mesmo PID, mesmo grupo de processos, `killTree` segue valendo). O vigia se põe no escopo sozinho quando não está num (login automático, `npm run daemon`).
- **Consequência aceita:** com o Club dividido, o sistema pode escolher outro programa do usuário (o navegador, por exemplo) em vez do Club quando a memória acaba. Isso não bloqueia nada e não é bug. O `omit` só vale para pressão de memória: para kill por swap o oomd só respeita o marcador em cgroup de root, então o vigia e o servidor não ficam imunes (são pequenos e raramente são o maior uso de swap). O Codex abre um processo por mensagem e fica no escopo do servidor.
- O escopo da conversa **nunca** impede a conversa de abrir: liga só com `MYCO_CONV_SCOPE=1` (o vigia põe quando ele mesmo está num escopo; `MYCO_SCOPES=0` desliga tudo) e depois de uma sonda bem-sucedida (a cada 5 min, `ScopeSupport`). `systemd-run` ausente (ENOENT), saída antes do claude (sem a linha "Running as unit" no stderr) ou sem confirmação em 10 s: a conversa abre de novo, na hora, sem escopo, a escrita que ficou sem o claude é refeita, a sonda desliga até a próxima e o `onRelaunch` atualiza o pid do registro de órfãos. O servidor do vigia segue a mesma regra (sobe de novo sem escopo).
- Servidor que morre sem fechar as conversas deixa escopos vivos e sem dono: o `claude` seguiria o turno por conta própria e a retomada abriria outro na mesma sessão (dois processos no mesmo jsonl). Por isso **antes de retomar qualquer conversa** o boot encerra os `app-claudios-chat-<casa>-*` lançados antes dele (`beforeResume` em `bootResume`: SIGTERM, 5 s, SIGKILL); Parar, Reiniciar, sinal de término e `daily stop` encerram os que sobrarem (só quem ficou com a porta, e o `daily stop` só com o vigia de fato parado). A etiqueta da casa (`homeTag(MYCO_HOME)`) impede uma instância de teste de encerrar as conversas da real.
- **Saída anterior não limpa nunca é silêncio.** O vigia grava `run/daemon.session.json` ao subir e a cada 30 s (arquivo temporário + rename, sem fsync: é sinal de vida, não o quadro) e só uma parada de verdade o marca `clean` (laço do vigia terminado, ou `daily stop`, que cobre o `taskkill /F` do Windows). Na subida seguinte, `diagnoseExit` (`server/exitReason.ts`) lê o marcador antes de sobrescrevê-lo: `oom` (o journal do usuário tem o kill do escopo, com a hora), `memory-low` (RAM livre < 8% ou pressão de memória ≥ 30% no último sinal: "provavelmente"), `reboot` (o computador ligou depois do último sinal: só log) ou `unknown`. O motivo vai ao log e a `run/last-exit.json`; o vigia espera o diagnóstico (até 3 s) **antes** de subir o servidor, para o relatório existir quando o Club passar a responder. O `/log.js` o entrega na página de início (`exit` no `window.claudioLog`).
- **Ciclo de vida do aviso "Por que parou" (nasce → aparece → some).** Nasce na subida seguinte, não antes: com o Club parado não há relatório novo. Aparece **quando o Club volta**: a página de início, ao ver o servidor responder (depois do Iniciar), não redireciona se há aviso recente e não visto; fica com o motivo e o botão "Abrir o Claudio’s Club" (`enterApp` em `scripts/start.html`). Vale por 30 min e uma vez por navegador (`localStorage.claudioExitSeen`, marcado no Abrir): o service worker guarda a cópia do `log.js` de uma visita anterior, que não sabe que o usuário parou o Club depois, e sem essas duas travas ela mostraria um aviso velho. Some quando o Club é parado **de propósito**: o fim do laço do vigia (`beat(true)` + `saveLastExit(null)`, **antes** de `log('parado')`, que regrava o `scripts/log.js`) e o `daily stop` (`markCleanStop`) apagam `last-exit.json`; o `/log.js` e o snapshot passam a vir com `exit: null`. Reiniciar pelo botão (só o servidor) não o apaga; 24 h é o teto do arquivo.
- **Implantação:** o botão Reiniciar recarrega o servidor, não o vigia; o `execve` para o escopo e a gravação do marcador são do vigia novo. A divisão em escopos só vale depois de **Parar e Iniciar** (ou reiniciar o computador). Vai na nota da versão e em `docs/uso/01-comecando.md`.
- Com escopo, o stderr do servidor é um pipe para o vigia: o servidor ignora o erro de `process.stderr` (EPIPE se o vigia morrer), senão cairia em vez de seguir no ar como antes.
- Teste do comportamento real em cópia isolada (`MYCO_HOME` e porta próprios), a partir de um `git worktree` fora da pasta de trabalho compartilhada: o vigia real sobe de `dist/daemon.mjs`, `dist/server.mjs` e `scripts/log.js` dela ao reiniciar (e o oomd pode forçar esse reinício a qualquer hora), então ninguém reconstrói esses arquivos por ali.

*Por quê:* em 27/11/2026, às 09:25:09, numa máquina de 3,8 GB, o oomd marcou o `app-claudios-<n>.scope` (1,6 GB, pressão Avg10 72,95) e matou 234 processos de uma vez. O `server.log` não registrou nada (o último registro era das 08:56; o seguinte, o clique em Iniciar às 09:39) e a aba do navegador ficou em "reiniciando" com o app desligado.
