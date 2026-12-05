/**
 * Integration tests: the real Homebridge API and HAP, with the Nature Cloud API stubbed via `fetch`.
 */
import { readFileSync } from 'node:fs';

import type { PlatformAccessory, Service } from 'homebridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// HomebridgeAPI is not part of homebridge's public exports; load it by path for testing.
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import type { AirConRangeMode, AirConSettings, Appliance, Device } from '../src/api.js';
import { NatureRemoPlatform, type NatureBridgeConfig } from '../src/platform.js';

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const temps = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));

function makeDevice(overrides: Partial<Device> = {}): Device {
  return {
    id: 'dev1', name: 'Remo', firmware_version: 'Remo/1.14.2', mac_address: '', serial_number: 'SN0001',
    temperature_offset: 0, humidity_offset: 0, created_at: iso(), updated_at: iso(), online: true,
    newest_events: { te: { val: 23.5, created_at: iso() }, hu: { val: 45, created_at: iso() }, mo: { val: 1, created_at: iso(-3600_000) } },
    ...overrides,
  };
}

function makeAircon(): Appliance {
  const mode = (dir: string[]) => ({ temp: temps(18, 30), vol: ['auto', '1', '2', '3'], dir, dirh: [] });
  return {
    id: 'ac1', type: 'AC', nickname: 'エアコン', image: '', signals: [], device: makeDevice(),
    model: { manufacturer: 'maker', name: 'AC-100' },
    aircon: { tempUnit: 'c', range: { fixedButtons: ['power-off'], modes: { cool: mode(['auto', 'swing', '1']), warm: mode(['auto', 'swing']), dry: mode([]) } } },
    settings: { temp: '26', temp_unit: 'c', mode: 'cool', vol: 'auto', dir: 'auto', dirh: '', button: 'power-off', updated_at: iso() },
  };
}

function makeLight(power = 'off'): Appliance {
  return {
    id: 'l1', type: 'LIGHT', nickname: '照明', image: '', signals: [],
    light: { buttons: ['on', 'off'].map((name) => ({ name, image: '', label: name })), state: { power, brightness: '100', last_button: power } },
  };
}

function makeIr(id = 'ir1', signals = [{ id: 's1', name: '電源', image: '' }]): Appliance {
  return { id, type: 'IR', nickname: `扇風機-${id}`, image: '', signals };
}

/** Real-world data (Toshiba air conditioner and TV), with identifying fields removed. */
const toshiba = JSON.parse(readFileSync(new URL('./fixtures/toshiba.json', import.meta.url), 'utf8')) as {
  aircon: { aircon_modes: Record<string, AirConRangeMode>; settings: AirConSettings };
  tv: NonNullable<Appliance['tv']>;
};

function toshibaAircon(): Appliance {
  return {
    ...makeAircon(),
    aircon: { tempUnit: 'c', range: { fixedButtons: ['power-off'], modes: toshiba.aircon.aircon_modes } },
    settings: { ...toshiba.aircon.settings },
  };
}

function toshibaTv(): Appliance {
  return { id: 'tv1', type: 'TV', nickname: 'テレビ', image: '', signals: [], tv: structuredClone(toshiba.tv) };
}

interface Call { method: string; path: string; body: string }

class FakeNature {
  devices: Device[] = [makeDevice()];
  appliances: Appliance[] = [makeAircon(), makeLight(), makeIr(), { id: 'x', type: 'QRIO_LOCK', nickname: 'lock', image: '', signals: [] }];
  calls: Call[] = [];
  status = 200;
  /** Throw like Node's fetch does when the network is down. */
  networkDown = false;
  headers: Record<string, string> = {};
  /** Resolve to release a held GET /1/appliances response. */
  holdAppliances?: Promise<void>;
  /** Resolve to release held POST responses (applied to the state once released). */
  holdPosts?: Promise<void>;

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    const body = typeof init?.body === 'string' ? init.body : '';
    const method = init?.method ?? 'GET';
    if (this.networkDown) {
      throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND api.nature.global') });
    }
    this.calls.push({ method, path, body });
    if (method === 'POST') {
      await this.holdPosts;
    }
    if (this.status !== 200) {
      return new Response('{}', { status: this.status, headers: this.headers });
    }
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200, headers: this.headers });
    if (path === '/1/devices') {
      return json(this.devices);
    }
    if (path === '/1/appliances') {
      const snapshot = JSON.parse(JSON.stringify(this.appliances)) as Appliance[];
      await this.holdAppliances;
      return json(snapshot);
    }
    const params = new URLSearchParams(body);
    const appliance = this.appliances.find((a) => path.includes(`/${a.id}/`));
    if (path.endsWith('/aircon_settings') && appliance?.settings) {
      const s = appliance.settings;
      const map: Record<string, keyof typeof s> = { button: 'button', operation_mode: 'mode', temperature: 'temp', air_volume: 'vol', air_direction: 'dir' };
      for (const [k, v] of params) {
        if (map[k]) {
          (s as unknown as Record<string, string>)[map[k]] = v;
        }
      }
      s.updated_at = iso();
      return json(s);
    }
    if (path.endsWith('/light') && appliance?.light) {
      const button = params.get('button')!;
      appliance.light.state = { power: button === 'off' ? 'off' : 'on', brightness: '100', last_button: button };
      return json(appliance.light.state);
    }
    if (path.endsWith('/tv') && appliance?.tv) {
      return json(appliance.tv.state);
    }
    if (path.endsWith('/send')) {
      return json({});
    }
    return new Response('not found', { status: 404 });
  };

  posts(): string[] {
    return this.calls.filter((c) => c.method === 'POST').map((c) => `${c.path} ${c.body}`);
  }
}

