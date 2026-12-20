import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { ApiError } from '../../../api/client';
import { App } from '../../../App';
import { I18nProvider } from '../../../i18n';
import { ThemeProvider } from '../../../theme/ThemeProvider';
import { ru } from '../../../i18n/ru';
import {
  makeApi,
  makeProject,
  makeTask,
  testParticipant,
} from '../../../test-utils';
import type {
  Discussion,
  Message,
  MessageRevision,
  Proposal,
} from '../../../api/types';

const otherAuthor = '22222222-2222-2222-2222-222222222222';

const project = makeProject();

function makeDiscussion(overrides: Partial<Discussion> = {}): Discussion {
  return {
    id: 'd1',
    project_id: project.id,
    task_id: null,
    title: 'Sprint plan',
    version: 3,
    created_by: testParticipant.id,
    created_at: '2026-01-01T00:00:00+00:00',
    archived_at: null,
    archived: false,
    ...overrides,
  };
}

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    discussion_id: 'd1',
    number: 1,
    author_participant_id: testParticipant.id,
    body: 'first message',
    current_revision: 1,
    created_at: '2026-01-01T00:00:00+00:00',
    ...overrides,
  };
}

function makeProposal(overrides: Partial<Proposal> = {}): Proposal {
  return {
    id: 'pr1',
    discussion_id: 'd1',
    message_id: null,
    title: 'Proposed solution',
    body: 'Do it this way',
    status: 'open',
    created_by: otherAuthor,
    created_at: '2026-01-01T00:00:00+00:00',
    decided_at: null,
    ...overrides,
  };
}

function panelClient(
  options: Partial<Parameters<typeof makeApi>[0]> & {
    discussion?: Discussion;
    messages?: Message[];
    proposals?: Proposal[];
  } = {},
): ReturnType<typeof makeApi> {
  const {
    discussion = makeDiscussion(),
    messages = [makeMessage()],
    proposals = [],
    ...overrides
  } = options;
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([project]),
    listTasks: vi.fn().mockResolvedValue([]),
    listDiscussions: vi.fn().mockResolvedValue([discussion]),
    getDiscussion: vi.fn().mockResolvedValue(discussion),
    listMessages: vi.fn().mockResolvedValue(messages),
    listProposals: vi.fn().mockResolvedValue(proposals),
    ...overrides,
  });
}

