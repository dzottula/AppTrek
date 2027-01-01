import { describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nProvider } from '../../i18n';
import {
  Avatar,
  Badge,
  Button,
  DataTable,
  Dialog,
  ErrorState,
  FormField,
  IconButton,
  Metric,
  Panel,
  SafeMarkdown,
  SearchInput,
  Tabs,
  Tag,
  ToastProvider,
  useToast,
} from './index';

describe('слой совместимости shared/ui поверх shared/ds', () => {
  it('Button и IconButton рендерят кнопки дизайн-системы с прежними пропсами', () => {
    render(
      <>
        <Button variant="primary">Сохранить</Button>
        <Button variant="danger" pending>
          Удалить
        </Button>
        <IconButton label="Закрыть панель">
          <span aria-hidden="true">×</span>
        </IconButton>
      </>,
    );
    expect(screen.getByRole('button', { name: 'Сохранить' })).toHaveClass(
      'ds-btn',
      'ds-btn--primary',
    );
    const pending = screen.getByRole('button', { name: 'Удалить' });
    expect(pending).toBeDisabled();
    expect(pending).toHaveAttribute('aria-busy', 'true');
    expect(pending).toHaveClass('ds-btn--danger');
    const icon = screen.getByRole('button', { name: 'Закрыть панель' });
    expect(icon).toHaveClass('ds-icon-btn', 'ds-icon-btn--secondary');
    expect(icon).toHaveAttribute('title', 'Закрыть панель');
  });

  it('Panel и Metric рендерятся карточками дизайн-системы', () => {
    render(
      <Panel title="Сводка">
        <Metric label="Задач" value="7" />
      </Panel>,
    );
    const card = screen.getByText('Сводка').closest('.ds-card') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card).toHaveClass('ds-compat-panel');
    const metric = screen.getByText('Задач').closest('.ds-metric') as HTMLElement;
    expect(metric).not.toBeNull();
    expect(within(metric).getByText('7')).toBeInTheDocument();
  });

  it('Badge, Tag и Avatar используют компоненты дизайн-системы', () => {
    render(
      <>
        <Badge tone="warn">На проверке</Badge>
        <Badge tone="success">Готово</Badge>
        <Tag>dev</Tag>
        <Avatar name="Мария Петрова" portrait="/portraits/p01.webp" size={30} />
      </>,
    );
    expect(screen.getByText('На проверке')).toHaveClass('ds-status', 'ds-status--warning');
    expect(screen.getByText('Готово')).toHaveClass('ds-status', 'ds-status--success');
    expect(screen.getByText('dev')).toHaveClass('ds-tag');
    const avatar = screen.getByRole('img', { name: 'Мария Петрова' });
    expect(avatar).toHaveClass('ds-avatar', 'ds-avatar--30');
    expect(avatar.querySelector('img')).toHaveAttribute('src', '/portraits/p01.webp');
  });

  it('Tabs рендерит вкладки дизайн-системы без собственной панели', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Tabs
        ariaLabel="Разделы"
        active="a"
        onChange={onChange}
        tabs={[
          { id: 'a', label: 'Первая' },
          { id: 'b', label: 'Вторая' },
        ]}
      />,
    );
    expect(screen.getByRole('tab', { name: 'Первая' })).toHaveClass('is-active');
    expect(screen.queryByRole('tabpanel')).not.toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Вторая' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });

  it('SearchInput очищает значение по кнопке с локализованным именем', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SearchInput
        ariaLabel="Поиск"
        clearLabel="Очистить поиск"
        value="запрос"
        onChange={onChange}
      />,
    );
    expect(screen.getByRole('searchbox')).toHaveValue('запрос');
    await user.click(screen.getByRole('button', { name: 'Очистить поиск' }));
    expect(onChange).toHaveBeenCalledWith('');
  });

  it('DataTable сохраняет прежние пропсы и переводит колонки в дизайн-систему', () => {
    render(
      <DataTable
        ariaLabel="Задачи"
        rows={[{ id: '1', name: 'Альфа' }]}
        getRowId={(row) => row.id}
        columns={[{ key: 'name', header: 'Название', render: (row) => row.name }]}
        emptyMessage="Пусто"
      />,
    );
    expect(screen.getByRole('table', { name: 'Задачи' })).toBeInTheDocument();
    expect(screen.getByRole('cell', { name: 'Альфа' })).toBeInTheDocument();
  });

  it('Dialog рендерит диалог дизайн-системы и содержит прежние actions в подвале', async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const onConfirm = vi.fn();
    render(
      <Dialog
        open
        onClose={onClose}
        title="Отозвать доступ"
        actions={
          <Button variant="primary" onClick={onConfirm}>
            Подтвердить
          </Button>
        }
      >
        <p>Текст</p>
      </Dialog>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Отозвать доступ' });
    expect(dialog).toHaveClass('ds-dialog');
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    await user.click(within(dialog).getByRole('button', { name: 'Подтвердить' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.keyboard('{Escape}');
    expect(onClose).toHaveBeenCalled();
  });

  it('FormField связывает ошибку и подсказку с полем через aria-атрибуты', () => {
    render(
      <FormField
        label="Название"
        htmlFor="compat-name"
        hint="Подсказка"
        help="Помощь"
        error="Обязательное поле"
      >
        <input id="compat-name" />
      </FormField>,
    );
    const input = document.getElementById('compat-name') as HTMLInputElement;
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input.getAttribute('aria-describedby')).toContain('compat-name-hint');
    expect(input.getAttribute('aria-describedby')).toContain('compat-name-error');
    const error = screen.getByRole('alert');
    expect(error).toHaveAttribute('id', 'compat-name-error');
    expect(error).toHaveTextContent('Обязательное поле');
    expect(screen.getByRole('button', { name: 'Помощь' })).toHaveClass('ds-help');
  });

  it('состояния и SafeMarkdown рендерятся компонентами дизайн-системы', () => {
    render(
      <>
        <ErrorState description="Сервер недоступен" onRetry={() => undefined} retryLabel="Повторить" />
        <SafeMarkdown content={'# Заголовок'} />
      </>,
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Сервер недоступен');
    expect(screen.getByRole('button', { name: 'Повторить' })).toHaveClass('ds-btn');
    expect(document.querySelector('.ds-markdown h3')).toHaveTextContent('Заголовок');
  });

  it('useToast().notify показывает тост дизайн-системы в единственном провайдере', async () => {
    const user = userEvent.setup();
    function Harness() {
      const { notify } = useToast();
      return (
        <button type="button" onClick={() => notify('Сохранено', { tone: 'success' })}>
          Показать
        </button>
      );
    }
    render(
      <I18nProvider>
        <ToastProvider>
          <Harness />
        </ToastProvider>
      </I18nProvider>,
    );
    await user.click(screen.getByRole('button', { name: 'Показать' }));
    const toast = screen.getByText('Сохранено').closest('.ds-toast') as HTMLElement;
    expect(toast).not.toBeNull();
    expect(toast).toHaveClass('ds-toast--success');
    expect(document.querySelectorAll('.ds-toast-region')).toHaveLength(1);
    expect(document.querySelector('.toast-region')).toBeNull();
  });
});