const flush = () => new Promise((r) => setTimeout(r, 20));

let nature: FakeNature;
let api: HomebridgeAPI;
let platform: NatureRemoPlatform;
let registered: PlatformAccessory[];
let unregistered: PlatformAccessory[];
let updated: PlatformAccessory[];
let logs: Array<[string, string]>;

async function launch(config: Partial<NatureBridgeConfig> = {}, cached: PlatformAccessory[] = []): Promise<void> {
  api?.signalShutdown();
  api = new HomebridgeAPI();
  registered = [];
  unregistered = [];
  updated = [];
  // Internal events (typed as a const enum in homebridge) that the platform's (un)register calls emit.
  const events = api as unknown as NodeJS.EventEmitter;
  events.on('registerPlatformAccessories', (accs: PlatformAccessory[]) => registered.push(...accs));
  events.on('unregisterPlatformAccessories', (accs: PlatformAccessory[]) => unregistered.push(...accs));
  events.on('updatePlatformAccessories', (accs: PlatformAccessory[]) => updated.push(...accs));
  logs = [];
  const logger = (level: string) => (...args: unknown[]) => logs.push([level, args.join(' ')]);
  const log = Object.assign(logger('log'), {
    info: logger('info'), warn: logger('warn'), error: logger('error'), debug: logger('debug'), success: logger('success'),
  });
  platform = new NatureRemoPlatform(log as never, { platform: 'NatureBridge', name: 'Nature', accessToken: 'token', ...config }, api);
  cached.forEach((a) => platform.configureAccessory(a));
  api.signalFinished();
  await flush();
}

const accessory = (name: string) => {
  const a = registered.find((r) => r.displayName === name);
  expect(a, `accessory ${name}`).toBeDefined();
  return a!;
};
const get = (s: Service, c: Parameters<Service['getCharacteristic']>[0]) => s.getCharacteristic(c)!.handleGetRequest();
const set = (s: Service, c: Parameters<Service['getCharacteristic']>[0], v: unknown) => s.getCharacteristic(c)!.handleSetRequest(v as never);

/** The HAP module Homebridge loads (the same for every HomebridgeAPI instance). */
const hap = new HomebridgeAPI().hap;

/** Warnings HAP reports for characteristics (e.g. illegal values); the real Homebridge logs these. */
let hapWarnings: string[];

beforeEach(() => {
  nature = new FakeNature();
  vi.stubGlobal('fetch', nature.fetch);
  hapWarnings = [];
  const proto = hap.Characteristic.prototype as unknown as {
    characteristicWarning(this: { displayName: string }, message: string, type?: string): void;
  };
  vi.spyOn(proto, 'characteristicWarning').mockImplementation(function (this: { displayName: string }, message: string, type?: string) {
    if (type !== 'debug-message') {
      hapWarnings.push(`${this.displayName}: ${message}`);
    }
  });
});

afterEach(() => {
  api?.signalShutdown();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  expect(hapWarnings, 'HAP characteristic warnings').toEqual([]);
});

