/**
 * Turns a web page into plain text and picks the parts that bear on a question. Deliberately
 * simple: no page is rendered and no script runs.
 */

const ENTITIES: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', hellip: '...',
    lsquo: "'", rsquo: "'", ldquo: '"', rdquo: '"', copy: '(c)', reg: '(R)', trade: '(TM)', deg: '°', euro: '€', pound: '£',
};

export function decodeEntities(text: string): string {
    return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, code: string) => {
        if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
        const point = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
        if (!Number.isFinite(point) || point <= 0 || point > 0x10ffff) return '';
        try {
            return String.fromCodePoint(point);
        } catch {
            return '';
        }
    });
}

/** Parts of a page that are never its content. */
const DROPPED = ['script', 'style', 'noscript', 'svg', 'template', 'iframe', 'nav', 'footer', 'header', 'aside', 'form', 'button', 'select', 'figure', 'dialog'];

function removeBlocks(html: string): string {
    let out = html.replace(/<!--[\s\S]*?-->/g, ' ');
    for (const tag of DROPPED) {
        out = out.replace(new RegExp(`<${tag}\\b[\\s\\S]*?</${tag}\\s*>`, 'gi'), ' ');
    }
    return out;
}

function toText(html: string): string {
    return decodeEntities(
        html
            .replace(/<(br|hr)\b[^>]*>/gi, '\n')
            .replace(/<\/(p|div|li|ul|ol|h[1-6]|tr|table|section|article|blockquote|pre|dd|dt)\s*>/gi, '\n')
            .replace(/<[^>]*>/g, ' ')
    )
        .replace(/[ \t\r\f\v\u00a0]+/g, ' ')
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)
        .join('\n');
}

export function htmlToText(html: string): { title: string; text: string } {
    const title = toText(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '').replace(/\n/g, ' ').slice(0, 200);
    const cleaned = removeBlocks(html.replace(/<head\b[\s\S]*?<\/head\s*>/i, ' '));
    // The main part of the page, when the page marks one and it is not just a stub.
    for (const tag of ['article', 'main']) {
        const inner = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*)</${tag}\\s*>`, 'i').exec(cleaned)?.[1];
        if (inner) {
            const text = toText(inner);
            if (text.length > 600) return { title, text };
        }
    }
    return { title, text: toText(cleaned) };
}

const STOPWORDS = new Set('the a an and or of to in on for with is are was were be been by at as it its this that these those from what who when where why how which did does do has have had not about into than then'.split(' '));

export function queryTerms(query: string): string[] {
    return [...new Set((query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) || []).filter(word => !STOPWORDS.has(word)))];
}

/**
 * The paragraphs of `text` that mention the most words of the query, in their original order,
 * within `maxChars`. Falls back to the start of the text when nothing matches.
 */
export function pickPassages(text: string, query: string, maxChars: number): string {
    const paragraphs = text.split('\n').filter(line => line.length >= 40);
    if (paragraphs.length === 0) return text.slice(0, maxChars).trim();
    const terms = queryTerms(query);
    const scored = paragraphs.map((paragraph, index) => {
        const lower = paragraph.toLowerCase();
        const hits = terms.filter(term => lower.includes(term)).length;
        // Earlier paragraphs win ties: the top of a page usually states the point.
        return { paragraph, index, score: hits - index / (paragraphs.length * 10) };
    });
    const chosen: typeof scored = [];
    let used = 0;
    for (const item of [...scored].sort((a, b) => b.score - a.score)) {
        if (terms.length > 0 && item.score <= 0 && chosen.length > 0) break;
        const room = maxChars - used;
        if (room < 80 && chosen.length > 0) break;
        if (room <= 3) break;
        const piece = item.paragraph.length > room ? { ...item, paragraph: `${item.paragraph.slice(0, room - 3).trimEnd()}...` } : item;
        chosen.push(piece);
        used += piece.paragraph.length + 1;
    }
    return chosen.sort((a, b) => a.index - b.index).map(item => item.paragraph).join('\n');
}
