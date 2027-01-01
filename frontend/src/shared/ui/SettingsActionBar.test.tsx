import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SettingsActionBar } from './SettingsActionBar';

describe('SettingsActionBar', () => {
  it('keeps cancel and save on the right after the contextual actions', () => {
    render(
      <SettingsActionBar
        onCancel={() => {}}
        cancelLabel="Отмена"
        onSave={() => {}}
        saveLabel="Сохранить изменения"
      >
        <button type="button">Аварийная остановка</button>
      </SettingsActionBar>,
    );

    const bar = document.querySelector('.ds-setting-actions');
    expect(bar).not.toBeNull();
    const buttons = Array.from(bar!.querySelectorAll('button')).map(
      (button) => button.textContent,
    );
    expect(buttons).toEqual([
      'Аварийная остановка',
      'Отмена',
      'Сохранить изменения',
    ]);
    expect(screen.getByRole('button', { name: 'Отмена' })).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Сохранить изменения' }),
    ).toBeInTheDocument();
  });

  it('disables and marks the save button while pending', () => {
    render(
      <SettingsActionBar
        onCancel={() => {}}
        cancelLabel="Отмена"
        onSave={() => {}}
        saveLabel="Сохранить изменения"
        savePending
      />,
    );
    expect(
      screen.getByRole('button', { name: 'Сохранить изменения' }),
    ).toBeDisabled();
  });

  it('invokes cancel and save handlers', async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onSave = vi.fn();
    render(
      <SettingsActionBar
        onCancel={onCancel}
        cancelLabel="Отмена"
        onSave={onSave}
        saveLabel="Сохранить изменения"
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Отмена' }));
    await user.click(
      screen.getByRole('button', { name: 'Сохранить изменения' }),
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
