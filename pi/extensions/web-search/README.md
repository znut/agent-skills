# web-search

Zero-dependency web access for pi: two custom tools, no API keys, no npm
packages (Node 18+ global `fetch` only). Concept adapted from omlx's
`omlx/websearch.py`, cut down to DuckDuckGo only.

`web_search` uses the DuckDuckGo html endpoint rather than the `lite` endpoint
because the live smoke test showed it working from a plain `fetch` with a
desktop browser User-Agent.

## Caveat: rate limits / bot walls

Plain-fetch DuckDuckGo scraping works but is not a guaranteed API: under
load or from datacenter IPs, DDG can serve an anti-bot challenge instead of
results.

## Install

Symlink into pi's extension dir (same pattern as the sibling extensions):

```bash
mkdir -p ~/.pi/agent/extensions/web-search
ln -sf "$PWD/index.ts" ~/.pi/agent/extensions/web-search/index.ts
```

Then `/reload` (or restart pi).

## Configuration

None.
