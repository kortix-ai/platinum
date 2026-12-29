// imageRef.ts: references podman accepts still pass; one carrying a newline,
// a space, a control or a bidi character (a forged host journal line) does not.
import { test, expect } from 'bun:test';
import { imageRefZ, namedImage } from './imageRef';

test('real references pass', () => {
  for (const r of ['node:22', 'oven/bun', 'docker.io/library/python:3.12-slim', 'ghcr.io/org/app@sha256:' + 'a'.repeat(64),
    'localhost:5000/team/img:v1.2.3', 'registry.example.com:443/a/b/c:latest', 'ubuntu']) {
    expect({ r, ok: imageRefZ.safeParse(r).success }).toEqual({ r, ok: true });
  }
});

test('whitespace, control and format characters are refused', () => {
  for (const r of ['node:22\n2026/11/16 [host-agent] forged', 'node 22', 'node:22\t', '‮node', 'node:22\u0000', 'node​:22', '']) {
    expect({ r, ok: imageRefZ.safeParse(r).success }).toEqual({ r, ok: false });
  }
});

const D = `sha256:${'a'.repeat(64)}`;
test('every spelling of an image is one name', () => {
  for (const [ref, repository, rest] of [
    ['node:22', 'docker.io/library/node', ':22'],
    ['docker.io/node:22', 'docker.io/library/node', ':22'],
    ['index.docker.io/library/node:22', 'docker.io/library/node', ':22'],
    ['oven/bun:1', 'docker.io/oven/bun', ':1'],
    ['Registry.Example.com/a/b:v1', 'registry.example.com/a/b', ':v1'],
    ['registry.example.com:443/a/b:v1', 'registry.example.com:443/a/b', ':v1'],
    ['localhost:5000/img:1', 'localhost:5000/img', ':1'],
    ['localhost/img:1', 'localhost/img', ':1'],
    ['acme:5000', 'docker.io/library/acme', ':5000'],
    [`ghcr.io/o/app@${D}`, 'ghcr.io/o/app', `@${D}`],
    [`ghcr.io/o/app:1@${D}`, 'ghcr.io/o/app', `@${D}`],
  ] as const) expect({ ref, is: namedImage(ref) }).toEqual({ ref, is: { repository, image: repository + rest } });
});
test('what is not certain has no name', () => {
  for (const ref of ['node', 'https://r.example.com/a:1', 'r.example.com/A/b:1', 'r.example.com//b:1', 'r.example.com/a/:1', '/a:1', 'r.example.com/:1', 'r.example.com/a:', 'r.example.com/a@sha256:ab',
    'r.example.com/a:1@x', 'r.example.com/a@evil.test/b:1', 'user@r.example.com/a:1', 'user:p@r.example.com/a:1', 'r.example.com/../a:1', 'r.example.com/a?x:1', 'r.example.com:/a:1', 'r_x.example.com/a:1', '[::1]:5000/a:1', '', ':1', '@']) {
    expect({ ref, is: namedImage(ref) }).toEqual({ ref, is: null });
  }
});
