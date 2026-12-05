import { describe, expect, it } from 'vitest';

import { NatureClient, RateLimitError, parseSmartMeter } from '../src/api.js';

function mockFetch(status: number, body: unknown, headers: Record<string, string> = {}) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetch = (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers }));
  };
  return { fetch, calls };
}

describe('NatureClient', () => {
  it('sends bearer token and parses JSON', async () => {
    const { fetch, calls } = mockFetch(200, [{ id: 'd1' }], { 'X-Rate-Limit-Remaining': '29', 'X-Rate-Limit-Reset': '1700000000' });
    const client = new NatureClient('tok', { fetch });
    const devices = await client.getDevices();
    expect(devices).toEqual([{ id: 'd1' }]);
    expect(calls[0].url).toBe('https://api.nature.global/1/devices');
    expect((calls[0].init?.headers as Record<string, string>).Authorization).toBe('Bearer tok');
    expect(client.rateLimit).toEqual({ remaining: 29, resetAt: 1700000000_000 });
  });

  it('posts form-encoded aircon settings', async () => {
    const { fetch, calls } = mockFetch(200, { temp: '26', mode: 'cool', button: '' });
    const client = new NatureClient('tok', { fetch });
    await client.updateAirconSettings('a/1', { operation_mode: 'cool', temperature: '26', button: '' });
    expect(calls[0].url).toBe('https://api.nature.global/1/appliances/a%2F1/aircon_settings');
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.body).toBe('operation_mode=cool&temperature=26&button=');
    expect((calls[0].init?.headers as Record<string, string>)['Content-Type']).toBe('application/x-www-form-urlencoded');
  });

  it('throws RateLimitError on 429 and short-circuits until reset', async () => {
    let now = 1_000_000;
    const { fetch, calls } = mockFetch(429, '', { 'X-Rate-Limit-Reset': String((now + 60_000) / 1000) });
    const client = new NatureClient('tok', { fetch, now: () => now });
    await expect(client.getAppliances()).rejects.toBeInstanceOf(RateLimitError);
    await expect(client.getAppliances()).rejects.toBeInstanceOf(RateLimitError);
    expect(calls).toHaveLength(1);
    now += 61_000;
    expect(client.isRateLimited()).toBe(false);
  });

  it('includes response body in errors', async () => {
    const { fetch } = mockFetch(400, '{"code":400001}');
    const client = new NatureClient('tok', { fetch });
    await expect(client.sendSignal('s')).rejects.toMatchObject({ status: 400, body: '{"code":400001}' });
  });
});

describe('NatureClient with a wrong local clock', () => {
  const HOUR = 3600_000;
  const server = Date.UTC(2026, 0, 1, 12, 0, 0);

  it('waits only until the actual reset after a 429', async () => {
    let local = server - 3 * HOUR; // e.g. a Raspberry Pi that has not synced its clock
    const headers = { Date: new Date(server).toUTCString(), 'X-Rate-Limit-Reset': String((server + 60_000) / 1000) };
    const client = new NatureClient('t', { fetch: mockFetch(429, '', headers).fetch, now: () => local });
    await expect(client.getDevices()).rejects.toBeInstanceOf(RateLimitError);
    expect(client.clockOffsetMs).toBe(3 * HOUR);
    expect(client.isRateLimited()).toBe(true);
    local += 61_000;
    expect(client.isRateLimited()).toBe(false); // not 3 hours later
  });

  it('ignores small differences', async () => {
    const client = new NatureClient('t', {
      fetch: mockFetch(200, [], { Date: new Date(server).toUTCString() }).fetch,
      now: () => server + 1500,
    });
    await client.getDevices();
    expect(client.clockOffsetMs).toBe(0);
  });
});

describe('NatureClient responses', () => {
  it('rejects non-JSON and non-list responses with a clear error', async () => {
    const html = new NatureClient('t', { fetch: mockFetch(200, '<html>login</html>').fetch });
    await expect(html.getDevices()).rejects.toThrow('not JSON');
    const object = new NatureClient('t', { fetch: mockFetch(200, { message: 'x' }).fetch });
    await expect(object.getAppliances()).rejects.toThrow('not a list');
  });

  it('drops list entries without an ID', async () => {
    const client = new NatureClient('t', { fetch: mockFetch(200, [null, { name: 'x' }, { id: 'a' }]).fetch });
    expect(await client.getDevices()).toEqual([{ id: 'a' }]);
  });
});

describe('parseSmartMeter', () => {
  const p = (epc: number, val: string) => ({ name: '', epc, val, updated_at: '' });

  it('computes values as in the Nature developer docs sample', () => {
    // coefficient 1, unit 0x01 (0.1 kWh), cumulative 5167 → 516.7 kWh
    const r = parseSmartMeter([p(211, '1'), p(215, '6'), p(224, '5167'), p(225, '1'), p(227, '3606'), p(231, '360')]);
    expect(r).toEqual({ instantaneousW: 360, normalCumulativeKWh: 516.7, reverseCumulativeKWh: 360.6 });
  });

  it('handles missing unit and coefficient', () => {
    expect(parseSmartMeter([p(224, '100'), p(231, '-200')])).toEqual({
      instantaneousW: -200,
      normalCumulativeKWh: undefined,
      reverseCumulativeKWh: undefined,
    });
    expect(parseSmartMeter([p(224, '100'), p(225, '0')]).normalCumulativeKWh).toBe(100);
    expect(parseSmartMeter(null)).toEqual({});
  });
});
