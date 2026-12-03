<?php

use App\Http\Middleware\HandleInertiaRequests;
use Illuminate\Foundation\Application;
use Illuminate\Foundation\Configuration\Exceptions;
use Illuminate\Foundation\Configuration\Middleware;
use Illuminate\Http\Middleware\AddLinkHeadersForPreloadedAssets;

return Application::configure(basePath: dirname(__DIR__))
    ->withRouting(
        web: __DIR__.'/../routes/web.php',
        commands: __DIR__.'/../routes/console.php',
        health: '/up',
    )
    ->withMiddleware(function (Middleware $middleware) {
        // file contents (code editor, apps.list) must reach the server byte for byte
        $middleware->validateCsrfTokens(except: ['hooks/*']); // GitHub cannot send a CSRF token; the HMAC signature guards it
        $middleware->trimStrings(except: ['content']);
        $middleware->convertEmptyStringsToNull(except: [fn ($request) => $request->routeIs('servers.files.write')]);
        $middleware->web(append: [
            HandleInertiaRequests::class,
            AddLinkHeadersForPreloadedAssets::class,
        ]);
    })
    ->withExceptions(function (Exceptions $exceptions) {
        //
    })->create();
