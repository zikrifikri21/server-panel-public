import { api, ApiError } from '@/lib/api';
import { links } from '@/lib/links';
import { cn } from '@/lib/utils';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal as XTerm, type ITerminalOptions } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from './ui/button';

const OPTIONS: ITerminalOptions = {
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    fontSize: 12,
    lineHeight: 1.25,
    scrollback: 10000,
    theme: { background: '#0a0a0a', foreground: '#e5e5e5' },
};

/** xterm.js in a div that follows its size; URLs and domains open with Ctrl/⌘+click (links.ts, same rules as before). */
function useXterm(options: ITerminalOptions) {
    const host = useRef<HTMLDivElement>(null);
    const [term, setTerm] = useState<XTerm>();

    useEffect(() => {
        const t = new XTerm({ ...OPTIONS, ...options });
        const fit = new FitAddon();
        t.loadAddon(fit);
        t.open(host.current!);
        fit.fit();
        const provider = t.registerLinkProvider({
            provideLinks(y, done) {
                const line = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? '';
                let x = 0;
                const found = [];
                // ponytail: one cell per character; wide (CJK/emoji) text before a link shifts its hit area
                for (const part of links(line)) {
                    if (typeof part === 'string') {
                        x += part.length;
                        continue;
                    }
                    const url = part.url;
                    found.push({
                        range: { start: { x: x + 1, y }, end: { x: x + part.text.length, y } },
                        text: part.text,
                        activate: (e: MouseEvent) => (e.ctrlKey || e.metaKey) && window.open(url, '_blank', 'noopener'),
                    });
                    x += part.text.length;
                }
                done(found.length ? found : undefined);
            },
        });
        const resize = new ResizeObserver(() => fit.fit());
        resize.observe(host.current!);
        setTerm(t);
        return () => {
            resize.disconnect();
            provider.dispose();
            t.dispose();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return { host, term };
}

/** Read-only output (deploy, logs, command results); ANSI colors render. Appends when `text` grows, redraws otherwise. */
export function TerminalView({ text, className }: { text: string; className?: string }) {
    const { host, term } = useXterm({ convertEol: true, disableStdin: true, cursorBlink: false });
    const shown = useRef('');

    useEffect(() => {
        if (!term) return;
        if (text.startsWith(shown.current)) {
            term.write(text.slice(shown.current.length));
        } else {
            term.reset();
            term.write('\x1b[?25l' + text); // no cursor in an output view
        }
        shown.current = text;
    }, [term, text]);

    return <div ref={host} className={cn('h-[28rem] overflow-hidden rounded-lg bg-neutral-950 p-2', className)} />;
}

/**
 * Interactive login shell (root hosts) over a WebSocket to scripts/terminal-server.mjs, which runs the real `ssh` in
 * a local PTY: keystrokes go straight to ssh, resizes follow the panel. Ends on `exit` or when the page closes.
 */
export function Shell({ base, className }: { base: string; className?: string }) {
    const { host, term } = useXterm({ cursorBlink: true, fontSize: 13 });
    const [session, setSession] = useState(0);
    const [closed, setClosed] = useState(false);

    // like Windows Terminal: Ctrl+V / Ctrl+Shift+V paste (xterm would send ^V), Ctrl+C copies when text is selected (else
    // it stays ^C). Returning false leaves the key to the browser: its paste / copy event reaches xterm's own handlers,
    // which also works on plain http (no navigator.clipboard there).
    useEffect(() => {
        term?.attachCustomKeyEventHandler((e) => {
            if (e.type !== 'keydown' || !(e.ctrlKey || e.metaKey) || e.altKey) return true;
            const key = e.key.toLowerCase();
            return !(key === 'v' || (key === 'c' && !e.shiftKey && term.hasSelection()));
        });
    }, [term]);

    useEffect(() => {
        if (!term) return;
        let ws: WebSocket | undefined;
        let gone = false;
        setClosed(false);
        term.reset();
        term.focus();
        api<{ url: string }>(`${base}/tty/token`)
            .then(({ url }) => {
                if (gone) return;
                ws = new WebSocket(`${url}&cols=${term.cols}&rows=${term.rows}`);
                ws.onmessage = (e) => term.write(e.data);
                ws.onclose = (e) => {
                    term.write(`
[${e.reason || 'sesi berakhir'}]
`);
                    setClosed(true);
                };
            })
            .catch((e: ApiError) => {
                term.write(`${e.message}
`);
                setClosed(true);
            });
        const send = (m: string) => ws?.readyState === WebSocket.OPEN && ws.send(m);
        const typed = term.onData((d) => send('0' + d));
        const resized = term.onResize(({ cols, rows }) => send(`1${cols},${rows}`));

        return () => {
            gone = true;
            typed.dispose();
            resized.dispose();
            ws?.close();
        };
    }, [term, base, session]);

    return (
        <div className="relative">
            <div ref={host} className={cn('h-[32rem] overflow-hidden rounded-lg bg-neutral-950 p-2', className)} />
            {closed && (
                <Button size="sm" variant="secondary" className="absolute top-3 right-3" onClick={() => setSession((s) => s + 1)}>
                    <RotateCcw /> Sambung ulang
                </Button>
            )}
        </div>
    );
}
