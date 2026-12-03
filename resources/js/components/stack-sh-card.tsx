import { confirmDialog } from '@/components/confirm-dialog';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { api, ApiError } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Check, LoaderCircle, RefreshCw, Upload, Wrench, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';

type Status = {
    path: string | null;
    exists: boolean;
    executable: boolean;
    crlf_lines: number;
    syntax: string;
    in_path: boolean;
    sha: string | null;
    templates: number;
    local_sha: string | null;
    local_templates: number;
};

/**
 * stack.sh health on one host, with "Perbaiki" (CRLF, +x, PATH) and "Perbarui" (upload the local kit). Opened from the
 * stack.sh badge in the page header; results show here, not in the Terminal. `onChanged` re-reads the overview (badge).
 */
export function StackShDialog({
    base,
    alias,
    busy,
    open,
    onOpenChange,
    onChanged,
}: {
    base: string;
    alias: string;
    busy: boolean;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onChanged: () => void;
}) {
    const [status, setStatus] = useState<Status>();
    const [error, setError] = useState<string>();
    const [result, setResult] = useState<string>();
    const [working, setWorking] = useState<'load' | 'repair' | 'update'>();

    const load = useCallback(() => {
        setWorking('load');
        api<Status>(`${base}/stack-sh`)
            .then((s) => {
                setStatus(s);
                setError(undefined);
            })
            .catch((e: ApiError) => setError(e.message))
            .finally(() => setWorking(undefined));
    }, [base]);
    useEffect(() => {
        if (open) load();
    }, [open, load]);

    const act = async (kind: 'repair' | 'update', call: () => Promise<string>) => {
        setWorking(kind);
        setResult(undefined);
        try {
            setResult(await call());
        } catch (e) {
            setResult((e as ApiError).message);
        }
        load();
        onChanged();
    };
    const repair = () => act('repair', async () => (await api<{ output: string }>(`${base}/stack-sh/repair`, { method: 'POST' })).output);
    const update = async () =>
        (await confirmDialog({
            title: `Perbarui stack.sh di ${alias}?`,
            description: 'Unggah stack.sh, README.md dan templates/ lokal. Versi lama disimpan sebagai stack.sh.bak.',
            confirm: 'Perbarui',
        })) &&
        act('update', async () => {
            const res = await api<{ results: { ok: boolean; message: string }[] }>('/stack-sh/upload', { method: 'POST', body: { hosts: [alias] } });
            return res.results.map((r) => `${r.ok ? '✓' : '✗'} ${r.message}`).join('\n');
        });

    const sameVersion = !!status?.sha && status.sha === status.local_sha;
    const syntaxOk = status?.syntax === 'ok';
    const checks: [string, boolean, string][] = status
        ? [
              ['Ada di server', status.exists, status.path ?? '-'],
              [
                  'Sama dengan versi lokal',
                  sameVersion,
                  status.local_sha ? (sameVersion ? 'terbaru' : 'beda versi — klik Perbarui') : 'stack.sh lokal tidak ditemukan',
              ],
              ['Bisa dieksekusi (+x)', status.executable, status.executable ? 'ok' : 'perlu chmod +x'],
              [
                  'Line ending Unix (tanpa CRLF)',
                  status.exists && status.crlf_lines === 0,
                  status.crlf_lines ? `${status.crlf_lines} baris CRLF` : 'ok',
              ],
              ['Sintaks bash valid', syntaxOk, syntaxOk ? 'ok' : status.syntax || '-'],
              ['Ada di PATH', status.in_path, status.in_path ? 'bisa dipanggil sebagai stack.sh' : 'belum'],
              [
                  'templates/',
                  status.templates >= status.local_templates && status.templates > 0,
                  `${status.templates} file di server, ${status.local_templates} lokal`,
              ],
          ]
        : [];
    const needsRepair = !!status?.exists && (!status.executable || status.crlf_lines > 0 || !status.in_path);

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-2xl">
                <DialogHeader>
                    <DialogTitle>stack.sh di {alias}</DialogTitle>
                    <DialogDescription>
                        Perbaiki: hapus CRLF, chmod +x, tambah ke PATH (~/.bashrc), cek sintaks. Perbarui: unggah stack.sh, README.md dan templates/
                        dari kit lokal.
                    </DialogDescription>
                </DialogHeader>
                <div className="flex flex-wrap gap-2">
                    <Button size="sm" variant="outline" onClick={load} disabled={!!working}>
                        {working === 'load' ? <LoaderCircle className="animate-spin" /> : <RefreshCw />} Cek
                    </Button>
                    <Button
                        size="sm"
                        variant={needsRepair ? 'default' : 'secondary'}
                        onClick={repair}
                        disabled={!!working || busy || !status?.exists}
                    >
                        {working === 'repair' ? <LoaderCircle className="animate-spin" /> : <Wrench />} Perbaiki
                    </Button>
                    <Button
                        size="sm"
                        variant={status && !sameVersion ? 'default' : 'secondary'}
                        onClick={update}
                        disabled={!!working || busy || !status?.local_sha}
                    >
                        {working === 'update' ? <LoaderCircle className="animate-spin" /> : <Upload />} Perbarui
                    </Button>
                </div>
                {error && <p className="text-sm text-red-600">{error}</p>}
                {!status && !error && <p className="text-muted-foreground text-sm">Memeriksa…</p>}
                {status && (
                    <div className="divide-y rounded-lg border text-sm">
                        {checks.map(([label, ok, note]) => (
                            <div key={label} className="flex items-center gap-3 px-4 py-2">
                                {ok ? <Check className="size-4 shrink-0 text-emerald-600" /> : <X className="size-4 shrink-0 text-red-600" />}
                                <span className="flex-1">{label}</span>
                                <span
                                    className={cn('max-w-[60%] truncate text-right font-mono text-xs', ok ? 'text-muted-foreground' : 'text-red-600')}
                                    title={note}
                                >
                                    {note}
                                </span>
                            </div>
                        ))}
                    </div>
                )}
                {result && (
                    <pre className="max-h-48 overflow-auto rounded-md bg-neutral-950 p-3 font-mono text-xs whitespace-pre-wrap text-neutral-100">
                        {result}
                    </pre>
                )}
            </DialogContent>
        </Dialog>
    );
}
