import { AddApp } from '@/components/add-app';
import { confirmDialog } from '@/components/confirm-dialog';
import { ContextMenu, type MenuAt, MenuItem, MenuLabel, MenuSeparator } from '@/components/context-menu';
import { appEngine, DB_ENGINES, DbMigrateDialog } from '@/components/db-migrate';
import { DeployTrace } from '@/components/deploy-trace';
import { GithubLink } from '@/components/file-tree';
import { Ip } from '@/components/ip';
import { SecretDialog } from '@/components/secret-dialog';
import { Resources, StackShBadge, StateBadge } from '@/components/server-parts';
import { StackDocs } from '@/components/stack-docs';
import { StackFiles } from '@/components/stack-files';
import { StackShDialog } from '@/components/stack-sh-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tabs } from '@/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Shell, TerminalView } from '@/components/xterm';
import AppLayout from '@/layouts/app-layout';
import { api, ApiError, stream } from '@/lib/api';
import { cn } from '@/lib/utils';
import type { Host, Overview } from '@/types/server';
import { Head } from '@inertiajs/react';
import {
    CalendarClock,
    ChevronDown,
    Database,
    DatabaseBackup,
    EllipsisVertical,
    History,
    KeyRound,
    LoaderCircle,
    LogOut,
    PackageMinus,
    Play,
    RefreshCw,
    Rocket,
    Save,
    ShieldAlert,
    SquareTerminal,
    Undo2,
    Webhook,
} from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

type Output = { title: string; text: string; running: boolean };


/**
 * An app's Deploy button: yellow, with what came in, while pulled commits are not deployed yet; blue while its database
 * was moved to another engine (Migrasi database) and the app, stopped by that, waits for this deploy.
 */
function DeployButton({
    pending,
    dbMoved,
    className,
    primary,
    disabled,
    onClick,
}: {
    pending?: Overview['pending'][string];
    dbMoved?: Overview['db_pending'][string];
    className?: string;
    primary: boolean;
    disabled: boolean;
    onClick: () => void;
}) {
    const button = (
        <Button
            size="sm"
            variant={primary ? 'default' : 'secondary'}
            disabled={disabled}
            onClick={onClick}
            className={cn(className, pending && 'bg-amber-500 text-white hover:bg-amber-600', dbMoved && 'bg-sky-600 text-white hover:bg-sky-700')}
        >
            <Rocket /> Deploy
        </Button>
    );
    if (!pending && !dbMoved) return button;
    return (
        <TooltipProvider delayDuration={150}>
            <Tooltip>
                <TooltipTrigger asChild>{button}</TooltipTrigger>
                <TooltipContent className="max-w-sm">
                    {dbMoved && (
                        <p className="font-medium">
                            database pindah {DB_ENGINES[dbMoved.from] ?? dbMoved.from} → {DB_ENGINES[dbMoved.to] ?? dbMoved.to}: aplikasi berhenti
                            sampai di-deploy
                        </p>
                    )}
                    {pending && (
                        <p className={cn('font-medium', dbMoved && 'mt-1')}>
                            perubahan baru {pending.commits} commit{pending.stat && ` · ${pending.stat}`}
                        </p>
                    )}
                    {pending && pending.subjects.length > 0 && (
                        <ul className="mt-1 list-disc pl-4 text-xs">
                            {pending.subjects.map((subject, i) => (
                                <li key={i}>{subject}</li>
                            ))}
                        </ul>
                    )}
                </TooltipContent>
            </Tooltip>
        </TooltipProvider>
    );
}

