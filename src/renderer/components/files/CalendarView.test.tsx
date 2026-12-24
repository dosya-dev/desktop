// Ported from apps/web/src/components/calendar-viewer.test.tsx - keep in sync with the web copy.
import { describe, it, expect, afterEach, beforeAll, beforeEach, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { parseIcal } from '@dosya-dev/shared/files/ical';
import { I18nProvider, t } from '@/lib/i18n';
import { describeRule, readCalendar } from '@/lib/calendar-read';
import { isCalendar } from '@/lib/file-type';
import en from '../../../i18n/messages/en.json';
import de from '../../../i18n/messages/de.json';
import { CalendarView } from './CalendarView';

// The real limit takes hundreds of thousands of dates to reach (see readCalendar below).
let limit: number | undefined;
vi.mock('@dosya-dev/shared/files/ical', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dosya-dev/shared/files/ical')>();
  return {
    ...actual,
    expandDates: (cal: Parameters<typeof actual.expandDates>[0], opts: Parameters<typeof actual.expandDates>[1]) =>
      actual.expandDates(cal, limit === undefined ? opts : { ...opts, maxTotal: limit }),
  };
});

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const unmount = () => {
  if (root) act(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
};
afterEach(() => { unmount(); vi.unstubAllGlobals(); });

const ics = (...lines: string[]) => ['BEGIN:VCALENDAR', 'X-WR-CALNAME:Personal', ...lines, 'END:VCALENDAR'].join('\r\n');

// Dates far ahead, so "today" never passes them and the agenda opens on them.
const CALENDAR = ics(
  'BEGIN:VEVENT', 'UID:a', 'SUMMARY:Team standup', 'DTSTART:20990105T090000Z', 'DTEND:20990105T093000Z',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;COUNT=10', 'LOCATION:Room 4',
  'ORGANIZER;CN=Priya Shah:mailto:priya@example.com',
  'ATTENDEE;PARTSTAT=ACCEPTED;CN=Alex Morgan:mailto:alex@example.com',
  'DESCRIPTION:Join https://meet.google.com/abc-defg-hij',
  'BEGIN:VALARM', 'TRIGGER:-PT10M', 'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT', 'UID:b', 'SUMMARY:Dentist', 'DTSTART;VALUE=DATE:20990107', 'DTEND;VALUE=DATE:20990108', 'END:VEVENT',
);

const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function show(body: string, name = 'Personal.ics', size = 2000, locale: 'en' | 'de' = 'en') {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, text: async () => body })));
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root!.render(createElement(I18nProvider, {
      initial: locale,
      initialMessages: locale === 'de' ? de : en,
      children: createElement(CalendarView, {
        file: { name, size_bytes: size },
        rawUrl: `https://x/${name}`,
        source: createElement('div', { 'data-testid': 'source' }, 'SOURCE'),
        oversize: createElement('div', null, 'OVERSIZE'),
      }),
    }));
  });
  await flush();
  await flush();
  return container;
}

const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => { (el as HTMLElement).click(); });
};
const buttonWith = (root: HTMLElement, text: string) => [...root.querySelectorAll('button')].find((b) => b.textContent?.includes(text));

