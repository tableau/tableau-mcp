import { askModel } from './askModel.js';

describe('worksheet requests', () => {
  const launch = {
    session: '123',
    worksheetId: '12345678-1234-1234-1234-1234567890ab',
    refineId: 'fedcba98',
  };
  const sort = { kind: 'sort', option: 1, count: 2, direction: 'desc' } as const;

  it.each([
    { session: '12345678901' },
    { session: '9.2' },
    { worksheetId: 'name' },
    { worksheetId: '{' + launch.worksheetId },
    { refineId: 'ABCDEF12' },
    { refineId: 'abcd123' },
    { refineId: 'hello123' },
    { refineId: '12345678 ' },
  ])('rejects invalid launch %j', (bad) => {
    expect(askModel({ ...launch, ...bad }, sort)).toBeUndefined();
    expect(askModel({ ...launch, ...bad }, { kind: 'top' })).toBeUndefined();
  });

  it.each([0, -1, 1.5, 3, NaN, Infinity])('rejects option %s', (option) => {
    expect(askModel(launch, { ...sort, option })).toBeUndefined();
  });

  it('accepts only the two directions', () => {
    expect(askModel(launch, { ...sort, direction: 'sideways' })).toBeUndefined();
    expect(askModel(launch, { ...sort, option: 2, direction: 'asc' })).toBe(
      `From the worksheet preview: in session 123, sort worksheet ${launch.worksheetId} by sort option 2 from the launch result with refine id fedcba98, smallest first. Use refine-worksheet with operation sort_by_field, direction asc, and sortByField set to that option's ref. Leave targetField out. If it refuses, say why and change nothing else.`,
    );
  });
});
