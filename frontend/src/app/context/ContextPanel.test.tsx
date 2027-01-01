import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Link } from 'react-router-dom';
import { AuthProvider } from '../../auth/AuthProvider';
import { EventStreamProvider } from '../../realtime/EventStreamProvider';
import { I18nProvider } from '../../i18n';
import { ru } from '../../i18n/ru';
import { makeApi, makeTask } from '../../test-utils';
import {
  ContextPanelProvider,
  useContextPanel,
} from './ContextPanelProvider';
import { ChatDock, ContextDrawer } from './ContextPanel';

function PanelControls() {
  const {
    openChat,
    closeChat,
    togglePin,
    openEntity,
    closeEntity,
    toggleExpand,
    chatOpen,
    chatPinned,
    entity,
    expanded,
  } = useContextPanel();

  return (
    <div>
      <button type="button" onClick={openChat}>
        openChat
      </button>
      <button type="button" onClick={closeChat}>
        closeChat
      </button>
      <button type="button" onClick={togglePin}>
        togglePin
      </button>
      <button type="button" onClick={() => openEntity('task', 't1')}>
        openEntity
      </button>
      <button type="button" onClick={closeEntity}>
        closeEntity
      </button>
      <button type="button" onClick={toggleExpand}>
        toggleExpand
      </button>
      <span data-testid="state">
        {JSON.stringify({ chatOpen, chatPinned, entity, expanded })}
      </span>
    </div>
  );
}

beforeEach(() => {
  sessionStorage.clear();
});

afterEach(() => {
  sessionStorage.clear();
});

// The task entity renders the real TaskPanel, which needs an API client.
function clientForPanel() {
  return makeApi({
    getTask: vi.fn().mockResolvedValue(makeTask({ id: 't1' })),
  });
}

function renderHarness() {
  const client = clientForPanel();
  return render(
    <I18nProvider>
      <AuthProvider client={client}>
        <EventStreamProvider>
          <MemoryRouter initialEntries={['/one']}>
            <ContextPanelProvider>
              <section>
                <Link to="/two">go-two</Link>
                <PanelControls />
              </section>
              <ChatDock />
              <ContextDrawer />
            </ContextPanelProvider>
          </MemoryRouter>
        </EventStreamProvider>
      </AuthProvider>
    </I18nProvider>,
  );
}

