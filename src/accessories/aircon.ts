import type { PlatformAccessory, Service } from 'homebridge';

import type { Appliance, AirCon, AirConSettings } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import {
  CurrentState,
  EXTRA_MODES,
  MODE_TO_TARGET,
  TARGET_TO_MODE,
  TargetState,
  availableModes,
  buildRequest,
  currentState,
  isFahrenheit,
  isPoweredOn,
  isSwinging,
  supportsSwing,
  temperatureProps,
  toCelsius,
  validTargetStates,
  volumeSteps,
  volumeToSpeed,
  type PendingChange,
} from './airconLogic.js';
import { ensureService, pruneServices, setAccessoryInfo } from './common.js';

const EXTRA_MODE_LABELS: Record<string, string> = { dry: '除湿', blow: '送風' };
/** HomeKit sends Active / TargetState / Threshold in quick succession; merge them into one API call. */
const DEBOUNCE_MS = 500;

/**
 * Air conditioner (type 'AC') as a HeaterCooler.
 * 'dry' and 'blow' modes, which HeaterCooler cannot represent, are optionally exposed as extra switches.
 */
export class AirconAccessory implements StateHandler<Appliance> {
  private readonly service: Service;
  private readonly modeSwitches = new Map<string, Service>();
  private readonly applianceId: string;
  private aircon: AirCon;
  private settings: AirConSettings;
  private deviceId?: string;
  private pending: PendingChange = {};
  private pendingWaiters: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];
  private timer?: NodeJS.Timeout;
  /** The request being sent, if any. The next one waits for it, so it is built from the settings it returns. */
  private inflight?: Promise<void>;
  private sending?: PendingChange;
  /** Last HeaterCooler target, kept while the unit runs in a mode HeaterCooler cannot express. */
  private lastTarget: number;

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    appliance: Appliance,
  ) {
    const { Characteristic: C, Service: S } = platform;
    this.applianceId = appliance.id;
    this.aircon = appliance.aircon!;
    this.settings = appliance.settings!;
    this.deviceId = appliance.device?.id;
    const valid = validTargetStates(this.aircon);
    this.lastTarget = MODE_TO_TARGET[this.settings.mode] ?? valid[valid.length - 1] ?? TargetState.COOL;

    setAccessoryInfo(platform, accessory, {
      manufacturer: appliance.model?.manufacturer,
      model: appliance.model?.name || appliance.model?.remote_name || 'Air Conditioner',
      serial: appliance.id,
    });

    this.service = ensureService(platform, accessory, S.HeaterCooler, appliance.nickname);

    this.service.getCharacteristic(C.Active)
      .onGet(() => (isPoweredOn(this.settings) ? C.Active.ACTIVE : C.Active.INACTIVE))
      .onSet((v) => this.enqueue({ power: v === C.Active.ACTIVE }));

    this.service.getCharacteristic(C.CurrentHeaterCoolerState)
      .onGet(() => currentState(this.settings));

    const validTargets = valid.length > 0 ? valid : [TargetState.COOL];
    const target = this.service.getCharacteristic(C.TargetHeaterCoolerState);
    target.value = validTargets.includes(this.lastTarget) ? this.lastTarget : validTargets[0];
    target
      .setProps({ validValues: validTargets })
      .onGet(() => this.targetState())
      .onSet((v) => this.enqueue({ mode: TARGET_TO_MODE[v as number] }));

    this.service.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100 })
      .onGet(() => this.currentTemperature());

    this.setupThreshold(C.CoolingThresholdTemperature, 'cool');
    this.setupThreshold(C.HeatingThresholdTemperature, 'warm');
    this.setupRotationSpeed();
    this.setupSwingMode();
    this.setupExtraModeSwitches();

    this.pushState();
  }

  update(appliance: Appliance): void {
    if (appliance.aircon) {
      this.aircon = appliance.aircon;
    }
    if (appliance.settings && !this.timer && !this.inflight) {
      this.settings = appliance.settings;
    }
    this.deviceId = appliance.device?.id ?? this.deviceId;
    this.pushState();
  }

  dispose(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.pendingWaiters.forEach((w) => w.resolve());
    this.pendingWaiters = [];
  }

  private setupThreshold(characteristic: typeof this.platform.Characteristic.CoolingThresholdTemperature, mode: string): void {
    const props = this.aircon.range.modes?.[mode] ? temperatureProps(this.aircon, mode) : undefined;
    if (!props) {
      const existing = this.service.characteristics.find((c) => c.UUID === characteristic.UUID);
      if (existing) {
        this.service.removeCharacteristic(existing);
      }
      return;
    }
    const ch = this.service.getCharacteristic(characteristic);
    // Move the value into the new range first; otherwise HAP warns about an illegal value (e.g. the default 0).
    ch.value = props.minValue;
    ch
      .setProps(props)
      .onGet(() => this.thresholdValue(mode, props.minValue, props.maxValue))
      .onSet((v) => {
        // Apply only when the unit is (about to be) in this threshold's mode, or in an 'auto' mode that
        // accepts absolute temperatures. Other cases (e.g. heating threshold while cooling) are ignored.
        const targetMode = this.pending.mode ?? this.sending?.mode ?? this.settings.mode;
        if (targetMode === mode || (targetMode === 'auto' && temperatureProps(this.aircon, 'auto'))) {
          return this.enqueue({ temperature: v as number });
        }
      });
  }

  private setupRotationSpeed(): void {
    const C = this.platform.Characteristic;
    const hasVolume = availableModes(this.aircon).some((m) => volumeSteps(this.aircon, m).length > 0);
    if (!hasVolume) {
      return;
    }
    this.service.getCharacteristic(C.RotationSpeed)
      .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
      .onGet(() => volumeToSpeed(volumeSteps(this.aircon, this.settings.mode), this.settings.vol))
      .onSet((v) => this.enqueue({ speed: v as number }));
  }

  private setupSwingMode(): void {
    const C = this.platform.Characteristic;
    if (!supportsSwing(this.aircon)) {
      const existing = this.service.characteristics.find((c) => c.UUID === C.SwingMode.UUID);
      if (existing) {
        this.service.removeCharacteristic(existing);
      }
      return;
    }
    this.service.getCharacteristic(C.SwingMode)
      .onGet(() => this.swingValue())
      .onSet((v) => this.enqueue({ swing: v === C.SwingMode.SWING_ENABLED }));
  }

  private swingValue(): number {
    const C = this.platform.Characteristic;
    return isSwinging(this.settings) ? C.SwingMode.SWING_ENABLED : C.SwingMode.SWING_DISABLED;
  }

  private setupExtraModeSwitches(): void {
    const S = this.platform.Service;
    const C = this.platform.Characteristic;
    const enabled = this.platform.config.exposeAirconModeSwitches ?? true;
    const modes = enabled ? EXTRA_MODES.filter((m) => m in (this.aircon.range.modes ?? {})) : [];
    const keep = new Set<string>(modes.map((m) => `mode-${m}`));
    pruneServices(this.accessory, S.Switch, keep);

    for (const mode of modes) {
      const name = `${this.accessory.displayName} ${EXTRA_MODE_LABELS[mode] ?? mode}`;
      const sw = ensureService(this.platform, this.accessory, S.Switch, name, `mode-${mode}`);
      sw.getCharacteristic(C.On)
        .onGet(() => isPoweredOn(this.settings) && this.settings.mode === mode)
        .onSet((v) => {
          if (v) {
            return this.enqueue({ power: true, mode });
          }
          if (this.settings.mode === mode) {
            return this.enqueue({ power: false });
          }
        });
      this.modeSwitches.set(mode, sw);
    }
  }

  private targetState(): number {
    const t = MODE_TO_TARGET[this.settings.mode];
    if (t !== undefined) {
      this.lastTarget = t;
      return t;
    }
    return this.lastTarget;
  }

  private currentTemperature(): number {
    const te = this.deviceId ? this.platform.devices.get(this.deviceId)?.newest_events?.te?.val : undefined;
    if (te !== undefined) {
      return te;
    }
    const set = Number(this.settings.temp);
    return Number.isFinite(set) && this.settings.temp !== '' ? toCelsius(set, isFahrenheit(this.aircon, this.settings)) : 0;
  }

  private thresholdValue(mode: string, min: number, max: number): number {
    // Show the set temperature of the current mode when it matches; otherwise clamp something sensible.
    const raw = this.settings.mode === mode ? Number(this.settings.temp) : NaN;
    const value = Number.isFinite(raw) && this.settings.temp !== ''
      ? toCelsius(raw, isFahrenheit(this.aircon, this.settings))
      : mode === 'warm' ? min : max;
    return Math.min(max, Math.max(min, value));
  }

  private enqueue(change: PendingChange): Promise<void> {
    this.pending = { ...this.pending, ...change };
    if (this.timer) {
      clearTimeout(this.timer);
    }
    const done = new Promise<void>((resolve, reject) => {
      this.pendingWaiters.push({ resolve, reject });
      this.timer = setTimeout(() => void this.flush(), DEBOUNCE_MS);
    });
    // A late failure needs no revert here: send() pushes the actual state after every request.
    return this.platform.respondInTime(done);
  }

  private async flush(): Promise<void> {
    this.timer = undefined;
    const previous = this.inflight;
    const run = (async () => {
      // Without waiting, a change made while e.g. a power-on request is in flight would be compared with the
      // old "off" settings and dropped.
      await previous;
      await this.send(); // never rejects: errors are passed to the waiters
    })();
    this.inflight = run;
    try {
      await run;
    } finally {
      if (this.inflight === run) {
        this.inflight = undefined;
      }
    }
  }

  private async send(): Promise<void> {
    const change = this.pending;
    const waiters = this.pendingWaiters;
    this.pending = {};
    this.pendingWaiters = [];
    if (waiters.length === 0) {
      return; // already sent together with an earlier request
    }

    const name = this.accessory.displayName;
    try {
      const req = buildRequest(this.aircon, this.settings, change);
      if (req) {
        this.platform.log.info(`[${name}] aircon_settings`, JSON.stringify(req));
        this.sending = change;
        const id = this.applianceId;
        this.settings = await this.platform.command(id, () => this.platform.client!.updateAirconSettings(id, req));
      }
      waiters.forEach((w) => w.resolve());
    } catch (e) {
      // Also covers unexpected errors in buildRequest: every waiter must settle, or HomeKit waits until it times out.
      const err = this.platform.communicationError(e, `[${name}] Updating air conditioner`);
      waiters.forEach((w) => w.reject(err));
    } finally {
      this.sending = undefined;
    }
    this.pushState();
  }

  private pushState(): void {
    const C = this.platform.Characteristic;
    const on = isPoweredOn(this.settings);
    this.service.updateCharacteristic(C.Active, on ? C.Active.ACTIVE : C.Active.INACTIVE);
    this.service.updateCharacteristic(C.CurrentHeaterCoolerState, on ? currentState(this.settings) : CurrentState.INACTIVE);
    this.service.updateCharacteristic(C.TargetHeaterCoolerState, this.targetState());
    this.service.updateCharacteristic(C.CurrentTemperature, this.currentTemperature());
    for (const [mode, characteristic] of [['cool', C.CoolingThresholdTemperature], ['warm', C.HeatingThresholdTemperature]] as const) {
      if (this.service.testCharacteristic(characteristic)) {
        const props = this.service.getCharacteristic(characteristic).props;
        if (this.settings.mode === mode) {
          this.service.updateCharacteristic(characteristic, this.thresholdValue(mode, props.minValue!, props.maxValue!));
        }
      }
    }
    if (this.service.testCharacteristic(C.SwingMode)) {
      this.service.updateCharacteristic(C.SwingMode, this.swingValue());
    }
    if (this.service.testCharacteristic(C.RotationSpeed)) {
      this.service.updateCharacteristic(C.RotationSpeed, volumeToSpeed(volumeSteps(this.aircon, this.settings.mode), this.settings.vol));
    }
    for (const [mode, sw] of this.modeSwitches) {
      sw.updateCharacteristic(C.On, on && this.settings.mode === mode);
    }
  }
}
