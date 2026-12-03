import { Ip } from '@/components/ip';
import { Meter, StateBadge } from '@/components/server-parts';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import AppLayout from '@/layouts/app-layout';
import { api, ApiError, bytes } from '@/lib/api';
import { serverName } from '@/lib/server-names';
import { cn } from '@/lib/utils';
import { Head, Link, router } from '@inertiajs/react';
import { Activity, HeartPulse, LoaderCircle, RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

type DashHost = { alias: string; user: string; hostname: string; port: number };
type ActivityRow = {
    id: number;
    host: string | null;
    action: string;
    detail: string | null;
    status: number;
    created_at: string;
    user: string | null;
};

/** scripts/health.sh: {static} once, then {sample} lines */
type Static = { os: string; kernel: string; hostname: string; cpu_model: string; cores: number; boot: number; docker: string; sessions: string[] };
type Sample = {
    t: number;
    /** per mille */
    cpu: number;
    load: number[];
    mem_total: number;
    mem_available: number;
    swap_total: number;
    swap_free: number;
    /** bytes per second */
    rx: number;
    tx: number;
    uptime: number;
    disks: { mount: string; size: number; used: number }[];
    procs: { pid: number; user: string; cpu: number; mem: number; cmd: string }[];
    containers: { name: string; state: string; status: string; cpu: number; mem: number }[];
};
type Health = { static?: Static; sample?: Sample; mode?: 'live' | 'poll'; error?: string };

/** Route names (LogActivity) as people say them. */
const ACTIONS: Record<string, string> = {
    'servers.deploy': 'Deploy',
    'servers.rollback': 'Rollback',
    'servers.exec': 'Perintah terminal',
    'servers.apps-list': 'Edit apps.list',
    'servers.apps.store': 'Tambah aplikasi',
    'servers.secret.store': 'Masukkan sandi',
    'servers.secret.forget': 'Lupakan sandi',
    'servers.files.move': 'Pindah file',
    'servers.files.upload': 'Unggah file',
    'servers.files.op': 'Operasi file',
    'servers.files.write': 'Simpan file',
    'servers.backup': 'Backup database',
    'servers.backup-schedule': 'Backup terjadwal',
    'servers.git.pull': 'git pull',
    'servers.stack-sh.repair': 'Perbaiki stack.sh',
    'stack-sh.upload': 'Upload stack.sh',
    'transfers.store': 'Transfer file',
    'transfers.destroy': 'Hapus transfer',
};

const POLL_MS = 10_000;

const uptime = (s: number) => {
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    return d ? `${d} hari ${h} jam` : `${h} jam ${Math.floor((s % 3600) / 60)} menit`;
};

/**
 * Live health of one host: terminal-server streams a sample every 2 s over one ssh connection; hosts it cannot log into
 * without a prompt (password) fall back to one panel request every 10 s. Nothing runs until a host is picked.
 */
function useHealth(alias: string | undefined): Health {
    const [health, setHealth] = useState<Health>({});
    useEffect(() => {
        setHealth({});
        if (!alias) return;
        const base = `/servers/${alias}`;
        let gone = false;
        let ws: WebSocket | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const take = (data: Partial<Health>, mode: Health['mode']) => !gone && setHealth((h) => ({ ...h, ...data, mode, error: undefined }));

        const poll = () =>
            api<Health>(`${base}/health`)
                .then((d) => take(d, 'poll'))
                .catch((e: ApiError) => !gone && setHealth((h) => ({ ...h, error: e.message })))
                .finally(() => {
                    if (!gone) timer = setTimeout(poll, POLL_MS);
                });

        api<{ url: string }>(`${base}/health/token`)
            .then(({ url }) => {
                if (gone) return;
                let got = false;
                ws = new WebSocket(url);
                ws.onmessage = (e) => {
                    got = true;
                    take(JSON.parse(e.data), 'live');
                };
                ws.onclose = (e) => {
                    if (gone) return;
                    if (!got)
                        poll(); // never connected (password host, sidecar down): ask the panel instead
                    else setHealth((h) => ({ ...h, error: `${e.reason || 'koneksi terputus'} — pilih ulang server untuk menyambung` }));
                };
            })
            .catch(() => !gone && poll());

        return () => {
            gone = true;
            ws?.close();
            clearTimeout(timer);
        };
    }, [alias]);
    return health;
}

/** The last samples as a line, scaled to its own peak (at least 10, so an idle container stays flat). */
function Spark({ points, className }: { points: number[]; className?: string }) {
    if (points.length < 2) return <span className={cn('inline-block h-4 w-16', className)} />;
    const max = Math.max(10, ...points);
    const d = points.map((v, i) => `${((i / (points.length - 1)) * 64).toFixed(1)},${(15 - (v / max) * 14).toFixed(1)}`).join(' ');
    return (
        <svg viewBox="0 0 64 16" className={cn('h-4 w-16 shrink-0', className)} aria-hidden>
            <polyline points={d} fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
    );
}

function HealthCard({ hosts }: { hosts: DashHost[] }) {
    const [alias, setAlias] = useState<string>();
    const h = useHealth(alias);
    const st = h.static;
    const s = h.sample;
    // CPU% of each running container over the last 30 samples (kept in the browser; reset when another server is picked)
    const [trend, setTrend] = useState<Record<string, number[]>>({});
    useEffect(() => setTrend({}), [alias]);
    useEffect(() => {
        if (!s) return;
        setTrend((t) => {
            const next = { ...t };
            for (const c of s.containers) if (c.state === 'running') next[c.name] = [...(next[c.name] ?? []), c.cpu ?? 0].slice(-30);
            return next;
        });
    }, [s?.t]); // eslint-disable-line react-hooks/exhaustive-deps
    const running = s?.containers.filter((c) => c.state === 'running').length ?? 0;

    return (
        <Card className="min-w-0">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
                <CardTitle className="flex items-center gap-2 text-base">
                    <HeartPulse className="size-5" /> Kesehatan server
                    {h.mode && (
                        <span className="text-muted-foreground flex items-center gap-1.5 text-xs font-normal">
                            <span className={cn('size-2 rounded-full', h.error ? 'bg-red-500' : 'animate-pulse bg-emerald-500')} />
                            {h.mode === 'live' ? 'realtime · tiap 2 dtk' : 'lewat panel · tiap 10 dtk'}
                        </span>
                    )}
                </CardTitle>
                <Select value={alias ?? ''} onValueChange={setAlias}>
                    <SelectTrigger className="h-9 w-full sm:w-80">
                        <SelectValue placeholder="— pilih server untuk dimuat —" />
                    </SelectTrigger>
                    <SelectContent>
                        {hosts.map((x) => (
                            <SelectItem key={x.alias} value={x.alias}>
                                {x.alias} (
                                {serverName(`${x.hostname}:${x.port}`) ?? (
                                    <>
                                        {x.user || 'user default'}@<Ip>{x.hostname}</Ip>:{x.port}
                                    </>
                                )}
                                )
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
            </CardHeader>
            <CardContent className="grid gap-5">
                {!alias && <p className="text-muted-foreground text-sm">Pilih server: datanya baru dimuat setelah dipilih.</p>}
                {alias && !s && !h.error && (
                    <p className="text-muted-foreground flex items-center gap-2 text-sm">
                        <LoaderCircle className="size-4 animate-spin" /> Menghubungkan ke {alias}…
                    </p>
                )}
                {h.error && <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm">{h.error}</p>}

                {st && (
                    <div className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 xl:grid-cols-4">
                        <p>
                            <span className="text-muted-foreground">OS</span> {st.os}
                        </p>
                        <p>
                            <span className="text-muted-foreground">Kernel</span> {st.kernel}
                        </p>
                        <p className="truncate" title={st.cpu_model}>
                            <span className="text-muted-foreground">CPU</span> {st.cores} core · {st.cpu_model}
                        </p>
                        <p>
                            <span className="text-muted-foreground">Uptime</span> {s ? uptime(s.uptime) : '…'}
                        </p>
                        {st.docker && <p className="text-muted-foreground text-xs sm:col-span-2">{st.docker}</p>}
                    </div>
                )}

                {s && (
                    <>
                        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                            <Meter label="CPU" used={s.cpu} total={1000} text={`${(s.cpu / 10).toFixed(1)}%`} />
                            <Meter
                                label={`Load 1/5/15 m (${st?.cores ?? '?'} core)`}
                                used={s.load[0]}
                                total={st?.cores || 1}
                                text={s.load.map((l) => l.toFixed(2)).join(' / ')}
                            />
                            <Meter label="RAM" used={s.mem_total - s.mem_available} total={s.mem_total} />
                            {s.swap_total > 0 && <Meter label="Swap" used={s.swap_total - s.swap_free} total={s.swap_total} />}
                            {s.disks.map((d) => (
                                <Meter key={d.mount} label={`Disk ${d.mount}`} used={d.used} total={d.size} />
                            ))}
                            <div className="grid gap-1 text-xs">
                                <span className="text-muted-foreground">Jaringan</span>
                                <span className="tabular-nums">
                                    ↓ {bytes(s.rx)}/s · ↑ {bytes(s.tx)}/s
                                </span>
                            </div>
                        </div>

                        <div className="grid gap-5 xl:grid-cols-2">
                            <div className="grid min-w-0 gap-2">
                                <p className="text-sm font-medium">Proses teratas (CPU)</p>
                                <div className="overflow-x-auto rounded-lg border">
                                    <table className="w-full text-xs">
                                        <thead className="text-muted-foreground border-b text-left">
                                            <tr>
                                                <th className="px-2 py-1.5 font-normal">PID</th>
                                                <th className="px-2 py-1.5 font-normal">User</th>
                                                <th className="px-2 py-1.5 text-right font-normal">CPU%</th>
                                                <th className="px-2 py-1.5 text-right font-normal">RAM%</th>
                                                <th className="px-2 py-1.5 font-normal">Perintah</th>
                                            </tr>
                                        </thead>
                                        <tbody className="divide-y font-mono">
                                            {s.procs.map((p) => (
                                                <tr key={p.pid}>
                                                    <td className="px-2 py-1 tabular-nums">{p.pid}</td>
                                                    <td className="px-2 py-1">{p.user}</td>
                                                    <td className="px-2 py-1 text-right tabular-nums">{p.cpu.toFixed(1)}</td>
                                                    <td className="px-2 py-1 text-right tabular-nums">{p.mem.toFixed(1)}</td>
                                                    <td className="max-w-0 truncate px-2 py-1" title={p.cmd}>
                                                        {p.cmd}
                                                    </td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </div>
                            <div className="grid min-w-0 content-start gap-2">
                                <p className="text-sm font-medium">
                                    Container {running}/{s.containers.length} jalan
                                    {!s.containers.length && (
                                        <span className="text-muted-foreground font-normal"> (tidak ada / tanpa akses docker)</span>
                                    )}
                                </p>
                                {s.containers.length > 0 && (
                                    <ScrollArea className="rounded-lg border" viewportClassName="max-h-[15rem]">
                                        <div className="divide-y text-xs">
                                            {/* stopped ones first: they are what needs a look */}
                                            {[...s.containers]
                                                .sort(
                                                    (a, b) =>
                                                        Number(a.state === 'running') - Number(b.state === 'running') || a.name.localeCompare(b.name),
                                                )
                                                .map((c) => (
                                                    <div key={c.name} className="flex items-center gap-2 px-3 py-1.5">
                                                        <span className="min-w-0 flex-1 truncate font-mono">{c.name}</span>
                                                        {c.state === 'running' && (
                                                            <>
                                                                <Spark points={trend[c.name] ?? []} className="text-sky-500" />
                                                                <span className="text-muted-foreground shrink-0 tabular-nums" title="CPU · RAM (dari memori host); garis = CPU 30 sampel terakhir">
                                                                    {(c.cpu ?? 0).toFixed(1)}% · {(c.mem ?? 0).toFixed(1)}%
                                                                </span>
                                                            </>
                                                        )}
                                                        <span className="text-muted-foreground hidden truncate sm:inline">{c.status}</span>
                                                        <StateBadge state={c.state} />
                                                    </div>
                                                ))}
                                        </div>
                                    </ScrollArea>
                                )}
                                {!!st?.sessions.length && (
                                    <>
                                        <p className="mt-2 text-sm font-medium">Sesi login aktif</p>
                                        <ul className="text-muted-foreground font-mono text-xs">
                                            {st.sessions.map((x) => (
                                                <li key={x}>{x}</li>
                                            ))}
                                        </ul>
                                    </>
                                )}
                            </div>
                        </div>
                    </>
                )}
            </CardContent>
        </Card>
    );
}

function detailText(detail: string | null) {
    if (!detail) return '';
    try {
        return Object.entries(JSON.parse(detail) as Record<string, unknown>)
            .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : String(v)}`)
            .join(' · ');
    } catch {
        return detail;
    }
}

function ActivityCard({ activities }: { activities: ActivityRow[] }) {
    const [loading, setLoading] = useState(false);
    return (
        <Card className="min-w-0">
            <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                    <Activity className="size-5" /> Aktivitas panel
                    <span className="text-muted-foreground text-xs font-normal">{activities.length} terakhir</span>
                </CardTitle>
                <Button
                    size="sm"
                    variant="outline"
                    disabled={loading}
                    onClick={() => router.reload({ only: ['activities'], onStart: () => setLoading(true), onFinish: () => setLoading(false) })}
                >
                    {loading ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Muat ulang
                </Button>
            </CardHeader>
            <CardContent>
                {!activities.length && <p className="text-muted-foreground text-sm">Belum ada aktivitas (deploy, perintah, file, backup, …).</p>}
                {activities.length > 0 && (
                    <ScrollArea className="rounded-lg border" viewportClassName="max-h-[28rem]">
                        <div className="divide-y text-sm">
                            {activities.map((a) => (
                                <div key={a.id} tabIndex={0} className="group hover:bg-muted/40 flex items-start gap-3 px-3 py-2 outline-none focus:bg-muted/40">
                                    <span
                                        className={cn('mt-1.5 size-2 shrink-0 rounded-full', a.status < 400 ? 'bg-emerald-500' : 'bg-red-500')}
                                        title={`HTTP ${a.status}`}
                                    />
                                    <div className="min-w-0 flex-1">
                                        <p className="flex flex-wrap items-baseline gap-x-2">
                                            <span className="font-medium">{ACTIONS[a.action] ?? a.action}</span>
                                            {a.host && (
                                                <Link href={`/servers/${a.host}`} className="font-mono text-xs hover:underline">
                                                    {a.host}
                                                </Link>
                                            )}
                                            <span className="text-muted-foreground text-xs">
                                                {a.user ?? '?'} · {new Date(`${a.created_at.replace(' ', 'T')}Z`).toLocaleString('id-ID')}
                                            </span>
                                        </p>
                                        {/* satu baris "…"; hover (tap/fokus di layar sentuh) = lengkap ke bawah, seperti kartu apps.list */}
                                        {a.detail && (
                                            <p className="text-muted-foreground truncate font-mono text-xs group-focus-within:break-all group-focus-within:whitespace-normal group-hover:break-all group-hover:whitespace-normal">
                                                {detailText(a.detail)}
                                            </p>
                                        )}
                                    </div>
                                </div>
                            ))}
                        </div>
                    </ScrollArea>
                )}
            </CardContent>
        </Card>
    );
}

export default function Dashboard({ hosts, activities }: { hosts: DashHost[]; activities: ActivityRow[] }) {
    return (
        <AppLayout breadcrumbs={[{ title: 'Dashboard', href: '/dashboard' }]}>
            <Head title="Dashboard" />
            <div className="flex flex-1 flex-col gap-6 p-4 md:p-6">
                <h1 className="text-xl font-semibold">Dashboard</h1>
                <HealthCard hosts={hosts} />
                <ActivityCard activities={activities} />
            </div>
        </AppLayout>
    );
}
