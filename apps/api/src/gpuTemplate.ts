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

/** One built by hand from infra/templates/cuda: the driver alone. */
export const GPU_DRIVER_TEMPLATE = 'cuda';

/** The name of a published version of `cuda-pytorch`, and of any template known to hold the driver. Read by Postgres (`~`) too. */
export const GPU_VERSION_NAME = /^cuda-pytorch-[0-9]+[0-9.]*-[0-9a-f]{8}$/;
export const GPU_TEMPLATE_NAME = /^(cuda|cuda-pytorch|cuda-pytorch-[0-9]+[0-9.]*-[0-9a-f]{8})$/;
