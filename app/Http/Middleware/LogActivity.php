<?php

namespace App\Http\Middleware;

use Closure;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\DB;
use Symfony\Component\HttpFoundation\Response;

/**
 * Every change made through the panel (POST / PUT / DELETE) for the dashboard's activity list: who, which host, which
 * action, the inputs that say what it did. Only the keys below are kept: passwords and file contents never are.
 */
class LogActivity
{
    private const KEEP = ['app', 'dir', 'folder', 'command', 'action', 'paths', 'name', 'from', 'to', 'hosts', 'source', 'dest', 'service', 'hostname'];

    public function handle(Request $request, Closure $next): Response
    {
        $response = $next($request);
        // transfers.poll is a POST that only reads (the transfer page polls it)
        if ($request->isMethodSafe() || ! $request->route() || $request->routeIs('transfers.poll')) {
            return $response;
        }
        $detail = array_filter($request->only(self::KEEP), fn ($v) => $v !== null && $v !== []);
        // ponytail: grows forever; prune (e.g. older than 90 days) once it gets big
        DB::table('activities')->insert([
            'user_id' => $request->user()?->id,
            'host' => $request->route('host'),
            'action' => $request->route()->getName() ?? $request->path(),
            'detail' => $detail ? mb_substr(json_encode($detail, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), 0, 2000) : null,
            // a streamed deploy / command answers 200 before it ends: its exit code is in its output, not here
            'status' => $response->getStatusCode(),
            'created_at' => now(),
        ]);

        return $response;
    }
}
