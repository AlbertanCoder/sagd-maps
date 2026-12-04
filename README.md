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

## Main app = the real-roads version (since build 11, 4 Dec 2026)
The main app at the repo root now runs the version that was tested in `beta/`: drawn map, real roads, turn-by-turn, Google Maps hand-off. The old hand-traced-only app is gone. `beta/` stays as a mirror of the same code so an already installed beta icon keeps working; new work lands there first.

## Beta: real roads (`/beta/`)
A test copy at `beta/` that leaves the main app alone. It uses the same `data.bin` and passcode. On an iPhone, add it to the Home Screen and use that icon: it keeps its own storage, so it asks for the passcode once more.
- **Real roads:** with signal, the phone downloads OpenStreetMap roads for the lease and keeps them offline. Directions follow those roads instead of the hand-traced ones. One-way roads are respected.
- **Learns from your drives:** while the app is open and you're driving, it records your GPS trail on the phone. The stretch you drove turns solid teal and is preferred. Roads that OpenStreetMap is missing get added when you drive them. A GPS gap is never bridged with a straight line.
- **Turn-by-turn:** turn calls at real junctions (keep left/right only at real forks, road names when OpenStreetMap has them), a "then" preview, a step list, an ETA bar, and spoken directions with a mute button.
- **Honest lines:** solid blue = OpenStreetMap or a road you drove. Dashed blue = the old hand-traced map, unconfirmed (used only when real roads don't reach). Dotted = no road at all.
- **Places outside the site:** Settings › Places › "Save where I am now" (or long-press the map). Saved places stay on the phone; roads to them download next time there's signal, and you get directions there and back.
- **Weak signal:** opens from the saved copy after 2.5 s if the network hangs.
- **Drawn map:** the main screen is a map drawn on the phone from the downloaded roads (names along the roads, pad names on chips, labels that never overlap), so it works with no signal. One tap switches to satellite. Pad outlines, water and buildings come from OpenStreetMap in a second, optional download.
- **Google Maps hand-off:** every place has a button that opens Google Maps directions to that exact spot.
- Settings › Roads: switch between Auto, Real roads and the Old map, re-download roads, or clear recorded drives. Road data and drives never leave the phone. The road download sends only a rounded bounding box to a public OpenStreetMap (Overpass) server.

**Personal aid only. It is not an official emergency plan.** Follow your site's ERP, your supervisor and radio calls.

Map rendering: [MapLibre GL JS](https://maplibre.org) (BSD-3, see `vendor/MAPLIBRE-LICENSE.txt`). Satellite imagery: Esri World Imagery. Road-name font: Noto Sans (SIL Open Font License, see `fonts/OFL.txt`).
