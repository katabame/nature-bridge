import { readFileSync, readdirSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DEFAULT_MOTION_TIMEOUT_SEC } from '../src/accessories/remoSensor.js';
import { DEFAULT_REFRESH_SEC, MIN_REFRESH_SEC } from '../src/platform.js';

interface Property { type: string; default?: unknown; minimum?: number }
type LayoutItem = string | { key?: string; type?: string; items?: LayoutItem[] };

const schema = JSON.parse(readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8')) as {
  pluginAlias: string;
  schema: { required: string[]; properties: Record<string, Property> };
  layout: LayoutItem[];
};
const properties = schema.schema.properties;

function layoutKeys(items: LayoutItem[]): string[] {
  return items.flatMap((item) => {
    if (typeof item === 'string') {
      return [item];
    }
    return [...(item.key ? [item.key] : []), ...layoutKeys(item.items ?? [])];
  });
}

/** Every `config.<key>` the plugin reads. */
function configKeysUsedInSource(): string[] {
  const dir = new URL('../src/', import.meta.url);
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  const keys = new Set<string>();
  for (const file of files) {
    const source = readFileSync(new URL(file, dir), 'utf8');
    for (const match of source.matchAll(/(?<![/\w])config\??\.([a-zA-Z]+)\b/g)) {
      keys.add(match[1]);
    }
  }
  keys.delete('json'); // "config.json" in comments / messages (imports like './config.js' are skipped by the regex)
  return [...keys].sort();
}

describe('config.schema.json', () => {
  it('declares every option the plugin reads', () => {
    expect(Object.keys(properties)).toEqual(expect.arrayContaining(configKeysUsedInSource()));
  });

  it('shows every option in the layout exactly once', () => {
    expect(layoutKeys(schema.layout).sort()).toEqual(Object.keys(properties).sort());
  });

  it('masks the access token', () => {
    expect(schema.layout).toContainEqual({ key: 'accessToken', type: 'password' });
    expect(schema.schema.required).toContain('accessToken');
  });

  it('matches the defaults used in code', () => {
    expect(properties.refreshInterval).toMatchObject({ default: DEFAULT_REFRESH_SEC, minimum: MIN_REFRESH_SEC });
    expect(properties.motionTimeout.default).toBe(DEFAULT_MOTION_TIMEOUT_SEC);
    // Boolean options: `?? true` in code for these, falsy otherwise.
    expect(properties.exposeSensors.default).toBe(true);
    expect(properties.exposeSignals.default).toBe(true);
    expect(properties.exposeAirconModeSwitches.default).toBe(true);
    expect(properties.smartMeterLightSensor.default).toBe(false);
  });

  it('uses the registered platform name', async () => {
    const { PLATFORM_NAME } = await import('../src/settings.js');
    expect(schema.pluginAlias).toBe(PLATFORM_NAME);
  });
});
