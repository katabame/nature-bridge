/**
 * Pure mapping logic between Nature Remo air conditioner settings and HomeKit HeaterCooler values.
 *
 * Nature operation modes: 'cool' | 'warm' | 'dry' | 'blow' | 'auto' (availability depends on the model;
 * see `aircon.range.modes`). Temperatures and air volumes are strings, and the accepted values depend on the mode.
 */
import type { AirCon, AirConSettings } from '../api.js';

/** HomeKit TargetHeaterCoolerState values. */
export const TargetState = { AUTO: 0, HEAT: 1, COOL: 2 } as const;
/** HomeKit CurrentHeaterCoolerState values. */
export const CurrentState = { INACTIVE: 0, IDLE: 1, HEATING: 2, COOLING: 3 } as const;

export const MODE_TO_TARGET: Record<string, number> = {
  auto: TargetState.AUTO,
  warm: TargetState.HEAT,
  cool: TargetState.COOL,
};
export const TARGET_TO_MODE: Record<number, string> = {
  [TargetState.AUTO]: 'auto',
  [TargetState.HEAT]: 'warm',
  [TargetState.COOL]: 'cool',
};
/** Modes that HeaterCooler cannot express; exposed as extra switches. */
export const EXTRA_MODES = ['dry', 'blow'] as const;

export function isPoweredOn(settings: AirConSettings): boolean {
  return settings.button !== 'power-off';
}

export function availableModes(aircon: AirCon): string[] {
  return Object.keys(aircon.range.modes ?? {});
}

/** Valid TargetHeaterCoolerState values for this model, sorted. */
export function validTargetStates(aircon: AirCon): number[] {
  return availableModes(aircon)
    .filter((m) => m in MODE_TO_TARGET)
    .map((m) => MODE_TO_TARGET[m])
    .sort((a, b) => a - b);
}

export function currentState(settings: AirConSettings): number {
  if (!isPoweredOn(settings)) {
    return CurrentState.INACTIVE;
  }
  switch (settings.mode) {
    case 'cool':
    case 'dry':
      return CurrentState.COOLING;
    case 'warm':
      return CurrentState.HEATING;
    default:
      return CurrentState.IDLE;
  }
}

/** Numeric temperatures for a mode. Relative values (e.g. '-2'..'2' used by some 'auto' modes) are excluded. */
export function absoluteTemps(aircon: AirCon, mode: string): number[] {
  const temps = aircon.range.modes?.[mode]?.temp ?? [];
  const nums = temps.filter((t) => t !== '').map(Number).filter(Number.isFinite);
  if (nums.length === 0) {
    return [];
  }
  // Treat small ranges centered on zero as relative offsets rather than absolute temperatures.
  if (Math.max(...nums.map(Math.abs)) <= 5) {
    return [];
  }
  return nums.sort((a, b) => a - b);
}

export function isFahrenheit(aircon: AirCon, settings?: AirConSettings): boolean {
  return (settings?.temp_unit || aircon.tempUnit) === 'f';
}

export const toCelsius = (v: number, f: boolean): number => (f ? Math.round(((v - 32) * 5) / 9 * 10) / 10 : v);
export const fromCelsius = (v: number, f: boolean): number => (f ? (v * 9) / 5 + 32 : v);

/** Pick the accepted temperature string closest to `celsius` for the given mode. */
export function snapTemperature(aircon: AirCon, mode: string, celsius: number, fahrenheit: boolean): string | undefined {
  const temps = aircon.range.modes?.[mode]?.temp ?? [];
  const target = fromCelsius(celsius, fahrenheit);
  let best: string | undefined;
  let bestDiff = Infinity;
  for (const t of temps) {
    const n = Number(t);
    if (t === '' || !Number.isFinite(n)) {
      continue;
    }
    const diff = Math.abs(n - target);
    if (diff < bestDiff) {
      best = t;
      bestDiff = diff;
    }
  }
  return best;
}

export interface TempProps {
  minValue: number;
  maxValue: number;
  minStep: number;
}

/** Characteristic props (Celsius) for a threshold temperature of a mode. */
export function temperatureProps(aircon: AirCon, mode: string): TempProps | undefined {
  const temps = absoluteTemps(aircon, mode);
  if (temps.length === 0) {
    return undefined;
  }
  const f = isFahrenheit(aircon);
  const min = toCelsius(temps[0], f);
  const max = toCelsius(temps[temps.length - 1], f);
  const step = temps.some((t) => !Number.isInteger(t)) ? 0.5 : 1;
  return {
    minValue: Math.floor(min),
    maxValue: Math.ceil(max) === Math.floor(min) ? Math.floor(min) + 1 : Math.ceil(max),
    minStep: f ? 0.1 : step,
  };
}

