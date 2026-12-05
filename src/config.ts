import type { Logging, PlatformConfig } from 'homebridge';

export interface NatureBridgeConfig extends PlatformConfig {
  accessToken?: string;
  /** Polling interval in seconds. Two requests (devices + appliances) are made per poll. */
  refreshInterval?: number;
  /** Appliance / device IDs or nicknames to ignore. */
  exclude?: string[];
  exposeSensors?: boolean;
  exposeSignals?: boolean;
  /** IR appliances (IDs or nicknames) whose on/off signals stay as separate momentary switches. */
  irPlainSwitches?: string[];
  exposeAirconModeSwitches?: boolean;
  smartMeterLightSensor?: boolean;
  /** Seconds a motion event stays "detected". */
  motionTimeout?: number;
}

export const BOOLEAN_KEYS = ['exposeSensors', 'exposeSignals', 'exposeAirconModeSwitches', 'smartMeterLightSensor'] as const;
export const LIST_KEYS = ['exclude', 'irPlainSwitches'] as const;
export const POSITIVE_NUMBER_KEYS = ['motionTimeout'] as const;

/**
 * Fix up values with the wrong type, which a hand-edited config.json can easily contain
 * (the settings screen always writes the right types). Invalid values are dropped, so the defaults apply.
 *
 * - `"exclude": "エアコン"` would otherwise be matched with String#includes, i.e. as a substring.
 * - `"exposeSensors": "false"` would otherwise be truthy.
 */
export function normalizeConfig(config: PlatformConfig, log: Pick<Logging, 'warn'>): NatureBridgeConfig {
  const result: Record<string, unknown> = { ...config };
  const invalid = (key: string, expected: string) => {
    log.warn(`Ignoring "${key}": expected ${expected} but got ${JSON.stringify(config[key])}; using the default.`);
    delete result[key];
  };

  for (const key of BOOLEAN_KEYS) {
    const v: unknown = config[key];
    if (v === undefined || typeof v === 'boolean') {
      continue;
    }
    if (v === 'true' || v === 'false') {
      result[key] = v === 'true';
    } else {
      invalid(key, 'true or false');
    }
  }

  for (const key of LIST_KEYS) {
    const v: unknown = config[key];
    if (v === undefined || v === null) {
      delete result[key];
    } else if (typeof v === 'string') {
      result[key] = v.trim() ? [v.trim()] : [];
    } else if (Array.isArray(v)) {
      result[key] = v.filter((item): item is string => typeof item === 'string').map((s) => s.trim()).filter(Boolean);
    } else {
      invalid(key, 'a list of IDs or nicknames');
    }
  }

  for (const key of POSITIVE_NUMBER_KEYS) {
    const v: unknown = config[key];
    if (v === undefined) {
      continue;
    }
    const n = typeof v === 'number' || typeof v === 'string' ? Number(v) : NaN;
    if (Number.isFinite(n) && n > 0 && !(typeof v === 'string' && v.trim() === '')) {
      result[key] = n;
    } else {
      invalid(key, 'a positive number');
    }
  }

  return result as NatureBridgeConfig;
}
