/**
 * Minimal client for the Nature Remo Cloud API.
 *
 * Spec: https://swagger.nature.global/ (OpenAPI: https://swagger.nature.global/swagger.json)
 * Docs: https://developer.nature.global/
 *
 * - Auth: `Authorization: Bearer <token>` (issued at https://home.nature.global)
 * - Rate limit: 30 requests / 5 minutes per account. Exceeding it returns 429.
 *   X-Rate-Limit-Limit / X-Rate-Limit-Remaining / X-Rate-Limit-Reset (epoch seconds) headers are returned.
 * - Write endpoints take `application/x-www-form-urlencoded` bodies.
 */

export const API_BASE_URL = 'https://api.nature.global';
/** Clock differences below this are treated as none. */
export const CLOCK_TOLERANCE_MS = 5_000;

// ---------- Types (subset of the OpenAPI schemas) ----------

export interface SensorValue {
  val: number;
  created_at: string;
}

/** Keys: te = temperature, hu = humidity, il = illumination, mo = movement (val is always 1; created_at is updated on motion). */
export type NewestEvents = Partial<Record<'te' | 'hu' | 'il' | 'mo', SensorValue>>;

export interface Device {
  id: string;
  name: string;
  firmware_version: string;
  mac_address: string;
  serial_number: string;
  temperature_offset: number;
  humidity_offset: number;
  created_at: string;
  updated_at: string;
  newest_events?: NewestEvents | null;
  online?: boolean | null;
}

export interface Signal {
  id: string;
  name: string;
  image: string;
}

export interface Button {
  name: string;
  image: string;
  label: string;
}

export interface AirConRangeMode {
  temp: string[] | null;
  dir: string[] | null;
  dirh: string[] | null;
  vol: string[] | null;
}

export interface AirCon {
  range: {
    modes: Record<string, AirConRangeMode> | null;
    fixedButtons: string[] | null;
  };
  tempUnit: string;
}

export interface AirConSettings {
  temp: string;
  temp_unit: string;
  mode: string;
  vol: string;
  dir: string;
  dirh: string;
  /** 'power-off' when off, '' when on. */
  button: string;
  updated_at: string;
}

export interface LightState {
  brightness: string;
  power: string;
  last_button: string;
}

export interface TVState {
  input: string;
}

export interface ELProperty {
  name: string;
  epc: number;
  val: string;
  updated_at: string;
}

export interface Appliance {
  id: string;
  /** e.g. 'AC', 'TV', 'LIGHT', 'IR', 'EL_SMART_METER', ... */
  type: string;
  nickname: string;
  image: string;
  model?: { id?: string; manufacturer?: string; name?: string; remote_name?: string; country?: string } | null;
  device?: Device | null;
  signals: Signal[] | null;
  aircon?: AirCon | null;
  settings?: AirConSettings | null;
  light?: { buttons: Button[] | null; state?: LightState | null } | null;
  tv?: { buttons: Button[] | null; state?: TVState | null } | null;
  smart_meter?: { echonetlite_properties: ELProperty[] | null } | null;
}

export interface AirConParams {
  temperature?: string;
  temperature_unit?: string;
  operation_mode?: string;
  air_volume?: string;
  air_direction?: string;
  air_direction_h?: string;
  button?: string;
}

// ---------- Errors ----------

export class NatureApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = 'NatureApiError';
  }
}

export class RateLimitError extends NatureApiError {
  constructor(readonly resetAt: number) {
    super(`Rate limit exceeded; resets at ${new Date(resetAt).toISOString()}`, 429);
    this.name = 'RateLimitError';
  }
}

// ---------- Client ----------

export interface RateLimitInfo {
  limit?: number;
  remaining?: number;
  /** epoch milliseconds */
  resetAt?: number;
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface NatureClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: FetchLike;
  now?: () => number;
}

