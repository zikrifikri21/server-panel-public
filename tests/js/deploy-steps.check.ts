// node tests/js/deploy-steps.check.ts  (Node 22.6+ runs TypeScript directly)
import assert from 'node:assert/strict';
import { deploySteps } from '../../resources/js/lib/deploy-steps.ts';

const log = [
    'D=/var/www/x',
    '\x1b[1;34m==>\x1b[0m Build image (blog)',
    'step 1/3\r step 2/3\r step 3/3',
    '\x1b[1;34m==>\x1b[0m Sinkron database & user',
    '\x1b[1;33m !!\x1b[0m DB_X_PASSWORD kosong — lewati x',
    '\x1b[1;34m==>\x1b[0m [blog] migrate',
    '\x1b[1;33m !!\x1b[0m GAGAL: blog: migrate',
    '\x1b[1;34m==>\x1b[0m Tes lokal',
    ' !! Selesai dengan 1 langkah gagal:',
    '   - blog: migrate',
    '',
    '[selesai, exit 1]',
].join('\n');

const { steps, exit } = deploySteps(log, false);
assert.equal(exit, 1);
assert.deepEqual(
    steps.map((s) => [s.title, s.status, s.warnings]),
    [
        ['Persiapan', undefined, 0],
        ['Build image (blog)', undefined, 0],
        ['Sinkron database & user', undefined, 1],
        ['[blog] migrate', 'error', 0],
        ['Tes lokal', undefined, 1],
    ],
);
assert.deepEqual(steps[1].lines, [' step 3/3']); // \r progress: last state only
assert.deepEqual(steps[4].lines.at(-1), '   - blog: migrate'); // trailing blank lines dropped

// still running: the last step is the running one; no exit yet
const live = deploySteps('==> Build image\n#1 building', true);
assert.equal(live.exit, undefined);
assert.equal(live.steps[0].status, 'running');

// failed with no GAGAL/ERROR line: the step it stopped in is the failed one
assert.equal(deploySteps('==> A\n==> B\nboom\n[selesai, exit 2]', false).steps[1].status, 'error');
// success
assert.ok(deploySteps('==> A\nok\n[selesai, exit 0]', false).steps.every((s) => !s.status));

console.log('deploy-steps: ok');