describe('discovery', () => {
  it('creates accessories for supported types only', async () => {
    await launch();
    expect(registered.map((a) => a.displayName).sort()).toEqual(['Remo', 'エアコン', '扇風機-ir1', '照明'].sort());
    expect(logs.filter(([l]) => l === 'warn' || l === 'error')).toEqual([]);
  });

  it('adds and removes accessories when the appliance list changes', async () => {
    await launch();
    nature.appliances.push(makeIr('ir2'));
    nature.appliances = nature.appliances.filter((a) => a.id !== 'l1');
    await platform.poll();
    expect(registered.map((a) => a.displayName)).toContain('扇風機-ir2');
    expect(unregistered.map((a) => a.displayName)).toEqual(['照明']);
  });

  it('adds an IR appliance once it gets its first signal', async () => {
    nature.appliances.push(makeIr('ir3', []));
    await launch();
    expect(registered.map((a) => a.displayName)).not.toContain('扇風機-ir3');
    nature.appliances.find((a) => a.id === 'ir3')!.signals = [{ id: 's9', name: 'on', image: '' }];
    await platform.poll();
    expect(registered.map((a) => a.displayName)).toContain('扇風機-ir3');
  });

  it('logs an invalid token only once', async () => {
    nature.status = 401;
    await launch();
    await platform.poll();
    await platform.poll();
    const errors = logs.filter(([l, m]) => l === 'error' && m.includes('HTTP 401'));
    expect(errors).toHaveLength(1);
  });
});

describe('resilience', () => {
  it('retries the initial fetch quickly when the network is not ready', async () => {
    nature.networkDown = true;
    await launch();
    expect(registered).toEqual([]);
    const warning = logs.find(([l]) => l === 'warn')?.[1];
    expect(warning).toContain('ENOTFOUND');
    expect(warning).toContain('retrying in 5s');
  });

  it('warns once during an outage and reports recovery', async () => {
    await launch();
    nature.networkDown = true;
    for (let i = 0; i < 5; i++) {
      await platform.poll();
    }
    expect(logs.filter(([l, m]) => l === 'warn' && m.includes('Failed to refresh'))).toHaveLength(1);
    nature.networkDown = false;
    await platform.poll();
    expect(logs.some(([l, m]) => l === 'info' && m.includes('works again after 5 failed'))).toBe(true);
  });

  it('postpones polling to keep the remaining quota for commands', async () => {
    await launch();
    nature.headers = { 'X-Rate-Limit-Remaining': '3', 'X-Rate-Limit-Reset': String(Math.floor(Date.now() / 1000) + 120) };
    await platform.poll(); // learns the low quota from the response headers
    const before = nature.calls.length;
    await platform.poll();
    expect(nature.calls.length).toBe(before);

    // Commands still go through.
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;
    await set(lb, api.hap.Characteristic.On, true);
    expect(nature.posts()).toEqual(['/1/appliances/l1/light button=on']);
  });

  it('makes cached accessories answer "No Response" until the API is reachable', async () => {
    await launch();
    const cached = [...registered];
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;

    nature.networkDown = true;
    await launch({}, cached);
    const C = api.hap.Characteristic;
    await expect(get(lb, C.On)).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    await expect(set(lb, C.On, true)).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(nature.posts()).toEqual([]);

    nature.networkDown = false;
    await platform.poll();
    expect(await get(lb, C.On)).toBe(false);
    await set(lb, C.On, true);
    expect(nature.posts()).toEqual(['/1/appliances/l1/light button=on']);
  });

  it('sets up the other accessories when one appliance has unexpected data', async () => {
    const broken = { ...makeAircon(), id: 'ac2', nickname: '壊れたエアコン', aircon: {} as Appliance['aircon'] };
    nature.appliances.unshift(broken);
    await launch();
    expect(registered.map((a) => a.displayName)).toEqual(expect.arrayContaining(['エアコン', '照明', '扇風機-ir1']));
    const errors = () => logs.filter(([l, m]) => l === 'error' && m.includes('壊れたエアコン'));
    expect(errors()).toHaveLength(1);

    // Retried on every poll, but the error is logged only once.
    await platform.poll();
    await platform.poll();
    expect(errors()).toHaveLength(1);
  });

  it('ignores malformed list entries instead of failing the whole discovery', async () => {
    nature.devices.push(null as unknown as Device);
    nature.appliances.push({} as Appliance);
    await launch();
    expect(registered.map((a) => a.displayName).sort()).toEqual(['Remo', 'エアコン', '扇風機-ir1', '照明'].sort());
  });

  it('names devices, appliances and signals that have an empty name', async () => {
    nature.devices = [makeDevice({ name: '' })];
    nature.appliances = [{ ...makeLight(), nickname: '' }, makeIr('ir1', [{ id: 's1', name: '', image: '' }, { id: 's2', name: 'x', image: '' }])];
    nature.appliances[1].nickname = ' ';
    await launch();
    expect(registered.map((a) => a.displayName).sort()).toEqual(['Nature Remo', '照明', '赤外線家電'].sort());
    expect(accessory('赤外線家電').getServiceById(api.hap.Service.Switch, 's1')!.displayName).toBe('赤外線家電 信号 1');
    expect(logs.filter(([l]) => l === 'error')).toEqual([]);
  });

  it('reads hand-written options with the wrong type as intended', async () => {
    nature.appliances.push({ ...makeLight(), id: 'l2', nickname: '照' }); // a substring of "照明"
    await launch({ exclude: '照明', exposeSensors: 'false' } as unknown as Partial<NatureBridgeConfig>);
    expect(registered.map((a) => a.displayName).sort()).toEqual(['エアコン', '扇風機-ir1', '照'].sort());
  });

  it('makes cached accessories answer "No Response" when no access token is set', async () => {
    await launch();
    const cached = [...registered];
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;
    await launch({ accessToken: '' }, cached);
    await expect(set(lb, api.hap.Characteristic.On, true)).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    expect(logs.some(([l, m]) => l === 'error' && m.includes('accessToken is not configured'))).toBe(true);
  });

  it('warns when refreshInterval is below the minimum', async () => {
    await launch({ refreshInterval: 10 });
    expect(logs.some(([l, m]) => l === 'warn' && m.includes('using 30s'))).toBe(true);
  });
});

