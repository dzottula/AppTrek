import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../../api/client';
import { App } from '../../../App';
import { AuthProvider } from '../../../auth/AuthProvider';
import { EventStreamProvider } from '../../../realtime/EventStreamProvider';
import { I18nProvider } from '../../../i18n';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { ru } from '../../../i18n/ru';
import {
  makeApi,
  makeEvent,
  makeRepository,
  makeTask,
  testParticipant,
} from '../../../test-utils';
import type {
  PolicyDecision,
  Submission,
  Task,
  TaskCommandRequest,
} from '../../../api/types';
import { TaskPanel } from './TaskPanel';

const otherAuthor = '22222222-2222-2222-2222-222222222222';

function makeSubmission(overrides: Partial<Submission> = {}): Submission {
  return {
    id: 'sub-a',
    task_id: 't1',
    run_id: 'run1',
    spec_revision_id: 's1',
    summary: 'implemented',
    payload: {},
    created_by: otherAuthor,
    created_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

function policy(overrides: Partial<PolicyDecision> = {}): PolicyDecision {
  return { decision: 'allow', reason_code: 'allowed', reasons: [], ...overrides };
}

function renderTask(client: ReturnType<typeof makeApi>, path = '/tasks/t1') {
  return render(
    <I18nProvider>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <App client={client} />
        </MemoryRouter>
      </ThemeProvider>
    </I18nProvider>,
  );
}

function taskClient(
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
): ReturnType<typeof makeApi> {
  return makeApi({
    getTask: vi.fn().mockResolvedValue(makeTask({ id: 't1' })),
    listTaskEvents: vi.fn().mockResolvedValue([]),
    listSpecRevisions: vi.fn().mockResolvedValue([]),
    listTaskSubmissions: vi.fn().mockResolvedValue([]),
    listProjectMembers: vi
      .fn()
      .mockResolvedValue([
        {
          participant_id: testParticipant.id,
          scope_kind: 'project',
          scope_id: 'p1',
          role: 'owner',
          archived: false,
          created_at: '2026-01-01T00:00:00+00:00',
        },
      ]),
    ...overrides,
  });
}

/** Кнопки команд активны только после решения Policy Engine. */
async function enabledButton(name: string) {
  const button = await screen.findByRole('button', { name });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

async function openResultsTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByRole('tab', { name: ru['task.tabResults'] }),
  );
}

describe('task entity route and drawer', () => {
  it('opens the task panel over the project board by URL', async () => {
    const client = taskClient();

    renderTask(client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'task');
    expect(drawer).toHaveAttribute('data-entity-id', 't1');
    await screen.findByRole('heading', { name: /Task one/ });

    // Панель открывается поверх доски проекта задачи: deep link заменяется
    // адресом раздела с удержанием панели (CR-02), под нагрузкой это
    // несколько навигаций подряд.
    await waitFor(
      () => expect(screen.getAllByTestId('board').length).toBeGreaterThan(0),
      { timeout: 5000 },
    );
    expect(client.getTask).toHaveBeenCalledWith('t1');
    // Расширение и закрытие — кнопками панели.
    const expand = screen.getByRole('button', { name: ru['shell.expandPanel'] });
    const close = screen.getByRole('button', { name: ru['common.close'] });
    expect(expand).toBeInTheDocument();
    expect(close).toBeInTheDocument();
  }, 30000);

  it('closes back to the project board', async () => {
    const user = userEvent.setup();
    const client = taskClient();

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await user.click(
      screen.getByRole('button', { name: ru['common.close'] }),
    );

    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(
      await screen.findByRole('heading', { name: ru['board.heading'] }),
    ).toBeInTheDocument();
    expect(client.getProject).toHaveBeenCalledWith('p1');
  });

  it('expands and collapses the drawer without losing the task', async () => {
    const user = userEvent.setup();
    const client = taskClient();

    renderTask(client);

    const drawer = await screen.findByTestId('entity-drawer');
    await user.click(
      screen.getByRole('button', { name: ru['shell.expandPanel'] }),
    );
    expect(drawer).toHaveClass('ds-drawer--expanded');
    await screen.findByRole('heading', { name: /Task one/ });
    await user.click(
      screen.getByRole('button', { name: ru['shell.collapsePanel'] }),
    );
    expect(drawer).not.toHaveClass('ds-drawer--expanded');
    expect(
      screen.getByRole('heading', { name: /Task one/ }),
    ).toBeInTheDocument();
  });

  it('shows an honest error page for a missing or forbidden task', async () => {
    const user = userEvent.setup();
    const client = taskClient({
      getTask: vi
        .fn()
        .mockRejectedValue(new ApiError(404, 'not_found', 'no task')),
    });

    renderTask(client);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.not_found'],
    );
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: ru['task.backToProjects'] }));
    expect(
      await screen.findByRole('heading', { name: ru['projects.title'] }),
    ).toBeInTheDocument();
  });

  it('does not show task voting in the panel (CR-10)', async () => {
    const listVotes = vi.fn();
    const castVote = vi.fn();
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'idea' })),
      listVotes,
      castVote,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    // Голосование не параллельный механизм на карточке (CR-10): кнопки нет,
    // список голосов не запрашивается ради карточки; история — на сервере.
    expect(
      screen.queryByRole('button', { name: ru['pulse.vote'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['pulse.unvote'] }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(new RegExp(ru['pulse.votes']))).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(listVotes).not.toHaveBeenCalled();
    expect(castVote).not.toHaveBeenCalled();
  });
});

