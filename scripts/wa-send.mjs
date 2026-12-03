/* global process */
// WhatsApp for the panel's failure notifications (App\Services\Notifier), over Baileys with the panel's OWN linked
// device: its session lives in storage/app/wa-auth, so nothing else (wa-mcp, your phone) shares or kicks it.
//   node scripts/wa-send.mjs login [--web]         link the device by QR. Terminal: QR printed. --web: the panel's
//                                                  Notifikasi page: state + QR (as SVG) go to storage/app/wa-login.json
//   node scripts/wa-send.mjs <number|jid> <text...> send one message, then exit (0 = sent, 2 = not linked / logged out)
// ponytail: connects per message (3-5 s): failures are rare, so no resident process. Baileys is unofficial; keep it to a
// handful of messages to yourself.
import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from 'baileys';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pino from 'pino';
import QRCode from 'qrcode';
import qrcode from 'qrcode-terminal';

const APP = join(dirname(fileURLToPath(import.meta.url)), '..', 'storage', 'app');
const AUTH = join(APP, 'wa-auth');
const [mode, ...rest] = process.argv.slice(2);
const login = mode === 'login';
const web = login && rest.includes('--web');
const text = rest.join(' ');
// "0812..." -> 62812... (Indonesia); a full jid is kept as it is
const jid = /@/.test(mode ?? '') ? mode : `${(mode ?? '').replace(/\D/g, '').replace(/^0/, '62')}@s.whatsapp.net`;

/** what the Notifikasi page polls while it shows the QR */
const state = (s) => {
    if (!web) return;
    mkdirSync(APP, { recursive: true });
    writeFileSync(join(APP, 'wa-login.json'), JSON.stringify({ ...s, at: Math.floor(Date.now() / 1000) }));
};
const done = (code, msg) => {
    if (msg) (code ? console.error : console.log)(msg);
    if (web && code) state({ state: 'error', message: msg ?? 'gagal' });
    process.exit(code);
};
if (!login && (!mode || !text)) done(64, 'pakai: node scripts/wa-send.mjs login | <nomor> <teks...>');

const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH);
if (!login && !auth.creds.me) done(2, 'WhatsApp belum ditautkan: hubungkan di panel (menu Notifikasi) atau jalankan "npm run wa:login".'); // no network used
const { version } = await fetchLatestBaileysVersion();
setTimeout(() => done(1, login ? 'QR kedaluwarsa (3 menit tanpa dipindai)' : 'WhatsApp: tidak tersambung dalam 90 detik'), login ? 180_000 : 90_000);
state({ state: 'starting' });

const start = () => {
    const sock = makeWASocket({ auth, version, logger: pino({ level: 'silent' }), browser: ['Server Panel', 'Desktop', '1.0'], markOnlineOnConnect: false });
    sock.ev.on('creds.update', saveCreds);
    sock.ev.on('connection.update', async ({ connection, lastDisconnect, qr }) => {
        if (qr) {
            if (!login) done(2, 'Sesi WhatsApp tidak berlaku lagi: putuskan lalu hubungkan ulang (menu Notifikasi).');
            else if (web) state({ state: 'qr', svg: await QRCode.toString(qr, { type: 'svg', margin: 1, width: 240 }) });
            else qrcode.generate(qr, { small: true });
        }
        if (connection === 'open') {
            if (login)
                return setTimeout(() => {
                    state({ state: 'linked', me: sock.user?.id ?? null });
                    done(0, `Tertaut sebagai ${sock.user?.id}. Selesai.`);
                }, 3000);
            try {
                await sock.sendMessage(jid, { text });
                setTimeout(() => done(0, `terkirim ke ${jid}`), 1500); // let it flush before the socket dies
            } catch (e) {
                done(1, `gagal kirim: ${e.message}`);
            }
        }
        if (connection === 'close') {
            if (lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut) done(2, 'Perangkat dilepas dari HP: hubungkan ulang di menu Notifikasi.');
            else setTimeout(start, 1500); // includes the restart WhatsApp forces right after the QR is scanned
        }
    });
};
start();
