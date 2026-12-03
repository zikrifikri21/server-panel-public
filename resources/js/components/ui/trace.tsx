import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { cn } from '@/lib/utils';
import { ChevronRight } from 'lucide-react';
import { ComponentProps } from 'react';

/**
 * ponytail: the parts of shadcn's Trace (ui.shadcn.com/docs/components/base/trace) this panel uses, on the Radix
 * Collapsible it already has (that registry item is the Base UI style). Same names and shape, so it can be swapped in.
 */
export type TraceStatus = 'running' | 'error' | 'pending';

export function Trace({ className, ...props }: ComponentProps<'div'>) {
    return <div className={cn('grid gap-0.5 text-sm', className)} {...props} />;
}

export function TraceLine({ status, className, ...props }: ComponentProps<'span'> & { status?: TraceStatus }) {
    return (
        <span
            data-status={status}
            className={cn(
                'group/line flex min-w-0 items-center gap-2 py-1',
                status === 'pending' && 'text-muted-foreground',
                status === 'error' && 'text-red-600 dark:text-red-400',
                className,
            )}
            {...props}
        />
    );
}

export function TraceIcon({ className, ...props }: ComponentProps<'span'>) {
    return <span aria-hidden className={cn('grid size-4 shrink-0 place-items-center [&_svg]:size-4', className)} {...props} />;
}

/** One line; shimmers while its line is running (not with reduced motion). */
export function TraceTitle({ className, ...props }: ComponentProps<'span'>) {
    return <span className={cn('min-w-0 truncate group-data-[status=running]/line:motion-safe:animate-pulse', className)} {...props} />;
}

export function TraceDescription({ className, ...props }: ComponentProps<'span'>) {
    return <span className={cn('text-muted-foreground shrink-0 text-xs tabular-nums', className)} {...props} />;
}

export const TraceCollapsible = Collapsible;

export function TraceCollapsibleTrigger({ className, children, ...props }: ComponentProps<typeof CollapsibleTrigger>) {
    return (
        <CollapsibleTrigger
            className={cn(
                'group/trigger hover:bg-muted/50 focus-visible:ring-ring flex w-full items-center gap-1 rounded-md px-1 text-left outline-none focus-visible:ring-2',
                className,
            )}
            {...props}
        >
            <span className="min-w-0 flex-1">{children}</span>
            <ChevronRight className="text-muted-foreground size-4 shrink-0 transition-transform group-data-[state=open]/trigger:rotate-90" />
        </CollapsibleTrigger>
    );
}

export function TraceCollapsibleContent({ className, ...props }: ComponentProps<typeof CollapsibleContent>) {
    return <CollapsibleContent className={cn('text-muted-foreground pb-1 pl-7', className)} {...props} />;
}
