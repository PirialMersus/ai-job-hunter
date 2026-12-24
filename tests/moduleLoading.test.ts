// tests/moduleLoading.test.ts
import assert from 'node:assert/strict';
import { it } from 'node:test';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

it('the entire deployable module graph loads in a fresh process without credentials, external requests or starting the collector', async () => {
  const script = [
    "import {readdir} from 'node:fs/promises';import {resolve} from 'node:path';import {pathToFileURL} from 'node:url';",
    "let calls=0;globalThis.fetch=async()=>{calls++;throw Error('No network at module load')};",
    "const files=(await readdir('dist/src',{recursive:true})).filter(p=>p.endsWith('.js'));",
    "for(const p of files) await import(pathToFileURL(resolve('dist/src',p)).href);",
    'console.log(JSON.stringify({files,calls}));'
  ].join('\n');
  const { stdout, stderr } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '-e', script],
    {
      env: { PATH: process.env.PATH, NODE_V8_COVERAGE: process.env.NODE_V8_COVERAGE },
      timeout: 5000
    }
  );
  const result = JSON.parse(stdout) as { files: string[]; calls: number };
  assert.equal(result.calls, 0);
  assert.equal(stderr.trim(), '');
  assert.ok(result.files.includes('worker/index.js'));
  assert.ok(result.files.includes('jobs/runCollector.js'));
});
