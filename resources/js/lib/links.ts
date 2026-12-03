/** Extensions that make "a.b" a file name, not a domain (apps.list, stack.sh, docker-compose.yml, db.sql …). */
const FILE_EXT = new Set(
    'sh list yml yaml md php conf json sql env log txt js mjs ts tsx jsx css scss lock gz tgz zip tar bak ini xml html htm csv tpl py rb go rs pem key crt pid sock out err dll exe'.split(' '),
);

const PATTERN = /\bhttps?:\/\/[^\s'"<>`]+|(?<![\w.@/-])(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,24}(?![\w-]|\.\w)(?::\d{2,5})?(?:\/[^\s'"<>`]*)?/gi;

export type Part = string | { text: string; url: string };

/** Split text into plain strings and URLs / bare domains (opened as https://). */
export function links(text: string): Part[] {
    const parts: Part[] = [];
    let last = 0;
    for (const m of text.matchAll(PATTERN)) {
        const raw = m[0].replace(/[.,;:)\]]+$/, ''); // trailing punctuation belongs to the sentence
        const isUrl = /^https?:\/\//i.test(raw);
        const host = raw.split(/[/:]/)[0].toLowerCase();
        if (!isUrl && FILE_EXT.has(host.split('.').pop()!)) continue;
        parts.push(text.slice(last, m.index), { text: raw, url: isUrl ? raw : `https://${raw}` });
        last = m.index + raw.length;
    }
    parts.push(text.slice(last));
    return parts.filter((p) => p !== '');
}
