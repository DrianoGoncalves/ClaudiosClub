# Verificação no fluxo real (piloto)

A prova de que uma mudança funciona no app, dirigindo o Claudio’s Club de verdade e não só `tsc` e teste unitário. Roda num Club descartável (a mesma subida da [prova de tela](prova-de-tela.md)), nunca no quadro do dono.

```
npm run piloto
```

Sai com código 0 se o fluxo, a checagem e as provas de isolamento passam, e 1 se não. Mostra o caminho da evidência e se ela ficou gravada depois da limpeza.

## Mapa de fluxos

| Fluxo | Passos | Estado |
| --- | --- | --- |
| **A. `criar-editar-cancelar`** (piloto) | criar card em Aguardar → editar título → cancelar | feito (`scripts/piloto.ts`) |
| B. criar → entregar → aprovar com motor falso | o motor de tarefa seria um adaptador que devolve resposta fixa | próximo, em outro card, se valer |
| C. entregar e aprovar com motor real | o motor de verdade | fora (ver abaixo) |

### Por que entregar e aprovar ficam fora do piloto

Entregar roda uma conversa do Claude ou do Codex. Essa conversa usa o login do dono e gasta o consumo dele, e a conversa grava no `~/.claude` dele. A prova de tela não roda tarefa por isso (ver [prova-de-tela.md](prova-de-tela.md)). O piloto não sobe motor nenhum. Para cobrir entregar e aprovar sem motor real, o caminho é o fluxo B, com um motor falso. Para acrescentar um fluxo com motor real depois, é preciso aprovação explícita do dono, e o fluxo deve dizer no próprio roteiro que gasta consumo e usa o login dele.

## Como o piloto prova o fluxo

1. **Sobe pronto para uso.** Pasta vazia em %TEMP% (`myco-prova-*`), com porta livre a partir de 45100 (nunca 4848 nem 5173), `MYCO_HOME` e `MYCO_CLAUDE_HOME` temporários, e um projeto de exemplo com 3 tarefas em Aguardar.
2. **Checagem "instância boa para usar".** Saúde do servidor, Vite servindo a tela, pareamento aceito e o quadro da prova com os 3 exemplos. Se algo falha, para aqui.
3. **Dirige o fluxo pela API**, com o cookie de pareamento e os cabeçalhos do navegador (Host, Origin, `x-myco`). Cada passo vai para `passos.json` com o status.
4. **Estado final** pela lista da tela e pelo `.myco/tasks.json` do projeto da prova (o que vale em disco).
5. **Provas de isolamento** (`isolamento.json`):
   - portas da prova diferentes da 4848 e da 5173;
   - `MYCO_HOME` da prova fora de `~/.myco`, `~/.claude` e de `MYCO_HOME`;
   - pasta da prova fora do projeto real;
   - quadro real lido antes e depois, só para leitura (sem lock, sem gravar, sem hash, porque o Club do dono grava o quadro o tempo todo);
   - marcador único do piloto (`piloto-<id>`) ausente no quadro real depois da execução;
   - variação de tarefas do quadro real registrada. Ela é do dono; o que prova que o piloto não gravou nada é o marcador ausente.
6. **Limpeza** só da prova que o roteiro subiu: servidor e Vite pelo PID, confirmado pela linha de comando. Nunca mata por nome de processo. Apaga a pasta da prova e o projeto de exemplo.

## Evidência

Pasta fixa, fora da temporária, então sobrevive à limpeza:

```
%LOCALAPPDATA%\claudios-club-evidencias\<fluxo>-AAAAMMDD-HHMMSS\
  resumo.md          resultado, hora, pasta da prova, limpeza, tabela de passos e isolamento
  passos.json        cada pedido: método, caminho, status, ok, início da resposta
  estado-final.json  estado da tarefa pela tela e pelo arquivo gravado
  efeitos.json       arquivo do projeto da prova, tarefas nele e a lista de arquivos da prova (nome e tamanho, sem conteúdo)
  isolamento.json    quadro real (antes e depois), portas e pasta da prova, cada prova de isolamento
```

A evidência nunca tem o código de pareamento, o cookie nem o conteúdo da chave (a pasta `home/secrets` não entra na lista).

## Formato para acrescentar um fluxo

Um fluxo é um roteiro em `scripts/` com:

- **Nome** (slug, vira o prefixo da pasta de evidência).
- **Passos**: pedido (método e caminho), corpo, status esperado e o que conferir na resposta ou no arquivo gravado. Qualquer status que não seja o esperado para o passo para o fluxo.
- **Checagem de entrada**: o que precisa valer antes de dirigir (como a checagem do A).
- **Efeitos**: o que o fluxo grava e onde, para ser conferido em disco.
- **Declaração de custo**: se roda motor, consumo ou login do dono. Fluxo que roda motor real não entra sem aprovação explícita.

O núcleo (subida, pareamento, limpeza, pasta de evidência, provas de isolamento) é o mesmo. Se o fluxo precisar de algo a mais, ponha no roteiro, não no núcleo.

## Como criar para outro projeto do Club

1. Copie `scripts/piloto.ts` para um roteiro do projeto (ex.: `scripts/piloto-<projeto>.ts`).
2. Troque `mainCheckout()` pelo checkout principal do projeto: é o `realDir`, que o piloto só lê para contar. A pasta de evidência continua em `%LOCALAPPDATA%\claudios-club-evidencias`.
3. Troque o `FLOW` e os passos pelos do fluxo do projeto (formato acima).
4. Mantenha as provas de isolamento e a limpeza por PID. Não as tire para ganhar tempo.
5. Rode uma vez do zero e confira que a evidência existe depois da limpeza.

Código: `scripts/piloto.ts` (roteiro do fluxo A), `scripts/pilotoCore.ts` (regras puras e provas de isolamento), `scripts/sandboxRun.ts` (subida e parada, usada também pelo `npm run sandbox`), `tests/pilotoCore.test.ts`.
