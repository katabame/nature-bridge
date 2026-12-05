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
import { NatureApiError, NatureClient, RateLimitError } from './api.js';
import { normalizeConfig, type NatureBridgeConfig } from './config.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

export type { NatureBridgeConfig } from './config.js';

/** Something that can receive fresh state from the Cloud API. */
export interface StateHandler<T> {
  update(data: T): void;
  /** Called when the accessory is removed (e.g. to clear timers). */
  dispose?(): void;
}

export const DEFAULT_REFRESH_SEC = 60;
// 30 req / 5 min, and each poll uses 2 requests. Keep head-room for commands.
export const MIN_REFRESH_SEC = 30;
/** Skip a poll when fewer requests than this are left, so commands from HomeKit still go through. */
const QUOTA_RESERVED_FOR_COMMANDS = 5;
/** Retry delays (ms) for the initial fetch, e.g. while the network is still coming up after boot. */
const STARTUP_RETRY_MS = [5_000, 10_000, 20_000, 40_000];
/** While a failure persists, repeat the warning every N failed polls. */
const FAILURE_WARN_EVERY = 30;
/**
 * How long a HomeKit write waits for its Cloud API request. HAP logs "slow to respond" after 3 s and gives up with
 * an error after 9 s, while Nature can take several seconds (especially for air conditioners).
 */
export const COMMAND_RESPONSE_MS = 2000;
/** Warn about the system clock when it differs from the Nature server by this much. */
const CLOCK_WARN_MS = 60_000;

