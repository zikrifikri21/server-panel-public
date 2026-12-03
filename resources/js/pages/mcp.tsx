import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import AppLayout from '@/layouts/app-layout';
import { Head } from '@inertiajs/react';

type McpServer = { name: string; scope: string; transport: 'http' | 'stdio'; target: string; secrets: string[] };
type Provider = { name: string; file: string; found: boolean; servers: McpServer[] };

export default function Mcp({ providers, connect }: { providers: Provider[]; connect: string }) {
    const total = providers.reduce((n, p) => n + p.servers.length, 0);

    return (
        <AppLayout breadcrumbs={[{ title: 'Hubungkan MCP', href: '/mcp' }]}>
            <Head title="Hubungkan MCP" />
            <div className="flex flex-1 flex-col gap-6 p-4 md:p-6">
                <div>
                    <h1 className="text-xl font-semibold">Hubungkan MCP</h1>
                    <p className="text-muted-foreground text-sm">
                        {total} server MCP terbaca otomatis dari {providers.filter((p) => p.found).length} aplikasi AI di komputer ini. Token tidak
                        ditampilkan, hanya nama variabelnya.
                    </p>
                </div>

                <Card>
                    <CardHeader>
                        <CardTitle className="text-base">Panel ini sebagai MCP</CardTitle>
                    </CardHeader>
                    <CardContent className="space-y-2 text-sm">
                        <p className="text-muted-foreground">
                            Jalankan sekali di terminal, lalu Claude Code bisa melihat server, log, deploy, dan menjalankan perintah lewat panel
                            ini. Perintah berbahaya tetap minta konfirmasi, dan semua perubahan tercatat di aktivitas dashboard.
                        </p>
                        <pre className="bg-muted overflow-x-auto rounded-md p-3 font-mono text-xs select-all">{connect}</pre>
                    </CardContent>
                </Card>

                {providers.map((p) => (
                    <Card key={p.name} className={p.found ? '' : 'opacity-60'}>
                        <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2">
                            <CardTitle className="text-base">
                                {p.name} <Badge variant={p.servers.length ? 'default' : 'secondary'}>{p.servers.length}</Badge>
                            </CardTitle>
                            <span className="text-muted-foreground font-mono text-xs break-all">{p.found ? p.file : `tidak ada: ${p.file}`}</span>
                        </CardHeader>
                        {p.servers.length > 0 && (
                            <CardContent className="divide-y p-0">
                                {p.servers.map((s) => (
                                    <div key={`${s.scope}/${s.name}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-6 py-3 text-sm">
                                        <span className="font-medium">{s.name}</span>
                                        <Badge variant="outline">{s.transport}</Badge>
                                        <span className="text-muted-foreground font-mono text-xs break-all">{s.target}</span>
                                        {s.secrets.map((k) => (
                                            <Badge key={k} variant="secondary" title="Nilainya tetap di file konfigurasi">
                                                {k}
                                            </Badge>
                                        ))}
                                        {s.scope && <span className="text-muted-foreground ml-auto text-xs break-all">project: {s.scope}</span>}
                                    </div>
                                ))}
                            </CardContent>
                        )}
                    </Card>
                ))}
            </div>
        </AppLayout>
    );
}
