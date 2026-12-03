<?php

namespace App\Http\Controllers;

use Inertia\Inertia;
use Inertia\Response;

/** "Dokumentasi": this app's own README.md (how to use the panel), shown inside the panel so it works offline. */
class DocsController extends Controller
{
    public function __invoke(): Response
    {
        return Inertia::render('docs', ['readme' => @file_get_contents(base_path('README.md')) ?: null]);
    }
}