describe('CalendarView', () => {
  it('lists events as an agenda with the calendar name and count', async () => {
    const root = await show(CALENDAR);
    expect(root.textContent).toContain('Personal');
    expect(root.textContent).toContain('2 events');
    expect(root.textContent).toContain('Team standup');
    expect(root.textContent).toContain('Dentist');
    expect(root.textContent).toContain('All day');
    // Ten weekday standups plus the dentist.
    expect(root.querySelectorAll('button[aria-pressed]').length).toBe(11);
  });

  it('opens an event with its repeat, guests, reminder and call link', async () => {
    const root = await show(CALENDAR);
    await click(buttonWith(root, 'Team standup'));
    const text = root.textContent ?? '';
    expect(text).toContain('Every weekday, 10 times');
    expect(text).toContain('Priya Shah');
    expect(text).toContain('Organizer');
    expect(text).toContain('Going');
    expect(text).toContain('Reminder 10 minutes before');
    // A new window, which the main process hands to the system browser.
    const call = root.querySelector<HTMLAnchorElement>('a[href="https://meet.google.com/abc-defg-hij"]');
    expect(call?.textContent).toBe('Join call');
    expect(call?.target).toBe('_blank');
    expect(root.querySelector<HTMLAnchorElement>('a[href^="https://calendar.google.com/"]')?.target).toBe('_blank');
  });

  it('saves one event as its own .ics', async () => {
    const root = await show(CALENDAR);
    await click(buttonWith(root, 'Dentist'));
    const saved: { name: string; href: string }[] = [];
    const anchorClick = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      saved.push({ name: this.download, href: this.href });
    });
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: vi.fn(() => 'blob:x'), revokeObjectURL: vi.fn() }));
    await click(buttonWith(root, 'Download event'));
    anchorClick.mockRestore();
    expect(saved).toEqual([{ name: 'Dentist.ics', href: 'blob:x' }]);
  });

  it('filters by search and switches to the month grid and the source', async () => {
    const root = await show(CALENDAR);
    const input = root.querySelector<HTMLInputElement>('input[type=search]')!;
    await act(async () => {
      const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      set.call(input, 'dent');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 200));
    });
    expect(root.textContent).toContain('Dentist');
    expect(root.textContent).not.toContain('Team standup');

    await click([...root.querySelectorAll('[role=tab]')].find((b) => b.textContent === 'Month'));
    expect(root.querySelectorAll('.grid-cols-7').length).toBeGreaterThan(0);

    await click([...root.querySelectorAll('[role=tab]')].find((b) => b.textContent === 'source'));
    expect(root.querySelector('[data-testid=source]')).toBeTruthy();
  });

  it('draws an event that began months ago on every day it still covers', async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
    const root = await show(ics(
      'BEGIN:VEVENT', 'UID:fair', 'SUMMARY:World fair', `DTSTART;VALUE=DATE:${day(-100)}`, `DTEND;VALUE=DATE:${day(45)}`, 'END:VEVENT',
      'BEGIN:VEVENT', 'UID:b', 'SUMMARY:Dentist', `DTSTART;VALUE=DATE:${day(0)}`, `DTEND;VALUE=DATE:${day(1)}`, 'END:VEVENT',
    ));
    await click([...root.querySelectorAll('[role=tab]')].find((b) => b.textContent === 'Month'));
    const chips = [...root.querySelectorAll('button')].filter((b) => b.textContent === 'World fair');
    expect(chips.length).toBeGreaterThanOrEqual(28);
  });

  describe('with more dates than it lists', () => {
    const reminder = (i: number) => ['BEGIN:VEVENT', `UID:r${i}`, `SUMMARY:Reminder ${i}`, 'DTSTART:20000101T090000Z', 'DTEND:20000101T093000Z', 'RRULE:FREQ=DAILY', 'END:VEVENT'];
    const wedding = ['BEGIN:VEVENT', 'UID:once', 'SUMMARY:Wedding', 'DTSTART;VALUE=DATE:19900512', 'END:VEVENT'];
    const busy = ics(...wedding, ...[1, 2, 3].flatMap(reminder));
    const note = (root: HTMLElement) => [...root.querySelectorAll('p')].find((p) => p.textContent!.includes('too large'))?.textContent;
    const years = (root: HTMLElement) => [...root.querySelectorAll('aside button')].map((b) => b.textContent!).filter((s) => /^(19|20)\d\d/.test(s));
    beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T12:00:00Z') }); });
    afterEach(() => { vi.useRealTimers(); limit = undefined; });

    it('says which ones may be missing, in every view that lists them', async () => {
      limit = 1_000;
      const root = await show(busy);
      const said = 'This calendar is too large to show in full. Events before June 19, 2026 or after May 15, 2027 may be missing.';
      expect(note(root)).toBe(said);
      await click([...root.querySelectorAll('[role=tab]')].find((b) => b.textContent === 'Month'));
      expect(note(root)).toBe(said);
      const input = root.querySelector<HTMLInputElement>('input[type=search]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'reminder 2');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 200));
      });
      expect(root.textContent).toContain('Showing 300 of 333 matches');
      expect(note(root)).toBe(said);
    });

    // A button leads to the first day of its year: without dates in the list
    // it would lead to another year.
    it('offers the years that are in the list', async () => {
      expect(years(await show(busy))).toEqual(['19901', '20003']);
      unmount();

      limit = 1_000;
      const root = await show(busy);
      expect(years(root)).toEqual(['19901', '20263']);
      await click([...root.querySelectorAll('aside button')].find((b) => b.textContent === '20263'));
      expect(root.querySelector('h3')!.textContent).toBe('June 2026');
    });

    it('says nothing when the list is whole', async () => {
      expect(note(await show(busy))).toBeUndefined();
    });
  });

  it('lists every date of an event that names further ones', async () => {
    const root = await show(ics(
      'BEGIN:VEVENT', 'UID:x', 'SUMMARY:First aid course', 'DTSTART:20990301T180000Z', 'DTEND:20990301T200000Z',
      'RDATE:20990308T180000Z,20990322T180000Z', 'END:VEVENT',
    ), 'course.ics');
    expect(root.querySelectorAll('button[aria-pressed]').length).toBe(3);
  });

  it('shows a file with one event as a card', async () => {
    const root = await show(ics('BEGIN:VEVENT', 'UID:x', 'SUMMARY:Flight QF 512', 'DTSTART:20990301T204000Z', 'DTEND:20990301T221500Z', 'END:VEVENT'), 'invite.ics');
    expect(root.textContent).toContain('Flight QF 512');
    expect(root.textContent).toContain('Add to Google Calendar');
    expect([...root.querySelectorAll('[role=tab]')].map((b) => b.textContent)).toEqual(['Details', 'source']);
  });

  it('falls back to the source for a file with no events, and to the oversize card for a huge one', async () => {
    let root = await show('just some text', 'notes.ics');
    expect(root.querySelector('[data-testid=source]')).toBeTruthy();
    unmount();
    root = await show(CALENDAR, 'big.ics', 50 * 1024 * 1024);
    expect(root.textContent).toContain('OVERSIZE');
  });

  it('speaks the chosen language', async () => {
    const root = await show(CALENDAR, 'Personal.ics', 2000, 'de');
    expect(root.textContent).toContain('2 Termine');
    expect(root.textContent).toContain('Ganztägig');
    expect(root.textContent).not.toContain('All day');
  });
});

