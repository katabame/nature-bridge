import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';

import { AirconAccessory } from './accessories/aircon.js';
import { LightAccessory } from './accessories/light.js';
import { RemoSensorAccessory } from './accessories/remoSensor.js';
import { SignalsAccessory } from './accessories/signals.js';
import { SmartMeterAccessory } from './accessories/smartMeter.js';
import { TvAccessory } from './accessories/tv.js';
import type { Appliance, Device } from './api.js';
import { NatureClient, RateLimitError } from './api.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

export interface NatureBridgeConfig extends PlatformConfig {
  accessToken?: string;
  /** Polling interval in seconds. Two requests (devices + appliances) are made per poll. */
  refreshInterval?: number;
  /** Appliance / device IDs or nicknames to ignore. */
  exclude?: string[];
  exposeSensors?: boolean;
  exposeSignals?: boolean;
  exposeAirconModeSwitches?: boolean;
  smartMeterLightSensor?: boolean;
  /** Seconds a motion event stays "detected". */
  motionTimeout?: number;
}

/** Something that can receive fresh state from the Cloud API. */
export interface StateHandler<T> {
  update(data: T): void;
}

const DEFAULT_REFRESH_SEC = 60;
// 30 req / 5 min, and each poll uses 2 requests. Keep head-room for commands.
const MIN_REFRESH_SEC = 30;

