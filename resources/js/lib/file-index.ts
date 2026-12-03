export type Node = { name: string; path: string; type: 'dir' | 'file' | 'link'; lazy: boolean };
/** Folder path -> its children, filled from one tree listing (plus lazily listed folders). */
export type Children = Record<string, Node[]>;
/** One tree row: type, size, path relative to the listed folder, 1 = folder not listed yet. */
export type Row = [type: Node['type'], size: number, rel: string, lazy: 0 | 1];

export const parentOf = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
const under = (root: string, rel: string) => (root === '/' ? `/${rel}` : `${root}/${rel}`);
const byKind = (a: Node, b: Node) => Number(b.type === 'dir') - Number(a.type === 'dir') || a.name.localeCompare(b.name);

/** Adds the rows listed under `root` to `into`; folders first, then by name. A listed folder gets [], a lazy one nothing. */
export function index(root: string, rows: Row[], into: Children = {}): Children {
    into[root] ??= [];
    for (const [type, , rel, lazy] of rows) {
        const path = under(root, rel);
        (into[parentOf(path)] ??= []).push({ name: rel.slice(rel.lastIndexOf('/') + 1), path, type, lazy: lazy === 1 });
        if (type === 'dir' && !lazy) into[path] ??= [];
    }
    for (const list of Object.values(into)) list.sort(byKind);
    return into;
}

/**
 * Rows of remote-fs.sh's `tree` ("d|f|l<TAB>size<TAB>relpath<TAB>depth|P"): P = pruned (node_modules, vendor, ...), and in
 * a partial listing a folder on the last level sent is listed later too. Same rules as FileController::tree.
 */
export function parseRows(text: string, partial: boolean): Row[] {
    const rows: Row[] = [];
    for (const line of text.split('\n')) {
        const [y, size, rel, depth] = line.split('\t');
        if (depth === undefined || !rel) continue;
        const type = y === 'd' ? 'dir' : y === 'l' ? 'link' : 'file';
        rows.push([type, Number(size), rel, depth === 'P' || (partial && y === 'd' && depth === '2') ? 1 : 0]);
    }
    return rows;
}

/** `from` now lives at `to`: re-keys it and everything under it. Unchanged map if `from` is unknown. */
export function moveNode(tree: Children, from: string, to: string): Children {
    const src = parentOf(from);
    const node = tree[src]?.find((n) => n.path === from);
    if (!node) return tree;
    const re = (p: string) => (p === from || p.startsWith(`${from}/`) ? to + p.slice(from.length) : p);
    const out: Children = {};
    for (const [dir, list] of Object.entries(tree)) {
        out[re(dir)] = list.filter((n) => n.path !== from).map((n) => (re(n.path) === n.path ? n : { ...n, path: re(n.path) }));
    }
    const dest = parentOf(to);
    // a folder not listed yet shows the item when it is opened
    if (out[dest]) out[dest] = [...out[dest], { ...node, path: to, name: to.slice(to.lastIndexOf('/') + 1) }].sort(byKind);
    return out;
}

/** A new file (upload) in a listed folder. */
export function addNode(tree: Children, path: string, type: Node['type']): Children {
    const dir = parentOf(path);
    if (!tree[dir] || tree[dir].some((n) => n.path === path)) return tree;
    return { ...tree, [dir]: [...tree[dir], { name: path.slice(path.lastIndexOf('/') + 1), path, type, lazy: false }].sort(byKind) };
}
