import HeadingSmall from '@/components/heading-small';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import AppLayout from '@/layouts/app-layout';
import SettingsLayout from '@/layouts/settings/layout';
import { api, ApiError } from '@/lib/api';
import { type BreadcrumbItem } from '@/types';
import { Head } from '@inertiajs/react';
import { LoaderCircle } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

const breadcrumbs: BreadcrumbItem[] = [{ title: 'Notifikasi', href: '/settings/notifications' }];

type Fields = { wa_to: string; notify_mail: string; notify_url: string; backup_rclone: string };
type Status = { linked: boolean; me: string | null; login: { state: 'starting' | 'qr' | 'linked' | 'error'; svg?: string; message?: string } | null };

const URL = '/settings/notifications';

export default function Notifications({ settings }: { settings: Fields }) {
    const [form, setForm] = useState<Fields>(settings);
    const [status, setStatus] = useState<Status>();
    const [connecting, setConnecting] = useState(false);
    const [busy, setBusy] = useState(false);
    const [note, setNote] = useState<{ ok: boolean; text: string }>();
    const set = (k: keyof Fields) => (e: React.ChangeEvent<HTMLInputElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

    const load = useCallback(() => api<Status>(`${URL}/status`).then(setStatus).catch(() => undefined), []);
    useEffect(() => {
        load();
    }, [load]);
    // while the QR is up: the script reports every few seconds (new QR about each minute, then "linked")
    useEffect(() => {
        if (!connecting) return;
        const t = setInterval(() => load(), 2000);
        return () => clearInterval(t);
    }, [connecting, load]);
    useEffect(() => {
        if (status?.linked || status?.login?.state === 'error') setConnecting(false);
    }, [status]);

    const fail = (e: unknown) => setNote({ ok: false, text: e instanceof ApiError ? e.message : String(e) });

    const save = async () => {
        setBusy(true);
        setNote(undefined);
        try {
            await api(URL, { method: 'PUT', body: form });
            setNote({ ok: true, text: 'Tersimpan.' });
            return true;
        } catch (e) {
            fail(e);
            return false;
        } finally {
            setBusy(false);
        }
    };

    const test = async () => {
        if (!(await save())) return;
        setBusy(true);
        try {
            const r = await api<{ wa: string; mail: string }>(`${URL}/test`, { method: 'POST' });
            const label = (v: string) => (v === 'ok' ? 'terkirim' : v === 'off' ? 'tidak diatur' : `GAGAL (${v})`);
            setNote({ ok: r.wa !== 'ok' ? false : true, text: `WhatsApp: ${label(r.wa)} · Email: ${label(r.mail)}. Discord/Slack hanya dikirim dari server saat deploy gagal.` });
        } catch (e) {
            fail(e);
        } finally {
            setBusy(false);
        }
    };

    const connect = async () => {
        setNote(undefined);
        setConnecting(true);
        try {
            await api(`${URL}/wa/connect`, { method: 'POST' });
            load();
        } catch (e) {
            setConnecting(false);
            fail(e);
        }
    };

    const disconnect = async () => {
        await api(`${URL}/wa/disconnect`, { method: 'POST' }).catch(fail);
        load();
    };

    const login = status?.login;

    return (
        <AppLayout breadcrumbs={breadcrumbs}>
            <Head title="Notifikasi" />
            <SettingsLayout>
                <div className="space-y-6">
                    <HeadingSmall title="WhatsApp" description="Pesan saat deploy, rollback, atau auto-deploy gagal. Panel memakai perangkat tertaut sendiri." />

                    <div className="flex flex-wrap items-center gap-3">
                        {status?.linked ? (
                            <>
                                <Badge>Tertaut</Badge>
                                <span className="text-muted-foreground font-mono text-sm">{status.me?.split(':')[0].split('@')[0]}</span>
                                <Button variant="outline" size="sm" onClick={disconnect}>
                                    Putuskan
                                </Button>
                            </>
                        ) : (
                            <>
                                <Badge variant="secondary">Belum tertaut</Badge>
                                <Button size="sm" onClick={connect} disabled={connecting}>
                                    {connecting && <LoaderCircle className="animate-spin" />} Hubungkan WhatsApp
                                </Button>
                            </>
                        )}
                    </div>

                    {connecting && !status?.linked && (
                        <div className="grid gap-2 text-sm">
                            {login?.state === 'qr' && login.svg ? (
                                <>
                                    <div className="w-60 overflow-hidden rounded-lg border bg-white p-1" dangerouslySetInnerHTML={{ __html: login.svg }} />
                                    <p className="text-muted-foreground">
                                        Di HP: WhatsApp, Perangkat Tertaut, Tautkan Perangkat, lalu pindai kode ini. Kode diganti otomatis tiap menit.
                                    </p>
                                </>
                            ) : (
                                <p className="text-muted-foreground flex items-center gap-2">
                                    <LoaderCircle className="size-4 animate-spin" /> Menyiapkan kode QR…
                                </p>
                            )}
                        </div>
                    )}
                    {login?.state === 'error' && !status?.linked && <p className="text-sm text-red-600">Gagal menghubungkan: {login.message}</p>}

                    <div className="grid gap-2">
                        <Label htmlFor="wa_to">Nomor tujuan</Label>
                        <Input id="wa_to" value={form.wa_to} onChange={set('wa_to')} placeholder="0812xxxxxxx atau 62812xxxxxxx" />
                        <p className="text-muted-foreground text-xs">Boleh nomor sendiri. Kosong = WhatsApp mati.</p>
                    </div>
                </div>

                <div className="space-y-6">
                    <HeadingSmall title="Email dan webhook" description="Tujuan lain untuk kabar yang sama." />
                    <div className="grid gap-2">
                        <Label htmlFor="notify_mail">Email</Label>
                        <Input id="notify_mail" type="email" value={form.notify_mail} onChange={set('notify_mail')} placeholder="nama@contoh.com" />
                        <p className="text-muted-foreground text-xs">Memakai pengaturan MAIL_* di .env.</p>
                    </div>
                    <div className="grid gap-2">
                        <Label htmlFor="notify_url">Webhook Discord / Slack</Label>
                        <Input id="notify_url" value={form.notify_url} onChange={set('notify_url')} placeholder="https://discord.com/api/webhooks/…" />
                    </div>
                </div>

                <div className="space-y-6">
                    <HeadingSmall title="Backup terjadwal" description="Salinan tambahan backup harian ke S3 atau penyimpanan lain." />
                    <div className="grid gap-2">
                        <Label htmlFor="backup_rclone">Remote rclone</Label>
                        <Input id="backup_rclone" value={form.backup_rclone} onChange={set('backup_rclone')} placeholder="s3:nama-bucket/backups" />
                        <p className="text-muted-foreground text-xs">rclone harus terpasang dan dikonfigurasi di server. Berlaku untuk jadwal yang diaktifkan sesudahnya.</p>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-3">
                    <Button onClick={save} disabled={busy}>
                        Simpan
                    </Button>
                    <Button variant="outline" onClick={test} disabled={busy}>
                        {busy && <LoaderCircle className="animate-spin" />} Simpan dan kirim tes
                    </Button>
                    {note && <p className={note.ok ? 'text-muted-foreground text-sm' : 'text-sm text-red-600'}>{note.text}</p>}
                </div>
            </SettingsLayout>
        </AppLayout>
    );
}
