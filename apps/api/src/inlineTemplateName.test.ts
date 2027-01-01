import { expect, test } from 'bun:test';
import { inlineTemplateName } from './inlineTemplateName';

test('EU and legacy image cache names survive regional routing unchanged', () => {
  expect(inlineTemplateName('abc123', 'eu-west', 'eu-west')).toBe('inline-abc123');
  expect(inlineTemplateName('abc123', null, 'eu-west')).toBe('inline-abc123');
});

test('identical images in separate regions cannot adopt each other', () => {
  const us = inlineTemplateName('abc123', 'us-east', 'eu-west');
  expect(us).not.toBe(inlineTemplateName('abc123', 'eu-west', 'eu-west'));
  expect(us).not.toBe(inlineTemplateName('abc123', 'us-west', 'eu-west'));
  expect(us).toBe(inlineTemplateName('abc123', 'us-east', 'eu-west'));
  expect(us.length).toBeLessThanOrEqual(64);
});
