import type { PlatformAccessory, Service } from 'homebridge';

import type { Appliance, LightState } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { ensureService, setAccessoryInfo } from './common.js';

/** Light (type 'LIGHT') as a Lightbulb with On. */
export class LightAccessory implements StateHandler<Appliance> {
  private readonly service: Service;
  private state?: LightState | null;
  private buttons: Set<string>;
  private readonly applianceId: string;

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    appliance: Appliance,
  ) {
    const C = platform.Characteristic;
    this.applianceId = appliance.id;
    this.state = appliance.light?.state;
    this.buttons = new Set((appliance.light?.buttons ?? []).map((b) => b.name));

    setAccessoryInfo(platform, accessory, {
      manufacturer: appliance.model?.manufacturer,
      model: appliance.model?.name || appliance.model?.remote_name || 'Light',
      serial: appliance.id,
    });

    this.service = ensureService(platform, accessory, platform.Service.Lightbulb, appliance.nickname);
    this.service.getCharacteristic(C.On)
      .onGet(() => this.isOn())
      .onSet((v) => this.platform.respondInTime(
        this.setOn(v as boolean),
        () => this.service.updateCharacteristic(C.On, this.isOn()),
      ));
  }

  update(appliance: Appliance): void {
    this.state = appliance.light?.state ?? this.state;
    this.buttons = new Set((appliance.light?.buttons ?? []).map((b) => b.name));
    this.service.updateCharacteristic(this.platform.Characteristic.On, this.isOn());
  }

  private isOn(): boolean {
    return this.state?.power === 'on';
  }

  private async setOn(on: boolean): Promise<void> {
    // Prefer explicit on/off buttons; fall back to a toggle button.
    const button = on
      ? ['on', 'on-100', 'onoff'].find((b) => this.buttons.has(b))
      : ['off', 'onoff'].find((b) => this.buttons.has(b));
    // Nature's light state is only a guess from the last IR signal, so an explicit on/off button is sent even when
    // the state already matches (e.g. after using the wall switch). A toggle button would do the opposite, though.
    if (on === this.isOn() && (!button || button === 'onoff')) {
      return;
    }
    if (!button) {
      this.platform.log.warn(`[${this.accessory.displayName}] No ${on ? 'on' : 'off'} button available.`);
      return;
    }
    try {
      const id = this.applianceId;
      this.state = await this.platform.command(id, () => this.platform.client!.sendLightButton(id, button));
    } catch (e) {
      throw this.platform.communicationError(e, `[${this.accessory.displayName}] Sending light button "${button}"`);
    }
    this.service.updateCharacteristic(this.platform.Characteristic.On, this.isOn());
  }
}
