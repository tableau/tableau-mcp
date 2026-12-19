import { aggregateFunction, trimColumnName } from './summaryColumnName.js';

describe('aggregateFunction', () => {
  it.each([
    ['SUM(Sales)', 'SUM'],
    ['cnt(ID)', 'CNT'],
    [' [sum([Net Sales])] ', 'SUM'],
    ['ATTR(Year)', 'ATTR'],
  ])('recognizes %s as %s', (name, expected) => {
    expect(aggregateFunction(name)).toBe(expected);
  });

  it.each(['SUM (Sales)', 'YEAR(Date)', 'RUNNING_SUM(Sales)', 'Sales', 'Measure Values', ''])(
    'rejects %j',
    (name) => {
      expect(aggregateFunction(name)).toBeUndefined();
    },
  );
});

describe('trimColumnName', () => {
  it.each(['[SUM(Sales)', 'SUM(Sales)]'])('strips the unmatched bracket in %s', (name) => {
    expect(trimColumnName(name)).toBe('SUM(Sales)');
  });
});
