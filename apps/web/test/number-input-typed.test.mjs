// A typed number reaches the caller exactly as typed. NumberField used to clamp and round typed text, so a typed
// port 65536 was sent as 65535 and 320 MiB with step 256 as 256: a different value from the one on screen. Out-of-range
// or off-step text is now reported through the input's validity instead, which blocks a form submit like a native
// <input type="number">. The steppers still clamp and round.
import { afterEach, expect, test } from 'bun:test';
import React, { act } from 'react';
import { Window } from 'happy-dom';

const boot = new Window();
Object.assign(globalThis, { window: boot, document: boot.document, navigator: boot.navigator });
const { createRoot } = await import('react-dom/client');
const { NumberField, reportInvalidFields } = await import('../components/ui/number-input.tsx');

const cleanup = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });

async function mount(props) {
  const window = new Window();
  const prev = { window: globalThis.window, document: globalThis.document, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT };
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true });
  const sent = [];
  function Host() {
    const [v, setV] = React.useState(props.value ?? '');
    return React.createElement(NumberField, { ...props, value: v, onChange: (e) => { sent.push(e.target.value); setV(e.target.value); } });
  }
  const node = window.document.createElement('div');
  window.document.body.append(node);
  const root = createRoot(node);
  await act(async () => root.render(React.createElement(Host)));
  cleanup.push(async () => { await act(async () => root.unmount()); await window.happyDOM.close(); Object.assign(globalThis, prev); });
  const input = node.querySelector('input');
  const type = async (text) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, text);
      input.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
  };
  return { node, input, sent, type };
}

test('a typed port over the max is sent as typed and marked invalid', async () => {
  const f = await mount({ min: 1, max: 65535 });
  await f.type('65536');
  expect(f.sent.at(-1)).toBe('65536');
  expect(f.input.validationMessage).toContain('65535');
  expect(f.input.getAttribute('aria-invalid')).toBe('true');
});

test('a typed value off the step grid is sent as typed (320 MiB was sent as 256) and stays valid', async () => {
  const f = await mount({ min: 64, max: 32768, step: 256 });
  await f.type('320');
  expect(f.sent.at(-1)).toBe('320');
  expect(f.input.validationMessage).toBe('');
  await f.type('2048');   // a multiple of 256, though not of 256 counted from min
  expect(f.input.validationMessage).toBe('');
});

test('an in-range typed value is valid; the + stepper still clamps to max', async () => {
  const f = await mount({ min: 1, max: 10, value: '9' });
  await f.type('10');
  expect(f.input.validationMessage).toBe('');
  await f.type('9');
  await act(async () => f.node.querySelector('[aria-label="Increment"]').click());
  expect(f.sent.at(-1)).toBe('10');
});

test('text that is not a number (1.2.3) is invalid, though the value underneath is unchanged', async () => {
  const f = await mount({ min: 1, max: 65535, value: '3000' });
  await f.type('1.2.3');
  expect(f.input.validationMessage).toBe('Enter a number.');
  expect(f.input.getAttribute('aria-invalid')).toBe('true');
});

test('a decimal in an integer field is invalid (the default step is 1, as natively)', async () => {
  const f = await mount({ min: 1, max: 65535 });
  await f.type('3000.5');
  expect(f.input.validationMessage).not.toBe('');
});

test('step="any" takes decimals', async () => {
  const f = await mount({ step: 'any' });
  await f.type('12.5');
  expect(f.sent.at(-1)).toBe('12.5');
  expect(f.input.validationMessage).toBe('');
});

test('off the grid, the steppers land on the next multiple of the step in their direction', async () => {
  const f = await mount({ min: 64, max: 32768, step: 256, value: '320' });
  await act(async () => f.node.querySelector('[aria-label="Increment"]').click());
  expect(f.sent.at(-1)).toBe('512');
  await act(async () => f.node.querySelector('[aria-label="Increment"]').click());
  expect(f.sent.at(-1)).toBe('768');
  await f.type('320');
  await act(async () => f.node.querySelector('[aria-label="Decrement"]').click());
  expect(f.sent.at(-1)).toBe('256');
});

test('refused text stays on screen after blur, so the old value is not shown (and sent) as if it were valid', async () => {
  const f = await mount({ min: 1, max: 65535, value: '8000' });
  await f.type('1.2.3');
  await act(async () => { f.input.dispatchEvent(new window.FocusEvent('focusout', { bubbles: true })); });
  expect(f.input.value).toBe('1.2.3');
  expect(f.input.validationMessage).toBe('Enter a number.');
});

test('a stepper press replaces typed text with the stepped value', async () => {
  const f = await mount({ min: 1 });
  await f.type('12');
  await act(async () => f.node.querySelector('[aria-label="Increment"]').click());
  expect(f.sent.at(-1)).toBe('13');
  expect(f.input.value).toBe('13');
});

test('precision is read from the text on screen, and 1e-7 is not whole', async () => {
  const f = await mount({ min: 0, max: 365 });
  await f.type('7.5');
  expect(f.input.validationMessage).toBe('Enter a whole number.');
  await f.type('0.0000001');
  expect(f.input.validationMessage).toBe('Enter a whole number.');
});

test('a button handler refuses text that is not a number, but leaves an out-of-range value to the API', async () => {
  const f = await mount({ min: 1, max: 100, value: '200' });   // a 200 GiB root disk over the field's 100
  expect(f.input.validationMessage).not.toBe('');
  expect(reportInvalidFields(f.node)).toBe(false);
  expect(reportInvalidFields(f.node, { range: true })).toBe(true);
  await f.type('2.5.0');
  expect(reportInvalidFields(f.node)).toBe(true);
});
