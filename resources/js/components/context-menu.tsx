import { cn } from '@/lib/utils';
import { ComponentProps, ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';

export type MenuAt = { x: number; y: number };

/**
 * Menu at the pointer (right-click) or under a button. Closes on a click elsewhere, Escape, scrolling or resizing;
 * ↑/↓ move between items. Kept inside the window by its measured size.
 */
export function ContextMenu({ at, onClose, children, className }: { at: MenuAt; onClose: () => void; children: ReactNode; className?: string }) {
    const ref = useRef<HTMLDivElement>(null);
    const [pos, setPos] = useState(at);

    useLayoutEffect(() => {
        const r = ref.current!.getBoundingClientRect();
        setPos({
            x: Math.max(4, Math.min(at.x, window.innerWidth - r.width - 4)),
            y: Math.max(4, Math.min(at.y, window.innerHeight - r.height - 4)),
        });
        ref.current!.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus();
    }, [at]);

    useEffect(() => {
        const away = (e: Event) => !ref.current?.contains(e.target as Node) && onClose();
        const key = (e: KeyboardEvent) => {
            if (e.key === 'Escape') return onClose();
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            e.preventDefault();
            const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)') ?? [])];
            const i = items.indexOf(document.activeElement as HTMLElement);
            items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        };
        window.addEventListener('mousedown', away);
        window.addEventListener('contextmenu', away);
        window.addEventListener('scroll', onClose, true);
        window.addEventListener('resize', onClose);
        window.addEventListener('keydown', key);
        return () => {
            window.removeEventListener('mousedown', away);
            window.removeEventListener('contextmenu', away);
            window.removeEventListener('scroll', onClose, true);
            window.removeEventListener('resize', onClose);
            window.removeEventListener('keydown', key);
        };
    }, [onClose]);

    return (
        <div
            ref={ref}
            role="menu"
            style={{ left: pos.x, top: pos.y }}
            className={cn('bg-popover text-popover-foreground fixed z-50 grid min-w-56 rounded-md border p-1 text-sm shadow-md', className)}
            onContextMenu={(e) => e.preventDefault()}
        >
            {children}
        </div>
    );
}

/** One action; the menu closes after the click (the caller's onClose runs from onClick). */
export function MenuItem({ className, destructive, ...props }: ComponentProps<'button'> & { destructive?: boolean }) {
    return (
        <button
            type="button"
            role="menuitem"
            className={cn(
                'hover:bg-accent focus:bg-accent flex items-center gap-2 rounded-sm px-2 py-1.5 text-left outline-none disabled:pointer-events-none disabled:opacity-50 [&_svg]:size-4 [&_svg]:shrink-0',
                destructive && 'text-red-600',
                className,
            )}
            {...props}
        />
    );
}

export const MenuSeparator = () => <div role="separator" className="bg-border -mx-1 my-1 h-px" />;

export const MenuLabel = ({ children }: { children: ReactNode }) => (
    <div className="text-muted-foreground truncate px-2 py-1 font-mono text-xs">{children}</div>
);