export class NatureClient {
  /** Rate-limit state. `resetAt` is in local time (corrected for {@link clockOffsetMs}). */
  readonly rateLimit: RateLimitInfo = {};
  /**
   * Server time minus local time (ms), from the `Date` response header; 0 while the clocks agree within
   * {@link CLOCK_TOLERANCE_MS}. A device without a real-time clock (e.g. a Raspberry Pi before NTP sync) can be off
   * by hours, which would otherwise block commands after a 429 or break motion timeouts.
   */
  clockOffsetMs = 0;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;

  constructor(
    private readonly token: string,
    options: NatureClientOptions = {},
  ) {
    this.baseUrl = (options.baseUrl ?? API_BASE_URL).replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  /** Convert a server timestamp (epoch ms) to local time. */
  toLocalTime(serverMs: number): number {
    return serverMs - this.clockOffsetMs;
  }

  /** True while the server told us the quota is exhausted. */
  isRateLimited(): boolean {
    const { remaining, resetAt } = this.rateLimit;
    return remaining !== undefined && remaining <= 0 && resetAt !== undefined && resetAt > this.now();
  }

  /** Requests left in the current rate-limit window, or undefined when unknown or the window has reset. */
  remainingQuota(): number | undefined {
    const { remaining, resetAt } = this.rateLimit;
    if (remaining === undefined || resetAt === undefined || resetAt <= this.now()) {
      return undefined;
    }
    return remaining;
  }

  getDevices(): Promise<Device[]> {
    return this.requestList<Device>('/1/devices');
  }

  getAppliances(): Promise<Appliance[]> {
    return this.requestList<Appliance>('/1/appliances');
  }

  /** GET a list, dropping entries without an ID so one odd entry cannot break discovery. */
  private async requestList<T extends { id: string }>(path: string): Promise<T[]> {
    const data = await this.request<unknown>('GET', path);
    if (!Array.isArray(data)) {
      throw new NatureApiError(`GET ${path} returned an unexpected response (not a list)`, 200, JSON.stringify(data).slice(0, 200));
    }
    return data.filter((item): item is T => typeof item === 'object' && item !== null && typeof (item as T).id === 'string');
  }

  updateAirconSettings(applianceId: string, params: AirConParams): Promise<AirConSettings> {
    return this.request<AirConSettings>('POST', `/1/appliances/${encodeURIComponent(applianceId)}/aircon_settings`, { ...params });
  }

  sendLightButton(applianceId: string, button: string): Promise<LightState> {
    return this.request<LightState>('POST', `/1/appliances/${encodeURIComponent(applianceId)}/light`, { button });
  }

  sendTvButton(applianceId: string, button: string): Promise<TVState> {
    return this.request<TVState>('POST', `/1/appliances/${encodeURIComponent(applianceId)}/tv`, { button });
  }

  sendSignal(signalId: string): Promise<unknown> {
    return this.request<unknown>('POST', `/1/signals/${encodeURIComponent(signalId)}/send`, {});
  }

  private async request<T>(method: 'GET' | 'POST', path: string, form?: Record<string, string | undefined>): Promise<T> {
    if (this.isRateLimited()) {
      throw new RateLimitError(this.rateLimit.resetAt!);
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      Accept: 'application/json',
    };
    let body: string | undefined;
    if (method === 'POST') {
      const params = new URLSearchParams();
      for (const [k, v] of Object.entries(form ?? {})) {
        if (v !== undefined) {
          params.append(k, v);
        }
      }
      body = params.toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    }

    const res = await this.fetchFn(this.baseUrl + path, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    this.updateClockOffset(res.headers);
    this.updateRateLimit(res.headers);

    if (res.status === 429) {
      const resetAt = this.rateLimit.resetAt ?? this.now() + 60_000;
      this.rateLimit.remaining = 0;
      this.rateLimit.resetAt = resetAt;
      throw new RateLimitError(resetAt);
    }
    const text = await res.text();
    if (!res.ok) {
      throw new NatureApiError(`${method} ${path} failed: HTTP ${res.status}`, res.status, text);
    }
    if (!text) {
      return {} as T;
    }
    try {
      return JSON.parse(text) as T;
    } catch {
      // e.g. an HTML page from a captive portal or proxy
      throw new NatureApiError(`${method} ${path} returned a response that is not JSON`, res.status, text.slice(0, 200));
    }
  }

  private updateClockOffset(headers: Headers): void {
    const server = Date.parse(headers.get('Date') ?? '');
    if (Number.isNaN(server)) {
      return;
    }
    // The header has 1-second resolution and the response takes a while; ignore small differences.
    const offset = server - this.now();
    this.clockOffsetMs = Math.abs(offset) < CLOCK_TOLERANCE_MS ? 0 : offset;
  }

  private updateRateLimit(headers: Headers): void {
    const num = (name: string): number | undefined => {
      const v = headers.get(name);
      if (v === null || v === '') {
        return undefined;
      }
      const n = Number(v);
      return Number.isFinite(n) ? n : undefined;
    };
    const limit = num('X-Rate-Limit-Limit');
    const remaining = num('X-Rate-Limit-Remaining');
    const reset = num('X-Rate-Limit-Reset');
    if (limit !== undefined) {
      this.rateLimit.limit = limit;
    }
    if (remaining !== undefined) {
      this.rateLimit.remaining = remaining;
    }
    if (reset !== undefined) {
      this.rateLimit.resetAt = this.toLocalTime(reset * 1000);
    }
  }
}

// ---------- Helpers ----------

/** EPC codes of the low-voltage smart electric energy meter class (ECHONET Lite). */
export const EPC = {
  COEFFICIENT: 0xd3,
  EFFECTIVE_DIGITS: 0xd7,
  NORMAL_DIRECTION_CUMULATIVE: 0xe0,
  CUMULATIVE_UNIT: 0xe1,
  REVERSE_DIRECTION_CUMULATIVE: 0xe3,
  MEASURED_INSTANTANEOUS: 0xe7,
} as const;

/** Unit (kWh) for EPC 0xE1 values. */
const CUMULATIVE_UNIT_KWH: Record<number, number> = {
  0x00: 1,
  0x01: 0.1,
  0x02: 0.01,
  0x03: 0.001,
  0x04: 0.0001,
  0x0a: 10,
  0x0b: 100,
  0x0c: 1000,
  0x0d: 10000,
};

export interface SmartMeterReading {
  /** Instantaneous power (W). Negative when selling power. */
  instantaneousW?: number;
  /** Normal direction (bought) cumulative energy (kWh). */
  normalCumulativeKWh?: number;
  /** Reverse direction (sold) cumulative energy (kWh). */
  reverseCumulativeKWh?: number;
}

/**
 * Compute smart meter values following
 * https://developer.nature.global/docs/how-to-calculate-energy-data-from-smart-meter-values/
 * cumulative kWh = value * coefficient * unit
 */
export function parseSmartMeter(props: ELProperty[] | null | undefined): SmartMeterReading {
  const byEpc = new Map<number, number>();
  for (const p of props ?? []) {
    const n = Number(p.val);
    if (p.val !== '' && Number.isFinite(n)) {
      byEpc.set(p.epc, n);
    }
  }
  const coefficient = byEpc.get(EPC.COEFFICIENT) ?? 1;
  const unitCode = byEpc.get(EPC.CUMULATIVE_UNIT);
  const unit = unitCode !== undefined ? CUMULATIVE_UNIT_KWH[unitCode] : undefined;

  const cumulative = (epc: number): number | undefined => {
    const v = byEpc.get(epc);
    if (v === undefined || unit === undefined) {
      return undefined;
    }
    return round(v * coefficient * unit, 4);
  };

  return {
    instantaneousW: byEpc.get(EPC.MEASURED_INSTANTANEOUS),
    normalCumulativeKWh: cumulative(EPC.NORMAL_DIRECTION_CUMULATIVE),
    reverseCumulativeKWh: cumulative(EPC.REVERSE_DIRECTION_CUMULATIVE),
  };
}

function round(v: number, digits: number): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
