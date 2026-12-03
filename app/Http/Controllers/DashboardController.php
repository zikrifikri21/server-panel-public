<?php

namespace App\Http\Controllers;

use App\Services\SshConfig;
use Illuminate\Support\Facades\DB;
use Inertia\Inertia;
use Inertia\Response;

/** Panel activity (LogActivity) and a picker for one server's live health (health.sh, loaded only once picked). */
class DashboardController extends Controller
{
    public function __invoke(SshConfig $config): Response
    {
        return Inertia::render('dashboard', [
            'hosts' => array_map(fn (array $h) => [
                'alias' => $h['alias'],
                'user' => $h['user'],
                'hostname' => $h['hostname'],
                'port' => $h['port'],
            ], array_values($config->hosts())),
            'activities' => DB::table('activities')
                ->leftJoin('users', 'users.id', '=', 'activities.user_id')
                ->orderByDesc('activities.id')
                ->limit(100)
                ->get(['activities.id', 'activities.host', 'activities.action', 'activities.detail', 'activities.status', 'activities.created_at', 'users.name as user']),
        ]);
    }
}