describe('context panel (CTX-01…04)', () => {
  it('keeps a single right-side slot: opening an entity hides the chat without destroying it', async () => {
    const user = userEvent.setup();
    renderHarness();

    await user.click(screen.getByRole('button', { name: 'openChat' }));
    expect(screen.getByTestId('chat-drawer')).toBeInTheDocument();

    // A draft survives the displacement.
    await user.type(screen.getByLabelText(ru['shell.chatPlaceholder']), 'черновик');

    await user.click(screen.getByRole('button', { name: 'openEntity' }));
    expect(screen.queryByTestId('chat-drawer')).not.toBeInTheDocument();
    const drawer = screen.getByTestId('entity-drawer');
    expect(drawer).toBeInTheDocument();
    expect(drawer).toHaveAttribute('data-entity-kind', 'task');
    // Сырой id остаётся в data-атрибутах, но не показывается в шапке:
    // там только локализованный тип сущности.
    expect(drawer).toHaveAttribute('data-entity-id', 't1');
    const head = drawer.querySelector('.ds-drawer-head') as HTMLElement;
    expect(within(head).queryByText('t1')).not.toBeInTheDocument();
    expect(head).toHaveTextContent(ru['entity.task']);
    // Немодальная панель: рабочая область доступна, фокус не запирается.
    expect(drawer).not.toHaveAttribute('aria-modal');
    expect(drawer).toHaveAttribute('data-entity-id', 't1');

    await user.click(screen.getByRole('button', { name: 'closeEntity' }));
    expect(await screen.findByTestId('chat-drawer')).toBeInTheDocument();
    expect(
      screen.getByLabelText(ru['shell.chatPlaceholder']),
    ).toHaveValue('черновик');
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
  });

  it('does not resurrect an initially closed chat after an entity closes', async () => {
    const user = userEvent.setup();
    renderHarness();

    await user.click(screen.getByRole('button', { name: 'openEntity' }));
    expect(screen.getByTestId('entity-drawer')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'closeEntity' }));
    expect(screen.queryByTestId('chat-drawer')).not.toBeInTheDocument();
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
  });

  it('closes an unpinned chat when navigating between sections but keeps a pinned one', async () => {
    const user = userEvent.setup();
    renderHarness();

    // Unpinned: navigation closes the chat.
    await user.click(screen.getByRole('button', { name: 'openChat' }));
    expect(screen.getByTestId('chat-drawer')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'go-two' }));
    await waitFor(() =>
      expect(screen.queryByTestId('chat-drawer')).not.toBeInTheDocument(),
    );

    // Pinned: navigation keeps the chat docked.
    await user.click(screen.getByRole('button', { name: 'openChat' }));
    await user.click(screen.getByRole('button', { name: 'togglePin' }));
    expect(screen.getByTestId('chat-dock')).toBeInTheDocument();
    await user.click(screen.getByRole('link', { name: 'go-two' }));
    expect(screen.getByTestId('chat-dock')).toBeInTheDocument();
  });

  it('lays an entity into the main area next to the docked chat and restores the chat on close', async () => {
    const user = userEvent.setup();
    renderHarness();

    await user.click(screen.getByRole('button', { name: 'openChat' }));
    await user.click(screen.getByRole('button', { name: 'togglePin' }));
    await user.click(screen.getByRole('button', { name: 'openEntity' }));

    expect(screen.getByTestId('chat-dock')).toBeInTheDocument();
    const entity = screen.getByTestId('entity-drawer');
    expect(entity).toHaveClass('ds-drawer--entity-main');

    await user.click(screen.getByRole('button', { name: 'closeEntity' }));
    expect(screen.getByTestId('chat-dock')).toBeInTheDocument();
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
  });

  it('toggles expand without losing the entity context and Escape closes the active panel', async () => {
    const user = userEvent.setup();
    renderHarness();

    await user.click(screen.getByRole('button', { name: 'openChat' }));
    await user.click(screen.getByRole('button', { name: 'openEntity' }));
    await user.click(screen.getByRole('button', { name: 'toggleExpand' }));
    expect(screen.getByTestId('entity-drawer')).toHaveClass('ds-drawer--expanded');
    expect(screen.getByTestId('entity-drawer')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    // First Escape collapses the expanded panel.
    expect(screen.getByTestId('entity-drawer')).not.toHaveClass(
      'ds-drawer--expanded',
    );
    expect(screen.getByTestId('entity-drawer')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('entity-drawer')).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-drawer')).toBeInTheDocument();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('chat-drawer')).not.toBeInTheDocument();
  });

  it('keeps the pin state visible with aria-pressed', async () => {
    const user = userEvent.setup();
    renderHarness();

    await user.click(screen.getByRole('button', { name: 'openChat' }));
    const pin = screen.getByRole('button', {
      name: ru['shell.pinChat'],
    });
    expect(pin).toHaveAttribute('aria-pressed', 'false');
    await user.click(pin);
    expect(
      screen.getByRole('button', { name: ru['shell.unpinChat'] }),
    ).toHaveAttribute('aria-pressed', 'true');
  });

  it('the Dasha chat is honest: no messages, disabled sending with an explanation', async () => {
    const user = userEvent.setup();
    renderHarness();

    await user.click(screen.getByRole('button', { name: 'openChat' }));

    expect(screen.getByText(ru['shell.chatEmpty'])).toBeInTheDocument();
    const send = screen.getByRole('button', { name: ru['discussions.send'] });
    expect(send).toBeDisabled();
    expect(screen.getByText(ru['shell.chatSendDisabled'])).toBeInTheDocument();
  });
});