export class NatureRemoPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  readonly client?: NatureClient;

  /** Accessories restored from cache, keyed by UUID. */
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly deviceHandlers = new Map<string, StateHandler<Device>>();
  private readonly applianceHandlers = new Map<string, StateHandler<Appliance>>();
  /** Latest device list, used e.g. for the room temperature of air conditioners. */
  readonly devices = new Map<string, Device>();

  /** New accessories created during discovery; registered once their services are set up. */
  private toRegister: PlatformAccessory[] = [];
  private pollTimer?: NodeJS.Timeout;
  private polling = false;
  private stopped = false;

  constructor(
    readonly log: Logging,
    readonly config: NatureBridgeConfig,
    readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    const token = config.accessToken?.trim();
    if (!token) {
      log.error('accessToken is not configured. Issue one at https://home.nature.global and set it in the plugin config.');
      return;
    }
    this.client = new NatureClient(token);

    api.on('didFinishLaunching', () => {
      void this.start();
    });
    api.on('shutdown', () => {
      this.stopped = true;
      if (this.pollTimer) {
        clearTimeout(this.pollTimer);
      }
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.debug('Loading accessory from cache:', accessory.displayName);
    this.cached.set(accessory.UUID, accessory);
  }

  get refreshIntervalMs(): number {
    const sec = Number(this.config.refreshInterval ?? DEFAULT_REFRESH_SEC);
    return Math.max(MIN_REFRESH_SEC, Number.isFinite(sec) ? sec : DEFAULT_REFRESH_SEC) * 1000;
  }

  private async start(): Promise<void> {
    let devices: Device[];
    let appliances: Appliance[];
    try {
      [devices, appliances] = await Promise.all([this.client!.getDevices(), this.client!.getAppliances()]);
    } catch (e) {
      this.log.error('Failed to fetch devices from the Nature Cloud API. Cached accessories are kept. Retrying later.', describeError(e));
      this.schedulePoll(this.retryDelayMs(e), true);
      return;
    }
    this.discover(devices, appliances);
    this.schedulePoll(this.refreshIntervalMs);
  }

  private discover(devices: Device[], appliances: Appliance[]): void {
    const seen = new Set<string>();
    this.toRegister = [];
    this.setDevices(devices);

    if (this.config.exposeSensors ?? true) {
      for (const device of devices) {
        if (this.isExcluded(device.id, device.name)) {
          continue;
        }
        const events = device.newest_events ?? {};
        if (!events.te && !events.hu && !events.il && !events.mo) {
          continue; // e.g. Nature Remo E has no environment sensors
        }
        const accessory = this.getOrCreate(`device:${device.id}`, device.name, seen);
        accessory.context.device = device;
        this.deviceHandlers.set(device.id, new RemoSensorAccessory(this, accessory, device));
      }
    }

    for (const appliance of appliances) {
      if (this.isExcluded(appliance.id, appliance.nickname)) {
        continue;
      }
      const handler = this.createApplianceHandler(appliance, seen);
      if (handler) {
        this.applianceHandlers.set(appliance.id, handler);
      }
    }

    if (this.toRegister.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, this.toRegister);
      this.toRegister = [];
    }

    const stale = [...this.cached.values()].filter((a) => !seen.has(a.UUID));
    if (stale.length > 0) {
      this.log.info('Removing accessories no longer present:', stale.map((a) => a.displayName).join(', '));
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      for (const a of stale) {
        this.cached.delete(a.UUID);
      }
    }
  }

  private createApplianceHandler(appliance: Appliance, seen: Set<string>): StateHandler<Appliance> | undefined {
    const create = () => {
      const accessory = this.getOrCreate(`appliance:${appliance.id}`, appliance.nickname, seen);
      accessory.context.appliance = { id: appliance.id, type: appliance.type };
      return accessory;
    };
    switch (appliance.type) {
      case 'AC':
        if (appliance.aircon && appliance.settings) {
          return new AirconAccessory(this, create(), appliance);
        }
        break;
      case 'LIGHT':
        if (appliance.light) {
          return new LightAccessory(this, create(), appliance);
        }
        break;
      case 'TV':
        if (appliance.tv) {
          return new TvAccessory(this, create(), appliance);
        }
        break;
      case 'IR':
        if ((this.config.exposeSignals ?? true) && (appliance.signals?.length ?? 0) > 0) {
          return new SignalsAccessory(this, create(), appliance);
        }
        break;
      case 'EL_SMART_METER':
        if (appliance.smart_meter) {
          return new SmartMeterAccessory(this, create(), appliance);
        }
        break;
    }
    this.log.debug(`Skipping unsupported appliance "${appliance.nickname}" (type: ${appliance.type})`);
    return undefined;
  }

  private getOrCreate(key: string, name: string, seen: Set<string>): PlatformAccessory {
    const uuid = this.api.hap.uuid.generate(key);
    seen.add(uuid);
    const existing = this.cached.get(uuid);
    if (existing) {
      this.log.debug('Restoring accessory from cache:', existing.displayName);
      return existing;
    }
    this.log.info('Adding new accessory:', name);
    const accessory = new this.api.platformAccessory(name, uuid);
    this.toRegister.push(accessory);
    this.cached.set(uuid, accessory);
    return accessory;
  }

  private isExcluded(id: string, name: string): boolean {
    const list = this.config.exclude ?? [];
    return list.includes(id) || list.includes(name);
  }

  private setDevices(devices: Device[]): void {
    this.devices.clear();
    for (const d of devices) {
      this.devices.set(d.id, d);
    }
  }

  private schedulePoll(delayMs: number, rediscover = false): void {
    if (this.stopped) {
      return;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      void (rediscover ? this.start() : this.poll());
    }, delayMs);
  }

  private retryDelayMs(e: unknown): number {
    if (e instanceof RateLimitError) {
      return Math.max(this.refreshIntervalMs, e.resetAt - Date.now() + 1000);
    }
    return this.refreshIntervalMs;
  }

  /** Fetch the latest state and push it to every handler. */
  async poll(): Promise<void> {
    if (this.polling || !this.client) {
      return;
    }
    this.polling = true;
    let next = this.refreshIntervalMs;
    try {
      const [devices, appliances] = await Promise.all([this.client.getDevices(), this.client.getAppliances()]);
      this.setDevices(devices);
      for (const d of devices) {
        this.safeUpdate(this.deviceHandlers.get(d.id), d);
      }
      for (const a of appliances) {
        this.safeUpdate(this.applianceHandlers.get(a.id), a);
      }
    } catch (e) {
      this.log.warn('Failed to refresh state:', describeError(e));
      next = this.retryDelayMs(e);
    } finally {
      this.polling = false;
      this.schedulePoll(next);
    }
  }

  private safeUpdate<T>(handler: StateHandler<T> | undefined, data: T): void {
    try {
      handler?.update(data);
    } catch (e) {
      this.log.error('Failed to update accessory state:', describeError(e));
    }
  }

  /** Error to throw from onSet handlers so HomeKit shows "No Response". */
  communicationError(e: unknown, what: string): Error {
    this.log.error(`${what} failed:`, describeError(e));
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }
}

export function describeError(e: unknown): string {
  if (e instanceof Error) {
    const body = (e as { body?: string }).body;
    return body ? `${e.message} ${body}` : e.message;
  }
  return String(e);
}
