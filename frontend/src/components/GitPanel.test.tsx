import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { PublicationState } from '../api/types';
import { AuthProvider } from '../auth/AuthProvider';
import { I18nProvider } from '../i18n';
import { ru } from '../i18n/ru';
import { makeApi, makePublication, makeRepository } from '../test-utils';
import { GitPanel } from './GitPanel';

function renderPanel(client: ReturnType<typeof makeApi>) {
  return render(
    <I18nProvider>
      <AuthProvider client={client}>
        <GitPanel taskId="t1" projectId="p1" />
      </AuthProvider>
    </I18nProvider>,
  );
}

async function openAdvanced(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByText(ru['git.advanced']));
}

describe('GitPanel', () => {
  it('re-checks a claimed publication with an explicit reason', async () => {
    const user = userEvent.setup();
    const recheckPublication = vi.fn().mockResolvedValue({
      publication: makePublication({ state: 'confirmed' }),
    });
    const client = makeApi({
      getRepository: vi.fn().mockResolvedValue(makeRepository()),
      getPublication: vi.fn().mockResolvedValue(
        makePublication({
          state: 'claimed',
          method: 'manual_claim',
          confirmed_at: null,
          reason: 'merged by hand',
        }),
      ),
      recheckPublication,
    });

    renderPanel(client);

    // Технические формы скрыты в расширенном режиме (CR-12).
    await openAdvanced(user);
    const reasonInput = await screen.findByLabelText(ru['git.recheckReason']);
    await user.type(reasonInput, 'retry after the merge was pushed');
    await user.click(
      screen.getByRole('button', { name: ru['git.recheck'] }),
    );

    await waitFor(() => {
      expect(recheckPublication).toHaveBeenCalledWith('t1', {
        reason: 'retry after the merge was pushed',
      });
    });
  });

  it('renders verification values without repeating the label', async () => {
    const user = userEvent.setup();
    const client = makeApi({
      getRepository: vi.fn().mockResolvedValue(makeRepository()),
      getPublication: vi.fn().mockResolvedValue(null),
    });

    renderPanel(client);

    await openAdvanced(user);
    await user.click(
      await screen.findByRole('button', { name: ru['git.verify'] }),
    );

    const containedLabel = await screen.findByText(ru['git.contained']);
    const containedRow = containedLabel.closest('div');
    expect(containedRow).not.toBeNull();
    expect(
      within(containedRow as HTMLElement).getByText(ru['git.contained.yes']),
    ).toBeInTheDocument();
    // The label appears only once (as the term), not again as the value.
    expect(
      within(containedRow as HTMLElement).getAllByText(ru['git.contained']),
    ).toHaveLength(1);
    expect(screen.queryByText(ru['git.notContained'])).toBeNull();

    const filesLabel = await screen.findByText(ru['git.filesChanged']);
    const filesRow = filesLabel.closest('div');
    expect(filesRow).not.toBeNull();
    expect(
      within(filesRow as HTMLElement).getByText('1'),
    ).toBeInTheDocument();

    // The CI source is still shown next to the verdict.
    await waitFor(() => {
      expect(screen.getByText(/Checks API/)).toBeInTheDocument();
    });
  });

  it('is not mounted for a project without Git and without publication (CR-12)', async () => {
    const client = makeApi({
      getRepository: vi.fn().mockResolvedValue(null),
      getPublication: vi.fn().mockResolvedValue(null),
    });

    renderPanel(client);

    await waitFor(() =>
      expect(screen.queryByText(ru['git.title'])).toBeNull(),
    );
    expect(client.getRepository).toHaveBeenCalledWith('p1');
    // Технические формы не рисуются без Git.
    expect(
      screen.queryByRole('button', { name: ru['git.verify'] }),
    ).toBeNull();
  });

  it('keeps publication state visible in the compact block without opening advanced mode', async () => {
    const client = makeApi({
      getRepository: vi.fn().mockResolvedValue(makeRepository()),
      getPublication: vi
        .fn()
        .mockResolvedValue(makePublication({ state: 'pending' })),
    });

    renderPanel(client);

    const chip = await screen.findByTestId('git-pub-state');
    expect(chip).toHaveTextContent(ru['git.pubState.pending']);
    // Технические операции по умолчанию свёрнуты и открываются по явной команде.
    const advanced = document.querySelector('details.git-advanced');
    expect(advanced).not.toBeNull();
    expect((advanced as HTMLDetailsElement).open).toBe(false);
    await openAdvanced(userEvent.setup());
    expect((advanced as HTMLDetailsElement).open).toBe(true);
    expect(
      await screen.findByRole('button', { name: ru['git.verify'] }),
    ).toBeVisible();
  });
});

const STATE_CASES: {
  state: PublicationState;
  label: string;
  chipClass: string;
  title?: string;
}[] = [
  {
    state: 'confirmed',
    label: ru['git.pubState.confirmed'],
    chipClass: 'chip-confirmed',
  },
  {
    state: 'claimed',
    label: ru['git.pubState.claimed'],
    chipClass: 'chip-neutral',
    title: ru['git.pubState.claimedHint'],
  },
  {
    state: 'pending',
    label: ru['git.pubState.pending'],
    chipClass: 'chip-pending',
  },
  {
    state: 'needs_attention',
    label: ru['git.pubState.needs_attention'],
    chipClass: 'chip-warn',
  },
  {
    state: 'reconcile_failed',
    label: ru['git.pubState.reconcile_failed'],
    chipClass: 'chip-warn',
  },
];

describe('GitPanel publication state chip', () => {
  it.each(STATE_CASES)(
    'renders state $state as a localized chip',
    async ({ state, label, chipClass, title }) => {
      const client = makeApi({
        getPublication: vi
          .fn()
          .mockResolvedValue(makePublication({ state })),
      });
      renderPanel(client);

      const chip = await screen.findByTestId('git-pub-state');
      expect(chip).toHaveTextContent(label);
      expect(chip).not.toHaveTextContent(state);
      expect(chip).toHaveClass('chip', chipClass);
      if (title) {
        expect(chip).toHaveAttribute('title', title);
      } else {
        expect(chip).not.toHaveAttribute('title');
      }
    },
  );

  it('falls back to the raw value for an unknown state', async () => {
    const client = makeApi({
      getPublication: vi.fn().mockResolvedValue(
        makePublication({ state: 'weird_state' as PublicationState }),
      ),
    });
    renderPanel(client);

    const chip = await screen.findByTestId('git-pub-state');
    expect(chip).toHaveTextContent('weird_state');
    expect(chip).not.toHaveClass('chip-confirmed');
    expect(chip).not.toHaveClass('chip-warn');
    expect(chip).not.toHaveAttribute('title');
  });

  it('marks confirmed as confirmation and needs_attention as warning', async () => {
    for (const [state, chipClass] of [
      ['confirmed', 'chip-confirmed'],
      ['needs_attention', 'chip-warn'],
    ] as const) {
      const client = makeApi({
        getPublication: vi
          .fn()
          .mockResolvedValue(makePublication({ state })),
      });
      const { unmount } = renderPanel(client);

      const chip = await screen.findByTestId('git-pub-state');
      expect(chip).toHaveClass('chip', chipClass);
      unmount();
    }
  });
});
