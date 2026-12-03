// fetch() with Laravel's XSRF cookie. Non-2xx throws ApiError carrying the status and JSON body.
export class ApiError extends Error {
    constructor(
        public status: number,
        public data: { message?: string; needs_secret?: boolean; needs_confirm?: boolean; reasons?: string[]; errors?: Record<string, string[]> },
    ) {
        super(data.errors ? Object.values(data.errors).flat().join(' ') : (data.message ?? `HTTP ${status}`));
    }
}

const xsrf = () => decodeURIComponent(document.cookie.match(/(?:^|; )XSRF-TOKEN=([^;]*)/)?.[1] ?? '');

const headers = (json = true): Record<string, string> => ({
    Accept: 'application/json',
    ...(json ? { 'Content-Type': 'application/json' } : {}),
    'X-XSRF-TOKEN': xsrf(),
    'X-Requested-With': 'XMLHttpRequest',
});

export async function api<T>(url: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(url, {
        method: init.method ?? 'GET',
        headers: headers(),
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
        throw new ApiError(res.status, data);
    }
    return data as T;
}

/** POST and hand each text chunk to onChunk as it arrives (deploy / terminal output). */
export async function stream(url: string, body: unknown, onChunk: (text: string) => void): Promise<void> {
    const res = await fetch(url, { method: 'POST', headers: headers(), body: JSON.stringify(body) });
    if (!res.ok || !res.body) {
        throw new ApiError(res.status, await res.json().catch(() => ({})));
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) {
            return;
        }
        onChunk(decoder.decode(value, { stream: true }));
    }
}

/** Multipart POST via XHR, because fetch() cannot report upload progress. */
export function upload<T>(url: string, form: FormData, onProgress: (fraction: number) => void): Promise<T> {
    return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', url);
        Object.entries(headers(false)).forEach(([k, v]) => xhr.setRequestHeader(k, v));
        xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
        xhr.onload = () => {
            const data = (() => {
                try {
                    return JSON.parse(xhr.responseText);
                } catch {
                    return {};
                }
            })();
            if (xhr.status >= 200 && xhr.status < 300) resolve(data as T);
            else reject(new ApiError(xhr.status, data));
        };
        xhr.onerror = () => reject(new ApiError(0, { message: 'Koneksi ke panel terputus' }));
        xhr.send(form);
    });
}

export const bytes = (n: number) => {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    while (n >= 1024 && i < units.length - 1) {
        n /= 1024;
        i++;
    }
    return `${n.toFixed(i ? 1 : 0)} ${units[i]}`;
};
