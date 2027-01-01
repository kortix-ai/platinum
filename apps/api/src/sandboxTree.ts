// How many levels of a sandbox tree (parent_id chains) the control plane walks.
// sandboxBudget.ts counts a capped sandbox's spend over this many levels below
// it, and sandboxKeys.ts mints keys only where everything they create stays
// inside that reach. One constant, so the two can never disagree.
export const TREE_DEPTH_MAX = 16;
