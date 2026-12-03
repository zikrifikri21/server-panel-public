<?php

namespace App\Providers;

use App\Services\NotifySettings;
use App\Services\Ssh;
use App\Services\SshConfig;
use App\Services\SshSecrets;
use Illuminate\Support\ServiceProvider;

class AppServiceProvider extends ServiceProvider
{
    /**
     * Register any application services.
     */
    public function register(): void
    {
        $this->app->bind(SshConfig::class, fn () => new SshConfig(config('panel.ssh_config')));
        $this->app->bind(Ssh::class, fn ($app) => new Ssh(
            $app->make(SshConfig::class),
            $app->make(SshSecrets::class),
            storage_path('app/known_hosts.json'),
            config('panel.ssh_agent'),
        ));
    }

    /**
     * Bootstrap any application services.
     */
    public function boot(): void
    {
        // targets saved on the Notifikasi page win over .env (tests set config themselves: a dev's saved file must not leak in)
        if (! $this->app->runningUnitTests()) {
            NotifySettings::apply();
        }
        //
    }
}
