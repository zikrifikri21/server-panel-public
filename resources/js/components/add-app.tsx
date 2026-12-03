import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { api, ApiError, bytes, upload } from '@/lib/api';
import { collect, EXCLUDED, fromFileList, tarGz, type PackedFile } from '@/lib/tar';
import { cn } from '@/lib/utils';
import { FolderSearch, FolderUp, GitBranch, LoaderCircle, Plus } from 'lucide-react';
import { DragEvent, FormEvent, useEffect, useState } from 'react';

type Archive = { file: File; label: string };
type Result = { ok: boolean; output: string };
type Candidate = { name: string; type: string; version: string; static: string[] };
type Found = { suffix: string; apps: Candidate[] };
type Source = 'existing' | 'git' | 'upload';

// what stack.sh deploys (its TYPES); keep in sync with ServerController::APP_TYPES
const TYPES = ['laravel', 'ci3', 'ci4', 'yii', 'django', 'fastapi', 'flask', 'streamlit', 'node', 'bun'];
const NOTES: Record<string, string> = {
    laravel: 'asset dari public/ (otomatis), APP_URL = domain.',
    ci4: 'web root public/, app.baseURL + DB lewat env.',
    yii: 'web root web/, config/db.php diubah ke getenv().',
    node: 'image dibangun dari folder ini, script "start", port 3000 (env PORT).',
    bun: 'image dibangun dari folder ini, script "start", port 3000 (env PORT).',
};

const slug = (name: string) =>
    name
        .toLowerCase()
        .replace(/[^a-z0-9-]+/g, '-')
        .replace(/^-+|-+$/g, '');

