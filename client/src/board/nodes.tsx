import { mcpName } from '../staff/mcpRefs';
import { Handle, Position, type Node, type NodeProps, type NodeTypes } from '@xyflow/react';
import { Fragment, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { PLAYBOOK_AGENTS } from '../../../shared/agentPresets';
import { colorCss, type GitState, type LiveSession, type StaffProfile } from '../../../shared/model';
import { employeeName, ENTRYPOINT_LABEL, formatAgo, initials, STATUS_LABEL } from '../format';
import { AgentIcon, BranchIcon, ChromeIcon, FallbackModelIcon, GhostIcon, McpIcon, PlayIcon, ServerIcon, SkillIcon, TasksIcon, UserPlusIcon } from '../icons';
import { toneClass } from '../inbox/alertTone';
import { requestInboxFilter } from '../inbox/inboxFilter';
import { NeedsYouBadge } from '../inbox/NeedsYouBadge';
import type { NeedsYou } from '../inbox/needsYou';
import { PausedTag } from '../tasks/ProjectPauseBar';
import { t } from '../i18n';
import { engineName } from '../staff/fallbackEngine';
import { modelObsoleteText } from '../staff/ModelObsoleteNote';
import { SKILL_SCOPE_LABEL, skillLabels } from '../staff/skillRefs';
import { KanbanProgressBar } from '../tasks/KanbanProgressBar';
import {
  HANDLE,
  SIZES,
  type AgentNodeData,
  type BoardNodeType,
  type EmployeeNodeData,
  type HeaderData,
  type ProjectNodeData,
  type RoomNodeData,
  type ShelfNodeData,
  type SkillNodeData,
  type SyncedNodeData,
  type UserNodeData,
} from './layout';
import { type LiveLine } from './liveWho';
import { Sketch, type SketchVariant } from './sketch';
import { showsStatus, useSeenIdle } from './unread';

function Frame(props: {
  id: string;
  type: BoardNodeType;
  variant: SketchVariant;
  selected: boolean;
  className?: string;
  title?: string;
  /** Mostra o "+" (ao passar o mouse) para arrastar e contratar um subordinado. */
  canHire?: boolean;
  /** Largura dada pelo layout (o cabeçalho da sala estica até as bordas); sem ela, a fixa do tipo. */
  width?: number;
  /** Variáveis CSS do cabeçalho (a cor da parede). */
  style?: CSSProperties;
  /** Cabeçalho: onde sai a linha para a coluna de recursos (px da esquerda). */
  sideAt?: number | null;
  children: ReactNode;
}) {
  const w = props.width ?? SIZES[props.type].w;
  const h = SIZES[props.type].h;
  return (
    <div
      className={`bn bn-${props.type} ${props.selected ? 'is-selected' : ''} ${props.className ?? ''}`}
      style={{ width: w, height: h, ...props.style }}
      title={props.title}
    >
      <Sketch variant={props.variant} width={w} height={h} seed={props.id} />
      <Handle id={HANDLE.top} type="target" position={Position.Top} isConnectable={false} />
      <Handle id={HANDLE.leftIn} type="target" position={Position.Left} isConnectable={false} />
      <Handle id={HANDLE.leftOut} type="source" position={Position.Left} isConnectable={false} />
      <Handle id={HANDLE.rightIn} type="target" position={Position.Right} isConnectable={false} />
      <Handle id={HANDLE.rightOut} type="source" position={Position.Right} isConnectable={false} />
      <div className="bn-body">{props.children}</div>
      <Handle id={HANDLE.bottom} type="source" position={Position.Bottom} isConnectable={false} />
      {props.sideAt != null && (
        <Handle id={HANDLE.side} type="source" position={Position.Bottom} isConnectable={false} style={{ left: props.sideAt }} />
      )}
      {props.canHire && (
        <Handle
          id={HANDLE.hire}
          type="source"
          position={Position.Bottom}
          className="bn-hire"
          title={t('board.dragToHire')}
        >
          +
        </Handle>
      )}
    </div>
  );
}

/** `size`/`variant` só mudam fora do organograma (o quadro de tarefas usa o retrato menor, com o traço do estado); mesma foto, mesmas iniciais e mesmo contorno à mão. */
export function Portrait({ id, label, src, ghost, size = 40, variant = 'portrait' }: { id: string; label: string; src?: string | null; ghost?: boolean; size?: number; variant?: SketchVariant }) {
  // O servidor reinicia a cada arquivo salvo em desenvolvimento: uma foto pedida nessa hora falha.
  // Tenta de novo duas vezes; depois, mostra as iniciais em vez do ícone de imagem quebrada.
  const [tries, setTries] = useState(0);
  useEffect(() => setTries(0), [src]);
  const shown = src && tries <= 2 ? (tries ? `${src}${src.includes('?') ? '&' : '?'}retry=${tries}` : src) : null;
  return (
    <div className={size === 40 ? 'bn-portrait' : 'bn-portrait is-mini'} style={size === 40 ? undefined : { width: size, height: size }}>
      {ghost ? (
        <span className="bn-ghost">
          <GhostIcon size={24} />
        </span>
      ) : shown ? (
        <img src={shown} alt="" draggable={false} loading="lazy" decoding="async" onError={() => setTimeout(() => setTries((t) => t + 1), 1500 * (tries + 1))} />
      ) : (
        <span>{initials(label)}</span>
      )}
      <Sketch variant={variant} shape="ellipse" width={size} height={size} seed={`${id}:p`} />
    </div>
  );
}

// O arquivo do retrato mantém o nome ao ser trocado: sem `v`, o `src` não muda e o navegador segue com a foto antiga.
// O `updatedAt` da ficha muda a cada salvar, então o endereço novo força buscar a foto de novo.
export const portraitUrl = (projectId: string, staff: Pick<StaffProfile, 'id' | 'updatedAt'>) =>
  `/api/projects/${projectId}/staff/${staff.id}/portrait?v=${encodeURIComponent(staff.updatedAt)}`;

/** Cor da parede da sala no cabeçalho (`--room-wall`); sem cor escolhida, o CSS usa a parede padrão. */
const headerStyle = (h: HeaderData): CSSProperties | undefined =>
  h.color ? ({ '--room-wall': colorCss(h.color) } as CSSProperties) : undefined;

/** Seta de dobrar/abrir a sala; o clique é tratado no quadro (Board.tsx), pela classe. */
function CollapseToggle({ collapsed }: { collapsed: boolean }) {
  return (
    <button
      type="button"
      className="bn-collapse nodrag"
      title={collapsed ? t('board.openRoom') : t('board.collapseRoom')}
      aria-label={collapsed ? t('board.openRoom') : t('board.collapseRoom')}
      aria-expanded={!collapsed}
    >
      {collapsed ? '▸' : '▾'}
    </button>
  );
}

/** Clique no selo "precisa de você": abre a caixa filtrada pelo recorte que o selo contou (projeto ou funcionário). */
const openNeeds = (needs: NeedsYou | null | undefined, label: string) => {
  const scope = needs?.scope;
  return scope ? () => requestInboxFilter({ scope, label }) : undefined;
};

const resourcesText = (n: number) => t(n === 1 ? 'board.resourceOne' : 'board.resourceOther', { n });

/**
 * Linha abaixo do nome da sala: funcionários com ficha (sem ficha, a parte some, em vez de "0 funcionários"),
 * as conversas ativas (processo aberto) logo depois, recursos quando a sala está dobrada e o aviso de pasta sumida.
 * Vazia: o cabeçalho fica só com o nome.
 */
export function projectMeta(args: Parameters<typeof projectMetaParts>[0]): string {
  return projectMetaParts(args).map((p) => p.text).join(' · ');
}

/** Os pedaços de `projectMeta`, com a chave de cada um: o cabeçalho encaixa as bolinhas das conversas logo depois de funcionários/ativas. */
export function projectMetaParts({ employees, active, resources, collapsed, exists }: { employees: number; active: number; resources: number; collapsed: boolean; exists: boolean }): Array<{ key: 'employees' | 'active' | 'resources' | 'missing'; text: string }> {
  const parts: Array<{ key: 'employees' | 'active' | 'resources' | 'missing'; text: string } | false> = [
    employees > 0 && { key: 'employees', text: `${employees} ${t(employees === 1 ? 'board.employeeOne' : 'board.employeeOther')}` },
    active > 0 && { key: 'active', text: t(active === 1 ? 'board.liveActiveOne' : 'board.liveActiveOther', { n: active }) },
    collapsed && resources > 0 && { key: 'resources', text: resourcesText(resources) },
    !exists && { key: 'missing', text: t('board.folderMissing') },
  ];
  return parts.filter((p) => p !== false);
}

/** Cabeçalho da sala "você", colado nas bordas, como o do projeto. */
function UserNode({ id, data, selected, width }: NodeProps<Node<UserNodeData, 'user'>>) {
  return (
    <Frame id={id} type="user" variant="header" selected={selected} width={width} style={headerStyle(data.header)} sideAt={data.header.sideAt}>
      <div className="bn-header">
        <CollapseToggle collapsed={data.header.collapsed} />
        <div className="bn-header-text">
          <div className="bn-title">{t('board.youTitle')}</div>
          <div className="bn-meta">{t('board.userMeta', { agents: data.agentCount, skills: data.skillCount })}</div>
        </div>
      </div>
    </Frame>
  );
}

/** Cabeçalho da sala: faixa colada nas bordas, na cor da parede, com nome e resumo à esquerda e o estado das conversas à direita. */
export function ProjectNode({ id, data, selected, width }: NodeProps<Node<ProjectNodeData, 'project'>>) {
  const p = data.project;
  // Conversas ativas = as do hover (uma por conversa; o mesmo sessionId com dois processos vivos conta uma vez).
  const active = data.liveWho.reduce((n, l) => n + l.conversations, 0);
  const metaParts = projectMetaParts({ employees: data.employees, active, resources: data.header.resources, collapsed: data.header.collapsed, exists: p.exists });
  // As bolinhas ficam coladas na contagem de conversas ativas (ou, sem ela, no fim de funcionários).
  const dotsAfter = metaParts.some((m) => m.key === 'active') ? 'active' : 'employees';
  const dots = data.live.length > 0 ? <LiveDots live={data.live} who={data.liveWho} awaiting={data.awaiting} /> : null;
  const paused = data.tasks?.paused;
  return (
    <Frame
      id={id}
      type="project"
      variant="header"
      selected={selected}
      className={`${p.exists ? '' : 'is-missing'} ${data.archived ? 'is-archived' : ''} ${data.image ? 'has-image' : ''} ${data.header.color ? 'has-color' : ''}`}
      title={p.path}
      canHire={p.exists}
      width={width}
      style={headerStyle(data.header)}
      sideAt={data.header.sideAt}
    >
      <div className="bn-header">
        <CollapseToggle collapsed={data.header.collapsed} />
        {data.image && <img className="bn-header-img" src={data.image} alt="" draggable={false} loading="lazy" decoding="async" />}
        <div className="bn-header-text">
          <div className="bn-title">
            {p.worktreeOf && <span className="bn-tag">{t('board.worktreeTag')}</span>}
            {data.archived && <span className="bn-tag">{t('board.archivedTag')}</span>}
            {p.name}
          </div>
          {/* O selo "Pausado" fica na linha de baixo, antes do resumo: no título ele tomava o lugar do nome nas salas estreitas (1 funcionário). */}
          {(metaParts.length > 0 || paused || dots || data.needs) && (
            <div className="bn-meta" title={active > 0 ? liveTitle(data.liveWho) : undefined}>
              <NeedsYouBadge needs={data.needs} onOpen={openNeeds(data.needs, p.name)} />
              {paused &&<PausedTag pause={paused} now={Date.now()} className="bn-tag is-paused" />}
              {metaParts.map((m, i) => (
                <Fragment key={m.key}>
                  {i > 0 && ' · '}
                  {m.text}
                  {m.key === dotsAfter && dots}
                </Fragment>
              ))}
              {/* Sem funcionários nem conversas contadas (ex.: só alguém esperando você), as bolinhas ficam sozinhas. */}
              {!metaParts.some((m) => m.key === dotsAfter) && dots}
            </div>
          )}
        </div>
        {/* À direita, em duas linhas: tarefas em cima (com a barra de progresso embaixo do botão); a branch embaixo. As bolinhas das conversas ficam no resumo, ao lado da contagem. */}
        <div className="bn-header-side">
          <div className="bn-tasks-wrap">
            <div className="bn-tasks-row">
              {p.exists && paused && <ResumeChip />}
              <TasksChip tasks={data.tasks} />
            </div>
            <KanbanProgressBar progress={data.tasks?.progress} />
          </div>
          {data.git && (
            <div className="bn-header-status">
              <GitBadge git={data.git} />
            </div>
          )}
        </div>
      </div>
    </Frame>
  );
}

export type StaffTool = 'worktree' | 'browser' | 'servers' | 'canHire' | 'agents' | 'skills' | 'mcps';

const TOOL_ICON: Record<StaffTool, typeof BranchIcon> = {
  worktree: BranchIcon,
  browser: ChromeIcon,
  servers: ServerIcon,
  canHire: UserPlusIcon,
  agents: AgentIcon,
  skills: SkillIcon,
  mcps: McpIcon,
};

/**
 * O que a ficha libera, na ordem dos ícones do cartão, com o texto do tooltip. Agents: os da ficha e os do
 * roteiro dela, como a ficha mostra ao funcionário. MCPs: null = todos os configurados; lista vazia = nenhum.
 * Servidores: só os nomes das conexões (host, usuário e pasta não saem da ficha).
 */
export function staffTools(staff: StaffProfile): Array<{ tool: StaffTool; label: string }> {
  const agents = [...new Set([...(staff.playbook ? PLAYBOOK_AGENTS[staff.playbook] : []), ...staff.agents])];
  const tools: Array<{ tool: StaffTool; label: string } | false> = [
    staff.worktree && { tool: 'worktree', label: t('board.toolWorktree') },
    staff.browser && { tool: 'browser', label: t('board.toolBrowser') },
    staff.servers.length > 0 && { tool: 'servers', label: t('board.toolServers', { list: staff.servers.join(', ') }) },
    staff.canHire && { tool: 'canHire', label: t('board.toolCanHire') },
    agents.length > 0 && { tool: 'agents', label: t('board.toolAgents', { list: agents.join(', ') }) },
    staff.skills.length > 0 && { tool: 'skills', label: t('board.toolSkills', { list: skillLabels(staff.skills, (scope) => t(SKILL_SCOPE_LABEL[scope])).join(', ') }) },
    staff.mcps === null
      ? { tool: 'mcps', label: t('board.toolMcpsAll') }
      : staff.mcps.length > 0 && { tool: 'mcps', label: t('board.toolMcps', { list: staff.mcps.map(mcpName).join(', ') }) },
  ];
  return tools.filter((x) => x !== false);
}

export function FallbackIcon({ fallback }: { fallback?: StaffProfile['fallback'] }) {
  if (!fallback) return null;
  const label = t('board.secondaryEngine', { engine: t(engineName(fallback.engine)), model: fallback.model });
  return <span title={label} aria-label={label} role="img"><FallbackModelIcon size={12} /></span>;
}

function EmployeeNode({ id, data, selected }: NodeProps<Node<EmployeeNodeData, 'employee'>>) {
  const { session: s, staff } = data;
  const ghost = data.ghost;
  const name = staff?.name ?? (ghost ? t('board.ghostName') : s ? employeeName(s) : '?');
  const live = s?.live?.alive ? s.live : null;
  const busy = live?.status === 'busy';
  // Alerta da caixa (vale mesmo com a sessão parada): o contorno usa o tom do mais grave, o mesmo da caixa (`--tone`, posto por `.tone-*`).
  const tone = data.needsTone;
  const waiting = tone !== null;
  const state = data.archived ? 'is-archived' : waiting ? 'is-waiting' : busy ? 'is-busy' : live ? '' : 'is-away';
  const tools = staff ? staffTools(staff) : [];
  const seen = useSeenIdle();
  // O motor recusou o modelo da ficha: ela segue no padrão, mas o cartão fica vermelho até alguém trocar o modelo.
  const obsolete = staff?.modelObsolete ?? null;
  return (
    <Frame
      id={id}
      type="employee"
      variant={waiting ? 'tone' : busy ? 'busy' : obsolete ? 'warn' : 'agent'}
      selected={selected}
      className={`${state}${waiting ? ` ${toneClass(tone)}` : ''}${obsolete ? ' is-model-obsolete' : ''}`}
      title={staff ? `${staff.name} — ${staff.role}` : ghost ? t('board.ghostTitle', { n: ghost.length }) : name}
      canHire={!!staff && !data.archived}
    >
      <div className="bn-agent">
        <div className="bn-portrait-wrap">
          <Portrait id={id} label={name} src={staff?.portrait ? portraitUrl(data.projectId, staff) : null} ghost={!!ghost} />
        </div>
        <div className="bn-agent-text">
          <div className="bn-title bn-title-sm">{name}</div>
          <div className="bn-meta">
            {[
              data.needs && <NeedsYouBadge key="needs" needs={data.needs} compact onOpen={openNeeds(data.needs, name)} />,
              staff && <span key="role" className="bn-role">{staff.role}</span>,
              ghost && ghost.length > 1 && (
                <span key="ghost" className="bn-role">
                  {t('board.ghostConversations', { n: ghost.length })}
                </span>
              ),
              staff?.temporary && (
                <span key="temp" className="bn-temp" title={t('board.temporaryTitle')}>
                  {t('board.temporary')}
                </span>
              ),
              live
                ? /* Delegando agora: para quem (inclui agents embutidos, que não têm nó no quadro). */
                  live.activeAgents &&
                  live.activeAgents.length > 0 && (
                    <span key="deleg" className="bn-delegating" title={t('board.delegatingTo', { list: live.activeAgents.join(', ') })}>
                      → {live.activeAgents.join(', ')}
                    </span>
                  )
                : s
                  ? formatAgo(Date.now() - Date.parse(s.updatedAt))
                  : t('board.hiredNoSession'),
              !staff && !ghost && s?.entrypoint && (ENTRYPOINT_LABEL[s.entrypoint] ?? s.entrypoint),
            ]
              .filter(Boolean)
              .map((part, i) => (
                <Fragment key={i}>
                  {i > 0 && ' · '}
                  {part}
                </Fragment>
              ))}
          </div>
          {/* Ferramentas que a ficha libera, em ícones pequenos abaixo do cargo; os nomes vão no tooltip. */}
          {(tools.length > 0 || staff?.fallback) && (
            <div className="bn-tools">
              <FallbackIcon fallback={staff?.fallback} />
              {tools.map(({ tool, label }) => {
                const Icon = TOOL_ICON[tool];
                return (
                  <span key={tool} title={label} aria-label={label} role="img">
                    <Icon size={12} />
                  </span>
                );
              })}
            </div>
          )}
        </div>
      </div>
      {obsolete && (
        <span className="bn-obsolete" title={modelObsoleteText(obsolete)}>
          {t('board.modelObsolete')}
        </span>
      )}
      {/* Só a bolinha no canto (trabalhando = lápis escrevendo no lugar dela); o texto do status aparece ao passar o mouse. Ocioso, só até você ver a conversa. */}
      {live && showsStatus(seen, live) && (
        <span className="bn-status">
          <span className="bn-status-label">
            {busy ? <span className="bn-working">{t('board.working')}</span> : (STATUS_LABEL[live.status ?? ''] ?? live.status)}
          </span>
          {busy ? (
            <span className="bn-pencil" aria-hidden="true">✎</span>
          ) : (
            <span className={`dot dot-${live.status ?? 'unknown'}`} />
          )}
        </span>
      )}
    </Frame>
  );
}

function AgentNode({ id, data, selected }: NodeProps<Node<AgentNodeData, 'agent'>>) {
  const a = data.agent;
  const borrowed = a.link.kind !== 'file';
  return (
    <Frame
      id={id}
      type="agent"
      variant={a.duplicate || a.error ? 'warn' : 'agent'}
      selected={selected}
      className="bn-agent-def"
      title={a.description ?? a.name}
    >
      {/* Agent não tem foto: só nome e o que ele é, como a skill. */}
      <div className="bn-title bn-title-sm">{a.name}</div>
      <div className="bn-meta">
        {borrowed && <span className="bn-flag bn-flag-link">{t('board.borrowedFlag')}</span>}
        {a.duplicate && <span className="bn-flag bn-flag-warn">{t('board.duplicateName')}</span>}
        {a.error && <span className="bn-flag bn-flag-warn">{t('board.errorFlag')}</span>}
        {!borrowed && !a.duplicate && !a.error && t('board.agentWord')}
        {data.cost && ` · ${t(data.cost.runs === 1 ? 'board.runOne' : 'board.runOther', { n: data.cost.runs })}`}
      </div>
    </Frame>
  );
}

function SkillNode({ id, data, selected }: NodeProps<Node<SkillNodeData, 'skill'>>) {
  const s = data.skill;
  return (
    <Frame id={id} type="skill" variant={s.error ? 'warn' : 'skill'} selected={selected} title={s.description ?? s.name}>
      <div className="bn-title bn-title-sm">{s.name}</div>
      <div className="bn-meta">{s.link.kind !== 'file' ? <span className="bn-flag bn-flag-link">{t('board.borrowedSkill')}</span> : t('board.skillWord')}</div>
    </Frame>
  );
}

function SyncedNode({ id, data, selected }: NodeProps<Node<SyncedNodeData, 'synced'>>) {
  return (
    <Frame id={id} type="synced" variant="synced" selected={selected} title={data.skills.map((s) => s.name).join(', ')}>
      <div className="bn-title bn-title-sm">{t(data.skills.length === 1 ? 'board.syncedOne' : 'board.syncedOther', { n: data.skills.length })}</div>
      <div className="bn-meta">{t('board.syncedMeta')}</div>
    </Frame>
  );
}

/** Estante: agents e skills guardados num nó só; clicar abre ou fecha (ver Board.tsx). */
function ShelfNode({ id, data, selected }: NodeProps<Node<ShelfNodeData, 'shelf'>>) {
  const { w, h } = SIZES.shelf;
  return (
    <div className="bn-shelf-wrap">
      {/* Uma segunda folha por trás, deslocada: lê como pilha de cartões. */}
      {!data.expanded && <Sketch className="bn-shelf-back" variant="agent" width={w} height={h} seed={`${id}:back`} />}
      <Frame id={id} type="shelf" variant="agent" selected={selected} className={data.expanded ? 'is-open' : ''}>
        <div className="bn-title bn-title-sm">
          {data.agents > 0 && <span>{t(data.agents === 1 ? 'board.agentsOne' : 'board.agentsOther', { n: data.agents })}</span>}
          {data.agents > 0 && data.skills > 0 && ' · '}
          {data.skills > 0 && <span className="bn-shelf-skills">{t(data.skills === 1 ? 'board.skillsOne' : 'board.skillsOther', { n: data.skills })}</span>}
        </div>
        <div className="bn-meta">{t(data.expanded ? 'board.shelfClose' : 'board.shelfOpen')}</div>
      </Frame>
    </div>
  );
}

/** Moldura da sala: só a parede; o tamanho acompanha os nós de dentro. */
function RoomNode({ id, data, width, height }: NodeProps<Node<RoomNodeData, 'room'>>) {
  const w = width ?? 0;
  const h = height ?? 0;
  const style = { width: w, height: h, ...(data.color ? { '--room-wall': colorCss(data.color) } : {}) } as CSSProperties;
  return (
    <div className={`bn-room ${data.color ? 'has-color' : ''}`} style={style}>
      <Sketch variant={data.color ? 'room-color' : 'room'} width={w} height={h} seed={id} />
    </div>
  );
}

/** Tarefas do projeto no cabeçalho; o clique abre o quadro de tarefas (tratado no Board, pela classe). */
function TasksChip({ tasks }: { tasks: { open: number; review: number } | null }) {
  const label = tasks ? t(tasks.open === 1 ? 'board.taskOne' : 'board.taskOther', { n: tasks.open }) : t('board.tasksEmpty');
  return (
    <button
      type="button"
      className={`bn-tasks nodrag ${tasks?.review ? 'has-review' : ''} ${tasks ? '' : 'is-empty'}`}
      title={tasks?.review ? t('board.reviewTitle', { n: tasks.review }) : t('board.openTasks')}
    >
      <TasksIcon /> {label}
      {tasks?.review ? <span className="bn-tasks-review">{t('board.toReview', { n: tasks.review })}</span> : null}
    </button>
  );
}

/**
 * Retomar o projeto pausado, no cabeçalho; o clique é tratado no Board, pela classe (o App grava e relê o resumo). Só aparece com o projeto pausado: um botão fixo
 * a mais tirava ~30 px do nome nas salas estreitas (1 funcionário), que já truncavam. Para pausar, o painel do projeto e o quadro de tarefas.
 */
export function ResumeChip() {
  return (
    <button type="button" className="bn-pause nodrag is-paused" title={t('tasks.projectResumeTitle')} aria-label={t('tasks.projectResumeBtn')}>
      <PlayIcon size={12} />
    </button>
  );
}

/** Estado do código no cabeçalho: branch, arquivos sem commit e distância do remoto. */
function GitBadge({ git }: { git: GitState }) {
  const parts = [
    git.dirty ? t('board.gitDirty', { n: git.dirty }) : t('board.gitClean'),
    git.ahead ? `↑${git.ahead}` : null,
    git.behind ? `↓${git.behind}` : null,
  ].filter(Boolean);
  const tip = [
    t('board.gitBranch', { name: git.branch ?? `(${t('board.detached')})` }),
    git.dirty ? t(git.dirty === 1 ? 'board.gitFileOne' : 'board.gitFileOther', { n: git.dirty }) : t('board.gitNothingUncommitted'),
    git.upstream ? t('board.gitAheadBehind', { ahead: git.ahead, behind: git.behind, upstream: git.upstream }) : t('board.gitNoRemote'),
  ].join('\n');
  const cls = `bn-git ${git.dirty ? 'is-dirty' : ''} ${git.behind ? 'is-behind' : ''}`;
  const inner = (
    <>
      <span className="bn-git-branch">
        <BranchIcon /> {git.branch ?? t('board.detached')}
      </span>
      <span className="bn-git-state">{parts.join(' ')}</span>
    </>
  );
  // Com arquivos sem commit, o selo abre a lista deles por conversa (o Board trata o clique, pela classe).
  if (!git.dirty) return <div className={cls} title={tip}>{inner}</div>;
  return (
    <button type="button" className={`${cls} bn-git-btn nodrag`} title={`${tip}\n${t('board.gitListHint')}`} aria-haspopup="dialog">
      {inner}
    </button>
  );
}

/** O hover das conversas ativas (e das bolinhas): uma linha por funcionário, com o status mais ativo e, se tiver várias abertas, quantas. */
export function liveTitle(who: LiveLine[]): string {
  return who
    .map((l) => `${l.name}: ${STATUS_LABEL[l.status ?? ''] ?? l.status}${l.conversations > 1 ? ` (${t('board.liveConversations', { n: l.conversations })})` : ''}`)
    .join('\n');
}

function LiveDots({ live, who, awaiting }: { live: LiveSession[]; who: LiveLine[]; awaiting: number }) {
  const seen = useSeenIdle();
  // Ocioso só até você ver a conversa, como no cartão; a contagem (`projectMeta`) segue com todas as abertas.
  const shown = live.filter((s) => showsStatus(seen, s));
  if (shown.length === 0 && awaiting === 0) return null;
  return (
    <div className="bn-live" title={liveTitle(who)}>
      {shown.map((s) => (
        <span key={s.sessionId} className={`dot dot-${s.status ?? 'unknown'}`} />
      ))}
      {/* A contagem das conversas ativas fica logo antes, na mesma linha; aqui só as bolinhas e o aviso de quem espera você. */}
      {awaiting > 0 && <span>{t('board.awaitingYou', { n: awaiting })}</span>}
    </div>
  );
}

export const nodeTypes: NodeTypes = {
  user: UserNode,
  project: ProjectNode,
  employee: EmployeeNode,
  agent: AgentNode,
  skill: SkillNode,
  synced: SyncedNode,
  shelf: ShelfNode,
  room: RoomNode,
};
