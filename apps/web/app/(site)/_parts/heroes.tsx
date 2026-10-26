// Hero options for the full-page homepage, chosen with ?hero=a|b so they
// can be compared on the real page.
//   A  the fleet (default): an infinite floor of agent cells on a tilted
//      plane, receding calmly into the violet grain glow at the horizon; the
//      words dead-centred, one install line
//   B  the same words over the live compute unit and its grain, edge to edge

import type { Tab } from '../../_landing/snippets';
import HeroJourney from './hero-journey';
import SwarmGrid from './swarm-grid';
import InstallLine from './copy-prompt';
import JourneyNoiseBg from '../../_landing/journey-noise-bg';
import { ContactButton } from './contact';

export type HeroId = 'a' | 'b';
export const HERO_IDS: HeroId[] = ['a', 'b'];

const H1_A = 'The AI agent cloud.';
const LEDE_A = 'Sandboxes, volumes and inference for billions of agents.';

/** The hero's words, identical in A and B so switching only swaps the background. */
function Copy() {
  return (
    <div className="fl-wrap fl-hero-in ha-in">
      <h1 className="ps-h1 fl-h1 ha-h1">{H1_A}</h1>
      <p className="pt-lede fl-hero-lede ha-lede">{LEDE_A}</p>
      <div className="fl-actions">
        <a href="/dashboard#signup" className="ps-btn ps-btn-lg">Start building <span aria-hidden>›</span></a>
        <ContactButton className="ps-btn ps-btn-q ps-btn-lg">Talk to us</ContactButton>
      </div>
      <p className="fl-cta-note">Billed by the second · Stop any time · Spend limits built in</p>
      <InstallLine />
    </div>
  );
}



export default function Hero({ v, codeHtml }: { v: HeroId; codeHtml: Record<Tab, string> }) {
  if (v === 'b') {
    return (
      <section id="readme" className="fl-hero ha hb">
        <HeroJourney />
        <div className="fl-hero-shade ha-shade" aria-hidden />
        <Copy />
      </section>
    );
  }
  return (
    <section id="readme" className="fl-hero ha">
      <div className="ha-grain" aria-hidden><JourneyNoiseBg /></div>
      <div className="ha-floor" aria-hidden><SwarmGrid /></div>
      <div className="fl-hero-shade ha-shade" aria-hidden />
      <Copy />
    </section>
  );
}

/** A small fixed switch so the hero options can be flipped live. */
export function HeroChooser({ v, ids = HERO_IDS }: { v: string; ids?: readonly string[] }) {
  return (
    <nav className="hx" aria-label="Hero option">
      <span className="hx-k">Hero</span>
      {ids.map((id) => (
        <a key={id} href={`?hero=${id}`} data-on={id === v ? '1' : '0'} aria-current={id === v ? 'true' : undefined}>{id.toUpperCase()}</a>
      ))}
    </nav>
  );
}
