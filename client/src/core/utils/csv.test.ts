import { describe, expect, it } from 'vitest';
import { csvCell, csvDocument, parseCsv } from './csv';

describe('csv serialization', () => {
    it('quotes structural characters and neutralizes spreadsheet formulas', () => {
        expect(csvCell('a,b')).toBe('"a,b"');
        expect(csvCell('say "hi"')).toBe('"say ""hi"""');
        expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
        expect(csvCell(null)).toBe('');
    });

    it.each([-42, -3.25, -1e21, 0, 42])('serializes the finite number %s as numeric text', (value) => {
        expect(csvCell(value)).toBe(String(value));
    });

    it('retains the safety prefix for signed text, non-finite values and column names', () => {
        expect(csvCell('-42')).toBe("'-42");
        expect(csvCell(-Infinity)).toBe("'-Infinity");
        expect(csvDocument(['-amount', '+label', '@tag', '=name'], []))
            .toBe("'-amount,'+label,'@tag,'=name");
    });

    it('serializes headers and rows with CRLF delimiters', () => {
        expect(csvDocument(['name', 'value,raw'], [['Ada', 'line\nnext']]))
            .toBe('name,"value,raw"\r\nAda,"line\nnext"');
    });

    it('round-trips numbers, guarded strings, JSON text, Unicode and multiline values with the actual parser', async () => {
        const note = 'quoted "value", on one line\nnext line';
        const payload = { name: 'Nguyễn', labels: ['a,b', '"quoted"'] };
        const csv = csvDocument(
            ['amount', 'fraction', 'positive', 'zero', '-label', 'name', 'note', 'payload', 'empty', 'missing'],
            [[-42, -3.25, 17, 0, '-42', 'Nguyễn 🧪', note, payload, '', null]],
        );
        const data = new TextEncoder().encode(csv).buffer;

        await expect(parseCsv(data)).resolves.toEqual([{
            amount: -42,
            fraction: -3.25,
            positive: 17,
            zero: 0,
            "'-label": "'-42",
            name: 'Nguyễn 🧪',
            note,
            payload: JSON.stringify(payload),
            empty: '',
            missing: '',
        }]);
    });

    it('parses quoted CSV fields without splitting embedded commas', async () => {
        const csv = 'name,note\r\nAda,"one,two"';
        const data = new TextEncoder().encode(csv).buffer;
        await expect(parseCsv(data)).resolves.toEqual([{ name: 'Ada', note: 'one,two' }]);
    });
});
