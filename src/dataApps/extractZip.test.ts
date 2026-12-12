import { ZipArchive } from 'archiver';

import { listZipEntryNames, readZipEntry } from './extractZip.js';

type Entry =
  { name: string; data: string; store?: boolean } | { name: string; symlinkTarget: string };

async function zip(entries: Entry[]): Promise<Buffer> {
  const archive = new ZipArchive();
  const chunks: Buffer[] = [];
  const done = new Promise<void>((resolve, reject) => {
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', () => resolve());
    archive.on('error', reject);
  });
  for (const entry of entries) {
    if ('symlinkTarget' in entry) {
      archive.symlink(entry.name, entry.symlinkTarget);
    } else {
      archive.append(entry.data, { name: entry.name, store: entry.store });
    }
  }
  void archive.finalize();
  await done;
  return Buffer.concat(chunks);
}

/** Rewrites the first central-directory entry's declared uncompressed size. */
function setDeclaredSize(buf: Buffer, size: number): Buffer {
  const patched = Buffer.from(buf);
  let eocd = patched.length - 22;
  while (patched.readUInt32LE(eocd) !== 0x06054b50) {
    eocd--;
  }
  patched.writeUInt32LE(size, patched.readUInt32LE(eocd + 16) + 24);
  return patched;
}

describe('listZipEntryNames', () => {
  it('lists entries and leaves out symlinks', async () => {
    const buf = await zip([
      { name: 'Book.twb', data: '<workbook />' },
      { name: 'Data/a.csv', data: 'a' },
      { name: 'Link.twb', symlinkTarget: '/etc/passwd' },
    ]);

    expect(listZipEntryNames(buf)).toEqual(['Book.twb', 'Data/a.csv']);
  });
});

describe('readZipEntry', () => {
  it('reads a deflated entry', async () => {
    const buf = await zip([{ name: 'Book.twb', data: '<workbook>'.padEnd(5000, ' ') }]);

    expect(readZipEntry(buf, 'Book.twb', 10_000).toString()).toBe('<workbook>'.padEnd(5000, ' '));
  });

  it('reads a stored entry', async () => {
    const buf = await zip([{ name: 'Book.twb', data: '<workbook />', store: true }]);

    expect(readZipEntry(buf, 'Book.twb', 100).toString()).toBe('<workbook />');
  });

  it('throws when no entry has the name', async () => {
    const buf = await zip([{ name: 'Book.twb', data: '<workbook />' }]);

    expect(() => readZipEntry(buf, 'book.twb', 100)).toThrow('ZIP entry not found: book.twb');
  });

  it('does not read a symlink', async () => {
    const buf = await zip([{ name: 'Book.twb', symlinkTarget: '/etc/passwd' }]);

    expect(() => readZipEntry(buf, 'Book.twb', 100)).toThrow('ZIP entry not found');
  });

  it('rejects an entry whose declared size is over the limit', async () => {
    const buf = await zip([{ name: 'Book.twb', data: 'x'.repeat(200) }]);

    expect(() => readZipEntry(buf, 'Book.twb', 100)).toThrow('ZIP entry is too large: Book.twb');
  });

  it('stops inflating an entry that is larger than its declared size', async () => {
    const buf = setDeclaredSize(await zip([{ name: 'Book.twb', data: 'x'.repeat(100_000) }]), 10);

    expect(() => readZipEntry(buf, 'Book.twb', 1_000)).toThrow();
  });
});
