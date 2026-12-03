import { indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { php } from '@codemirror/lang-php';
import { sql } from '@codemirror/lang-sql';
import { yaml } from '@codemirror/lang-yaml';
import { StreamLanguage } from '@codemirror/language';
import { dockerFile } from '@codemirror/legacy-modes/mode/dockerfile';
import { nginx } from '@codemirror/legacy-modes/mode/nginx';
import { properties } from '@codemirror/legacy-modes/mode/properties';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { EditorState, type Extension } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { useEffect, useRef } from 'react';

/** Syntax by file name: what lives in a stack (Laravel, CI3, nginx, compose, .env, stack.sh). */
function language(filename: string): Extension {
    const name = filename.split('/').pop()!.toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop()! : '';
    if (name === 'dockerfile' || name.startsWith('dockerfile.')) return StreamLanguage.define(dockerFile);
    if (name.startsWith('.env') || ['ini', 'properties', 'cnf'].includes(ext)) return StreamLanguage.define(properties);
    if (['sh', 'bash', 'list'].includes(ext) || ['stack.conf', '.htaccess'].includes(name)) return StreamLanguage.define(shell);
    if (ext === 'conf' || ext === 'tpl') return StreamLanguage.define(nginx);
    switch (ext) {
        case 'php':
        case 'phtml':
            return php();
        case 'html':
        case 'htm':
            return html();
        case 'js':
        case 'mjs':
        case 'cjs':
        case 'jsx':
            return javascript({ jsx: true });
        case 'ts':
        case 'tsx':
            return javascript({ jsx: true, typescript: true });
        case 'css':
        case 'scss':
            return css();
        case 'json':
            return json();
        case 'sql':
            return sql();
        case 'yml':
        case 'yaml':
            return yaml();
        case 'md':
            return markdown();
        default:
            return [];
    }
}

/**
 * CodeMirror 6 on `initial` (recreated when it or the file changes, so pass the loaded content, not the draft).
 * Ctrl/⌘+S saves, Tab indents.
 */
export default function CodeEditor({
    initial,
    filename,
    dark,
    onChange,
    onSave,
}: {
    initial: string;
    filename: string;
    dark: boolean;
    onChange: (text: string) => void;
    onSave: (text: string) => void;
}) {
    const host = useRef<HTMLDivElement>(null);
    // latest callbacks without rebuilding the editor
    const change = useRef(onChange);
    const save = useRef(onSave);
    change.current = onChange;
    save.current = onSave;

    useEffect(() => {
        const view = new EditorView({
            parent: host.current!,
            state: EditorState.create({
                doc: initial,
                extensions: [
                    keymap.of([{ key: 'Mod-s', preventDefault: true, run: (v) => (save.current(v.state.doc.toString()), true) }, indentWithTab]),
                    basicSetup,
                    language(filename),
                    dark ? oneDark : [],
                    EditorView.updateListener.of((u) => {
                        if (u.docChanged) change.current(u.state.doc.toString());
                    }),
                    EditorView.theme({
                        '&': { height: '100%', fontSize: '13px' },
                        '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
                    }),
                ],
            }),
        });
        view.focus();
        return () => view.destroy();
    }, [initial, filename, dark]);

    return <div ref={host} className="h-full overflow-hidden rounded-md border" />;
}
