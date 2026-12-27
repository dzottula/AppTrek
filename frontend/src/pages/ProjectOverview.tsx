import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ApiError } from '../api/client';
import { describeApiError } from '../api/errors';
import {
  TASK_STATES,
  type Colleague,
  type ProjectDocument,
  type ProjectMember,
  type Project,
  type Participant,
  type Task,
} from '../api/types';
import { useApiClient } from '../auth/AuthProvider';
import { useI18n } from '../i18n';
import { ProjectManagement } from '../components/ProjectManagement';
import type { TranslationKey } from '../i18n/ru';
import { useEventReload } from '../app/useEventReload';
import { useScopeGuard } from '../app/useScopeGuard';
import {
  TaskCreateDialog,
  type TaskCreateOutcome,
  type TaskCreatePayload,
} from '../components/TaskCreateDialog';
import {
  Avatar,
  Button,
  EmptyState,
  ErrorState,
  LoadingState,
  Panel,
} from '../shared/ui';
import {
  buildColleagueIndex,
  portraitForParticipant,
} from '../shared/ui/portraits';

const STATE_LABEL: Record<Task['state'], TranslationKey> = {
  idea: 'board.column.idea',
  planned: 'board.column.planned',
  in_progress: 'board.column.inProgress',
  in_review: 'board.column.inReview',
  done: 'board.column.done',
};

const DOC_PATTERNS: RegExp[] = [
  /passp?ort|паспорт|устав|charter|project\.md/i,
  /architec|архитект/i,
  /decision|решени/i,
];

function standardDocs(documents: ProjectDocument[]): ProjectDocument[] {
  const found: ProjectDocument[] = [];
  for (const pattern of DOC_PATTERNS) {
    const match = documents.find(
      (doc) => pattern.test(doc.key) || pattern.test(doc.title),
    );
    if (match && !found.some((doc) => doc.id === match.id)) {
      found.push(match);
    }
  }
  return found.slice(0, 3);
}

function shortId(id: string): string {
  return id.slice(0, 8);
}

