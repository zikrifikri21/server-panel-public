import { choiceDialog, confirmDialog, promptDialog } from '@/components/confirm-dialog';
import { ContextMenu, type MenuAt, MenuItem, MenuLabel, MenuSeparator } from '@/components/context-menu';
import { FileEditor } from '@/components/file-editor';
import { type Branch, download, type Entry, FileTree, join } from '@/components/file-tree';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { api, ApiError, bytes, upload } from '@/lib/api';
import { cn } from '@/lib/utils';
import {
    DatabaseBackup,
    Download,
    EllipsisVertical,
    FilePlus,
    FolderPlus,
    FolderTree,
    FolderUp,
    LoaderCircle,
    PackageOpen,
    Pencil,
    RefreshCw,
    ShieldCheck,
    TextCursorInput,
    Trash2,
    Upload,
    UserCog,
    X,
} from 'lucide-react';
import { DragEvent, MouseEvent, PointerEvent, useCallback, useEffect, useRef, useState } from 'react';

type Listing = { path: string; entries: Entry[] };

const modifiedKey = (e: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) => e.ctrlKey || e.metaKey || e.shiftKey;
const parent = (path: string) => path.replace(/\/[^/]+\/?$/, '') || '/';

type Pick = { file: File; path: string }; // path relative to the folder it goes into: "a.txt", "folder/sub/b.png"

/** Everything dropped from the computer, folders walked (read now: the drop's items are gone after the event). */
function dropped(dt: DataTransfer): Promise<Pick[]> {
    const walk = async (entry: FileSystemEntry, at: string): Promise<Pick[]> => {
        if (entry.isFile) {
            const file = await new Promise<File>((ok, fail) => (entry as FileSystemFileEntry).file(ok, fail));
            return [{ file, path: at + entry.name }];
        }
        const reader = (entry as FileSystemDirectoryEntry).createReader();
        const all: FileSystemEntry[] = [];
        // readEntries hands out at most ~100 per call
        for (let batch; (batch = await new Promise<FileSystemEntry[]>((ok, fail) => reader.readEntries(ok, fail))).length; ) all.push(...batch);
        return (await Promise.all(all.map((e) => walk(e, `${at}${entry.name}/`)))).flat();
    };
    const entries = [...dt.items].map((i) => i.webkitGetAsEntry()).filter((e): e is FileSystemEntry => !!e);
    return entries.length
        ? Promise.all(entries.map((e) => walk(e, ''))).then((x) => x.flat())
        : Promise.resolve([...dt.files].map((file) => ({ file, path: file.name })));
}

/** Batches PHP accepts in one request: max_file_uploads files (20 by default), and not too many bytes. */
function batches(picks: Pick[], size = 20, maxBytes = 512 * 1024 * 1024): Pick[][] {
    const out: Pick[][] = [];
    let cur: Pick[] = [];
    let n = 0;
    for (const p of picks) {
        if (cur.length && (cur.length >= size || n + p.file.size > maxBytes)) {
            out.push(cur);
            cur = [];
            n = 0;
        }
        cur.push(p);
        n += p.file.size;
    }
    if (cur.length) out.push(cur);
    return out;
}

