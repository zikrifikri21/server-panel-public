import { confirmDialog } from '@/components/confirm-dialog';
import { download, GithubLink } from '@/components/file-tree';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { api, ApiError } from '@/lib/api';
import { addNode, index, moveNode, parentOf, parseRows, type Children, type Node, type Row } from '@/lib/file-index';
import { fileKind, mediaKind } from '@/lib/file-kind';
import { base64, RemoteFs } from '@/lib/remote-fs';
import { cn } from '@/lib/utils';
import { ChevronRight, Download, Folder, FolderOpen, Link2, LoaderCircle, PanelLeft, RefreshCw, Save, Zap } from 'lucide-react';
import { DragEvent, lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from 'react';

// each editor is only downloaded when a file is opened with it
const EDITORS = {
    codemirror: { label: 'CodeMirror', component: lazy(() => import('@/components/code-editor')) },
    monaco: { label: 'Monaco', component: lazy(() => import('@/components/monaco-editor')) },
};
type EditorKind = keyof typeof EDITORS;

type Loaded = { content: string; sha: string };
type Tree = { root: string; partial: boolean; rows: Row[] };

const DRAG = 'text/x-panel-path';

/** `00000010  48 65 6c …  Hel…` rows: how a binary file (or one not in UTF-8) is shown, read-only */
export const hexdump = (b: Uint8Array) => {
    const rows: string[] = [];
    for (let i = 0; i < b.length; i += 16) {
        const row = [...b.subarray(i, i + 16)];
        const hex = row.map((x) => x.toString(16).padStart(2, '0')).join(' ');
        rows.push(`${i.toString(16).padStart(8, '0')}  ${hex.padEnd(47)}  ${String.fromCharCode(...row.map((x) => (x >= 32 && x < 127 ? x : 46)))}`);
    }
    return rows.join('\n');
};
const MAX_UPLOAD = 20 * 1024 * 1024;
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const inside = (dir: string, name: string) => (dir === '/' ? `/${name}` : `${dir}/${name}`);

type ExplorerProps = {
    base: string;
    dir: string;
    depth: number;
    tree: Children;
    open: Set<string>;
    loading: Set<string>;
    current?: string;
    dirty: Set<string>;
    over: string | null;
    github?: Record<string, string>;
    onPull?: (path: string) => void;
    onToggle: (node: Node) => void;
    onFile: (path: string) => void;
    onOver: (dir: string | null) => void;
    onDrop: (dir: string, e: DragEvent) => void;
};

/**
 * VS Code-like explorer: open/close is local state; only `lazy` folders (node_modules, vendor, deep levels) ask the
 * server, once. Rows drag onto folders (move); files from the desktop drop onto folders (upload). A file row stands for
 * its folder as a drop target.
 */
const Explorer = memo(function Explorer(props: ExplorerProps) {
    const { base, dir, depth, tree, open, loading, current, dirty, over, github, onPull, onToggle, onFile, onOver, onDrop } = props;
    return (tree[dir] ?? []).map((node) => {
        const isDir = node.type === 'dir';
        const isOpen = open.has(node.path);
        const kind = fileKind(node.name);
        const Icon = isDir ? (isOpen ? FolderOpen : Folder) : node.type === 'link' ? Link2 : kind.icon;
        const target = isDir ? node.path : parentOf(node.path);
        return (
            <div key={node.path}>
                <button
                    type="button"
                    draggable
                    onDragStart={(e) => {
                        e.dataTransfer.setData(DRAG, node.path);
                        e.dataTransfer.effectAllowed = 'move';
                    }}
                    onDragOver={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onOver(target);
                    }}
                    onDrop={(e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        onDrop(target, e);
                    }}
                    onClick={() => (isDir ? onToggle(node) : onFile(node.path))}
                    style={{ paddingLeft: `${0.25 + depth * 0.85}rem` }}
                    className={cn(
                        'group hover:bg-muted flex h-6 w-full items-center gap-1 pr-2 text-left text-[13px]',
                        current === node.path && 'bg-primary/15 hover:bg-primary/20',
                        isDir && over === node.path && 'bg-primary/10 ring-primary ring-1 ring-inset',
                    )}
                    title={node.path}
                >
                    {loading.has(node.path) ? (
                        <LoaderCircle className="size-3.5 shrink-0 animate-spin opacity-60" />
                    ) : (
                        <ChevronRight
                            className={cn('size-3.5 shrink-0 opacity-60 transition-transform', !isDir && 'invisible', isOpen && 'rotate-90')}
                        />
                    )}
                    <Icon className={cn('size-4 shrink-0', isDir ? 'text-amber-500' : node.type === 'link' ? 'text-muted-foreground' : kind.color)} />
                    <span className="min-w-0 flex-1 truncate">{node.name}</span>
                    {github?.[node.path] && <GithubLink url={github[node.path]} onPull={onPull && (() => onPull(node.path))} />}
                    {dirty.has(node.path) && <span className="size-2 shrink-0 rounded-full bg-amber-500" />}
                    {/* a span: a button cannot hold another button */}
                    <span
                        role="button"
                        tabIndex={-1}
                        title={isDir ? 'Download folder (.tar.gz)' : 'Download file'}
                        onClick={(e) => {
                            e.stopPropagation();
                            download(base, [node.path]);
                        }}
                        className="hidden shrink-0 opacity-60 group-hover:block hover:opacity-100"
                    >
                        <Download className="size-3.5" />
                    </span>
                </button>
                {isDir && isOpen && <Explorer {...props} dir={node.path} depth={depth + 1} />}
            </div>
        );
    });
});

