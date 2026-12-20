import {describe, expect, it, vi} from 'vitest';
import {render, screen, fireEvent} from '@testing-library/react';
import type {ProjectMember} from '../api/types';
import {I18nProvider} from '../i18n';
import {AssignmentTable,suggest} from './Staffing';

const members: ProjectMember[] = ['viewer','member','member'].map((role,i) => ({
  participant_id: String(i), role, functions: ['manager','architect','coder','reviewer'],
  scope_kind: 'project', scope_id: 'p', created_at: null, archived: false,
}));

describe('Назначения', () => {
  it('исключает наблюдателя и отделяет ревью от исполнения', () => {
    expect(suggest(members,1)).toEqual({manager:'1', coder:'1'});
    expect(suggest(members,2)).toEqual({manager:'1', coder:'1', reviewer:'2'});
    expect(suggest(members,3)).toEqual({manager:'1', architect:'1', coder:'1', reviewer:'2'});
  });
  it('сбрасывает конфликт после ручной замены кодера', () => {
    const change = vi.fn();
    render(<I18nProvider><AssignmentTable members={members} nameFor={String} team={suggest(members,2)} change={change}/></I18nProvider>);
    fireEvent.change(screen.getByLabelText('Назначение — Кодер'), {target:{value:'2'}});
    expect(change).toHaveBeenCalledWith({manager:'1',coder:'2',reviewer:null});
  });
});
