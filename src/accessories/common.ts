import type { PlatformAccessory, Service, WithUUID } from 'homebridge';

import type { NatureRemoPlatform } from '../platform.js';
import { MANUFACTURER } from '../settings.js';

/** A concrete HAP service class such as `Service.Lightbulb`. */
export type ServiceType = WithUUID<new (displayName?: string, subtype?: string) => Service>;

export function setAccessoryInfo(
  platform: NatureRemoPlatform,
  accessory: PlatformAccessory,
  info: { model: string; serial: string; firmware?: string; manufacturer?: string },
): void {
  const { Characteristic: C, Service: S } = platform;
  const service = accessory.getService(S.AccessoryInformation)!;
  service
    .setCharacteristic(C.Manufacturer, atLeast2(info.manufacturer, MANUFACTURER))
    .setCharacteristic(C.Model, atLeast2(info.model, 'Unknown'))
    .setCharacteristic(C.SerialNumber, atLeast2(info.serial, accessory.UUID));
  if (info.firmware) {
    // Nature reports e.g. "Remo/1.10.0"; HomeKit expects x.y.z.
    const m = /(\d+\.\d+\.\d+)/.exec(info.firmware);
    if (m) {
      service.setCharacteristic(C.FirmwareRevision, m[1]);
    }
  }
}

/**
 * Run `fn` `delayMs` after `answer` (the promise returned to HomeKit) settles. Used to reset momentary controls:
 * HAP stores the written value when the write is answered, so a reset scheduled earlier would be overwritten.
 */
export function afterAnswer(answer: Promise<unknown>, delayMs: number, fn: () => void): void {
  answer.then(
    () => setTimeout(fn, delayMs),
    () => setTimeout(fn, delayMs),
  );
}

/** HomeKit rejects accessory information strings shorter than 2 characters. */
function atLeast2(value: string | undefined, fallback: string): string {
  return value && value.length >= 2 ? value : fallback;
}

/** Get or add a (optionally sub-typed) service, keeping its configured name in sync. */
export function ensureService(
  platform: NatureRemoPlatform,
  accessory: PlatformAccessory,
  type: ServiceType,
  name: string,
  subtype?: string,
): Service {
  const C = platform.Characteristic;
  const existing = findService(accessory, type, subtype);
  const service = existing ?? accessory.addService(new type(name, subtype));
  service.setCharacteristic(C.Name, name);
  if (subtype && !existing) {
    // iOS 16+ shows ConfiguredName for secondary services. Set only on creation so user renames survive restarts.
    if (!service.testCharacteristic(C.ConfiguredName)) {
      service.addOptionalCharacteristic(C.ConfiguredName);
    }
    service.setCharacteristic(C.ConfiguredName, name);
  }
  return service;
}

/** Find a service by type; without `subtype`, the one with no subtype (or the only one) is returned. */
export function findService(accessory: PlatformAccessory, type: ServiceType, subtype?: string): Service | undefined {
  const matches = accessory.services.filter((s) => s.UUID === type.UUID);
  if (subtype !== undefined) {
    return matches.find((s) => s.subtype === subtype);
  }
  return matches.find((s) => !s.subtype) ?? (matches.length === 1 ? matches[0] : undefined);
}

/** Remove services of `type` whose subtype is not in `keep` (e.g. deleted IR signals). */
export function pruneServices(accessory: PlatformAccessory, type: ServiceType, keep: Set<string>): void {
  for (const service of [...accessory.services]) {
    if (service.UUID === type.UUID && service.subtype && !keep.has(service.subtype)) {
      accessory.removeService(service);
    }
  }
}
