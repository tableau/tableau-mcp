export const prepCalculationReference =
  'https://help.tableau.com/current/prep/en-us/prep_function_reference.htm';
export const prepSpatialCalculationReference =
  'https://help.tableau.com/current/prep/en-us/prep_spatial_calculations_and_joins.htm';
export const prepCalculationVersion = '2026.3';

export type CalculationLiteralType = 'number' | 'string' | 'boolean' | 'date';
export type CalculationValueType = CalculationLiteralType | 'geometry';

type Parameter = Readonly<{
  name: string;
  type?: CalculationValueType;
  optional?: true;
}>;

const number = (name = 'number'): Parameter => ({ name, type: 'number' });
const string = (name = 'text'): Parameter => ({ name, type: 'string' });
const geometry = (name = 'geometry'): Parameter => ({ name, type: 'geometry' });
const date: Parameter = { name: 'date', type: 'date' };
const value: Parameter = { name: 'value' };
const optional = (parameter: Parameter): Parameter => ({ ...parameter, optional: true });
const n = number();
const s = string();
const datePart = string('datePart');
const weekStart = optional(string('weekStart'));
const pattern = string('pattern');
const substring = string('substring');
const units = string('units');

type FunctionDefinition = readonly [resultType: CalculationValueType | undefined, ...Parameter[]];