describe('task workflow commands and policy', () => {
  it('asks who takes an unassigned task before start and reports stale_version', async () => {
    const user = userEvent.setup();
    const runTaskCommand = vi
      .fn()
      .mockRejectedValue(
        new ApiError(409, 'stale_version', 'task version does not match'),
      );
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'planned', version: 3 })),
      runTaskCommand,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await user.click(await enabledButton(ru['command.start']));

    // Явный выбор исполнителя (CR-11/CR-13): команда не подставляет
    // текущего участника молча.
    const dialog = await screen.findByRole('dialog', {
      name: ru['task.assigneeDialogTitle'],
    });
    const select = (await within(dialog).findByLabelText(
      ru['task.assignee'],
    )) as HTMLSelectElement;
    await user.selectOptions(select, testParticipant.id);
    await user.click(
      within(dialog).getByRole('button', { name: ru['command.start'] }),
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(ru['error.stale_version']);
    expect(runTaskCommand).toHaveBeenCalledWith('t1', {
      command: 'start',
      expected_version: 3,
      assignee_participant_id: testParticipant.id,
    });
  }, 30000);

  it('keeps the existing assignee when starting an assigned task', async () => {
    const user = userEvent.setup();
    const assigneeId = otherAuthor;
    const runTaskCommand = vi
      .fn()
      .mockResolvedValue(makeTask({ id: 't1', state: 'in_progress' }));
    const client = taskClient({
      getTask: vi.fn().mockResolvedValue(
        makeTask({
          id: 't1',
          state: 'planned',
          assignee_participant_id: assigneeId,
        }),
      ),
      listParticipants: vi
        .fn()
        .mockResolvedValue([
          { ...testParticipant, id: assigneeId, display_name: 'Alice' },
        ]),
      runTaskCommand,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await user.click(await enabledButton(ru['command.start']));

    // Исполнитель сохраняется: никакой подстановки и диалога.
    await waitFor(() =>
      expect(runTaskCommand).toHaveBeenCalledWith('t1', {
        command: 'start',
        expected_version: 1,
        assignee_participant_id: assigneeId,
      }),
    );
    expect(
      screen.queryByRole('dialog', { name: ru['task.assigneeDialogTitle'] }),
    ).not.toBeInTheDocument();
  });

  it('moves the task to planned after a successful plan command', async () => {
    const user = userEvent.setup();
    let current: Task = makeTask({ id: 't1', state: 'idea', version: 1 });
    const getTask = vi.fn(async () => current);
    const runTaskCommand = vi.fn(
      async (_taskId: string, body: TaskCommandRequest) => {
        current = {
          ...current,
          state: 'planned',
          version: body.expected_version + 1,
        };
        return current;
      },
    );
    const client = taskClient({
      getTask,
      listTaskEvents: vi.fn().mockResolvedValue([makeEvent()]),
      runTaskCommand,
    });

    renderTask(client);

    const drawer = await screen.findByTestId('entity-drawer');
    await screen.findByRole('heading', { name: /Task one/ });
    expect(
      within(drawer).getByText(ru['board.column.idea']),
    ).toBeInTheDocument();

    getTask.mockClear();
    await user.click(await enabledButton(ru['command.plan']));

    await waitFor(() =>
      expect(
        within(drawer).getByText(ru['board.column.planned']),
      ).toBeInTheDocument(),
    );
    expect(runTaskCommand).toHaveBeenCalledWith('t1', {
      command: 'plan',
      expected_version: 1,
    });
    // Команда перечитывает фактическое состояние по ответу сервера.
    expect(getTask).toHaveBeenCalled();
  });

  it('disables commands and explains a policy denial', async () => {
    const client = taskClient({
      getPolicyDecision: vi.fn().mockResolvedValue(
        policy({ decision: 'deny', reason_code: 'risk_too_high', reasons: [] }),
      ),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    const plan = await screen.findByRole('button', {
      name: ru['command.plan'],
    });
    await waitFor(() => expect(plan).toBeDisabled());
    const reasons = screen.getAllByText(`${ru['task.policyDeny']}: risk_too_high`);
    expect(reasons.length).toBeGreaterThan(0);
  });

  it('shows a policy check failure honestly instead of allow or deny', async () => {
    const client = taskClient({
      getPolicyDecision: vi
        .fn()
        .mockRejectedValue(new ApiError(500, 'http_500', 'policy down')),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    const plan = await screen.findByRole('button', {
      name: ru['command.plan'],
    });
    // Ошибка проверки — не запрет и не разрешение (CR-11): честный
    // статус и отключённая команда.
    expect(await screen.findAllByText(ru['task.policyError'])).not.toHaveLength(
      0,
    );
    expect(plan).toBeDisabled();
    expect(screen.queryByText(ru['task.policyDeny'])).toBeNull();
  });

  it('offers a human risk approval for a command that policy asks about', async () => {
    const user = userEvent.setup();
    const createApproval = vi.fn().mockResolvedValue({
      id: 'app1',
      task_id: 't1',
      kind: 'risk',
      approver_participant_id: testParticipant.id,
      decision: 'approve',
      comment: null,
      created_at: '2026-01-01T00:00:00+00:00',
      invalidated_at: null,
    });
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'in_review' })),
      getPolicyDecision: vi.fn(async (_taskId: string, action: string) =>
        action === 'approve'
          ? policy({
              decision: 'ask',
              reason_code: 'needs_human_approval',
              reasons: [],
            })
          : policy(),
      ),
      createApproval,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    const approve = await screen.findByRole('button', {
      name: ru['command.approve'],
    });
    await waitFor(() => expect(approve).toBeDisabled());
    expect(
      await screen.findByText(ru['task.approvalRequired']),
    ).toBeInTheDocument();

    await user.click(
      screen.getByRole('button', { name: ru['task.approvalDialogTitle'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['task.approvalDialogTitle'],
    });
    // Вид согласования не выбирается вручную: Policy Engine требует
    // решение человека вида «риск» (CR-11).
    expect(
      within(dialog).queryByLabelText(ru['task.approvalKind']),
    ).toBeNull();
    await user.click(
      within(dialog).getByRole('button', { name: ru['task.createApproval'] }),
    );

    await waitFor(() =>
      expect(createApproval).toHaveBeenCalledWith('t1', {
        kind: 'risk',
        decision: 'approve',
        comment: null,
      }),
    );
  }, 30000);

  it('shows the archived note and hides commands', async () => {
    const client = taskClient({
      getTask: vi.fn().mockResolvedValue(
        makeTask({
          id: 't1',
          state: 'done',
          archived: true,
          archived_at: '2026-01-02T00:00:00+00:00',
        }),
      ),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    expect(screen.getByText(ru['task.archived'])).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['command.reopen'] }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['command.archive'] }),
    ).not.toBeInTheDocument();
  });

  it('lists real task events on the activity tab', async () => {
    const user = userEvent.setup();
    const client = taskClient({
      listTaskEvents: vi
        .fn()
        .mockResolvedValue([
          makeEvent({
            id: 'e1',
            command: 'plan',
            from_state: 'idea',
            to_state: 'planned',
            reason: 'sprint planning',
            version_before: 1,
            version_after: 2,
          }),
        ]),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await user.click(
      screen.getByRole('tab', { name: ru['task.tabHistory'] }),
    );

    expect(await screen.findByText('plan')).toBeInTheDocument();
    expect(screen.getByText(/idea → planned/)).toBeInTheDocument();
    expect(screen.getByText(/sprint planning/)).toBeInTheDocument();
  });
});

describe('task results tab', () => {
  it('shows the CI verdict together with the source it came from', async () => {
    const user = userEvent.setup();
    const defaultVerify = await makeApi().verifyGit('p1', {});
    const verifyGit = vi.fn().mockResolvedValue({
      ...defaultVerify,
      checks: {
        ...defaultVerify.checks,
        state: 'passed',
        source: 'actions',
      },
      protection: {
        ...defaultVerify.protection,
        ok: false,
        error_code: 'github_auth_failed',
        protected: false,
        weak_protection: true,
      },
      manual_merge_required: true,
    });
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'in_review', version: 5 })),
      getRepository: vi.fn().mockResolvedValue(makeRepository()),
      verifyGit,
      getPublication: vi.fn().mockResolvedValue(null),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);
    // Техническая форма Git — в раскрываемом расширенном режиме (CR-12).
    await user.click(
      await screen.findByText(ru['git.advanced']),
    );
    await user.click(
      await screen.findByRole('button', { name: ru['git.verify'] }),
    );

    const verdict = await screen.findByText(
      new RegExp(ru['git.source.actions']),
    );
    expect(verdict).toHaveTextContent(ru['git.checks.passed']);
    expect(verifyGit).toHaveBeenCalledWith('p1', { sha: undefined });
  });

  it('reviews a specific submission from its contextual action', async () => {
    const user = userEvent.setup();
    const createReview = vi.fn().mockResolvedValue({
      id: 'rev1',
      submission_id: 'sub-a',
      reviewer_participant_id: testParticipant.id,
      verdict: 'approve',
      comment: null,
      created_at: '2026-01-01T00:00:00+00:00',
    });
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'in_review' })),
      listTaskSubmissions: vi.fn().mockResolvedValue([
        makeSubmission({
          id: 'sub-a',
          summary: 'first implementation',
          created_at: '2026-01-01T00:00:00+00:00',
        }),
        makeSubmission({
          id: 'sub-b',
          summary: 'second implementation',
          created_at: '2026-01-02T00:00:00+00:00',
        }),
      ]),
      createReview,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);

    expect(await screen.findByText('first implementation')).toBeInTheDocument();
    expect(screen.getByText('second implementation')).toBeInTheDocument();

    // Ревью открывается для конкретной сдачи (CR-11), без постоянного
    // глобального выбора чужой сдачи.
    const firstItem = screen
      .getByText('first implementation')
      .closest('li');
    expect(firstItem).not.toBeNull();
    const reviewButton = within(firstItem as HTMLElement).getByRole(
      'button',
      { name: ru['task.reviewAction'] },
    );
    await waitFor(() => expect(reviewButton).toBeEnabled());
    await user.click(reviewButton);

    const dialog = await screen.findByRole('dialog', {
      name: ru['task.reviewDialogTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['task.createReview'] }),
    );

    await waitFor(() =>
      expect(createReview).toHaveBeenCalledWith('t1', {
        submission_id: 'sub-a',
        verdict: 'approve',
        comment: null,
      }),
    );
  });

  it('shows the review confirmation after a successful review', async () => {
    const user = userEvent.setup();
    const createReview = vi.fn().mockResolvedValue({
      id: 'rev1',
      submission_id: 'sub-a',
      reviewer_participant_id: testParticipant.id,
      verdict: 'approve',
      comment: null,
      created_at: '2026-01-01T00:00:00+00:00',
    });
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'in_review' })),
      listTaskSubmissions: vi
        .fn()
        .mockResolvedValue([makeSubmission({ id: 'sub-a' })]),
      createReview,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);
    await user.click(
      await screen.findByRole('button', { name: ru['task.reviewAction'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['task.reviewDialogTitle'],
    });
    await user.click(
      within(dialog).getByRole('button', { name: ru['task.createReview'] }),
    );

    expect(
      await screen.findByText(`${ru['task.review']} ✓`),
    ).toBeInTheDocument();
    expect(createReview).toHaveBeenCalledWith('t1', {
      submission_id: 'sub-a',
      verdict: 'approve',
      comment: null,
    });
    // Подтверждение переживает перезагрузку по ответу сервера.
    await waitFor(() => expect(client.getTask).toHaveBeenCalled());
    expect(
      screen.getByText(`${ru['task.review']} ✓`),
    ).toBeInTheDocument();
  });

  it('does not offer review for the viewer’s own submission', async () => {
    const user = userEvent.setup();
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'in_review' })),
      listTaskSubmissions: vi
        .fn()
        .mockResolvedValue([makeSubmission({ created_by: testParticipant.id })]),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);

    expect(await screen.findByText(ru['task.reviewOwnNote'])).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['task.reviewAction'] }),
    ).not.toBeInTheDocument();
  });

  it('shows the empty submissions note and no review actions without submissions', async () => {
    const user = userEvent.setup();
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'in_review' })),
      listTaskSubmissions: vi.fn().mockResolvedValue([]),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);

    expect(
      await screen.findByText(ru['task.submissionsEmpty']),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: ru['task.reviewAction'] }),
    ).not.toBeInTheDocument();
  });

  it('allows a repeated submission in progress despite earlier own submissions', async () => {
    const user = userEvent.setup();
    const createSubmission = vi.fn().mockResolvedValue({
      id: 'sub-new',
      task_id: 't1',
      run_id: 'run-new',
      spec_revision_id: 's1',
      summary: 'reworked',
      payload: {},
      created_by: testParticipant.id,
      created_at: '2026-01-03T00:00:00+00:00',
    });
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(
          makeTask({
            id: 't1',
            state: 'in_progress',
            assignee_participant_id: testParticipant.id,
          }),
        ),
      listSpecRevisions: vi
        .fn()
        .mockResolvedValue([
          {
            id: 's1',
            task_id: 't1',
            number: 1,
            body: 'requirements',
            criteria: null,
            created_by: otherAuthor,
            created_at: '2026-01-01T00:00:00+00:00',
          },
        ]),
      listTaskSubmissions: vi.fn().mockResolvedValue([
        makeSubmission({ created_by: testParticipant.id }),
      ]),
      createSubmission,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);

    // Возврат на доработку не прячет сдачу навсегда (CR-11): в «В работе»
    // сдача доступна даже после собственной исторической сдачи.
    const submit = await enabledButton(ru['task.submitResult']);
    await user.click(submit);

    const dialog = await screen.findByRole('dialog', {
      name: ru['task.submitResultTitle'],
    });
    // Raw JSON не обязателен: обычной сдаче достаточно описания, поле
    // совместимости спрятано в раскрываемом расширенном режиме.
    const advanced = within(dialog)
      .getByText(ru['task.submissionAdvanced'])
      .closest('details');
    expect(advanced).not.toBeNull();
    expect((advanced as HTMLDetailsElement).open).toBe(false);
    const payloadArea = within(dialog).getByLabelText(
      ru['task.submissionPayload'],
    ) as HTMLTextAreaElement;
    expect(payloadArea.required).toBe(false);
    await user.type(
      within(dialog).getByLabelText(ru['task.submissionSummary']),
      'reworked',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['task.createSubmission'] }),
    );

    await waitFor(() =>
      expect(createSubmission).toHaveBeenCalledWith('t1', {
        summary: 'reworked',
      }),
    );
  }, 30000);

  it('adds evidence with a meaningful kind, not a free-form field', async () => {
    const user = userEvent.setup();
    const createEvidence = vi.fn().mockResolvedValue({
      id: 'ev1',
      task_id: 't1',
      kind: 'url',
      uri_or_text: 'https://example.test',
      hash: null,
      created_by: testParticipant.id,
      created_at: '2026-01-01T00:00:00+00:00',
    });
    const client = taskClient({
      createEvidence,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await openResultsTab(user);

    // Список доказательств честно отсутствует: серверного API чтения нет.
    expect(
      await screen.findByText(ru['task.evidenceListUnavailable']),
    ).toBeInTheDocument();

    await user.click(
      await enabledButton(ru['task.evidenceAdd']),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['task.evidenceDialogTitle'],
    });
    const kind = (await within(dialog).findByLabelText(
      ru['task.evidenceKind'],
    )) as HTMLSelectElement;
    // Понятные типы вместо произвольной строки (CR-11).
    expect(Array.from(kind.options).map((option) => option.value)).toEqual([
      'url',
      'document',
      'manual_check',
    ]);
    await user.type(
      within(dialog).getByLabelText(ru['task.evidenceText']),
      'https://example.test',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['task.createEvidence'] }),
    );

    await waitFor(() =>
      expect(createEvidence).toHaveBeenCalledWith('t1', {
        kind: 'url',
        uri_or_text: 'https://example.test',
      }),
    );
  }, 30000);

  it('creates a spec revision from the explicit dialog with expected_version', async () => {
    const user = userEvent.setup();
    const createSpecRevision = vi.fn().mockResolvedValue({
      id: 's2',
      task_id: 't1',
      number: 2,
      body: 'new requirements',
      criteria: null,
      created_by: testParticipant.id,
      created_at: '2026-01-02T00:00:00+00:00',
    });
    const client = taskClient({
      getTask: vi
        .fn()
        .mockResolvedValue(makeTask({ id: 't1', state: 'planned', version: 4 })),
      createSpecRevision,
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    // Формы редакции ТЗ нет на карточке — только явное действие (CR-11).
    await user.click(await enabledButton(ru['task.newRevision']));

    const dialog = await screen.findByRole('dialog', {
      name: ru['task.newRevisionTitle'],
    });
    await user.type(
      within(dialog).getByLabelText(ru['task.specBody']),
      'new requirements',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['task.addSpec'] }),
    );

    await waitFor(() =>
      expect(createSpecRevision).toHaveBeenCalledWith('t1', {
        body: 'new requirements',
        expected_version: 4,
      }),
    );
  }, 30000);

  it('shows the latest spec revision and criteria in the overview', async () => {
    const client = taskClient({
      listSpecRevisions: vi.fn().mockResolvedValue([
        {
          id: 's2',
          task_id: 't1',
          number: 2,
          body: 'latest requirements',
          criteria: [
            { key: 'tests', title: 'Tests pass', required: true, evidence_kind: 'manual' },
          ],
          created_by: otherAuthor,
          created_at: '2026-01-02T00:00:00+00:00',
        },
        {
          id: 's1',
          task_id: 't1',
          number: 1,
          body: 'old requirements',
          criteria: null,
          created_by: otherAuthor,
          created_at: '2026-01-01T00:00:00+00:00',
        },
      ]),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    // Последняя редакция видна в обзоре; старая — в раскрываемой истории,
    // свёрнутой по умолчанию.
    expect(await screen.findByText('latest requirements')).toBeInTheDocument();
    const history = screen
      .getByText(ru['task.specHistory'])
      .closest('details');
    expect(history).not.toBeNull();
    expect((history as HTMLDetailsElement).open).toBe(false);
    expect(screen.getByText('Tests pass')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByText(ru['task.specHistory']));
    expect(await screen.findByText('old requirements')).toBeInTheDocument();
  });
});

