import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { ArrowRight, Database } from 'lucide-react';
import { useEffect, useState } from 'react';

/** Database engines stack.sh runs (DB_ENGINES in stack-kit/lib/db.sh); keep in sync with ServerController::DB_ENGINES. */
export const DB_ENGINES: Record<string, string> = { mysql: 'MySQL', pgsql: 'PostgreSQL' };

/** engine= on an apps.list line; stack.sh's default is mysql */
export const appEngine = (options: string) => options.match(/(?:^|\s)engine=(\S+)/)?.[1] ?? 'mysql';

/** stack.sh builds the MySQL schema with the framework's migrations, so only these types can go PostgreSQL -> MySQL */
const HAS_MIGRATIONS = ['laravel', 'ci4', 'yii', 'django'];

type App = { name: string; type: string; options: string };

/**
 * "Migrasi database" of one app (right-click in the app list): pick the engine to move to, then `stack.sh dbmigrate`.
 * Open while `app` is set.
 */
export function DbMigrateDialog({
    app,
    onClose,
    onMigrate,
}: {
    app?: App;
    onClose: () => void;
    onMigrate: (app: string, to: string, replace: boolean) => void;
}) {
    const from = app ? appEngine(app.options) : 'mysql';
    const targets = Object.keys(DB_ENGINES).filter((e) => e !== from);
    const [to, setTo] = useState(targets[0]);
    const [replace, setReplace] = useState(false);
    useEffect(() => {
        setTo(Object.keys(DB_ENGINES).filter((e) => e !== from)[0]);
        setReplace(false);
    }, [app?.name, from]);

    const blocked = app && from === 'pgsql' && to === 'mysql' && !HAS_MIGRATIONS.includes(app.type);
    const label = (engine: string) => DB_ENGINES[engine] ?? engine;

    return (
        <Dialog open={!!app} onOpenChange={(open) => !open && onClose()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle className="flex items-center gap-2">
                        <Database className="size-5" /> Migrasi database {app?.name}
                    </DialogTitle>
                    <DialogDescription>Pindahkan database aplikasi ini ke mesin lain; datanya disalin otomatis.</DialogDescription>
                </DialogHeader>

                <div className="flex flex-wrap items-center gap-3 text-sm">
                    <span className="rounded-md border px-3 py-1.5 font-medium">{label(from)}</span>
                    <ArrowRight className="text-muted-foreground size-4" />
                    <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Mesin tujuan">
                        {targets.map((engine) => (
                            <button
                                key={engine}
                                type="button"
                                role="radio"
                                aria-checked={engine === to}
                                onClick={() => setTo(engine)}
                                className={cn(
                                    'rounded-md border px-3 py-1.5 font-medium',
                                    engine === to ? 'border-sky-600 bg-sky-600 text-white' : 'hover:bg-accent',
                                )}
                            >
                                {label(engine)}
                            </button>
                        ))}
                    </div>
                </div>

                <ul className="text-muted-foreground list-disc space-y-1 pl-5 text-sm">
                    <li>
                        Database {label(from)} di-backup dulu ke <code>backups/</code> dan tidak diubah atau dihapus.
                    </li>
                    <li>
                        <span className="text-foreground font-medium">{app?.name} dihentikan</span> selama penyalinan dan tetap berhenti sampai Anda
                        klik Deploy (tombolnya berubah biru).
                    </li>
                    <li>Jumlah baris tiap tabel dibandingkan; bila gagal atau berbeda, semuanya dikembalikan ke {label(from)}.</li>
                    {app && !['laravel', 'django'].includes(app.type) && (
                        <li>
                            Tipe {app.type}: kode aplikasi harus mendukung {label(to)} (driver terpasang, query tidak khusus {label(from)}).
                        </li>
                    )}
                </ul>

                {blocked && (
                    <p className="rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm">
                        PostgreSQL → MySQL hanya untuk {HAS_MIGRATIONS.join(', ')}: skema MySQL dibuat dari migration framework, dan tipe {app?.type}{' '}
                        tidak punya.
                    </p>
                )}

                <label className="flex items-start gap-2 text-sm">
                    <Checkbox className="mt-0.5" checked={replace} onCheckedChange={(checked) => setReplace(checked === true)} />
                    <span>
                        Timpa database tujuan bila sudah berisi
                        <span className="text-muted-foreground block text-xs">
                            Mis. aplikasi ini pernah memakai {label(to)}. Isi lamanya di-backup dulu ke folder backup yang sama.
                        </span>
                    </span>
                </label>

                <DialogFooter>
                    <Button type="button" variant="outline" onClick={onClose}>
                        Batal
                    </Button>
                    <Button type="button" disabled={!app || !to || blocked} onClick={() => app && onMigrate(app.name, to, replace)}>
                        <Database /> Migrasi ke {label(to)}
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
