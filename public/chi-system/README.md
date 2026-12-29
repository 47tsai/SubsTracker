# CHI Design System assets

- Version: **v2.2.0**
- Source repository: https://github.com/47tsai/chi-system
- Pinned source commit: `bca57b8e87e76ba940af889a30525f1d06d1fb43`

Vendored generated assets (copied verbatim from the CHI `dist/` directory at the
pinned commit; do not edit them in this repository):

- `tokens.css`
- `components.css`
- `theme.js`
- `motion.js`

SubsTracker uses a top navigation bar, not the chi-system sidebar, so
`sidebar.js` is not vendored or loaded here.

Site integration lives in `src/views/theme-resources.html` (injected into every
page): it loads the assets above, bridges the legacy `themeMode` localStorage
key / `html.dark` class / config `THEME_MODE` setting to chi-system's
`chi-theme-mode` key and `data-chi-theme` attribute, and overrides the chi
brand/accent variables with SubsTracker's indigo palette (the site has no
registered chi brand colour). Do not edit the vendored files to change site
colours; override variables in the bridge instead.

Count/stat numbers roll via `motion.js` ChiNumber (amounts never roll;
reduced-motion shows plain text). Upgrade by running chi-system
`scripts/sync-site.mjs --site substracker` at the new pinned release
and reviewing the SubsTracker integration before deployment.
