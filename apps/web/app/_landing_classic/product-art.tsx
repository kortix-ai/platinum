'use client';

// One live picture per product on the home page: a single moving moment that shows what the product does (art/). The
// section's own copy does the explaining, so the only words here are the two names on the browser's cursors.

import Stage, { Cursor } from './art/stage';
import { onScreen, type ArtId } from './art/timeline';

// what the browser's pointers aim at on its front: chart, menu, card, button, and a way out
const CHART = onScreen(38, 20), MENU = onScreen(14, 20), CARD = onScreen(62, 23), BUTTON = onScreen(62, 9), OUT: [number, number] = [650, 400];

function Pointers({ step }: { step: number }) {
  const agent = step === 0 || step === 7 ? CHART : step < 3 ? MENU : CARD;
  const you = step === 5 || step === 6;
  return (
    <>
      <Cursor to={agent} name="agent" tone="agent" click={step === 2 || step === 4} away={you} />
      <Cursor to={you ? BUTTON : OUT} name="you" tone="you" click={step === 6} away={!you} />
    </>
  );
}

const LABELS: Record<ArtId, string> = {
  sandboxes: 'A computer writing code, forked into three identical computers that each carry on',
  volumes: 'Four agents around one drive: a file one of them puts in reaches all the others',
  browsers: 'A browser with two named pointers: an agent working in it, and you taking a turn',
  runners: 'Containers appearing, each running one job, and disappearing when it is done',
  'ai-gateway': 'An agent sending requests through one gate to several models',
};

export default function ProductArt({ id }: { id: ArtId }) {
  return (
    <Stage id={id} label={LABELS[id]}>
      {id === 'browsers' ? (step) => <Pointers step={step} /> : undefined}
    </Stage>
  );
}
