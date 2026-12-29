import { useEffect, useState, type FormEvent } from 'react';
import { AssignmentTable, priorities, suggest } from './Staffing';
import type { Priority, ProjectMember, Staffing, StaffingFields } from '../api/types';
import { describeApiError } from '../api/errors';
import { useUnavailableColleagues } from '../app/colleagueStatus';
import {
  type AutonomyLevel,
  type FormalityLevel,
  type RiskLevel,
  type Task,
} from '../api/types';
import { useI18n } from '../i18n';
import type { TranslationKey } from '../i18n/ru';
import { Button, Dialog, FormField } from '../shared/ui';
import { ErrorBanner } from './ErrorBanner';

const RISKS: RiskLevel[] = ['low', 'medium', 'high', 'critical'];
const AUTONOMIES: AutonomyLevel[] = ['a0', 'a1', 'a2', 'a3'];

/**
 * Колонки, в которых сервер поддерживает создание задачи (CR-13):
 * «Идея» — прямое создание, «В план» — создание в «Идее» и перевод
 * командой plan с ожидаемой версией. Остальные колонки создания не
 * принимают: переходы в них выполняются из карточки по правилам процесса.
 */
export const CREATION_LANES = ['idea', 'planned'] as const;

export type CreationLane = (typeof CREATION_LANES)[number];

export function creationLaneSupported(state: string): boolean {
  return (CREATION_LANES as readonly string[]).includes(state);
}

export interface TaskCreatePayload extends StaffingFields {
  title: string;
  description: string | null;
  risk: RiskLevel;
  autonomy: AutonomyLevel;
  formality: FormalityLevel;
}

export interface TaskCreateOutcome {
  /** Созданная задача (ответ сервера, не локальная имитация). */
  task: Task;
  /** Удался ли перевод в «В плане» (для target=planned). */
  planned: boolean;
  /** Честная причина, почему перевод не выполнен (если был запрос). */
  planError: string | null;
}

export interface TaskCreateDialogProps {
  members: ProjectMember[];
  nameFor: (id: string | null) => string;
  open: boolean;
  emptyInitialTeam?: boolean;
  /** Целевая колонка: только «idea» или «planned». */
  target: CreationLane;
  onClose: () => void;
  /** Создание выполняет страница: она владеет scope-защитой проекта (CR-03). */
  onCreate: (payload: TaskCreatePayload) => Promise<TaskCreateOutcome>;
  onCreated?: (outcome: TaskCreateOutcome) => void;
}

/**
 * Единый сценарий создания задачи для доски и обзора проекта (CR-13).
 * Минимальные обязательные поля: заголовок; риск и автономность раскрыты
 * дополнительно; формальность наследуется из политики проекта и вручную
 * не задаётся. Предложенный состав можно изменить до выдачи поручения.
 */
