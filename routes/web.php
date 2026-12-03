<?php

use App\Http\Controllers\DashboardController;
use App\Http\Controllers\DocsController;
use App\Http\Controllers\FileController;
use App\Http\Controllers\McpController;
use App\Http\Controllers\ServerController;
use App\Http\Controllers\TransferController;
use App\Http\Controllers\TtyController;
use App\Http\Middleware\LogActivity;
use Illuminate\Support\Facades\Route;

Route::redirect('/', '/dashboard')->name('home');

Route::post('hooks/{host}/{app}/failed', [ServerController::class, 'hookFailed'])
    ->where(['host' => '[A-Za-z0-9._-]+', 'app' => '[a-z0-9][a-z0-9_-]*'])->middleware('throttle:30,1')->name('hooks.failed');
// GitHub push webhook: no login, authenticated by the HMAC signature (see ServerController::hook)
Route::post('hooks/{host}/{app}', [ServerController::class, 'hook'])
    ->where(['host' => '[A-Za-z0-9._-]+', 'app' => '[a-z0-9][a-z0-9_-]*'])->middleware('throttle:30,1')->name('hooks.push');

Route::middleware(['auth', LogActivity::class])->group(function () {
    Route::get('dashboard', DashboardController::class)->name('dashboard');
    Route::get('servers', [ServerController::class, 'index'])->name('servers.index');
    Route::get('mcp', McpController::class)->name('mcp');
    Route::get('docs', DocsController::class)->name('docs');
    Route::post('stack-sh/upload', [ServerController::class, 'uploadStackSh'])->name('stack-sh.upload');

    Route::prefix('servers/{host}')->where(['host' => '[A-Za-z0-9._-]+'])->name('servers.')->group(function () {
        Route::get('/', [ServerController::class, 'show'])->name('show');
        Route::get('overview', [ServerController::class, 'overview'])->name('overview');
        Route::get('test', [ServerController::class, 'test'])->name('test');
        Route::get('logs', [ServerController::class, 'logs'])->name('logs');
        Route::post('deploy', [ServerController::class, 'deploy'])->name('deploy');
        Route::get('history', [ServerController::class, 'history'])->name('history');
        Route::get('webhook', [ServerController::class, 'webhook'])->name('webhook');
        Route::get('deploy-log', [ServerController::class, 'deployLog'])->name('deploy-log');
        Route::post('unrelease', [ServerController::class, 'unrelease'])->name('unrelease');
        Route::post('rollback', [ServerController::class, 'rollback'])->name('rollback');
        Route::put('apps-list', [ServerController::class, 'updateAppsList'])->name('apps-list');
        Route::post('secret', [ServerController::class, 'storeSecret'])->name('secret.store')->middleware('throttle:10,1');
        Route::delete('secret', [ServerController::class, 'forgetSecret'])->name('secret.forget');
        Route::post('exec', [ServerController::class, 'exec'])->name('exec');
        Route::get('tty/token', [TtyController::class, 'token'])->name('tty.token');
        Route::get('health/token', [TtyController::class, 'healthToken'])->name('health.token');
        Route::get('health', [ServerController::class, 'health'])->name('health');
        Route::get('fs/token', [TtyController::class, 'fsToken'])->name('fs.token');
        Route::post('apps', [ServerController::class, 'storeApp'])->name('apps.store');
        Route::get('apps/candidates', [ServerController::class, 'appCandidates'])->name('apps.candidates');
        Route::get('files', [TransferController::class, 'browse'])->name('files');
        Route::post('files/move', [FileController::class, 'move'])->name('files.move');
        Route::post('files/op', [FileController::class, 'fileOp'])->name('files.op');
        Route::post('files/upload', [FileController::class, 'upload'])->name('files.upload');
        Route::get('files/download', [FileController::class, 'download'])->name('files.download');
        Route::post('backup', [ServerController::class, 'backup'])->name('backup');
        Route::match(['get', 'post'], 'backup-schedule', [ServerController::class, 'backupSchedule'])->name('backup-schedule');
        Route::post('db-migrate', [ServerController::class, 'dbMigrate'])->name('db-migrate');
        Route::post('git/pull', [ServerController::class, 'gitPull'])->name('git.pull');
        Route::get('files/tree',[FileController::class, 'tree'])->name('files.tree');
        Route::get('files/read',[FileController::class, 'readFile'])->name('files.read');
        Route::put('files/write', [FileController::class, 'writeFile'])->name('files.write');
        Route::get('stack-sh', [ServerController::class, 'stackShStatus'])->name('stack-sh.status');
        Route::post('stack-sh/repair', [ServerController::class, 'repairStackSh'])->name('stack-sh.repair');
    });

    Route::get('transfers', [TransferController::class, 'index'])->name('transfers.index');
    Route::post('transfers', [TransferController::class, 'store'])->name('transfers.store');
    Route::post('transfers/poll', [TransferController::class, 'poll'])->name('transfers.poll');
    Route::delete('transfers/{transfer}', [TransferController::class, 'destroy'])->name('transfers.destroy');
});

require __DIR__.'/settings.php';
require __DIR__.'/auth.php';
