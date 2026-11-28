import type { API, Characteristic, PlatformAccessory, Service, WithUUID } from 'homebridge';

import { parseSmartMeter, type Appliance, type SmartMeterReading } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { ensureService, findService, setAccessoryInfo } from './common.js';

type CharacteristicClass = WithUUID<new () => Characteristic>;

let eveTypes: { Consumption: CharacteristicClass; TotalConsumption: CharacteristicClass } | undefined;

/** Eve's power characteristics (shown in the Eve app; the Home app ignores them). */
function getEveTypes(api: API) {
  if (eveTypes) {
    return eveTypes;
  }
  const { Characteristic: Base, Formats, Perms } = api.hap;

  class Consumption extends Base {
    static readonly UUID = 'E863F10D-079E-48FF-8F27-9C2605A29F52';
    constructor() {
      super('Consumption', Consumption.UUID, {
        format: Formats.FLOAT,
        unit: 'W',
        minValue: -100000,
        maxValue: 100000,
        minStep: 1,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      });
      this.value = this.getDefaultValue();
    }
  }

  class TotalConsumption extends Base {
    static readonly UUID = 'E863F10C-079E-48FF-8F27-9C2605A29F52';
    constructor() {
      super('Total Consumption', TotalConsumption.UUID, {
        format: Formats.FLOAT,
        unit: 'kWh',
        minValue: 0,
        maxValue: 100000000,
        minStep: 0.001,
        perms: [Perms.PAIRED_READ, Perms.NOTIFY],
      });
      this.value = this.getDefaultValue();
    }
  }

  eveTypes = { Consumption, TotalConsumption };
  return eveTypes;
}

/**
 * Smart meter (type 'EL_SMART_METER', via Nature Remo E / E lite).
 *
 * HomeKit has no power-meter service, so this uses an Outlet (On is always true; OutletInUse = power > 0)
 * carrying Eve's Consumption / Total Consumption characteristics.
 * Optionally a LightSensor whose lux equals the instantaneous power (W) is added so the Home app can use it in automations.
 */
export class SmartMeterAccessory implements StateHandler<Appliance> {
  private readonly outlet: Service;
  private readonly lightSensor?: Service;
  private reading: SmartMeterReading;

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    appliance: Appliance,
  ) {
    const { Characteristic: C, Service: S } = platform;
    const eve = getEveTypes(platform.api);
    this.reading = parseSmartMeter(appliance.smart_meter?.echonetlite_properties);

    setAccessoryInfo(platform, accessory, {
      model: 'Smart Meter',
      serial: appliance.id,
    });

    this.outlet = ensureService(platform, accessory, S.Outlet, appliance.nickname);
    this.outlet.getCharacteristic(C.On)
      .onGet(() => true)
      .onSet((v) => {
        if (!v) {
          // Read-only device: bounce back to "on".
          setTimeout(() => this.outlet.updateCharacteristic(C.On, true), 300);
        }
      });
    this.outlet.getCharacteristic(C.OutletInUse).onGet(() => (this.reading.instantaneousW ?? 0) > 0);
    this.ensureCharacteristic(this.outlet, eve.Consumption).onGet(() => this.reading.instantaneousW ?? 0);
    this.ensureCharacteristic(this.outlet, eve.TotalConsumption).onGet(() => this.reading.normalCumulativeKWh ?? 0);

    const existingLight = findService(accessory, S.LightSensor, 'power-lux');
    if (platform.config.smartMeterLightSensor) {
      this.lightSensor = ensureService(platform, accessory, S.LightSensor, `${appliance.nickname} 電力`, 'power-lux');
      this.lightSensor.getCharacteristic(C.CurrentAmbientLightLevel).onGet(() => this.lux());
    } else if (existingLight) {
      accessory.removeService(existingLight);
    }

    this.push();
  }

  update(appliance: Appliance): void {
    this.reading = parseSmartMeter(appliance.smart_meter?.echonetlite_properties);
    this.push();
  }

  private ensureCharacteristic(service: Service, type: CharacteristicClass): Characteristic {
    return service.characteristics.find((c) => c.UUID === type.UUID) ?? service.addCharacteristic(type);
  }

  private lux(): number {
    return Math.min(100000, Math.max(0.0001, this.reading.instantaneousW ?? 0));
  }

  private push(): void {
    const C = this.platform.Characteristic;
    const eve = getEveTypes(this.platform.api);
    const w = this.reading.instantaneousW;
    this.outlet.updateCharacteristic(C.On, true);
    this.outlet.updateCharacteristic(C.OutletInUse, (w ?? 0) > 0);
    if (w !== undefined) {
      this.outlet.updateCharacteristic(eve.Consumption, w);
    }
    if (this.reading.normalCumulativeKWh !== undefined) {
      this.outlet.updateCharacteristic(eve.TotalConsumption, this.reading.normalCumulativeKWh);
    }
    this.lightSensor?.updateCharacteristic(C.CurrentAmbientLightLevel, this.lux());
  }
}
