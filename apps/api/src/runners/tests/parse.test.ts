// Test report parsers (runners/tests/parse.ts) against real-world
// reports: jest-junit, Vitest, pytest, Gradle, Maven Surefire with reruns,
// go test -json and node:test TAP (runners/tests/fixtures), plus the XML
// reader's edge cases.
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  detectFormat, MESSAGE_MAX, parseGoJson, parseJUnit, parseReport, parseTap, parseXml, ParseError, secondsToMs, type TestResult,
} from './parse';

const fixture = (f: string) => readFileSync(join(import.meta.dir, 'fixtures', f), 'utf8');
const brief = (rs: TestResult[]) => rs.map(r => [r.suite, r.name, r.status, r.durationMs]);

describe('JUnit dialects', () => {
  test('jest-junit: the describe block is the suite, failures carry the assertion', () => {
    const rs = parseJUnit(fixture('jest-junit.xml'));
    expect(brief(rs)).toEqual([
      ['Cart', 'Cart adds an item', 'passed', 12],
      ['Cart', 'Cart applies a discount', 'failed', 931],
      ['Cart', 'Cart removes an item', 'skipped', 0],
      ['Checkout', 'Checkout charges the card', 'passed', 1667],
    ]);
    expect(rs[1]!.message).toStartWith('Error: expect(received).toBe(expected)');
    expect(rs[1]!.message).toContain('Object.<anonymous>'); // entities decoded
  });

  test('Vitest: file as suite, "describe > test" names, message not repeated', () => {
    const rs = parseJUnit(fixture('vitest-junit.xml'));
    expect(brief(rs)).toEqual([
      ['src/utils/date.test.ts', 'formatDate > formats ISO dates', 'passed', 2],
      ['src/utils/date.test.ts', 'formatDate > handles time zones', 'failed', 8],
      ['src/utils/date.test.ts', 'parseDate > rejects garbage', 'passed', 2],
    ]);
    expect(rs[1]!.message!.match(/AssertionError: expected/g)!.length).toBe(1);
    expect(rs[2]!.message).toBeNull(); // system-out is not a message
  });

  test('pytest: failure, error (counted as failed), skip with its reason, parametrized ids', () => {
    const rs = parseJUnit(fixture('pytest-junit.xml'));
    expect(brief(rs)).toEqual([
      ['tests.test_api', 'test_health', 'passed', 4],
      ['tests.test_api', 'test_create_user[postgres]', 'passed', 1250],
      ['tests.test_api', 'test_create_user[sqlite]', 'failed', 220],
      ['tests.test_db', 'test_migrations', 'skipped', 1],
      ['tests.test_db', 'test_seed', 'failed', 12],
    ]);
    expect(rs[2]!.message).toContain('E       AssertionError: assert 500 == 201');
    expect(rs[3]!.message).toContain('needs docker');
    expect(rs[4]!.message).toContain('ConnectionRefusedError');
  });

  test('Gradle: a bare <testsuite> root, CDATA output ignored', () => {
    const rs = parseJUnit(fixture('TEST-com.example.CalculatorTest.xml'));
    expect(brief(rs)).toEqual([
      ['com.example.CalculatorTest', 'adds()', 'passed', 11],
      ['com.example.CalculatorTest', 'divides by zero()', 'failed', 32],
      ['com.example.CalculatorTest', 'multiplies()', 'skipped', 0],
    ]);
    expect(rs[1]!.message).toContain('CalculatorTest.java:21');
  });

  test('Surefire reruns: flakyFailure is a flaky pass, rerunFailure a retried failure, grouped times', () => {
    const rs = parseJUnit(fixture('TEST-com.example.SurefireFlakyTest.xml'));
    expect(rs.map(r => [r.name, r.status, r.flaky, r.retries, r.durationMs])).toEqual([
      ['connectsEventually', 'passed', true, 1, 2500],
      ['alwaysBroken', 'failed', false, 2, 1_232_001],
      ['fine', 'passed', false, 0, 66],
    ]);
    expect(rs[0]!.message).toContain('Connection refused');
  });

  test('nested suites, status attributes, namespaced and odd elements', () => {
    const rs = parseJUnit(`<?xml version="1.0"?>
      <testsuites><testsuite name="outer" file="spec/a.rb"><testsuite name="inner">
        <testcase name="one" time="0.5"/>
        <testcase name="two" status="skipped"/>
        <x:testcase xmlns:x="urn:x" name="three" classname="K" result="failed"/>
      </testsuite></testsuite></testsuites>`);
    expect(rs.map(r => [r.suite, r.name, r.status, r.file])).toEqual([
      ['inner', 'one', 'passed', 'spec/a.rb'], ['inner', 'two', 'skipped', 'spec/a.rb'], ['K', 'three', 'failed', 'spec/a.rb'],
    ]);
    expect(parseJUnit('<testsuites name="empty" tests="0"></testsuites>')).toEqual([]);
  });

  test('long failure messages are truncated', () => {
    const rs = parseJUnit(`<testsuite><testcase name="t"><failure>${'x'.repeat(50_000)}</failure></testcase></testsuite>`);
    expect(rs[0]!.message!.length).toBe(MESSAGE_MAX);
  });
});

