# Shared volumes on format 2

Shared volumes (sharedfs) store file contents in volume format 2, in the
block volumes' store of the volume's org. There is one format and one
content store under every volume type.

## Layout

| Object | Key | Written by |
|---|---|---|
| pack | `<PT_S3_PREFIX>/vol/<org>/packs/<sha[:2]>/<sha>` | block writers (vold) and metad |
| recipe | `<PT_S3_PREFIX>/vol/<org>/recipes/<sha[:2]>/<sha>` | block writers and metad |
| trash | `<PT_S3_PREFIX>/vol/<org>/trash/<kind>/<sha>` | the control plane's block sweep |

- A shared file is cut into 1 MiB chunks named by the sha256 of their
  bytes. A chunk's recipe is keyed by that name, exactly like a block's,
  in the block writer's encoding (`volfmt.Encode(volfmt.EncodeRecipe(r))`).
  A full 1 MiB chunk and an image block with the same bytes share one recipe.
- metad cuts each chunk with FastCDC (8/32/256 KiB, `hosts/volfmt`, pinned
  to the block writer by `golden_test.go`), reuses pieces it knows (its
  in-memory catalog: packs it wrote, recipes it read), and packs the rest.
- No per-chunk row lives in the metadata store. A volume's org is one row
  (`<prefix>-vorg`).

Code: `hosts/sharedfs/internal/metad/{orgstore,recipes,fmt2,packer,adopt,volorg}.go`.

## Where the org comes from

- The control plane names it when a shared volume is created and on every
  metering pass (`POST /v1/usage` items carry `org`; `sharedfsMeter.ts`).
- A client may name it in its hello (`Hello.Org`; `pt-sharedfs mount -org`).
- metad returns it in `HelloOK.Org`, and a client that was not told one
  uses it for its chunk requests (`?o=<org>`).
- A volume's org never changes; a hello or call naming another is refused.

metad needs `-vol-root <PT_S3_PREFIX>/vol`. Without it every volume keeps
using the base store under `-s3-prefix`.

## Garbage collection

The control plane's block sweep (`apps/api/src/vol/sweep.ts`) is the only
collector of an org store. For every shared volume of the org it reads the
volume's reach from metad (`GET /v1/volumes/{vol}/reach`, every chunk its
head, snapshots and history name, ending in `end`) and keeps those recipes
and the packs they name. A reach that cannot be read whole aborts the
org's sweep before it deletes anything. metad deletes nothing in an org
store. It follows the block writers' claim rules (refresh past 24 h, put
back from trash, trust another writer's recipe only while younger than
12 h).

Billing: shared volumes rank after block volumes in the sweep, so an
object both reach is billed to the block volume. Shared volumes are billed
by their meter (`sharedfsMeter.ts`), not by the sweep.

## Converting a block volume's file (for the drive-to-shared converter)

`POST /v1/volumes/{vol}/adopt?path=&org=&mtime_ms=&mode=&mkdirs=1` on the
files API, body:

```json
{"size": 2306867,
 "refs":  [{"sha": "<piece sha>", "pack": "<pack sha>", "off": 0, "stored": 0, "frame_raw": 0, "at": 0, "raw": 0}],
 "spans": [{"off": 0, "len": 65536, "ref": 0, "ref_off": 0}]}
```

- `refs` are format 2 chunk refs (`volimg.ChunkRef` / `volfmt.ChunkRef`)
  already in the org's store; `spans` map file bytes to them, in file
  order. Bytes no span covers are zero.
- metad claims the packs, builds each 1 MiB chunk's recipe from the spans,
  assembles the chunk once to learn its name, and stores the recipe. No
  pack is written. A chunk whose end is uncovered zeros is stored as
  bytes through the normal upload (it dedupes).
- The file is created under a temporary name and renamed into place, as a
  PUT is. The answer is the file's entry.
- Cost: one read of the file's pieces, and one recipe PUT per MiB. A chunk
  name is the sha256 of its bytes, so a conversion with no read at all
  would need recipe-named chunks: that is a format change and is not done.

The metad side is `ChunkStore.Adopt` (`POST /vol/{vol}/adopt`, this host
only).

## Chunks stored before

Chunks written before this (the 1 MiB loose objects under `-s3-prefix`,
`chunks/<sha[:2]>/<sha>`) still read. An org store that has no recipe for a
chunk reads the base store's copy and stores it in format 2 under the org.
Production has no shared volumes, so nothing there needs moving. On the
rig, reading every file of a volume once moves it.
