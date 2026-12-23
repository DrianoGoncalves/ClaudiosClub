# Prova de tela

O jeito padrão de provar uma mudança de tela no Claudio’s Club: clicar no app real, num Club descartável, sem tocar no Club do dono.

## Subir

```
npm run sandbox
```

Sobe o servidor e o Vite numa porta livre (a partir de 45100), com `MYCO_HOME` e `MYCO_CLAUDE_HOME` numa pasta temporária `myco-prova-*`. Imprime:

- a URL do navegador limpo: `http://claudio.localhost:<porta>`;
- o arquivo com o link de pareamento.

Ctrl+C no terminal encerra a prova e apaga a pasta.

| Comando | O que faz |
| --- | --- |
| `npm run sandbox -- --seed` | Também cria um projeto de exemplo com 3 tarefas em Aguardar (para prints). Ele fica dentro do `home` da prova (`projeto-exemplo`): a instância registra a posse só do que está no próprio `MYCO_HOME`, e o `--stop` apaga junto. |
| `npm run sandbox -- --link` | Gera um link de pareamento novo da sua prova (o anterior vale 2 min). |
| `npm run sandbox -- --stop` | Encerra as provas suas no ar (só os processos delas) e apaga as pastas. |
| `npm run sandbox -- --stop --all` | Encerra todas as provas no ar, de qualquer sessão. |

"Suas" são as abertas pela mesma sessão do Club (`MYCO_SESSION_ID`); sem sessão, as abertas num terminal. Assim, uma prova de outro funcionário não é encerrada por engano.
| `--port N` / `--vite-port N` | Escolhe as portas (nunca a 4848). |

## Passo a passo

1. Suba a prova e anote a URL impressa.
2. No navegador limpo (o `myco-navegador`), abra o link do arquivo de pareamento. É de uso único e vale 2 min. Não cole o link no chat.
3. Abra a URL da prova no mesmo navegador. Já está pareado.
4. Faça a prova clicando. Tire print só se o critério pedir.
5. Rode `--stop` ao terminar.

Para provar um fluxo inteiro (criar, editar, cancelar) com evidência em disco, use o [piloto](verificacao-no-fluxo-real.md) (`npm run piloto`).

## O que ela não é

- **Não é o Club do dono.** Não vê os projetos dele, o quadro, a chave de pareamento nem o `~/.claude`. A porta 4848 é recusada.
- **Não serve para conversas nem tarefas.** O login do Claude Code é o do usuário, e as conversas gravam no `~/.claude` dele. Não rode chat nem tarefa na prova.
- **Não tem todas as colunas.** O `--seed` cria só Aguardar. Planejando, Fazendo, Revisão e Pronto exigem tarefa rodando.
- **Cookie próprio, mas o host é o mesmo.** O cookie da prova é `myco_pair_prova`; o do Club do dono é `myco_pair`. O cookie vale por host (`claudio.localhost`), não por porta: com nomes diferentes, parear a prova não troca o pareamento do dono. Ainda assim, use o navegador limpo.

## Se não subir

O servidor e o Vite gravam em `<pasta da prova>/logs/` (`servidor.log`, `vite.log`). O caminho da pasta sai na mensagem de erro.

Código: `scripts/sandbox.ts` (CLI), `scripts/sandboxCore.ts` (regras de isolamento), `tests/sandboxCore.test.ts`.
