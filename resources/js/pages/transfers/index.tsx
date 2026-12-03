import { confirmDialog } from '@/components/confirm-dialog';
import { ContextMenu, MenuItem } from '@/components/context-menu';
import { type Branch, type Entry, FileTree, join } from '@/components/file-tree';
import { Ip } from '@/components/ip';
import { SecretDialog } from '@/components/secret-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import AppLayout from '@/layouts/app-layout';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import type { Host } from '@/types/server';
import { Head } from '@inertiajs/react';
import { ArrowRight, ArrowUp, KeyRound, LoaderCircle, RefreshCw, X } from 'lucide-react';
import { DragEvent, useCallback, useEffect, useState } from 'react';

type Listing = { path: string; entries: Entry[] };
type Item = { host: string; path: string; name: string; type: Entry['type'] };
type Transfer = {
    id: number;
    source_host: string;
    source_path: string;
    dest_host: string;
    dest_path: string;
    status: 'running' | 'done' | 'failed' | 'cancelled';
    progress: number;
    detail: string | null;
    created_at: string;
};

const DRAG_TYPE = 'application/x-panel-item';
const parent = (dir: string) => dir.replace(/\/[^/]+\/?$/, '') || '/';
const stored = (key: string) => (typeof window === 'undefined' ? null : localStorage.getItem(key));

/** One side: pick a host, walk its folders, drag items out, accept drops from the other side. */
type Loc = { host: string; path: string };

