import { DOMParser } from '@xmldom/xmldom';

import { readZipEntry } from '../../../dataApps/extractZip.js';
import { ArgsValidationError } from '../../../errors/mcpToolError.js';
import { getExceptionMessage } from '../../../utils/getExceptionMessage.js';

const MAX_TWB_BYTES = 256 * 1024 * 1024;

/**
 * Returns the distinct server addresses of the workbook's connections to published data sources
 * (`class='sqlproxy'`). The Publish Workbook request matches each credential to the workbook's
 * connections by server address, so one entry per server covers every data source on it.
 */
export function findPublishedDataSourceServers(fileType: 'twb' | 'twbx', bytes: Buffer): string[] {
  const twbXml = fileType === 'twb' ? bytes : readRootTwb(bytes);

  let doc;
  try {
    doc = new DOMParser({ errorHandler: () => {} }).parseFromString(
      twbXml.toString('utf8'),
      'text/xml',
    );
  } catch (error) {
    throw new ArgsValidationError(
      `Could not read the workbook XML to find published data source connections: ${getExceptionMessage(error)}`,
    );
  }

  const servers = new Set<string>();
  const connections = doc.getElementsByTagName('connection');
  for (let index = 0; index < connections.length; index++) {
    const connection = connections[index];
    const server = connection.getAttribute('server');
    if (connection.getAttribute('class') === 'sqlproxy' && server) {
      servers.add(server);
    }
  }
  return [...servers];
}

function readRootTwb(twbx: Buffer): Buffer {
  let twb: Buffer | undefined;
  try {
    twb = readZipEntry(
      twbx,
      (name) => !/[/\\]/.test(name) && name.toLowerCase().endsWith('.twb'),
      MAX_TWB_BYTES,
    );
  } catch (error) {
    throw new ArgsValidationError(
      `Could not read the workbook inside the TWBX file: ${getExceptionMessage(error)}`,
    );
  }
  if (!twb) {
    throw new ArgsValidationError('The TWBX file does not contain a .twb workbook at its root.');
  }
  return twb;
}
