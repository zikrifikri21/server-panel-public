import { api } from '@/lib/api';

/** A failed operation; `conflict` = the file changed on the server since it was read. */
export class FsError extends Error {
    constructor(
        message: string,
        public conflict = false,
    ) {
        super(message);
    }
}

type Op = 'tree' | 'read' | 'write' | 'move' | 'put';

/**
 * One kept-open ssh connection for the code editor (scripts/terminal-server.mjs, kind "fs"): every call is a round trip
 * over it, no SSH login per request. Resolves to null when it cannot connect (e.g. a host that logs in with a password,
 * since the connection runs without prompts); callers then use the panel's HTTP endpoints.
 */
export class RemoteFs {
    private next = 1;
    private pending = new Map<number, { resolve: (f: string[]) => void; reject: (e: Error) => void }>();
    closed = false;

    private constructor(private ws: WebSocket) {
        ws.onmessage = (e) => {
            const { id, status, fields } = JSON.parse(e.data) as { id: number; status: string; fields: string[] };
            const p = this.pending.get(id);
            this.pending.delete(id);
            if (status === 'ok') p?.resolve(fields);
            else p?.reject(new FsError(fields[0] ?? 'Gagal', status === 'conflict'));
        };
        ws.onclose = (e) => {
            this.closed = true;
            this.pending.forEach((p) => p.reject(new FsError(e.reason || 'Koneksi file terputus')));
            this.pending.clear();
        };
    }

    static async connect(base: string): Promise<RemoteFs | null> {
        try {
            const { url } = await api<{ url: string }>(`${base}/fs/token`);
            const ws = new WebSocket(url);
            await new Promise<void>((resolve, reject) => {
                ws.onopen = () => resolve();
                ws.onerror = ws.onclose = () => reject(new Error('closed'));
            });
            return new RemoteFs(ws);
        } catch {
            return null;
        }
    }

    call(op: Op, ...args: string[]): Promise<string[]> {
        if (this.closed) return Promise.reject(new FsError('Koneksi file terputus'));
        const id = this.next++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.ws.send(JSON.stringify({ id, op, args }));
        });
    }

    close() {
        this.ws.close();
    }
}

/** File bytes as base64, for `put` (uploads may be binary). */
export async function base64(file: Blob): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
}
