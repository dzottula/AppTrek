import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ApiError } from '../api/client';
import type { KnowledgeProposal, KnowledgeProposalDetail } from '../api/types';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import {
  makeApi,
  makeKnowledgeProposal,
  makeProject,
  makeDocument,
} from '../test-utils';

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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

const project = makeProject({ id: 'p1', name: 'Альфа' });
const digest = 'd'.repeat(64);

const openUpdate: KnowledgeProposal = makeKnowledgeProposal({
  id: 'kp1',
  title: 'Актуализировать Readme',
});

const deferredLinks: KnowledgeProposal = makeKnowledgeProposal({
  id: 'kp2',
  title: 'Добавить связи глоссария',
  status: 'deferred',
  knowledge: {
    ...makeKnowledgeProposal().knowledge,
    action: 'add_links',
    links: ['doc2'],
  },
});

const gitImport: KnowledgeProposal = makeKnowledgeProposal({
  id: 'kp3',
  title: 'Изменить импортированный документ',
  knowledge: {
    ...makeKnowledgeProposal().knowledge,
    appliable: false,
  },
});

function detailOf(proposal: KnowledgeProposal, overrides: Partial<KnowledgeProposalDetail> = {}): KnowledgeProposalDetail {
  return {
    ...proposal,
    content: 'первая строка\nновая вторая строка',
    target_document: {
      document_id: 'doc1',
      key: 'docs/readme.md',
      title: 'Readme',
      row_version: 1,
      latest_revision_id: 'dr1',
    },
    base_revision: {
      id: 'dr1',
      number: 1,
      content: 'первая строка\nстарая вторая строка',
    },
    ...overrides,
  };
}

async function openDasha(client: ReturnType<typeof makeApi>) {
  const user = userEvent.setup();
  renderAt('/projects/p1/knowledge', client);
  await user.click(await screen.findByRole('tab', { name: ru['knowledgeTab.view.dasha'] }));
  return user;
}

