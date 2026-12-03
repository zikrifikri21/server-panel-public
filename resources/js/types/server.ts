export type Host = {
    alias: string;
    hostname: string;
    user: string;
    port: number;
    auth: 'key' | 'password';
    has_secret: boolean;
};

export type Overview = {
    resources: {
        uptime: string | null;
        load: number[];
        cpus: number;
        mem_total: number;
        mem_available: number;
        disk_total: number;
        disk_available: number;
    };
    stack_sh: { sha: string; path: string } | null;
    /** folder name in the stack folder -> https://github.com/<owner>/<repo> */
    github: Record<string, string>;
    /** folder -> commits pulled since its last deploy (the Deploy button turns yellow) */
    pending: Record<string, { commits: number; stat: string; subjects: string[] }>;
    /** app -> engines its database moved between (stack.sh dbmigrate), not deployed since (the Deploy button turns blue) */
    db_pending: Record<string, { from: string; to: string }>;
    stack: {
        dir: string;
        apps_list: string;
        apps: { name: string; type: string; domain: string; options: string }[];
        containers: { name: string; service: string; state: string; status: string }[];
    } | null;
};