/**
 * Air volume steps for a mode, ordered for a 0-100% RotationSpeed slider:
 * numeric levels ascending, then 'auto' (if present) at 100%.
 */
export function volumeSteps(aircon: AirCon, mode: string): string[] {
  const vols = aircon.range.modes?.[mode]?.vol ?? [];
  // [""] means the mode has no selectable air volume (e.g. 'dry' on many models): nothing to adjust.
  if (vols.every((v) => v === '')) {
    return [];
  }
  const numeric = vols.filter((v) => v !== 'auto' && v !== '' && Number.isFinite(Number(v))).sort((a, b) => Number(a) - Number(b));
  const others = vols.filter((v) => v !== 'auto' && v !== '' && !Number.isFinite(Number(v)));
  const hasAuto = vols.includes('auto') || vols.includes('');
  return [...numeric, ...others, ...(hasAuto ? ['auto'] : [])];
}

export function volumeToSpeed(steps: string[], vol: string): number {
  if (steps.length === 0) {
    return 100; // not adjustable in this mode: shown as automatic
  }
  const v = vol === '' ? 'auto' : vol;
  const idx = steps.indexOf(v);
  if (idx < 0) {
    return 100;
  }
  return Math.round(((idx + 1) / steps.length) * 100);
}

export function speedToVolume(steps: string[], speed: number): string | undefined {
  if (steps.length === 0 || speed <= 0) {
    return undefined;
  }
  const idx = Math.min(steps.length - 1, Math.max(0, Math.round((speed / 100) * steps.length) - 1));
  return steps[idx];
}

export const SWING = 'swing';

/** Whether any mode of this model supports the 'swing' air direction. */
export function supportsSwing(aircon: AirCon): boolean {
  return availableModes(aircon).some((m) => (aircon.range.modes?.[m]?.dir ?? []).includes(SWING));
}

export function isSwinging(settings: AirConSettings): boolean {
  return settings.dir === SWING;
}

/**
 * Air direction to send for a swing on/off request in `mode`, or undefined when the mode has no swing.
 * Turning swing off prefers 'auto', then '' (automatic), then the first fixed direction.
 */
export function swingDirection(aircon: AirCon, mode: string, swing: boolean): string | undefined {
  const dirs = aircon.range.modes?.[mode]?.dir ?? [];
  if (!dirs.includes(SWING)) {
    return undefined;
  }
  if (swing) {
    return SWING;
  }
  if (dirs.includes('auto')) {
    return 'auto';
  }
  if (dirs.includes('')) {
    return '';
  }
  return dirs.find((d) => d !== SWING);
}

/** Pending HomeKit changes merged into a single aircon_settings request. */
export interface PendingChange {
  power?: boolean;
  mode?: string;
  /** Celsius */
  temperature?: number;
  speed?: number;
  swing?: boolean;
}

export interface AirconRequest {
  operation_mode?: string;
  temperature?: string;
  air_volume?: string;
  air_direction?: string;
  button?: string;
}

/**
 * Build the aircon_settings request for pending changes, or undefined when nothing needs to be sent.
 */
export function buildRequest(aircon: AirCon, settings: AirConSettings, change: PendingChange): AirconRequest | undefined {
  if (change.power === false) {
    return isPoweredOn(settings) ? { button: 'power-off' } : undefined;
  }

  const req: AirconRequest = {};
  const mode = change.mode ?? settings.mode;
  if (change.mode !== undefined && change.mode !== settings.mode) {
    req.operation_mode = change.mode;
  }
  if (change.temperature !== undefined) {
    const temp = snapTemperature(aircon, mode, change.temperature, isFahrenheit(aircon, settings));
    if (temp !== undefined && (temp !== settings.temp || req.operation_mode)) {
      req.temperature = temp;
    }
  }
  if (change.speed !== undefined) {
    const vol = speedToVolume(volumeSteps(aircon, mode), change.speed);
    if (vol !== undefined && vol !== (settings.vol || 'auto')) {
      req.air_volume = vol;
    }
  }
  if (change.swing !== undefined && change.swing !== isSwinging(settings)) {
    const dir = swingDirection(aircon, mode, change.swing);
    if (dir !== undefined) {
      req.air_direction = dir;
    }
  }

  const needsPowerOn = !isPoweredOn(settings) && (change.power === true || Object.keys(req).length > 0);
  if (needsPowerOn) {
    req.button = '';
  }
  // Changing settings while powered off would turn the unit on; only do so when asked to power on.
  if (!isPoweredOn(settings) && change.power !== true) {
    return undefined;
  }
  return Object.keys(req).length > 0 ? req : undefined;
}
