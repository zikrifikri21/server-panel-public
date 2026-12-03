export type DeployStep = { title: string; lines: string[]; status?: 'running' | 'error'; warnings: number };

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g; // eslint-disable-line no-control-regex

/**
 * stack.sh output -> steps: every `==> title` line (info) starts one, the lines after it are its output.
 * ` !! GAGAL: …` / `ERROR: …` marks its step failed, other ` !! ` lines count as warnings. The panel's closing
 * `[selesai, exit N]` gives the exit code; text before the first `==>` becomes a "Persiapan" step.
 */
export function deploySteps(text: string, running: boolean): { steps: DeployStep[]; exit?: number } {
    const steps: DeployStep[] = [];
    let exit: number | undefined;
    for (const raw of text.replace(ANSI, '').split('\n')) {
        const line = raw.slice(raw.lastIndexOf('\r') + 1); // progress bars redraw with \r: keep the last state
        const done = /^\[selesai, exit (\d+)\]$/.exec(line.trim());
        if (done) {
            exit = Number(done[1]);
            continue;
        }
        const head = /^==> (.*)$/.exec(line);
        if (head) {
            steps.push({ title: head[1].trim(), lines: [], warnings: 0 });
            continue;
        }
        if (!steps.length) {
            if (!line.trim()) continue;
            steps.push({ title: 'Persiapan', lines: [], warnings: 0 });
        }
        const step = steps[steps.length - 1];
        step.lines.push(line);
        if (/^\s*!!\s*GAGAL\b|^\s*ERROR:/.test(line)) step.status = 'error';
        else if (/^\s*!!/.test(line)) step.warnings++;
    }
    for (const s of steps) while (s.lines.length && !s.lines[s.lines.length - 1].trim()) s.lines.pop();
    const last = steps[steps.length - 1];
    if (last && running && !last.status) last.status = 'running';
    // failed without saying where: the step it stopped in
    if (last && !running && exit && !steps.some((s) => s.status === 'error')) last.status = 'error';
    return { steps, exit };
}
