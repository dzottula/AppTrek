import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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

  it('requires consent, rejects foreign callbacks, selects the issued model slug', async () => {
    const user = userEvent.setup();
    const popup = {location:{replace:vi.fn()},close:vi.fn()};
    vi.spyOn(window,'open').mockReturnValue(popup as unknown as Window);
    const calls: string[] = [];
    vi.stubGlobal('fetch',vi.fn(async (url:string, init:RequestInit) => {
      const action = url.split('?')[0].split('/').pop()!;
      calls.push(action);
      if (action==='select') expect(JSON.parse(String(init.body))).toMatchObject({
        model_id:'sample', participant_id:'actor', consent:true, operation_id:'op',
      });
      const outcomes:Record<string,unknown> = {
        status:{enabled:true,connected:calls.includes('select'),participant_id:'actor',revision:null},
        start:{operation_id:'op',url:'https://auth.openai.com/api/accounts/authorize'},
        finish:{operation_id:'op'},models:{models:['sample'],names:{sample:'Test model'}},
        select:{connected:true},
      };
      return new Response(JSON.stringify(outcomes[action]));
    }));
    openAt('/settings?section=models');
    expect(screen.queryByText(/Личная подписка/)).toBeNull();
    await user.click(await screen.findByTestId('pm-add-provider'));
    await user.selectOptions(screen.getByLabelText('Тип API'), 'openai_responses');
    const connect = await screen.findByRole('button',{name:'Войти через ChatGPT'});
    expect(connect).toBeDisabled();
    await user.click(screen.getByRole('checkbox',{name:/Разрешаю хранить/}));
    await user.click(connect);
    await waitFor(() => expect(popup.location.replace).toHaveBeenCalled());
    function callback(origin:string) {
      window.dispatchEvent(new MessageEvent('message',{source:popup as unknown as Window,
        origin,data:{type:'apptrek-chatgpt',payload:{state:'synthetic'}}}));
    }
    callback('https://invalid.example');
    expect(calls).not.toContain('finish');
    callback(location.origin);
    const input = await screen.findByLabelText('Модель ChatGPT');
    expect(document.querySelector('#siwc-models option')?.getAttribute('value')).toBe('sample');
    expect(document.querySelector('#pm-provider-key')).toBeDisabled();
    await user.type(input,'sample');
    await user.click(screen.getByText('Проверить и назначить @codex'));
    expect(await screen.findByText('К обсуждениям')).toBeInTheDocument();
    expect(calls.filter(v=>v==='finish')).toHaveLength(1);
  });
});

it('pairs the Windows helper with one ticket and keeps the browser out of the token exchange', async () => {
  const user = userEvent.setup();
  const download = vi.spyOn(HTMLAnchorElement.prototype,'click').mockImplementation(() => {});
  const popup = vi.spyOn(window, 'open');
  const pair = {operation_id:'op', ticket:'one-use'};
  const fetch = vi.fn(async (url:string, init:RequestInit) => {
    if (url === 'http://127.0.0.1:18089/pair') {
      expect(JSON.parse(String(init.body))).toEqual(pair);
      expect(init.credentials).toBe('omit');
      expect(init.redirect).toBe('error');
      return new Response('paired');
    }
    const action = url.split('?')[0].split('/').pop()!;
    const responses:Record<string,unknown> = {
      status:init.body ? {ready:true} : {enabled:true,helper:true,participant_id:'actor'},
      start:pair, models:{models:['example'],names:{}},
    };
    return new Response(JSON.stringify(responses[action]));
  });
  vi.stubGlobal('fetch',fetch);
  openAt('/settings?section=models');
  await user.click(await screen.findByTestId('pm-add-provider'));
  await user.selectOptions(screen.getByLabelText('Тип API'), 'openai_responses');
  await user.click(await screen.findByRole('checkbox',{name:/Разрешаю хранить/}));
  await user.click(screen.getByRole('button',{name:'Войти через ChatGPT'}));
  expect(await screen.findByLabelText('Модель ChatGPT')).toBeInTheDocument();
  expect(download).toHaveBeenCalledOnce();
  expect(popup).not.toHaveBeenCalled();
  expect(document.querySelector('#pm-provider-key')).toBeDisabled();
  expect(fetch.mock.calls.some(([url]) => url.includes('/chatgpt/helper'))).toBe(false);
});
