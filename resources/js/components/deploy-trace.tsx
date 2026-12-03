import {
    Trace,
    TraceCollapsible,
    TraceCollapsibleContent,
    TraceCollapsibleTrigger,
    TraceDescription,
    TraceIcon,
    TraceLine,
    TraceTitle,
} from '@/components/ui/trace';
import { deploySteps } from '@/lib/deploy-steps';
import { CircleCheck, CircleX, LoaderCircle, TriangleAlert } from 'lucide-react';
import { useState } from 'react';

/** stack.sh output (deploy, test, …) as its steps: running / failed ones open, the rest one line each. */
export function DeployTrace({ text, running }: { text: string; running: boolean }) {
    const { steps, exit } = deploySteps(text, running);
    // undefined = follow the status (open while running or failed); a click wins from then on
    const [open, setOpen] = useState<Record<number, boolean>>({});
    const failed = steps.filter((s) => s.status === 'error').length;

    return (
        <Trace className="rounded-lg border p-2">
            {steps.map((s, i) => (
                <TraceCollapsible key={i} open={open[i] ?? !!s.status} onOpenChange={(o) => setOpen((x) => ({ ...x, [i]: o }))}>
                    <TraceCollapsibleTrigger disabled={!s.lines.length}>
                        <TraceLine status={s.status}>
                            <TraceIcon>
                                {s.status === 'running' ? (
                                    <LoaderCircle className="animate-spin" />
                                ) : s.status === 'error' ? (
                                    <CircleX />
                                ) : s.warnings ? (
                                    <TriangleAlert className="text-amber-500" />
                                ) : (
                                    <CircleCheck className="text-emerald-500" />
                                )}
                            </TraceIcon>
                            <TraceTitle>
                                {s.status === 'error' ? 'Gagal: ' : ''}
                                {s.title}
                            </TraceTitle>
                            <TraceDescription>
                                {s.warnings > 0 && `${s.warnings} peringatan · `}
                                {s.lines.length} baris
                            </TraceDescription>
                        </TraceLine>
                    </TraceCollapsibleTrigger>
                    <TraceCollapsibleContent>
                        <pre className="bg-muted/50 text-foreground max-h-72 overflow-auto rounded-md p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap">
                            {s.lines.join('\n')}
                        </pre>
                    </TraceCollapsibleContent>
                </TraceCollapsible>
            ))}
            {!running && exit !== undefined && (
                <TraceLine status={exit ? 'error' : undefined} className="border-t px-1 pt-2 font-medium">
                    <TraceIcon>{exit ? <CircleX /> : <CircleCheck className="text-emerald-500" />}</TraceIcon>
                    <TraceTitle>{exit ? `Selesai dengan ${failed || 1} langkah gagal (exit ${exit})` : 'Selesai tanpa error'}</TraceTitle>
                    <TraceDescription>{steps.length} langkah</TraceDescription>
                </TraceLine>
            )}
        </Trace>
    );
}
