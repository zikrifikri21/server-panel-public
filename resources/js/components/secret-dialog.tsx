import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { api, ApiError } from '@/lib/api';
import type { Host } from '@/types/server';
import { KeyRound, LoaderCircle } from 'lucide-react';
import { FormEvent, useState } from 'react';

/** Asks for the server password or key passphrase; the panel keeps it (encrypted) for 30 minutes. */
export function SecretDialog({
    host,
    open,
    onOpenChange,
    onUnlocked,
}: {
    host: Host;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onUnlocked: () => void;
}) {
    const [secret, setSecret] = useState('');
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState(false);
    const isKey = host.auth === 'key';

    const submit = async (e: FormEvent) => {
        e.preventDefault();
        setBusy(true);
        setError(undefined);
        try {
            await api(`/servers/${host.alias}/secret`, { method: 'POST', body: { secret } });
            setSecret('');
            onUnlocked();
            onOpenChange(false);
        } catch (err) {
            setError((err as ApiError).message);
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <form onSubmit={submit} className="grid gap-4">
                    <DialogHeader>
                        <DialogTitle className="flex items-center gap-2">
                            <KeyRound className="size-5" /> {isKey ? 'Passphrase key' : 'Password server'}
                        </DialogTitle>
                        <DialogDescription>
                            {host.user}@{host.hostname}:{host.port}. Disimpan terenkripsi sampai Anda klik "Lupakan sandi"
                            {isKey && ', berlaku untuk semua host yang memakai key yang sama'}.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-2">
                        <Label htmlFor="secret">{isKey ? 'Passphrase' : 'Password'}</Label>
                        <Input id="secret" type="password" autoFocus autoComplete="off" value={secret} onChange={(e) => setSecret(e.target.value)} />
                        {error && <p className="text-sm text-red-600">{error}</p>}
                    </div>
                    <DialogFooter>
                        <Button type="submit" disabled={!secret || busy}>
                            {busy && <LoaderCircle className="animate-spin" />} Masuk
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

