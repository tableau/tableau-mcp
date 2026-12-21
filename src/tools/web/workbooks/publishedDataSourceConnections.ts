import { listZipEntryNames, readZipEntry } from '../../../dataApps/extractZip.js';
import { ArgsValidationError } from '../../../errors/mcpToolError.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';

// Bounds the memory a single publish can take on a shared server.
export const MAX_WORKBOOK_XML_BYTES = 64 * 1024 * 1024;

export type PublishedDataSourceScan = {
  /** Distinct `server` values of the workbook's connections to published data sources. */
  servers: string[];
  /** Number of published data source connections that have no `server` attribute. */
  connectionsWithoutServer: number;
};

/**
 * Finds the workbook's connections to published data sources (`class='sqlproxy'`). The Publish
 * Workbook request matches each credential to the workbook's connections by server address, so
 * one entry per server covers every data source on it.
 *
 * Scans `<connection>` start tags instead of parsing the whole document: only two attributes are
 * needed, and a full DOM of an untrusted workbook would cost many times its size in memory.
 */
export function scanPublishedDataSourceConnections(
  fileType: 'twb' | 'twbx',
  bytes: Buffer,
): PublishedDataSourceScan {
  const xmlBytes = fileType === 'twb' ? bytes : readRootTwb(bytes);
  if (xmlBytes.length > MAX_WORKBOOK_XML_BYTES) {
    throw new ArgsValidationError(
      `The workbook XML is larger than ${MAX_WORKBOOK_XML_BYTES / (1024 * 1024)} MB, so its published data source connections cannot be read.`,
    );
  }

  const servers = new Set<string>();
  let connectionsWithoutServer = 0;
  for (const tag of connectionStartTags(decodeWorkbookXml(xmlBytes))) {
    const attributes = parseAttributes(tag);
    if (attributes.get('class') !== 'sqlproxy') {
      continue;
    }
    const server = attributes.get('server');
    if (server) {
      servers.add(server);
    } else {
      connectionsWithoutServer++;
    }
  }

  return { servers: [...servers], connectionsWithoutServer };
}

/**
 * Yields the attribute text of each `<connection ...>` start tag. Single forward pass: a tag that
 * never closes ends the scan, so crafted input cannot make it backtrack.
 */
function* connectionStartTags(xml: string): Generator<string> {
  let position = 0;
  for (;;) {
    const start = xml.indexOf('<connection', position);
    if (start === -1) {
      return;
    }
    const attributesStart = start + '<connection'.length;
    const next = xml[attributesStart];
    if (
      next !== ' ' &&
      next !== '\t' &&
      next !== '\n' &&
      next !== '\r' &&
      next !== '>' &&
      next !== '/'
    ) {
      // Another element, e.g. <connection-customization>.
      position = attributesStart;
      continue;
    }
    let quote: string | undefined;
    let end = attributesStart;
    for (; end < xml.length; end++) {
      const character = xml[end];
      if (quote) {
        if (character === quote) {
          quote = undefined;
        }
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        break;
      }
    }
    if (end >= xml.length) {
      return;
    }
    yield xml.slice(attributesStart, end);
    position = end + 1;
  }
}

/** Decodes UTF-8 (with or without a byte order mark) or, when it has a byte order mark, UTF-16. */
function decodeWorkbookXml(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return bytes.subarray(2).toString('utf16le');
  }
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return Buffer.from(bytes.subarray(2)).swap16().toString('utf16le');
  }
  return bytes.toString('utf8');
}

/**
 * Zip errors can quote entry names from the uploaded file, and tool errors reach the model, so
 * keep that text short and free of control characters.
 */
function untrustedText(text: string): string {
  const cleaned = Array.from(text)
    .map((character) => {
      const codePoint = character.codePointAt(0) ?? 0;
      return codePoint < 32 || codePoint === 127 ? ' ' : character;
    })
    .join('');
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
}

function readRootTwb(twbx: Buffer): Buffer {
  try {
    // Tableau Server opens the TWBX's root `.twb` (exact case), so read the same one.
    const rootTwbs = listZipEntryNames(twbx).filter(
      (name) => !/[/\\]/.test(name) && name.endsWith('.twb'),
    );
    if (rootTwbs.length !== 1) {
      throw new ArgsValidationError(
        rootTwbs.length === 0
          ? 'The TWBX file does not contain a .twb workbook at its root.'
          : 'The TWBX file contains more than one .twb workbook at its root.',
      );
    }
    return readZipEntry(twbx, rootTwbs[0], MAX_WORKBOOK_XML_BYTES);
  } catch (error) {
    if (error instanceof ArgsValidationError) {
      throw error;
    }
    throw new ArgsValidationError(
      `Could not read the workbook inside the TWBX file: ${untrustedText(getExceptionMessage(error))}`,
    );
  }
}

function parseAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  const attribute = /\s*([^\s=/>]+)\s*=\s*(?:'([^']*)'|"([^"]*)")/y;
  let match: RegExpExecArray | null;
  while ((match = attribute.exec(tag)) !== null) {
    attributes.set(match[1], decodeXmlEntities(match[2] ?? match[3]));
  }
  return attributes;
}

function decodeXmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (entity, body: string) => {
      if (body.startsWith('#')) {
        const codePoint = body.startsWith('#x')
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : entity;
      }
      return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[body] ?? entity;
    },
  );
}
