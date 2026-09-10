// The sandbox drawer's tab set, extracted from WorkersTab.tsx.
//
// These two helpers are general -- they decide which tabs a sandbox drawer
// shows and which one opens first -- and they lived in WorkersTab only because
// that is where the cell branch was written. This release ships no cell runtime,
// so WorkersTab is not part of it and the helpers would have gone with it.
//
// The `isCell` parameter is gone rather than defaulted: every branch it guarded
// resolved the same way here, and a parameter that can only take one value is a
// worse record of the decision than its absence. Restoring the runtime means
// restoring the branch, which is a visible edit rather than a silent flag flip.

/** Tabs for one sandbox's detail drawer, in order. */
export function detailTabs(o: { mobile: boolean; volumesEnabled: boolean }): { id: string; label: string }[] {
  return [
    o.mobile ? { id: 'overview', label: 'Overview' } : null,
    { id: 'terminal', label: 'Terminal' },
    { id: 'files', label: 'Files' },
    o.volumesEnabled ? { id: 'volumes', label: 'Volumes' } : null,
    { id: 'ports', label: 'Network' },
    { id: 'snapshots', label: 'Snapshots' },
    { id: 'settings', label: 'Settings' },
  ].filter(Boolean) as { id: string; label: string }[];
}

/** The tab a freshly opened drawer shows: the details on a phone, else the thing the box is for. */
export const defaultDetailTab = (o: { mobile: boolean }): string => (o.mobile ? 'overview' : 'terminal');