describe('readCalendar', () => {
  const NOW = Date.UTC(2026, 11, 1, 12);
  /** Repeats every day since 2000, 10,200 dates each up to a year from now. */
  const daily = (n: number, description = '') => ics(...Array.from({ length: n }, (_, i) => [
    'BEGIN:VEVENT', `UID:${i}`, `SUMMARY:Reminder ${i}`, 'DTSTART:20000101T090000Z', 'RRULE:FREQ=DAILY', `DESCRIPTION:${description}`, 'END:VEVENT',
  ]).flat());

  it('says between which days no date is missing when a calendar has more than it lists', async () => {
    const { occ, cut } = await readCalendar(daily(26), NOW);
    expect(occ.length).toBe(250_000);
    expect(cut).toBeTruthy();
    // A year ahead is short enough to be whole; what is missing lies in the first years.
    expect(cut!.to).toBeGreaterThan(NOW + 360 * 86_400_000);
    expect(cut!.from).toBeGreaterThan(Date.UTC(2000, 0, 3));
    expect(cut!.from).toBeLessThan(Date.UTC(2004, 0, 1));
    expect((await readCalendar(daily(3), NOW)).cut).toBeNull();
  });

  it('gives the same from the worker that reads a large file', async () => {
    // The worker script, on a channel that copies what it carries like a real one.
    let answer: (data: unknown) => void = () => {};
    vi.stubGlobal('postMessage', (data: unknown) => answer(structuredClone(data)));
    await import('@/lib/ical.worker');
    const read = self.onmessage as unknown as (e: { data: unknown }) => void;
    let started = 0;
    vi.stubGlobal('Worker', class {
      onmessage: ((e: { data: unknown }) => void) | null = null;
      constructor() { started++; }
      postMessage(data: unknown) {
        answer = (d) => this.onmessage?.({ data: d });
        read({ data: structuredClone(data) });
      }
      terminate() {}
    });
    limit = 1_000;
    const large = await readCalendar(daily(3, 'x'.repeat(200_000)), NOW);
    expect(started).toBe(1);
    const small = await readCalendar(daily(3), NOW);
    expect(started).toBe(1);
    limit = undefined;
    expect(large.occ.map((o) => o.key)).toEqual(small.occ.map((o) => o.key));
    expect(large.cut).toEqual(small.cut);
    expect(large.cut).toBeTruthy();
    // Its dates point at the events of the calendar, not at copies of them.
    expect(large.occ[0].event).toBe(large.cal.events.find((ev) => ev.uid === large.occ[0].event.uid));
  });
});

describe('describeRule', () => {
  // `t` reads the last language a provider switched to; the German test above leaves German.
  beforeAll(async () => {
    container = document.createElement('div');
    root = createRoot(container);
    await act(async () => { root!.render(createElement(I18nProvider, { initial: 'en', initialMessages: en, children: null })); });
    unmount();
  });
  const rule = (rrule: string) => {
    const cal = parseIcal(ics('BEGIN:VEVENT', 'UID:x', 'SUMMARY:x', 'DTSTART:20261102T090000Z', `RRULE:${rrule}`, 'END:VEVENT'));
    const ev = cal.events[0];
    return describeRule(ev.rule!, ev.start, t);
  };
  it('says common repeats in words', () => {
    expect(rule('FREQ=DAILY;INTERVAL=2')).toBe('Every 2 days');
    expect(rule('FREQ=WEEKLY;BYDAY=MO,TH')).toBe('Every week on Monday and Thursday');
    expect(rule('FREQ=MONTHLY;BYDAY=2TU')).toBe('Every month on the second Tuesday');
    expect(rule('FREQ=MONTHLY;BYDAY=-1FR')).toBe('Every month on the last Friday');
    expect(rule('FREQ=MONTHLY;BYMONTHDAY=-1')).toBe('Every month on the last day');
    expect(rule('FREQ=YEARLY')).toBe('Every year on November 2');
    expect(rule('FREQ=HOURLY')).toBe('Repeats');
    expect(rule('FREQ=DAILY;UNTIL=20261218T235959Z')).toBe('Every day, until December 18, 2026');
  });
});

describe('isCalendar', () => {
  it('claims the iCalendar extensions, and the mime only for a name without one', () => {
    expect(['a.ics', 'B.ICS', 'c.ical', 'd.icalendar'].every((n) => isCalendar(n))).toBe(true);
    expect(isCalendar('invite', 'text/calendar; charset=utf-8')).toBe(true);
    expect(isCalendar('notes.txt', 'text/calendar')).toBe(false);
    expect(isCalendar('photo.png', 'text/calendar')).toBe(false);
    expect(isCalendar('cal.vcs')).toBe(false);
  });
});
