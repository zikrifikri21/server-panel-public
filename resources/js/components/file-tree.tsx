import { bytes } from '@/lib/api';
import { fileKind } from '@/lib/file-kind';
import { cn } from '@/lib/utils';
import { ChevronRight, Folder, FolderOpen, Github, Link2, LoaderCircle } from 'lucide-react';
import { DragEvent, KeyboardEvent, MouseEvent, PointerEvent } from 'react';

export type Entry = { name: string; type: 'dir' | 'file' | 'link'; size: number; modified: string; mode?: string; owner?: string };

/** Children of an expanded folder: still loading, loaded, or the error message. */
export type Branch = Entry[] | 'loading' | { error: string };

/** Browser download: one file as is; a folder or several items as one .tar.gz (FileController::download streams it). */
export const download = (base: string, paths: string[]) => {
    const a = document.createElement('a');
    a.href = `${base}/files/download?${paths.map((p) => `paths[]=${encodeURIComponent(p)}`).join('&')}`;
    a.download = '';
    a.click();
};

export const join = (dir: string, name: string) => `${dir.replace(/\/+$/, '')}/${name}`;

type Props = {
    dir: string;
    entries: Entry[];
    depth?: number;
    expanded: Record<string, Branch>;
    over: string | null;
    onToggle: (path: string) => void;
    onOpen: (path: string) => void;
    /** HTML5 drag (Transfer page, across panes); without it the row is not draggable. */
    onDragStart?: (e: DragEvent, path: string, entry: Entry) => void;
    /** Pointer press on a row (the File card drags with pointer events; rows carry data-drop = their folder). */
    onRowPointerDown?: (e: PointerEvent, path: string) => void;
    onDragOverDir: (e: DragEvent, path: string) => void;
    onDropDir: (e: DragEvent, path: string) => void;
    /** Optional multi-select: highlighted rows, and every row click (Ctrl/Shift+click selects instead of opening). */
    selected?: Set<string>;
    onSelect?: (e: MouseEvent, path: string) => void;
    /** Optional: double-click on a file (e.g. open it in the code editor). */
    onOpenFile?: (path: string) => void;
    /** Optional: folder path -> its GitHub repo, shown as a GitHub icon; onPull = what clicking it does. */
    github?: Record<string, string>;
    onPull?: (path: string) => void;
    /** Optional: a checkbox per row (ticked = in `checked`), and right-click on a row. */
    checked?: Set<string>;
    onCheck?: (path: string, entry: Entry) => void;
    onRowContextMenu?: (e: MouseEvent, path: string, entry: Entry) => void;
};

/**
 * GitHub icon of a folder cloned from GitHub. With onPull a click pulls (the caller asks first) and Ctrl/⌘+click opens
 * the repo; without it a click opens the repo. Never toggles/selects the row it sits in.
 */
export function GithubLink({ url, onPull }: { url: string; onPull?: () => void }) {
    const repo = url.replace('https://github.com/', '');
    return (
        <a
            href={url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
                e.stopPropagation();
                if (onPull && !(e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    onPull();
                }
            }}
            onDoubleClick={(e) => e.stopPropagation()}
            title={onPull ? `git pull dari ${repo} · Ctrl+klik membuka GitHub` : `GitHub: ${repo}`}
            className="text-muted-foreground hover:text-foreground shrink-0"
        >
            <Github className="size-3.5" />
        </a>
    );
}

const modified = (e: MouseEvent) => e.ctrlKey || e.metaKey || e.shiftKey;

/** Keyboard side of a clickable span: focusable, Enter / Space run it (what a <button> gave for free). */
const pressable = (run?: () => void) =>
    run
        ? {
              role: 'button',
              tabIndex: 0,
              onKeyDown: (e: KeyboardEvent) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  run();
              },
          }
        : {};

