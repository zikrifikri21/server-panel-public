import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker?worker';
import cssWorker from 'monaco-editor/language/css/css.worker?worker';
import htmlWorker from 'monaco-editor/language/html/html.worker?worker';
import jsonWorker from 'monaco-editor/language/json/json.worker?worker';
import tsWorker from 'monaco-editor/language/typescript/ts.worker?worker';
import { useEffect, useRef } from 'react';

self.MonacoEnvironment = {
    getWorker(_id: string, label: string) {
        if (label === 'json') return new jsonWorker();
        if (['css', 'scss', 'less'].includes(label)) return new cssWorker();
        if (['html', 'handlebars', 'razor'].includes(label)) return new htmlWorker();
        if (['typescript', 'javascript'].includes(label)) return new tsWorker();
        return new editorWorker();
    },
};

/** Monaco language id by file name (same files as code-editor.tsx's CodeMirror mapping). */
function language(filename: string): string {
    const name = filename.split('/').pop()!.toLowerCase();
    const ext = name.includes('.') ? name.split('.').pop()! : '';
    if (name === 'dockerfile' || name.startsWith('dockerfile.')) return 'dockerfile';
    if (name.startsWith('.env') || ['ini', 'properties', 'cnf'].includes(ext)) return 'ini';
    if (['sh', 'bash', 'list'].includes(ext) || ['stack.conf', '.htaccess'].includes(name)) return 'shell';
    const byExt: Record<string, string> = {
        php: 'php',
        phtml: 'php',
        html: 'html',
        htm: 'html',
        js: 'javascript',
        mjs: 'javascript',
        cjs: 'javascript',
        jsx: 'javascript',
        ts: 'typescript',
        tsx: 'typescript',
        css: 'css',
        scss: 'scss',
        json: 'json',
        sql: 'sql',
        yml: 'yaml',
        yaml: 'yaml',
        md: 'markdown',
        py: 'python',
        xml: 'xml',
        conf: 'shell',
        tpl: 'shell',
    };
    return byExt[ext] ?? 'plaintext';
}

/** Same contract as CodeEditor: rebuilt when `initial` or the file changes; Ctrl/⌘+S saves. */
export default function MonacoEditor({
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
    const change = useRef(onChange);
    const save = useRef(onSave);
    change.current = onChange;
    save.current = onSave;

    useEffect(() => {
        const editor = monaco.editor.create(host.current!, {
            value: initial,
            language: language(filename),
            theme: dark ? 'vs-dark' : 'vs',
            automaticLayout: true,
            fontSize: 13,
            scrollBeyondLastLine: false,
        });
        editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => save.current(editor.getValue()));
        const sub = editor.onDidChangeModelContent(() => change.current(editor.getValue()));
        editor.focus();
        return () => {
            sub.dispose();
            editor.getModel()?.dispose();
            editor.dispose();
        };
    }, [initial, filename, dark]);

    return <div ref={host} className="h-full overflow-hidden rounded-md border" />;
}
