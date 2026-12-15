const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type PipelineScheduleClock = {
  timezone: string;
  hour: number;
  minute: number;
};
export type PipelineDataInterval = { start: Date; end: Date };

export function pipelineScheduleClock(
  timezone: string,
  localTime: string,
): PipelineScheduleClock {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(localTime) || timezone.length > 80) {
    throw new RangeError('Enter a timezone and local time in HH:mm format.');
  }
  const canonical = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
  }).resolvedOptions().timeZone;
  const [hour, minute] = localTime.split(':').map(Number);
  return { timezone: canonical, hour, minute };
}

function scheduleFormatter(timezone: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    calendar: 'iso8601',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

function localAsUtc(clock: Intl.DateTimeFormat, instant: number) {
  const parts = new Map(
    clock
      .formatToParts(instant)
      .map(({ type, value }) => [type, Number(value)]),
  );
  const read = (part: Intl.DateTimeFormatPartTypes) => parts.get(part)!;
  return Date.UTC(
    read('year'),
    read('month') - 1,
    read('day'),
    read('hour'),
    read('minute'),
  );
}

function wallTimeToInstant(formatter: Intl.DateTimeFormat, wallTime: number) {
  const candidates = new Set<number>();
  // Sample offsets on either side of a DST change (including half-hour transitions).
  for (const hours of [-36, -18, 0, 18, 36]) {
    const probe = wallTime + hours * HOUR_MS;
    const offset = localAsUtc(formatter, probe) - probe;
    const instant = wallTime - offset;
    if (localAsUtc(formatter, instant) === wallTime) candidates.add(instant);
  }
  // Run once at the first instant for a repeated local time. A skipped time has no candidate.
  return candidates.size ? Math.min(...candidates) : null;
}

export function adjacentPipelineScheduleTime(
  clock: PipelineScheduleClock,
  reference: Date,
  direction: 'next' | 'previous',
) {
  if (!Number.isFinite(+reference))
    throw new RangeError('Invalid schedule date.');
  const formatter = scheduleFormatter(clock.timezone);
  const local = localAsUtc(formatter, +reference);
  const localDay = Math.floor(local / DAY_MS) * DAY_MS;
  const wallTime = localDay + clock.hour * HOUR_MS + clock.minute * 60_000;
  const step = direction === 'next' ? 1 : -1;
  for (let day = 0; day < 4; day++) {
    const candidate = wallTimeToInstant(
      formatter,
      wallTime + day * step * DAY_MS,
    );
    if (candidate !== null && (candidate - +reference) * step > 0)
      return new Date(candidate);
  }
  throw new RangeError('Could not find a valid schedule time.');
}

export function listPipelineIntervals(
  clock: PipelineScheduleClock,
  start: Date,
  end: Date,
  maxIntervals: number,
) {
  if (!Number.isFinite(+start) || !Number.isFinite(+end) || +start >= +end) {
    throw new RangeError('Choose a valid backfill time range.');
  }
  const intervals: PipelineDataInterval[] = [];
  // Include a slot exactly on the requested start boundary, exclude the end boundary.
  let slot = adjacentPipelineScheduleTime(clock, new Date(+start - 1), 'next');
  while (slot < end) {
    if (intervals.length === maxIntervals)
      throw new RangeError('The range contains too many pipeline intervals.');
    intervals.push({
      start: adjacentPipelineScheduleTime(clock, slot, 'previous'),
      end: slot,
    });
    slot = adjacentPipelineScheduleTime(clock, slot, 'next');
  }
  return intervals;
}
