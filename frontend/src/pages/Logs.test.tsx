import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { App } from '../App';
import { ThemeProvider } from '../theme/ThemeProvider';
import { I18nProvider } from '../i18n';
import { makeApi, makeProject, testMe } from '../test-utils';

function openAt(path: string) {
  const client = makeApi({
    getMe: vi.fn().mockResolvedValue({...testMe, memberships: [
      {scope_kind: 'instance', scope_id: null, role: 'admin'},
    ]}),
    listProjects: vi.fn().mockResolvedValue([makeProject()]),
    listModelProviders: vi.fn().mockResolvedValue([]),
    listModelConfigs: vi.fn().mockResolvedValue([]),
  });
  return render(<I18nProvider><ThemeProvider><MemoryRouter initialEntries={[path]}>
    <App client={client} />
  </MemoryRouter></ThemeProvider></I18nProvider>);
}

afterEach(() => {vi.restoreAllMocks(); vi.unstubAllGlobals();});

describe('personal ChatGPT and logs', () => {
  it('links a specific provider failure to its timeline', async () => {
    const user = userEvent.setup();
    const fetch = vi.fn(async () => new Response(JSON.stringify({cursor:null,items:[{
      id:'a', operation:'abc', stage:'provider_result', outcome:'error', source:'trace',
      at:'2026-12-01T10:00:00Z', code:'chatgpt_quota', data:{http:429},
    }]})));
    vi.stubGlobal('fetch',fetch);
    openAt('/logs?operation=abc');
    await user.click(await screen.findByText('chatgpt_quota', {selector: 'small'}));
    expect(await screen.findByText(/Лимит подписки/)).toBeInTheDocument();
    expect(fetch).toHaveBeenCalledWith('/api/v1/logs?operation=abc',expect.anything());
  });

  it('never reaches a local helper or downloads a sign-in EXE', async () => {
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const popup = vi.spyOn(window, 'open');
    openAt('/settings?section=models');
    expect(await screen.findByTestId('pm-add-provider')).toBeInTheDocument();
    expect(document.body.innerHTML).not.toMatch(/AppTrek-SignIn|18089|chatgpt-callback/);
    expect(download).not.toHaveBeenCalled();
    expect(popup).not.toHaveBeenCalled();
  });
});
