// A reprovação do revisor só vale com o bloco `[BLOQUEADORES]` válido (t-8934b8): sem ele é falha de protocolo e o executor não recebe nada. As fixtures que só querem "um REPROVADO que decide"
// acrescentam este bloco ao texto; o que o teste afirma sobre o texto em si não muda.
export const BLOCK = '\n[BLOQUEADORES]\nR1 | a.ts:1 | quebrou | rodar o teste da a.ts e ficar verde | bug\n[/BLOQUEADORES]';
