<?php

namespace App\Models;

use Database\Factories\TransferFactory;
use Illuminate\Database\Eloquent\Factories\HasFactory;
use Illuminate\Database\Eloquent\Model;

/**
 * An rsync running inside tmux on the source server (keeps going while this panel is offline).
 * Log + exit code live in ~/.panel-transfers/<session>.log on the source server.
 *
 * @property string $source_host
 * @property string $source_path
 * @property string $dest_host
 * @property string $dest_path
 * @property string $session
 * @property string $status running|done|failed|cancelled
 * @property int $progress
 * @property string|null $detail
 * @property int|null $exit_code
 */
class Transfer extends Model
{
    /** @use HasFactory<TransferFactory> */
    use HasFactory;

    /** @var array<string, mixed> */
    protected $attributes = ['status' => 'running', 'progress' => 0];

    protected $fillable = ['source_host', 'source_path', 'dest_host', 'dest_path', 'session', 'status', 'progress', 'detail', 'exit_code'];

    public function logPath(): string
    {
        return '$HOME/.panel-transfers/'.$this->session.'.log';
    }
}
