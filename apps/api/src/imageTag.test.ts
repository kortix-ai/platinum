// imageTag.ts: the tag an image reference builds, read the way Docker reads it.
// `ref.split(':')[1]` let an untagged image (implicit :latest) past the
// floating-tag guard, and read a registry port as the tag (prod 2026-11-17:
// `{"image":{"base_image":"alpine","steps":[]}}` answered 201 and built
// alpine:latest).
import { test, expect } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { imageRefTag, floatingImageRefusal } from './imageTag';
import { qualifyImageRef } from './api/templates';

const DIGEST = 'sha256:' + 'a'.repeat(64);

test('the tag follows the last colon only when it comes after the last slash', () => {
  const cases: Array<[string, string | null]> = [
    ['alpine:3.20', '3.20'],
    ['alpine', 'latest'],                                   // no tag = latest
    ['oven/bun', 'latest'],
    ['oven/bun:1.2-debian', '1.2-debian'],
    ['docker.io/library/python', 'latest'],
    ['docker.io/library/python:3.12-slim', '3.12-slim'],
    ['localhost:5000/img', 'latest'],                       // 5000 is a port, not a tag
    ['localhost:5000/img:v1', 'v1'],
    ['registry.io:443/x/y:1.2', '1.2'],
    ['registry.io:443/x/y', 'latest'],
    ['alpine:', 'latest'],                                  // an empty tag is no tag
    [`ghcr.io/org/app@${DIGEST}`, null],                    // a digest pins
    [`ubuntu:22.04@${DIGEST}`, null],
    [`localhost:5000/img@${DIGEST}`, null],
    [`alpine:latest@${DIGEST}`, null],                      // the digest wins over the tag
  ];
  for (const [ref, tag] of cases) expect({ ref, tag: imageRefTag(ref) }).toEqual({ ref, tag });
});

test('untagged and floating references are refused; pinned ones are not', () => {
  for (const ref of ['alpine', 'alpine:latest', 'alpine:LATEST', 'node:lts', 'debian:stable', 'oven/bun',
    'docker.io/library/python', 'localhost:5000/img', 'registry.io:443/x/y', 'registry.io:443/x/y:edge', 'alpine@latest']) {
    const r = floatingImageRefusal(ref);
    expect({ ref, code: r?.code, rejected: r?.rejected }).toEqual({ ref, code: 'floating_tag_rejected', rejected: ref });
  }
  for (const ref of ['alpine:3.20', 'python:3.12-slim', 'localhost:5000/img:v1', 'registry.io:443/x/y:1.2',
    `ghcr.io/org/app@${DIGEST}`, `ubuntu:22.04@${DIGEST}`, 'build:my-template']) {
    expect({ ref, refusal: floatingImageRefusal(ref) }).toEqual({ ref, refusal: null });
  }
});

test('the refusal names the fix: a pinned tag or a digest', () => {
  expect(floatingImageRefusal('alpine')!.error).toBe(
    'image tag must be pinned: "alpine" has no tag, so it builds :latest, which moves. Pin a tag like alpine:3.20, or a @sha256 digest');
  expect(floatingImageRefusal('alpine:latest')!.error).toBe(
    'image tag must be pinned: ":latest" moves. Pin a tag like alpine:3.20, or a @sha256 digest');
});

test('qualifyImageRef keeps the tag, so a qualified ref is pinned exactly when the original was', () => {
  // The template routes qualify first (bare `python` -> docker.io/library/python), then check.
  for (const ref of ['python', 'python:3.12-slim', 'oven/bun', 'oven/bun:debian', 'localhost:5000/x', 'localhost:5000/x:1',
    'ghcr.io/foo/bar:v1', `ghcr.io/foo/bar@${DIGEST}`]) {
    expect({ ref, tag: imageRefTag(qualifyImageRef(ref)) }).toEqual({ ref, tag: imageRefTag(ref) });
  }
  expect(qualifyImageRef('python:3.12-slim')).toBe('docker.io/library/python:3.12-slim');
});

test('every build path reads the tag through imageTag.ts, not split(":")', () => {
  // The template build prelude (pickBuildHost, behind /from-image, /from-spec
  // and inline sandbox images) and the app routes.
  for (const f of ['api/templates.ts', 'api/apps.ts']) {
    const src = readFileSync(join(import.meta.dir, f), 'utf8');
    expect({ f, uses: src.includes("from '../imageTag'") }).toEqual({ f, uses: true });
    expect({ f, split: /image\.split\(['"]:['"]\)/.test(src) }).toEqual({ f, split: false });
  }
});