describe('air conditioner', () => {
  it('merges Active, mode and temperature into one request', async () => {
    await launch();
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;
    await Promise.all([
      set(hc, C.Active, 1),
      set(hc, C.TargetHeaterCoolerState, C.TargetHeaterCoolerState.HEAT),
      set(hc, C.HeatingThresholdTemperature, 22),
    ]);
    expect(nature.posts()).toEqual(['/1/appliances/ac1/aircon_settings operation_mode=warm&temperature=22&button=']);
    expect(await get(hc, C.CurrentHeaterCoolerState)).toBe(C.CurrentHeaterCoolerState.HEATING);
  });

  it('does not drop a change made while the previous request is still in flight', async () => {
    await launch();
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;

    let release!: () => void;
    nature.holdPosts = new Promise((r) => (release = r));
    const powerOn = set(hc, C.Active, 1);
    await new Promise((r) => setTimeout(r, 600)); // the power-on request is now in flight
    const temperature = set(hc, C.CoolingThresholdTemperature, 22);
    await new Promise((r) => setTimeout(r, 600));
    expect(nature.posts()).toEqual(['/1/appliances/ac1/aircon_settings button=']);

    release();
    await Promise.all([powerOn, temperature]);
    expect(nature.posts()).toEqual([
      '/1/appliances/ac1/aircon_settings button=',
      '/1/appliances/ac1/aircon_settings temperature=22',
    ]);
    expect(await get(hc, C.CoolingThresholdTemperature)).toBe(22);
  });

  it('turns the unit off from the dry switch only while it is drying', async () => {
    await launch();
    const acc = accessory('エアコン');
    const dry = acc.getServiceById(api.hap.Service.Switch, 'mode-dry')!;
    const hc = acc.getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;

    await set(hc, C.Active, 1); // cooling
    await set(dry, C.On, false); // not drying: ignored
    await set(dry, C.On, true);
    expect(await get(dry, C.On)).toBe(true);
    await set(dry, C.On, false);
    expect(nature.posts()).toEqual([
      '/1/appliances/ac1/aircon_settings button=',
      '/1/appliances/ac1/aircon_settings operation_mode=dry',
      '/1/appliances/ac1/aircon_settings button=power-off',
    ]);
    expect(await get(hc, C.Active)).toBe(C.Active.INACTIVE);
  });

  it('toggles swing', async () => {
    await launch();
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;
    await set(hc, C.Active, 1);
    await set(hc, C.SwingMode, C.SwingMode.SWING_ENABLED);
    await set(hc, C.SwingMode, C.SwingMode.SWING_DISABLED);
    expect(nature.posts().slice(1)).toEqual([
      '/1/appliances/ac1/aircon_settings air_direction=swing',
      '/1/appliances/ac1/aircon_settings air_direction=auto',
    ]);
  });

  it('does not revert to state fetched before a command', async () => {
    await launch();
    const C = api.hap.Characteristic;
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;

    let release!: () => void;
    nature.holdAppliances = new Promise((r) => (release = r));
    const polling = platform.poll(); // snapshot taken now: light is off
    await flush();
    await set(lb, C.On, true);
    release();
    await polling;
    expect(await get(lb, C.On)).toBe(true);

    nature.holdAppliances = undefined;
    await platform.poll(); // a poll started after the command is applied normally
    expect(await get(lb, C.On)).toBe(true);
  });
});

