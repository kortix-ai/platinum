import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
const code = ts.transpile(readFileSync(new URL('../lib/signup-source.ts', import.meta.url), 'utf8'), { module: ts.ModuleKind.CommonJS });
const exports: any = {};
new Function('exports', code)(exports);
const { signupContext } = exports;
test('captures only URL UTMs and external host, no path', () => {
 assert.deepEqual(signupContext('https://platinum.dev/dashboard?utm_source=chatgpt&utm_medium=answer&utm_campaign=geo', 'https://chatgpt.com/c/private'), {utm_source:'chatgpt',utm_medium:'answer',utm_campaign:'geo',referrer_host:'chatgpt.com'});
 for (const ref of ['', 'garbage', 'https://platinum.dev/a', 'https://dev.platinum.dev/b']) assert.deepEqual(signupContext('https://platinum.dev', ref), {});
 assert.equal(signupContext('https://platinum.dev', 'https://notplatinum.dev/a').referrer_host,'notplatinum.dev');
});
