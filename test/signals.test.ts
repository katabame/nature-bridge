import { describe, expect, it } from 'vitest';

import { findOnOffPair } from '../src/accessories/signals.js';

const sig = (name: string, id = name) => ({ id, name, image: '' });

describe('findOnOffPair', () => {
  it('finds on / off pairs', () => {
    expect(findOnOffPair([sig('on'), sig('off'), sig('power')])).toEqual({ on: sig('on'), off: sig('off') });
    expect(findOnOffPair([sig(' ON '), sig('Off')])?.on.name).toBe(' ON ');
    expect(findOnOffPair([sig('点灯'), sig('消灯')])).toBeDefined();
    expect(findOnOffPair([sig('オン'), sig('オフ')])).toBeDefined();
  });

  it('rejects missing or ambiguous pairs', () => {
    expect(findOnOffPair([sig('on'), sig('power')])).toBeUndefined();
    expect(findOnOffPair([sig('on', 'a'), sig('on', 'b'), sig('off')])).toBeUndefined();
    expect(findOnOffPair([])).toBeUndefined();
  });
});
