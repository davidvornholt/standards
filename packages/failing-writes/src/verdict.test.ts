import { expect, it } from 'bun:test';
import { verdict } from './verdict';

const refused = {
  nth: 2,
  reached: true,
  lost: true,
  error: 'refused',
  changed: [],
};

it.each([
  ['changed nothing', refused, 'next'],
  [
    'kept a change',
    { ...refused, changed: ['day'] },
    'reports an error when write 2 fails, but its changes to day stay. Put its writes in one sql.withTransaction.',
  ],
  [
    'hid the lost write',
    { ...refused, error: null },
    'reports no error when write 2 fails.',
  ],
  [
    'lost only a bookkeeping write',
    { ...refused, lost: false, error: null },
    'next',
  ],
  [
    'made fewer writes',
    { ...refused, reached: false, lost: false, error: null },
    'done',
  ],
  [
    'failed by itself',
    { ...refused, reached: false, lost: false },
    'fails without a failed write: refused',
  ],
])('judges an action that %s', (_, attempt, expected) => {
  expect(verdict(attempt)).toBe(expected);
});
