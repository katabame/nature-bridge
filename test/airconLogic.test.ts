import { describe, expect, it } from 'vitest';

import type { AirCon, AirConSettings } from '../src/api.js';
import {
  CurrentState,
  TargetState,
  buildRequest,
  currentState,
  snapTemperature,
  speedToVolume,
  supportsSwing,
  swingDirection,
  temperatureProps,
  validTargetStates,
  volumeSteps,
  volumeToSpeed,
} from '../src/accessories/airconLogic.js';

const temps = (from: number, to: number, step = 1) => {
  const r: string[] = [];
  for (let t = from; t <= to; t += step) {
    r.push(String(t));
  }
  return r;
};
const vol = ['auto', '1', '2', '3', '4', '5'];

const aircon: AirCon = {
  tempUnit: 'c',
  range: {
    fixedButtons: ['power-off'],
    modes: {
      cool: { temp: temps(18, 32, 0.5), vol, dir: ['auto'], dirh: [] },
      warm: { temp: temps(14, 30), vol, dir: ['auto'], dirh: [] },
      dry: { temp: ['-2', '-1', '0', '1', '2'], vol: [], dir: [], dirh: [] },
      blow: { temp: [''], vol, dir: [], dirh: [] },
      auto: { temp: ['-2', '-1', '0', '1', '2'], vol, dir: [], dirh: [] },
    },
  },
};

const settings = (s: Partial<AirConSettings> = {}): AirConSettings => ({
  temp: '26', temp_unit: 'c', mode: 'cool', vol: 'auto', dir: 'auto', dirh: '', button: '', updated_at: '', ...s,
});

describe('mode mapping', () => {
  it('lists valid HeaterCooler targets', () => {
    expect(validTargetStates(aircon)).toEqual([TargetState.AUTO, TargetState.HEAT, TargetState.COOL]);
  });

  it('derives current state', () => {
    expect(currentState(settings({ button: 'power-off' }))).toBe(CurrentState.INACTIVE);
    expect(currentState(settings({ mode: 'cool' }))).toBe(CurrentState.COOLING);
    expect(currentState(settings({ mode: 'dry' }))).toBe(CurrentState.COOLING);
    expect(currentState(settings({ mode: 'warm' }))).toBe(CurrentState.HEATING);
    expect(currentState(settings({ mode: 'blow' }))).toBe(CurrentState.IDLE);
  });
});

describe('temperature', () => {
  it('builds props from absolute temps only', () => {
    expect(temperatureProps(aircon, 'cool')).toEqual({ minValue: 18, maxValue: 32, minStep: 0.5 });
    expect(temperatureProps(aircon, 'warm')).toEqual({ minValue: 14, maxValue: 30, minStep: 1 });
    expect(temperatureProps(aircon, 'auto')).toBeUndefined();
  });

  it('snaps to the closest accepted value', () => {
    expect(snapTemperature(aircon, 'cool', 25.3, false)).toBe('25.5');
    expect(snapTemperature(aircon, 'warm', 40, false)).toBe('30');
    expect(snapTemperature(aircon, 'blow', 20, false)).toBeUndefined();
  });

  it('converts Fahrenheit', () => {
    const f: AirCon = { tempUnit: 'f', range: { fixedButtons: [], modes: { cool: { temp: temps(64, 86), vol: [], dir: [], dirh: [] } } } };
    // Without conversion 25 would be read as 25°F and clamp to the minimum.
    expect(snapTemperature(f, 'cool', 25, false)).toBe('64');
    expect(snapTemperature(f, 'cool', 25, true)).toBe('77');
  });
});

