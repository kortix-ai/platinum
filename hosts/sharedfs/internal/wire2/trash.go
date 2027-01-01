package wire2

// TrashPrefix names the hidden trash dirs: a lease's trash
// (<lease root>/.sfs-trash-<dir>-<gen>) receives subtrees removed by a tree
// delete, and /.sfs-trash-global receives retired lease roots. Clients hide
// these names; metad reclaims what lands in them (metad/trash.go).
const TrashPrefix = ".sfs-trash-"
