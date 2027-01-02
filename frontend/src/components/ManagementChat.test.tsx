import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ApiError, managementChat } from '../api/client';
import type { Attachment, ManagementChannel } from '../api/types';
import { I18nProvider } from '../i18n';
import { ThemeProvider } from '../theme/ThemeProvider';
import { ru } from '../i18n/ru';
import { chatStrings } from '../shared/chat';
import { makeApi, makeProject, testParticipant } from '../test-utils';

const s = chatStrings('ru');

const uploadedAttachment = (overrides: Partial<Attachment> = {}): Attachment => ({
  id: 'att-77',
  filename: 'brief.txt',
  mime: 'text/plain',
  kind: 'text',
  size_bytes: 11,
  sha256: 'a'.repeat(64),
  ...overrides,
});

const briefFile = () => new File(['hello world'], 'brief.txt', { type: 'text/plain' });

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
});

// Spy на модуле managementChat живёт между тестами — возвращаем оригиналы.
afterEach(() => {
  vi.restoreAllMocks();
});

const management = {
  lead_id: 'lead-lead1', advisor_id: 'adv1', lead_version: 2, advisor_version: 1,
  policy_version: 1, mode: 'a1' as const, effective_autonomy: 'a1' as const,
  can_configure: true, blockers: [],
};
const project = makeProject({
  id: 'p1', name: 'Альфа', role: 'owner', management,
  lead_candidates: [
    { id: 'lead-lead1', name: 'Виктор', kind: 'internal', handle: 'viktor', eligible: true },
  ],
});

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

function clientFor(overrides: Partial<Parameters<typeof makeApi>[0]> = {}) {
  return makeApi({
    listProjects: vi.fn().mockResolvedValue([project]),
    getProject: vi.fn().mockResolvedValue(project),
    listTasks: vi.fn().mockResolvedValue([]),
    listDocuments: vi.fn().mockResolvedValue([]),
    ...overrides,
  });
}

function channel(overrides: Partial<ManagementChannel> = {}): ManagementChannel {
  return {
    id: 'chat', lead_version: 2, owner: true, is_lead: false,
    lead_id: 'lead-lead1', active: true,
    messages: [], before: null, turn: null,
    ...overrides,
  };
}

/**
 * Рендер вкладки «План» с каналом управления (по образцу StrategyChat.test.tsx:
 * клиент через makeApi, сеть канала — через spy на managementChat).
 */
async function openPlanWith(
  channelData: ManagementChannel,
  overrides: Partial<Parameters<typeof makeApi>[0]> = {},
) {
  const read = vi.spyOn(managementChat, 'read').mockResolvedValue(channelData);
  const client = clientFor(overrides);
  renderAt('/projects/p1/plan', client);
  const chat = await screen.findByTestId('management-chat');
  return { read, client, chat };
}

