---
icon: Folders
title: Downloads and uploads
description: Read the files a browser's pages download, and put files into a browser for a page to upload.
---

A browser keeps every file its pages download, and you read them through the API. You can also put a file into a browser, for a page's file input to upload. Both survive pause and resume, and go when the browser is deleted.

## List and read downloads

List a browser's downloads, then read one by its name. There is nothing to set up first.

```ts
const { downloads } = await client.browsers.downloads.list(browser.id);
// [{ name: "invoice-12.pdf", size: 48213, mime: "application/pdf", created_at: "...", sha256: "..." }]
const bytes = await client.browsers.downloads.read(browser.id, "invoice-12.pdf");
```
```python
downloads = client.browsers.downloads.list(browser["id"])["downloads"]
data = client.browsers.downloads.read(browser["id"], "invoice-12.pdf")
```
```bash
pt api /v1/browsers/brw_01.../downloads
```
```curl
curl "$PT_API_URL/v1/browsers/$BROWSER_ID/downloads" -H "Authorization: Bearer $PT_TOKEN"
curl -o invoice-12.pdf "$PT_API_URL/v1/browsers/$BROWSER_ID/downloads/invoice-12.pdf" -H "Authorization: Bearer $PT_TOKEN"
```

Every download is kept, whatever drives the browser: Playwright, Puppeteer, raw CDP, or a person in the live view. Playwright's `connectOverCDP` sends downloads to a folder of its own. It still gets them there, and the browser keeps a copy too.

| Field | Meaning |
| --- | --- |
| `downloads` | Finished files, newest first, at most 1000. Each has `name`, `size`, `mime`, `created_at` and `sha256`. |
| `running` | Downloads still in progress, with `received_bytes` so far. |
| `total_bytes` | The size of every finished download together. |

A file keeps the name the site gave it. A second file of the same name is kept as `name (1).ext`. A `.crdownload` ending becomes `.download`, and a name over 255 bytes is shortened.

## Delete a download

Delete files you have read, to make room for more.

```ts
await client.browsers.downloads.delete(browser.id, "invoice-12.pdf");
```
```python
client.browsers.downloads.delete(browser["id"], "invoice-12.pdf")
```
```bash
pt api DELETE /v1/browsers/brw_01.../downloads/invoice-12.pdf
```
```curl
curl -X DELETE "$PT_API_URL/v1/browsers/$BROWSER_ID/downloads/invoice-12.pdf" -H "Authorization: Bearer $PT_TOKEN"
```

Deleting the name of a download still in progress cancels it. The answer is then `{ "name": ..., "cancelled": 1 }`.

## Upload a file to a page

Put a file into the browser, then set its `path` on the page's file input. The page sees the file as if a person had chosen it.

```ts
import { readFile } from "node:fs/promises";

const up = await client.browsers.uploads.create(browser.id, "resume.pdf", await readFile("resume.pdf"));
// up.path: "/var/lib/pt-browser-files/uploads/resume.pdf"
const cdp = await page.context().newCDPSession(page); // Playwright
await client.browsers.setFileInput(cdp, "input[type=file]", up.path);
```
```python
with open("resume.pdf", "rb") as f:
    up = client.browsers.uploads.create(browser["id"], "resume.pdf", f.read())
cdp = page.context.new_cdp_session(page)  # Playwright
client.browsers.set_file_input(cdp, "input[type=file]", up["path"])
```
```bash
# pt api sends JSON bodies only. Upload the file with curl (see the curl tab).
```
```curl
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/uploads?name=resume.pdf" -H "Authorization: Bearer $PT_TOKEN" \
  -H "Content-Type: application/octet-stream" --data-binary @resume.pdf
# Or multipart, with one file:
curl -X POST "$PT_API_URL/v1/browsers/$BROWSER_ID/uploads" -H "Authorization: Bearer $PT_TOKEN" -F file=@resume.pdf
```

`setFileInput` sends the CDP command `DOM.setFileInputFiles` with the path. Over raw CDP, send that command yourself. In Puppeteer, `uploadFile(up.path)` on the input does the same.

Playwright's own `setInputFiles` also works, without this API. It sends the file's bytes from your machine, up to 50 MB.

An upload of the same name replaces the file. `GET /v1/browsers/{id}/uploads` lists your uploads with their paths, and `DELETE /v1/browsers/{id}/uploads/{name}` removes one.

## Name files

A file name is one name of at most 255 bytes. It has no `/`, no leading `.` and no control character. Any other name is refused with `400 bad_name`, and nothing is renamed for you.

## Keep files safe

A downloaded file is page content, and a site picks its name. Treat it like anything else a page sends you.

- Only your organization's keys reach a browser's files. An admin key from Platinum gets `403 forbidden`.
- Listing and reading downloads needs `browsers:write`, like a CDP URL. So do uploading and deleting. Listing uploads needs `browsers:read`.
- Every read, upload and delete is recorded in the [audit log](audit.md), with the file's name.
- A [live link](browsers-manage.md#share-a-live-view) never reaches files.
- With [restricted CDP](browsers.md#restricted-cdp), a client cannot read either folder. Its downloads always go to the browser's own folder. `DOM.setFileInputFiles` works for files you uploaded, and for no other path.

A browser started from a [sealed profile](browsers-profiles.md#seal-a-profile) serves its downloads only with `cdp_access: "restricted"`. With full CDP, a client could open the browser's cookie file as a page and save it as a download. Such a browser answers `403 profile_sealed` for its downloads. Uploads work either way.

## Limits

| Limit | Value |
| --- | --- |
| One download | 256 MiB |
| Downloads per browser | 1 GiB and 1000 files, downloads in progress included |
| A download without progress | Cancelled after 3 minutes |
| One upload | 100 MiB |
| Uploads per browser | 1 GiB |
| File name | 255 bytes |

A download that would pass a limit is cancelled and not kept. A cancelled download stops counting toward the limits.

The browser must be `running`. A paused browser answers `409 browser_not_running`. Resume it, and its files are still there.

## Errors

| Code | Status | Meaning |
| --- | --- | --- |
| `bad_name` | 400 | Not a file name. Use one name of at most 255 bytes, without `/`, a leading `.` or a control character. |
| `forbidden` | 403 | Downloads need `browsers:write`. Another organization's key cannot reach the browser's files. |
| `profile_sealed` | 403 | The browser was started from a sealed profile with full CDP. Its downloads are not served. |
| `file_not_found` | 404 | No such file in the browser's downloads or uploads. |
| `browser_not_running` | 409 | The browser is not `running`. Resume it. |
| `payload_too_large` | 413 | The upload is over 100 MiB. |
| `uploads_full` | 413 | The upload would take the browser past 1 GiB of uploads. Delete some first. |
| `browser_files_failed` | 500 | The browser's files could not be read or written. Retry. |
