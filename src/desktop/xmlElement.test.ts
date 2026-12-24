import { DOMParser } from '@xmldom/xmldom';

import {
  decodeXmlEntities,
  findElement,
  parsedXmlAttributeValue,
  parseOuterElement,
  replaceElement,
  sliceBytes,
} from './xmlElement.js';

const WORKBOOK =
  '<workbook>' +
  '<worksheets>' +
  '<worksheet name="Sales"><table><rows>[x]</rows></table></worksheet>' +
  '<worksheet name="Profit"><table><rows>[y]</rows></table></worksheet>' +
  '</worksheets>' +
  '<dashboards><dashboard name="Main"><zones><zone name="Sales"/></zones></dashboard></dashboards>' +
  '</workbook>';

describe('xmlElement', () => {
  describe('parsedXmlAttributeValue', () => {
    it.each([
      'a\r\nb',
      'a\r\u0085b',
      'a\rb\nc\td',
      'a\u0085b\u2028c\u2029d',
      'a&#10;b&#13;c&#9;d&#x2028;e',
      'A &amp;amp; B &lt;&gt;&quot;&apos;',
      'a&#x26;#10;b&#38;#x41;c&#x26;amp;d&#x26;lt;',
    ])('reads %j as the parser does', (raw) => {
      const parsed = new DOMParser()
        .parseFromString(`<a v="${raw}"/>`, 'text/xml')
        .documentElement?.getAttribute('v');
      expect(parsedXmlAttributeValue(raw)).toBe(parsed);
    });
  });

  describe('findElement', () => {
    it('extracts a named worksheet element by name', () => {
      const match = findElement(WORKBOOK, 'worksheet', 'Sales');
      expect(match).not.toBeNull();
      expect(match!.text).toBe(
        '<worksheet name="Sales"><table><rows>[x]</rows></table></worksheet>',
      );
    });

    it('extracts a named dashboard element by name', () => {
      const match = findElement(WORKBOOK, 'dashboard', 'Main');
      expect(match).not.toBeNull();
      expect(match!.text).toContain('<zone name="Sales"/>');
      expect(match!.text.startsWith('<dashboard name="Main">')).toBe(true);
    });

    it('returns null when the named element is absent', () => {
      expect(findElement(WORKBOOK, 'worksheet', 'Nope')).toBeNull();
    });

    it('does not match the plural <worksheets> container when asked for <worksheet>', () => {
      const match = findElement(WORKBOOK, 'worksheet', 'Sales');
      expect(match!.text.startsWith('<worksheet name="Sales">')).toBe(true);
    });

    it('matches single-quoted name attributes', () => {
      const xml = "<workbook><worksheet name='Sales'><a/></worksheet></workbook>";
      const match = findElement(xml, 'worksheet', 'Sales');
      expect(match!.text).toBe("<worksheet name='Sales'><a/></worksheet>");
    });

    it('matches a plain-text selector against an XML-escaped name attribute', () => {
      // The selector is a plain name; the serialized attribute is XML-escaped.
      const xml = '<workbook><worksheet name="Sales &amp; Profit"><a/></worksheet></workbook>';
      const match = findElement(xml, 'worksheet', 'Sales & Profit');
      expect(match).not.toBeNull();
      expect(match!.text).toBe('<worksheet name="Sales &amp; Profit"><a/></worksheet>');
    });

    it('does not decode the selector: `A &amp; B` no longer matches `A & B`', () => {
      const xml = '<workbook><worksheet name="Sales &amp; Profit"><a/></worksheet></workbook>';
      expect(findElement(xml, 'worksheet', 'Sales &amp; Profit')).toBeNull();
    });

    it('matches a name that is literally `A &amp; B` only by its serialized form', () => {
      const xml = '<workbook><worksheet name="A &amp;amp; B"><a/></worksheet></workbook>';
      expect(findElement(xml, 'worksheet', 'A &amp; B')).not.toBeNull();
      expect(findElement(xml, 'worksheet', 'A & B')).toBeNull();
    });

    it('does not match an attribute that merely ends in `name` (foo-name=)', () => {
      const xml = '<workbook><worksheet data-name="Sales"><a/></worksheet></workbook>';
      expect(findElement(xml, 'worksheet', 'Sales')).toBeNull();
    });

    it('does not throw on an out-of-range numeric reference; it stays literal text', () => {
      const xml =
        '<workbook><worksheet name="X &#x110000; &#99999999999; &#xD800;"><a/></worksheet></workbook>';
      expect(findElement(xml, 'worksheet', 'X &#x110000; &#99999999999; &#xD800;')).not.toBeNull();
      expect(findElement(xml, 'worksheet', 'nope')).toBeNull();
      expect(decodeXmlEntities('&#x110000;&#xD800;&#65;')).toBe('&#x110000;&#xD800;A');
    });

    it('decodes each reference once, so a decoded & never starts another', () => {
      expect(decodeXmlEntities('&#x26;#10;&#x26;#x41;&#38;lt;&amp;amp;')).toBe(
        '&#10;&#x41;&lt;&amp;',
      );
    });

    it('decodes <, >, and quote entities in the name attribute before matching', () => {
      const xml =
        '<workbook><worksheet name="A &lt;b&gt; &quot;c&quot;"><a/></worksheet></workbook>';
      const match = findElement(xml, 'worksheet', 'A <b> "c"');
      expect(match).not.toBeNull();
    });

    it('matches a name containing regex metacharacters (escape guard intact)', () => {
      const xml = '<workbook><worksheet name="Q3.(a)[b]"><a/></worksheet></workbook>';
      expect(findElement(xml, 'worksheet', 'Q3.(a)[b]')).not.toBeNull();
      // A different literal must not match via regex interpretation of the metachars.
      expect(findElement(xml, 'worksheet', 'Q3XaXbX')).toBeNull();
    });
  });

  describe('replaceElement', () => {
    it('replaces only the targeted element, leaving siblings intact', () => {
      const replaced = replaceElement(
        WORKBOOK,
        'worksheet',
        'Sales',
        '<worksheet name="Sales"><table><rows>[z]</rows></table></worksheet>',
      );
      expect(replaced).not.toBeNull();
      expect(replaced).toContain('<rows>[z]</rows>');
      expect(replaced).toContain('<worksheet name="Profit">');
      expect(replaced).not.toContain('<rows>[x]</rows>');
    });

    it('returns null when the element to replace is absent', () => {
      expect(replaceElement(WORKBOOK, 'worksheet', 'Nope', '<worksheet name="Nope"/>')).toBeNull();
    });

    it('matches a plain-text selector against an XML-escaped name attribute', () => {
      const xml =
        '<workbook>' +
        '<worksheet name="Sales &amp; Profit"><rows>[x]</rows></worksheet>' +
        '<worksheet name="Other"><rows>[y]</rows></worksheet>' +
        '</workbook>';
      const replaced = replaceElement(
        xml,
        'worksheet',
        'Sales & Profit',
        '<worksheet name="Sales &amp; Profit"><rows>[z]</rows></worksheet>',
      );
      expect(replaced).not.toBeNull();
      expect(replaced).toContain('<rows>[z]</rows>');
      expect(replaced).toContain('<worksheet name="Other">');
      expect(replaced).not.toContain('<rows>[x]</rows>');
    });
  });

  describe('parseOuterElement', () => {
    it('returns the outer tag name and decoded name attribute', () => {
      const parsed = parseOuterElement("<worksheet name='Sales'><table/></worksheet>");
      expect(parsed).toEqual({ tagName: 'worksheet', name: 'Sales' });
    });

    it('decodes entities in the outer name attribute', () => {
      const parsed = parseOuterElement('<worksheet name="Sales &amp; Profit"><a/></worksheet>');
      expect(parsed).toEqual({ tagName: 'worksheet', name: 'Sales & Profit' });
    });

    it('ignores a data-name attribute when reading the outer name', () => {
      expect(parseOuterElement('<worksheet data-name="X" name="Y"><a/></worksheet>')?.name).toBe(
        'Y',
      );
      expect(parseOuterElement('<worksheet data-name="X"><a/></worksheet>')?.name).toBeNull();
    });

    it('reports a null name when the outer element has no name attribute', () => {
      const parsed = parseOuterElement('<worksheet><table/></worksheet>');
      expect(parsed).toEqual({ tagName: 'worksheet', name: null });
    });

    it('skips a leading XML declaration and matches the first element', () => {
      const parsed = parseOuterElement(
        '<?xml version="1.0"?>\n<dashboard name="Main"><zones/></dashboard>',
      );
      expect(parsed).toEqual({ tagName: 'dashboard', name: 'Main' });
    });

    it('returns null when there is no element', () => {
      expect(parseOuterElement('   ')).toBeNull();
    });
  });

  describe('sliceBytes', () => {
    it('returns a byte-accurate slice of the content', () => {
      expect(sliceBytes('abcdef', 2, 4)).toEqual({ text: 'cd', bytes: 2 });
    });

    it('defaults start to 0 and end to the length', () => {
      expect(sliceBytes('abcdef')).toEqual({ text: 'abcdef', bytes: 6 });
      expect(sliceBytes('abcdef', 3)).toEqual({ text: 'def', bytes: 3 });
    });

    it('counts UTF-8 bytes, not characters, for multi-byte content', () => {
      expect(sliceBytes('aéb', 0, 3)).toEqual({ text: 'aé', bytes: 3 });
    });

    it('reports the bytes cut when a boundary splits a multi-byte character', () => {
      expect(sliceBytes('aéb', 0, 2).bytes).toBe(2);
    });

    it('clamps the byte count to the end of the content', () => {
      expect(sliceBytes('aé', 1, 100)).toEqual({ text: 'é', bytes: 2 });
    });
  });
});
