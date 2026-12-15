import {
  adjacentPipelineScheduleTime,
  listPipelineIntervals,
  pipelineScheduleClock,
} from './pipeline-schedule-clock';

describe('daily Pipeline time slots', () => {
  it('maps the user timezone to UTC and lists an inclusive start and exclusive end', () => {
    const clock = pipelineScheduleClock('Asia/Ho_Chi_Minh', '09:30');
    const intervals = listPipelineIntervals(
      clock,
      new Date('2026-03-05T02:30:00Z'),
      new Date('2026-03-07T02:30:00Z'),
      2,
    );
    expect(
      intervals.map(({ start, end }) => [
        start.toISOString(),
        end.toISOString(),
      ]),
    ).toEqual([
      ['2026-03-04T02:30:00.000Z', '2026-03-05T02:30:00.000Z'],
      ['2026-03-05T02:30:00.000Z', '2026-03-06T02:30:00.000Z'],
    ]);
  });

  it('finds 23-hour and 25-hour data intervals around daylight saving time', () => {
    const clock = pipelineScheduleClock('America/New_York', '09:00');
    const spring = adjacentPipelineScheduleTime(
      clock,
      new Date('2026-03-07T14:00:00Z'),
      'next',
    );
    const fall = adjacentPipelineScheduleTime(
      clock,
      new Date('2026-10-31T13:00:00Z'),
      'next',
    );
    expect(spring.toISOString()).toBe('2026-03-08T13:00:00.000Z');
    expect(fall.toISOString()).toBe('2026-11-01T14:00:00.000Z');
  });

  it('skips a nonexistent time and runs only once at a repeated local time', () => {
    const gap = pipelineScheduleClock('America/New_York', '02:30');
    expect(
      adjacentPipelineScheduleTime(
        gap,
        new Date('2026-03-07T07:30:00Z'),
        'next',
      ).toISOString(),
    ).toBe('2026-03-09T06:30:00.000Z');
    const repeat = pipelineScheduleClock('America/New_York', '01:30');
    const first = adjacentPipelineScheduleTime(
      repeat,
      new Date('2026-11-01T00:00:00Z'),
      'next',
    );
    expect(first.toISOString()).toBe('2026-11-01T05:30:00.000Z');
    expect(
      adjacentPipelineScheduleTime(repeat, first, 'next').toISOString(),
    ).toBe('2026-11-02T06:30:00.000Z');
  });

  it('resolves a non-hour DST transition without a duplicate job', () => {
    const gap = pipelineScheduleClock('Australia/Lord_Howe', '02:15');
    expect(
      adjacentPipelineScheduleTime(
        gap,
        new Date('2026-10-02T15:45:00Z'),
        'next',
      ).toISOString(),
    ).toBe('2026-10-04T15:15:00.000Z');
  });

  it('rejects invalid clocks, backwards ranges and excess intervals', () => {
    expect(() => pipelineScheduleClock('Asia/Ho_Chi_Minh', '24:00')).toThrow(
      RangeError,
    );
    expect(() => pipelineScheduleClock('Never/A_Timezone', '02:00')).toThrow(
      RangeError,
    );
    const clock = pipelineScheduleClock('UTC', '00:00');
    expect(() =>
      listPipelineIntervals(
        clock,
        new Date('2026-01-01'),
        new Date('2026-01-04'),
        2,
      ),
    ).toThrow(RangeError);
    expect(() =>
      listPipelineIntervals(
        clock,
        new Date('2026-01-04'),
        new Date('2026-01-01'),
        2,
      ),
    ).toThrow(RangeError);
  });
});