export class NatureRemoPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  readonly client?: NatureClient;
  readonly config: NatureBridgeConfig;

  /** Accessories restored from cache, keyed by UUID. */
  private readonly cached = new Map<string, PlatformAccessory>();
  private deviceHandlers = new Map<string, StateHandler<Device>>();
  private applianceHandlers = new Map<string, StateHandler<Appliance>>();
  /** IDs (and types) seen in the last discovery; a change triggers re-discovery. */
  private inventory = '';
  /** Time (ms) of the latest command per appliance, to discard poll results fetched before it. */
  private readonly lastCommandAt = new Map<string, number>();
  private authErrorLogged = false;
  private clockWarned = false;
  /** Names of accessories whose set-up failed, to log each failure once. */
  private readonly failedSetups = new Set<string>();
  private startAttempts = 0;
  /** Cached accessories answering "No Response" until discovery succeeds. */
  private unreachable = false;
  private consecutiveFailures = 0;
  /** Latest device list, used e.g. for the room temperature of air conditioners. */
  readonly devices = new Map<string, Device>();

  /** New accessories created during discovery; registered once their services are set up. */
  private toRegister: PlatformAccessory[] = [];
  private pollTimer?: NodeJS.Timeout;
  private polling = false;
  private stopped = false;

  constructor(
    readonly log: Logging,
    rawConfig: PlatformConfig,
    readonly api: API,
  ) {
    const config = normalizeConfig(rawConfig, log);
    this.config = config;
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;

    const token = config.accessToken?.trim();
    if (!token) {
      log.error('accessToken is not configured. Issue one at https://home.nature.global and set it in the plugin config.');
      // Cached accessories would otherwise show stale values and silently ignore commands.
      api.on('didFinishLaunching', () => this.markUnreachable());
      return;
    }
    this.client = new NatureClient(token);

    const requested = Number(config.refreshInterval ?? DEFAULT_REFRESH_SEC);
    if (requested * 1000 !== this.refreshIntervalMs) {
      log.warn(`refreshInterval ${config.refreshInterval} is invalid or below ${MIN_REFRESH_SEC}s `
        + `(API limit: 30 requests / 5 minutes); using ${this.refreshIntervalMs / 1000}s.`);
    }

    api.on('didFinishLaunching', () => {
      void this.start();
    });
    api.on('shutdown', () => {
      this.stopped = true;
      if (this.pollTimer) {
        clearTimeout(this.pollTimer);
      }
      // Clear timers (motion reset, air conditioner debounce) so nothing fires during shutdown.
      for (const handler of [...this.deviceHandlers.values(), ...this.applianceHandlers.values()]) {
        handler.dispose?.();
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
      [devices, appliances] = await this.fetchAll();
    } catch (e) {
      const delay = e instanceof RateLimitError || e instanceof NatureApiError
        ? this.retryDelayMs(e)
        : Math.min(this.refreshIntervalMs, STARTUP_RETRY_MS[this.startAttempts] ?? this.refreshIntervalMs);
      this.startAttempts++;
      this.markUnreachable();
      if (!this.logAuthError(e)) {
        const message = `Failed to fetch devices from the Nature Cloud API (${describeError(e)}). `
          + `Cached accessories are kept; retrying in ${Math.round(delay / 1000)}s.`;
        // The first attempts commonly fail while the network is still coming up after boot.
        if (this.startAttempts <= 2) {
          this.log.warn(message);
        } else {
          this.log.error(message);
        }
      }
      this.schedulePoll(delay, true);
      return;
    }
    if (this.startAttempts > 0) {
      this.log.info('Connected to the Nature Cloud API.');
    }
    this.startAttempts = 0;
    this.authErrorLogged = false;
    try {
      this.discover(devices, appliances);
    } catch (e) {
      // Never let an exception escape: an unhandled rejection would take down all of Homebridge.
      this.log.error('Failed to set up accessories:', describeError(e));
    }
    this.schedulePoll(this.refreshIntervalMs);
  }

  /**
   * Create accessories for new devices / appliances and remove the ones that disappeared.
   * Existing handlers are kept as they are.
   */
  private discover(devices: Device[], appliances: Appliance[]): void {
    const seen = new Set<string>();
    this.toRegister = [];
    this.clearUnreachable();
    this.setDevices(devices);
    this.inventory = inventoryOf(devices, appliances);

    const deviceHandlers = new Map<string, StateHandler<Device>>();
    if (this.config.exposeSensors ?? true) {
      for (const device of devices) {
        if (this.isExcluded(device.id, device.name)) {
          continue;
        }
        const existing = this.deviceHandlers.get(device.id);
        if (existing) {
          seen.add(this.uuidFor(`device:${device.id}`));
          deviceHandlers.set(device.id, existing);
          continue;
        }
        if (!hasSensors(device)) {
          continue; // e.g. Nature Remo E has no environment sensors
        }
        const handler = this.isolate(device.name, () => {
          const accessory = this.getOrCreate(`device:${device.id}`, device.name, seen);
          accessory.context.device = { id: device.id };
          return new RemoSensorAccessory(this, accessory, device);
        });
        if (handler) {
          deviceHandlers.set(device.id, handler);
        }
      }
    }

    const applianceHandlers = new Map<string, StateHandler<Appliance>>();
    for (const appliance of appliances) {
      if (this.isExcluded(appliance.id, appliance.nickname)) {
        continue;
      }
      const existing = this.applianceHandlers.get(appliance.id);
      if (existing) {
        seen.add(this.uuidFor(`appliance:${appliance.id}`));
        applianceHandlers.set(appliance.id, existing);
        continue;
      }
      const handler = this.isolate(appliance.nickname, () => this.createApplianceHandler(appliance, seen));
      if (handler) {
        applianceHandlers.set(appliance.id, handler);
      }
    }

    for (const [id, handler] of [...this.deviceHandlers, ...this.applianceHandlers]) {
      if (!deviceHandlers.has(id) && !applianceHandlers.has(id)) {
        handler.dispose?.();
      }
    }
    this.deviceHandlers = deviceHandlers;
    this.applianceHandlers = applianceHandlers;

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

  /**
   * Set up one accessory, so that unexpected data for one device / appliance does not stop the others.
   * A failed accessory is kept (not unregistered) and retried on the next discovery.
   */
  private isolate<T>(name: string, setup: () => T | undefined): T | undefined {
    try {
      const result = setup();
      this.failedSetups.delete(name);
      return result;
    } catch (e) {
      // Retried on every poll; log the error once instead of every refresh interval.
      const log = this.failedSetups.has(name) ? this.log.debug : this.log.error;
      log.call(this.log, `Failed to set up "${name}"; skipping it for now:`, describeError(e));
      this.failedSetups.add(name);
      this.inventory = ''; // force another discovery attempt on the next poll
      return undefined;
    }
  }

  /**
   * Until the first successful discovery, cached accessories have no handlers, so HomeKit would show stale
   * values and silently ignore commands. Make them answer "No Response" instead.
   */
  private markUnreachable(): void {
    if (this.unreachable) {
      return;
    }
    this.unreachable = true;
    const fail = () => {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    for (const characteristic of this.cachedCharacteristics()) {
      characteristic.onGet(fail).onSet(fail);
    }
  }

  private clearUnreachable(): void {
    if (!this.unreachable) {
      return;
    }
    this.unreachable = false;
    for (const characteristic of this.cachedCharacteristics()) {
      characteristic.removeOnGet().removeOnSet();
    }
  }

  private *cachedCharacteristics() {
    const info = this.api.hap.Service.AccessoryInformation.UUID;
    const name = this.Characteristic.Name.UUID;
    for (const accessory of this.cached.values()) {
      for (const service of accessory.services) {
        if (service.UUID === info) {
          continue;
        }
        for (const characteristic of service.characteristics) {
          if (characteristic.UUID !== name) {
            yield characteristic;
          }
        }
      }
    }
  }

  private uuidFor(key: string): string {
    return this.api.hap.uuid.generate(key);
  }

  private getOrCreate(key: string, name: string, seen: Set<string>): PlatformAccessory {
    const uuid = this.uuidFor(key);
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

  /** Log an invalid-token error once per streak. Returns true when `e` was an auth error. */
  private logAuthError(e: unknown): boolean {
    if (!(e instanceof NatureApiError) || e.status !== 401) {
      return false;
    }
    if (!this.authErrorLogged) {
      this.log.error('The access token was rejected (HTTP 401). Check "accessToken" in the plugin config; '
        + 'a revoked token must be re-issued at https://home.nature.global.');
      this.authErrorLogged = true;
    }
    return true;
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
    const quota = this.client.remainingQuota();
    if (quota !== undefined && quota < QUOTA_RESERVED_FOR_COMMANDS) {
      const resetIn = Math.max(0, (this.client.rateLimit.resetAt ?? 0) - Date.now());
      this.log.debug(`Only ${quota} API requests left; postponing refresh for ${Math.round(resetIn / 1000)}s to keep them for commands.`);
      this.schedulePoll(Math.max(this.refreshIntervalMs, resetIn + 1000));
      return;
    }
    this.polling = true;
    let next = this.refreshIntervalMs;
    const startedAt = Date.now();
    try {
      const [devices, appliances] = await this.fetchAll();
      this.authErrorLogged = false;
      if (this.consecutiveFailures > 0) {
        this.log.info(`Refreshing state works again after ${this.consecutiveFailures} failed attempt(s).`);
        this.consecutiveFailures = 0;
      }
      if (inventoryOf(devices, appliances) !== this.inventory) {
        this.log.debug('Device / appliance list changed; re-discovering accessories.');
        this.discover(devices, appliances);
      }
      this.setDevices(devices);
      for (const d of devices) {
        this.safeUpdate(this.deviceHandlers.get(d.id), d);
      }
      for (const a of appliances) {
        // A command sent while this poll was in flight already returned newer state.
        if ((this.lastCommandAt.get(a.id) ?? 0) >= startedAt) {
          continue;
        }
        this.safeUpdate(this.applianceHandlers.get(a.id), a);
      }
    } catch (e) {
      this.consecutiveFailures++;
      if (!this.logAuthError(e)) {
        // Warn on the first failure and periodically after that, instead of on every poll during an outage.
        const message = `Failed to refresh state: ${describeError(e)}`;
        if (this.consecutiveFailures === 1 || this.consecutiveFailures % FAILURE_WARN_EVERY === 0) {
          this.log.warn(this.consecutiveFailures === 1 ? message : `${message} (failed ${this.consecutiveFailures} times in a row)`);
        } else {
          this.log.debug(message);
        }
      }
      next = this.retryDelayMs(e);
    } finally {
      this.polling = false;
      this.schedulePoll(next);
    }
  }

  private async fetchAll(): Promise<[Device[], Appliance[]]> {
    const [devices, appliances] = await Promise.all([this.client!.getDevices(), this.client!.getAppliances()]);
    fillMissingNames(devices, appliances);
    this.checkClock();
    return [devices, appliances];
  }

  /** Warn once when the local clock is far off; times from the API are corrected, but other things may break. */
  private checkClock(): void {
    const offset = this.client!.clockOffsetMs;
    const skewed = Math.abs(offset) >= CLOCK_WARN_MS;
    if (skewed && !this.clockWarned) {
      this.log.warn(`The system clock is ${Math.round(Math.abs(offset) / 1000)}s ${offset > 0 ? 'behind' : 'ahead of'} `
        + 'the Nature server. Check the time synchronization (NTP) of this machine.');
    }
    this.clockWarned = skewed;
  }

  private safeUpdate<T>(handler: StateHandler<T> | undefined, data: T): void {
    try {
      handler?.update(data);
    } catch (e) {
      this.log.error('Failed to update accessory state:', describeError(e));
    }
  }

  /**
   * Run a state-changing API call for an appliance. Poll results fetched before the call finishes are
   * discarded for that appliance so HomeKit does not flip back to the old state.
   */
  async command<T>(applianceId: string, fn: () => Promise<T>): Promise<T> {
    this.lastCommandAt.set(applianceId, Date.now());
    try {
      return await fn();
    } finally {
      this.lastCommandAt.set(applianceId, Date.now());
    }
  }

  /** Overridable for tests. */
  commandResponseMs = COMMAND_RESPONSE_MS;

  /**
   * Answer a HomeKit write with the outcome of `work` if it settles within {@link commandResponseMs}; otherwise
   * answer "done" and let it finish in the background. A late failure is already logged (via
   * {@link communicationError}); `revert` then puts the characteristic back to the actual state.
   */
  respondInTime(work: Promise<unknown>, revert?: () => void): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let answered = false;
      const timer = setTimeout(() => {
        answered = true;
        resolve();
      }, this.commandResponseMs);
      work.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        (e: unknown) => {
          clearTimeout(timer);
          if (!answered) {
            reject(e instanceof Error ? e : new Error(String(e)));
          } else {
            revert?.();
          }
        },
      );
    });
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
    if (body) {
      return `${e.message} ${body}`;
    }
    // Node's fetch reports network errors as "fetch failed" with the real reason in `cause`.
    const cause = (e as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) {
      return `${e.message}: ${cause.message}`;
    }
    return e.message;
  }
  return String(e);
}

