<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    /**
     * Run the migrations.
     */
    public function up(): void
    {
        Schema::create('transfers', function (Blueprint $table) {
            $table->id();
            $table->string('source_host');
            $table->string('source_path', 1024);
            $table->string('dest_host');
            $table->string('dest_path', 1024);
            $table->string('session')->unique();
            $table->string('status')->default('running');
            $table->unsignedTinyInteger('progress')->default(0);
            $table->string('detail', 500)->nullable();
            $table->integer('exit_code')->nullable();
            $table->timestamps();
        });
    }

    /**
     * Reverse the migrations.
     */
    public function down(): void
    {
        Schema::dropIfExists('transfers');
    }
};
