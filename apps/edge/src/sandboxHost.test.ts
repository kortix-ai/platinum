import { test, expect } from 'bun:test';
import { parseSandboxHost } from './sandboxHost';

test('flat preview host (single-region install) parses', () => {
  expect(parseSandboxHost('8080-01abc.sbx.example.com')).toEqual({ port: 8080, shortId: '01abc' });
});

test('region-labelled preview host parses to the same sandbox', () => {
  expect(parseSandboxHost('8080-01abc.eu-west.sbx.example.com')).toEqual({ port: 8080, shortId: '01abc' });
});

test('case-insensitive', () => {
  expect(parseSandboxHost('8080-01ABC.SBX.Example.com')).toEqual({ port: 8080, shortId: '01abc' });
});

test('rejects non-preview hosts and out-of-range ports', () => {
  expect(parseSandboxHost('api.example.com')).toBeNull();
  expect(parseSandboxHost('eu-west.sbx.example.com')).toBeNull();
  expect(parseSandboxHost('0-01abc.sbx.example.com')).toBeNull();
  expect(parseSandboxHost('65536-01abc.sbx.example.com')).toBeNull();
  expect(parseSandboxHost('8080-01_abc.sbx.example.com')).toBeNull();
});
