import { describe, it, expect } from 'vitest';
import { createLogger } from '../backend/util/log.js';
import { activity, average, volume } from '../frontend/components/dashboard/activity.js';
import type { Uptime } from '../frontend/types.js';

describe('dashboard aggregation', () => {
  it('keeps failed checks separate, preserves gaps and weights latency by response count', () => {
    const gap = { s: 'none', a: null, completed: 0, valid: 0, durationMs: 0 };
    const history: Uptime = {
      from: new Date(0).toISOString(), to: new Date(40000).toISOString(), bucketMs: 1000,
      buckets: {
        a: [{ ...gap, completed: 4, valid: 3, durationMs: 60 }, ...Array(39).fill(gap)],
        b: [...Array(39).fill(gap), { ...gap, completed: 1, valid: 1, durationMs: 100 }],
      },
    };
    const { bars, total } = activity([{ id: 'a', scope: 'internal' }, { id: 'b', scope: 'external' }], history);
    expect(total).toMatchObject({ internal: 3, external: 1, failed: 1 });
    expect(average(total)).toBe(40);
    expect(average(bars[1])).toBeNull();
    expect(bars.reduce((n, bar) => n + volume(bar), 0)).toBe(5);
  });
});

describe('application logs', () => {
  it('identifies the caller, filters levels and redacts contextual credentials', () => {
    const lines: string[] = [];
    const log = createLogger({ sink: line => lines.push(line) }).child({ correlationId: 'trace-42' });
    function runProbe() {
      log.debug('ignored');
      log.success('completed', { password: 'hidden' });
    }
    runProbe();
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      level: 'success', correlationId: 'trace-42', file: 'dashboard.test.ts',
      function: 'runProbe', line: expect.any(Number), password: '[redacted]',
    });
  });

  it('uses distinct colors for terminal output without permitting control sequences in messages', () => {
    const lines: string[] = [];
    const log = createLogger({ format: 'pretty', color: true, sink: line => lines.push(line) });
    log.info('normal');
    log.warn('slow');
    log.error('bad\nrequest');
    log.success('recovered');
    expect(lines.map(line => line.split('m')[0])).toEqual(['\x1b[37','\x1b[38;5;208','\x1b[91','\x1b[92']);
    expect(lines[2]).not.toContain('\n');
  });
});
