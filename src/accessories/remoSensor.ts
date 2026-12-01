import type { PlatformAccessory, Service } from 'homebridge';

import type { Device } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { findService, setAccessoryInfo, type ServiceType } from './common.js';

export const DEFAULT_MOTION_TIMEOUT_SEC = 120;

/**
 * Built-in sensors of a Nature Remo device (newest_events):
 * te → TemperatureSensor, hu → HumiditySensor, il → LightSensor, mo → MotionSensor.
 */
export class RemoSensorAccessory implements StateHandler<Device> {
  private device: Device;
  private temperature?: Service;
  private humidity?: Service;
  private light?: Service;
  private motion?: Service;
  private motionTimer?: NodeJS.Timeout;
  private online = true;

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    device: Device,
  ) {
    const { Characteristic: C, Service: S } = platform;
    this.device = device;
    const events = device.newest_events ?? {};

    setAccessoryInfo(platform, accessory, {
      model: 'Nature Remo',
      serial: device.serial_number || device.id,
      firmware: device.firmware_version,
    });

    this.temperature = this.toggle(S.TemperatureSensor, `${device.name} 温度`, !!events.te);
    this.temperature?.getCharacteristic(C.CurrentTemperature)
      .setProps({ minValue: -50, maxValue: 100 })
      .onGet(() => this.device.newest_events?.te?.val ?? 0);

    this.humidity = this.toggle(S.HumiditySensor, `${device.name} 湿度`, !!events.hu);
    this.humidity?.getCharacteristic(C.CurrentRelativeHumidity)
      .onGet(() => clamp(this.device.newest_events?.hu?.val ?? 0, 0, 100));

    this.light = this.toggle(S.LightSensor, `${device.name} 照度`, !!events.il);
    this.light?.getCharacteristic(C.CurrentAmbientLightLevel)
      .onGet(() => illuminance(this.device.newest_events?.il?.val));

    this.motion = this.toggle(S.MotionSensor, `${device.name} 人感`, !!events.mo);
    this.motion?.getCharacteristic(C.MotionDetected)
      .onGet(() => this.motionDetected());

    this.push();
  }

  update(device: Device): void {
    this.device = device;
    this.push();
  }

  dispose(): void {
    if (this.motionTimer) {
      clearTimeout(this.motionTimer);
    }
  }

  private toggle(type: ServiceType, name: string, enabled: boolean): Service | undefined {
    const existing = findService(this.accessory, type);
    if (!enabled) {
      if (existing) {
        this.accessory.removeService(existing);
      }
      return undefined;
    }
    const service = existing ?? this.accessory.addService(new type(name));
    service.setCharacteristic(this.platform.Characteristic.Name, name);
    return service;
  }

  /** Milliseconds until the latest motion event expires (<= 0 when no motion is active). */
  private motionRemainingMs(): number {
    const mo = this.device.newest_events?.mo;
    if (!mo) {
      return 0;
    }
    const timeoutMs = (this.platform.config.motionTimeout ?? DEFAULT_MOTION_TIMEOUT_SEC) * 1000;
    return Date.parse(mo.created_at) + timeoutMs - Date.now();
  }

  private motionDetected(): boolean {
    return this.motionRemainingMs() > 0;
  }

  /** Clear MotionDetected exactly when the timeout expires instead of waiting for the next poll. */
  private scheduleMotionReset(): void {
    if (this.motionTimer) {
      clearTimeout(this.motionTimer);
      this.motionTimer = undefined;
    }
    const remaining = this.motionRemainingMs();
    if (this.motion && remaining > 0) {
      this.motionTimer = setTimeout(() => {
        this.motionTimer = undefined;
        this.motion?.updateCharacteristic(this.platform.Characteristic.MotionDetected, this.motionDetected());
      }, remaining + 100);
    }
  }

  private updateOnline(): void {
    const C = this.platform.Characteristic;
    // `online` is nullable; only an explicit false means the Remo is offline.
    const online = this.device.online !== false;
    if (online !== this.online) {
      if (online) {
        this.platform.log.info(`[${this.device.name}] Nature Remo is back online.`);
      } else {
        this.platform.log.warn(`[${this.device.name}] Nature Remo is offline; sensor values may be stale.`);
      }
      this.online = online;
    }
    const fault = online ? C.StatusFault.NO_FAULT : C.StatusFault.GENERAL_FAULT;
    for (const service of [this.temperature, this.humidity, this.light, this.motion]) {
      service?.updateCharacteristic(C.StatusFault, fault);
    }
  }

  private push(): void {
    const C = this.platform.Characteristic;
    const e = this.device.newest_events ?? {};
    if (e.te) {
      this.temperature?.updateCharacteristic(C.CurrentTemperature, e.te.val);
    }
    if (e.hu) {
      this.humidity?.updateCharacteristic(C.CurrentRelativeHumidity, clamp(e.hu.val, 0, 100));
    }
    if (e.il) {
      this.light?.updateCharacteristic(C.CurrentAmbientLightLevel, illuminance(e.il.val));
    }
    this.motion?.updateCharacteristic(C.MotionDetected, this.motionDetected());
    this.scheduleMotionReset();
    this.updateOnline();
  }
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

/** HomeKit requires lux within 0.0001–100000. Nature's `il` is a relative value, passed through as-is. */
function illuminance(v: number | undefined): number {
  return clamp(v ?? 0.0001, 0.0001, 100000);
}