export default function ServerShow({
    host,
    localStackSha,
    stackDir,
    stackReadme,
}: {
    host: Host;
    localStackSha: string | null;
    stackDir: string;
    stackReadme: string | null;
}) {
    const base = `/servers/${host.alias}`;
    const [ov, setOv] = useState<Overview>();
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(false);
    const [appsList, setAppsList] = useState('');
    const [output, setOutput] = useState<Output>();
    const [rawLog, setRawLog] = useState(false);
    const [danger, setDanger] = useState<{ command: string; reasons: string[] }>();
    const [confirmText, setConfirmText] = useState('');
    const [askSecret, setAskSecret] = useState(false);
    const [hasSecret, setHasSecret] = useState(host.has_secret);
    const [justAdded, setJustAdded] = useState<string>();
    type App = NonNullable<Overview['stack']>['apps'][number];
    const [appMenu, setAppMenu] = useState<{ at: MenuAt; app: App }>();
    const closeAppMenu = useCallback(() => setAppMenu(undefined), []);
    const [migrating, setMigrating] = useState<App>();
    // hidden until opened, or until an action whose result is the point (deploy, test, logs, a command) runs
    const [termOpen, setTermOpen] = useState(false);
    const [unseen, setUnseen] = useState(false);
    const [everOpened, setEverOpened] = useState(false);
    useEffect(() => {
        if (termOpen) setEverOpened(true);
    }, [termOpen]);
    const [stackShOpen, setStackShOpen] = useState(false);
    const [serverTab, setServerTab] = useState<'resources' | 'containers'>('resources');
    const [appsTab, setAppsTab] = useState<'apps' | 'edit'>('apps');
    const busy = output?.running ?? false;
    const root = host.user === 'root';

    const showOutput = (o: Output) => {
        setOutput(o);
        setTermOpen(true);
        setUnseen(false);
    };

    /** 401 from any call = password/passphrase needed (or expired after 30 min). */
    const handle = (e: unknown) => {
        const err = e as ApiError;
        if (err.data?.needs_secret) {
            setHasSecret(false);
            setAskSecret(true);
        }
        return err.message;
    };

    const load = useCallback(() => {
        setLoading(true);
        api<Overview>(`${base}/overview`)
            .then((data) => {
                setOv(data);
                setAppsList(data.stack?.apps_list ?? '');
                setError(undefined);
            })
            .catch((e) => setError(handle(e)))
            .finally(() => setLoading(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [base]);
    useEffect(load, [load]);

    const run = async (title: string, call: () => Promise<{ output: string }>) => {
        showOutput({ title, text: '', running: true });
        try {
            setOutput({ title, text: (await call()).output, running: false });
        } catch (e) {
            setOutput({ title, text: handle(e), running: false });
        }
    };

    const runStream = async (title: string, url: string, body: unknown) => {
        showOutput({ title, text: '', running: true });
        try {
            await stream(url, body, (chunk) => setOutput((o) => o && { ...o, text: o.text + chunk }));
        } catch (e) {
            const err = e as ApiError;
            if (err.data?.needs_confirm) {
                setOutput(undefined);
                return err;
            }
            setOutput((o) => o && { ...o, text: `${o.text}${handle(e)}` });
        }
        setOutput((o) => o && { ...o, running: false });
    };

    const deploy = async (app?: string) => {
        const label = app ? `deploy ${app}` : 'deploy SEMUA app';
        const ok = await confirmDialog({
            title: app ? `Deploy ${app}?` : `Deploy SEMUA app (${ov?.stack?.apps.length ?? 0})?`,
            description: app
                ? `Menjalankan stack.sh deploy ${app} di ${host.alias}: build, migrate, lalu container ${app} dibuat ulang.`
                : `Menjalankan stack.sh deploy di ${host.alias}: semua app di bawah di-build, di-migrate, dan container-nya dibuat ulang (sebentar tidak bisa diakses).`,
            items: app ? undefined : ov?.stack?.apps.map((a) => `${a.name}  (${a.type} · ${a.domain})`),
            confirm: app ? 'Deploy' : 'Deploy semua',
            destructive: !app,
            typeToConfirm: app ? undefined : host.alias,
        });
        if (!ok) return;
        await runStream(`stack.sh ${label}`, `${base}/deploy`, { app: app ?? null });
        load();
    };

    /** Migrasi database (right-click an app): `stack.sh dbmigrate`; afterwards the app's Deploy button is blue */
    const migrateDb = async (app: string, to: string, replace: boolean) => {
        setMigrating(undefined);
        await runStream(`stack.sh dbmigrate ${app} ${to}${replace ? ' --replace' : ''}`, `${base}/db-migrate`, { app, to, replace });
        load();
    };

    const exec = async (cmd: string, confirmWith?: string) => {
        const err = await runStream(`$ ${cmd}`, `${base}/exec`, { command: cmd, confirm: confirmWith ?? null });
        if (err?.data?.needs_confirm) {
            setConfirmText('');
            setDanger({ command: cmd, reasons: err.data.reasons ?? [] });
        }
    };

    /** GitHub icon: `git pull --ff-only` in that folder, after asking; new commits turn its Deploy button yellow */
    const pull = async (folder: string) => {
        const ok = await confirmDialog({
            title: `git pull di ${folder}?`,
            description: 'Menarik commit terbaru dari GitHub (fast-forward saja). Kode baru baru berjalan setelah Deploy.',
            confirm: 'Pull',
        });
        if (!ok) return;
        run(`git pull ${folder}`, () => api(`${base}/git/pull`, { method: 'POST', body: { folder } })).then(load);
    };

    type Deployed = { time: number; commit: string; log: string | null; subject: string };

    /** Output of that deploy, from the server's .panel/logs (kept 30 days) */
    const openLog = (app: string, log: string) => {
        setHist(undefined);
        run(`log deploy ${app}`, () => api(`${base}/deploy-log?log=${encodeURIComponent(log)}`));
    };
    const [hist, setHist] = useState<{ app: string; rows: Deployed[] }>();

    const historyOf = (app: string) => api<Deployed[]>(`${base}/history?app=${encodeURIComponent(app)}`);

    /** Context menu: deploy history of an app (newest first); a row's button rolls back to it */
    const history = (app: string) =>
        historyOf(app)
            .then((rows) => setHist({ app, rows }))
            .catch((e) => showOutput({ title: `riwayat deploy ${app}`, text: handle(e), running: false }));

    /** git reset --hard to a commit of the history + deploy; without `to`, the deploy before the current one */
    const rollback = async (app: string, to?: Deployed) => {
        if (!to) {
            try {
                const rows = await historyOf(app);
                to = rows.find((r) => r.commit !== rows[0]?.commit);
            } catch (e) {
                return showOutput({ title: `rollback ${app}`, text: handle(e), running: false });
            }
            if (!to) return showOutput({ title: `rollback ${app}`, text: 'Tidak ada deploy sebelumnya di riwayat.', running: false });
        }
        const ok = await confirmDialog({
            title: `Rollback ${app}?`,
            description: `Kode dikembalikan ke ${to.commit.slice(0, 7)} (${to.subject}) lalu di-deploy ulang. Perubahan yang belum di-commit membatalkan rollback. Database tidak ikut dikembalikan.`,
            confirm: 'Rollback',
            destructive: true,
        });
        if (!ok) return;
        setHist(undefined);
        await runStream(`rollback ${app}`, `${base}/rollback`, { app, commit: to.commit });
        load();
    };

    /** Context menu: stop the app and drop it from apps.list; folder kept, small/empty database + volumes deleted (stack.sh unrelease) */
    const unrelease = async (app: string) => {
        const ok = await confirmDialog({
            title: `Unrilis ${app}?`,
            description:
                'Container dihentikan dan app dihapus dari apps.list. Folder app TIDAK dihapus. Jika database kosong atau berisi ≤ 100 baris, database (di-backup dulu) dan volume app ikut dihapus; jika datanya banyak, data dibiarkan.',
            confirm: 'Unrilis',
            destructive: true,
        });
        if (!ok) return;
        await runStream(`unrelease ${app}`, `${base}/unrelease`, { app });
        load();
    };

    /** Context menu: turn the daily 02:00 database backup (cron on the server, kept 14 days) on or off */
    const scheduleBackup = async (app: string) => {
        const url = `${base}/backup-schedule`;
        let on: boolean;
        try {
            on = (await api<{ on: boolean }>(`${url}?app=${encodeURIComponent(app)}`)).on;
        } catch (e) {
            return showOutput({ title: `backup terjadwal ${app}`, text: handle(e), running: false });
        }
        const ok = await confirmDialog({
            title: on ? `Matikan backup terjadwal ${app}?` : `Aktifkan backup terjadwal ${app}?`,
            description: on
                ? 'Entri cron backup harian app ini dihapus. Backup yang sudah ada tidak disentuh.'
                : 'Tiap hari 02:00 server menjalankan stack.sh backup, dan backup lebih dari 14 hari dihapus. Hasil di folder backups/ stack; log di .panel/backup.log.',
            confirm: on ? 'Matikan' : 'Aktifkan',
        });
        if (!ok) return;
        run(`backup terjadwal ${app}`, async () => {
            const r = await api<{ on: boolean }>(url, { method: 'POST', body: { app, enabled: !on } });
            return { output: r.on ? 'Aktif: backup harian 02:00, disimpan 14 hari.' : 'Dimatikan.' };
        });
    };

    /** Context menu: URL + secret for GitHub > repo > Settings > Webhooks (auto-deploy on push) */
    const webhook = (app: string) =>
        run(`webhook ${app}`, async () => {
            const w = await api<{ url: string; secret: string }>(`${base}/webhook?app=${encodeURIComponent(app)}`);
            return {
                output: [
                    'GitHub > repo > Settings > Webhooks > Add webhook:',
                    `  Payload URL  : ${w.url}`,
                    '  Content type : application/json',
                    `  Secret       : ${w.secret}`,
                    '  Events       : Just the push event',
                    '',
                    `Push ke branch yang sedang aktif di folder ${app} akan menjalankan git pull + deploy. Hasilnya tercatat di Riwayat deploy (tombol Log).`,
                    'Syarat: panel harus bisa login ke server tanpa sandi (ssh-agent / key tanpa passphrase) dan URL di atas bisa dijangkau GitHub.',
                ].join('\n'),
            };
        });

    const forgetSecret = async () => {
        await api(`${base}/secret`, { method: 'DELETE' });
        setHasSecret(false);
    };

    const stack = ov?.stack;

    return (
        <AppLayout
            breadcrumbs={[
                { title: 'Server', href: '/servers' },
                { title: host.alias, href: base },
            ]}
        >
            <Head title={host.alias} />
            <div className="flex flex-1 flex-col gap-6 p-4 md:p-6">
                <div className="flex flex-wrap items-end justify-between gap-3">
                    <div>
                        <h1 className="text-xl font-semibold">{host.alias}</h1>
                        <p className="text-muted-foreground font-mono text-sm">
                            {host.user}@<Ip>{host.hostname}</Ip>:{host.port} {stack && `· ${stack.dir}`}
                        </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                        {ov && <StackShBadge remote={ov.stack_sh} local={localStackSha} onClick={() => setStackShOpen(true)} />}
                        {hasSecret ? (
                            <Button variant="outline" size="sm" onClick={forgetSecret} title="Lupakan sandi sekarang">
                                <LogOut /> Lupakan sandi
                            </Button>
                        ) : (
                            <Button variant="outline" size="sm" onClick={() => setAskSecret(true)}>
                                <KeyRound /> {host.auth === 'key' ? 'Passphrase' : 'Password'}
                            </Button>
                        )}
                        <Button variant="outline" size="sm" onClick={load} disabled={loading}>
                            {loading ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Muat ulang
                        </Button>
                    </div>
                </div>

                {error && <p className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm whitespace-pre-line">{error}</p>}

                <div className="grid gap-6 xl:grid-cols-3">
                    <Card>
                        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                            <CardTitle className="text-base">Server</CardTitle>
                            {stack && (
                                <Tabs
                                    value={serverTab}
                                    onChange={setServerTab}
                                    tabs={[
                                        { value: 'resources', label: 'Resource' },
                                        { value: 'containers', label: `Container (${stack.containers.length})` },
                                    ]}
                                />
                            )}
                        </CardHeader>
                        <CardContent>
                            {serverTab === 'resources' || !stack ? (
                                ov ? (
                                    <Resources r={ov.resources} />
                                ) : (
                                    <p className="text-muted-foreground text-sm">Memuat…</p>
                                )
                            ) : (
                                <ScrollArea className="rounded-lg border" viewportClassName="max-h-[16.5rem]">
                                    <div className="divide-y text-sm">
                                        {stack.containers.length === 0 && <p className="text-muted-foreground px-4 py-2.5">Belum ada container.</p>}
                                        {stack.containers.map((c) => (
                                            <div key={c.name} className="flex items-center gap-2 px-3 py-2">
                                                <div className="min-w-0 flex-1">
                                                    <p className="truncate font-medium">{c.service}</p>
                                                    <p className="text-muted-foreground truncate text-xs">{c.status}</p>
                                                </div>
                                                <StateBadge state={c.state} />
                                                <Button
                                                    size="sm"
                                                    variant="outline"
                                                    disabled={busy}
                                                    onClick={() =>
                                                        run(`logs ${c.service}`, () => api(`${base}/logs?service=${encodeURIComponent(c.service)}`))
                                                    }
                                                >
                                                    Log
                                                </Button>
                                            </div>
                                        ))}
                                    </div>
                                </ScrollArea>
                            )}
                        </CardContent>
                    </Card>

                    <Card className="min-w-0 xl:col-span-2">
                        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-3">
                                <CardTitle className="text-base">Aplikasi (apps.list)</CardTitle>
                                {stack && (
                                    <Tabs
                                        value={appsTab}
                                        onChange={setAppsTab}
                                        tabs={[
                                            { value: 'apps', label: `Daftar (${stack.apps.length})` },
                                            { value: 'edit', label: 'Edit apps.list' },
                                        ]}
                                    />
                                )}
                            </div>
                            {stack && appsTab === 'apps' && (
                                <div className="flex flex-wrap gap-2">
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={busy}
                                        onClick={() => run('stack.sh test', () => api(`${base}/test`))}
                                    >
                                        <Play /> Tes HTTP
                                    </Button>
                                    <Button size="sm" variant="destructive" disabled={busy} onClick={() => deploy()}>
                                        <Rocket /> Deploy semua
                                    </Button>
                                </div>
                            )}
                            {stack && appsTab === 'edit' && (
                                <Button
                                    size="sm"
                                    disabled={busy || appsList === stack.apps_list}
                                    onClick={() =>
                                        run('Simpan apps.list', () => api(`${base}/apps-list`, { method: 'PUT', body: { content: appsList } })).then(
                                            load,
                                        )
                                    }
                                >
                                    <Save /> Simpan
                                </Button>
                            )}
                        </CardHeader>
                        <CardContent>
                            {ov && !stack && <p className="text-muted-foreground text-sm">Tidak ada stack.conf di folder stack host ini.</p>}
                            {stack && appsTab === 'apps' && (
                                <ScrollArea className="rounded-lg border" viewportClassName="max-h-[17.75rem]">
                                    <div className="divide-y text-sm">
                                        {stack.apps.map((a) => (
                                            <div
                                                key={a.name}
                                                className="group flex items-center gap-3 px-3 py-2.5 sm:px-4"
                                                onContextMenu={(e) => {
                                                    e.preventDefault();
                                                    e.stopPropagation(); // else the same right-click reaches the menu's own "click elsewhere" listener and closes it
                                                    setAppMenu({ at: { x: e.clientX, y: e.clientY }, app: a });
                                                }}
                                            >
                                                <div className="min-w-0 flex-1">
                                                    <p className="flex min-w-0 items-center gap-1.5 font-medium">
                                                        <span className="truncate">{a.name}</span>
                                                        <span className="text-muted-foreground shrink-0 text-xs font-normal">{a.type}</span>
                                                        {ov?.github[a.name] && <GithubLink url={ov.github[a.name]} onPull={() => pull(a.name)} />}
                                                        {a.name === justAdded && <Badge className="ml-1">baru</Badge>}
                                                    </p>
                                                    <p className="text-muted-foreground truncate text-xs group-hover:break-all group-hover:whitespace-normal">
                                                        {a.domain} {a.options && `· ${a.options}`}
                                                    </p>
                                                </div>
                                                <DeployButton
                                                    className="shrink-0"
                                                    pending={ov?.pending[a.name]}
                                                    dbMoved={ov?.db_pending?.[a.name]}
                                                    primary={a.name === justAdded}
                                                    disabled={busy}
                                                    onClick={() => deploy(a.name)}
                                                />
                                                {/* the same menu as a right-click (which a phone has not): history, rollback, webhook, backups, … */}
                                                <Button
                                                    variant="ghost"
                                                    size="icon"
                                                    className="size-8 shrink-0"
                                                    aria-label={`Menu ${a.name}`}
                                                    title="Riwayat deploy, rollback, webhook, backup, …"
                                                    onMouseDown={(e) => e.stopPropagation()} // else the menu's own "click elsewhere" closes it first and this click reopens it
                                                    onClick={(e) => {
                                                        const r = e.currentTarget.getBoundingClientRect();
                                                        setAppMenu((m) => (m?.app.name === a.name ? undefined : { at: { x: r.right, y: r.bottom }, app: a }));
                                                    }}
                                                >
                                                    <EllipsisVertical />
                                                </Button>
                                            </div>
                                        ))}
                                    </div>
                                </ScrollArea>
                            )}
                            {stack && appsTab === 'edit' && (
                                <div className="grid gap-2">
                                    <textarea
                                        value={appsList}
                                        onChange={(e) => setAppsList(e.target.value)}
                                        spellCheck={false}
                                        className="focus-visible:ring-ring h-[17.75rem] w-full resize-none rounded-lg border bg-transparent p-3 font-mono text-xs leading-relaxed focus-visible:ring-2 focus-visible:outline-none"
                                    />
                                    <p className="text-muted-foreground text-xs">
                                        Versi sebelumnya disimpan sebagai apps.list.bak. Perubahan baru berlaku setelah deploy.
                                    </p>
                                </div>
                            )}
                        </CardContent>
                    </Card>
                </div>

                <Card>
                    <CardHeader className="flex flex-row items-start justify-between gap-2">
                        <CardTitle className="flex flex-wrap items-center gap-2 text-base">
                            <button
                                type="button"
                                onClick={() => {
                                    setTermOpen((o) => !o);
                                    setUnseen(false);
                                }}
                                className="flex items-center gap-2"
                                aria-expanded={termOpen}
                            >
                                <ChevronDown className={cn('size-4 transition-transform', !termOpen && '-rotate-90')} />
                                <SquareTerminal className="size-5" /> Terminal
                            </button>
                            {!termOpen && unseen && <Badge variant="secondary">output baru</Badge>}
                            {!termOpen && busy && <LoaderCircle className="size-4 animate-spin" />}
                            <span className="text-muted-foreground text-xs font-normal">
                                shell interaktif {host.user} (nano, top, htop jalan) · Ctrl+klik membuka link
                            </span>
                        </CardTitle>
                        <StackDocs readme={stackReadme} />
                    </CardHeader>
                    {/* once opened it only hides, so a root shell (and what runs in it) survives closing the card */}
                    {(termOpen || everOpened) && (
                        <CardContent className={cn('grid gap-3', !termOpen && 'hidden')}>
                            <Shell base={base} />
                            {output && (
                                <div className="grid gap-2">
                                    <p className="flex items-center gap-2 font-mono text-sm">
                                        {output.running && <LoaderCircle className="size-4 animate-spin" />}
                                        {output.title}
                                    </p>
                                    {/* stack.sh output (deploy, test, …) reads as its steps; the raw log stays one click away */}
                                    {output.text.includes('==>') ? (
                                        <>
                                            <DeployTrace key={output.title} text={output.text} running={output.running} />
                                            <details onToggle={(e) => setRawLog(e.currentTarget.open)} className="text-sm">
                                                <summary className="text-muted-foreground hover:text-foreground cursor-pointer select-none">
                                                    Log lengkap
                                                </summary>
                                                {rawLog && <TerminalView className={cn('mt-2', root ? 'h-80' : undefined)} text={output.text} />}
                                            </details>
                                        </>
                                    ) : (
                                        <TerminalView
                                            className={root ? 'h-80' : undefined}
                                            text={output.text || (output.running ? 'Menunggu output…' : '(tidak ada output)')}
                                        />
                                    )}
                                </div>
                            )}
                        </CardContent>
                    )}
                </Card>

                {ov && (
                    <StackFiles
                        base={base}
                        root={root && !stack ? '/' : stackDir}
                        isRoot={root}
                        github={ov.github}
                        onPull={pull}
                        apps={stack?.apps.map((a) => a.name)}
                        disabled={busy}
                    />
                )}

                {stack && (
                    <AddApp
                        base={base}
                        disabled={busy}
                        onDone={(name, result) => {
                            showOutput({ title: `Tambah ${name}`, text: result.output, running: false });
                            if (result.ok) {
                                setJustAdded(name);
                                load();
                            }
                        }}
                    />
                )}
            </div>

            <Dialog open={!!hist} onOpenChange={(o) => !o && setHist(undefined)}>
                <DialogContent className="sm:max-w-xl">
                    <DialogHeader>
                        <DialogTitle>Riwayat deploy {hist?.app}</DialogTitle>
                        <DialogDescription>Terbaru di atas. Rollback = kembalikan kode ke commit itu, lalu deploy ulang.</DialogDescription>
                    </DialogHeader>
                    <div className="max-h-80 divide-y overflow-y-auto text-sm">
                        {hist?.rows.map((r, i) => (
                            <div key={`${r.time}-${r.commit}`} className="flex items-center gap-3 py-2">
                                <div className="min-w-0 flex-1">
                                    <p className="truncate">
                                        <span className="font-mono">{r.commit.slice(0, 7)}</span> {r.subject}
                                    </p>
                                    <p className="text-muted-foreground text-xs">{new Date(r.time * 1000).toLocaleString('id-ID')}</p>
                                </div>
                                {r.log && (
                                    <Button size="sm" variant="ghost" onClick={() => openLog(hist.app, r.log!)}>
                                        Log
                                    </Button>
                                )}
                                {i === 0 ? (
                                    <Badge variant="secondary">berjalan</Badge>
                                ) : (
                                    <Button size="sm" variant="outline" disabled={busy || r.commit === hist.rows[0].commit} onClick={() => rollback(hist.app, r)}>
                                        <Undo2 /> Rollback
                                    </Button>
                                )}
                            </div>
                        ))}
                        {hist && !hist.rows.length && (
                            <p className="text-muted-foreground py-4 text-sm">Belum ada riwayat (tercatat mulai deploy berikutnya, hanya app git).</p>
                        )}
                    </div>
                </DialogContent>
            </Dialog>

            {appMenu && (
                <ContextMenu at={appMenu.at} onClose={closeAppMenu}>
                    <MenuLabel>{appMenu.app.name}</MenuLabel>
                    <MenuItem
                        disabled={busy}
                        onClick={() => {
                            closeAppMenu();
                            deploy(appMenu.app.name);
                        }}
                    >
                        <Rocket /> Deploy
                    </MenuItem>
                    <MenuItem
                        disabled={busy}
                        onClick={() => {
                            const app = appMenu.app.name;
                            closeAppMenu();
                            history(app);
                        }}
                    >
                        <History /> Riwayat deploy
                    </MenuItem>
                    <MenuItem
                        disabled={busy}
                        onClick={() => {
                            const app = appMenu.app.name;
                            closeAppMenu();
                            rollback(app);
                        }}
                    >
                        <Undo2 /> Rollback ke sebelumnya
                    </MenuItem>
                    <MenuItem
                        onClick={() => {
                            const app = appMenu.app.name;
                            closeAppMenu();
                            webhook(app);
                        }}
                    >
                        <Webhook /> Webhook auto-deploy
                    </MenuItem>
                    <MenuItem
                        disabled={busy || ['none', 'sqlite'].includes(appEngine(appMenu.app.options))}
                        onClick={() => {
                            const app = appMenu.app.name;
                            closeAppMenu();
                            run(`stack.sh backup ${app}`, () => api(`${base}/backup`, { method: 'POST', body: { app } }));
                        }}
                    >
                        <DatabaseBackup /> Backup database
                    </MenuItem>
                    <MenuItem
                        disabled={busy || ['none', 'sqlite'].includes(appEngine(appMenu.app.options))}
                        onClick={() => {
                            const app = appMenu.app.name;
                            closeAppMenu();
                            scheduleBackup(app);
                        }}
                    >
                        <CalendarClock /> Backup terjadwal…
                    </MenuItem>
                    <MenuSeparator />
                    <MenuItem
                        disabled={busy || ['none', 'sqlite'].includes(appEngine(appMenu.app.options))}
                        onClick={() => {
                            const app = appMenu.app;
                            closeAppMenu();
                            setMigrating(app);
                        }}
                    >
                        <Database /> Migrasi database…
                    </MenuItem>
                    <MenuItem
                        disabled={busy}
                        onClick={() => {
                            const app = appMenu.app.name;
                            closeAppMenu();
                            unrelease(app);
                        }}
                    >
                        <PackageMinus /> Unrilis app…
                    </MenuItem>
                </ContextMenu>
            )}
            <DbMigrateDialog app={migrating} onClose={() => setMigrating(undefined)} onMigrate={migrateDb} />

            <StackShDialog base={base} alias={host.alias} busy={busy} open={stackShOpen} onOpenChange={setStackShOpen} onChanged={load} />

            <SecretDialog
                host={host}
                open={askSecret}
                onOpenChange={setAskSecret}
                onUnlocked={() => {
                    setHasSecret(true);
                    load();
                }}
            />

            <Dialog open={!!danger} onOpenChange={(open) => !open && setDanger(undefined)}>
                <DialogContent>
                    <form
                        className="grid gap-4"
                        onSubmit={(e) => {
                            e.preventDefault();
                            const cmd = danger!.command;
                            setDanger(undefined);
                            exec(cmd, confirmText);
                        }}
                    >
                        <DialogHeader>
                            <DialogTitle className="flex items-center gap-2 text-red-600">
                                <ShieldAlert className="size-5" /> Perintah berbahaya
                            </DialogTitle>
                            <DialogDescription>Perintah ini bisa merusak server atau menghapus data:</DialogDescription>
                        </DialogHeader>
                        <pre className="rounded-md bg-neutral-950 p-3 font-mono text-xs whitespace-pre-wrap text-neutral-100">{danger?.command}</pre>
                        <ul className="list-disc pl-5 text-sm">{danger?.reasons.map((r) => <li key={r}>{r}</li>)}</ul>
                        <div className="grid gap-1.5 text-sm">
                            <label htmlFor="confirm">
                                Ketik <code className="font-semibold">{host.alias}</code> untuk menjalankan:
                            </label>
                            <Input id="confirm" autoFocus autoComplete="off" value={confirmText} onChange={(e) => setConfirmText(e.target.value)} />
                        </div>
                        <DialogFooter>
                            <Button type="button" variant="outline" onClick={() => setDanger(undefined)}>
                                Batal
                            </Button>
                            <Button type="submit" variant="destructive" disabled={confirmText !== host.alias}>
                                Jalankan tetap
                            </Button>
                        </DialogFooter>
                    </form>
                </DialogContent>
            </Dialog>
        </AppLayout>
    );
}
