// imageRef.ts: references podman accepts still pass; one carrying a newline,
// a space, a control or a bidi character (a forged host journal line) does not.
import { test, expect } from 'bun:test';
import { imageRefZ } from './imageRef';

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
