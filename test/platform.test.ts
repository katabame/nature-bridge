/**
 * Integration tests: the real Homebridge API and HAP, with the Nature Cloud API stubbed via `fetch`.
 */
import type { PlatformAccessory, Service } from 'homebridge';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// HomebridgeAPI is not part of homebridge's public exports; load it by path for testing.
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import type { Appliance, Device } from '../src/api.js';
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

interface Call { method: string; path: string; body: string }

class FakeNature {
  devices: Device[] = [makeDevice()];
  appliances: Appliance[] = [makeAircon(), makeLight(), makeIr(), { id: 'x', type: 'QRIO_LOCK', nickname: 'lock', image: '', signals: [] }];
  calls: Call[] = [];
  status = 200;
  /** Resolve to release a held GET /1/appliances response. */
  holdAppliances?: Promise<void>;

  fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const path = new URL(url).pathname;
    const body = String(init?.body ?? '');
    const method = init?.method ?? 'GET';
    this.calls.push({ method, path, body });
    if (this.status !== 200) {
      return new Response('{}', { status: this.status });
    }
    const json = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
    if (path === '/1/devices') {
      return json(this.devices);
    }
    if (path === '/1/appliances') {
      const snapshot = JSON.parse(JSON.stringify(this.appliances));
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
let logs: Array<[string, string]>;

async function launch(config: Partial<NatureBridgeConfig> = {}): Promise<void> {
  api = new HomebridgeAPI();
  registered = [];
  unregistered = [];
  // Internal events (typed as a const enum in homebridge) that the platform's (un)register calls emit.
  const events = api as unknown as NodeJS.EventEmitter;
  events.on('registerPlatformAccessories', (accs: PlatformAccessory[]) => registered.push(...accs));
  events.on('unregisterPlatformAccessories', (accs: PlatformAccessory[]) => unregistered.push(...accs));
  logs = [];
  const logger = (level: string) => (...args: unknown[]) => logs.push([level, args.join(' ')]);
  const log = Object.assign(logger('log'), {
    info: logger('info'), warn: logger('warn'), error: logger('error'), debug: logger('debug'), success: logger('success'),
  });
  platform = new NatureRemoPlatform(log as never, { platform: 'NatureBridge', name: 'Nature', accessToken: 'token', ...config }, api);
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

beforeEach(() => {
  nature = new FakeNature();
  vi.stubGlobal('fetch', nature.fetch);
});

afterEach(() => {
  api?.signalShutdown();
  vi.unstubAllGlobals();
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

describe('air conditioner', () => {
  it('merges Active, mode and temperature into one request', async () => {
    await launch();
    const hc = accessory('エアコン').getService(api.hap.Service.HeaterCooler)!;
    const C = api.hap.Characteristic;
    await Promise.all([set(hc, C.Active, 1), set(hc, C.TargetHeaterCoolerState, C.TargetHeaterCoolerState.HEAT), set(hc, C.HeatingThresholdTemperature, 22)]);
    expect(nature.posts()).toEqual(['/1/appliances/ac1/aircon_settings operation_mode=warm&temperature=22&button=']);
    expect(await get(hc, C.CurrentHeaterCoolerState)).toBe(C.CurrentHeaterCoolerState.HEATING);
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
});
