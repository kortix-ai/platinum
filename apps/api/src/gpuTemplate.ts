// The GPU template to start from: infra/templates/cuda-pytorch, published as a
// global template (scripts/gpu-template.ts).
//
// Every version has a name of its own: only one live global template may have a
// name, and a template a sandbox still needs cannot be deleted, so one called
// `cuda-pytorch` could never be replaced. `cuda-pytorch` means the version below
// (templateLookup.ts), or the newest published one until that is ready, so the
// deploy and the publish can come in either order, and a revert goes back.
//
// No imports: the publisher runs without installed packages.

export const GPU_TEMPLATE = 'cuda-pytorch';

/** The version this control plane uses. Changing infra/templates/cuda-pytorch changes it: gpu-template.test.ts prints the new one. */
export const GPU_TEMPLATE_VERSION = 'cuda-pytorch-2.16.0-9d7b363f';

/** What a create with GPUs that names no template boots: the first of these the org has. `cuda` is one built by hand from infra/templates/cuda. */
export const GPU_DEFAULT_TEMPLATES = [GPU_TEMPLATE, 'cuda'] as const;
