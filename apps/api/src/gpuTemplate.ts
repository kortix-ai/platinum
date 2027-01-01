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

/** The name of a published version of `cuda-pytorch`. */
export const GPU_VERSION_NAME = /^cuda-pytorch-[0-9][0-9.]*-[0-9a-f]{8}$/i;
/**
 * The name of a template known to hold the driver, a trial of the publisher (`own-...`) included. In any case, as template
 * names are looked up: SQL asks it with `~*` and its source. The CLI (commands/sandbox.ts) and the MCP server
 * (defaultSandbox.ts) have a copy each, which their tests compare.
 */
export const GPU_TEMPLATE_NAME = /^(cuda|cuda-pytorch|(own-)?cuda-pytorch-[0-9][0-9.]*-[0-9a-f]{8})$/i;
