// Exportar/importar a configuração do projeto (formato `claudios-club-project`). Só constantes e tipos: o servidor confere e grava
// (server/staff/projectConfig.ts). Fora do arquivo: tarefas, anexos, cofre, worktrees, skills Globais e segredos.

export const PROJECT_FORMAT = 'claudios-club-project';
export const PROJECT_VERSION = 1;
/** Teto do arquivo inteiro (é também o teto do corpo de qualquer rota, ver server/index.ts). */
export const PROJECT_MAX_BYTES = 4 * 1024 * 1024;
/** Cópias de segurança guardadas em `.myco/config-backups/` (as mais novas). */
export const PROJECT_BACKUP_KEEP = 10;

export type ProjectImportKind = 'ficha' | 'skill' | 'agente' | 'guia' | 'vitrine' | 'quadro' | 'conexao' | 'memoria-pessoal';
export type ProjectImportAction = 'entra' | 'sobrescreve' | 'recusado';

export interface ProjectImportItem {
  kind: ProjectImportKind;
  /** O que o item identifica: id da ficha, nome da skill ou do agent, nome da conexão, id da pessoa, ou o nome da peça (guia, vitrine, quadro). */
  key: string;
  action: ProjectImportAction;
  /** Só em `recusado`: o motivo, em uma frase. */
  motivo?: string;
  /** Diferenças que merecem atenção (privilégio, motor, MCPs, global). Vazio quando não há nada a destacar. */
  flags: string[];
  /** Memória pessoal: vale em todos os projetos da pessoa. */
  global?: boolean;
}

export interface ProjectImportPreview {
  items: ProjectImportItem[];
  /** Algum item foi recusado: a importação não grava nada. */
  blocked: boolean;
  /** Hash do estado atual de tudo o que a importação tocaria; a importação confere antes de gravar (409 se mudou). */
  planHash: string;
  /** Conexões que entram sem credencial: recadastrar a chave (SSH) ou a senha (FTP). */
  recadastrar: string[];
  warnings: string[];
  counts: Record<ProjectImportAction, number>;
}

export interface ProjectImportResult {
  /** Pasta da cópia de segurança (`.myco/config-backups/<data>`), relativa à raiz do projeto. */
  backup: string;
  created: string[];
  overwritten: string[];
  recadastrar: string[];
}
