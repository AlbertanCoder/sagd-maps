# SAGD Maps

A personal, phone-first GPS map in the style of Google Maps. It shows your live position against a private site map.

- The map data (`data.bin`) is **encrypted** (AES-256-GCM, PBKDF2-SHA256 key). It only opens with the owner's passcode. Nothing readable about the site is stored in this repo.
- It works **offline** after the first load, using a service worker. GPS needs no signal.
- Location is used live on the phone only. It is never stored or sent anywhere.

## What works
- Blue dot with accuracy ring and heading cone, follow and heading-up modes, recenter and compass buttons
- Layers: site map (offline), satellite (needs signal), or both blended
- Nearest assembly areas and muster points by road (top 3 of each), with an upwind reminder
- Search (pads, areas, muster points), place cards, directions along lease roads with distance and ETA
- SOS screen: call button, plus a spoken-style location read-out (nearest pad, direction, lat/long, accuracy)
- Saved spots (long-press the map), "my assigned point" pin, alignment check

## Not finished / known limits
- Point positions come from printed map markers and are approximate (often 50–150 m).
- Roads were traced from imagery. A few gravel roads or closures may be missing or out of date.
- Satellite imagery is not cached for offline use.

## Beta: real roads (`/beta/`)
A test copy at `beta/` that leaves the main app alone. It uses the same `data.bin` and passcode.
- **Real roads:** with signal, the phone downloads OpenStreetMap roads for the lease and keeps them offline. Directions follow those roads instead of the hand-traced ones.
- **Learns from your drives:** while the app is open and you're driving, it records your GPS trail on the phone. Driven roads turn solid teal and are preferred. Roads that OpenStreetMap is missing get added when you drive them.
- **Turn-by-turn:** turn calls at real junctions (keep left/right at forks, road names when OpenStreetMap has them), a "then" preview, a step list, and a dotted line for any part with no road.
- Settings › Roads: switch between Auto, Real roads and the Old map, re-download roads, or clear recorded drives. Road data never leaves the phone.

**Personal aid only. It is not an official emergency plan.** Follow your site's ERP, your supervisor and radio calls.

Map rendering: [MapLibre GL JS](https://maplibre.org) (BSD-3, see `vendor/MAPLIBRE-LICENSE.txt`). Satellite imagery: Esri World Imagery.
