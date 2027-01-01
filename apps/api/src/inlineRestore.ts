// Which creates may restore an inline-image template's warm image (config.ts inlineStatefulEnabled). No imports:
// both api/templates.ts and api/sandboxes.ts read it.

/**
 * Whether a create from template `name` may restore its warm image. An inline-image template's warm image was
 * captured at a boot without any create's env or secrets, and a restore does not restart the image's own service
 * (pt-init starts it once, at boot): a create that brings env or secrets cold-boots instead, where the service
 * starts with them, exactly as before inlineStateful. Every other template is unchanged.
 */
export function inlineCreateMayRestore(name: string, envKeys: number, secrets: number): boolean {
  return !name.startsWith('inline-') || (envKeys === 0 && secrets === 0);
}
