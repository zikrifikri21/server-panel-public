import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { bytes } from '@/lib/api';
import { cn } from '@/lib/utils';
import type { Overview } from '@/types/server';

/** One-line usage bar: label, used/total, percentage. */
export function Meter({ label, used, total, text }: { label: string; used: number; total: number; text?: string }) {
    const pct = total > 0 ? Math.min(100, Math.round((used / total) * 100)) : 0;
    return (
        <div className="grid gap-1 text-xs">
            <div className="text-muted-foreground flex flex-wrap justify-between gap-x-3">
                <span>{label}</span>
                <span className="tabular-nums">{text ?? `${bytes(used)} / ${bytes(total)}`}</span>
            </div>
            <div className="bg-muted h-1.5 overflow-hidden rounded-full">
                <div
                    className={cn('h-full rounded-full', pct >= 90 ? 'bg-red-500' : pct >= 75 ? 'bg-amber-500' : 'bg-emerald-500')}
                    style={{ width: `${pct}%` }}
                />
            </div>
        </div>
    );
}

export function Resources({ r }: { r: Overview['resources'] }) {
    return (
        <div className="grid gap-3">
            <Meter
                label={`CPU (${r.cpus} core) · load 1/5/15 m`}
                used={r.load[0] ?? 0}
                total={r.cpus || 1}
                text={r.load.map((l) => l.toFixed(2)).join(' / ')}
            />
            <Meter label="RAM" used={r.mem_total - r.mem_available} total={r.mem_total} />
            <Meter label="Disk /" used={r.disk_total - r.disk_available} total={r.disk_total} />
            {r.uptime && <p className="text-muted-foreground text-xs">{r.uptime}</p>}
        </div>
    );
}

/** stack.sh state on the host; with onClick a button (the server page opens the stack.sh dialog with it). */
export function StackShBadge({ remote, local, onClick }: { remote: Overview['stack_sh']; local: string | null; onClick?: () => void }) {
    const [label, dot] = !remote
        ? ['tidak ada', 'bg-red-500']
        : remote.sha === local
          ? ['terbaru', 'bg-emerald-500']
          : ['beda versi', 'bg-amber-500'];
    if (onClick) {
        return (
            <Button variant="outline" size="sm" onClick={onClick} title="Cek, perbaiki atau perbarui stack.sh">
                <span className={cn('size-2 rounded-full', dot)} /> stack.sh {label}
            </Button>
        );
    }
    return !remote ? (
        <Badge variant="outline">stack.sh tidak ada</Badge>
    ) : remote.sha === local ? (
        <Badge variant="secondary">stack.sh terbaru</Badge>
    ) : (
        <Badge className="bg-amber-500 text-white hover:bg-amber-500/80">stack.sh beda versi</Badge>
    );
}

export function StateBadge({ state }: { state: string }) {
    const tone = state === 'running' ? 'bg-emerald-500' : state === 'restarting' ? 'bg-amber-500' : 'bg-red-500';
    return <Badge className={cn(tone, 'text-white hover:opacity-90')}>{state}</Badge>;
}
