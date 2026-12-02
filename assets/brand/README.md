# ApeGuard brand

`logo-source.png` is the tight-cropped, 1024×1024 master of Dan's mark (ape head in a shield, off-white on black, mint-green glow).

Regenerate the public derivatives (hero cutout, favicons, Action icon, OG/Twitter image):

```bash
python3 assets/brand/build-brand.py
```

The script needs Pillow, the Instrument Serif `.ttf` used for the OG wordmark (see the script for the path), and a copy of Inter. Favicons and the Solana Action icon stay on the opaque black square — a transparent cutout is used only for the hero, so the glow sits in the page wash.