describe('air volume', () => {
  const steps = volumeSteps(aircon, 'cool');
  it('orders numeric levels then auto', () => {
    expect(steps).toEqual(['1', '2', '3', '4', '5', 'auto']);
  });
  it('treats [""] as not adjustable', () => {
    const fixed: AirCon = { tempUnit: 'c', range: { fixedButtons: [], modes: { dry: { temp: [], vol: [''], dir: [], dirh: [] } } } };
    expect(volumeSteps(fixed, 'dry')).toEqual([]);
    expect(volumeToSpeed([], '')).toBe(100);
    expect(speedToVolume([], 50)).toBeUndefined();
  });
  it('maps both ways', () => {
    expect(volumeToSpeed(steps, '1')).toBe(17);
    expect(volumeToSpeed(steps, 'auto')).toBe(100);
    expect(volumeToSpeed(steps, '')).toBe(100);
    expect(speedToVolume(steps, 17)).toBe('1');
    expect(speedToVolume(steps, 50)).toBe('3');
    expect(speedToVolume(steps, 100)).toBe('auto');
    expect(speedToVolume(steps, 0)).toBeUndefined();
    expect(speedToVolume(steps, 3)).toBe('1');
    for (const v of steps) {
      expect(speedToVolume(steps, volumeToSpeed(steps, v))).toBe(v);
    }
  });
});

describe('buildRequest', () => {
  it('powers off', () => {
    expect(buildRequest(aircon, settings(), { power: false })).toEqual({ button: 'power-off' });
    expect(buildRequest(aircon, settings({ button: 'power-off' }), { power: false })).toBeUndefined();
  });

  it('powers on with mode and temperature in one request', () => {
    expect(buildRequest(aircon, settings({ button: 'power-off' }), { power: true, mode: 'warm', temperature: 22 }))
      .toEqual({ button: '', operation_mode: 'warm', temperature: '22' });
  });

  it('powers on alone', () => {
    expect(buildRequest(aircon, settings({ button: 'power-off' }), { power: true })).toEqual({ button: '' });
  });

  it('ignores changes while off unless powering on', () => {
    expect(buildRequest(aircon, settings({ button: 'power-off' }), { temperature: 24 })).toBeUndefined();
  });

  it('skips no-op changes', () => {
    expect(buildRequest(aircon, settings(), { power: true, mode: 'cool', temperature: 26 })).toBeUndefined();
  });

  it('changes temperature and fan speed', () => {
    expect(buildRequest(aircon, settings(), { temperature: 24.5, speed: 50 })).toEqual({ temperature: '24.5', air_volume: '3' });
  });

  it('does not send relative temps when switching to auto', () => {
    expect(buildRequest(aircon, settings(), { mode: 'auto', temperature: 26 })).toEqual({ operation_mode: 'auto', temperature: '2' });
  });
});

describe('swing', () => {
  const swingAircon: AirCon = {
    tempUnit: 'c',
    range: {
      fixedButtons: [],
      modes: {
        cool: { temp: temps(18, 30), vol: [], dir: ['auto', 'swing', '1', '2'], dirh: [] },
        warm: { temp: temps(14, 30), vol: [], dir: ['1', '2', 'swing'], dirh: [] },
        blow: { temp: [''], vol: [], dir: [], dirh: [] },
      },
    },
  };

  it('detects support', () => {
    expect(supportsSwing(swingAircon)).toBe(true);
    expect(supportsSwing(aircon)).toBe(false);
  });

  it('picks the direction for swing on/off', () => {
    expect(swingDirection(swingAircon, 'cool', true)).toBe('swing');
    expect(swingDirection(swingAircon, 'cool', false)).toBe('auto');
    expect(swingDirection(swingAircon, 'warm', false)).toBe('1');
    expect(swingDirection(swingAircon, 'blow', true)).toBeUndefined();
  });

  it('builds requests', () => {
    expect(buildRequest(swingAircon, settings({ dir: 'auto' }), { swing: true })).toEqual({ air_direction: 'swing' });
    expect(buildRequest(swingAircon, settings({ dir: 'swing' }), { swing: true })).toBeUndefined();
    expect(buildRequest(swingAircon, settings({ dir: 'swing' }), { swing: false })).toEqual({ air_direction: 'auto' });
    expect(buildRequest(swingAircon, settings({ mode: 'blow', dir: '' }), { swing: true })).toBeUndefined();
  });
});
