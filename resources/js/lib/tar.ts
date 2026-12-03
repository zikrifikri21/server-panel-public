// Pack a dropped folder into a .tar.gz in the browser (ustar + native CompressionStream, no library).

/** Folders/files never uploaded: dependencies are rebuilt on the server, local secrets/caches stay local. */
export const EXCLUDED = [
    'node_modules',
    'vendor',
    '.git',
    '.idea',
    '.vscode',
    '.env',
    'public/hot',
    'public/storage',
    'public/build',
    'storage/logs',
    'storage/framework/cache',
    'storage/framework/sessions',
    'storage/framework/views',
    'bootstrap/cache',
];

/** Skipped at any depth, not just the project root. */
const ANYWHERE = ['node_modules', '.git'];

const isExcluded = (path: string) =>
    EXCLUDED.some((e) => path === e || path.startsWith(`${e}/`)) || path.split('/').some((segment) => ANYWHERE.includes(segment));

export type PackedFile = { path: string; file: File };

/** Walk a dropped directory entry; returned paths are relative to that directory. */
export async function collect(root: FileSystemDirectoryEntry): Promise<PackedFile[]> {
    const out: PackedFile[] = [];
    const walk = async (dir: FileSystemDirectoryEntry, prefix: string): Promise<void> => {
        const reader = dir.createReader();
        // readEntries returns at most ~100 entries per call
        for (;;) {
            const batch = await new Promise<FileSystemEntry[]>((res, rej) => reader.readEntries(res, rej));
            if (!batch.length) break;
            for (const entry of batch) {
                const path = prefix + entry.name;
                if (isExcluded(path)) continue;
                if (entry.isDirectory) {
                    await walk(entry as FileSystemDirectoryEntry, `${path}/`);
                } else {
                    out.push({ path, file: await new Promise<File>((res, rej) => (entry as FileSystemFileEntry).file(res, rej)) });
                }
            }
        }
    };
    await walk(root, '');
    return out;
}

/** Files from <input webkitdirectory>: paths start with the chosen folder's name, which is dropped. */
export function fromFileList(list: FileList): PackedFile[] {
    return [...list]
        .map((file) => ({ path: file.webkitRelativePath.split('/').slice(1).join('/'), file }))
        .filter((f) => f.path && !isExcluded(f.path));
}

const enc = new TextEncoder();

function header(path: string, size: number, mtime: number): Uint8Array | null {
    const bytes = enc.encode(path);
    let name: Uint8Array = bytes;
    let prefix: Uint8Array = new Uint8Array();
    if (bytes.length > 100) {
        // ustar: split at a "/" so name <= 100 and prefix <= 155 bytes
        const cut = path.lastIndexOf('/', path.length - 1);
        const p = enc.encode(path.slice(0, cut));
        const n = enc.encode(path.slice(cut + 1));
        if (cut < 0 || p.length > 155 || n.length > 100) return null;
        [name, prefix] = [n, p];
    }
    const h = new Uint8Array(512);
    const put = (offset: number, value: Uint8Array | string) => h.set(typeof value === 'string' ? enc.encode(value) : value, offset);
    const octal = (n: number, len: number) => n.toString(8).padStart(len - 1, '0');
    put(0, name);
    put(100, '0000644');
    put(108, '0000000');
    put(116, '0000000');
    put(124, octal(size, 12));
    put(136, octal(Math.floor(mtime / 1000), 12));
    put(148, '        ');
    put(156, '0');
    put(257, 'ustar');
    put(263, '00');
    put(345, prefix);
    const sum = h.reduce((a, b) => a + b, 0);
    put(148, `${octal(sum, 7)}\0`);
    return h;
}

/** Returns the gzipped tarball and any paths too long for ustar (skipped). */
export async function tarGz(files: PackedFile[]): Promise<{ blob: Blob; skipped: string[] }> {
    const parts: BlobPart[] = [];
    const skipped: string[] = [];
    for (const { path, file } of files) {
        const h = header(path, file.size, file.lastModified);
        if (!h) {
            skipped.push(path);
            continue;
        }
        parts.push(h as Uint8Array<ArrayBuffer>, file);
        const pad = (512 - (file.size % 512)) % 512;
        if (pad) parts.push(new Uint8Array(pad));
    }
    parts.push(new Uint8Array(1024));
    const gz = new Blob(parts).stream().pipeThrough(new CompressionStream('gzip'));
    return { blob: await new Response(gz).blob(), skipped };
}
