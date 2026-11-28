import { isObject, Json } from './jsonRuntime.js';

const parameterId = '[a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}';
const declarationId = new RegExp(`^${parameterId}$`, 'u');
const expressionReference = new RegExp(`^\\[Parameters\\.(${parameterId})\\]$`, 'u');
const outputNameReference = new RegExp(`<Parameters\\.(${parameterId})>`, 'gu');

export type PrepParameterScope = (id: string) => boolean;
export const noPrepParameters: PrepParameterScope = () => false;

export function prepParameterScope(
  flow: Json | undefined,
  inherited: PrepParameterScope = noPrepParameters,
): PrepParameterScope {
  if (!isObject(flow) || !isObject(flow.parameters) || !isObject(flow.parameters.parameters))
    return inherited;
  const declared = new Set<string>();
  for (const [key, definition] of Object.entries(flow.parameters.parameters))
    if (declarationId.test(key) && isObject(definition)) declared.add(key.toLowerCase());
  return declared.size ? (id) => declared.has(id) || inherited(id) : inherited;
}

export function calculationParameterId(field: string): string | undefined {
  return expressionReference.exec(field)?.[1].toLowerCase();
}

export function outputNameParameterIds(name: string): Set<string> {
  return new Set(Array.from(name.matchAll(outputNameReference), ([, id]) => id.toLowerCase()));
}