// Tableau Prep Functions Reference, with duplicate entries collapsed. DATEPART follows the
// reference example and the function name present in Tableau Prep Builder 2026.3.1.
const definitions = {
  Number: {
    ABS: ['number', n],
    ACOS: ['number', n],
    ASIN: ['number', n],
    ATAN: ['number', n],
    ATAN2: ['number', number('y'), number('x')],
    CEILING: ['number', n],
    COS: ['number', n],
    COT: ['number', n],
    DIV: ['number', number('dividend'), number('divisor')],
    EXP: ['number', n],
    FLOOR: ['number', n],
    HEXBINX: ['number', number('x'), number('y')],
    HEXBINY: ['number', number('x'), number('y')],
    LN: ['number', n],
    LOG: ['number', n, optional(number('base'))],
    MAX: [undefined, value, optional({ name: 'other' })],
    MIN: [undefined, value, optional({ name: 'other' })],
    PI: ['number'],
    POWER: ['number', n, number('exponent')],
    RADIANS: ['number', n],
    ROUND: ['number', n, optional(number('places'))],
    SIGN: ['number', n],
    SIN: ['number', n],
    SQRT: ['number', n],
    SQUARE: ['number', n],
    TAN: ['number', n],
    ZN: ['number', n],
  },
  String: {
    ASCII: ['number', s],
    CHAR: ['string', number('code')],
    CONTAINS: ['boolean', s, substring],
    ENDSWITH: ['boolean', s, substring],
    FIND: ['number', s, substring, optional(number('start'))],
    FINDNTH: ['number', s, substring, number('occurrence')],
    ISDATE: ['boolean', s],
    LEFT: ['string', s, number('length')],
    LEN: ['number', s],
    LOWER: ['string', s],
    LTRIM: ['string', s],
    MID: ['string', s, number('start'), optional(number('length'))],
    PROPER: ['string', s],
    REGEXP_EXTRACT: ['string', s, pattern],
    REGEXP_EXTRACT_NTH: ['string', s, pattern, number('index')],
    REGEXP_MATCH: ['boolean', s, pattern],
    REGEXP_REPLACE: ['string', s, pattern, string('replacement')],
    REPLACE: ['string', s, substring, string('replacement')],
    RIGHT: ['string', s, number('length')],
    RTRIM: ['string', s],
    SPACE: ['string', number('length')],
    SPLIT: ['string', s, string('delimiter'), number('token')],
    STARTSWITH: ['boolean', s, substring],
    TRIM: ['string', s],
    UPPER: ['string', s],
  },
  Aggregate: {
    AVG: ['number', n],
    COUNT: ['number', value],
    COUNTD: ['number', value],
    MEDIAN: ['number', n],
    PERCENTILE: ['number', n, number('percentile')],
    STDEV: ['number', n],
    STDEVP: ['number', n],
    SUM: ['number', n],
    VAR: ['number', n],
    VARP: ['number', n],
  },
  Conversion: {
    DATE: ['date', value],
    DATETIME: ['date', value],
    FLOAT: ['number', value],
    INT: ['number', value],
    MAKEDATE: ['date', number('year'), number('month'), number('day')],
    MAKEDATETIME: ['date', { name: 'date' }, { name: 'time' }],
    MAKETIME: ['date', number('hour'), number('minute'), number('second')],
    STR: ['string', value],
  },
  Date: {
    DATEADD: ['date', datePart, number('interval'), date],
    DATEDIFF: ['number', datePart, { ...date, name: 'start' }, { ...date, name: 'end' }, weekStart],
    DATENAME: ['string', datePart, date, weekStart],
    DATEPARSE: ['date', string('format'), s],
    DATEPART: ['number', datePart, date, weekStart],
    DATETRUNC: ['date', datePart, date, weekStart],
    DAY: ['number', date],
    MONTH: ['number', date],
    NOW: ['date'],
    TODAY: ['date'],
    YEAR: ['number', date],
  },
  Logical: {
    IFNULL: [undefined, value, { name: 'fallback' }],
    IIF: [
      undefined,
      { name: 'test', type: 'boolean' },
      { name: 'ifTrue' },
      { name: 'ifFalse' },
      optional({ name: 'ifUnknown' }),
    ],
    ISNULL: ['boolean', value],
  },
  Analytic: {
    LAST_VALUE: [undefined, value, optional({ name: 'ignoreNulls', type: 'boolean' })],
    // The 2026.3 Cloud engine rejects the one-argument form shown in the reference.
    LOOKUP: [undefined, value, number('offset')],
    NTILE: ['number', number('tiles')],
    RANK: ['number'],
    RANK_DENSE: ['number'],
    RANK_MODIFIED: ['number'],
    RANK_PERCENTILE: ['number'],
    ROW_NUMBER: ['number'],
    RUNNING_AVG: ['number', n],
    RUNNING_SUM: ['number', n],
  },
  // Tableau Prep documents the two-geometry UNION calculation starting in 2026.3.
  Spatial: {
    AREA: ['number', geometry('polygon'), units],
    BUFFER: ['geometry', geometry(), number('distance'), units],
    DIFFERENCE: ['geometry', geometry('first'), geometry('second')],
    DISTANCE: ['number', geometry('firstPoint'), geometry('secondPoint'), units],
    INTERSECTION: ['geometry', geometry('first'), geometry('second')],
    INTERSECTS: ['boolean', geometry('first'), geometry('second')],
    LENGTH: ['number', geometry(), units],
    MAKELINE: ['geometry', geometry('firstPoint'), geometry('secondPoint')],
    MAKEPOINT: ['geometry', number('latitude'), number('longitude'), optional(number('SRID'))],
    OUTLINE: ['geometry', geometry('polygon')],
    PARSE_WKT: ['geometry', string('wkt')],
    SHAPETYPE: ['string', geometry()],
    SYMDIFFERENCE: ['geometry', geometry('first'), geometry('second')],
    UNION: ['geometry', geometry('first'), geometry('second')],
    VALIDATE: ['geometry', geometry()],
  },
} satisfies Record<string, Record<string, FunctionDefinition>>;

export const prepCalculationFunctions = Object.entries(definitions)
  .flatMap(([category, functions]) =>
    Object.entries<FunctionDefinition>(functions).map(([name, [resultType, ...parameters]]) => ({
      name,
      category,
      resultType,
      parameters,
      signature: `${name}(${parameters.map(({ name, optional }) => (optional ? `[${name}]` : name)).join(', ')})`,
      minArgs: parameters.filter(({ optional }) => !optional).length,
      maxArgs: parameters.length,
    })),
  )
  .sort((a, b) => a.name.localeCompare(b.name));

export const prepFunctionByName = new Map(prepCalculationFunctions.map((fn) => [fn.name, fn]));