describe('Toshiba air conditioner (real data)', () => {
  beforeEach(() => {
    nature.appliances = [toshibaAircon()];
  });

  it('exposes the right characteristics', async () => {
    await launch();
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;
    expect(hc.getCharacteristic(C.TargetHeaterCoolerState).props.validValues).toEqual([0, 1, 2]);
    expect(hc.getCharacteristic(C.HeatingThresholdTemperature).props).toMatchObject({ minValue: 16, maxValue: 30, minStep: 0.5 });
    expect(hc.testCharacteristic(C.SwingMode)).toBe(false); // direction range is only ""
    expect(await get(hc, C.CurrentHeaterCoolerState)).toBe(C.CurrentHeaterCoolerState.HEATING);
    expect(await get(hc, C.HeatingThresholdTemperature)).toBe(26);
    expect(await get(hc, C.RotationSpeed)).toBe(83); // level 5 of [1..5, auto]
  });

  it('does not send relative or unsupported values', async () => {
    await launch();
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;
    // 'auto' uses relative offsets (-5..5), so an absolute threshold must not be sent with it.
    await Promise.all([set(hc, C.TargetHeaterCoolerState, C.TargetHeaterCoolerState.AUTO), set(hc, C.CoolingThresholdTemperature, 24)]);
    // 'dry' has no selectable air volume.
    const dry = accessory('エアコン').getServiceById(api.hap.Service.Switch, 'mode-dry')!;
    await set(dry, C.On, true);
    await set(hc, C.RotationSpeed, 20);
    expect(nature.posts()).toEqual([
      '/1/appliances/ac1/aircon_settings operation_mode=auto',
      '/1/appliances/ac1/aircon_settings operation_mode=dry',
    ]);
  });
});

