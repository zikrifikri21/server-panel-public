/* global process, Buffer */
// WebSocket on 127.0.0.1 for the panel, started on demand by TtyController. The panel signs a 60 s, single-use token
// (HMAC-SHA256 with APP_KEY) naming the user, host alias, ssh config and kind, so only a logged-in panel user gets in.
//
// kind "tty": the real `ssh <alias>` in a local PTY (node-pty), as fast as a laptop terminal.
//   client -> server: "0<keystrokes>" | "1<cols>,<rows>"      server -> client: terminal output
// kind "fs": one `ssh <alias> bash -s -- <scope>` running scripts/remote-fs.sh, kept open for the code editor, so a
//   file operation costs a round trip instead of an SSH login per PHP request.
//   client -> server: {id, op, args: string[]}                 server -> client: {id, status, fields: string[]}
// kind "health": `ssh <alias> bash -s -- 0 2` running scripts/health.sh, for the dashboard: one JSON line per message
//   ({static}, then a {sample} every 2 s) until the page closes the socket.
import pty from 'node-pty';
import { spawn } from 'node:child_process';
import { createDecipheriv, createHmac, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const key = readFileSync(join(root, '.env'), 'utf8')
    .match(/^APP_KEY=(.*)$/m)?.[1]
    .trim()
    .replace(/^["']|["']$/g, '');
if (!key) throw new Error('APP_KEY tidak ada di .env');
const remoteFs = readFileSync(join(root, 'scripts/remote-fs.sh'), 'utf8').replace(/\r\n/g, '\n');
const healthSh = readFileSync(join(root, 'scripts/health.sh'), 'utf8').replace(/\r\n/g, '\n');
const port = Number(process.argv[2] || process.env.PANEL_TERMINAL_PORT || 7681);
// argv[3] = log file: started hidden with no shell around it to redirect output, so the server writes its own log
if (process.argv[3]) {
    const log = (...a) => appendFileSync(process.argv[3], `[${new Date().toISOString()}] ${a.map(String).join(' ')}\n`);
    console.log = console.error = log;
    process.on('uncaughtException', (e) => {
        log(e.stack || e);
        process.exit(1);
    });
}
// started by WMI from the web server: the environment can lack USERPROFILE/PATH, so resolve both here
const home = homedir();
const winSsh = 'C:/Windows/System32/OpenSSH/ssh.exe';
const ssh = process.env.PANEL_SSH_BIN || (process.platform === 'win32' && existsSync(winSsh) ? winSsh : 'ssh');
const env = { ...process.env, USERPROFILE: process.env.USERPROFILE || home, HOME: process.env.HOME || home, TERM: 'xterm-256color' };
const used = new Map(); // signature -> expiry, so a token works once

// Password / passphrase hosts: the token carries the stored secret encrypted by Laravel's Crypt (the browser only ever
// sees ciphertext); ssh gets it from an askpass helper reading PANEL_SSH_PW from its environment, never from disk.
const aesKey = key.startsWith('base64:') ? Buffer.from(key.slice(7), 'base64') : Buffer.from(key);
function decrypt(payload) {
    const p = JSON.parse(Buffer.from(payload, 'base64').toString());
    const mac = Buffer.from(createHmac('sha256', aesKey).update(p.iv + p.value).digest('hex'));
    if (mac.length !== String(p.mac).length || !timingSafeEqual(mac, Buffer.from(String(p.mac)))) throw new Error('secret rusak');
    const d = createDecipheriv('aes-256-cbc', aesKey, Buffer.from(p.iv, 'base64'));
    return Buffer.concat([d.update(p.value, 'base64'), d.final()]).toString();
}
const askpass = (() => {
    const dir = mkdtempSync(join(tmpdir(), 'panel-askpass-'));
    const js = join(dir, 'askpass.mjs');
    writeFileSync(js, "process.stdout.write((process.env.PANEL_SSH_PW ?? '') + '\\n');\n");
    if (process.platform === 'win32') {
        writeFileSync(join(dir, 'askpass.cmd'), `@"${process.execPath}" "${js}" %*\r\n`);
        return join(dir, 'askpass.cmd');
    }
    writeFileSync(join(dir, 'askpass.sh'), `#!/bin/sh\nexec "${process.execPath}" "${js}"\n`, { mode: 0o700 });
    return join(dir, 'askpass.sh');
})();

/** ssh options + environment for a connection: no prompt at all (batch), or the stored secret answered by askpass. */
function login(claims, batch) {
    if (!claims.pw) return { opts: batch ? ['-o', 'BatchMode=yes'] : [], env };
    return {
        // one try: a wrong password fails at once; accept-new: askpass must not be asked a host-key yes/no
        opts: ['-o', 'NumberOfPasswordPrompts=1', '-o', 'StrictHostKeyChecking=accept-new'],
        env: { ...env, PANEL_SSH_PW: decrypt(claims.pw), SSH_ASKPASS: askpass, SSH_ASKPASS_REQUIRE: 'force', DISPLAY: env.DISPLAY || ':0' },
    };
}

function verify(token) {
    const [body, sig] = String(token).split('.');
    if (!body || !sig) return null;
    const want = createHmac('sha256', key).update(body).digest();
    const got = Buffer.from(sig, 'base64url');
    if (got.length !== want.length || !timingSafeEqual(got, want) || used.has(sig)) return null;
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (!(claims.exp * 1000 > Date.now()) || !/^[A-Za-z0-9._-]+$/.test(claims.host)) return null;
    used.set(sig, claims.exp);
    return claims;
}
setInterval(() => used.forEach((exp, sig) => exp * 1000 < Date.now() && used.delete(sig)), 60_000).unref();

const size = (v, max) => Math.min(max, Math.max(2, Number(v) || 0)) || 80;
const quote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function shell(ws, url, claims, auth) {
    let term;
    try {
        term = pty.spawn(ssh, ['-F', claims.config, ...auth.opts, '-t', claims.host, ...(claims.dir ? [`cd ${quote(claims.dir)} 2>/dev/null; exec "$SHELL" -l`] : [])], {
            name: 'xterm-256color',
            cols: size(url.searchParams.get('cols'), 500),
            rows: size(url.searchParams.get('rows'), 200),
            cwd: home,
            env: auth.env,
        });
    } catch (e) {
        console.error(e);
        return ws.close(4500, `ssh gagal dijalankan: ${e.message}`.slice(0, 120));
    }
    term.onData((d) => ws.readyState === ws.OPEN && ws.send(d));
    term.onExit(() => ws.close(1000));
    ws.on('message', (m) => {
        const s = m.toString();
        if (s[0] === '0') term.write(s.slice(1));
        else if (s[0] === '1') {
            const [c, r] = s.slice(1).split(',');
            term.resize(size(c, 500), size(r, 200));
        }
    });
    ws.on('close', () => term.kill());
}

const OPS = new Set(['tree', 'read', 'write', 'move', 'put']);
const utf8 = new TextDecoder('utf-8', { fatal: true });

function files(ws, claims, auth) {
    // never a prompt to hang on: BatchMode, or the stored secret (hosts with neither fall back to the panel's PHP endpoints)
    const child = spawn(ssh, ['-F', claims.config, '-T', ...auth.opts, claims.host, `bash -s -- ${quote(claims.scope ?? '')}`], {
        cwd: home,
        env: auth.env,
        windowsHide: true,
    });
    const ops = new Map(); // id -> op, to check what a reply carries
    let out = '';
    let err = '';
    const send = (msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));

    child.stdin.on('error', () => {});
    child.stdin.write(remoteFs.endsWith('\n') ? remoteFs : `${remoteFs}\n`);
    child.stderr.on('data', (d) => (err = (err + d).slice(-500)));
    child.stdout.on('data', (d) => {
        out += d;
        for (let i; (i = out.indexOf('\n')) >= 0; ) {
            const [id, status, ...raw] = out.slice(0, i).trim().split(' ');
            out = out.slice(i + 1);
            if (!/^\d+$/.test(id) || !['ok', 'err', 'conflict'].includes(status)) continue; // e.g. a chatty .bashrc
            const bytes = raw.map((f) => Buffer.from(f, 'base64'));
            const op = ops.get(id);
            ops.delete(id);
            if (op === 'read' && status === 'ok') {
                const content = bytes[2];
                if (content.subarray(0, 8000).includes(0)) {
                    send({ id: Number(id), status: 'err', fields: ['File biner, tidak bisa diedit di sini'] });
                    continue;
                }
                try {
                    // editing a non-UTF-8 file (e.g. latin1) in the browser would corrupt it on save
                    send({ id: Number(id), status, fields: [bytes[0].toString(), bytes[1].toString(), utf8.decode(content)] });
                } catch {
                    send({ id: Number(id), status: 'err', fields: ['File bukan UTF-8, edit lewat Terminal'] });
                }
                continue;
            }
            send({ id: Number(id), status, fields: bytes.map((b) => b.toString()) });
        }
    });
    child.on('error', (e) => ws.close(4500, `ssh gagal dijalankan: ${e.message}`.slice(0, 120)));
    child.on('exit', () => ws.close(4502, (err.trim().split('\n').pop() || 'koneksi ssh berakhir').slice(0, 120)));

    ws.on('message', (m) => {
        let req;
        try {
            req = JSON.parse(m.toString());
        } catch {
            return;
        }
        const { id, op, args } = req;
        if (!Number.isInteger(id) || !OPS.has(op) || !Array.isArray(args) || args.length > 3 || !args.every((a) => typeof a === 'string')) return;
        ops.set(String(id), op);
        // put's content arrives already base64 (it may be binary); "-" stands for an empty argument
        const enc = args.map((a, i) => (op === 'put' && i === 2 ? a : Buffer.from(a).toString('base64')) || '-');
        child.stdin.write(`${id} ${op} ${enc.join(' ')}\n`);
    });
    ws.on('close', () => child.kill());
}

function health(ws, claims, auth) {
    const child = spawn(ssh, ['-F', claims.config, '-T', ...auth.opts, claims.host, 'bash -s -- 0 2'], { cwd: home, env: auth.env, windowsHide: true });
    let out = '';
    let err = '';
    child.stdin.on('error', () => {});
    child.stdin.write(healthSh.endsWith('\n') ? healthSh : `${healthSh}\n`); // stdin stays open: closing it would end bash
    child.stderr.on('data', (d) => (err = (err + d).slice(-500)));
    child.stdout.on('data', (d) => {
        out += d;
        for (let i; (i = out.indexOf('\n')) >= 0; ) {
            const line = out.slice(0, i).trim();
            out = out.slice(i + 1);
            if (line.startsWith('{') && ws.readyState === ws.OPEN) ws.send(line); // skips a chatty .bashrc
        }
    });
    child.on('error', (e) => ws.close(4500, `ssh gagal dijalankan: ${e.message}`.slice(0, 120)));
    child.on('exit', () => ws.close(4502, (err.trim().split('\n').pop() || 'koneksi ssh berakhir').slice(0, 120)));
    ws.on('close', () => child.kill());
}

new WebSocketServer({ host: '127.0.0.1', port, maxPayload: 64 * 1024 * 1024 }).on('connection', (ws, req) => {
    const url = new URL(req.url, 'http://x');
    const claims = verify(url.searchParams.get('t'));
    if (!claims) return ws.close(4401, 'token tidak sah / kedaluwarsa');
    let auth;
    try {
        auth = login(claims, claims.kind !== 'tty'); // the tty may still prompt (the user types into it)
    } catch {
        return ws.close(4401, 'sandi tersimpan tidak bisa dibaca');
    }
    if (claims.kind === 'fs') files(ws, claims, auth);
    else if (claims.kind === 'tty') shell(ws, url, claims, auth);
    else if (claims.kind === 'health') health(ws, claims, auth);
    else ws.close(4401, 'token tidak sah');
});
console.log(`terminal-server 127.0.0.1:${port}`);
