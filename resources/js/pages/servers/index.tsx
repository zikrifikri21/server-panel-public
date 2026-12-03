import { confirmDialog, promptDialog } from '@/components/confirm-dialog';
import { Ip } from '@/components/ip';
import { SecretDialog } from '@/components/secret-dialog';
import { Resources, StackShBadge } from '@/components/server-parts';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox } from '@/components/ui/checkbox';
import AppLayout from '@/layouts/app-layout';
import { api, ApiError } from '@/lib/api';
import { serverNames, setServerName } from '@/lib/server-names';
import type { Host, Overview } from '@/types/server';
import { Head, Link } from '@inertiajs/react';
import { Download, KeyRound, LoaderCircle, Pencil, Upload } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

type State = { loading: boolean; data?: Overview; error?: string; needsSecret?: boolean };
type UploadResult = { host: string; ok: boolean; message: string };

const STORAGE_KEY = 'panel.selected';
/** Each overview is a full SSH login (pure-PHP crypto): keep the local machine responsive. */
const MAX_PARALLEL = 2;

/** localStorage is absent during SSR. */
const stored = (key: string) => (typeof window === 'undefined' ? null : localStorage.getItem(key));

export default function ServersIndex({ hosts, localStackSha }: { hosts: Host[]; localStackSha: string | null }) {
    const [states, setStates] = useState<Record<string, State>>({});
    const [selected, setSelected] = useState<string[]>(() => {
        const saved: string[] = JSON.parse(stored(STORAGE_KEY) ?? '[]');
        return saved.filter((a) => hosts.some((h) => h.alias === a));
    });
    const [onlySelected, setOnlySelected] = useState(() => stored(`${STORAGE_KEY}.only`) === '1');
    const [uploading, setUploading] = useState(false);
    const [results, setResults] = useState<UploadResult[]>([]);
    const [unlocking, setUnlocking] = useState<Host>();
    const [hasSecret, setHasSecret] = useState<Record<string, boolean>>(() => Object.fromEntries(hosts.map((h) => [h.alias, h.has_secret])));

    useEffect(() => localStorage.setItem(STORAGE_KEY, JSON.stringify(selected)), [selected]);
    useEffect(() => localStorage.setItem(`${STORAGE_KEY}.only`, onlySelected ? '1' : '0'), [onlySelected]);

    const queue = useRef<string[]>([]);
    const active = useRef(0);
    const pump = useCallback(() => {
        while (active.current < MAX_PARALLEL && queue.current.length) {
            const alias = queue.current.shift()!;
            active.current++;
            api<Overview>(`/servers/${alias}/overview`)
                .then((data) => setStates((s) => ({ ...s, [alias]: { loading: false, data } })))
                .catch((e: ApiError) =>
                    setStates((s) => ({ ...s, [alias]: { loading: false, error: e.message, needsSecret: e.data?.needs_secret } })),
                )
                .finally(() => {
                    active.current--;
                    pump();
                });
        }
    }, []);

    const load = useCallback(
        (aliases: string[]) => {
            const fresh = aliases.filter((a) => !queue.current.includes(a));
            setStates((s) => ({ ...s, ...Object.fromEntries(fresh.map((a) => [a, { ...s[a], loading: true }])) }));
            queue.current.push(...fresh);
            pump();
        },
        [pump],
    );

    // Only the saved selection loads on open; everything else waits for a click.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    useEffect(() => load(selected), []);

    // A key passphrase unlocks every host using that key, so retry all locked hosts.
    const unlocked = (host: Host) => {
        setHasSecret((e) => ({ ...e, [host.alias]: true }));
        load(hosts.filter((h) => h.alias === host.alias || states[h.alias]?.needsSecret).map((h) => h.alias));
    };

    const locked = hosts.filter((h) => states[h.alias]?.needsSecret);

    // One card per physical server: users on the same HostName:Port share CPU/RAM/disk.
    const groups = useMemo(() => {
        const map = new Map<string, Host[]>();
        hosts
            .filter((h) => !onlySelected || selected.includes(h.alias))
            .forEach((h) => map.set(`${h.hostname}:${h.port}`, [...(map.get(`${h.hostname}:${h.port}`) ?? []), h]));
        return [...map.entries()];
    }, [hosts, onlySelected, selected]);

    const toggle = (aliases: string[], on: boolean) =>
        setSelected((s) => (on ? [...new Set([...s, ...aliases])] : s.filter((a) => !aliases.includes(a))));

    const upload = async () => {
        const ok = await confirmDialog({
            title: `Upload stack.sh ke ${selected.length} host?`,
            description: 'stack.sh lokal ditimpa ke host berikut. Versi lama disimpan sebagai stack.sh.bak.',
            items: selected,
            confirm: 'Upload',
        });
        if (!ok) return;
        setUploading(true);
        try {
            const res = await api<{ results: UploadResult[] }>('/stack-sh/upload', { method: 'POST', body: { hosts: selected } });
            setResults(res.results);
            load(res.results.map((r) => r.host));
        } catch (e) {
            setResults([{ host: '-', ok: false, message: (e as Error).message }]);
        } finally {
            setUploading(false);
        }
    };

    const [names, setNames] = useState(serverNames);
    /** A display name for a physical server, in this browser only; ~/.ssh/config stays as it is. */
    const rename = async (server: string) => {
        const name = await promptDialog({
            title: `Nama untuk server ${server}`,
            description: 'Hanya tampilan di panel (disimpan di browser ini). ~/.ssh/config tidak diubah. Kosongkan untuk kembali ke IP.',
            input: { label: 'Nama alias', value: names[server] ?? '', placeholder: 'VPS Hostinger' },
            confirm: 'Simpan',
            allowEmpty: true,
        });
        if (name === null) return;
        setNames(setServerName(server, name));
    };

    return (
        <AppLayout breadcrumbs={[{ title: 'Server', href: '/servers' }]}>
            <Head title="Server" />
            <div className="flex flex-1 flex-col gap-6 p-4 md:p-6">
                <div className="flex flex-wrap items-end justify-between gap-3">
                    <div>
                        <h1 className="text-xl font-semibold">Server</h1>
                        <p className="text-muted-foreground text-sm">
                            {hosts.length} host dari ~/.ssh/config · {selected.length} terpilih (dimuat otomatis saat halaman dibuka)
                        </p>
                    </div>
                    <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                        <label className="flex w-full items-center gap-2 text-sm sm:w-auto">
                            <Checkbox checked={onlySelected} onCheckedChange={(v) => setOnlySelected(v === true)} />
                            Hanya terpilih
                        </label>
                        <Button className="grow sm:grow-0" variant="outline" disabled={!selected.length} onClick={() => load(selected)}>
                            <Download /> Muat terpilih ({selected.length})
                        </Button>
                        <Button className="grow sm:grow-0" disabled={!selected.length || uploading || !localStackSha} onClick={upload}>
                            {uploading ? <LoaderCircle className="animate-spin" /> : <Upload />} Upload stack.sh ({selected.length})
                        </Button>
                    </div>
                </div>

                {locked.length > 0 && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
                        <span>
                            {locked.length} host terkunci: {locked.map((h) => h.alias).join(', ')}
                        </span>
                        <Button size="sm" onClick={() => setUnlocking(locked[0])}>
                            <KeyRound /> Buka kunci semua
                        </Button>
                    </div>
                )}

                {!localStackSha && (
                    <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm">
                        stack.sh lokal tidak ditemukan — atur <code>PANEL_STACK_SH</code> di .env.
                    </p>
                )}

                {results.length > 0 && (
                    <Card>
                        <CardHeader>
                            <CardTitle className="text-base">Hasil</CardTitle>
                        </CardHeader>
                        <CardContent className="grid gap-1 text-sm">
                            {results.map((r) => (
                                <p key={r.host} className={r.ok ? 'text-emerald-600' : 'text-red-600'}>
                                    {r.ok ? '✓' : '✗'} {r.host} — {r.message}
                                </p>
                            ))}
                        </CardContent>
                    </Card>
                )}

                {onlySelected && !groups.length && (
                    <p className="text-muted-foreground text-sm">
                        Belum ada host terpilih. Matikan "Hanya terpilih" lalu centang host yang mau dipantau.
                    </p>
                )}

                {groups.map(([server, members]) => {
                    const resources = members.map((m) => states[m.alias]?.data?.resources).find(Boolean);
                    const aliases = members.map((m) => m.alias);
                    const allOn = aliases.every((a) => selected.includes(a));
                    return (
                        <Card key={server}>
                            <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-4 px-4 sm:px-6">
                                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                                    <Checkbox
                                        checked={allOn ? true : aliases.some((a) => selected.includes(a)) ? 'indeterminate' : false}
                                        onCheckedChange={() => toggle(aliases, !allOn)}
                                        aria-label={`Pilih semua host di ${server}`}
                                    />
                                    <CardTitle className="text-base">
                                        {names[server] ? (
                                            <>
                                                {names[server]} <Ip className="text-muted-foreground font-mono text-xs font-normal">{server}</Ip>
                                            </>
                                        ) : (
                                            <Ip className="font-mono">{server}</Ip>
                                        )}
                                    </CardTitle>
                                    <Button size="sm" variant="ghost" onClick={() => rename(server)} title="Beri nama tampilan untuk server ini">
                                        <Pencil /> Alias
                                    </Button>
                                    <Button size="sm" variant="ghost" onClick={() => load(aliases)}>
                                        <Download /> Muat semua ({aliases.length})
                                    </Button>
                                </div>
                                {resources && (
                                    <div className="w-full max-w-sm">
                                        <Resources r={resources} />
                                    </div>
                                )}
                            </CardHeader>
                            <CardContent className="divide-y rounded-lg border p-0">
                                {members.map((h) => {
                                    const st = states[h.alias];
                                    const ov = st?.data;
                                    const running = ov?.stack?.containers.filter((c) => c.state === 'running').length ?? 0;
                                    const total = ov?.stack?.containers.length ?? 0;
                                    return (
                                        // Phone: [checkbox][name + user][Buka] on one line, badges on their own line below.
                                        // sm and up: the original single wrapping row (Buka last via order-last).
                                        <div
                                            key={h.alias}
                                            className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-3 py-3 text-sm sm:flex sm:flex-wrap sm:px-4"
                                        >
                                            <Checkbox
                                                checked={selected.includes(h.alias)}
                                                onCheckedChange={(v) => toggle([h.alias], v === true)}
                                                aria-label={`Pilih ${h.alias}`}
                                            />
                                            <Link href={`/servers/${h.alias}`} className="min-w-0 font-medium break-words hover:underline sm:min-w-40">
                                                {h.alias}
                                                <span className="text-muted-foreground block text-xs font-normal">
                                                    {h.user || '(user default)'}
                                                    {h.auth === 'password' && ' · login password'}
                                                </span>
                                            </Link>
                                            <Button size="sm" variant="outline" asChild className="sm:order-last">
                                                <Link href={`/servers/${h.alias}`}>Buka</Link>
                                            </Button>
                                            <div className="col-span-3 flex min-w-0 flex-wrap items-center gap-2 sm:col-span-1 sm:flex-1">
                                                {!st && (
                                                    <Button size="sm" variant="ghost" onClick={() => load([h.alias])}>
                                                        <Download /> Muat
                                                    </Button>
                                                )}
                                                {st?.loading && <LoaderCircle className="text-muted-foreground size-4 animate-spin" />}
                                                {st?.error && <span className="min-w-0 text-xs [overflow-wrap:anywhere] text-red-600">{st.error}</span>}
                                                {st?.needsSecret && (
                                                    <Button size="sm" variant="secondary" onClick={() => setUnlocking(h)}>
                                                        <KeyRound /> Masukkan {h.auth === 'key' ? 'passphrase' : 'password'}
                                                    </Button>
                                                )}
                                                {hasSecret[h.alias] && <Badge variant="outline">sandi tersimpan</Badge>}
                                                {ov && !ov.stack && <Badge variant="outline">tanpa stack</Badge>}
                                                {ov?.stack && (
                                                    <>
                                                        <Badge variant={running === total ? 'secondary' : 'destructive'}>
                                                            {running}/{total} container jalan
                                                        </Badge>
                                                        <Badge variant="outline">{ov.stack.apps.length} app</Badge>
                                                        <StackShBadge remote={ov.stack_sh} local={localStackSha} />
                                                    </>
                                                )}
                                            </div>
                                        </div>
                                    );
                                })}
                            </CardContent>
                        </Card>
                    );
                })}
            </div>
            {unlocking && (
                <SecretDialog
                    host={unlocking}
                    open
                    onOpenChange={(open) => !open && setUnlocking(undefined)}
                    onUnlocked={() => unlocked(unlocking)}
                />
            )}
        </AppLayout>
    );
}