/** One side: pick a host, walk its folders, tick or drag items out, accept drops from the other side. */
function Pane({
    side,
    hosts,
    target,
    onLocation,
    onDropItems,
}: {
    side: 'left' | 'right';
    hosts: Host[];
    /** where the other side is: "Transfer" in the right-click menu sends there */
    target?: Loc;
    onLocation: (loc?: Loc) => void;
    onDropItems: (items: Item[], host: string, dir: string) => void;
}) {
    const key = `panel.transfer.${side}`;
    const saved = JSON.parse(stored(key) ?? '{}') as { host?: string; path?: string };
    const [host, setHost] = useState(hosts.some((h) => h.alias === saved.host) ? saved.host! : '');
    const [listing, setListing] = useState<Listing>();
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string>();
    const [needsSecret, setNeedsSecret] = useState(false);
    const [askSecret, setAskSecret] = useState(false);
    const [over, setOver] = useState<string | null>(null);
    const [expanded, setExpanded] = useState<Record<string, Branch>>({});
    const [checked, setChecked] = useState<Map<string, Item>>(new Map());
    const [menu, setMenu] = useState<{ x: number; y: number }>();
    const closeMenu = useCallback(() => setMenu(undefined), []);

    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => onLocation(host && listing ? { host, path: listing.path } : undefined), [host, listing?.path]);
    useEffect(() => setChecked(new Map()), [host, listing?.path]);

    const check = (path: string, entry: Entry, only = false) =>
        setChecked((c) => {
            const next = new Map(only ? [] : c);
            if (!only && next.has(path)) next.delete(path);
            else next.set(path, { host, path, name: entry.name, type: entry.type });
            return next;
        });
    // ponytail: a ticked folder plus something ticked inside it copies that inner item twice (rsync just overwrites)
    const send = () => {
        if (target) onDropItems([...checked.values()], target.host, target.path);
        setMenu(undefined);
    };

    const open = useCallback(
        (path?: string) => {
            if (!host) return;
            setLoading(true);
            setError(undefined);
            setNeedsSecret(false);
            api<Listing>(`/servers/${host}/files${path ? `?path=${encodeURIComponent(path)}` : ''}`)
                .then((l) => {
                    setListing(l);
                    setExpanded({});
                    localStorage.setItem(key, JSON.stringify({ host, path: l.path }));
                })
                .catch((e: ApiError) => {
                    setError(e.message);
                    setNeedsSecret(!!e.data?.needs_secret);
                })
                .finally(() => setLoading(false));
        },
        [host, key],
    );

    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => open(saved.host === host ? saved.path : undefined), [host]);

    /** Expand a folder in place (loads its children once), or collapse it. */
    const toggle = (path: string) => {
        if (expanded[path]) {
            setExpanded(({ [path]: _closed, ...rest }) => rest);
            return;
        }
        setExpanded((x) => ({ ...x, [path]: 'loading' }));
        api<Listing>(`/servers/${host}/files?path=${encodeURIComponent(path)}`)
            .then((l) => setExpanded((x) => (path in x ? { ...x, [path]: l.entries } : x)))
            .catch((e: ApiError) => setExpanded((x) => (path in x ? { ...x, [path]: { error: e.message } } : x)));
    };

    const accept = (e: DragEvent) => e.dataTransfer.types.includes(DRAG_TYPE);
    const drop = (e: DragEvent, dir: string) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(null);
        const items = (JSON.parse(e.dataTransfer.getData(DRAG_TYPE) || '[]') as Item[]).filter(
            (item) => !(item.host === host && parent(item.path) === dir),
        );
        if (items.length) onDropItems(items, host, dir);
    };
    const hostInfo = hosts.find((h) => h.alias === host);

    return (
        <Card
            className={cn('flex min-h-[28rem] flex-col', over === '.' && 'ring-primary ring-2')}
            onDragOver={(e) => {
                if (accept(e) && listing) {
                    e.preventDefault();
                    setOver('.'); // rows stop propagation, so this is only off-row: the current folder itself
                }
            }}
            onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setOver(null)}
            onDrop={(e) => listing && drop(e, listing.path)}
        >
            <CardHeader className="grid gap-2">
                <div className="flex gap-2">
                    <Select value={host} onValueChange={setHost}>
                        <SelectTrigger className="h-9 min-w-0 flex-1">
                            <SelectValue placeholder="— pilih server —" />
                        </SelectTrigger>
                        <SelectContent>
                            {hosts.map((h) => (
                                <SelectItem key={h.alias} value={h.alias}>
                                    {h.alias} ({h.user}@<Ip>{h.hostname}</Ip>:{h.port})
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                    <Button
                        size="icon"
                        variant="outline"
                        disabled={!listing}
                        onClick={() => open(listing && parent(listing.path))}
                        title="Naik satu folder"
                    >
                        <ArrowUp />
                    </Button>
                    <Button size="icon" variant="outline" disabled={!host} onClick={() => open(listing?.path)} title="Muat ulang">
                        {loading ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
                    </Button>
                </div>
                {listing && (
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            open(new FormData(e.currentTarget).get('path') as string);
                        }}
                    >
                        <input
                            name="path"
                            key={listing.path}
                            defaultValue={listing.path}
                            className="bg-muted/40 h-8 w-full rounded-md border px-2 font-mono text-xs"
                        />
                    </form>
                )}
            </CardHeader>
            <CardContent className="flex-1 overflow-hidden">
                {error && (
                    <div className="grid gap-2 text-sm text-red-600">
                        {error}
                        {needsSecret && hostInfo && (
                            <Button size="sm" variant="secondary" className="w-fit" onClick={() => setAskSecret(true)}>
                                <KeyRound /> Masukkan {hostInfo.auth === 'key' ? 'passphrase' : 'password'}
                            </Button>
                        )}
                    </div>
                )}
                {!host && <p className="text-muted-foreground text-sm">Pilih server untuk menampilkan foldernya.</p>}
                {listing && (
                    <div className="max-h-[26rem] overflow-auto rounded-lg border text-sm">
                        {listing.entries.length === 0 && (
                            <p className="text-muted-foreground px-3 py-6 text-center">Folder kosong — seret file/folder ke sini</p>
                        )}
                        <FileTree
                            dir={listing.path}
                            entries={listing.entries}
                            expanded={expanded}
                            over={over}
                            onToggle={toggle}
                            onOpen={open}
                            onDragStart={(e, path, entry) => {
                                // dragging a ticked row takes every ticked item along
                                const items: Item[] = checked.has(path)
                                    ? [...checked.values()]
                                    : [{ host, path, name: entry.name, type: entry.type }];
                                e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(items));
                                e.dataTransfer.effectAllowed = 'copy';
                            }}
                            checked={new Set(checked.keys())}
                            onCheck={(path, entry) => check(path, entry)}
                            onRowContextMenu={(e, path, entry) => {
                                e.preventDefault();
                                if (!checked.has(path)) check(path, entry, true); // right-click an unticked row = just that row
                                setMenu({ x: e.clientX, y: e.clientY });
                            }}
                            onDragOverDir={(e, path) => {
                                if (accept(e)) {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setOver(path === listing.path ? '.' : path); // a top-level file row = this folder
                                }
                            }}
                            onDropDir={drop}
                        />
                    </div>
                )}
                {/* a row = into that folder; a list full of folders left no spot for "this folder" itself */}
                {listing && (
                    <p
                        className={cn(
                            'text-muted-foreground mt-2 rounded-lg border border-dashed px-3 py-3 text-center text-xs',
                            over === '.' && 'border-primary bg-primary/10 text-foreground',
                        )}
                    >
                        Lepas di sini untuk menyalin ke <span className="font-mono">{listing.path}</span>
                    </p>
                )}
                {checked.size > 0 && (
                    <div className="mt-2 flex items-center gap-2 text-xs">
                        <span className="text-muted-foreground flex-1">{checked.size} dipilih · klik kanan untuk transfer</span>
                        <Button size="sm" disabled={!target} onClick={send}>
                            <ArrowRight /> Transfer
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setChecked(new Map())}>
                            <X /> Batal pilih
                        </Button>
                    </div>
                )}
                {menu && (
                    <ContextMenu at={menu} onClose={closeMenu}>
                        <MenuItem className="w-72" disabled={!target} onClick={send}>
                            <ArrowRight />
                            <span className="min-w-0">
                                Transfer {checked.size} item ke
                                <span className="text-muted-foreground block truncate font-mono text-xs">
                                    {target ? `${target.host}:${target.path}` : 'pilih server di sisi lain dulu'}
                                </span>
                            </span>
                        </MenuItem>
                        <MenuItem onClick={() => (setChecked(new Map()), closeMenu())}>
                            <X /> Batal pilih
                        </MenuItem>
                    </ContextMenu>
                )}
            </CardContent>
            {hostInfo && <SecretDialog host={hostInfo} open={askSecret} onOpenChange={setAskSecret} onUnlocked={() => open(listing?.path)} />}
        </Card>
    );
}

