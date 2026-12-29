import { describe, expect, it } from 'vitest';
import { LANE_JOBS, LANE_TURNS, ModelLane } from './model-lane.js';

describe('ModelLane onRelease (#1325 foreground wins)', () => {
  it('wakes the queued lane the moment the holder releases, not at the next tick', () => {
    const lane = new ModelLane();
    let wakes = 0;
    lane.onRelease = () => {
      wakes += 1;
      // The token must already be free when the wake runs.
      expect(lane.busy()).toBe(false);
    };
    expect(lane.take(LANE_JOBS)).toBeNull();
    expect(lane.take(LANE_TURNS)).toBe(LANE_JOBS);
    lane.release(LANE_TURNS); // not the holder: no wake, still busy
    expect(wakes).toBe(0);
    expect(lane.busy()).toBe(true);
    lane.release(LANE_JOBS);
    expect(wakes).toBe(1);
    expect(lane.take(LANE_TURNS)).toBeNull();
  });
});
