// Display names for physical servers ("hostname:port" -> name), kept in this browser only: ~/.ssh/config is never touched.
// ponytail: per browser; move to the database if several people / devices should see the same names
const KEY = 'panel.serverNames';

export const serverNames = (): Record<string, string> =>
    typeof window === 'undefined' ? {} : (JSON.parse(localStorage.getItem(KEY) ?? '{}') as Record<string, string>);

export const serverName = (server: string): string | undefined => serverNames()[server];

/** Empty name = back to the IP. Returns the new map. */
export function setServerName(server: string, name: string) {
    const next = serverNames();
    if (name.trim()) next[server] = name.trim();
    else delete next[server];
    localStorage.setItem(KEY, JSON.stringify(next));
    return next;
}
