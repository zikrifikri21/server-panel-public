#!/bin/bash
# Self-check for stack.sh's ensure_env:  bash tests/ensure-env.sh
set -eu
cd "$(dirname "$0")/.."
eval "$(sed -n '/^ensure_env() {/,/^}/p' stack-kit/stack.sh)"
run() { "$@"; }
warn() { :; }
declare -A A_TYPE=([lara]=laravel [prod]=node [plain]=node [kept]=laravel [ci]=ci4 [localonly]=node)
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; cd "$t"
mkdir lara prod plain kept ci localonly
echo example > lara/.env.example
echo example > prod/.env.example; echo production > prod/.env.production
echo mine > kept/.env; echo example > kept/.env.example
echo ci4 > ci/env
echo local > localonly/.env.local
for a in "${!A_TYPE[@]}"; do ensure_env "$a"; done
[ "$(cat lara/.env)" = example ]        # copied from the template
[ "$(cat prod/.env)" = production ]     # production template wins over .env.example
[ ! -e plain/.env ]                     # app without .env: nothing created, deploy goes on
[ "$(cat kept/.env)" = mine ]           # an existing .env is never overwritten
[ "$(cat ci/.env)" = ci4 ]              # CodeIgniter 4 ships `env`
[ ! -e localonly/.env ]                 # .env.local is not a template
echo "ensure_env ok"
