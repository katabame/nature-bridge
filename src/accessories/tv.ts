import type { PlatformAccessory, Service } from 'homebridge';

import type { Appliance, Button, TVState } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { ensureService, pruneServices, setAccessoryInfo } from './common.js';

/** HomeKit RemoteKey → candidate Nature TV button names (the first one present on the remote is used). */
const REMOTE_KEYS: Record<number, string[]> = {
  4: ['up'], // ARROW_UP
  5: ['down'], // ARROW_DOWN
  6: ['left'], // ARROW_LEFT
  7: ['right'], // ARROW_RIGHT
  8: ['ok', 'select', 'enter'], // SELECT
  9: ['back', 'return'], // BACK
  10: ['exit', 'back', 'return'], // EXIT
  11: ['play', 'pause'], // PLAY_PAUSE
  15: ['info', 'display', 'menu'], // INFORMATION
  0: ['rewind'], // REWIND
  1: ['forward', 'fast-forward'], // FAST_FORWARD
  2: ['next', 'ch-up'], // NEXT_TRACK
  3: ['prev', 'previous', 'ch-down'], // PREVIOUS_TRACK
};

/**
 * TV (type 'TV') as a Television with input sources and a speaker.
 * The Cloud API does not report TV power, so the last known state is remembered locally.
 */
export class TvAccessory implements StateHandler<Appliance> {
  private readonly tv: Service;
  private readonly speaker: Service;
  private buttons: Button[];
  private state?: TVState | null;
  private inputs: Button[] = [];

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    appliance: Appliance,
  ) {
    const { Characteristic: C, Service: S } = platform;
    this.buttons = appliance.tv?.buttons ?? [];
    this.state = appliance.tv?.state;
    accessory.category = platform.api.hap.Categories.TELEVISION;

    setAccessoryInfo(platform, accessory, {
      manufacturer: appliance.model?.manufacturer,
      model: appliance.model?.name || appliance.model?.remote_name || 'TV',
      serial: appliance.id,
    });

    this.tv = ensureService(platform, accessory, S.Television, appliance.nickname);
    if (!accessory.context.tvConfiguredName) {
      this.tv.setCharacteristic(C.ConfiguredName, appliance.nickname);
      accessory.context.tvConfiguredName = true;
    }
    this.tv.setCharacteristic(C.SleepDiscoveryMode, C.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);

    this.tv.getCharacteristic(C.Active)
      .onGet(() => (this.isActive() ? C.Active.ACTIVE : C.Active.INACTIVE))
      .onSet(async (v) => {
        const on = v === C.Active.ACTIVE;
        if (on === this.isActive()) {
          return;
        }
        await this.press(on ? ['power-on', 'power'] : ['power-off', 'power']);
        this.accessory.context.tvActive = on;
      });

    this.tv.getCharacteristic(C.RemoteKey).onSet(async (v) => {
      const candidates = REMOTE_KEYS[v as number];
      if (candidates) {
        await this.press(candidates);
      }
    });

    this.tv.getCharacteristic(C.ActiveIdentifier)
      .onGet(() => this.activeIdentifier())
      .onSet(async (v) => {
        const input = this.inputs[(v as number) - 1];
        if (input) {
          await this.press([input.name]);
        }
      });

    this.speaker = ensureService(platform, accessory, S.TelevisionSpeaker, `${appliance.nickname} Speaker`);
    this.speaker
      .setCharacteristic(C.Active, C.Active.ACTIVE)
      .setCharacteristic(C.VolumeControlType, C.VolumeControlType.RELATIVE);
    this.speaker.getCharacteristic(C.VolumeSelector).onSet(async (v) => {
      await this.press(v === C.VolumeSelector.INCREMENT ? ['vol-up'] : ['vol-down']);
    });
    this.speaker.getCharacteristic(C.Mute)
      .onGet(() => false)
      .onSet(async () => {
        await this.press(['mute']);
        // Mute is a toggle on IR remotes and its state is unknown; always report unmuted.
        setTimeout(() => this.speaker.updateCharacteristic(C.Mute, false), 500);
      });
    this.tv.addLinkedService(this.speaker);

    this.setupInputs();
  }

  update(appliance: Appliance): void {
    this.buttons = appliance.tv?.buttons ?? this.buttons;
    this.state = appliance.tv?.state ?? this.state;
    this.tv.updateCharacteristic(this.platform.Characteristic.ActiveIdentifier, this.activeIdentifier());
  }

  private isActive(): boolean {
    return this.accessory.context.tvActive === true;
  }

  private setupInputs(): void {
    const { Characteristic: C, Service: S } = this.platform;
    this.inputs = this.buttons.filter((b) => b.name.startsWith('input'));
    const keep = new Set(this.inputs.map((b) => `input:${b.name}`));
    pruneServices(this.accessory, S.InputSource, keep);

    this.inputs.forEach((button, i) => {
      const label = button.label || button.name;
      const input = ensureService(this.platform, this.accessory, S.InputSource, label, `input:${button.name}`);
      input
        .setCharacteristic(C.Identifier, i + 1)
        .setCharacteristic(C.IsConfigured, C.IsConfigured.CONFIGURED)
        .setCharacteristic(C.InputSourceType, C.InputSourceType.TUNER)
        .setCharacteristic(C.CurrentVisibilityState, C.CurrentVisibilityState.SHOWN);
      this.tv.addLinkedService(input);
    });
  }

  private activeIdentifier(): number {
    const input = this.state?.input;
    const idx = input ? this.inputs.findIndex((b) => b.name === input || b.name === `input-${input}`) : -1;
    return idx >= 0 ? idx + 1 : 1;
  }

  private async press(candidates: string[]): Promise<void> {
    const names = new Set(this.buttons.map((b) => b.name));
    const button = candidates.find((c) => names.has(c));
    if (!button) {
      this.platform.log.debug(`[${this.accessory.displayName}] None of the buttons [${candidates.join(', ')}] exist on this remote.`);
      return;
    }
    try {
      const id: string = this.accessory.context.appliance.id;
      this.state = await this.platform.command(id, () => this.platform.client!.sendTvButton(id, button));
    } catch (e) {
      throw this.platform.communicationError(e, `[${this.accessory.displayName}] Sending TV button "${button}"`);
    }
  }
}
