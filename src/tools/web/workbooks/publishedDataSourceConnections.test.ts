import { ZipArchive } from 'archiver';

import { ArgsValidationError } from '../../../errors/mcpToolError.js';
import { findPublishedDataSourceServers } from './publishedDataSourceConnections.js';

const twb = `<?xml version='1.0' encoding='utf-8' ?>
<workbook version='18.1'>
  <datasources>
    <datasource name='Parameters' />
    <datasource caption='Superstore' name='sqlproxy.1'>
      <connection channel='https' class='sqlproxy' dbname='Superstore' server='tableau.example.com' />
    </datasource>
    <datasource caption='Orders' name='sqlproxy.2'>
      <connection channel='https' class='sqlproxy' dbname='Orders' server='tableau.example.com' />
    </datasource>
    <datasource caption='Targets' name='sqlproxy.3'>
      <connection channel='http' class='sqlproxy' dbname='Targets' server='other &amp; host' />
    </datasource>
    <datasource caption='Local' name='federated.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection name='excel'>
            <connection class='excel-direct' filename='Data/Sales.xlsx' server='ignored' />
          </named-connection>
        </named-connections>
      </connection>
    </datasource>
  </datasources>
</workbook>`;

async function zip(entries: Array<{ name: string; data: string }>): Promise<Buffer> {
  const archive = new ZipArchive();
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve());
    archive.on('error', reject);
  });
  for (const entry of entries) {
    archive.append(entry.data, { name: entry.name });
  }
  void archive.finalize();
  await done;
  return Buffer.concat(chunks);
}

describe('findPublishedDataSourceServers', () => {
  it('returns each published data source server once', () => {
    expect(findPublishedDataSourceServers('twb', Buffer.from(twb))).toEqual([
      'tableau.example.com',
      'other & host',
    ]);
  });

  it('returns no servers when the workbook has no published data sources', () => {
    const local =
      "<workbook><datasources><datasource name='federated.1'><connection class='federated' /></datasource></datasources></workbook>";

    expect(findPublishedDataSourceServers('twb', Buffer.from(local))).toEqual([]);
  });

  it('reads the root workbook of a TWBX file', async () => {
    const twbx = await zip([
      { name: 'Data/Extracts/nested.twb', data: '<workbook />' },
      { name: 'Superstore.twb', data: twb },
      { name: 'Packages/app/index.html', data: '<html />' },
    ]);

    expect(findPublishedDataSourceServers('twbx', twbx)).toEqual([
      'tableau.example.com',
      'other & host',
    ]);
  });

  it('rejects a TWBX file without a root workbook', async () => {
    const twbx = await zip([{ name: 'Data/nested.twb', data: twb }]);

    expect(() => findPublishedDataSourceServers('twbx', twbx)).toThrow(
      new ArgsValidationError('The TWBX file does not contain a .twb workbook at its root.'),
    );
  });

  it('rejects a TWBX file that is not a zip', () => {
    expect(() => findPublishedDataSourceServers('twbx', Buffer.from(twb))).toThrow(
      ArgsValidationError,
    );
  });
});