/** Add an app to the stack: a folder already on the server (type + static folders detected), git clone, or drop a local folder / .zip / .tar.gz. */
export function AddApp({ base, disabled, onDone }: { base: string; disabled: boolean; onDone: (name: string, result: Result) => void }) {
    const [source, setSource] = useState<Source>('existing');
    const [found, setFound] = useState<Found | 'loading' | { error: string }>();
    const [form, setForm] = useState({ folder: '', name: '', type: 'laravel', domain: '', options: '', repo: '', branch: '' });
    const [archive, setArchive] = useState<Archive>();
    const [packing, setPacking] = useState<string>();
    const [progress, setProgress] = useState<number>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const [dragging, setDragging] = useState(false);

    const scan = () => {
        setFound('loading');
        api<Found>(`${base}/apps/candidates`)
            .then(setFound)
            .catch((e: ApiError) => setFound({ error: e.message }));
    };
    useEffect(() => {
        if (source === 'existing' && !found) scan();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [source]);

    const list = typeof found === 'object' && 'apps' in found ? found : undefined;
    const picked = list?.apps.find((a) => a.name === form.folder);

    /**
     * Picking a folder fills name, type, static= and a domain in the pattern the other apps use. The name follows
     * stack.sh's rule (a-z, 0-9, -); a folder named otherwise is renamed to it when added.
     */
    const pick = (folder: string) => {
        const app = list?.apps.find((a) => a.name === folder);
        if (!app) return setForm((f) => ({ ...f, folder: '', name: '' }));
        setForm((f) => ({
            ...f,
            folder: app.name,
            name: slug(app.name),
            type: TYPES.includes(app.type) ? app.type : 'auto',
            domain: list?.suffix ? `${slug(app.name)}.${list.suffix}` : f.domain,
            options: app.type === 'ci3' && app.static.length ? `static=${app.static.join(',')}` : '',
        }));
    };

    const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));

    const pack = async (files: PackedFile[], folder: string) => {
        setPacking(`Mengemas ${files.length} file…`);
        const { blob, skipped } = await tarGz(files);
        setPacking(undefined);
        setArchive({
            file: new File([blob], `${folder}.tar.gz`, { type: 'application/gzip' }),
            label: `${folder}/ · ${files.length - skipped.length} file · ${bytes(blob.size)}${skipped.length ? ` · ${skipped.length} path terlalu panjang dilewati` : ''}`,
        });
        setForm((f) => ({ ...f, name: f.name || slug(folder) }));
    };

    const takeFile = (file: File) => {
        if (!/\.(zip|tar\.gz|tgz)$/i.test(file.name)) {
            setError('Hanya folder, .zip, .tar.gz atau .tgz');
            return;
        }
        setArchive({ file, label: `${file.name} · ${bytes(file.size)}` });
        setForm((f) => ({ ...f, name: f.name || slug(file.name.replace(/\.(zip|tar\.gz|tgz)$/i, '')) }));
    };

    const onDrop = async (e: DragEvent) => {
        e.preventDefault();
        setDragging(false);
        setError(undefined);
        const entry = e.dataTransfer.items[0]?.webkitGetAsEntry();
        if (entry?.isDirectory) {
            await pack(await collect(entry as FileSystemDirectoryEntry), entry.name);
        } else if (e.dataTransfer.files[0]) {
            takeFile(e.dataTransfer.files[0]);
        }
    };

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(undefined);
        try {
            let result: Result;
            if (source !== 'upload') {
                result = await api<Result>(`${base}/apps`, { method: 'POST', body: { ...form, source } });
            } else {
                const data = new FormData();
                Object.entries({ ...form, source }).forEach(([k, v]) => v && data.append(k, v));
                data.append('archive', archive!.file);
                result = await upload<Result>(`${base}/apps`, data, setProgress);
            }
            onDone(form.name, result);
            if (result.ok) {
                setForm({ folder: '', name: '', type: 'laravel', domain: '', options: '', repo: '', branch: '' });
                setArchive(undefined);
                if (source === 'existing') scan();
            }
        } catch (err) {
            setError((err as ApiError).message);
        } finally {
            setBusy(false);
            setProgress(undefined);
        }
    };

    const ready = form.name && form.domain && (source === 'existing' ? picked : source === 'git' ? form.repo : archive) && !packing;

    return (
        <Card>
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle className="text-base">Tambah aplikasi</CardTitle>
                <div className="flex rounded-lg border p-0.5">
                    {(['existing', 'git', 'upload'] as const).map((s) => (
                        <button
                            key={s}
                            type="button"
                            onClick={() => setSource(s)}
                            className={cn('flex items-center gap-1.5 rounded-md px-3 py-1 text-sm', source === s && 'bg-muted font-medium')}
                        >
                            {s === 'existing' ? (
                                <FolderSearch className="size-4" />
                            ) : s === 'git' ? (
                                <GitBranch className="size-4" />
                            ) : (
                                <FolderUp className="size-4" />
                            )}
                            {s === 'existing' ? 'Folder di server' : s === 'git' ? 'Git clone' : 'Upload lokal'}
                        </button>
                    ))}
                </div>
            </CardHeader>
            <CardContent>
                <form onSubmit={submit} className="grid gap-4">
                    {source === 'existing' ? (
                        <div className="grid gap-1.5">
                            <Label htmlFor="folder">Folder di folder stack yang belum ada di apps.list</Label>
                            <div className="flex gap-2">
                                <Select value={picked?.name ?? ''} onValueChange={pick} disabled={found === 'loading'}>
                                    <SelectTrigger id="folder" className="h-9 min-w-0 flex-1">
                                        <SelectValue placeholder={found === 'loading' ? 'Memindai folder…' : '— pilih folder —'} />
                                    </SelectTrigger>
                                    <SelectContent>
                                        {list?.apps.map((a) => (
                                            <SelectItem key={a.name} value={a.name} disabled={!TYPES.includes(a.type)}>
                                                {a.name} · {a.type}
                                                {a.version && ` ${a.version}`}
                                                {!TYPES.includes(a.type) && ' (belum didukung stack.sh)'}
                                            </SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                <Button type="button" size="sm" variant="outline" onClick={scan} disabled={found === 'loading'}>
                                    {found === 'loading' ? <LoaderCircle className="animate-spin" /> : <FolderSearch />} Pindai
                                </Button>
                            </div>
                            {typeof found === 'object' && 'error' in found && <p className="text-sm text-red-600">{found.error}</p>}
                            {list && !list.apps.length && <p className="text-muted-foreground text-xs">Semua folder sudah ada di apps.list.</p>}
                            {picked && (
                                <p className="text-muted-foreground text-xs">
                                    Terdeteksi <strong>{picked.type}</strong>
                                    {picked.version && ` ${picked.version}`}
                                    {picked.type === 'ci3' &&
                                        (picked.static.length
                                            ? ` · folder statis (disajikan nginx): ${picked.static.join(', ')}. Hapus dari Opsi yang tidak perlu.`
                                            : ' · tidak ada folder statis terdeteksi (default stack.sh: assets).')}
                                    {NOTES[picked.type] && ` · ${NOTES[picked.type]}`}
                                    {['django', 'fastapi', 'flask', 'streamlit'].includes(picked.type) &&
                                        ' · image dibangun dari folder ini, port 8000; entry point dideteksi (atau isi entry= di Opsi).'}
                                </p>
                            )}
                            {picked && form.name && form.name !== picked.name && (
                                <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300">
                                    Nama app stack.sh hanya boleh huruf kecil, angka dan tanda minus: folder <code>{picked.name}</code> akan di-rename
                                    menjadi <code>{form.name}</code> saat ditambahkan.
                                </p>
                            )}
                        </div>
                    ) : source === 'git' ? (
                        <div className="grid gap-3 sm:grid-cols-[1fr_12rem]">
                            <div className="grid gap-1.5">
                                <Label htmlFor="repo">Repository</Label>
                                <Input id="repo" placeholder="https://github.com/user/repo.git" value={form.repo} onChange={set('repo')} />
                            </div>
                            <div className="grid gap-1.5">
                                <Label htmlFor="branch">Branch (opsional)</Label>
                                <Input id="branch" placeholder="main" value={form.branch} onChange={set('branch')} />
                            </div>
                            <p className="text-muted-foreground text-xs sm:col-span-2">
                                Repo privat: server harus punya akses (deploy key di ~/.ssh server, atau URL https dengan token).
                            </p>
                        </div>
                    ) : (
                        <label
                            onDragOver={(e) => {
                                e.preventDefault();
                                setDragging(true);
                            }}
                            onDragLeave={() => setDragging(false)}
                            onDrop={onDrop}
                            className={cn(
                                'grid cursor-pointer place-items-center gap-2 rounded-lg border-2 border-dashed p-6 text-center text-sm transition',
                                dragging ? 'border-primary bg-primary/5' : 'text-muted-foreground hover:bg-muted/40',
                            )}
                        >
                            <FolderUp className="size-8 opacity-60" />
                            {packing ?? archive?.label ?? 'Seret folder proyek, .zip atau .tar.gz ke sini — atau klik untuk pilih folder'}
                            <input
                                type="file"
                                className="hidden"
                                // @ts-expect-error non-standard but supported by every current browser
                                webkitdirectory=""
                                onChange={(e) =>
                                    e.target.files?.length && pack(fromFileList(e.target.files), e.target.files[0].webkitRelativePath.split('/')[0])
                                }
                            />
                            <span className="text-xs">Tidak ikut: {EXCLUDED.join(', ')}</span>
                        </label>
                    )}

                    <div className="grid gap-3 sm:grid-cols-4">
                        <div className="grid gap-1.5">
                            <Label htmlFor="name">Nama (folder)</Label>
                            <Input id="name" placeholder="shop-new" value={form.name} onChange={set('name')} />
                        </div>
                        <div className="grid gap-1.5">
                            <Label htmlFor="type">Tipe</Label>
                            <Select value={form.type} onValueChange={(value) => set('type')({ target: { value } })}>
                                <SelectTrigger id="type" className="h-9">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {[...TYPES, 'auto'].map((t) => (
                                        <SelectItem key={t} value={t}>
                                            {t}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="grid gap-1.5">
                            <Label htmlFor="domain">Domain</Label>
                            <Input id="domain" placeholder="app.example.org" value={form.domain} onChange={set('domain')} />
                        </div>
                        <div className="grid gap-1.5">
                            <Label htmlFor="options">Opsi</Label>
                            <Input id="options" placeholder="php=8.4 node=22 db=nama_db" value={form.options} onChange={set('options')} />
                        </div>
                    </div>

                    {error && <p className="text-sm text-red-600">{error}</p>}
                    <div className="flex items-center justify-end gap-3">
                        {progress !== undefined && (
                            <span className="text-muted-foreground text-sm tabular-nums">Upload {Math.round(progress * 100)}%</span>
                        )}
                        <Button type="submit" disabled={!ready || busy || disabled}>
                            {busy ? <LoaderCircle className="animate-spin" /> : <Plus />} Tambahkan
                        </Button>
                    </div>
                </form>
            </CardContent>
        </Card>
    );
}
