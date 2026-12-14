// The TypeScript tutorial's Router track (typescript/tutorial/router), each program run as its chapter shows it. The
// programs call Claude with a key pasted in: here they call a stand-in API instead (stand-in.mjs, loaded before each
// program), so a chapter that prints "something like" is checked for running and printing as many lines, and one that
// says "It prints:" for printing exactly that. The Python tutorial's tests do the same (python/tests/test_tutorial.py).
// Run: npm test
import { execFile } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { fakeAPI } from './fake-api.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const chapters = join(here, '..', '..', 'tutorial', 'router');
const work = join(here, '.tutorial');   // inside the recipe, so the programs find its node_modules
rmSync(work, { recursive: true, force: true });
mkdirSync(work);

/** Each chapter's program (a ts block that imports Limitr) and what it prints (the text block after it). */
function programs() {
    const found = [];
    for (const file of readdirSync(chapters).filter((name) => /^\d\d-.*\.md$/.test(name)).sort()) {
        const text = readFileSync(join(chapters, file), 'utf8');
        let program = null;
        for (const m of text.matchAll(/```(ts|text)\n([\s\S]*?)```/g)) {
            const before = text.slice(0, m.index).trimEnd();
            if (m[1] === 'ts') program = m[2].includes("from '@formata/limitr'") ? m[2] : null;
            else if (program && (before.endsWith('It prints:') || before.endsWith('It prints something like:'))) {
                found.push({ name: file.replace('.md', ''), program, expected: m[2].replace(/\n+$/, ''), exact: before.endsWith('It prints:') });
                program = null;
            }
        }
    }
    return found;
}

const all = programs();
if (all.length !== 12) throw new Error(`expected a program in each chapter but the Claude Agent SDK's (11), found ${all.length}`);
const api = await fakeAPI({ input: 20, output: 30, text: 'A short answer from the stand-in API.', toolArgs: { city: 'Boston' } });
let passed = 0;
try {
    for (const { name, program, expected, exact } of all) {
        const file = join(work, `${name}.mts`);
        writeFileSync(file, program);
        let out;
        try {
            out = await promisify(execFile)(process.execPath, ['--no-warnings', '--import', join(here, 'stand-in.mjs'), file], {
                cwd: work, env: { ...process.env, LIMITR_TUTORIAL_API: api.url }, timeout: 120_000,
            });
        } catch (error) {
            throw new Error(`${name} failed:\n${error.stderr ?? error}`);
        }
        const printed = out.stdout.replace(/\n+$/, '');
        if (exact ? printed !== expected : printed.split('\n').length !== expected.split('\n').length) {
            throw new Error(`${name} printed:\n${printed}\n\nbut its chapter says${exact ? '' : ' something like'}:\n${expected}`);
        }
        passed++;
        console.log('ok', name);
    }
} finally {
    api.close();
    rmSync(work, { recursive: true, force: true });
}
console.log(`\n${passed} passed`);