/** File tree of the stack folder only (no going up). Ctrl/Shift+click selects several rows; drag onto a folder moves them there. */
export function StackFiles({
    base,
    root: wanted,
    isRoot = false,
    github,
    onPull,
    apps = [],
    disabled,
}: {
    base: string;
    root: string;
    /** host logs in as root: the editor may browse the whole server */
    isRoot?: boolean;
    /** folder name in the stack folder -> its GitHub repo */
    github?: Record<string, string>;
    /** GitHub icon clicked: pull that folder (by name) */
    onPull?: (folder: string) => void;
    /** app names in apps.list: selecting one of their folders enables "Backup DB" */
    apps?: string[];
    disabled: boolean;
}) {
    /** result of the last file action (upload, move, …): shown above the help text, separate from the Terminal */
    const [log, setLog] = useState<{ title: string; text: string }>();
    const onOutput = (title: string, text: string) => setLog({ title, text });
    const [entries, setEntries] = useState<Entry[]>();
    const [expanded, setExpanded] = useState<Record<string, Branch>>({});
    const [over, setOver] = useState<string | null>(null);
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [anchor, setAnchor] = useState<string>();
    const [editing, setEditing] = useState<string>();
    /** the folder asked for, or — when the user cannot enter it / it does not exist — the one the server fell back to (their home) */
    const [fallback, setFallback] = useState<string>();
    const root = fallback ?? wanted;
    const githubPaths = Object.fromEntries(Object.entries(github ?? {}).map(([name, url]) => [join(root, name), url]));
    const pullByPath = onPull && ((p: string) => onPull(p.slice(p.lastIndexOf('/') + 1)));

    const list = (path: string) => api<Listing>(`${base}/files?path=${encodeURIComponent(path)}`);

    const load = useCallback(() => {
        setLoading(true);
        list(wanted)
            // browse falls back to $HOME when the folder is missing or closed to this user; file actions are scoped the same way
            .then((l) => (setFallback(l.path === wanted ? undefined : l.path), setEntries(l.entries), setError(undefined)))
            .catch((e: ApiError) => setError(e.message))
            .finally(() => setLoading(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [base, wanted]);
    useEffect(load, [load]);

    // children of closed folders stay here, so reopening one is instant (refresh() drops a changed folder)
    const closed = useRef<Record<string, Entry[]>>({});
    const toggle = (path: string) => {
        const branch = expanded[path];
        if (branch) {
            if (Array.isArray(branch)) closed.current[path] = branch;
            setExpanded(({ [path]: _closed, ...rest }) => rest);
            return;
        }
        if (closed.current[path]) {
            setExpanded((x) => ({ ...x, [path]: closed.current[path] }));
            return;
        }
        setExpanded((x) => ({ ...x, [path]: 'loading' }));
        list(path)
            .then((l) => setExpanded((x) => (path in x ? { ...x, [path]: l.entries } : x)))
            .catch((e: ApiError) => setExpanded((x) => (path in x ? { ...x, [path]: { error: e.message } } : x)));
    };

    /** Re-list a folder that changed: the root, or an expanded one. */
    const refresh = (dir: string) => {
        delete closed.current[dir];
        if (dir === root) list(root).then((l) => setEntries(l.entries));
        else if (Array.isArray(expanded[dir])) list(dir).then((l) => setExpanded((x) => (dir in x ? { ...x, [dir]: l.entries } : x)));
    };

    /** Rows in on-screen order, for Shift+click ranges. */
    const visible = (dir: string, rows: Entry[]): string[] =>
        rows.flatMap((entry) => {
            const path = join(dir, entry.name);
            const branch = expanded[path];
            return [path, ...(Array.isArray(branch) ? visible(path, branch) : [])];
        });

    const select = (e: MouseEvent, path: string) => {
        const add = e.ctrlKey || e.metaKey;
        if (e.shiftKey && anchor) {
            const rows = visible(root, entries ?? []);
            const [a, b] = [rows.indexOf(anchor), rows.indexOf(path)].sort((x, y) => x - y);
            if (a >= 0) setSelected(new Set([...(add ? selected : []), ...rows.slice(a, b + 1)]));
            return;
        }
        setAnchor(path);
        if (add) {
            setSelected((s) => {
                const next = new Set(s);
                if (!next.delete(path)) next.add(path);
                return next;
            });
        } else {
            setSelected(new Set([path]));
        }
    };

    /** Files dropped from the computer (rows move by pointer drag, below). */
    const drop = (e: DragEvent, dir: string) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(null);
        if (e.dataTransfer.types.includes('Files')) send(dropped(e.dataTransfer), dir);
    };

    const moveTo = async (dragged: string[], dir: string) => {
        // a selected folder carries its selected children along; skip what is already in dir or would go into itself
        const items = dragged.filter(
            (p) => !dragged.some((q) => p.startsWith(`${q}/`)) && parent(p) !== dir && p !== dir && !dir.startsWith(`${p}/`),
        );
        if (!items.length) return;
        if (!(await confirmDialog({ title: `Pindahkan ${items.length} item?`, description: `Ke ${dir}/`, items, confirm: 'Pindahkan' }))) return;

        let log = '';
        // ponytail: one request per item, a batch endpoint if people move hundreds at once
        for (const from of items) {
            try {
                const r = await api<{ ok: boolean; output: string }>(`${base}/files/move`, { method: 'POST', body: { from, to: dir } });
                log += r.output;
                if (r.ok) setExpanded(({ [from]: _moved, ...rest }) => rest);
            } catch (err) {
                log += `${from}: ${(err as ApiError).message}\n`;
            }
        }
        onOutput(`Pindah ${items.length} item`, log);
        setSelected(new Set());
        new Set([...items.map(parent), dir]).forEach(refresh);
    };

    /** The listed entry for a path (to know folder vs file), from the root listing or an expanded folder. */
    const entryOf = (path: string) => {
        const rows = parent(path) === root ? entries : expanded[parent(path)];
        return Array.isArray(rows) ? rows.find((e) => join(parent(path), e.name) === path) : undefined;
    };
    const picked = [...selected];
    const one = picked.length === 1 ? picked[0] : undefined;
    const isArchive = !!one && entryOf(one)?.type === 'file' && /\.(zip|tar\.gz|tgz|tar)$/i.test(one);
    const app = one && parent(one) === root ? apps.find((a) => join(root, a) === one) : undefined;

    const [working, setWorking] = useState(false);
    const [progress, setProgress] = useState<number>();
    const picker = useRef<HTMLInputElement>(null);
    const folderPicker = useRef<HTMLInputElement>(null);
    // right-click menu: where it opened and the folder its "new / upload here" items act on
    const [menu, setMenu] = useState<{ at: MenuAt; dir: string }>();
    const closeMenu = useCallback(() => setMenu(undefined), []);
    const uploadDir = useRef(root);
    /** a folder row = that folder, a file row = its folder, empty space = the root */
    const dirFor = (path?: string) => (!path ? root : entryOf(path)?.type === 'dir' ? path : parent(path));
    const openMenu = (e: MouseEvent, path?: string) => {
        e.preventDefault();
        e.stopPropagation();
        // right-click an unselected row = just that row
        if (path && !selected.has(path)) {
            setSelected(new Set([path]));
            setAnchor(path);
        }
        if (!path) setSelected(new Set());
        setMenu({ at: { x: e.clientX, y: e.clientY }, dir: dirFor(path) });
    };
    /** run a menu action and close the menu */
    const act = (f: () => unknown) => () => {
        setMenu(undefined);
        f();
    };
    /** Files (and folders, layout kept) from the computer into dir. Never overwrites: every path is checked before any byte is sent. */
    const send = async (picking: Promise<Pick[]>, dir: string) => {
        if (progress !== undefined) return;
        const title = (n: number) => `Unggah ${n} file`;
        let picks: Pick[];
        try {
            picks = await picking;
        } catch (err) {
            return onOutput('Unggah', `Tidak bisa membaca file yang diseret: ${(err as Error).message}`);
        }
        if (!picks.length) return onOutput('Unggah', 'Tidak ada file (folder kosong tidak ikut diunggah).');
        setProgress(0);
        try {
            const form = (part: Pick[], withFiles: boolean) => {
                const f = new FormData();
                f.append('dir', dir);
                part.forEach((p) => (f.append('paths[]', p.path), withFiles && f.append('files[]', p.file)));
                return f;
            };
            // 1. check every path (in chunks the server takes), so a clash stops the upload before anything is sent
            for (let i = 0; i < picks.length; i += 500) {
                const r = await upload<{ ok: boolean; output: string }>(`${base}/files/upload`, form(picks.slice(i, i + 500), false), () => {});
                if (!r.ok) return onOutput(`${title(picks.length)}: dibatalkan, tidak ada yang dikirim`, r.output);
            }
            const total = picks.reduce((n, p) => n + p.file.size, 0);
            const tops = [...new Set(picks.map((p) => p.path.split('/')[0] + (p.path.includes('/') ? '/' : '')))];
            setProgress(undefined);
            if (
                !(await confirmDialog({
                    title: `${title(picks.length)} (${bytes(total)})?`,
                    description: `Ke ${dir}/`,
                    items: tops,
                    confirm: 'Unggah',
                }))
            )
                return;
            // 2. the files, batch by batch
            setProgress(0);
            let done = 0;
            let log = '';
            for (const part of batches(picks)) {
                const size = part.reduce((n, p) => n + p.file.size, 0);
                const r = await upload<{ ok: boolean; output: string }>(`${base}/files/upload`, form(part, true), (f) =>
                    setProgress((done + f * size) / (total || 1)),
                );
                log += r.output;
                done += size;
                if (!r.ok) {
                    log += `\nBerhenti: ${picks.length - picks.indexOf(part[part.length - 1]) - 1} file belum dikirim.\n`;
                    break;
                }
            }
            onOutput(title(picks.length), log);
        } catch (err) {
            onOutput(title(picks.length), (err as ApiError).message);
        } finally {
            setProgress(undefined);
            refresh(dir);
        }
    };
    const op = async (action: string, paths: string[], name?: string, recursive = false) => {
        setWorking(true);
        try {
            const r = await api<{ ok: boolean; output: string }>(`${base}/files/op`, { method: 'POST', body: { action, paths, name: name ?? null, recursive } });
            onOutput(`File: ${action}`, r.output);
            return r.ok;
        } catch (err) {
            onOutput(`File: ${action}`, (err as ApiError).message);
            return false;
        } finally {
            setWorking(false);
        }
    };

    const create = async (kind: 'file' | 'folder', target = root) => {
        // every folder listed so far (the root and opened folders), the selected one preselected
        const folders = [root, ...visible(root, entries ?? []).filter((p) => entryOf(p)?.type === 'dir')];
        const answer = await choiceDialog({
            title: kind === 'file' ? 'File baru' : 'Folder baru',
            choice: { label: 'Buat di folder', options: folders, value: folders.includes(target) ? target : root },
            input: { label: kind === 'file' ? 'Nama file' : 'Nama folder', placeholder: kind === 'file' ? 'contoh.php' : 'folder-baru' },
            confirm: 'Buat',
        });
        if (!answer) return;
        const { value: name, choice: dir } = answer;
        if (await op(kind, [dir], name)) {
            // make sure the new item is visible, then select it (and open a new file in the editor)
            if (dir !== root && !Array.isArray(expanded[dir])) toggle(dir);
            else refresh(dir);
            setSelected(new Set([join(dir, name)]));
            if (kind === 'file') setEditing(join(dir, name));
        }
    };

    const rename = async () => {
        if (!one) return;
        const name = await promptDialog({
            title: 'Ganti nama',
            description: one,
            input: { label: 'Nama baru', value: one.split('/').pop() },
            confirm: 'Ganti nama',
        });
        if (!name || name === one.split('/').pop()) return;
        if (await op('rename', [one], name)) {
            setExpanded(({ [one]: _renamed, ...rest }) => rest);
            setSelected(new Set([join(parent(one), name)]));
            refresh(parent(one));
        }
    };

    /** chmod / chown on the picked items; a folder can take everything inside it along. */
    const perm = async (kind: 'chmod' | 'chown') => {
        const items = picked.filter((p) => !picked.some((q) => p.startsWith(`${q}/`)));
        const first = entryOf(items[0]);
        const here = kind === 'chmod' ? first?.mode : first?.owner;
        const only = 'Hanya item yang dipilih';
        const all = 'Beserta seluruh isi folder (rekursif)';
        const answer = await choiceDialog({
            title: kind === 'chmod' ? 'Ubah izin' : 'Ubah pemilik',
            description: items.length > 1 ? `${items.length} item dipilih` : items[0],
            input:
                kind === 'chmod'
                    ? { label: 'Izin (angka, mis. 644 file · 755 folder)', value: here, placeholder: '644' }
                    : { label: 'Pemilik (user atau user:group)', value: here, placeholder: 'www-data:www-data' },
            choice: { label: 'Terapkan ke', options: [only, all], value: only },
            confirm: 'Terapkan',
        });
        if (!answer) return;
        await op(kind, items, answer.value.trim(), answer.choice === all);
        new Set(items.map(parent)).forEach(refresh);
        if (answer.choice === all) setExpanded({});
    };

    const remove = async () => {
        const items = picked.filter((p) => !picked.some((q) => p.startsWith(`${q}/`)));
        const folders = items.filter((p) => entryOf(p)?.type === 'dir');
        const list = items.map((p) => `${p}${entryOf(p)?.type === 'dir' ? '/  (folder + seluruh isinya)' : ''}`);
        // a folder delete takes everything in it: make that a typed decision, like dangerous terminal commands
        const ok = await confirmDialog({
            title: folders.length ? `Hapus permanen ${items.length} item?` : `Hapus permanen ${items.length} file?`,
            description: folders.length
                ? `Termasuk ${folders.length} folder beserta seluruh isinya. Tidak bisa dibatalkan.`
                : 'Tidak bisa dibatalkan.',
            items: list,
            confirm: 'Hapus permanen',
            destructive: true,
            typeToConfirm: folders.length ? 'hapus' : undefined,
        });
        if (!ok) return;
        await op('delete', items);
        setSelected(new Set());
        setExpanded((x) => Object.fromEntries(Object.entries(x).filter(([k]) => !items.some((p) => k === p || k.startsWith(`${p}/`)))));
        new Set(items.map(parent)).forEach(refresh);
    };

    const backup = async () => {
        if (!app) return;
        setWorking(true);
        try {
            const r = await api<{ ok: boolean; output: string }>(`${base}/backup`, { method: 'POST', body: { app } });
            onOutput(`Backup database ${app}`, r.output);
            if (r.ok) refresh(root); // backups/ appears (or gets the new folder)
        } catch (err) {
            onOutput(`Backup database ${app}`, (err as ApiError).message);
        } finally {
            setWorking(false);
        }
    };

    const extract = async () => {
        if (!one) return;
        if (await op('extract', [one])) refresh(parent(one));
    };

    const accept = (e: DragEvent) => !disabled && e.dataTransfer.types.includes('Files');

    /**
     * Press-hold-move on a row picks it up (the selection, if the row is in it); release over a row = its folder, over the
     * card = the root. Pointer events, not HTML5 drag: that one never started for a real mouse in Chrome here.
     */
    const [ghost, setGhost] = useState<{ x: number; y: number; label: string }>();
    const pressRow = (e: PointerEvent, path: string) => {
        if (e.button !== 0 || e.pointerType === 'touch' || disabled || modifiedKey(e)) return;
        const paths = selected.has(path) ? [...selected] : [path];
        const label = paths.length > 1 ? `${paths.length} item` : path.slice(path.lastIndexOf('/') + 1);
        const [sx, sy] = [e.clientX, e.clientY];
        let started = false;
        let target: string | null = null;
        const move = (m: globalThis.PointerEvent) => {
            if (!started && Math.hypot(m.clientX - sx, m.clientY - sy) < 5) return;
            started = true;
            document.body.style.cursor = 'grabbing';
            target = document.elementFromPoint(m.clientX, m.clientY)?.closest<HTMLElement>('[data-drop]')?.dataset.drop ?? null;
            setOver(target);
            setGhost({ x: m.clientX, y: m.clientY, label });
        };
        const end = (u: globalThis.PointerEvent) => {
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', end);
            window.removeEventListener('pointercancel', end);
            if (!started) return;
            document.body.style.cursor = '';
            setGhost(undefined);
            setOver(null);
            // the click that follows a drag must not select / toggle the row it lands on
            const swallow = (c: Event) => c.stopPropagation();
            window.addEventListener('click', swallow, { capture: true, once: true });
            setTimeout(() => window.removeEventListener('click', swallow, { capture: true }));
            if (u.type === 'pointerup' && target) moveTo(paths, target);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', end);
        window.addEventListener('pointercancel', end);
    };
    // rows stop propagation: whatever reaches the card is off-row = the root
    const overRoot = (e: DragEvent) => {
        if (accept(e)) {
            e.preventDefault();
            setOver(root);
        }
    };
    const busy = disabled || working;
    const choose = (dir: string, folder: boolean) => {
        uploadDir.current = dir;
        (folder ? folderPicker : picker).current?.click();
    };

    return (
        <Card
            data-drop={root}
            className={cn(over === root && 'ring-primary ring-2')}
            onDragOver={overRoot}
            onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(null)}
            onDrop={(e) => drop(e, root)}
        >
            {ghost && (
                <div
                    className="bg-primary text-primary-foreground pointer-events-none fixed z-50 rounded-md px-2 py-1 font-mono text-xs shadow-lg"
                    style={{ left: ghost.x + 12, top: ghost.y + 12 }}
                >
                    {ghost.label}
                    {over ? ` → ${over}/` : ''}
                </div>
            )}
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle className="flex min-w-0 items-center gap-2 text-base">
                    <FolderTree className="size-5 shrink-0" /> File{' '}
                    <span className="text-muted-foreground truncate font-mono text-xs font-normal">{root}</span>
                </CardTitle>
                <div className="flex items-center gap-2">
                    {(working || loading) && <LoaderCircle className="text-muted-foreground size-4 animate-spin" />}
                    {selected.size > 0 && <span className="text-muted-foreground text-xs">{selected.size} dipilih</span>}
                    {/* the same menu for keyboard / touch: acts on the selection, or the root */}
                    <Button
                        size="icon"
                        variant="outline"
                        className="size-8"
                        title="Menu (sama dengan klik kanan)"
                        aria-label="Menu file"
                        disabled={!entries}
                        onClick={(e) => {
                            const r = e.currentTarget.getBoundingClientRect();
                            setMenu({ at: { x: r.right - 224, y: r.bottom + 4 }, dir: dirFor(one) });
                        }}
                    >
                        <EllipsisVertical />
                    </Button>
                </div>
            </CardHeader>
            <CardContent className="grid gap-2">
                {error && <p className="text-sm text-red-600">{error}</p>}
                {entries && (
                    <ScrollArea
                        className="rounded-lg border text-sm"
                        viewportClassName="max-h-[32rem]"
                        onContextMenu={(e) => openMenu(e)} // empty space = the root
                    >
                        {entries.length === 0 && <p className="text-muted-foreground px-3 py-6 text-center">Folder kosong</p>}
                        <FileTree
                            dir={root}
                            entries={entries}
                            expanded={expanded}
                            over={over}
                            selected={selected}
                            onSelect={select}
                            onToggle={toggle}
                            onOpen={toggle}
                            onOpenFile={setEditing}
                            github={githubPaths}
                            onPull={pullByPath}
                            onRowContextMenu={(e, path) => openMenu(e, path)}
                            onRowPointerDown={pressRow}
                            onDragOverDir={(e, path) => {
                                if (accept(e)) {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setOver(path);
                                }
                            }}
                            onDropDir={drop}
                        />
                    </ScrollArea>
                )}
                {/* a list full of folders leaves no empty spot for "the root itself": this strip is that spot */}
                {entries && (
                    <div
                        onDragOver={(e) => (overRoot(e), e.stopPropagation())}
                        onDrop={(e) => drop(e, root)}
                        onContextMenu={(e) => openMenu(e)}
                        className={cn(
                            'text-muted-foreground flex items-center justify-center gap-2 rounded-lg border-2 border-dashed px-3 py-2.5 text-xs transition-colors',
                            over === root && 'border-primary bg-primary/5 text-foreground',
                            (disabled || progress !== undefined) && 'opacity-60',
                        )}
                    >
                        {progress === undefined ? (
                            <>
                                <Upload className="size-4 shrink-0" />
                                <span>
                                    Lepas di sini untuk memindahkan / mengunggah ke <span className="font-mono">{root.replace(/\/$/, '')}/</span>
                                </span>
                            </>
                        ) : (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                Mengunggah… {Math.round(progress * 100)}%{progress === 1 && ' (meneruskan ke server)'}
                            </>
                        )}
                    </div>
                )}
                <input
                    ref={picker}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                        send(Promise.resolve([...(e.target.files ?? [])].map((file) => ({ file, path: file.name }))), uploadDir.current);
                        e.target.value = '';
                    }}
                />
                <input
                    ref={folderPicker}
                    type="file"
                    hidden
                    // webkitdirectory: every file of the chosen folder, webkitRelativePath = "folder/sub/file"
                    {...{ webkitdirectory: '' }}
                    onChange={(e) => {
                        send(
                            Promise.resolve([...(e.target.files ?? [])].map((file) => ({ file, path: file.webkitRelativePath || file.name }))),
                            uploadDir.current,
                        );
                        e.target.value = '';
                    }}
                />
                {log && (
                    <div className="grid gap-1">
                        <p className="font-mono text-sm">{log.title}</p>
                        <pre className="bg-muted max-h-48 overflow-auto rounded-lg p-3 font-mono text-xs whitespace-pre-wrap">{log.text}</pre>
                    </div>
                )}
                <p className="text-muted-foreground text-xs">
                    Klik kanan file / folder (atau area kosong) untuk menu. Klik dua kali file untuk mengedit, Ctrl / Shift+klik untuk memilih
                    beberapa. Seret ke folder lain untuk memindahkan, seret dari komputer untuk mengunggah. Di luar {root}: pakai Terminal.
                </p>
            </CardContent>

            {menu && (
                <ContextMenu at={menu.at} onClose={closeMenu}>
                    <MenuLabel>{picked.length > 1 ? `${picked.length} item dipilih` : (one ?? `${root.replace(/\/$/, '')}/`)}</MenuLabel>
                    {one && entryOf(one)?.type === 'file' && (
                        <MenuItem onClick={act(() => setEditing(one))}>
                            <Pencil /> Buka di editor
                        </MenuItem>
                    )}
                    <MenuItem disabled={busy || !entries} onClick={act(() => create('file', menu.dir))}>
                        <FilePlus /> File baru di sini
                    </MenuItem>
                    <MenuItem disabled={busy || !entries} onClick={act(() => create('folder', menu.dir))}>
                        <FolderPlus /> Folder baru di sini
                    </MenuItem>
                    <MenuItem disabled={disabled || progress !== undefined} onClick={act(() => choose(menu.dir, false))}>
                        <Upload /> Unggah file ke sini
                    </MenuItem>
                    <MenuItem disabled={disabled || progress !== undefined} onClick={act(() => choose(menu.dir, true))}>
                        <FolderUp /> Unggah folder ke sini
                    </MenuItem>
                    {picked.length > 0 && <MenuSeparator />}
                    {one && (
                        <MenuItem disabled={busy} onClick={act(rename)}>
                            <TextCursorInput /> Ganti nama
                        </MenuItem>
                    )}
                    {isArchive && (
                        <MenuItem disabled={busy} onClick={act(extract)}>
                            <PackageOpen /> Ekstrak
                        </MenuItem>
                    )}
                    {app && (
                        <MenuItem disabled={busy} onClick={act(backup)}>
                            <DatabaseBackup /> Backup database {app}
                        </MenuItem>
                    )}
                    {picked.length > 0 && (
                        <MenuItem onClick={act(() => download(base, picked))}>
                            <Download /> Download{picked.length > 1 ? ` ${picked.length} item (.tar.gz)` : ''}
                        </MenuItem>
                    )}
                    {picked.length > 0 && (
                        <MenuItem disabled={busy} onClick={act(() => perm('chmod'))}>
                            <ShieldCheck /> Ubah izin…
                        </MenuItem>
                    )}
                    {picked.length > 0 && (
                        <MenuItem disabled={busy} onClick={act(() => perm('chown'))}>
                            <UserCog /> Ubah pemilik…
                        </MenuItem>
                    )}
                    {picked.length > 0 && (
                        <MenuItem destructive disabled={busy} onClick={act(remove)}>
                            <Trash2 /> Hapus{picked.length > 1 ? ` ${picked.length} item` : ''}
                        </MenuItem>
                    )}
                    <MenuSeparator />
                    {selected.size > 0 && (
                        <MenuItem onClick={act(() => setSelected(new Set()))}>
                            <X /> Batal pilih
                        </MenuItem>
                    )}
                    <MenuItem disabled={loading} onClick={act(() => (setExpanded({}), setSelected(new Set()), load()))}>
                        <RefreshCw /> Muat ulang
                    </MenuItem>
                </ContextMenu>
            )}

            {/* refresh the folder so size / modified time match the saved file */}
            <FileEditor
                base={base}
                root={root}
                canChangeRoot={isRoot}
                github={githubPaths}
                onPull={pullByPath}
                path={editing}
                onClose={() => setEditing(undefined)}
                onSaved={(path) => refresh(parent(path))}
            />
        </Card>
    );
}
