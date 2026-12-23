# Claudio's Club (repo `MyCo`): comandos e travas

No Windows, PowerShell 5.1 (sem `&&`/`||`; encadeie com `;`). No Linux/macOS, o shell é bash. Node >= 22. Visão e regras de produto: `SPEC.md` (não repetido aqui).

## Verificar
- Tipos: `npx tsc --noEmit` (na raiz, cobre server, client e shared).
- Testes do que você mexeu: `npx vitest run <arquivos de teste do assunto> --maxWorkers=2` (ex.: `tests/tasks.test.ts`). Em card com provas automáticas, dentro do turno só os testes que você criou ou alterou (inclusive a mutação); tsc e testes relacionados ficam para as provas do Club. Não use `vitest related` em arquivo do núcleo (`server/tasks.ts`, `shared/model.ts`, `server/index.ts`): puxa quase a suíte inteira (25+ min) e trava a fila de validação de todos.
- Rode tsc e vitest um depois do outro, nunca juntos (pesa a máquina).
- A suíte inteira (`npm test`) roda no CI do PR; localmente só com motivo (`MYCO_FULL_TESTS=1` força no fluxo do Club).
- Vitest roda em `environment: node` (sem DOM): tela se testa por `renderToStaticMarkup`.

## Rodar
- Prova de tela (padrão, para clicar e tirar print no app real): `npm run sandbox` sobe um Club descartável em porta livre, com pasta temporária e cookie próprio (não toca o Club do dono); `--seed` põe um projeto de exemplo, `--stop` encerra as suas, `--stop --all` todas. Detalhes em `docs/prova-de-tela.md`.
- Ver tela em desenvolvimento: `npx vite --port 5173` (o Vite repassa a API ao servidor; é a tela do dono: o navegador dos funcionários não a abre, por nenhum endereço). Não é para prova de tela.
- A porta 4848 só serve o build (`npm run build`), não o código novo.
- Pareamento com a porta do Vite: `npm run pair:dev`.
- Prévia sem servidor: `npm run preview:ui` sobe o front em `127.0.0.1:5199` (porta fixa), sem proxy e sem backend do Club; `/api` é simulado por `scripts/preview/mockApi.ts` com dados fictícios de `scripts/preview/fixtures.ts`. Só serve para o quadro fictício, não para provar uma mudança de tela no app real.

## Travas
- Nunca `npm ci`/`npm install` com o servidor do Club no ar (o binário do `esbuild` fica travado; no Windows, `esbuild.exe`).
- Fora do git: `.myco/`, `PLANO.md`, `.claude/agents/`, `faces/`, `undefined/` (traz `secrets/pairing.key`: nunca vai para commit), `.env*`.
- Nada de segredo no código, no client nem em log; dado sensível só no servidor.
- `main` só recebe PR com o job `test` verde (`.github/workflows/ci.yml`). Nunca force-push.
- Antes de mexer em leitura do quadro, git, processo de fundo ou lista grande: leia "Desempenho: regras que não podem voltar atrás" no `SPEC.md`.
- Mudou comportamento visível: atualize `docs/uso/` e `client/public/manual.html`.
- Cor e espaçamento vêm dos tokens `--*` de `client/src/styles.css`; guia em `docs/design-system.md`.

## Onde fica o quê
- `server/`: servidor (rotas, chat, tarefas, git, Codex/Claude).
- `client/`: tela React/Vite (`client/src`, `client/public`).
- `shared/`: tipos e regras usados por server e client.
- `tests/`: testes vitest.
- `docs/uso/`: manual do usuário; `docs/`: deploy, formatos, design system.
- Mapa da arquitetura (onde fica cada parte): `docs/arquitetura.md`.
- `scripts/`: daily, doctor, bundle, hooks.
