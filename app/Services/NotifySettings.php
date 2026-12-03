<?php

namespace App\Services;

/**
 * Notification / backup targets edited on the Notifikasi page: kept in storage/app/notify.json (git-ignored) and laid
 * over the .env values at boot, so the rest of the code keeps reading config('panel.wa_to') & co. A key present in the
 * file wins over .env, an empty string switches it off.
 */
class NotifySettings
{
    public const KEYS = ['wa_to', 'notify_mail', 'notify_url', 'backup_rclone'];

    public static function path(): string
    {
        return config('panel.notify_file') ?: storage_path('app/notify.json');
    }

    /** @return array<string, string> */
    public static function load(): array
    {
        $data = json_decode((string) @file_get_contents(self::path()), true);

        return is_array($data) ? array_intersect_key($data, array_flip(self::KEYS)) : [];
    }

    public static function apply(): void
    {
        foreach (self::load() as $key => $value) {
            config(["panel.{$key}" => $value === '' ? null : $value]);
        }
    }

    /** @param  array<string, string|null>  $values */
    public static function save(array $values): void
    {
        $clean = array_map(fn ($v) => trim((string) $v), array_intersect_key($values, array_flip(self::KEYS)));
        file_put_contents(self::path(), json_encode(array_merge(self::load(), $clean), JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES), LOCK_EX);
        self::apply();
    }
}
