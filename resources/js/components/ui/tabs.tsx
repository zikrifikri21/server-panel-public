import { cn } from '@/lib/utils';
import { ReactNode } from 'react';

/** Segmented tab buttons (same look as Tambah aplikasi's source switch); the caller renders the active panel. */
export function Tabs<T extends string>({ value, onChange, tabs }: { value: T; onChange: (value: T) => void; tabs: { value: T; label: ReactNode }[] }) {
    return (
        <div role="tablist" className="flex rounded-lg border p-0.5">
            {tabs.map((t) => (
                <button
                    key={t.value}
                    type="button"
                    role="tab"
                    aria-selected={value === t.value}
                    onClick={() => onChange(t.value)}
                    className={cn(
                        'flex items-center gap-1.5 rounded-md px-3 py-1 text-sm',
                        value === t.value ? 'bg-muted font-medium' : 'text-muted-foreground hover:text-foreground',
                    )}
                >
                    {t.label}
                </button>
            ))}
        </div>
    );
}