describe('task panel honest states', () => {
  it('shows overview metadata with honest unknowns', async () => {
    const client = taskClient({
      getTask: vi.fn().mockResolvedValue(
        makeTask({
          id: 't1',
          state: 'planned',
          assignee_participant_id: testParticipant.id,
          description: 'Make it work',
        }),
      ),
      listParticipants: vi.fn().mockResolvedValue([testParticipant]),
    });

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    expect(screen.getByText('Make it work')).toBeInTheDocument();
    // Ответственный и постановщик — участник сессии (имя из списка коллег).
    const ownerCells = screen
      .getAllByText('Owner')
      .filter((node) => node.tagName === 'DD');
    expect(ownerCells.length).toBe(2);
    expect(screen.getByText(ru['task.reviewerNotSet'])).toBeInTheDocument();
    expect(screen.getByText(ru['task.watchingNotConnected'])).toBeInTheDocument();
    expect(screen.getAllByText('L1').length).toBeGreaterThan(0);
  });

  it('keeps the run history and links tabs honest', async () => {
    const user = userEvent.setup();
    const client = taskClient();

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    await user.click(
      screen.getByRole('tab', { name: ru['task.tabRuns'] }),
    );
    expect(
      await screen.findByText(ru['structure.noRuns']),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: ru['task.tabLinks'] }));
    const links = screen.getAllByRole('link', { name: ru['task.linksDocuments'] });
    expect(links[0]).toHaveAttribute('href', '/projects/p1/documents');
    expect(screen.getByRole('link', { name: ru['structure.showInTree'] }))
      .toHaveAttribute('href', '/projects/p1/board?view=tree&task=t1');
  });

  it('keeps task navigation and adds the specification and history tabs', async () => {
    const client = taskClient();

    renderTask(client);

    await screen.findByRole('heading', { name: /Task one/ });
    const tablist = screen.getByRole('tablist', { name: ru['task.title'] });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual([
      ru['task.tabOverview'],
      ru['task.tabSpec'],
      ru['task.tabHistory'],
      ru['task.tabResults'],
      ru['task.tabRuns'],
      ru['task.tabLinks'],
    ]);
  });
});