/** Names used when Nature returns an empty one (HAP rejects accessories and services without a name). */
const FALLBACK_NAMES: Record<string, string> = {
  AC: 'エアコン',
  LIGHT: '照明',
  TV: 'テレビ',
  IR: '赤外線家電',
  EL_SMART_METER: 'スマートメーター',
};

/** Fill in empty names in place, so every accessory, service and log line has one. */
export function fillMissingNames(devices: Device[], appliances: Appliance[]): void {
  for (const device of devices) {
    if (!device.name?.trim()) {
      device.name = 'Nature Remo';
    }
  }
  for (const appliance of appliances) {
    if (!appliance.nickname?.trim()) {
      appliance.nickname = FALLBACK_NAMES[appliance.type] ?? appliance.type ?? 'Nature';
    }
    appliance.signals?.forEach((signal, i) => {
      if (!signal.name?.trim()) {
        signal.name = `信号 ${i + 1}`;
      }
    });
  }
}

function hasSensors(device: Device): boolean {
  const events = device.newest_events ?? {};
  return !!(events.te || events.hu || events.il || events.mo);
}

/** Stable summary of which devices / appliances exist, used to detect additions and removals. */
function inventoryOf(devices: Device[], appliances: Appliance[]): string {
  return [
    // A newly set-up Remo may report its sensors only later.
    ...devices.map((d) => `d:${d.id}:${hasSensors(d)}`),
    // IR appliances only get an accessory once they have signals.
    ...appliances.map((a) => `a:${a.id}:${a.type}:${(a.signals?.length ?? 0) > 0}`),
  ].sort().join(',');
}
