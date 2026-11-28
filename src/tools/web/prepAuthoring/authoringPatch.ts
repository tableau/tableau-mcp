import { copyJson, parseAuthoringJson } from './authoringJson.js';
import { isObject, type Json, jsonBytes, type Obj, parseJsonTyped } from './jsonRuntime.js';
import { MAX_AUTHORING_DOCUMENT } from './projectIo.js';

export class PatchInputError extends Error {}

type PatchOperation = {
  op: 'add' | 'remove' | 'replace' | 'move' | 'copy' | 'test';
  path: string;
  from?: string;
  value?: Json;
  hasValue: boolean;
};

const MAX_PATCH_BYTES = 256 * 1024;
const MAX_PATCH_OPERATIONS = 100;

function fail(message: string): never {
  throw new PatchInputError(message);
}

export function parseJsonPointer(path: string): string[] {
  if (path === '') return [];
  if (!path.startsWith('/')) fail('Use an RFC 6901 JSON Pointer path.');
  return path
    .slice(1)
    .split('/')
    .map((part) => {
      if (/~(?![01])/u.test(part)) fail('Escape ~ and / in JSON Pointer paths as ~0 and ~1.');
      return part.replaceAll('~1', '/').replaceAll('~0', '~');
    });
}

export function joinPointer(base: string, path: string): string {
  if (!base) return path;
  if (!path) return base;
  return base + path;
}

function arrayIndex(key: string, length: number, allowEnd = false): number | undefined {
  if (!/^(0|[1-9]\d*)$/u.test(key)) return undefined;
  const index = Number(key);
  return index < length || (allowEnd && index === length) ? index : undefined;
}

function hasKey(container: Json, key: string): boolean {
  if (Array.isArray(container)) return arrayIndex(key, container.length) !== undefined;
  return isObject(container) && Object.hasOwn(container, key);
}

function readKey(container: Json, key: string): Json | undefined {
  if (Array.isArray(container)) {
    const index = arrayIndex(key, container.length);
    return index === undefined ? undefined : container[index];
  }
  return isObject(container) ? container[key] : undefined;
}

function parent(root: Json, segments: string[]): { container: Json; key: string } {
  if (!segments.length) fail('The document root has no parent.');
  let current = root;
  for (const key of segments.slice(0, -1)) {
    if (!hasKey(current, key)) fail('The patch path does not exist.');
    current = readKey(current, key)!;
    if (!Array.isArray(current) && !isObject(current)) fail('The patch path crosses a scalar.');
  }
  return { container: current, key: segments[segments.length - 1] };
}

function readAt(root: Json, path: string): { value: Json | undefined; exists: boolean } {
  const segments = parseJsonPointer(path);
  if (!segments.length) return { value: root, exists: true };
  let current = root;
  for (const key of segments) {
    if (!hasKey(current, key)) return { exists: false, value: undefined };
    current = readKey(current, key)!;
  }
  return { value: current, exists: true };
}

function addAt(root: Json, path: string, value: Json): Json {
  const segments = parseJsonPointer(path);
  if (!segments.length) return value;
  const { container, key } = parent(root, segments);
  if (Array.isArray(container)) {
    if (key === '-') container.push(value);
    else {
      const index = arrayIndex(key, container.length, true);
      if (index === undefined) fail('The array add index is outside the array.');
      container.splice(index, 0, value);
    }
    return root;
  }
  if (!isObject(container)) fail('The patch path crosses a scalar.');
  container[key] = value;
  return root;
}

function removeAt(root: Json, path: string): { root: Json; value: Json } {
  const segments = parseJsonPointer(path);
  if (!segments.length) fail('Removing the document root is not supported.');
  const { container, key } = parent(root, segments);
  if (!hasKey(container, key)) fail('The patch path does not exist.');
  const value = readKey(container, key)!;
  if (Array.isArray(container)) container.splice(arrayIndex(key, container.length)!, 1);
  else delete (container as Obj)[key];
  return { root, value };
}

function replaceAt(root: Json, path: string, value: Json): Json {
  const segments = parseJsonPointer(path);
  if (!segments.length) return value;
  const { container, key } = parent(root, segments);
  if (!hasKey(container, key)) fail('The patch path does not exist.');
  if (Array.isArray(container)) container[arrayIndex(key, container.length)!] = value;
  else (container as Obj)[key] = value;
  return root;
}