/**
 * Right-side drawer: folder explorer + code editor for server files. Reads and saves go over one kept-open ssh
 * connection (terminal-server, RemoteFs), so they cost a round trip; hosts it cannot reach without a prompt use the
 * panel's HTTP endpoints. The tree is listed once and kept, opened files stay in memory, unsaved edits survive switching
 * files. The server refuses a save when the file changed meanwhile. Hosts that log in as root may browse the whole server.
 */
export function FileEditor({
    base,
    root,
    canChangeRoot,
    github,
    onPull,
    inline = false,
    path,
    onClose,
    onSaved,
}: {
    base: string;
    root: string;
    canChangeRoot?: boolean;
    /** folder path -> GitHub repo (icon in the explorer) */
    github?: Record<string, string>;
    /** the GitHub icon of a folder was clicked (pull) */
    onPull?: (path: string) => void;
    /** on the page as a card (always open) instead of a right-side drawer opened with `path` */
    inline?: boolean;
    path?: string;
    onClose?: () => void;
    /** a file or folder changed on the server (saved, moved, uploaded), so the Files card can re-list its folder */
    onSaved: (path: string) => void;
}) {
    const [treeRoot, setTreeRoot] = useState(root);
    const [rootInput, setRootInput] = useState(root);
    const [children, setChildren] = useState<Children>();
    const [treeError, setTreeError] = useState<string>();
    const [partial, setPartial] = useState(false);
    const [open, setOpen] = useState<Set<string>>(new Set());
    const [loadingDirs, setLoadingDirs] = useState<Set<string>>(new Set());
    const [sidebar, setSidebar] = useState(true);
    const [over, setOver] = useState<string | null>(null);
    const [fast, setFast] = useState<boolean>();
    const treeRef = useRef(children);
    treeRef.current = children;
    const fetching = useRef(new Set<string>());

    const [current, setCurrent] = useState<string>();
    const [files, setFiles] = useState<Record<string, Loaded>>({}); // server copy per opened file
    const [drafts, setDrafts] = useState<Record<string, string>>({}); // unsaved text per file
    // what the editor was built from: changes only on (re)load or file switch, so a save keeps cursor and undo history
    const [initial, setInitial] = useState<string>();
    const [hexes, setHexes] = useState<Record<string, string>>({}); // binary / non-UTF-8 files, shown read-only
    const [error, setError] = useState<string>();
    const [status, setStatus] = useState<string>();
    const [saving, setSaving] = useState(false);
    const [loading, setLoading] = useState(false);
    const [kind, setKind] = useState<EditorKind>(() => (localStorage.getItem('editor') === 'monaco' ? 'monaco' : 'codemirror'));
    const CodeEditor = EDITORS[kind].component;
    const visible = inline || !!path;
    const media = current ? mediaKind(current) : undefined;
    const hex = current ? hexes[current] : undefined;
    const src = (p: string) => `${base}/files/download?inline=1&paths[]=${encodeURIComponent(p)}`;

    const file = current ? files[current] : undefined;
    const draft = current ? (drafts[current] ?? file?.content ?? '') : '';
    const isDirty = (p: string) => drafts[p] !== undefined && files[p] !== undefined && drafts[p] !== files[p].content;
    const dirty = new Set(Object.keys(drafts).filter(isDirty));

    // ---- data: the kept-open connection when there is one (reconnects after a drop), else HTTP
    const conn = useRef<Promise<RemoteFs | null>>(undefined);
    useEffect(() => () => void conn.current?.then((f) => f?.close()), []);
    const via = useCallback(
        async <T,>(quick: (f: RemoteFs) => Promise<T>, slow: () => Promise<T>): Promise<T> => {
            let f = await (conn.current ??= RemoteFs.connect(base));
            if (f?.closed) f = await (conn.current = RemoteFs.connect(base));
            setFast(!!f);
            return f ? quick(f) : slow();
        },
        [base],
    );
    const fs = {
        tree: (dir: string): Promise<Tree> =>
            via(
                async (f) => {
                    const [real, part, text] = await f.call('tree', dir);
                    return { root: real, partial: part === '1', rows: parseRows(text, part === '1') };
                },
                async () => {
                    const t = await api<{ root: string; partial: boolean; entries: Row[] }>(`${base}/files/tree?path=${encodeURIComponent(dir)}`);
                    return { root: t.root, partial: t.partial, rows: t.entries };
                },
            ),
        read: (p: string): Promise<Loaded> =>
            via(
                async (f) => {
                    const [, sha, content] = await f.call('read', p);
                    return { sha, content };
                },
                () => api<Loaded>(`${base}/files/read?path=${encodeURIComponent(p)}`),
            ),
        write: (p: string, content: string, sha: string): Promise<string> =>
            via(
                async (f) => (await f.call('write', p, sha, content))[0],
                async () => (await api<{ sha: string }>(`${base}/files/write`, { method: 'PUT', body: { path: p, content, sha } })).sha,
            ),
        move: (from: string, dir: string): Promise<string> =>
            via(
                async (f) => (await f.call('move', from, dir))[0],
                async () => {
                    const r = await api<{ ok: boolean; output: string }>(`${base}/files/move`, { method: 'POST', body: { from, to: dir } });
                    if (!r.ok) throw new Error(r.output.trim());
                    return inside(dir, nameOf(from));
                },
            ),
        put: (dir: string, upload: File): Promise<string> =>
            via(
                async (f) => (await f.call('put', dir, upload.name, await base64(upload)))[0],
                () => Promise.reject(new Error('Unggah butuh koneksi langsung (host yang login dengan ssh-agent / key tanpa password)')),
            ),
    };

    const loadTree = (dir: string) => {
        setChildren(undefined);
        setTreeError(undefined);
        fs.tree(dir)
            .then((t) => {
                setTreeRoot(t.root);
                setRootInput(t.root);
                setPartial(t.partial);
                setChildren(index(t.root, t.rows));
            })
            .catch((e: Error) => setTreeError(e.message));
    };

    // listed on first open only; later opens reuse it
    const listed = useRef(false);
    useEffect(() => {
        if (visible && !listed.current) {
            listed.current = true;
            loadTree(root);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible, root]);

    const toggle = (node: Node) => {
        setOpen((o) => {
            const n = new Set(o);
            if (n.has(node.path)) n.delete(node.path);
            else n.add(node.path);
            return n;
        });
        if (!node.lazy || treeRef.current?.[node.path] || fetching.current.has(node.path)) return;
        fetching.current.add(node.path);
        setLoadingDirs(new Set(fetching.current));
        fs.tree(node.path)
            .then((t) => setChildren((cur) => cur && index(node.path, t.rows, { ...cur, [node.path]: [] })))
            .catch((e: Error) => setStatus(e.message))
            .finally(() => {
                fetching.current.delete(node.path);
                setLoadingDirs(new Set(fetching.current));
            });
    };

    const openFile = (p: string, force = false) => {
        setError(undefined);
        setStatus(undefined);
        // images / video / audio: streamed by the browser from the download endpoint, no size limit
        if (mediaKind(p) || (!force && (files[p] || hexes[p] !== undefined))) {
            setCurrent(p);
            setInitial(files[p] && (drafts[p] ?? files[p].content));
            return;
        }
        setLoading(true);
        fs.read(p)
            .then((f) => {
                setFiles((x) => ({ ...x, [p]: f }));
                if (force) setDrafts(({ [p]: _dropped, ...rest }) => rest);
                setCurrent(p);
                setInitial(force ? f.content : (drafts[p] ?? f.content));
            })
            .catch(async (e: ApiError | Error) => {
                // ponytail: matched on the message ("File biner…" / "…bukan UTF-8…", sidecar and PHP alike); both checks
                // come after the 2 MB one, so such a file is small enough to fetch whole
                if (!/biner|UTF-8/.test(e.message)) return setError(e.message);
                const r = await fetch(src(p));
                if (!r.ok) return setError(`Gagal membaca ${nameOf(p)} (${r.status})`);
                const text = hexdump(new Uint8Array(await r.arrayBuffer()));
                setHexes((x) => ({ ...x, [p]: text }));
                setCurrent(p);
                setInitial(undefined);
            })
            .catch((e: Error) => setError(e.message))
            .finally(() => setLoading(false));
    };

    // a file picked in the Files card: open it and reveal it in the explorer
    useEffect(() => {
        if (!path) return;
        openFile(path);
        setOpen((o) => {
            const n = new Set(o);
            for (let d = parentOf(path); d.length > treeRoot.length && d.startsWith(treeRoot); d = parentOf(d)) n.add(d);
            return n;
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [path]);

    const save = async (content = draft) => {
        if (!file || !current || saving || content === file.content) return;
        const p = current;
        setSaving(true);
        setStatus(undefined);
        try {
            const sha = await fs.write(p, content, file.sha);
            setFiles((x) => ({ ...x, [p]: { content, sha } }));
            setStatus(`Tersimpan ${new Date().toLocaleTimeString()}`);
            onSaved(p);
        } catch (e) {
            setStatus((e as Error).message);
        } finally {
            setSaving(false);
        }
    };

    /** after a move: open files, drafts, the current file and open folders follow the new path */
    const rekey = (from: string, to: string) => {
        const re = (p: string) => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
        const keys = <T,>(o: Record<string, T>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [re(k), v]));
        setFiles(keys);
        setDrafts(keys);
        setCurrent((c) => c && re(c));
        setOpen((o) => new Set([...o].map(re)));
    };

    const drop = async (dir: string, e: DragEvent) => {
        setOver(null);
        const from = e.dataTransfer.getData(DRAG);
        if (from) {
            if (from === dir || parentOf(from) === dir || dir.startsWith(`${from}/`)) return;
            if (!(await confirmDialog({ title: `Pindahkan ${nameOf(from)}?`, description: `${from}\n→ ${dir}/`, confirm: 'Pindahkan' }))) return;
            try {
                const to = await fs.move(from, dir);
                setChildren((c) => c && moveNode(c, from, to));
                rekey(from, to);
                setStatus(`Dipindah: ${from} → ${to}`);
                onSaved(from);
                onSaved(to);
            } catch (err) {
                setStatus((err as Error).message);
            }
            return;
        }
        // files from the desktop: folders would need a recursive upload; zip them and use "Ekstrak" in the Files card
        const items = [...e.dataTransfer.items].map((i) => ({ file: i.getAsFile(), dir: !!i.webkitGetAsEntry()?.isDirectory }));
        const uploads = items.filter((i) => i.file && !i.dir).map((i) => i.file!);
        const skipped = items.length - uploads.length;
        const done: string[] = [];
        for (const upload of uploads) {
            if (upload.size > MAX_UPLOAD) {
                setStatus(`${upload.name} lebih dari 20 MB — pakai Transfer / Terminal`);
                continue;
            }
            setStatus(`Mengunggah ${upload.name}…`);
            try {
                const p = await fs.put(dir, upload);
                setChildren((c) => c && addNode(c, p, 'file'));
                done.push(upload.name);
            } catch (err) {
                setStatus(`${upload.name}: ${(err as Error).message}`);
                return;
            }
        }
        if (done.length) {
            setOpen((o) => new Set(o).add(dir));
            onSaved(inside(dir, done[0]));
            setStatus(`Diunggah ke ${dir}/: ${done.join(', ')}${skipped ? ` · ${skipped} folder dilewati (zip dulu, lalu Ekstrak)` : ''}`);
        } else if (skipped) setStatus('Folder belum bisa diunggah langsung: zip dulu, lalu pakai Ekstrak di kartu File');
    };

    const reload = async () => {
        if (!current) return;
        const ok =
            !isDirty(current) ||
            (await confirmDialog({
                title: 'Muat ulang dari server?',
                description: `Perubahan di ${nameOf(current)} yang belum disimpan dibuang.`,
                confirm: 'Buang & muat ulang',
                destructive: true,
            }));
        if (ok) openFile(current, true);
    };
    const close = async () => {
        const ok =
            !dirty.size ||
            (await confirmDialog({
                title: `${dirty.size} file belum disimpan`,
                description: 'Tutup editor tanpa menyimpan? Perubahan tetap diingat sampai halaman dimuat ulang.',
                items: [...dirty],
                confirm: 'Tutup',
            }));
        if (ok) onClose?.();
    };

    // unsaved edits only live in this page: ask before it is left or reloaded
    const anyDirty = dirty.size > 0;
    useEffect(() => {
        if (!anyDirty) return;
        const warn = (e: BeforeUnloadEvent) => e.preventDefault();
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [anyDirty]);

    // drawer pieces need the Sheet's dialog context; on the page plain elements do the same job
    const Header = inline ? 'div' : SheetHeader;
    const Title = inline ? 'div' : SheetTitle;
    const Description = inline ? 'div' : SheetDescription;

    const body = (
        <>
            <Header className={inline ? 'flex flex-col gap-1.5' : undefined}>
                <Title className={cn('flex items-center gap-2 font-mono text-sm', !inline && 'pr-8')}>
                    <Button size="icon" variant="ghost" className="size-7" onClick={() => setSidebar((s) => !s)} title="Tampilkan/sembunyikan folder">
                        <PanelLeft />
                    </Button>
                    <span className="truncate">{current ?? 'Pilih file'}</span>
                    {current && isDirty(current) && <span className="size-2 shrink-0 rounded-full bg-amber-500" title="Belum disimpan" />}
                    {fast !== undefined && (
                        <span
                            className={cn(
                                'ml-auto flex items-center gap-1 text-[11px] font-normal',
                                fast ? 'text-emerald-600' : 'text-muted-foreground',
                            )}
                            title={
                                fast
                                    ? 'Koneksi ssh tetap terbuka: baca/simpan tanpa login ulang'
                                    : 'Lewat panel (login ssh tiap permintaan): host ini butuh password'
                            }
                        >
                            <Zap className="size-3" /> {fast ? 'langsung' : 'lewat panel'}
                        </span>
                    )}
                </Title>
                <Description className={cn('flex flex-wrap items-center justify-between gap-2', inline && 'text-muted-foreground text-sm')}>
                    <span>
                        {status ?? 'Ctrl+S simpan · seret file/folder ke folder lain untuk memindah · seret file dari komputer untuk mengunggah'}
                    </span>
                    <span className="flex gap-2">
                        <Select
                            value={kind}
                            onValueChange={(k: EditorKind) => {
                                localStorage.setItem('editor', k);
                                setInitial(draft); // the new editor starts from what is typed so far
                                setKind(k);
                            }}
                        >
                            <SelectTrigger className="h-8 w-32" title="Editor (diingat di browser ini)">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                {Object.entries(EDITORS).map(([k, e]) => (
                                    <SelectItem key={k} value={k}>
                                        {e.label}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <Button size="sm" variant="outline" onClick={reload} disabled={!current || loading || saving}>
                            {loading ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Muat ulang
                        </Button>
                        <Button size="sm" onClick={() => save()} disabled={!current || !isDirty(current) || saving}>
                            {saving ? <LoaderCircle className="animate-spin" /> : <Save />} Simpan
                        </Button>
                    </span>
                </Description>
            </Header>
            <div className="flex min-h-0 flex-1 gap-3">
                {sidebar && (
                    <div className="flex w-72 shrink-0 flex-col overflow-hidden rounded-md border">
                        <form
                            className="flex items-center gap-1 border-b p-1"
                            onSubmit={(e) => {
                                e.preventDefault();
                                setOpen(new Set());
                                loadTree(rootInput.trim() || root);
                            }}
                        >
                            <Input
                                value={rootInput}
                                onChange={(e) => setRootInput(e.target.value)}
                                readOnly={!canChangeRoot}
                                title={canChangeRoot ? 'Folder akar (Enter untuk pindah; / = seluruh server)' : 'Folder stack'}
                                className="h-7 font-mono text-xs"
                            />
                            <Button type="submit" size="icon" variant="ghost" className="size-7 shrink-0" title="Muat ulang daftar folder">
                                <RefreshCw className="size-3.5" />
                            </Button>
                        </form>
                        {/* empty space below the rows = the root folder as a drop target */}
                        <div
                            className={cn('min-h-0 flex-1 overflow-auto py-1', over === treeRoot && 'bg-primary/5 ring-primary ring-1 ring-inset')}
                            onDragOver={(e) => {
                                e.preventDefault();
                                setOver(treeRoot);
                            }}
                            onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as globalThis.Node | null) && setOver(null)}
                            onDrop={(e) => {
                                e.preventDefault();
                                drop(treeRoot, e);
                            }}
                        >
                            {treeError && <p className="p-2 text-xs text-red-600">{treeError}</p>}
                            {!children && !treeError && <p className="text-muted-foreground p-2 text-xs">Memuat folder…</p>}
                            {children && (
                                <Explorer
                                    base={base}
                                    dir={treeRoot}
                                    depth={0}
                                    tree={children}
                                    open={open}
                                    loading={loadingDirs}
                                    current={current}
                                    dirty={dirty}
                                    over={over}
                                    github={github}
                                    onPull={onPull}
                                    onToggle={toggle}
                                    onFile={openFile}
                                    onOver={setOver}
                                    onDrop={drop}
                                />
                            )}
                        </div>
                        {partial && (
                            <p className="text-muted-foreground border-t p-1.5 text-[11px]">Folder besar: isi folder dalam dimuat saat dibuka.</p>
                        )}
                    </div>
                )}
                <div className="min-h-0 min-w-0 flex-1">
                    {error && <p className="text-sm text-red-600">{error}</p>}
                    {!current && !error && <p className="text-muted-foreground text-sm">{loading ? 'Membuka…' : 'Pilih file di panel kiri.'}</p>}
                    {current && media && (
                        <div className="flex h-full items-center justify-center overflow-auto rounded-md border bg-[repeating-conic-gradient(#8881_0_25%,transparent_0_50%)] bg-[length:16px_16px] p-2">
                            {media === 'image' && <img key={current} src={src(current)} alt={nameOf(current)} className="max-h-full max-w-full object-contain" />}
                            {media === 'video' && <video key={current} src={src(current)} controls className="max-h-full max-w-full" />}
                            {media === 'audio' && <audio key={current} src={src(current)} controls />}
                        </div>
                    )}
                    {current && !media && hex !== undefined && (
                        <pre className="h-full overflow-auto rounded-md border p-2 font-mono text-xs leading-5">
                            <span className="text-muted-foreground">File biner / bukan UTF-8 — hanya dilihat (hex)</span>
                            {'\n'}
                            {hex}
                        </pre>
                    )}
                    {initial !== undefined && current && !media && hex === undefined && (
                        <Suspense fallback={<p className="text-muted-foreground text-sm">Memuat editor…</p>}>
                            <CodeEditor
                                key={`${kind}:${current}`}
                                initial={initial}
                                filename={current}
                                dark={document.documentElement.classList.contains('dark')}
                                onChange={(text) => setDrafts((d) => ({ ...d, [current]: text }))}
                                onSave={save}
                            />
                        </Suspense>
                    )}
                </div>
            </div>
        </>
    );

    if (inline) return <Card className="flex h-[80vh] min-h-[28rem] flex-col gap-3 p-4">{body}</Card>;
    return (
        <Sheet open={visible} onOpenChange={(o) => !o && close()}>
            <SheetContent
                side="right"
                className="flex w-full flex-col gap-3 sm:max-w-[min(96vw,1600px)]"
                onEscapeKeyDown={(e) => dirty.size && e.preventDefault()}
            >
                {body}
            </SheetContent>
        </Sheet>
    );
}
