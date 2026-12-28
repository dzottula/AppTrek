import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Input, SearchInput, Select, Textarea } from './Field';

describe('Input', () => {
  it('associates the label with the control', () => {
    render(<Input label="Имя" id="person-name" />);
    const input = screen.getByLabelText('Имя');
    expect(input).toHaveAttribute('id', 'person-name');
    expect(document.querySelector('label[for="person-name"]')).not.toBeNull();
  });

  it('binds hint and error ids through aria-describedby', () => {
    render(<Input label="Имя" hint="Подсказка" error="Обязательное поле" />);
    const input = screen.getByLabelText('Имя');
    expect(input).toHaveAttribute('aria-invalid', 'true');
    const describedBy = input.getAttribute('aria-describedby') ?? '';
    expect(describedBy).toContain(`${input.id}-hint`);
    expect(describedBy).toContain(`${input.id}-error`);
    expect(document.getElementById(`${input.id}-hint`)).toHaveTextContent(
      'Подсказка',
    );
    expect(screen.getByRole('alert')).toHaveTextContent('Обязательное поле');
  });

  it('marks a required field', () => {
    render(<Input label="Имя" required />);
    // В доступное имя попадает и звёздочка обязательности.
    expect(screen.getByRole('textbox', { name: /Имя/ })).toHaveAttribute('required');
    expect(screen.getByLabelText('Имя', { exact: false })).toBeInTheDocument();
    expect(document.querySelector('.ds-required')).toBeInTheDocument();
  });
});

describe('Select', () => {
  it('renders options and custom arrow inside the wrapper', () => {
    render(
      <Select
        label="Роль"
        options={[
          { value: 'owner', label: 'Владелец' },
          { value: 'member', label: 'Участник', disabled: true },
        ]}
      />,
    );
    const select = screen.getByLabelText('Роль') as HTMLSelectElement;
    expect(select).toHaveClass('ds-select');
    expect(select.options).toHaveLength(2);
    expect(select.options[1].disabled).toBe(true);
    const wrap = select.parentElement;
    expect(wrap).toHaveClass('ds-select-wrap');
    expect(wrap?.querySelector('.ds-select-arrow')).not.toBeNull();
  });
});

describe('Textarea', () => {
  it('renders a textarea control with the label bound', () => {
    render(<Textarea label="Описание" />);
    expect(screen.getByLabelText('Описание')).toHaveClass('ds-textarea');
  });
});

describe('SearchInput', () => {
  it('has an aria-label and reports typed value', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<SearchInput ariaLabel="Поиск задач" value="" onChange={onChange} />);
    const input = screen.getByRole('searchbox', { name: 'Поиск задач' });
    await user.type(input, 'а');
    expect(onChange).toHaveBeenCalledWith('а');
    expect(screen.queryByRole('button', { name: 'Очистить' })).not.toBeInTheDocument();
  });

  it('shows the clear button for a non-empty value and calls onClear', async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    render(
      <SearchInput
        ariaLabel="Поиск задач"
        value="фильтр"
        onChange={vi.fn()}
        onClear={onClear}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Очистить' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it('falls back to empty value when onClear is not given', async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <SearchInput ariaLabel="Поиск задач" value="фильтр" onChange={onChange} />,
    );
    await user.click(screen.getByRole('button', { name: 'Очистить' }));
    expect(onChange).toHaveBeenCalledWith('');
  });
});
