import { cn } from '@/lib/utils';
import { ReactNode, useState } from 'react';

/** An IP / host address, blurred until hovered or tapped (screen sharing, screenshots; touch screens have no hover). */
export function Ip({ children, className }: { children: ReactNode; className?: string }) {
    const [shown, setShown] = useState(false);
    return (
        <span
            onClick={() => setShown((s) => !s)}
            className={cn(
                'cursor-pointer blur-[4px] transition-[filter] select-none hover:blur-none hover:select-auto',
                shown && 'blur-none select-auto',
                className,
            )}
            title="Arahkan kursor atau ketuk untuk melihat"
        >
            {children}
        </span>
    );
}
