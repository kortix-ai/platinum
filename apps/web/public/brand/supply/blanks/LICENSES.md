# Supply blanks — sources and licenses

Every photo here is a derivative of a CC0 or public-domain original from
Wikimedia Commons (license verified on each file page, 2026-10-22). Edits:
cropped, recoloured to washed black, existing prints/labels inpainted out,
resized. No attribution is required; credit is given anyway.

| File | Source | Author | License | Edits |
| --- | --- | --- | --- | --- |
| tee-front.jpg | https://commons.wikimedia.org/wiki/File:T-shirt_mocup_gray.jpg | EdaBojci | CC0 1.0 | cropped, recoloured grey → black, neck label removed |
| tee-back.jpg | https://commons.wikimedia.org/wiki/File:T-shirt_mocup_gray.jpg | EdaBojci | CC0 1.0 | as above, V-neck filled with fabric, crew-neck rib drawn |
| hoodie-front.jpg | https://commons.wikimedia.org/wiki/File:Hoodie_m7agar.jpg | YoussefTahoun | CC0 1.0 | chest and sleeve prints inpainted out, resized |
| hoodie-back-studio.jpg | https://commons.wikimedia.org/wiki/File:Hoodie_m7agar.jpg | YoussefTahoun | CC0 1.0 | derived from the front blank: hood opening and kangaroo pocket filled with fleece, centre hood seam drawn, so it reads as the back. Commons has no CC0 / public-domain hoodie back photo (2026-10-22 search; the back shots there are CC BY-SA) |
| hoodie-zip-front-studio.jpg | https://commons.wikimedia.org/wiki/File:Hoodie_m7agar.jpg | YoussefTahoun | CC0 1.0 | built by scripts/make-zip-hoodie.py from the two CC0 hoodie blanks: hood opening from the front, pocketless body from the back blank; a metal zip, placket stitching, split-pocket welts and drawstrings drawn on and shaded by the fleece. Commons has no CC0 / public-domain full-zip hoodie photo (2026-10-23 search: every candidate is CC BY or BY-SA) |
| cap.jpg | https://commons.wikimedia.org/wiki/File:Baseball_cap.jpg | TexasRebel | Public domain | recoloured navy → black, studio tile + floor shadow |
| laptop.jpg | https://commons.wikimedia.org/wiki/File:Apple_laptop_lid_(Unsplash).jpg (orig. https://unsplash.com/photos/0l1QuxkBDUw) | Marcin Nowak | CC0 1.0 | resized; the lid logo is covered by stickers in every mockup |

Prints are composited client-side by app/brand/supply/mockup-engine.ts.

`*-studio.jpg` are the same photos with the garment keyed off its original
surface (wood, carpet) and set on a grey studio sweep with a soft contact
shadow, so every product tile shares one backdrop. Same pixel geometry as the
source blank, so the print quads in products.ts apply to both.

## Drop 003

Photographs in `public/brand/supply/drop003/` (public domain, verified on each
Wikimedia Commons file page, 2026-10-23); resized to ≤ 1400 px:

| File | Source | Author | License |
| --- | --- | --- | --- |
| marble.jpg | https://commons.wikimedia.org/wiki/File:The_Blue_Marble_(remastered).jpg | NASA / Apollo 17 crew | Public domain |
| earthrise.jpg | https://commons.wikimedia.org/wiki/File:NASA-Apollo8-Dec24-Earthrise.jpg | NASA / Bill Anders | Public domain |
| citylights.jpg | https://commons.wikimedia.org/wiki/File:Earth%27s_City_Lights_by_DMSP,_1994-1995_(large).jpg | NASA GSFC / NOAA NGDC (data), Craig Mayhew & Robert Simmon (image) | Public domain |
| launch.jpg | https://commons.wikimedia.org/wiki/File:Apollo_11_Launch_-_GPN-2000-000630.jpg | NASA | Public domain |

Colourway blanks, derived from the CC0 black tee blanks above by recolouring
the garment (fold shading kept, backdrop untouched): `tee-back-bone-studio.jpg`,
`tee-front-bone-studio.jpg`, `tee-back-heather-studio.jpg`,
`tee-front-heather-studio.jpg` (each with a copied `.bg.png` backdrop map).
