// Minimal element-slice / element-splice helpers over TWB XML strings, so a client
// with no local filesystem can read ONE worksheet/dashboard element out of a cached
// file and splice a modified version back in — without ever pulling the whole (large)
// document into the conversation. Tableau's <worksheet> / <dashboard> elements never
// nest another element of the same tag, so a lazy "opening tag → next matching close
// tag" scan is unambiguous for them.

/** Escape a string for safe use as a literal inside a RegExp. */
export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const NAMED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&',
};

/**
 * Decode the XML entities that appear in a serialized attribute value back to the
 * plain text a selector carries. Selectors are plain names (`Sales & Profit`) while
 * the serialized attribute is escaped (`Sales &amp; Profit`), so the attribute must
 * be decoded before it can be compared against a selector. Each reference decodes once, as
 * in a parser, so a decoded `&` never starts another: `&amp;lt;` reads as `&lt;` and
 * `&#x26;#10;` as `&#10;`.
 */
export function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(?:(lt|gt|quot|apos|amp)|#x([0-9a-fA-F]+)|#(\d+));/g,
    (ref, name: string | undefined, hex: string | undefined, dec: string) =>
      name !== undefined
        ? NAMED_ENTITIES[name]
        : codePointText(ref, hex !== undefined ? parseInt(hex, 16) : Number(dec)),
  );
}

/**
 * Read a raw attribute value the way `@xmldom/xmldom` does: it turns `\r\n`, `\r`, U+0085,
 * U+2028 and U+2029 into line ends, the XML rules turn raw tabs and line ends into spaces,
 * and then entities decode.
 */
export function parsedXmlAttributeValue(value: string): string {
  return decodeXmlEntities(
    value.replace(/\r[\n\u0085]/g, '\n').replace(/[\t\n\r\u0085\u2028\u2029]/g, ' '),
  );
}

// Out-of-range and surrogate references stay literal text instead of throwing.
function codePointText(reference: string, codePoint: number): string {
  const valid = codePoint <= 0x10ffff && !(codePoint >= 0xd800 && codePoint <= 0xdfff);
  return valid ? String.fromCodePoint(codePoint) : reference;
}

export function normalizeXmlName(value: string): string {
  return decodeXmlEntities(value.trim()).normalize('NFC');
}

export function xmlNamesEqual(a: string, b: string): boolean {
  return normalizeXmlName(a) === normalizeXmlName(b);
}

/**
 * Normalize an XML name that already came from parseXML. The parser has decoded
 * entities exactly once, so decoding again would collapse distinct legal names
 * such as `A &amp; B` and `A &amp;amp; B` onto the same selector.
 */
export function normalizeParsedXmlName(value: string): string {
  return value.trim().normalize('NFC');
}

export function parsedXmlNamesEqual(a: string, b: string): boolean {
  return normalizeParsedXmlName(a) === normalizeParsedXmlName(b);
}

export type ElementMatch = { start: number; end: number; text: string };

/**
 * Locate a `<tagName ... name="name" ...>...</tagName>` element. Returns its byte-agnostic
 * string offsets and text, or null when absent. `\b` after the tag name prevents matching a
 * different tag that shares a prefix (e.g. `<worksheets>` when asked for `<worksheet>`).
 *
 * The `name` selector is plain text; the serialized attribute is XML-escaped, so each
 * candidate's captured attribute value is entity-decoded and compared by string equality
 * (this also makes a name containing regex metacharacters match without escaping). The selector
 * is compared as-is after NFC/trim, never decoded again. The tag
 * name is still regex-escaped to guard against metacharacters in the tag.
 */
export function findElement(xml: string, tagName: string, name: string): ElementMatch | null {
  const openRe = new RegExp(
    `<${escapeRegExp(tagName)}\\b[^>]*?(?:^|\\s)name\\s*=\\s*(['"])(.*?)\\1[^>]*>`,
    'gi',
  );
  const wanted = normalizeParsedXmlName(name);
  let open: RegExpExecArray | null;
  while ((open = openRe.exec(xml)) !== null) {
    if (normalizeParsedXmlName(decodeXmlEntities(open[2])) !== wanted) {
      continue;
    }
    const start = open.index;
    const closeTag = `</${tagName}>`;
    const closeIdx = xml.indexOf(closeTag, start + open[0].length);
    if (closeIdx === -1) {
      return null;
    }
    const end = closeIdx + closeTag.length;
    return { start, end, text: xml.slice(start, end) };
  }
  return null;
}

/**
 * Parse the first (outer) element of an XML fragment: its tag name and entity-decoded
 * `name` attribute (`null` when the outer element has no `name`). Returns `null` when no
 * opening element tag is found. A leading `<?xml …?>` declaration or `<!-- … -->` comment
 * is skipped because the tag-name character class excludes `?` and `!`. Used to verify a
 * splice replacement matches its selector before overwriting a file.
 */
export function parseOuterElement(xml: string): { tagName: string; name: string | null } | null {
  const open = /<([A-Za-z_][\w.:-]*)\b([^>]*)>/.exec(xml);
  if (!open) {
    return null;
  }
  const tagName = open[1];
  const nameAttr = /(?:^|\s)name\s*=\s*(['"])(.*?)\1/.exec(open[2]);
  const name = nameAttr ? decodeXmlEntities(nameAttr[2]) : null;
  return { tagName, name };
}

/**
 * Replace the `<tagName name="name">...</tagName>` element with `replacement`, leaving the
 * rest of the document byte-for-byte intact. Returns null when the element is absent.
 */
export function replaceElement(
  xml: string,
  tagName: string,
  name: string,
  replacement: string,
): string | null {
  const match = findElement(xml, tagName, name);
  if (!match) {
    return null;
  }
  return xml.slice(0, match.start) + replacement + xml.slice(match.end);
}

/** UTF-8 byte-accurate slice [startByte, endByte) of `content`. */
export function sliceBytes(
  content: string,
  startByte?: number,
  endByte?: number,
): { text: string; bytes: number } {
  const buf = Buffer.from(content, 'utf8');
  const slice = buf.subarray(startByte ?? 0, endByte ?? buf.length);
  return { text: slice.toString('utf8'), bytes: slice.length };
}
