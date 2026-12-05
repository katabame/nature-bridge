import type { PlatformAccessory, Service } from 'homebridge';

import type { Appliance, Signal } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { afterAnswer, ensureService, findService, pruneServices, setAccessoryInfo } from './common.js';

const RESET_MS = 1000;

/** Signal names (normalized) recognized as "turn on" / "turn off". */
const ON_NAMES = ['on', 'オン', '点灯', 'つける'];
const OFF_NAMES = ['off', 'オフ', '消灯', 'けす', '消す'];

const normalize = (name: string) => name.trim().toLowerCase();

/** Find exactly one "on" and one "off" signal; ambiguous or missing pairs return undefined. */
export function findOnOffPair(signals: Signal[]): { on: Signal; off: Signal } | undefined {
  const ons = signals.filter((s) => ON_NAMES.includes(normalize(s.name)));
  const offs = signals.filter((s) => OFF_NAMES.includes(normalize(s.name)));
  return ons.length === 1 && offs.length === 1 ? { on: ons[0], off: offs[0] } : undefined;
}

/**
 * Learned IR appliance (type 'IR').
 *
 * - When it has both an "on" and an "off" signal, they are combined into one Lightbulb whose state is
 *   remembered from the last signal sent (IR gives no feedback). This can be disabled per appliance with
 *   the `irPlainSwitches` option.
 * - Every other signal is a momentary Switch: turning it on sends the signal, then it turns itself off.
 */
export class SignalsAccessory implements StateHandler<Appliance> {
  private signalIds = '';
  private light?: Service;

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly appliance: Appliance,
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

  private get combineOnOff(): boolean {
    const plain = this.platform.config.irPlainSwitches ?? [];
    return !plain.includes(this.appliance.id) && !plain.includes(this.appliance.nickname);
  }

  private sync(signals: Signal[]): void {
    const ids = signals.map((s) => `${s.id}:${s.name}`).join(',');
    if (ids === this.signalIds) {
      return;
    }
    this.signalIds = ids;

    const { Service: S } = this.platform;
    const pair = this.combineOnOff ? findOnOffPair(signals) : undefined;
    const momentary = pair ? signals.filter((s) => s !== pair.on && s !== pair.off) : signals;

    this.syncLight(pair);
    pruneServices(this.accessory, S.Switch, new Set(momentary.map((s) => s.id)));
    for (const signal of momentary) {
      // A lone switch takes the appliance name, unless the light already uses it.
      const name = momentary.length === 1 && !pair ? this.accessory.displayName : `${this.accessory.displayName} ${signal.name}`;
      this.setupMomentarySwitch(signal, name);
    }
  }

  private syncLight(pair: { on: Signal; off: Signal } | undefined): void {
    const { Characteristic: C, Service: S } = this.platform;
    if (!pair) {
      const existing = findService(this.accessory, S.Lightbulb);
      if (existing) {
        this.accessory.removeService(existing);
      }
      this.light = undefined;
      return;
    }
    this.light = ensureService(this.platform, this.accessory, S.Lightbulb, this.accessory.displayName);
    this.light.setPrimaryService(true);
    const on = this.light.getCharacteristic(C.On);
    on.removeOnSet();
    const light = this.light;
    on.onGet(() => this.isOn()).onSet((value) => this.platform.respondInTime((async () => {
      const turnOn = value === true;
      // Always send, even if the remembered state already matches: it may be wrong after manual operation.
      await this.send(turnOn ? pair.on : pair.off);
      this.accessory.context.irOn = turnOn;
      this.platform.api.updatePlatformAccessories([this.accessory]);
    })(), () => light.updateCharacteristic(C.On, this.isOn())));
    this.light.updateCharacteristic(C.On, this.isOn());
  }

  private isOn(): boolean {
    return this.accessory.context.irOn === true;
  }

  private setupMomentarySwitch(signal: Signal, name: string): void {
    const { Characteristic: C, Service: S } = this.platform;
    const service = ensureService(this.platform, this.accessory, S.Switch, name, signal.id);
    const on = service.getCharacteristic(C.On);
    on.removeOnSet();
    on.onGet(() => false).onSet((value) => {
      if (!value) {
        return;
      }
      const answer = this.platform.respondInTime(this.send(signal));
      afterAnswer(answer, RESET_MS, () => service.updateCharacteristic(C.On, false));
      return answer;
    });
  }

  private async send(signal: Signal): Promise<void> {
    const label = `[${this.accessory.displayName}] Sending signal "${signal.name}"`;
    this.platform.log.info(label);
    try {
      await this.platform.client!.sendSignal(signal.id);
    } catch (e) {
      throw this.platform.communicationError(e, label);
    }
  }
}
