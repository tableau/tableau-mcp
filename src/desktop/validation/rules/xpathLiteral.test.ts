import { xpathLiteral } from './xpathLiteral.js';

describe('xpathLiteral', () => {
  it.each([
    ['Sales', '"Sales"'],
    ['Sales "Q1"', '\'Sales "Q1"\''],
    ['It\'s "Q1"', 'concat("It\'s ", \'"\', "Q1", \'"\', "")'],
  ])('quotes %s as %s', (value, literal) => {
    expect(xpathLiteral(value)).toBe(literal);
  });
});