/** Folder rows expand in place (children loaded on demand); every row is draggable and a drop target (a file: its folder). */
export function FileTree(props: Props) {
    const {
        dir,
        entries,
        depth = 0,
        expanded,
        over,
        onToggle,
        onOpen,
        onDragStart,
        onDragOverDir,
        onDropDir,
        selected,
        onSelect,
        onOpenFile,
        github,
        onPull,
        checked,
        onCheck,
        onRowContextMenu,
        onRowPointerDown,
    } = props;

    return entries.map((entry) => {
        const path = join(dir, entry.name);
        const isDir = entry.type === 'dir';
        const branch = expanded[path];
        const kind = fileKind(entry.name);
        const Icon = isDir ? (branch ? FolderOpen : Folder) : entry.type === 'link' ? Link2 : kind.icon;

        return (
            <div key={path}>
                <div
                    draggable={!!onDragStart}
                    onDragStart={onDragStart && ((e) => onDragStart(e, path, entry))}
                    onPointerDown={onRowPointerDown && ((e) => onRowPointerDown(e, path))}
                    data-drop={isDir ? path : dir}
                    // a file row is its folder's drop target (not the root behind it)
                    onDragOver={(e) => onDragOverDir(e, isDir ? path : dir)}
                    onDrop={(e) => onDropDir(e, isDir ? path : dir)}
                    onClick={(e) => onSelect?.(e, path)}
                    onDoubleClick={() => (isDir ? onOpen(path) : onOpenFile?.(path))}
                    onContextMenu={onRowContextMenu && ((e) => onRowContextMenu(e, path, entry))}
                    style={{ paddingLeft: `${0.5 + depth * 1.1}rem` }}
                    className={cn(
                        'hover:bg-muted/50 flex cursor-grab items-center gap-1.5 border-b py-1.5 pr-3 select-none active:cursor-grabbing',
                        over === path && 'bg-primary/10 ring-primary ring-1 ring-inset',
                        (selected?.has(path) || checked?.has(path)) && 'bg-primary/15 hover:bg-primary/20',
                    )}
                    title={
                        isDir
                            ? 'Klik untuk buka/tutup, klik dua kali untuk masuk folder'
                            : onOpenFile
                              ? `${entry.name} · klik dua kali untuk edit`
                              : entry.name
                    }
                >
                    {onCheck && (
                        <input
                            type="checkbox"
                            checked={!!checked?.has(path)}
                            onChange={() => onCheck(path, entry)}
                            onClick={(e) => e.stopPropagation()}
                            onDoubleClick={(e) => e.stopPropagation()}
                            aria-label={`Pilih ${entry.name}`}
                            className="accent-primary size-3.5 shrink-0 cursor-pointer"
                        />
                    )}
                    {/* spans, not <button>s: a mouse press on a form control never starts the row's drag in Chrome */}
                    <span
                        {...pressable(isDir ? () => onToggle(path) : undefined)}
                        onClick={(e) => isDir && !(onSelect && modified(e)) && onToggle(path)}
                        className={cn('text-muted-foreground grid size-4 shrink-0 place-items-center', !isDir && 'invisible')}
                        aria-label={branch ? `Tutup ${entry.name}` : `Buka ${entry.name}`}
                    >
                        {branch === 'loading' ? (
                            <LoaderCircle className="size-3.5 animate-spin" />
                        ) : (
                            <ChevronRight className={cn('size-3.5 transition-transform', branch && 'rotate-90')} />
                        )}
                    </span>
                    <Icon
                        className={cn('size-4 shrink-0', isDir ? 'text-amber-500' : entry.type === 'link' ? 'text-muted-foreground' : kind.color)}
                    />
                    <span
                        {...pressable(isDir ? () => onToggle(path) : onOpenFile && (() => onOpenFile(path)))}
                        className="min-w-0 flex-1 truncate text-left outline-none focus-visible:underline"
                        onClick={(e) => isDir && !(onSelect && modified(e)) && onToggle(path)}
                    >
                        {entry.name}
                    </span>
                    {github?.[path] && <GithubLink url={github[path]} onPull={onPull && (() => onPull(path))} />}
                    {!isDir && kind.ext && (
                        <span className="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] uppercase">
                            {kind.ext}
                        </span>
                    )}
                    <span className="text-muted-foreground w-16 shrink-0 text-right text-xs tabular-nums">
                        {entry.type === 'file' ? bytes(entry.size) : ''}
                    </span>
                    {entry.mode && (
                        <span
                            className="text-muted-foreground hidden w-40 shrink-0 truncate text-right font-mono text-xs lg:inline"
                            title={`izin ${entry.mode} · pemilik ${entry.owner}`}
                        >
                            {entry.mode} {entry.owner}
                        </span>
                    )}
                    <span className="text-muted-foreground hidden w-28 shrink-0 text-right text-xs tabular-nums xl:inline">{entry.modified}</span>
                </div>

                {branch && typeof branch === 'object' && !Array.isArray(branch) && (
                    <p className="border-b py-1.5 text-xs text-red-600" style={{ paddingLeft: `${2 + depth * 1.1}rem` }}>
                        {branch.error}
                    </p>
                )}
                {Array.isArray(branch) &&
                    (branch.length ? (
                        <FileTree {...props} dir={path} entries={branch} depth={depth + 1} />
                    ) : (
                        <p className="text-muted-foreground border-b py-1.5 text-xs" style={{ paddingLeft: `${2 + depth * 1.1}rem` }}>
                            (kosong)
                        </p>
                    ))}
            </div>
        );
    });
}
