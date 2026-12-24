import { describe, expect, it } from 'vitest';
import { splitEmails } from './split-emails';

describe('splitEmails', () => {
  it.each<[string, string[], string]>([
    ['Ada Lovelace <ada@example.com>, Bob Ray <bob@example.com>', ['ada@example.com', 'bob@example.com'], ''],
    ['Ada Lovelace <Ada@Example.com> Bob Ray <bob@example.com>', ['ada@example.com', 'bob@example.com'], ''],
    ['"Lovelace, Ada" <ada@example.com>; "Ray, Bob" <bob@example.com>', ['ada@example.com', 'bob@example.com'], ''],
    ['bob@example.com Ada Lovelace <ada@example.com>', ['bob@example.com', 'ada@example.com'], ''],
    ['"Ada Lovelace <ada@example.com>"', ['ada@example.com'], ''],
    ["Conan O'Brien <o'brien@example.com>", ["o'brien@example.com"], ''],
    ['李雷 <li@example.com>', ['li@example.com'], ''],
    ['<ada@example.com>', ['ada@example.com'], ''],
    ['<ada@example.com, bob@example.com>', ['ada@example.com', 'bob@example.com'], ''],
    ['"ada@example.com" <ada@example.com>', ['ada@example.com'], ''],
    ['ada@example.com <mailto:ada@example.com>', ['ada@example.com'], ''],
    ['"ada@example.com", \'bob@example.com\'; \u201ccy@example.com\u201d', ['ada@example.com', 'bob@example.com', 'cy@example.com'], ''],
    ['mailto:ada@example.com MAILTO:bob@example.com', ['ada@example.com', 'bob@example.com'], ''],
    ["o'brien@example.com", ["o'brien@example.com"], ''],
    ['', [], ''],
    [' , ; ', [], ''],
  ])('takes every address of %s', (text, found, rest) => {
    expect(splitEmails(text)).toEqual({ found, rest });
  });

  it.each<[string, string[], string]>([
    // The name goes only with an address that was taken.
    ['Ada <ada@example>', [], 'Ada <ada@example>'],
    ['Ada <ada@example>, Bob <bob@example.com>', ['bob@example.com'], 'Ada <ada@example>'],
    ['joan@example Ada <ada@example.com>', ['ada@example.com'], 'joan@example'],
    ['joan@example, Ada <ada@example.com>', ['ada@example.com'], 'joan@example'],
    ['"joan@example" <ada@example.com>', ['ada@example.com'], '"joan@example"'],
    ['ada@example.com, joan', ['ada@example.com'], 'joan'],
    ['joan, Ada <ada@example.com>', ['ada@example.com'], 'joan'],
    ['Ada <ada@example.com', ['ada@example.com'], 'Ada'],
    ['mailto:ada@example', [], 'mailto:ada@example'],
    ['Ada', [], 'Ada'],
    ['Ada <>', [], 'Ada'],
  ])('leaves what is no address of %s', (text, found, rest) => {
    expect(splitEmails(text)).toEqual({ found, rest });
    // Read again, as it is when the field is left, the rest stays what it is.
    expect(splitEmails(rest)).toEqual({ found: [], rest });
  });

  it('reads a long text without an address quickly', () => {
    const started = performance.now();
    for (const part of ['a', 'a ', '<', '<a', '"', '" ', 'a@', ', ']) splitEmails(part.repeat(100_000));
    splitEmails('Ada <ada@example.com> '.repeat(5_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
