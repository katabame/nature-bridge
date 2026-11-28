import type { PlatformAccessory } from 'homebridge';

import type { Appliance, Signal } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { ensureService, pruneServices, setAccessoryInfo } from './common.js';

const RESET_MS = 1000;

/**
 * Learned IR appliance (type 'IR'): one momentary Switch per registered signal.
 * Turning a switch on sends the signal, then the switch turns itself off.
 */
export class SignalsAccessory implements StateHandler<Appliance> {
  private signalIds = '';

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    appliance: Appliance,
  ) {
    setAccessoryInfo(platform, accessory, {
      model: appliance.model?.name || 'IR Appliance',
      serial: appliance.id,
    });
    this.sync(appliance.signals ?? []);
  }

  update(appliance: Appliance): void {
    this.sync(appliance.signals ?? []);
  }

  private sync(signals: Signal[]): void {
    const ids = signals.map((s) => `${s.id}:${s.name}`).join(',');
    if (ids === this.signalIds) {
      return;
    }
    this.signalIds = ids;

    const { Characteristic: C, Service: S } = this.platform;
    pruneServices(this.accessory, S.Switch, new Set(signals.map((s) => s.id)));

    for (const signal of signals) {
      const name = signals.length === 1 ? this.accessory.displayName : `${this.accessory.displayName} ${signal.name}`;
      const service = ensureService(this.platform, this.accessory, S.Switch, name, signal.id);
      const on = service.getCharacteristic(C.On);
      on.removeOnSet();
      on.onGet(() => false).onSet(async (value) => {
        if (!value) {
          return;
        }
        try {
          this.platform.log.info(`[${this.accessory.displayName}] Sending signal "${signal.name}"`);
          await this.platform.client!.sendSignal(signal.id);
        } catch (e) {
          throw this.platform.communicationError(e, `[${this.accessory.displayName}] Sending signal "${signal.name}"`);
        } finally {
          setTimeout(() => service.updateCharacteristic(C.On, false), RESET_MS);
        }
      });
    }
  }
}