describe('task panel races on task change (CR-03)', () => {
  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function harness(client: ReturnType<typeof makeApi>) {
    function Harness({ taskId }: { taskId: string }) {
      return (
        <I18nProvider>
          <AuthProvider client={client}>
            <EventStreamProvider>
              <MemoryRouter>
                <TaskPanel taskId={taskId} />
              </MemoryRouter>
            </EventStreamProvider>
          </AuthProvider>
        </I18nProvider>
      );
    }
    return Harness;
  }

  it('a late answer for the replaced task never overwrites the current one', async () => {
    const slowT1 = deferred<Task>();
    const getTask = vi
      .fn()
      .mockImplementation((id: string) =>
        id === 't1'
          ? slowT1.promise
          : Promise.resolve(
              makeTask({
                id: 't2',
                number: 2,
                title: 'Second task',
                state: 'planned',
              }),
            ),
      );
    const client = taskClient({ getTask });
    const Harness = harness(client);

    const { rerender } = render(<Harness taskId="t1" />);

    // Пока t1 грузится — панель переключают на t2.
    rerender(<Harness taskId="t2" />);
    expect(
      await screen.findByRole('heading', { name: /Second task/ }),
    ).toBeInTheDocument();

    // Поздний ответ t1 не подменяет t2 (latest-wins, CR-03).
    slowT1.resolve(makeTask({ id: 't1', title: 'First task' }));
    await waitFor(() => expect(getTask).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('First task')).not.toBeInTheDocument();
    expect(screen.getByText('Second task')).toBeInTheDocument();
  });

  it('a policy error of the replaced task is not shown on the current one', async () => {
    const slowT1 = deferred<Task>();
    const denied = new ApiError(403, 'insufficient_role', 'no');
    const getTask = vi
      .fn()
      .mockImplementation((id: string) =>
        id === 't1' ? slowT1.promise : Promise.reject(denied),
      );
    const client = taskClient({ getTask });
    const Harness = harness(client);

    const { rerender } = render(<Harness taskId="t1" />);
    rerender(<Harness taskId="t2" />);

    // t2 недоступен: честная ошибка загрузки t2.
    expect(await screen.findByText(ru['error.insufficient_role'])).toBeInTheDocument();

    // Поздний успешный ответ t1 не подменяет состояние t2.
    slowT1.resolve(makeTask({ id: 't1', title: 'First task' }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText('First task')).not.toBeInTheDocument();
    expect(screen.getByText(ru['error.insufficient_role'])).toBeInTheDocument();
  });
});

it('shows only bound evidence and verifies the submission pair before linking', async () => {
  const user = userEvent.setup();
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const compareSubmission = vi.fn().mockResolvedValue({
    submission_id: 'sub-a', head_sha: head, base_sha: base, base_branch: 'main',
    url: 'https://github.com/acme/demo/compare/' + base + '...' + head,
    compare: { ok: true, files_changed: 101, files: ['app.py'], truncated: true },
    checks: { state: 'failed', failed_names: ['test-backend'] },
  });
  const client = taskClient({
    compareSubmission,
    listTaskSubmissions: vi.fn().mockResolvedValue([makeSubmission({
      payload: { head_sha: head },
      evidence: [{
        id: 'report', task_id: 't1', submission_id: 'sub-a', kind: 'test',
        criterion: 'unit', status: 'passed', uri_or_text: 'local tests passed',
        hash: null, created_by: otherAuthor, created_at: null, supersedes_id: null,
        source_kind: 'harness', verified_by_server: false,
      }],
    })]),
  });
  renderTask(client);
  await screen.findByRole('heading', { name: /Task one/ });
  await openResultsTab(user);
  await user.click(await screen.findByText(ru['task.evidence'] + ' (1)'));
  expect(screen.getByText('local tests passed')).toBeVisible();
  expect(screen.getByText(new RegExp(ru['facts.reported']))).toBeVisible();
  await user.click(screen.getByRole('button', { name: ru['facts.compare'] }));
  expect(compareSubmission).toHaveBeenCalledWith('t1', 'sub-a');
  expect(await screen.findByText(base)).toBeVisible();
  expect(screen.getByText(/test-backend/)).toBeVisible();
  expect(screen.getByText(ru['facts.truncated'])).toBeVisible();
  expect(screen.getByRole('link', { name: ru['facts.open'] })).toHaveAttribute(
    'href', 'https://github.com/acme/demo/compare/' + base + '...' + head,
  );
});

it('edits the newest revision from ascending API rows and keeps its criteria', async () => {
  const user = userEvent.setup();
  const original = { key: 'tests', title: 'Run tests', required: true, evidence_kind: 'ci' };
  const createSpecRevision = vi.fn().mockResolvedValue({});
  const client = taskClient({
    getTask: vi.fn().mockResolvedValue(makeTask({ id: 't1', state: 'planned', version: 5 })),
    listSpecRevisions: vi.fn().mockResolvedValue([
      { id: 's1', number: 1, body: 'old text', criteria: null },
      { id: 's2', number: 2, body: 'new text', criteria: [original] },
    ]),
    createSpecRevision,
  });
  renderTask(client);
  await screen.findByRole('heading', { name: /Task one/ });
  await user.click(await enabledButton(ru['task.newRevision']));
  const dialog = within(await screen.findByRole('dialog', { name: ru['task.newRevisionTitle'] }));
  expect(dialog.getByLabelText(ru['task.specBody'])).toHaveValue('new text');
  await user.click(dialog.getByRole('button', { name: ru['facts.add'] }));
  await user.type(dialog.getByLabelText(/check-1/), 'Check README');
  await user.click(dialog.getByRole('button', { name: ru['task.addSpec'] }));
  expect(createSpecRevision).toHaveBeenCalledWith('t1', {
    body: 'new text', expected_version: 5,
    criteria: [original, { key: 'check-1', title: 'Check README', required: true, evidence_kind: 'manual' }],
  });
});

it('attaches manual evidence to an explicit submission and criterion', async () => {
  const user = userEvent.setup();
  const createEvidence = vi.fn().mockResolvedValue({});
  const client = taskClient({
    createEvidence,
    listSpecRevisions: vi.fn().mockResolvedValue([{
      id: 's1', number: 1, body: 'review', criteria: [
        { key: 'docs', title: 'Check README', required: true, evidence_kind: 'manual' },
      ],
    }]),
    listTaskSubmissions: vi.fn().mockResolvedValue([makeSubmission()]),
  });
  renderTask(client);
  await screen.findByRole('heading', { name: /Task one/ });
  await openResultsTab(user);
  await user.click(await enabledButton(ru['task.evidenceAdd']));
  const dialog = within(await screen.findByRole('dialog', { name: ru['task.evidenceDialogTitle'] }));
  await user.selectOptions(dialog.getByLabelText(ru['task.submission']), 'sub-a');
  await user.selectOptions(dialog.getByLabelText(ru['task.criteria']), 'docs');
  await user.selectOptions(dialog.getByLabelText(ru['facts.outcome']), 'passed');
  await user.selectOptions(dialog.getByLabelText(ru['task.evidenceKind']), 'manual_check');
  await user.type(dialog.getByLabelText(ru['task.evidenceText']), 'checked');
  await user.click(dialog.getByRole('button', { name: ru['task.createEvidence'] }));
  expect(createEvidence).toHaveBeenCalledWith('t1', {
    submission_id: 'sub-a', criterion: 'docs', status: 'passed',
    uri_or_text: 'checked', kind: 'manual_check',
  });
});

it('records a server CI observation for the selected requirement and submission', async () => {
  const user = userEvent.setup();
  const verifyCiEvidence = vi.fn().mockResolvedValue({});
  const client = taskClient({
    verifyCiEvidence,
    listSpecRevisions: vi.fn().mockResolvedValue([{
      id: 's1', number: 1, body: 'CI', criteria: [
        { key: 'checks', title: 'Build', required: true, evidence_kind: 'ci' },
      ],
    }]),
    listTaskSubmissions: vi.fn().mockResolvedValue([
      makeSubmission({ payload: { head_sha: 'd'.repeat(40) } }),
    ]),
  });
  renderTask(client);
  await screen.findByRole('heading', { name: /Task one/ });
  await openResultsTab(user);
  await user.click(await screen.findByRole('button', { name: ru['facts.recordCi'] + ' · Build' }));
  expect(verifyCiEvidence).toHaveBeenCalledWith('t1', 'sub-a', 'checks');
});

it('отменяет несохранённый выбор и передаёт версию при смене состава', async () => {
  const user = userEvent.setup();
  const task = makeTask({team:{manager:testParticipant.id, coder:null},complexity:1,version:5});
  const client = taskClient({
    getTask:vi.fn().mockResolvedValue(task),
    getProject:vi.fn().mockResolvedValue({id:'p1',name:'Alpha',role:'owner'}),
  });
  renderTask(client);
  await user.click(await enabledButton('Изменить состав'));
  await user.selectOptions(screen.getByLabelText('Назначение — Кодер'),testParticipant.id);
  await user.click(screen.getByRole('button',{name:'Отмена'}));
  expect(client.changeTeam).not.toHaveBeenCalled();
  await user.click(await enabledButton('Изменить состав'));
  expect(screen.getByLabelText('Назначение — Кодер')).toHaveValue('');
  await user.selectOptions(screen.getByLabelText('Назначение — Кодер'),testParticipant.id);
  await user.click(screen.getByRole('button',{name:'Сохранить'}));
  expect(client.changeTeam).toHaveBeenCalledWith(task,{manager:testParticipant.id,coder:testParticipant.id});
});
