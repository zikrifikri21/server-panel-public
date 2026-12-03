<?php

namespace Tests\Feature;

use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

class DocsTest extends TestCase
{
    use RefreshDatabase;

    public function test_docs_page_shows_the_readme_to_logged_in_users_only(): void
    {
        $this->get('/docs')->assertRedirect('/login');

        $this->actingAs(User::factory()->create())->get('/docs')
            ->assertOk()
            ->assertInertia(fn ($page) => $page->component('docs')->where('readme', fn ($r) => str_contains($r, '# Server Panel') && str_contains($r, 'Memakai panel')));
    }
}
