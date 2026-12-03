<?php

namespace Database\Factories;

use App\Models\Transfer;
use Illuminate\Database\Eloquent\Factories\Factory;

/**
 * @extends Factory<Transfer>
 */
class TransferFactory extends Factory
{
    /**
     * Define the model's default state.
     *
     * @return array<string, mixed>
     */
    public function definition(): array
    {
        return [
            'source_host' => 'Prod',
            'source_path' => '/var/www/deployer/shop',
            'dest_host' => 'Old',
            'dest_path' => '/home/portal/',
            'session' => 'panel-xfer-'.fake()->unique()->bothify('????????'),
            'status' => 'running',
            'progress' => 0,
        ];
    }
}
