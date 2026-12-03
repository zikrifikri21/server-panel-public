import { Markdown } from '@/components/stack-docs';
import { Card, CardContent } from '@/components/ui/card';
import AppLayout from '@/layouts/app-layout';
import { Head } from '@inertiajs/react';

export default function Docs({ readme }: { readme: string | null }) {
    return (
        <AppLayout breadcrumbs={[{ title: 'Dokumentasi', href: '/docs' }]}>
            <Head title="Dokumentasi" />
            <div className="flex flex-1 flex-col gap-4 p-4 md:p-6">
                <div>
                    <h1 className="text-xl font-semibold">Dokumentasi</h1>
                    <p className="text-muted-foreground text-sm">Cara memakai panel ini. Dokumentasi stack.sh ada di tombol Dokumentasi pada halaman server.</p>
                </div>
                <Card>
                    <CardContent className="max-w-3xl pt-6">
                        {readme ? <Markdown source={readme} /> : <p className="text-muted-foreground text-sm">README.md tidak ditemukan.</p>}
                    </CardContent>
                </Card>
            </div>
        </AppLayout>
    );
}
