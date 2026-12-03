import {
    Database,
    File,
    FileArchive,
    FileAudio,
    FileCode,
    FileCog,
    FileImage,
    FileJson,
    FileKey,
    FileLock,
    FileSpreadsheet,
    FileTerminal,
    FileText,
    FileType,
    FileVideo,
    type LucideIcon,
} from 'lucide-react';

type Kind = { icon: LucideIcon; color: string };

const KINDS: [Kind, string[]][] = [
    [{ icon: FileCode, color: 'text-indigo-500' }, ['php', 'js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'vue', 'svelte', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'cs', 'swift', 'dart', 'lua', 'pl', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'blade', 'twig', 'xml', 'svg']],
    [{ icon: FileJson, color: 'text-yellow-500' }, ['json', 'jsonc', 'json5', 'map', 'lock']],
    [{ icon: FileCog, color: 'text-slate-500' }, ['yml', 'yaml', 'toml', 'ini', 'conf', 'cnf', 'cfg', 'config', 'env', 'example', 'editorconfig', 'gitignore', 'gitattributes', 'dockerignore', 'htaccess', 'npmrc', 'nvmrc', 'prettierrc', 'eslintrc', 'tpl', 'dockerfile', 'makefile', 'service', 'list']],
    [{ icon: FileTerminal, color: 'text-emerald-600' }, ['sh', 'bash', 'zsh', 'fish', 'bat', 'cmd', 'ps1', 'artisan']],
    [{ icon: Database, color: 'text-cyan-600' }, ['sql', 'sqlite', 'sqlite3', 'db', 'dump', 'bak', 'frm', 'ibd', 'mdb']],
    [{ icon: FileImage, color: 'text-pink-500' }, ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'tif', 'tiff', 'avif', 'heic', 'psd', 'ai', 'eps']],
    [{ icon: FileVideo, color: 'text-purple-500' }, ['mp4', 'mkv', 'mov', 'avi', 'webm', 'flv', 'wmv', 'm4v']],
    [{ icon: FileAudio, color: 'text-orange-500' }, ['mp3', 'wav', 'ogg', 'flac', 'aac', 'm4a', 'opus', 'wma']],
    [{ icon: FileArchive, color: 'text-amber-600' }, ['zip', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'zst', '7z', 'rar', 'jar', 'war', 'deb', 'rpm', 'iso', 'phar']],
    [{ icon: FileSpreadsheet, color: 'text-green-600' }, ['xls', 'xlsx', 'csv', 'tsv', 'ods', 'numbers']],
    [{ icon: FileText, color: 'text-blue-500' }, ['txt', 'md', 'markdown', 'rst', 'log', 'pdf', 'doc', 'docx', 'odt', 'rtf', 'ppt', 'pptx', 'readme', 'license', 'changelog']],
    [{ icon: FileType, color: 'text-rose-500' }, ['ttf', 'otf', 'woff', 'woff2', 'eot']],
    [{ icon: FileKey, color: 'text-red-600' }, ['pem', 'key', 'crt', 'cer', 'csr', 'p12', 'pfx', 'pub', 'gpg', 'asc']],
    [{ icon: FileLock, color: 'text-red-500' }, ['htpasswd', 'kdbx', 'secret']],
];

const BY_EXT = new Map(KINDS.flatMap(([kind, exts]) => exts.map((e) => [e, kind] as const)));

/**
 * Extension of any file name: "app.blade.php" → "php", ".env" → "env", "Dockerfile" → "dockerfile",
 * "id_ed25519" → "" (no extension). Multi-part archives keep their compound name ("tar.gz").
 */
export function extension(name: string): string {
    const lower = name.toLowerCase();
    if (/\.tar\.(gz|bz2|xz|zst)$/.test(lower)) return lower.slice(lower.lastIndexOf('.tar.') + 1);
    const dot = lower.lastIndexOf('.');
    if (dot > 0) return lower.slice(dot + 1);
    if (dot === 0) return lower.slice(1); // dotfile: ".env", ".htaccess"
    return BY_EXT.has(lower) ? lower : '';
}

export function fileKind(name: string): Kind & { ext: string } {
    const ext = extension(name);
    const kind = BY_EXT.get(ext.includes('.') ? ext.split('.').pop()! : ext) ?? { icon: File, color: 'text-muted-foreground' };
    return { ...kind, ext };
}

// what a browser plays itself: opened in the editor's viewer (streamed, any size) instead of as text
const MEDIA: Record<string, 'image' | 'video' | 'audio'> = Object.fromEntries([
    ...['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif'].map((e) => [e, 'image']),
    ...['mp4', 'm4v', 'webm', 'mov', 'ogv', 'mkv'].map((e) => [e, 'video']),
    ...['mp3', 'wav', 'ogg', 'oga', 'flac', 'aac', 'm4a', 'opus'].map((e) => [e, 'audio']),
]);
export const mediaKind = (name: string) => MEDIA[extension(name)];
