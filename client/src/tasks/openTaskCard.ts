/** Os dois estados do App que abrem o quadro de tarefas já no card: a tarefa a selecionar e o projeto cujo quadro abre. */
export interface TaskCardTarget {
  setJumpTask: (taskId: string | null) => void;
  setTasksFor: (projectId: string | null) => void;
}

/** `open` preso ao projeto da conversa: quem só sabe o id da tarefa (o balão) chega ao card certo. Sem `open`, sem saída. */
export const forProject = (projectId: string, open?: (projectId: string, taskId: string) => void): ((taskId: string) => void) | undefined =>
  open && ((taskId) => open(projectId, taskId));

/** Abre o quadro do projeto com o card da tarefa selecionado (o id do balão "Aberta pela tarefa" e o do ranking de custo). */
export const openTaskCard =
  ({ setJumpTask, setTasksFor }: TaskCardTarget) =>
  (projectId: string, taskId: string): void => {
    setJumpTask(taskId);
    setTasksFor(projectId);
  };
