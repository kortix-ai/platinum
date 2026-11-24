# Model maker logos

The dashboard's Inference tab shows each model's maker logo next to its name. The files here are served from
this origin. The dashboard never loads a logo from a third-party CDN.

## Source and licence

The logos are unmodified copies from [`@lobehub/icons-static-svg`](https://www.npmjs.com/package/@lobehub/icons-static-svg)
1.101.0 ([lobehub/lobe-icons](https://github.com/lobehub/lobe-icons)), MIT licence, Copyright (c) LobeHub.
The marks themselves remain their owners' trademarks.

| File | Package file | Rendering |
| --- | --- | --- |
| `deepseek.svg` | `icons/deepseek-color.svg` | colour, `<img>` |
| `zai.svg` | `icons/zai.svg` | mono, a CSS mask filled with the text colour |
| `qwen.svg` | `icons/qwen-color.svg` | colour, `<img>` |
| `gemini.svg` | `icons/gemini-color.svg` | colour, `<img>` |
| `openai.svg` | `icons/openai.svg` | mono, a CSS mask filled with the text colour |

## Which logo a model gets

`makers.json` is the one table. The dashboard imports it (`lib/model-makers.ts`) and the giga check
`web.inference_model_logos` reads the served copy. A maker matches when the model's name, lower-cased with spaces
as hyphens, starts with one of its prefixes; otherwise the id is tried the same way. The name goes first because
some ids are kept for compatibility and name another maker's model: `qwen3.8-27b` is DeepSeek V4.1 Flash, and
`whisper-large-v3` is Inworld STT 1.

- Inworld has no logo in the icon set, so its models show an "I" monogram.
- Kortix (`hula*`) is the animated `components/kortix-hula.tsx`, not a file.
- A model no maker matches shows the first letter of its name in a circle.

To add a maker: copy its SVG from the same package version and add a row to `makers.json` and to the table above.
