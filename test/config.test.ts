import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { BOOLEAN_KEYS, LIST_KEYS, normalizeConfig } from '../src/config.js';

const base = { platform: 'NatureBridge', accessToken: 't' };

function run(config: Record<string, unknown>) {
  const warnings: string[] = [];
  const result = normalizeConfig({ ...base, ...config }, { warn: (...args: unknown[]) => warnings.push(args.join(' ')) });
  return { result, warnings };
}

describe('normalizeConfig', () => {
  it('keeps valid values untouched', () => {
    const config = { exposeSensors: false, exclude: ['a', 'b'], motionTimeout: 60, refreshInterval: 90 };
    const { result, warnings } = run(config);
    expect(result).toEqual({ ...base, ...config });
    expect(warnings).toEqual([]);
  });

  it('turns a single string into a one-item list instead of matching substrings', () => {
    const { result } = run({ exclude: 'エアコン', irPlainSwitches: '  ' });
    expect(result.exclude).toEqual(['エアコン']);
    expect(result.irPlainSwitches).toEqual([]);
  });

  it('drops non-string and blank list items', () => {
    expect(run({ exclude: ['a', 1, null, ' ', ' b '] }).result.exclude).toEqual(['a', 'b']);
  });

  it('accepts "true" / "false" strings and drops other non-booleans', () => {
    const { result, warnings } = run({ exposeSensors: 'false', exposeSignals: 'true', smartMeterLightSensor: 'yes' });
    expect(result.exposeSensors).toBe(false);
    expect(result.exposeSignals).toBe(true);
    expect(result).not.toHaveProperty('smartMeterLightSensor');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('smartMeterLightSensor');
  });

  it('parses numeric strings and drops invalid numbers', () => {
    expect(run({ motionTimeout: '90' }).result.motionTimeout).toBe(90);
    for (const bad of ['abc', '', -5, 0, {}]) {
      const { result, warnings } = run({ motionTimeout: bad });
      expect(result, JSON.stringify(bad)).not.toHaveProperty('motionTimeout');
      expect(warnings).toHaveLength(1);
    }
  });

  it('does not modify the original config', () => {
    const config = { ...base, exclude: 'x' };
    normalizeConfig(config, { warn: () => undefined });
    expect(config.exclude).toBe('x');
  });
});

describe('normalizeConfig covers config.schema.json', () => {
  const properties = (JSON.parse(readFileSync(new URL('../config.schema.json', import.meta.url), 'utf8')) as {
    schema: { properties: Record<string, { type: string }> };
  }).schema.properties;
  const keysOfType = (type: string) => Object.keys(properties).filter((k) => properties[k].type === type).sort();

  it('normalizes every boolean and list option', () => {
    expect([...BOOLEAN_KEYS].sort()).toEqual(keysOfType('boolean'));
    expect([...LIST_KEYS].sort()).toEqual(keysOfType('array'));
  });
});