export function TaskCreateDialog({
  members, nameFor, open, emptyInitialTeam = false,
  target,
  onClose,
  onCreate,
  onCreated,
}: TaskCreateDialogProps) {
  const { t } = useI18n();
  // Отключённые и архивные коллеги не предлагаются и не выбираются в состав.
  const unavailable = useUnavailableColleagues();

  const [complexity, setComplexity] = useState(1);
  const [priority, setPriority] = useState<Priority>('normal');
  const [criteria, setCriteria] = useState('');
  const [draft, setDraft] = useState<Staffing>();
  const team = draft ?? (emptyInitialTeam ? {} : suggest(members, complexity, {}, unavailable));
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [risk, setRisk] = useState<RiskLevel>('low');
  const [autonomy, setAutonomy] = useState<AutonomyLevel>('a1');
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // Каждое открытие диалога начинает с чистой формы.
  useEffect(() => {
    if (open) {
      setComplexity(1);
      setPriority('normal');
      setDraft(undefined);
      setCriteria('');
      setTitle('');
      setDescription('');
      setRisk('low');
      setAutonomy('a1');
      setAdvancedOpen(false);
      setFormError(null);
      setCreating(false);
    }
  }, [open, target]);

  async function onCreateSubmit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || creating) {
      return;
    }
    setCreating(true);
    setFormError(null);
    try {
      const outcome = await onCreate({
        title: title.trim(),
        ...(complexity !== 1 ? {complexity} : {}),
        ...(priority !== 'normal' ? {priority} : {}),
        ...(criteria.trim() ? {acceptance_criteria: criteria.trim()} : {}),
        ...(draft || members.some(m => m.functions !== undefined) ? {team} : {}),
        description: description.trim() || null,
        risk,
        autonomy,
        // Наследуемый уровень процесса; значение проверяет сервер.
        formality: 'l1',
      });
      onCreated?.(outcome);
      onClose();
    } catch (err) {
      setFormError(describeApiError(err, t).message);
    } finally {
      setCreating(false);
    }
  }

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={
        target === 'planned'
          ? t('board.newTaskIn').replace('{stage}', t('board.column.planned'))
          : t('board.newTask')
      }
    >
      <form className="form" onSubmit={onCreateSubmit}>
        <ErrorBanner message={formError} />
        <FormField label={t('board.taskTitle')} htmlFor="task-create-title">
          <input
            id="task-create-title"
            type="text"
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            maxLength={300}
            required
            autoFocus
          />
        </FormField>
        <FormField
          label={t('board.description')}
          htmlFor="task-create-description"
        >
          <textarea
            id="task-create-description"
            value={description}
            onChange={(event) => setDescription(event.target.value)}
            maxLength={20000}
            rows={3}
          />
        </FormField>
        <label className="field">{t('task.criteria')}
          <textarea maxLength={20000} value={criteria} onChange={e => setCriteria(e.target.value)} />
        </label>
        <div className="row wrap">
          <label className="field">{t('staff.complexity')}
            <select value={complexity} onChange={event => {
              const level = Number(event.target.value);
              setComplexity(level);
              if (draft) setDraft(suggest(members, level, draft, unavailable));
            }}>
              <option value="1">{t('staff.simple')}</option><option value="2">{t('staff.medium')}</option><option value="3">{t('staff.complex')}</option>
            </select>
          </label>
          <label className="field">{t('staff.priority')}
            <select value={priority} onChange={e => setPriority(e.target.value as Priority)}>
              {Object.entries(priorities).map(([id,label]) => <option key={id} value={id}>{t(label)}</option>)}
            </select>
          </label>
        </div>
        <AssignmentTable members={members} nameFor={nameFor} unavailable={unavailable} team={team} change={setDraft}/>
        <p className="hint">
          {target === 'planned'
            ? t('board.createPlannedNote')
            : t('board.assigneeNote')}
        </p>
        <details
          className="task-create-advanced"
          open={advancedOpen}
          onToggle={(event) =>
            setAdvancedOpen((event.target as HTMLDetailsElement).open)
          }
        >
          <summary>{t('board.advanced')}</summary>
          <div className="field-row">
            <FormField label={t('board.risk')} htmlFor="task-create-risk">
              <select
                id="task-create-risk"
                value={risk}
                onChange={(event) => setRisk(event.target.value as RiskLevel)}
              >
                {RISKS.map((value) => (
                  <option key={value} value={value}>
                    {t(`risk.${value}` as TranslationKey)}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField
              label={t('board.autonomy')}
              htmlFor="task-create-autonomy"
            >
              <select
                id="task-create-autonomy"
                value={autonomy}
                onChange={(event) =>
                  setAutonomy(event.target.value as AutonomyLevel)
                }
              >
                {AUTONOMIES.map((value) => (
                  <option key={value} value={value}>
                    {t(`autonomy.${value}` as TranslationKey)}
                  </option>
                ))}
              </select>
            </FormField>
          </div>
        </details>
        <p className="hint">{t('board.formalityInherited')}</p>
        <div className="form-actions">
          <Button type="submit" variant="primary" pending={creating}>
            {creating ? t('board.creating') : t('board.create')}
          </Button>
          <Button onClick={onClose}>{t('board.cancel')}</Button>
        </div>
      </form>
    </Dialog>
  );
}