export function ProjectOverview() {
  const { projectId: id } = useParams<{ projectId: string }>();
  const { t } = useI18n();
  const client = useApiClient();
  const navigate = useNavigate();

  const [project, setProject] = useState<Project | null>(null);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [tasks, setTasks] = useState<Task[] | null>(null);
  const [tasksError, setTasksError] = useState<string | null>(null);

  const [members, setMembers] = useState<ProjectMember[] | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);

  const [documents, setDocuments] = useState<ProjectDocument[] | null>(null);
  const [docsError, setDocsError] = useState<string | null>(null);

  const [participants, setParticipants] = useState<Participant[] | null>(null);
  // Коллеги — только контекст портретов в компактном составе; отказ не
  // ломает страницу (резервный хэш) — инвариант «один коллега — один портрет».
  const [colleagues, setColleagues] = useState<Colleague[]>([]);

  const [formOpen, setFormOpen] = useState(false);

  // Защита от гонок при смене проекта (CR-03): поздний ответ по старому
  // проекту не подменяет данные актуального.
  const { enter, isLive, scopeMatches } = useScopeGuard();
  const scope = `project:${id ?? ''}`;

  // Смена scope сбрасывает ID-зависимые данные, ошибки и форму.
  useEffect(() => {
    setProject(null);
    setProjectError(null);
    setTasks(null);
    setTasksError(null);
    setMembers(null);
    setMembersError(null);
    setDocuments(null);
    setDocsError(null);
    setParticipants(null);
    setColleagues([]);
    setFormOpen(false);
  }, [id]);

  const load = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'load');
    setLoading(true);
    setProjectError(null);
    setTasksError(null);
    setMembersError(null);
    setDocsError(null);

    const settled = await Promise.allSettled([
      client.getProject(id),
      client.listTasks(id),
      client.listProjectMembers(id),
      client.listDocuments(id),
    ]);
    if (!isLive(scope, attempt, 'load')) {
      return;
    }

    const [projectRes, tasksRes, membersRes, docsRes] = settled;
    if (projectRes.status === 'fulfilled') {
      setProject(projectRes.value);
    } else {
      setProject(null);
      setProjectError(describeApiError(projectRes.reason, t).message);
    }
    if (tasksRes.status === 'fulfilled') {
      setTasks(tasksRes.value);
    } else {
      setTasks(null);
      setTasksError(describeApiError(tasksRes.reason, t).message);
    }
    if (membersRes.status === 'fulfilled') {
      setMembers(membersRes.value);
    } else {
      setMembers(null);
      setMembersError(describeApiError(membersRes.reason, t).message);
    }
    if (docsRes.status === 'fulfilled') {
      setDocuments(docsRes.value);
    } else {
      setDocuments(null);
      setDocsError(describeApiError(docsRes.reason, t).message);
    }
    setLoading(false);

    // Каталог участников может быть закрыт правами; коллеги — только контекст
    // портретов, их отказ оставляет пустой список (резервный хэш).
    const [participantsRes, colleaguesRes] = await Promise.allSettled([
      client.listParticipants(),
      client.listColleagues(),
    ]);
    if (!isLive(scope, attempt, 'load')) {
      return;
    }
    setParticipants(
      participantsRes.status === 'fulfilled' ? participantsRes.value : null,
    );
    setColleagues(colleaguesRes.status === 'fulfilled' ? colleaguesRes.value : []);
  }, [client, id, t, enter, isLive, scope]);

  const reloadTasks = useCallback(async () => {
    if (!id) {
      return;
    }
    const attempt = enter(scope, 'reload');
    try {
      const loadedTasks = await client.listTasks(id);
      if (!isLive(scope, attempt, 'reload')) {
        return;
      }
      setTasks(loadedTasks);
      setTasksError(null);
    } catch (err) {
      if (!isLive(scope, attempt, 'reload')) {
        return;
      }
      setTasksError(describeApiError(err, t).message);
    }
  }, [client, id, t, enter, isLive, scope]);

  // The initial load is driven by the useCallback identity; per-block errors
  // are honest and do not hide each other.
  useEffect(() => {
    void load();
  }, [load]);

  useEventReload(() => {
    if (!id) return;
    const attempt = enter(scope, 'management');
    void client.getProject(id).then(updated => {
      if (isLive(scope, attempt, 'management')) setProject(updated);
    }).catch(err => {
      if (!isLive(scope, attempt, 'management')) return;
      setProject(null);
      setProjectError(describeApiError(err, t).message);
    });
  }, event => event.project_id === id && event.type === 'project.management_changed');
  useEventReload(() => void reloadTasks(), (event) => event.type.startsWith('task.'));

  // Единый диалог создания задачи (CR-13). Создание выполняется в scope
  // страницы (CR-03); после подтверждения сервера открывается карточка
  // созданной задачи — без ложного optimistic success.
  async function handleCreate(payload: TaskCreatePayload): Promise<TaskCreateOutcome> {
    if (!id || !scopeMatches(scope)) {
      throw new ApiError(409, 'stale_version', 'project scope changed');
    }
    const created = await client.createTask(id, payload);
    if (!scopeMatches(scope)) {
      throw new ApiError(409, 'stale_version', 'project scope changed');
    }
    return { task: created, planned: false, planError: null };
  }

  function handleCreated(outcome: TaskCreateOutcome) {
    if (!scopeMatches(scope)) {
      return;
    }
    navigate(`/tasks/${outcome.task.id}`);
  }

  const nameFor = useCallback(
    (participantId: string | null) => {
      if (!participantId) {
        return '—';
      }
      const found = participants?.find((entry) => entry.id === participantId);
      return found ? found.display_name : shortId(participantId);
    },
    [participants],
  );

  // Индекс строится один раз, а не на каждый рендер строки списка.
  const colleagueIndex = useMemo(() => buildColleagueIndex(colleagues), [colleagues]);

  const portraitFor = useCallback(
    (participantId: string | null) => {
      if (!participantId) {
        return undefined;
      }
      const participant = participants?.find((entry) => entry.id === participantId);
      return participant
        ? portraitForParticipant(participant, colleagueIndex)
        : undefined;
    },
    [participants, colleagueIndex],
  );

  const stageCounts = useMemo(() => {
    const counts = new Map<Task['state'], number>();
    TASK_STATES.forEach((state) => counts.set(state, 0));
    (tasks ?? []).forEach((task) => {
      counts.set(task.state, (counts.get(task.state) ?? 0) + 1);
    });
    return counts;
  }, [tasks]);

  const attention = useMemo(() => {
    const list = tasks ?? [];
    const review = list.filter((task) => !task.archived && task.state === 'in_review');
    const unassigned = list.filter(
      (task) => !task.archived && task.state === 'planned' && !task.assignee_participant_id,
    );
    return { review, unassigned };
  }, [tasks]);

  const docs = useMemo(
    () => (documents === null ? [] : standardDocs(documents)),
    [documents],
  );

  const teamMembers = (members ?? []).slice(0, 6);

  if (loading && !project && projectError === null) {
    return <LoadingState label={t('po.loading')} />;
  }

  if (!project) {
    return (
      <div className="stack">
        <h1>{t('nav.projectOverview')}</h1>
        <ErrorState
          description={projectError ?? t('po.projectDenied')}
          onRetry={() => void load()}
          retryLabel={t('common.retry')}
        />
      </div>
    );
  }

  return (
    <div className="stack">
      <div className="row-head">
        <div className="row">
          <Avatar name={project.name} size={76} />
          <div>
            <h1>{project.name}</h1>
            <p className="muted">
              <span className="chip">
                {project.archived
                  ? t('project.status.archived')
                  : t('project.status.active')}
              </span>{' '}
              {project.description ?? ''}
            </p>
          </div>
        </div>
        <Button variant="primary" onClick={() => setFormOpen(true)}>
          {t('po.newTask')}
        </Button>
      </div>

      <TaskCreateDialog members={members ?? []} nameFor={nameFor}
        open={formOpen}
        target="idea"
        onClose={() => setFormOpen(false)}
        onCreate={handleCreate}
        onCreated={handleCreated}
      />

      <div className="grid">
        {TASK_STATES.map((state) => (
          <Link
            key={state}
            className="panel metric click"
            to={`/projects/${project.id}/board?stage=${state}`}
            aria-label={`${t(STATE_LABEL[state])} · ${t('po.stageAria')}`}
          >
            <small>{t(STATE_LABEL[state])}</small>
            <strong>{tasks === null ? '—' : stageCounts.get(state) ?? 0}</strong>
          </Link>
        ))}
      </div>
      {tasksError ? <ErrorState description={tasksError} /> : null}

      <div className="overview-columns">
        <div>
          <Panel title={t('po.attentionTitle')}>
            {attention.review.length === 0 && attention.unassigned.length === 0 ? (
              tasksError ? (
                <ErrorState description={tasksError} />
              ) : (
                <EmptyState description={t('po.attentionEmpty')} />
              )
            ) : (
              <ul className="event-list">
                {attention.review.map((task) => (
                  <li className="event-item" key={task.id}>
                    <div className="event-head">
                      <Link className="link" to={`/tasks/${task.id}`}>
                        #{task.number} {task.title}
                      </Link>
                      <span className="chip">{t('po.attentionReview')}</span>
                    </div>
                  </li>
                ))}
                {attention.unassigned.map((task) => (
                  <li className="event-item" key={task.id}>
                    <div className="event-head">
                      <Link className="link" to={`/tasks/${task.id}`}>
                        #{task.number} {task.title}
                      </Link>
                      <span className="chip">{t('po.attentionUnassigned')}</span>
                    </div>
                  </li>
                ))}
              </ul>
            )}
            <p className="hint">{t('po.attentionNote')}</p>
          </Panel>

          <Panel
            title={t('po.pulseTitle')}
            actions={
              <div className="tabs" aria-hidden="true">
                {(
                  [
                    'po.pulseFilterAll',
                    'po.pulseFilterProposals',
                    'po.pulseFilterResults',
                    'po.pulseFilterImportant',
                  ] as TranslationKey[]
                ).map((key) => (
                  <button key={key} type="button" disabled tabIndex={-1}>
                    {t(key)}
                  </button>
                ))}
              </div>
            }
          >
            <div className="pulse-scroll" tabIndex={0} aria-label={t('po.pulseTitle')}>
              <EmptyState description={t('po.pulseNotConnected')} />
            </div>
          </Panel>
        </div>

        <div>
          <Panel title={t('po.planTitle')}>
            {project.management ? <ProjectManagement project={project} /> :
              <EmptyState description={t('po.planNotConnected')} />}
          </Panel>

          <Panel
            title={t('nav.projectTeam')}
            actions={
              <Link className="link" to={`/projects/${project.id}/team`}>
                {t('po.allTeam')}
              </Link>
            }
          >
            {membersError ? (
              <ErrorState description={membersError} />
            ) : members === null ? (
              <LoadingState label={t('common.loading')} />
            ) : teamMembers.length === 0 ? (
              <EmptyState description={t('team.noMembers')} />
            ) : (
              <div className="compact-team">
                {teamMembers.map((member) => (
                  <div className="item row" key={member.participant_id}>
                    <Avatar
                      name={nameFor(member.participant_id)}
                      size={30}
                      portrait={portraitFor(member.participant_id)}
                    />
                    <div className="grow">
                      {nameFor(member.participant_id)}
                      <br />
                      <small>
                        {t(`team.role${member.role.charAt(0).toUpperCase()}${member.role.slice(1)}` as TranslationKey)}
                        {member.archived ? ` · ${t('pt.archived')}` : ''}
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </Panel>

          <Panel title={t('po.docsTitle')}>
            {docsError ? (
              <ErrorState description={docsError} />
            ) : documents === null ? (
              <LoadingState label={t('common.loading')} />
            ) : docs.length === 0 ? (
              <EmptyState description={t('po.docsEmpty')} />
            ) : (
              <ul className="event-list">
                {docs.map((doc) => (
                  <li className="event-item" key={doc.id}>
                    <div className="event-head">
                      {/* Прямая ссылка на сам документ, а не на список (CR-20). */}
                      <Link className="link" to={`/documents/${doc.id}`}>
                        {doc.title}
                      </Link>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </div>
      </div>
    </div>
  );
}
