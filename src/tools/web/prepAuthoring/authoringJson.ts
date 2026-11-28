import {
  isFloatField,
  isObject,
  type Json,
  jsonBytes,
  markFloatField,
  type Obj,
  object,
  parseJsonTyped,
  ReferenceCodec,
} from './jsonRuntime.js';
import { PreviewInputError } from './previewDiagnostics.js';
import { AuthoringError, MAX_AUTHORING_DOCUMENT } from './projectIo.js';

export type AuthoringReferenceKind = 'id' | 'include' | 'path';
export type AuthoringReference = { kind: AuthoringReferenceKind; value: string };

/** JSON authoring references are plain objects so the document remains valid strict JSON. */
export function jsonReference(kind: AuthoringReferenceKind, value: string): Obj {
  return { ['$' + kind]: value };
}

export function readJsonReference(value: Json | undefined): AuthoringReference | undefined {
  if (!isObject(value)) return undefined;
  const keys = Object.keys(value);
  if (keys.length !== 1 || !/^\$(id|include|path)$/.test(keys[0])) return undefined;
  const kind = keys[0].slice(1) as AuthoringReferenceKind,
    reference = value[keys[0]];
  return typeof reference === 'string' && reference.length > 0 && reference.length <= 4096
    ? { kind, value: reference }
    : undefined;
}

function copyJson(value: Json): Json {
  if (Array.isArray(value)) {
    const result = value.map(copyJson);
    value.forEach((_, index) => {
      if (isFloatField(value, String(index))) markFloatField(result, String(index));
    });
    return result;
  }
  if (isObject(value)) {
    const result: Obj = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      result[key] = copyJson(item);
      if (isFloatField(value, key)) markFloatField(result, key);
    }
    return result;
  }
  return value;
}

/** Parse the public strict-JSON authoring document without resolving references. */
export function parseAuthoringJson(text: string): Obj {
  if (Buffer.byteLength(text) > MAX_AUTHORING_DOCUMENT) throw new AuthoringError();
  let parsed: Json;
  try {
    parsed = parseJsonTyped(Buffer.from(text)).value;
  } catch (error) {
    if (error instanceof AuthoringError && error.code === 'NUMERIC_PRECISION_UNSUPPORTED')
      throw error;
    throw new PreviewInputError({
      path: '',
      code: 'JSON_STRUCTURE',
      message: 'Provide one Prep JSON object with unique keys and within the size limits.',
    });
  }
  try {
    return object(parsed);
  } catch {
    throw new PreviewInputError({
      path: '',
      code: 'JSON_STRUCTURE',
      message: 'Provide one Prep JSON object with unique keys and within the size limits.',
    });
  }
}

/** Convert JSON reference objects into the reference interner shared by the compiler. */
export function internFlowJson(value: Json, codec: ReferenceCodec): Json {
  const reference = readJsonReference(value);
  if (reference) return codec.ref(reference.kind, reference.value);
  if (isObject(value) && Object.keys(value).some((key) => /^\$(?:id|include|path)$/.test(key)))
    throw new PreviewInputError({
      path: '',
      code: 'JSON_REFERENCE',
      message: 'Use exactly one $id, $include or $path string field in a reference object.',
    });
  if (Array.isArray(value)) {
    const result = value.map((item) => internFlowJson(item, codec));
    value.forEach((_, index) => {
      if (isFloatField(value, String(index))) markFloatField(result, String(index));
    });
    return result;
  }
  if (isObject(value)) {
    const result: Obj = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      if (/^\$(?:id|include|path):/.test(key))
        throw new PreviewInputError({
          path: '',
          code: 'JSON_REFERENCE',
          message: 'Use plain contextual aliases for JSON object keys.',
        });
      if (Object.hasOwn(result, key)) throw new AuthoringError();
      result[key] = internFlowJson(item, codec);
      if (isFloatField(value, key)) markFloatField(result, key);
    }
    return result;
  }
  return value;
}

/** Convert compiler-internal references back to the public strict-JSON representation. */
export function surfaceFlowJson(value: Json, codec: ReferenceCodec): Json {
  const reference = codec.reference(value);
  if (reference) return jsonReference(reference.kind, reference.value);
  if (Array.isArray(value)) {
    const result = value.map((item) => surfaceFlowJson(item, codec));
    value.forEach((_, index) => {
      if (isFloatField(value, String(index))) markFloatField(result, String(index));
    });
    return result;
  }
  if (isObject(value)) {
    const result: Obj = Object.create(null);
    for (const [key, item] of Object.entries(value)) {
      result[key] = surfaceFlowJson(item, codec);
      if (isFloatField(value, key)) markFloatField(result, key);
    }
    return result;
  }
  return value;
}

/** Small edit-model codec used by tests and migration utilities. */
export class CompactJson {
  private readonly codec = new ReferenceCodec();
  ref(kind: AuthoringReferenceKind, value: string): string {
    return this.codec.ref(kind, value);
  }
  load(text: string): Obj {
    return object(internFlowJson(parseAuthoringJson(text), this.codec));
  }
  dump(value: Obj): string {
    return jsonBytes(surfaceFlowJson(value, this.codec)).toString('utf8');
  }
}

/** Convert JSON reference objects into the reference interner shared by the compiler. */
export function parseFlowJson(text: string): { authored: Obj; codec: ReferenceCodec } {
  const codec = new ReferenceCodec();
  return { authored: object(internFlowJson(parseAuthoringJson(text), codec)), codec };
}

export { copyJson };
