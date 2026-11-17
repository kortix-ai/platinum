// The schema for an OCI image reference a caller names (template from-image,
// from-spec base, inline sandbox base, an app's image source).
//
// It was any string of 1-256 characters. No valid reference holds whitespace,
// a control character or an invisible format character, and one that held a
// newline reached the host agent's journal as a second, forged line
// (templates.go logs `image=%s`; review 2026-11-16). Prod had none in 90 days.
// The full reference grammar is left to the registry: a stricter check here
// could refuse a reference podman accepts.
import { z } from 'zod';

export const imageRefZ = z.string().min(1).max(256)
  .regex(/^[^\s\p{Cc}\p{Cf}]+$/u, 'an image reference has no spaces or control characters');