describe('slow Cloud API', () => {
  it('answers HomeKit in time and keeps the result of a slow command', async () => {
    await launch();
    platform.commandResponseMs = 100;
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;
    let release!: () => void;
    nature.holdPosts = new Promise((r) => (release = r));

    const started = Date.now();
    await set(hc, C.Active, 1); // answered although Nature has not responded yet
    expect(Date.now() - started).toBeLessThan(1000);

    release();
    await flush();
    expect(hc.getCharacteristic(C.Active).value).toBe(C.Active.ACTIVE);
    expect(logs.filter(([l]) => l === 'error')).toEqual([]);
  });

  it('reverts the state when a slow command fails after HomeKit was answered', async () => {
    await launch();
    platform.commandResponseMs = 100;
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;
    const C = api.hap.Characteristic;
    let release!: () => void;
    nature.holdPosts = new Promise((r) => (release = r));

    await set(lb, C.On, true);
    expect(lb.getCharacteristic(C.On).value).toBe(true);
    nature.status = 500;
    release();
    await flush();
    expect(lb.getCharacteristic(C.On).value).toBe(false);
    expect(logs.some(([l, m]) => l === 'error' && m.includes('Sending light button'))).toBe(true);
  });

  it('still reports a fast failure as "No Response"', async () => {
    await launch();
    nature.status = 500;
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;
    await expect(set(lb, api.hap.Characteristic.On, true)).rejects.toBe(api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  });
});

describe('light', () => {
  it('re-sends an explicit on button even when Nature already reports on', async () => {
    nature.appliances = [makeLight('on')];
    await launch();
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;
    await set(lb, api.hap.Characteristic.On, true);
    expect(nature.posts()).toEqual(['/1/appliances/l1/light button=on']);
  });

  it('does not press a toggle button when the state already matches', async () => {
    const light = makeLight('on');
    light.light!.buttons = [{ name: 'onoff', image: '', label: 'onoff' }];
    nature.appliances = [light];
    await launch();
    const lb = accessory('照明').getService(api.hap.Service.Lightbulb)!;
    await set(lb, api.hap.Characteristic.On, true);
    expect(nature.posts()).toEqual([]);
    await set(lb, api.hap.Characteristic.On, false);
    expect(nature.posts()).toEqual(['/1/appliances/l1/light button=onoff']);
  });
});

describe('Toshiba TV (real data)', () => {
  it('maps the "t" input state to the terrestrial input, regardless of button order', async () => {
    const tv = toshibaTv();
    tv.tv!.buttons = [...tv.tv!.buttons!].reverse(); // terrestrial is no longer the first input
    nature.appliances = [tv];
    await launch();
    const acc = accessory('テレビ');
    const C = api.hap.Characteristic;
    const id = await get(acc.getService(api.hap.Service.Television)!, C.ActiveIdentifier);
    const active = acc.services.find((s) => s.UUID === api.hap.Service.InputSource.UUID && s.getCharacteristic(C.Identifier).value === id);
    expect(active?.subtype).toBe('input:input-terrestrial');
    expect(active?.getCharacteristic(C.ConfiguredName).value).toBe('地デジ');
  });

  it('sends the remote keys this remote actually has', async () => {
    nature.appliances = [toshibaTv()];
    await launch();
    const tv = accessory('テレビ').getService(api.hap.Service.Television)!;
    const { RemoteKey } = api.hap.Characteristic;
    const keys = [RemoteKey.REWIND, RemoteKey.FAST_FORWARD, RemoteKey.PLAY_PAUSE, RemoteKey.PLAY_PAUSE, RemoteKey.SELECT, RemoteKey.EXIT];
    for (const key of keys) {
      await set(tv, RemoteKey, key);
    }
    expect(nature.posts().map((p) => p.split('button=')[1])).toEqual(['fast-rewind', 'fast-forward', 'play', 'pause', 'ok', 'exit']);
  });
});

describe('TV', () => {
  it('persists the power state right away', async () => {
    nature.appliances.push({
      id: 'tv1', type: 'TV', nickname: 'テレビ', image: '', signals: [],
      tv: { buttons: ['power', 'vol-up', 'vol-down'].map((name) => ({ name, image: '', label: name })), state: { input: 't' } },
    });
    await launch();
    const tv = accessory('テレビ');
    await set(tv.getService(api.hap.Service.Television)!, api.hap.Characteristic.Active, 1);
    expect(nature.posts()).toEqual(['/1/appliances/tv1/tv button=power']);
    expect(tv.context.tvActive).toBe(true);
    expect(updated).toContain(tv);
  });

  it('sends volume and mute, and shows mute as off afterwards', async () => {
    nature.appliances = [toshibaTv()];
    await launch();
    const speaker = accessory('テレビ').getService(api.hap.Service.TelevisionSpeaker)!;
    const C = api.hap.Characteristic;
    await set(speaker, C.VolumeSelector, C.VolumeSelector.INCREMENT);
    await set(speaker, C.VolumeSelector, C.VolumeSelector.DECREMENT);

    let release!: () => void;
    nature.holdPosts = new Promise((r) => (release = r));
    const muting = set(speaker, C.Mute, true);
    await new Promise((r) => setTimeout(r, 700)); // slower than the 0.5 s reset
    release();
    await muting;
    await new Promise((r) => setTimeout(r, 600));
    expect(speaker.getCharacteristic(C.Mute).value).toBe(false);
    expect(nature.posts().map((p) => p.split('button=')[1])).toEqual(['vol-up', 'vol-down', 'mute']);
  });

  it('keeps the power state and warns when the remote has no power button', async () => {
    nature.appliances = [{
      id: 'tv1', type: 'TV', nickname: 'テレビ', image: '', signals: [],
      tv: { buttons: [{ name: 'vol-up', image: '', label: 'vol-up' }], state: { input: 't' } },
    }];
    await launch();
    const tv = accessory('テレビ');
    const C = api.hap.Characteristic;
    await set(tv.getService(api.hap.Service.Television)!, C.Active, 1);
    expect(nature.posts()).toEqual([]);
    expect(tv.context.tvActive).not.toBe(true);
    expect(logs.some(([l, m]) => l === 'warn' && m.includes('power'))).toBe(true);
  });

  it('follows input buttons added or removed in the Nature app', async () => {
    const buttons = (...names: string[]) => names.map((name) => ({ name, image: '', label: name }));
    const tvAppliance: Appliance = {
      id: 'tv1', type: 'TV', nickname: 'テレビ', image: '', signals: [],
      tv: { buttons: buttons('power', 'input-terrestrial', 'input-bs'), state: { input: 't' } },
    };
    nature.appliances = [tvAppliance];
    await launch();
    const acc = accessory('テレビ');
    const inputs = () => acc.services.filter((s) => s.UUID === api.hap.Service.InputSource.UUID).map((s) => s.subtype);
    expect(inputs()).toEqual(['input:input-terrestrial', 'input:input-bs']);

    tvAppliance.tv!.buttons = buttons('power', 'input-terrestrial', 'input-hdmi1');
    await platform.poll();
    expect(inputs()).toEqual(['input:input-terrestrial', 'input:input-hdmi1']);
    const television = acc.getService(api.hap.Service.Television)!;
    expect(television.linkedServices.filter((s) => s.UUID === api.hap.Service.InputSource.UUID).map((s) => s.subtype))
      .toEqual(['input:input-terrestrial', 'input:input-hdmi1']);

    await set(television, api.hap.Characteristic.ActiveIdentifier, 2);
    expect(nature.posts()).toEqual(['/1/appliances/tv1/tv button=input-hdmi1']);
  });
});

describe('IR appliance signals', () => {
  it('sends a signal and turns the switch back off, also after a slow send', async () => {
    nature.appliances = [makeIr('ir1', [{ id: 's1', name: '電源', image: '' }, { id: 's2', name: '首振り', image: '' }])];
    await launch();
    const sw = accessory('扇風機-ir1').getServiceById(api.hap.Service.Switch, 's1')!;
    const C = api.hap.Characteristic;

    let release!: () => void;
    nature.holdPosts = new Promise((r) => (release = r));
    const pressing = set(sw, C.On, true);
    await new Promise((r) => setTimeout(r, 1200)); // slower than the 1 s reset
    release();
    await pressing;
    expect(nature.posts()).toEqual(['/1/signals/s1/send ']);
    expect(sw.getCharacteristic(C.On).value).toBe(true);
    await new Promise((r) => setTimeout(r, 1100));
    expect(sw.getCharacteristic(C.On).value).toBe(false);

    await set(sw, C.On, false); // turning it off sends nothing
    expect(nature.posts()).toHaveLength(1);
  });
});

describe('IR appliance with on / off signals', () => {
  const irLight = () => makeIr('irl', [
    { id: 'sig-on', name: 'on', image: '' },
    { id: 'sig-off', name: 'off', image: '' },
    { id: 'sig-power', name: 'power', image: '' },
  ]);

  it('combines on / off into a light that remembers its state', async () => {
    nature.appliances = [irLight()];
    await launch();
    const acc = accessory('扇風機-irl');
    const C = api.hap.Characteristic;
    const light = acc.getService(api.hap.Service.Lightbulb)!;
    expect(acc.services.filter((s) => s.UUID === api.hap.Service.Switch.UUID).map((s) => s.subtype)).toEqual(['sig-power']);
    expect(await get(light, C.On)).toBe(false);

    await set(light, C.On, true);
    await set(light, C.On, true); // re-sent: the remembered state may be wrong after manual operation
    await set(light, C.On, false);
    expect(nature.posts()).toEqual(['/1/signals/sig-on/send ', '/1/signals/sig-on/send ', '/1/signals/sig-off/send ']);
    expect(acc.context.irOn).toBe(false);
    expect(updated).toContain(acc);
  });

  it('keeps plain switches when listed in irPlainSwitches', async () => {
    nature.appliances = [irLight()];
    await launch({ irPlainSwitches: ['扇風機-irl'] });
    const acc = accessory('扇風機-irl');
    expect(acc.getService(api.hap.Service.Lightbulb)).toBeUndefined();
    expect(acc.services.filter((s) => s.UUID === api.hap.Service.Switch.UUID).map((s) => s.subtype)).toEqual(['sig-on', 'sig-off', 'sig-power']);
  });

  it('migrates cached plain switches to the light', async () => {
    nature.appliances = [irLight()];
    await launch({ irPlainSwitches: ['irl'] });
    const cached = [...registered];
    await launch({}, cached);
    const acc = cached.find((a) => a.displayName === '扇風機-irl')!;
    expect(acc.getService(api.hap.Service.Lightbulb)).toBeDefined();
    expect(acc.services.filter((s) => s.UUID === api.hap.Service.Switch.UUID).map((s) => s.subtype)).toEqual(['sig-power']);
  });
});

describe('Remo sensors', () => {
  it('clears motion when the timeout expires, without waiting for a poll', async () => {
    nature.devices = [makeDevice({ newest_events: { mo: { val: 1, created_at: iso(-119_700) } } })];
    await launch({ motionTimeout: 120 });
    const motion = accessory('Remo').getService(api.hap.Service.MotionSensor)!;
    const C = api.hap.Characteristic;
    expect(motion.getCharacteristic(C.MotionDetected).value).toBe(true);
    await new Promise((r) => setTimeout(r, 600));
    expect(motion.getCharacteristic(C.MotionDetected).value).toBe(false);
  });

  it('times motion by the Nature server clock when the local clock is off', async () => {
    const serverNow = Date.now() - 3 * 3600_000; // the local clock is 3 hours ahead
    nature.headers = { Date: new Date(serverNow).toUTCString() };
    nature.devices = [makeDevice({ newest_events: { mo: { val: 1, created_at: new Date(serverNow - 10_000).toISOString() } } })];
    await launch({ motionTimeout: 120 });
    const motion = accessory('Remo').getService(api.hap.Service.MotionSensor)!;
    expect(motion.getCharacteristic(api.hap.Characteristic.MotionDetected).value).toBe(true);
    expect(logs.filter(([l, m]) => l === 'warn' && m.includes('system clock'))).toHaveLength(1);
    await platform.poll();
    expect(logs.filter(([l, m]) => l === 'warn' && m.includes('system clock'))).toHaveLength(1); // warned once
  });

  it('reports a fault while the Remo is offline', async () => {
    await launch();
    const temp = accessory('Remo').getService(api.hap.Service.TemperatureSensor)!;
    const C = api.hap.Characteristic;
    nature.devices = [makeDevice({ online: false })];
    await platform.poll();
    expect(temp.getCharacteristic(C.StatusFault).value).toBe(C.StatusFault.GENERAL_FAULT);
    nature.devices = [makeDevice({ online: true })];
    await platform.poll();
    expect(temp.getCharacteristic(C.StatusFault).value).toBe(C.StatusFault.NO_FAULT);
  });

  it('adds sensors that start reporting after start-up', async () => {
    nature.devices = [makeDevice({ newest_events: { te: { val: 20, created_at: iso() } } })];
    await launch();
    const remo = accessory('Remo');
    expect(remo.getService(api.hap.Service.MotionSensor)).toBeUndefined();

    nature.devices = [makeDevice({ newest_events: { te: { val: 20, created_at: iso() }, mo: { val: 1, created_at: iso() } } })];
    await platform.poll();
    const motion = remo.getService(api.hap.Service.MotionSensor)!;
    expect(await get(motion, api.hap.Characteristic.MotionDetected)).toBe(true);

    // A sensor missing from one response is kept.
    nature.devices = [makeDevice({ newest_events: { te: { val: 20, created_at: iso() } } })];
    await platform.poll();
    expect(remo.getService(api.hap.Service.MotionSensor)).toBe(motion);
  });

  it('adds a Remo whose sensors start reporting after start-up', async () => {
    nature.devices = [makeDevice({ newest_events: {} })];
    await launch();
    expect(registered.map((a) => a.displayName)).not.toContain('Remo');

    nature.devices = [makeDevice()];
    await platform.poll();
    expect(accessory('Remo').getService(api.hap.Service.TemperatureSensor)).toBeDefined();
  });
});

describe('smart meter', () => {
  const p = (epc: number, val: string) => ({ name: '', epc, val, updated_at: iso() });
  const meter = (watts: string): Appliance => ({
    id: 'sm1', type: 'EL_SMART_METER', nickname: 'スマートメーター', image: '', signals: [],
    smart_meter: { echonetlite_properties: [p(211, '1'), p(215, '6'), p(224, '5167'), p(225, '1'), p(231, watts)] },
  });
  const eve = (service: Service, uuid: string) => service.characteristics.find((c) => c.UUID === uuid)!.value;
  const CONSUMPTION = 'E863F10D-079E-48FF-8F27-9C2605A29F52';
  const TOTAL = 'E863F10C-079E-48FF-8F27-9C2605A29F52';

  it('shows power and energy, also when selling power', async () => {
    nature.appliances = [meter('360')];
    await launch({ smartMeterLightSensor: true });
    const acc = accessory('スマートメーター');
    const outlet = acc.getService(api.hap.Service.Outlet)!;
    const lux = acc.getServiceById(api.hap.Service.LightSensor, 'power-lux')!;
    const C = api.hap.Characteristic;
    expect(eve(outlet, CONSUMPTION)).toBe(360);
    expect(eve(outlet, TOTAL)).toBe(516.7);
    expect(outlet.getCharacteristic(C.OutletInUse).value).toBe(true);
    expect(lux.getCharacteristic(C.CurrentAmbientLightLevel).value).toBe(360);

    nature.appliances = [meter('-1200')]; // solar panels feeding the grid
    await platform.poll();
    expect(eve(outlet, CONSUMPTION)).toBe(-1200);
    expect(outlet.getCharacteristic(C.OutletInUse).value).toBe(false);
    expect(lux.getCharacteristic(C.CurrentAmbientLightLevel).value).toBe(0.0001);
  });

  it('cannot be turned off from HomeKit', async () => {
    nature.appliances = [meter('360')];
    await launch();
    const outlet = accessory('スマートメーター').getService(api.hap.Service.Outlet)!;
    const C = api.hap.Characteristic;
    expect(accessory('スマートメーター').getServiceById(api.hap.Service.LightSensor, 'power-lux')).toBeUndefined();
    await set(outlet, C.On, false);
    await new Promise((r) => setTimeout(r, 400));
    expect(outlet.getCharacteristic(C.On).value).toBe(true);
    expect(nature.posts()).toEqual([]);
  });
});
