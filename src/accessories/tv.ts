import type { PlatformAccessory, Service } from 'homebridge';

import type { Appliance, Button, TVState } from '../api.js';
import type { NatureRemoPlatform, StateHandler } from '../platform.js';
import { afterAnswer, ensureService, pruneServices, setAccessoryInfo } from './common.js';

/** HomeKit RemoteKey → candidate Nature TV button names (the first one present on the remote is used). */
const REMOTE_KEYS: Record<number, string[]> = {
  4: ['up'], // ARROW_UP
  5: ['down'], // ARROW_DOWN
  6: ['left'], // ARROW_LEFT
  7: ['right'], // ARROW_RIGHT
  8: ['ok', 'select', 'enter'], // SELECT
  9: ['back', 'return'], // BACK
  10: ['exit', 'back', 'return'], // EXIT
  // 11: PLAY_PAUSE is handled separately (toggles between 'play' and 'pause').
  15: ['info', 'display', 'menu'], // INFORMATION
  0: ['rewind', 'fast-rewind', 'rewind-10-sec'], // REWIND
  1: ['forward', 'fast-forward', 'forward-30-sec'], // FAST_FORWARD
  2: ['next', 'ch-up'], // NEXT_TRACK
  3: ['prev', 'previous', 'ch-down'], // PREVIOUS_TRACK
};

const PLAY_PAUSE = 11;

/** TVState.input values that do not match the input button name directly (e.g. 't' for terrestrial). */
const INPUT_ALIASES: Record<string, string> = {
  t: 'input-terrestrial',
};

/** Japanese names for well-known input buttons, used when the input source is first created. */
const INPUT_LABELS: Record<string, string> = {
  'input-terrestrial': '地デジ',
  'input-bs': 'BS',
  'input-cs': 'CS',
};

const isInput = (b: Button) => b.name.startsWith('input');
const inputKey = (buttons: Button[]) => buttons.filter(isInput).map((b) => b.name).join(',');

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
  /** Whether 'play' was sent last; PLAY_PAUSE alternates when the remote has separate play / pause buttons. */
  private playing = false;
  private lastIdentifier = 1;
  private readonly applianceId: string;

  constructor(
    private readonly platform: NatureRemoPlatform,
    private readonly accessory: PlatformAccessory,
    appliance: Appliance,
  ) {
    const { Characteristic: C, Service: S } = platform;
    this.applianceId = appliance.id;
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
      .onSet((v) => this.platform.respondInTime(this.setActive(v === C.Active.ACTIVE), () => this.pushActive()));

    this.tv.getCharacteristic(C.RemoteKey).onSet((v) => this.platform.respondInTime(this.pressRemoteKey(v as number)));

    this.tv.getCharacteristic(C.ActiveIdentifier)
      .onGet(() => this.activeIdentifier())
      .onSet((v) => this.platform.respondInTime(
        this.selectInput(v as number),
        () => this.tv.updateCharacteristic(C.ActiveIdentifier, this.activeIdentifier()),
      ));

    this.speaker = ensureService(platform, accessory, S.TelevisionSpeaker, `${appliance.nickname} Speaker`);
    this.speaker
      .setCharacteristic(C.Active, C.Active.ACTIVE)
      .setCharacteristic(C.VolumeControlType, C.VolumeControlType.RELATIVE);
    this.speaker.getCharacteristic(C.VolumeSelector).onSet((v) => this.platform.respondInTime(
      this.press(v === C.VolumeSelector.INCREMENT ? ['vol-up'] : ['vol-down']),
    ));
    this.speaker.getCharacteristic(C.Mute)
      .onGet(() => false)
      .onSet(() => {
        // Mute is a toggle on IR remotes and its state is unknown; always report unmuted.
        const answer = this.platform.respondInTime(this.press(['mute']));
        afterAnswer(answer, 500, () => this.speaker.updateCharacteristic(C.Mute, false));
        return answer;
      });
    this.tv.addLinkedService(this.speaker);

    this.setupInputs();
  }

  private async setActive(on: boolean): Promise<void> {
    if (on === this.isActive()) {
      return;
    }
    if (!await this.press(on ? ['power-on', 'power'] : ['power-off', 'power'], 'warn')) {
      // Nothing was sent; keep showing the previous state.
      setTimeout(() => this.pushActive(), 300);
      return;
    }
    this.accessory.context.tvActive = on;
    // Homebridge only writes the accessory cache on a clean shutdown; persist now so the state survives a crash.
    this.platform.api.updatePlatformAccessories([this.accessory]);
  }

  private pushActive(): void {
    const C = this.platform.Characteristic;
    this.tv.updateCharacteristic(C.Active, this.isActive() ? C.Active.ACTIVE : C.Active.INACTIVE);
  }

  private async pressRemoteKey(key: number): Promise<void> {
    if (key === PLAY_PAUSE) {
      await this.press(this.playing ? ['pause', 'play'] : ['play', 'pause']);
      this.playing = !this.playing;
      return;
    }
    const candidates = REMOTE_KEYS[key];
    if (candidates) {
      await this.press(candidates);
    }
  }

  private async selectInput(identifier: number): Promise<void> {
    const input = this.inputs[identifier - 1];
    if (input && await this.press([input.name])) {
      this.lastIdentifier = identifier;
    }
  }

  update(appliance: Appliance): void {
    this.buttons = appliance.tv?.buttons ?? this.buttons;
    // Input buttons can be added or removed in the Nature app.
    if (inputKey(this.buttons) !== inputKey(this.inputs)) {
      this.setupInputs();
    }
    this.state = appliance.tv?.state ?? this.state;
    this.tv.updateCharacteristic(this.platform.Characteristic.ActiveIdentifier, this.activeIdentifier());
  }

  private isActive(): boolean {
    return this.accessory.context.tvActive === true;
  }

  private setupInputs(): void {
    const { Characteristic: C, Service: S } = this.platform;
    this.inputs = this.buttons.filter(isInput);
    const keep = new Set(this.inputs.map((b) => `input:${b.name}`));
    pruneServices(this.accessory, S.InputSource, keep);

    this.inputs.forEach((button, i) => {
      const label = INPUT_LABELS[button.name] ?? (button.label || button.name);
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
    if (input) {
      const names = [input, `input-${input}`, INPUT_ALIASES[input]];
      const idx = this.inputs.findIndex((b) => names.includes(b.name));
      if (idx >= 0) {
        this.lastIdentifier = idx + 1;
      }
    }
    // Keep the last known input rather than jumping to the first one when the state is unknown.
    return this.lastIdentifier;
  }

  /** Send the first of `candidates` this remote has. Returns false when it has none of them. */
  private async press(candidates: string[], level: 'debug' | 'warn' = 'debug'): Promise<boolean> {
    const names = new Set(this.buttons.map((b) => b.name));
    const button = candidates.find((c) => names.has(c));
    if (!button) {
      this.platform.log[level](`[${this.accessory.displayName}] None of the buttons [${candidates.join(', ')}] exist on this remote.`);
      return false;
    }
    try {
      const id = this.applianceId;
      this.state = await this.platform.command(id, () => this.platform.client!.sendTvButton(id, button));
    } catch (e) {
      throw this.platform.communicationError(e, `[${this.accessory.displayName}] Sending TV button "${button}"`);
    }
    return true;
  }
}