describe('Предложения Даши (KNOW-04 этап 3)', () => {
  it('показывает статусы, типы действий, git-плашку и помечает недоступные источники', async () => {
    const getDocument = vi.fn().mockResolvedValue(makeDocument());
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      getDocument,
      knowledgeProposals: {
        list: vi.fn().mockResolvedValue({ proposals: [openUpdate, deferredLinks, gitImport] }),
        get: vi.fn(),
        decide: vi.fn(),
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));

    const list = await screen.findByTestId('knowledge-proposals');
    const card1 = within(list).getByTestId('knowledge-proposal-kp1');
    const card2 = within(list).getByTestId('knowledge-proposal-kp2');
    const card3 = within(list).getByTestId('knowledge-proposal-kp3');

    expect(within(card1).getByText(ru['proposals.status.open'])).toBeInTheDocument();
    expect(within(card1).getByText(ru['proposals.action.update_content'])).toBeInTheDocument();
    expect(within(card1).getByText('Readme')).toBeInTheDocument();
    expect(within(card1).getByText(/источник недоступен/)).toBeInTheDocument();

    expect(within(card2).getByText(ru['proposals.status.deferred'])).toBeInTheDocument();
    expect(within(card2).getByRole('button', { name: ru['proposals.reopen'] })).toBeInTheDocument();

    expect(within(card3).getByText(ru['proposals.gitImport'])).toBeInTheDocument();
    const accept3 = within(card3).getByRole('button', { name: ru['proposals.accept'] });
    expect(accept3).toBeDisabled();
    expect(within(card3).getByRole('button', { name: ru['proposals.reject'] })).toBeEnabled();
    expect(within(card3).getByRole('button', { name: ru['proposals.defer'] })).toBeEnabled();
  });

  it('пустой список предложений не рисует карточек', async () => {
    await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
    }));
    await screen.findByTestId('knowledge-view-dasha');
    expect(screen.queryByTestId('knowledge-proposals')).not.toBeInTheDocument();
  });

  it('«Подробнее» загружает детали и показывает построчный diff было/стало', async () => {
    const get = vi.fn().mockResolvedValue({ proposal: detailOf(openUpdate) });
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      knowledgeProposals: {
        list: vi.fn().mockResolvedValue({ proposals: [openUpdate] }),
        get,
        decide: vi.fn(),
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.details'] }));

    await waitFor(() => expect(get).toHaveBeenCalledWith('kp1'));
    const diff = await screen.findByTestId('proposal-diff-kp1');
    expect(diff.querySelectorAll('[data-line-type="added"]')).toHaveLength(1);
    expect(diff.querySelectorAll('[data-line-type="removed"]')).toHaveLength(1);
    expect(screen.getByText('новая вторая строка')).toBeInTheDocument();
    expect(screen.getByText('старая вторая строка')).toBeInTheDocument();
  });

  it('«Принять» отправляет decision accept с пояснением и document_digest, перечитывает список', async () => {
    const decide = vi.fn().mockResolvedValue({
      decision: {
        id: 'dec1', proposal_id: 'kp1', decision: 'accept' as const,
        rationale: 'Согласовано', decided_by: 'owner',
        created_at: '2026-12-29T11:00:00Z',
      },
      proposal: makeKnowledgeProposal({ id: 'kp1', status: 'accepted' }),
    });
    const list = vi.fn().mockResolvedValue({ proposals: [openUpdate] });
    const getDocument = vi.fn().mockResolvedValue(makeDocument());
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      getDocument,
      knowledgeProposals: {
        list,
        // KNOW-04.2: accept грузит деталь (closed_sources) до открытия окна.
        get: vi.fn().mockResolvedValue({ proposal: detailOf(openUpdate) }),
        decide,
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.accept'] }));

    const panel = (await within(card).findByText(ru['proposals.acceptTitle'])).closest('form');
    expect(panel).not.toBeNull();
    await user.type(within(panel as HTMLElement).getByLabelText(ru['proposals.rationaleLabel']), 'Согласовано');
    await user.click(within(panel as HTMLElement).getByRole('button', { name: ru['proposals.confirm'] }));

    await waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    expect(decide).toHaveBeenCalledWith('kp1', {
      decision: 'accept',
      rationale: 'Согласовано',
      document_digest: digest,
    });
    expect(await screen.findByText(
      /Предложение применено\. Документ «Readme» — актуальная редакция v1\./,
    )).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('409 document_changed: сообщение «документ изменился» и перечитывание', async () => {
    const decide = vi.fn().mockRejectedValue(new ApiError(409, 'document_changed', 'document changed'));
    const list = vi.fn().mockResolvedValue({ proposals: [openUpdate] });
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      knowledgeProposals: {
        list,
        // KNOW-04.2: accept грузит деталь (closed_sources) до открытия окна.
        get: vi.fn().mockResolvedValue({ proposal: detailOf(openUpdate) }),
        decide,
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.accept'] }));
    const panel = (await within(card).findByText(ru['proposals.acceptTitle'])).closest('form');
    await user.type(within(panel as HTMLElement).getByLabelText(ru['proposals.rationaleLabel']), 'Согласовано');
    await user.click(within(panel as HTMLElement).getByRole('button', { name: ru['proposals.confirm'] }));

    expect(await screen.findByText(ru['proposals.documentChanged'])).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('deferred-предложение возвращается к рассмотрению через reopen с пояснением', async () => {
    const reopen = vi.fn().mockResolvedValue({
      proposal: makeKnowledgeProposal({ id: 'kp2', status: 'open' }),
    });
    const list = vi.fn().mockResolvedValue({ proposals: [deferredLinks] });
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      knowledgeProposals: {
        list,
        get: vi.fn(),
        decide: vi.fn(),
        defer: vi.fn(),
        reopen,
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp2');
    await user.click(within(card).getByRole('button', { name: ru['proposals.reopen'] }));

    const panel = within(card).getByText(ru['proposals.reopenTitle']).closest('form');
    await user.type(within(panel as HTMLElement).getByLabelText(ru['proposals.rationaleLabel']), 'Вернулись к вопросу');
    await user.click(within(panel as HTMLElement).getByRole('button', { name: ru['proposals.confirm'] }));

    await waitFor(() => expect(reopen).toHaveBeenCalledWith('kp2', { rationale: 'Вернулись к вопросу' }));
    expect(await screen.findByText(ru['proposals.reopenedNotice'])).toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
  });

  it('«Доработать» не отправляет запрос и передаёт заготовку в композер чата', async () => {
    const decide = vi.fn();
    const list = vi.fn().mockResolvedValue({ proposals: [openUpdate] });
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      knowledgeProposals: {
        list,
        get: vi.fn(),
        decide,
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.refine'] }));

    const chat = await screen.findByTestId('secretary-chat');
    const input = within(chat).getByLabelText(ru['secretary.message']) as HTMLTextAreaElement;
    expect(input).toHaveValue(
      ru['proposals.refinePrefix'].replace('{title}', 'Актуализировать Readme'),
    );
    expect(decide).not.toHaveBeenCalled();
  });
});

describe('Закрытые источники предложения (KNOW-04.2 §5)', () => {
  it('closed_sources: true — предупреждение и обязательный чекбокс; запрос с confirm_closed_sources', async () => {
    const get = vi.fn().mockResolvedValue({
      proposal: detailOf(openUpdate, { closed_sources: true }),
    });
    const decide = vi.fn().mockResolvedValue({
      decision: {
        id: 'dec1', proposal_id: 'kp1', decision: 'accept' as const,
        rationale: 'Согласовано', decided_by: 'owner',
        created_at: '2026-12-29T11:00:00Z',
      },
      proposal: makeKnowledgeProposal({ id: 'kp1', status: 'accepted' }),
    });
    const getDocument = vi.fn().mockResolvedValue(makeDocument());
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      getDocument,
      knowledgeProposals: {
        list: vi.fn().mockResolvedValue({ proposals: [openUpdate] }),
        get,
        decide,
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.accept'] }));

    // Деталь загружается до открытия окна решения.
    await waitFor(() => expect(get).toHaveBeenCalledWith('kp1'));
    const panel = (await within(card).findByText(ru['proposals.acceptTitle'])).closest('form');
    expect(panel).not.toBeNull();
    const form = panel as HTMLElement;

    const note = within(form).getByRole('note');
    expect(note).toHaveTextContent(ru['proposals.closedSourcesWarning']);
    const checkbox = within(form).getByRole('checkbox', { name: ru['proposals.closedSourcesConfirm'] });

    await user.type(within(form).getByLabelText(ru['proposals.rationaleLabel']), 'Согласовано');
    // Пояснение есть, но без подтверждения публикация недоступна.
    expect(within(form).getByRole('button', { name: ru['proposals.confirm'] })).toBeDisabled();
    expect(decide).not.toHaveBeenCalled();

    await user.click(checkbox);
    const confirm = within(form).getByRole('button', { name: ru['proposals.confirm'] });
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    await waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    expect(decide).toHaveBeenCalledWith('kp1', {
      decision: 'accept',
      rationale: 'Согласовано',
      document_digest: digest,
      confirm_closed_sources: true,
    });
  });

  it('closed_sources: false — чекбокса нет, тело запроса без confirm_closed_sources', async () => {
    const get = vi.fn().mockResolvedValue({
      proposal: detailOf(openUpdate, { closed_sources: false }),
    });
    const decide = vi.fn().mockResolvedValue({
      decision: {
        id: 'dec1', proposal_id: 'kp1', decision: 'accept' as const,
        rationale: 'Согласовано', decided_by: 'owner',
        created_at: '2026-12-29T11:00:00Z',
      },
      proposal: makeKnowledgeProposal({ id: 'kp1', status: 'accepted' }),
    });
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      knowledgeProposals: {
        list: vi.fn().mockResolvedValue({ proposals: [openUpdate] }),
        get,
        decide,
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.accept'] }));

    await waitFor(() => expect(get).toHaveBeenCalledWith('kp1'));
    const panel = (await within(card).findByText(ru['proposals.acceptTitle'])).closest('form');
    expect(panel).not.toBeNull();
    const form = panel as HTMLElement;
    expect(within(form).queryByRole('checkbox')).not.toBeInTheDocument();
    expect(within(form).queryByText(ru['proposals.closedSourcesWarning'])).not.toBeInTheDocument();

    await user.type(within(form).getByLabelText(ru['proposals.rationaleLabel']), 'Согласовано');
    await user.click(within(form).getByRole('button', { name: ru['proposals.confirm'] }));

    await waitFor(() => expect(decide).toHaveBeenCalledTimes(1));
    expect(decide).toHaveBeenCalledWith('kp1', {
      decision: 'accept',
      rationale: 'Согласовано',
      document_digest: digest,
    });
  });

  it('422 closed_sources_confirmation_required показывается текстом', async () => {
    const get = vi.fn().mockResolvedValue({
      proposal: detailOf(openUpdate, { closed_sources: true }),
    });
    const decide = vi.fn().mockRejectedValue(
      new ApiError(422, 'closed_sources_confirmation_required', 'confirmation required'),
    );
    const user = await openDasha(makeApi({
      listProjects: vi.fn().mockResolvedValue([project]),
      getProject: vi.fn().mockResolvedValue(project),
      knowledgeProposals: {
        list: vi.fn().mockResolvedValue({ proposals: [openUpdate] }),
        get,
        decide,
        defer: vi.fn(),
        reopen: vi.fn(),
      },
    }));
    const card = await screen.findByTestId('knowledge-proposal-kp1');
    await user.click(within(card).getByRole('button', { name: ru['proposals.accept'] }));

    const panel = (await within(card).findByText(ru['proposals.acceptTitle'])).closest('form');
    expect(panel).not.toBeNull();
    const form = panel as HTMLElement;
    await user.click(within(form).getByRole('checkbox', { name: ru['proposals.closedSourcesConfirm'] }));
    await user.type(within(form).getByLabelText(ru['proposals.rationaleLabel']), 'Согласовано');
    await user.click(within(form).getByRole('button', { name: ru['proposals.confirm'] }));

    expect(await screen.findByText(ru['error.closed_sources_confirmation_required']))
      .toBeInTheDocument();
  });
});