describe('Управленческий чат «Плана работ» (этап E2: вложения)', () => {
  it('«+», приём файлов и чипы в композере; отправка без текста несёт attachment_ids', async () => {
    const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment());
    const send = vi.spyOn(managementChat, 'send').mockResolvedValue({});
    const { chat } = await openPlanWith(channel(), { uploadAttachment });

    // Приёмник файлов подключён («+» и скрытый input).
    expect(within(chat).getByTestId('chat-attach')).toBeInTheDocument();
    expect(within(chat).getByTestId('chat-file-input')).toBeInTheDocument();
    // Пустой черновик без вложений — отправка недоступна.
    expect(within(chat).getByTestId('chat-send')).toBeDisabled();

    fireEvent.change(within(chat).getByTestId('chat-file-input'), {
      target: { files: [briefFile()] },
    });
    expect(uploadAttachment).toHaveBeenCalledWith('p1', expect.any(File), expect.anything());

    const row = await within(chat).findByTestId('chat-attachments');
    expect(row).toHaveTextContent('brief.txt');
    // Загрузка завершилась: чип ready, отправка доступна без текста.
    await waitFor(() =>
      expect(row.querySelector('.apptrek-chat-attach')).not.toHaveAttribute('aria-busy'),
    );
    const sendButton = within(chat).getByTestId('chat-send');
    expect(sendButton).toBeEnabled();
    fireEvent.keyDown(within(chat).getByLabelText(ru['mgchat.message']), { key: 'Enter' });

    await waitFor(() => expect(send).toHaveBeenCalledWith(
      'p1',
      { body: '', intent: 'request_reply', lead_version: 2, run_id: null, attachment_ids: ['att-77'] },
      expect.any(String),
    ));
    // После успешной отправки черновики очищены.
    await waitFor(() =>
      expect(within(chat).queryByTestId('chat-attachments')).toBeNull(),
    );
  });

  it('черновик в загрузке блокирует отправку, сети сообщений нет', async () => {
    const uploadAttachment = vi.fn(() => new Promise<Attachment>(() => {}));
    const send = vi.spyOn(managementChat, 'send').mockResolvedValue({});
    const { chat } = await openPlanWith(channel(), { uploadAttachment });

    fireEvent.change(within(chat).getByTestId('chat-file-input'), {
      target: { files: [briefFile()] },
    });
    const row = await within(chat).findByTestId('chat-attachments');
    expect(row.querySelector('.apptrek-chat-attach')).toHaveAttribute('aria-busy', 'true');

    expect(within(chat).getByTestId('chat-send')).toBeDisabled();
    fireEvent.keyDown(within(chat).getByLabelText(ru['mgchat.message']), { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
  });

  it('неподдерживаемый тип — черновик с ошибкой без сети, отправка заблокирована', async () => {
    const uploadAttachment = vi.fn();
    const send = vi.spyOn(managementChat, 'send').mockResolvedValue({});
    const { chat } = await openPlanWith(channel(), { uploadAttachment });

    fireEvent.change(within(chat).getByTestId('chat-file-input'), {
      target: { files: [new File(['MZ'], 'virus.exe', { type: 'application/x-msdownload' })] },
    });
    const row = await within(chat).findByTestId('chat-attachments');
    expect(row).toHaveTextContent(s.unsupportedType);
    expect(uploadAttachment).not.toHaveBeenCalled();
    expect(within(chat).getByTestId('chat-send')).toBeDisabled();
    fireEvent.keyDown(within(chat).getByLabelText(ru['mgchat.message']), { key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
  });

  it('«Сохранить заметку» несёт attachment_ids; без вложений поле в теле отсутствует', async () => {
    const user = userEvent.setup();
    const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment({ id: 'att-9' }));
    const send = vi.spyOn(managementChat, 'send').mockResolvedValue({});
    const { chat } = await openPlanWith(channel(), { uploadAttachment });
    const textarea = within(chat).getByLabelText(ru['mgchat.message']);

    await user.type(textarea, 'Заметка с файлом');
    fireEvent.change(within(chat).getByTestId('chat-file-input'), {
      target: { files: [briefFile()] },
    });
    await waitFor(() =>
      expect(
        within(chat).getByTestId('chat-attachments').querySelector('.apptrek-chat-attach'),
      ).not.toHaveAttribute('aria-busy'),
    );
    await user.click(within(chat).getByTestId('chat-secondary-note'));
    await waitFor(() => expect(send).toHaveBeenCalledWith(
      'p1',
      { body: 'Заметка с файлом', intent: 'note', lead_version: 2, run_id: null, attachment_ids: ['att-9'] },
      expect.any(String),
    ));

    // Успешная отправка очистила вложения и черновик; повторная заметка без
    // вложений уходит без поля attachment_ids (обратно совместимо с сервером).
    await waitFor(() =>
      expect(within(chat).queryByTestId('chat-attachments')).toBeNull(),
    );
    send.mockClear();
    await user.type(textarea, 'Просто заметка');
    await user.click(within(chat).getByTestId('chat-secondary-note'));
    await waitFor(() => expect(send).toHaveBeenCalledWith(
      'p1',
      { body: 'Просто заметка', intent: 'note', lead_version: 2, run_id: null },
      expect.any(String),
    ));
  });

  it('422 vision_unsupported — понятный текст, черновик и вложения сохранены', async () => {
    const user = userEvent.setup();
    const uploadAttachment = vi.fn().mockResolvedValue(uploadedAttachment());
    vi.spyOn(managementChat, 'send')
      .mockRejectedValue(new ApiError(422, 'vision_unsupported', 'vision unsupported'));
    const { chat } = await openPlanWith(channel(), { uploadAttachment });

    fireEvent.change(within(chat).getByTestId('chat-file-input'), {
      target: { files: [briefFile()] },
    });
    await waitFor(() =>
      expect(
        within(chat).getByTestId('chat-attachments').querySelector('.apptrek-chat-attach'),
      ).not.toHaveAttribute('aria-busy'),
    );
    const textarea = within(chat).getByLabelText(ru['mgchat.message']);
    await user.type(textarea, 'Смотрите вложение');
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await within(chat).findByRole('alert')).toHaveTextContent(s.visionUnsupported);
    expect(within(chat).getByRole('alert')).not.toHaveTextContent('vision_unsupported');
    // Черновик и текст не потеряны; после снятия pending отправка снова доступна.
    expect(within(chat).getByTestId('chat-attachments')).toHaveTextContent('brief.txt');
    expect(textarea).toHaveValue('Смотрите вложение');
    await waitFor(() => expect(within(chat).getByTestId('chat-send')).toBeEnabled());
  });

  it('сообщения истории с attachments попадают в ленту со ссылками на содержимое', async () => {
    const messageWithFiles = {
      id: 'm2',
      author_name: 'Я',
      author_participant_id: testParticipant.id,
      body: 'Схема приложена',
      attachments: [
        uploadedAttachment({ id: 'att-9', filename: 'schema.png', mime: 'image/png', kind: 'image', size_bytes: 2048 }),
        uploadedAttachment({ id: 'att-10', filename: 'report.md', mime: 'text/markdown', kind: 'text', size_bytes: 4096, text_chars: 4321 }),
      ],
    };
    const { chat } = await openPlanWith(channel({ messages: [messageWithFiles] }));
    const message = await within(chat).findByTestId('chat-message-m2');

    const imageLink = message.querySelector('.apptrek-chat-attachlist__image');
    expect(imageLink).toHaveAttribute('href', '/api/v1/attachments/att-9/content');
    expect(imageLink).toHaveAttribute('target', '_blank');
    expect(message.querySelector('.apptrek-chat-attachlist__file')).toHaveAttribute(
      'href',
      '/api/v1/attachments/att-10/content',
    );
  });
});