const statusBadge: Record<Transfer['status'], string> = {
    running: 'bg-blue-500',
    done: 'bg-emerald-500',
    failed: 'bg-red-500',
    cancelled: 'bg-neutral-500',
};

export default function TransfersIndex({ hosts, transfers: initial }: { hosts: Host[]; transfers: Transfer[] }) {
    const [transfers, setTransfers] = useState(initial);
    const [pending, setPending] = useState<{ items: Item[]; host: string; dir: string }>();
    const [loc, setLoc] = useState<{ left?: Loc; right?: Loc }>({});
    const onDropItems = (items: Item[], host: string, dir: string) => {
        setError(undefined);
        setPending({ items, host, dir });
    };
    const [starting, setStarting] = useState(false);
    const [error, setError] = useState<string>();

    // Progress comes from the rsync log on the source server; poll only what is still running.
    const runningIds = transfers
        .filter((t) => t.status === 'running')
        .map((t) => t.id)
        .join(',');
    useEffect(() => {
        if (!runningIds) return;
        let busy = false;
        const timer = setInterval(async () => {
            if (busy) return;
            busy = true;
            try {
                const fresh = await api<Transfer[]>('/transfers/poll', { method: 'POST', body: { ids: runningIds.split(',').map(Number) } });
                setTransfers((all) => all.map((t) => fresh.find((f) => f.id === t.id) ?? t));
            } catch {
                // keep showing the last known state; next tick retries
            } finally {
                busy = false;
            }
        }, 2000);
        return () => clearInterval(timer);
    }, [runningIds]);

    const start = async () => {
        if (!pending) return;
        setStarting(true);
        setError(undefined);
        // one rsync per item; a failed one stays in the dialog (with its error) so "Mulai" retries just those
        const failed: Item[] = [];
        const errors: string[] = [];
        for (const item of pending.items) {
            try {
                const t = await api<Transfer>('/transfers', {
                    method: 'POST',
                    body: { source_host: item.host, source_path: item.path, dest_host: pending.host, dest_path: pending.dir },
                });
                setTransfers((all) => [t, ...all]);
            } catch (e) {
                failed.push(item);
                errors.push(`${item.name}: ${(e as ApiError).message}`);
            }
        }
        setStarting(false);
        if (failed.length) {
            setPending({ ...pending, items: failed });
            setError(errors.join('\n'));
        } else setPending(undefined);
    };

    const cancel = async (t: Transfer) => {
        const ok = await confirmDialog({
            title: 'Batalkan transfer?',
            description: `${t.source_path} → ${t.dest_host}\nFile yang sudah tersalin tetap ada.`,
            confirm: 'Batalkan transfer',
            destructive: true,
        });
        if (!ok) return;
        const fresh = await api<Transfer>(`/transfers/${t.id}`, { method: 'DELETE' });
        setTransfers((all) => all.map((x) => (x.id === t.id ? fresh : x)));
    };

    return (
        <AppLayout breadcrumbs={[{ title: 'Transfer', href: '/transfers' }]}>
            <Head title="Transfer" />
            <div className="flex flex-1 flex-col gap-6 p-4 md:p-6">
                <div>
                    <h1 className="text-xl font-semibold">Transfer antar server</h1>
                    <p className="text-muted-foreground text-sm">
                        Seret file/folder dari satu sisi ke folder di sisi lain. rsync berjalan di tmux pada server sumber — tetap jalan walau laptop
                        dimatikan.
                    </p>
                </div>

                <div className="grid gap-6 lg:grid-cols-2">
                    <Pane
                        side="left"
                        hosts={hosts}
                        target={loc.right}
                        onLocation={(l) => setLoc((x) => ({ ...x, left: l }))}
                        onDropItems={onDropItems}
                    />
                    <Pane
                        side="right"
                        hosts={hosts}
                        target={loc.left}
                        onLocation={(l) => setLoc((x) => ({ ...x, right: l }))}
                        onDropItems={onDropItems}
                    />
                </div>

                <Card>
                    <CardHeader>
                        <CardTitle className="text-base">Riwayat transfer</CardTitle>
                    </CardHeader>
                    <CardContent className="grid gap-3">
                        {transfers.length === 0 && <p className="text-muted-foreground text-sm">Belum ada transfer.</p>}
                        {transfers.map((t) => (
                            <div key={t.id} className="grid gap-2 rounded-lg border p-3 text-sm">
                                <div className="flex flex-wrap items-center gap-2">
                                    <Badge className={cn(statusBadge[t.status], 'text-white')}>{t.status}</Badge>
                                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                                        {t.source_host}:{t.source_path} <ArrowRight className="inline size-3" /> {t.dest_host}:{t.dest_path}
                                    </span>
                                    <span className="text-muted-foreground text-xs">{new Date(t.created_at).toLocaleString('id-ID')}</span>
                                    {t.status === 'running' && (
                                        <Button size="sm" variant="ghost" onClick={() => cancel(t)}>
                                            <X /> Batal
                                        </Button>
                                    )}
                                </div>
                                <div className="flex items-center gap-3">
                                    <div className="bg-muted h-2 flex-1 overflow-hidden rounded-full">
                                        <div
                                            className={cn(
                                                'h-full rounded-full transition-all',
                                                t.status === 'failed' ? 'bg-red-500' : 'bg-emerald-500',
                                            )}
                                            style={{ width: `${t.progress}%` }}
                                        />
                                    </div>
                                    <span className="w-10 text-right text-xs tabular-nums">{t.progress}%</span>
                                </div>
                                {t.detail && <p className="text-muted-foreground font-mono text-xs break-all">{t.detail}</p>}
                            </div>
                        ))}
                    </CardContent>
                </Card>
            </div>

            <Dialog open={!!pending} onOpenChange={(o) => !o && setPending(undefined)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>
                            Salin{' '}
                            {pending?.items.length === 1 ? (pending.items[0].type === 'dir' ? 'folder' : 'file') : `${pending?.items.length} item`}?
                        </DialogTitle>
                        <DialogDescription>File dengan nama sama di tujuan akan ditimpa. Tidak ada yang dihapus di sumber.</DialogDescription>
                    </DialogHeader>
                    <div className="bg-muted/50 grid max-h-64 gap-1 overflow-auto rounded-md p-3 font-mono text-xs break-all">
                        <p>dari: {pending?.items[0]?.host}</p>
                        {pending?.items.map((i) => (
                            <p key={i.path} className="pl-4">
                                {i.path}
                                {i.type === 'dir' && '/'}
                            </p>
                        ))}
                        <p className="mt-1">
                            ke&nbsp;&nbsp;: {pending?.host}:{pending && join(pending.dir, '')}
                        </p>
                    </div>
                    {error && <p className="text-sm whitespace-pre-wrap text-red-600">{error}</p>}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setPending(undefined)}>
                            Batal
                        </Button>
                        <Button onClick={start} disabled={starting}>
                            {starting && <LoaderCircle className="animate-spin" />} Mulai transfer
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </AppLayout>
    );
}
