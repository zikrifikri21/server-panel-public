import { Button } from '@/components/ui/button';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { BookOpen } from 'lucide-react';
import { ReactNode } from 'react';

/** `code` and **bold** inside a line. */
const inline = (text: string): ReactNode[] =>
    text.split(/(`[^`]+`|\*\*[^*]+\*\*)/).map((part, i) =>
        part.startsWith('`') && part.endsWith('`') && part.length > 1 ? (
            <code key={i} className="bg-muted rounded px-1 py-0.5 font-mono text-[0.85em]">
                {part.slice(1, -1)}
            </code>
        ) : part.startsWith('**') && part.endsWith('**') && part.length > 3 ? (
            <strong key={i}>{part.slice(2, -2)}</strong>
        ) : (
            part
        ),
    );

/** `| a | b |` -> cells; a `` `code | with pipe` `` stays one cell. */
const cells = (row: string) =>
    row
        .trim()
        .replace(/^\||\|$/g, '')
        .split(/\|(?=(?:[^`]*`[^`]*`)*[^`]*$)/)
        .map((c) => c.trim());

/**
 * ponytail: just the markdown stack-kit's README uses (#-headings, - lists, | tables |, ``` blocks, `code`, **bold**);
 * a markdown library once the README needs links or nesting.
 */
export function Markdown({ source }: { source: string }) {
    const out: ReactNode[] = [];
    const lines = source.replace(/\r/g, '').split('\n');
    let para: string[] = [];
    let list: string[] = [];
    const flush = () => {
        if (para.length) out.push(<p key={out.length}>{inline(para.join(' '))}</p>);
        if (list.length)
            out.push(
                <ul key={out.length} className="list-disc space-y-1 pl-5">
                    {list.map((item, i) => (
                        <li key={i}>{inline(item)}</li>
                    ))}
                </ul>,
            );
        para = [];
        list = [];
    };

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith('```')) {
            flush();
            const code: string[] = [];
            while (++i < lines.length && !lines[i].startsWith('```')) code.push(lines[i]);
            out.push(
                <pre key={out.length} className="overflow-x-auto rounded-lg bg-neutral-950 p-3 font-mono text-xs leading-relaxed text-neutral-100">
                    {code.join('\n')}
                </pre>,
            );
        } else if (line.startsWith('|')) {
            flush();
            const rows: string[][] = [];
            for (; i < lines.length && lines[i].startsWith('|'); i++) {
                if (!/^\|[\s|:-]+\|?$/.test(lines[i].trim())) rows.push(cells(lines[i])); // skip the |---| row
            }
            i--;
            const [head, ...body] = rows;
            out.push(
                <div key={out.length} className="overflow-x-auto rounded-lg border">
                    <table className="w-full text-left text-xs">
                        <thead className="bg-muted/50">
                            <tr>
                                {head.map((c, j) => (
                                    <th key={j} className="px-2 py-1.5 font-medium">
                                        {inline(c)}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody>
                            {body.map((r, k) => (
                                <tr key={k} className="border-t align-top">
                                    {r.map((c, j) => (
                                        <td key={j} className="px-2 py-1.5">
                                            {inline(c)}
                                        </td>
                                    ))}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>,
            );
        } else if (/^#{1,3} /.test(line)) {
            flush();
            const level = line.indexOf(' ');
            const text = inline(line.slice(level + 1));
            out.push(
                level === 1 ? (
                    <h2 key={out.length} className="text-lg font-semibold">
                        {text}
                    </h2>
                ) : (
                    <h3 key={out.length} className="mt-2 border-b pb-1 font-semibold">
                        {text}
                    </h3>
                ),
            );
        } else if (/^[-*] /.test(line)) {
            if (para.length) flush();
            list.push(line.slice(2));
        } else if (list.length && /^\s+\S/.test(line)) {
            list[list.length - 1] += ` ${line.trim()}`; // wrapped list item
        } else if (!line.trim()) {
            flush();
        } else {
            if (list.length) flush();
            para.push(line.trim());
        }
    }
    flush();

    return <div className="grid gap-3 text-sm leading-relaxed">{out}</div>;
}

/** Right-side drawer with stack-kit's README: setup, apps.list format, commands. */
export function StackDocs({ readme }: { readme: string | null }) {
    return (
        <Sheet>
            <SheetTrigger asChild>
                <Button size="sm" variant="outline">
                    <BookOpen /> Dokumentasi
                </Button>
            </SheetTrigger>
            <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-2xl">
                <SheetHeader>
                    <SheetTitle>Dokumentasi stack.sh</SheetTitle>
                    <SheetDescription>
                        Setup, format apps.list dan daftar perintah. Di Terminal panel, `stack.sh …` bisa diketik langsung.
                    </SheetDescription>
                </SheetHeader>
                {readme ? (
                    <Markdown source={readme} />
                ) : (
                    <p className="text-muted-foreground text-sm">README.md tidak ditemukan di sebelah stack.sh lokal.</p>
                )}
            </SheetContent>
        </Sheet>
    );
}