function renderAt(path: string, client: ReturnType<typeof makeApi>) {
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

async function openThread(user: ReturnType<typeof userEvent.setup>) {
  await user.click(
    await screen.findByText(new RegExp(ru['discussions.showThread'])),
  );
}

describe('discussion entity route and panel', () => {
  it('opens the discussion panel over the section page by URL', async () => {
    const client = panelClient();

    renderAt('/discussions/d1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    expect(drawer).toHaveAttribute('data-entity-kind', 'discussion');
    expect(drawer).toHaveAttribute('data-entity-id', 'd1');
    expect(client.getDiscussion).toHaveBeenCalledWith('d1');
    // Фон — страница обсуждений проекта.
    await waitFor(() =>
      expect(screen.getByTestId('discussions-page')).toBeInTheDocument(),
    );
    expect(
      screen.getByRole('heading', { name: ru['discussions.title'], level: 1 }),
    ).toBeInTheDocument();
  });

  it('closes back to the project discussions section', async () => {
    const user = userEvent.setup();
    const client = panelClient();

    renderAt('/discussions/d1', client);

    await screen.findByTestId('entity-drawer');
    await user.click(screen.getByRole('button', { name: ru['common.close'] }));

    await waitFor(() =>
      expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument(),
    );
    expect(client.listDiscussions).toHaveBeenCalledWith(project.id);
    expect(
      screen.getByRole('heading', { name: ru['discussions.title'], level: 1 }),
    ).toBeInTheDocument();
  });

  it('shows an honest error page for a missing or forbidden discussion', async () => {
    const user = userEvent.setup();
    const client = panelClient({
      getDiscussion: vi
        .fn()
        .mockRejectedValue(new ApiError(403, 'http_403', 'denied')),
    });

    renderAt('/discussions/d1', client);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      ru['error.forbidden'],
    );
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
    await user.click(
      screen.getByRole('button', { name: ru['common.toProjects'] }),
    );
    expect(
      await screen.findByRole('heading', { name: ru['projects.title'] }),
    ).toBeInTheDocument();
  });

  it('keeps the thread collapsed by default and lists messages inside', async () => {
    const client = panelClient({
      listMessages: vi.fn().mockResolvedValue([
        makeMessage({ body: 'first message' }),
        makeMessage({
          id: 'm2',
          number: 2,
          author_participant_id: otherAuthor,
          body: 'second message',
        }),
      ]),
      listParticipants: vi.fn().mockResolvedValue([
        testParticipant,
        {
          id: otherAuthor,
          handle: 'bob',
          kind: 'ai',
          display_name: 'Bob',
          archived: false,
        },
      ]),
    });

    renderAt('/discussions/d1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    // Панель загрузилась: переписка присутствует в DOM до проверок.
    await within(drawer).findByText(new RegExp(ru['discussions.showThread']));
    // Свёрнуто по умолчанию (DISC-01): details закрыт.
    const details = drawer.querySelector('details.disc-thread');
    expect(details).not.toBeNull();
    expect((details as HTMLDetailsElement).open).toBe(false);
    expect(
      screen.getByText(`${ru['discussions.showThread']} (2 ${ru['unit.messages'].split('|')[1]})`),
    ).toBeInTheDocument();

    const user = userEvent.setup();
    await openThread(user);
    expect((details as HTMLDetailsElement).open).toBe(true);

    // Участники — реальные авторы сообщений с именами из API.
    const participants = drawer.querySelector('.disc-participants');
    expect(participants).not.toBeNull();
    expect(
      within(participants as HTMLElement).getByText('Owner'),
    ).toBeInTheDocument();
    expect(
      within(participants as HTMLElement).getByText('Bob'),
    ).toBeInTheDocument();
  });

  it('marks a system message with its reason and hides edit controls', async () => {
    const client = panelClient({
      listMessages: vi.fn().mockResolvedValue([
        makeMessage({
          meta: { source: 'system', reason: 'run stopped' },
          body: 'system body',
        }),
        makeMessage({ id: 'm2', number: 2, body: 'human body' }),
      ]),
    });

    renderAt('/discussions/d1', client);
    const user = userEvent.setup();
    await openThread(user);

    expect(screen.getByText(ru['discussions.systemMessage'])).toBeInTheDocument();
    expect(screen.getByText(/run stopped/)).toBeInTheDocument();
    expect(screen.getByText('system body')).toBeInTheDocument();
    expect(screen.getByText('human body')).toBeInTheDocument();
    // У системного сообщения нет кнопок правки и ревизий.
    const systemItem = screen.getByText('system body').closest('li');
    expect(
      within(systemItem as HTMLElement).queryByRole('button', {
        name: ru['discussions.edit'],
      }),
    ).not.toBeInTheDocument();
    // У обычного сообщения они есть.
    const humanItem = screen.getByText('human body').closest('li');
    expect(
      within(humanItem as HTMLElement).getByRole('button', {
        name: ru['discussions.edit'],
      }),
    ).toBeInTheDocument();
  });

  it('sends a message with the discussion version and reloads the thread', async () => {
    const user = userEvent.setup();
    const createMessage = vi.fn().mockResolvedValue(
      makeMessage({ id: 'm2', number: 2, body: 'hello' }),
    );
    const client = panelClient({ createMessage });

    renderAt('/discussions/d1', client);
    await openThread(user);

    await user.type(
      screen.getByLabelText(ru['discussions.newMessage']),
      'hello',
    );
    await user.click(
      screen.getByRole('button', { name: ru['discussions.send'] }),
    );

    await waitFor(() =>
      expect(createMessage).toHaveBeenCalledWith('d1', {
        expected_version: 3,
        body: 'hello',
      }),
    );
    // Тред перечитан после успеха.
    await waitFor(() =>
      expect(client.listMessages).toHaveBeenCalledTimes(2),
    );
  });

  it('edits a message with its revision and shows the revision list', async () => {
    const user = userEvent.setup();
    let currentRevision = 1;
    const editMessage = vi.fn().mockImplementation(() => {
      currentRevision = 2;
      return Promise.resolve(
        makeMessage({ body: 'edited', current_revision: 2 }),
      );
    });
    const listMessageRevisions = vi
      .fn()
      .mockResolvedValue([
        {
          id: 'mr1',
          message_id: 'm1',
          number: 1,
          body: 'original',
          edited_by: testParticipant.id,
          created_at: '2026-01-01T00:00:00+00:00',
        } satisfies MessageRevision,
      ]);
    const client = panelClient({
      editMessage,
      listMessageRevisions,
      listMessages: vi.fn().mockImplementation(() =>
        Promise.resolve([makeMessage({ current_revision: currentRevision })]),
      ),
    });

    renderAt('/discussions/d1', client);
    await openThread(user);

    await user.click(
      screen.getByRole('button', { name: ru['discussions.edit'] }),
    );
    const box = await screen.findByRole('textbox', {
      name: ru['discussions.edit'],
    });
    await user.type(box, ' fixed');
    await user.click(
      screen.getByRole('button', { name: ru['discussions.saveEdit'] }),
    );

    await waitFor(() =>
      expect(editMessage).toHaveBeenCalledWith('m1', {
        expected_revision: 1,
        body: 'first message fixed',
      }),
    );

    // Ревизии загружаются лениво по кнопке с фактической версией.
    expect(listMessageRevisions).not.toHaveBeenCalled();
    await user.click(
      screen.getByRole('button', { name: `${ru['discussions.revisionsShort']} (v2)` }),
    );
    expect(listMessageRevisions).toHaveBeenCalledWith('m1');
    expect(await screen.findByText('original')).toBeInTheDocument();
  });

  it('archives and restores the discussion via patchDiscussion', async () => {
    const user = userEvent.setup();
    const patchDiscussion = vi
      .fn()
      .mockResolvedValue(makeDiscussion({ archived: true, version: 4 }));
    const client = panelClient({ patchDiscussion });

    renderAt('/discussions/d1', client);

    await user.click(
      await screen.findByRole('button', { name: ru['discussions.archiveAction'] }),
    );
    await waitFor(() =>
      expect(patchDiscussion).toHaveBeenCalledWith('d1', {
        expected_version: 3,
        archived: true,
      }),
    );
    expect(
      await screen.findByRole('button', { name: ru['discussions.unarchive'] }),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['discussions.archived'])).toBeInTheDocument();
    expect(screen.getByText(ru['discussions.archive'])).toBeInTheDocument();
  });

  it('creates a proposal via the explicit command dialog and reloads the list', async () => {
    const user = userEvent.setup();
    const createProposal = vi
      .fn()
      .mockResolvedValue(makeProposal({ id: 'pr-new' }));
    const client = panelClient({ createProposal });

    renderAt('/discussions/d1', client);

    // Форма предложения — контекстный диалог по явной команде (CR-14),
    // а не постоянный довесок к обсуждению.
    await user.click(
      await screen.findByRole('button', {
        name: ru['discussions.newProposalAction'],
      }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['discussions.newProposal'],
    });
    await user.type(
      within(dialog).getByLabelText(ru['discussions.proposalTitle']),
      'New solution',
    );
    await user.type(
      within(dialog).getByLabelText(ru['discussions.proposalBody']),
      'Details',
    );
    await user.click(
      within(dialog).getByRole('button', {
        name: ru['discussions.createProposal'],
      }),
    );

    await waitFor(() =>
      expect(createProposal).toHaveBeenCalledWith('d1', {
        title: 'New solution',
        body: 'Details',
      }),
    );
    await waitFor(() => expect(client.listProposals).toHaveBeenCalledTimes(2));
  });

  it('keeps the proposals list collapsed with the outcome summary on top (CR-14)', async () => {
    const client = panelClient({
      proposals: [makeProposal(), makeProposal({ id: 'pr2', title: 'Second' })],
    });

    renderAt('/discussions/d1', client);

    const drawer = await screen.findByTestId('entity-drawer');
    // Краткий статус сверху: количество и открытые предложения.
    expect(
      await screen.findByText(
        ru['discussions.outcomeProposals']
          .replace('{total}', '2')
          .replace('{open}', '2'),
      ),
    ).toBeInTheDocument();
    const details = drawer.querySelector('details.disc-proposals');
    expect(details).not.toBeNull();
    expect((details as HTMLDetailsElement).open).toBe(false);
    expect(
      screen.getByText(
        ru['discussions.proposalsCount'].replace('{count}', '2'),
      ),
    ).toBeInTheDocument();
  });

  it('requires a rationale before accepting or rejecting a proposal', async () => {
    const user = userEvent.setup();
    const decideProposal = vi.fn();
    const client = panelClient({
      decideProposal,
      proposals: [makeProposal()],
    });

    renderAt('/discussions/d1', client);

    await user.click(
      await screen.findByRole('button', { name: ru['discussions.accept'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['discussions.decisionDialog'],
    });

    // Без обоснования решение не отправляется.
    await user.click(
      within(dialog).getByRole('button', { name: ru['discussions.accept'] }),
    );
    expect(decideProposal).not.toHaveBeenCalled();
    expect(
      await within(dialog).findByText(ru['discussions.rationaleRequired']),
    ).toBeInTheDocument();

    await user.type(
      within(dialog).getByLabelText(ru['discussions.rationale']),
      'agreed with arguments',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['discussions.accept'] }),
    );
    await waitFor(() =>
      expect(decideProposal).toHaveBeenCalledWith('pr1', {
        decision: 'accept',
        rationale: 'agreed with arguments',
      }),
    );
  });

  it('rejects a proposal with a rationale and shows the localized status', async () => {
    const user = userEvent.setup();
    const decideProposal = vi
      .fn()
      .mockResolvedValue({
        id: 'dec1',
        proposal_id: 'pr1',
        decision: 'reject',
        rationale: 'no',
        decided_by: testParticipant.id,
        created_at: '2026-01-02T00:00:00+00:00',
      });
    const client = panelClient({
      decideProposal,
      proposals: [
        makeProposal(),
        makeProposal({
          id: 'pr2',
          title: 'Decided one',
          status: 'accepted',
          decided_at: '2026-01-02T00:00:00+00:00',
        }),
      ],
    });

    renderAt('/discussions/d1', client);

    // Список предложений раскрыт вручную: решённые видны со статусом.
    await user.click(
      await screen.findByText(
        ru['discussions.proposalsCount'].replace('{count}', '2'),
      ),
    );
    expect(await screen.findByText('Decided one')).toBeInTheDocument();
    expect(screen.getAllByText(ru['discussions.statusAccepted']).length).toBe(
      1,
    );

    await user.click(
      await screen.findByRole('button', { name: ru['discussions.reject'] }),
    );
    const dialog = await screen.findByRole('dialog', {
      name: ru['discussions.decisionDialog'],
    });
    await user.type(
      within(dialog).getByLabelText(ru['discussions.rationale']),
      'no',
    );
    await user.click(
      within(dialog).getByRole('button', { name: ru['discussions.reject'] }),
    );
    await waitFor(() =>
      expect(decideProposal).toHaveBeenCalledWith('pr1', {
        decision: 'reject',
        rationale: 'no',
      }),
    );
  });

  it('shows honest unknown participants and outcome notes', async () => {
    const client = panelClient({
      listMessages: vi.fn().mockResolvedValue([]),
    });

    renderAt('/discussions/d1', client);

    expect(
      await screen.findByText(ru['discussions.noParticipants']),
    ).toBeInTheDocument();
    expect(screen.getByText(ru['discussions.outcome'])).toBeInTheDocument();
    expect(
      screen.getByText(ru['discussions.outcomeNotConnected']),
    ).toBeInTheDocument();
    // Голосований внутри обсуждения не рисуется.
    expect(screen.queryByText(ru['pulse.vote'])).not.toBeInTheDocument();
  });

  it('renders the linked task reference', async () => {
    const client = panelClient({
      discussion: makeDiscussion({ task_id: 't1' }),
      listTasks: vi.fn().mockResolvedValue([makeTask()]),
    });

    renderAt('/discussions/d1', client);

    const link = await screen.findByRole('link', { name: /t1/ });
    expect(link).toHaveAttribute('href', '/tasks/t1');
  });
});
