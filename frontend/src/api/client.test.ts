import { describe, it, expect, afterEach, vi } from 'vitest';
import { apiClient, setCsrfToken } from './client';
import { makeToken, testParticipant } from '../test-utils';

const body = {
  email: 'alice@example.org',
  password: 'password123',
  handle: 'alice',
  display_name: 'Alice',
};

function stubFetch() {
  const fetchMock = vi.fn().mockResolvedValue({
    ok: true,
    status: 201,
    text: async () => JSON.stringify({ participant: testParticipant }),
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function headersOf(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls[0][1].headers as Record<string, string>;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('bootstrap setup token', () => {
  it('omits X-Setup-Token when no token is given', async () => {
    const fetchMock = stubFetch();

    await apiClient.bootstrap(body);

    expect(headersOf(fetchMock)).not.toHaveProperty('X-Setup-Token');
  });

  it('sends X-Setup-Token when a token is given', async () => {
    const fetchMock = stubFetch();

    await apiClient.bootstrap(body, 's3cret-token');

    expect(headersOf(fetchMock)['X-Setup-Token']).toBe('s3cret-token');
  });
});

describe('project tokens', () => {
  afterEach(() => {
    setCsrfToken(null);
  });

  it('sends an Idempotency-Key and the CSRF token when issuing a token', async () => {
    setCsrfToken('csrf-test');
    const token = makeToken();
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      text: async () =>
        JSON.stringify({ token, raw_token: 'ap_TESTTOKENclient' }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const created = await apiClient.createProjectToken('p1', {
      name: 'ci',
      scopes: ['assignment:read'],
      expires_in_days: 7,
    });

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(url).toBe('/api/v1/projects/p1/tokens');
    expect(init.method).toBe('POST');
    expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{32,36}$/);
    expect(headers['X-CSRF-Token']).toBe('csrf-test');
    expect(JSON.parse(String(init.body))).toEqual({
      name: 'ci',
      scopes: ['assignment:read'],
      expires_in_days: 7,
    });
    expect(created.token).toEqual(token);
    expect(created.raw_token).toBe('ap_TESTTOKENclient');
  });

  it('lists and revokes tokens on the project routes', async () => {
    setCsrfToken('csrf-test');
    const revoked = makeToken({
      revoked_at: '2026-01-02T00:00:00+00:00',
    });
    const fetchMock = vi.fn().mockImplementation(async (url: string) => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify(url.endsWith('/tokens') ? { tokens: [makeToken()] } : { token: revoked }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const listed = await apiClient.listProjectTokens('p1');
    const result = await apiClient.revokeProjectToken('p1', 'tok1');

    expect(listed).toEqual([makeToken()]);
    expect(result).toEqual(revoked);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/projects/p1/tokens');
    const [revokeUrl, revokeInit] = fetchMock.mock.calls[1] as [
      string,
      RequestInit,
    ];
    const revokeHeaders = revokeInit.headers as Record<string, string>;
    expect(revokeUrl).toBe('/api/v1/projects/p1/tokens/tok1');
    expect(revokeInit.method).toBe('DELETE');
    expect(revokeHeaders['X-CSRF-Token']).toBe('csrf-test');
    expect(revokeHeaders).not.toHaveProperty('Idempotency-Key');
  });
});