describe('the XML reader', () => {
  test('never expands DOCTYPE entities (no XXE, no billion laughs)', () => {
    const rs = parseJUnit(`<?xml version="1.0"?>
      <!DOCTYPE r [<!ENTITY xxe SYSTEM "file:///etc/passwd"><!ENTITY a "aaaaaaaaaa">]>
      <testsuite><testcase name="&xxe;&a;"><failure>&xxe;</failure></testcase></testsuite>`);
    expect(rs[0]!.name).toBe('&xxe;&a;');
    expect(rs[0]!.message).toBe('&xxe;');
  });

  test('numeric entities, quotes inside attributes, comments, a truncated file', () => {
    const doc = parseXml(`<!-- c --><a x='1 > 2' y="&#x41;&#66;"><b>t&lt;</b><!-- <b>no</b> --><b>`);
    const a = doc.children[0]!;
    expect(a.attrs).toEqual({ x: '1 > 2', y: 'AB' });
    expect(a.children.map(c => c.text)).toEqual(['t<', '']);
    // Cut off mid-testcase: what was read is kept.
    expect(parseJUnit('<testsuite><testcase name="a"/><testcase name="b"><failure>boo').map(r => [r.name, r.status]))
      .toEqual([['a', 'passed'], ['b', 'failed']]);
  });

  test('not JUnit at all', () => {
    expect(() => parseJUnit('just text')).toThrow(ParseError);
    expect(() => parseJUnit('<html><body>502 Bad Gateway</body></html>')).toThrow(/not a JUnit report/);
  });

  test('times', () => {
    expect([secondsToMs('1.5'), secondsToMs('1,234.5'), secondsToMs(''), secondsToMs('abc'), secondsToMs('-1')])
      .toEqual([1500, 1_234_500, null, null, null]);
  });
});

describe('go test -json', () => {
  test('tests and subtests, failure output without the RUN/FAIL noise, package results skipped', () => {
    const rs = parseGoJson(fixture('go-test.json'));
    expect(brief(rs)).toEqual([
      ['example.com/app/store', 'TestPut', 'passed', 10],
      ['example.com/app/store', 'TestGet/missing_key', 'failed', 0],
      ['example.com/app/store', 'TestGet', 'failed', 2],
      ['example.com/app/store', 'TestSlowNetwork', 'skipped', 0],
      ['example.com/app/api', 'TestRoutes', 'passed', 1250],
    ]);
    expect(rs[1]!.message).toBe('store_test.go:42: got "x", want ""');
    expect(rs[3]!.message).toContain('skipping in -short mode');
  });

  test('-count=2 reports a test twice; junk lines (build output) are skipped', () => {
    const ev = (a: string, extra = {}) => JSON.stringify({ Action: a, Package: 'p', Test: 'TestF', ...extra });
    const rs = parseGoJson(['# p', 'p.go:1: vet warning', ev('run'), ev('fail', { Elapsed: 0.1 }), ev('run'), ev('pass', { Elapsed: 0.1 })].join('\n'));
    expect(rs.map(r => r.status)).toEqual(['failed', 'passed']);
    expect(() => parseGoJson('ok  \tp\t0.1s\n')).toThrow(ParseError);
  });
});

describe('TAP', () => {
  test('node:test: nested subtests, YAML durations and errors, SKIP and TODO', () => {
    const rs = parseReport(fixture('node-test.tap'), 'tap', 'reports/node-test.tap');
    expect(brief(rs)).toEqual([
      ['math', 'adds', 'passed', 1],
      ['math', 'divides', 'failed', 1],
      ['node-test', 'math', 'failed', 3],
      ['node-test', 'later', 'skipped', 0],
      ['node-test', 'wishlist', 'passed', null],
      ['node-test', 'known bug', 'skipped', null], // a TODO failure is not a failure
    ]);
    expect(rs[1]!.message).toContain("error: 'Expected values to be strictly equal: 2 !== 3'");
    expect(rs[3]!.message).toBe('not on linux');
  });

  test('plain TAP without descriptions', () => {
    expect(parseTap('1..2\nok 1\nnot ok 2\n', 'suite').map(r => [r.suite, r.name, r.status]))
      .toEqual([['suite', 'test 1', 'passed'], ['suite', 'test 2', 'failed']]);
    expect(() => parseTap('hello\n')).toThrow(ParseError);
  });
});

test('detectFormat reads the content, not the name', () => {
  expect(detectFormat(fixture('jest-junit.xml'), 'x.txt')).toBe('junit');
  expect(detectFormat('﻿  <testsuite/>')).toBe('junit');
  expect(detectFormat(fixture('go-test.json'), 'junit.xml')).toBe('gojson');
  expect(detectFormat(fixture('node-test.tap'))).toBe('tap');
  expect(detectFormat('{"not":"go"}')).toBeNull();
  expect(detectFormat('random words')).toBeNull();
});