function sameJson(left: Json | undefined, right: Json | undefined): boolean {
  if (Array.isArray(left) || Array.isArray(right))
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((value, index) => sameJson(value, right[index]))
    );
  if (isObject(left) || isObject(right)) {
    if (!isObject(left) || !isObject(right)) return false;
    const leftKeys = Object.keys(left),
      rightKeys = Object.keys(right);
    return (
      leftKeys.length === rightKeys.length &&
      leftKeys.every((key) => Object.hasOwn(right, key) && sameJson(left[key], right[key]))
    );
  }
  return Object.is(left, right);
}

function parseOperations(text: string): PatchOperation[] {
  if (Buffer.byteLength(text) > MAX_PATCH_BYTES) fail('The JSON Patch input exceeds 256 KiB.');
  let parsed: Json;
  try {
    parsed = parseJsonTyped(Buffer.from(text)).value;
  } catch {
    fail('The patch must be a JSON array with unique object keys.');
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_PATCH_OPERATIONS)
    fail(`Provide an array of at most ${MAX_PATCH_OPERATIONS} JSON Patch operations.`);
  return parsed.map((item, index) => {
    if (!isObject(item)) fail(`Patch operation ${index + 1} must be an object.`);
    const unknown = Object.keys(item).find((key) => !['op', 'path', 'from', 'value'].includes(key));
    if (unknown) fail(`Patch operation ${index + 1} has unsupported field ${unknown}.`);
    const op = item.op,
      path = item.path,
      from = item.from;
    if (!['add', 'remove', 'replace', 'move', 'copy', 'test'].includes(String(op)))
      fail(`Patch operation ${index + 1} has an unsupported op.`);
    if (typeof path !== 'string') fail(`Patch operation ${index + 1} requires a string path.`);
    if (from !== undefined && typeof from !== 'string')
      fail(`Patch operation ${index + 1} requires a string from path.`);
    parseJsonPointer(path);
    if (typeof from === 'string') parseJsonPointer(from);
    const hasValue = Object.hasOwn(item, 'value');
    if (['add', 'replace', 'test'].includes(String(op)) && !hasValue)
      fail(`Patch operation ${index + 1} requires a value.`);
    if (['move', 'copy'].includes(String(op)) && from === undefined)
      fail(`Patch operation ${index + 1} requires a from path.`);
    return {
      op: op as PatchOperation['op'],
      path,
      ...(from === undefined ? {} : { from }),
      ...(hasValue ? { value: item.value } : {}),
      hasValue,
    };
  });
}

function descendant(path: string[], from: string[]): boolean {
  return from.every((part, index) => path[index] === part);
}

/** Apply a bounded RFC 6902-inspired JSON Patch and return canonical strict JSON. */
export function applyAuthoringPatch(
  documentText: string,
  operationsJson: string,
  basePath = '',
): { document: string; root: Json; affectedPaths: string[]; operationCount: number } {
  parseJsonPointer(basePath);
  const operations = parseOperations(operationsJson);
  let root = copyJson(parseAuthoringJson(documentText));
  const affectedPaths: string[] = [];
  for (const operation of operations) {
    const path = joinPointer(basePath, operation.path),
      from = operation.from === undefined ? undefined : joinPointer(basePath, operation.from);
    switch (operation.op) {
      case 'add':
        root = addAt(root, path, copyJson(operation.value!));
        break;
      case 'remove':
        root = removeAt(root, path).root;
        break;
      case 'replace':
        root = replaceAt(root, path, copyJson(operation.value!));
        break;
      case 'move': {
        const moveFrom = parseJsonPointer(from!),
          movePath = parseJsonPointer(path);
        if (!moveFrom.length) fail('Moving the document root is not supported.');
        if (movePath.length > moveFrom.length && descendant(movePath, moveFrom))
          fail('A value cannot be moved into itself.');
        const removed = removeAt(root, from!);
        root = addAt(removed.root, path, removed.value);
        affectedPaths.push(from!);
        break;
      }
      case 'copy': {
        const source = readAt(root, from!);
        if (!source.exists) fail('The patch from path does not exist.');
        root = addAt(root, path, copyJson(source.value!));
        break;
      }
      case 'test': {
        const actual = readAt(root, path);
        if (!actual.exists || !sameJson(actual.value, operation.value))
          fail('A JSON Patch test operation did not match.');
        break;
      }
    }
    affectedPaths.push(path);
  }
  if (!isObject(root)) fail('The patched authoring document must remain a JSON object.');
  const document = jsonBytes(root).toString('utf8');
  if (Buffer.byteLength(document) > MAX_AUTHORING_DOCUMENT)
    fail('The patched authoring JSON exceeds 1 MiB.');
  return { document, root, affectedPaths, operationCount: operations.length };
}
