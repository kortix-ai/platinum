// Which company made an inference model, for the logo beside its name in the
// dashboard's Inference tab. The table is public/model-logos/makers.json, also
// served at /model-logos/makers.json, where the giga check
// web.inference_model_logos reads it (keep its _maker() in step with this file).
//
// A maker, never a vendor: the logo names who built the model (the ids already
// do), never who serves it or the failover chain behind it.
import table from '../public/model-logos/makers.json';

export type ModelMaker = {
  key: string;
  label: string;
  /** Matched against the start of the name, then of the id (both slugged). */
  prefixes: string[];
  /** A file in /model-logos/; none = a monogram of the label. */
  logo?: string;
  /** A one-colour mark: drawn as a mask in the text colour, so it follows the theme. */
  mono?: boolean;
  /** Drawn by components/kortix-hula.tsx instead of a file. */
  animated?: boolean;
};

export const MODEL_MAKERS: readonly ModelMaker[] = table.makers;
export const MODEL_LOGO_DIR = '/model-logos/';

type ModelLike = { id?: string | null; name?: string | null } | null | undefined;

const slug = (s: string) => s.trim().toLowerCase().replace(/\s+/g, '-');
const byPrefix = (s?: string | null) => (s ? MODEL_MAKERS.find(m => m.prefixes.some(p => slug(s).startsWith(p))) : undefined);

/**
 * The maker the model's own name states, else the one its id states; null when
 * neither names one. The name goes first: some ids are kept for compatibility
 * and name another maker's model (qwen3.8-27b is "DeepSeek V4.1 Flash (voice
 * fast lane)", whisper-large-v3 is "Inworld STT 1").
 */
export function modelMaker(m: ModelLike): ModelMaker | null {
  if (!m) return null;
  return byPrefix(m.name) ?? byPrefix(m.id) ?? null;
}

export const makerLogoUrl = (maker: ModelMaker | null) => (maker?.logo ? MODEL_LOGO_DIR + maker.logo : null);

/** The letter a model without a logo file shows: its maker's initial, else its name's. */
export function modelMonogram(m: ModelLike, maker: ModelMaker | null = modelMaker(m)): string {
  const from = (maker?.label || m?.name || m?.id || '').trim();
  return (from.match(/[a-z0-9]/i)?.[0] || '?').toUpperCase();
}
