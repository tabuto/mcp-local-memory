import * as chrono from 'chrono-node';

// Recall "time tunnel" parsing. English is always supported; MEMORY_LANGUAGE=it
// (or "en,it") tries Italian first. chrono's Italian locale misses common
// casual phrases ("ieri", "la settimana scorsa", ...), so they are added here
// with the same semantics as chrono's English ones: a start instant relative
// to the reference time, no end.

type Offset = { days?: number; months?: number; years?: number };

const ITALIAN_RELATIVE: Array<[RegExp, Offset]> = [
    [/(?:l'\s?|l\s)?altro\s?ieri\b/i, { days: -2 }],
    [/\bieri\b/i, { days: -1 }],
    [/\b(?:la\s+)?(?:settimana\s+scorsa|scorsa\s+settimana)\b/i, { days: -7 }],
    [/\b(?:il\s+)?(?:mese\s+scorso|scorso\s+mese)\b/i, { months: -1 }],
    [/(?:\bl'\s?)?(?:\banno\s+scorso|\bscorso\s+anno)\b/i, { years: -1 }],
];

function buildItalianParser(): chrono.Chrono {
    const parser = chrono.it.casual.clone();
    for (const [regex, offset] of ITALIAN_RELATIVE) {
        parser.parsers.push({
            pattern: () => regex,
            extract: (context: any) => {
                const ref: Date = context.reference?.instant ?? context.refDate ?? new Date();
                const d = new Date(ref.getTime());
                if (offset.years) d.setFullYear(d.getFullYear() + offset.years);
                if (offset.months) d.setMonth(d.getMonth() + offset.months);
                if (offset.days) d.setDate(d.getDate() + offset.days);
                return context.createParsingComponents({
                    year: d.getFullYear(),
                    month: d.getMonth() + 1,
                    day: d.getDate(),
                    hour: d.getHours(),
                    minute: d.getMinutes(),
                    second: d.getSeconds(),
                });
            },
        });
    }
    return parser;
}

const languages = (process.env.MEMORY_LANGUAGE || 'en')
    .split(',')
    .map((l) => l.trim().toLowerCase());

const italianParser = languages.includes('it') ? buildItalianParser() : null;

export function parseTemporal(query: string, ref: Date = new Date()): chrono.ParsedResult[] {
    if (italianParser) {
        const it = italianParser.parse(query, ref, { forwardDate: false });
        if (it.length > 0) return it;
    }
    return chrono.parse(query, ref, { forwardDate: false });
}
