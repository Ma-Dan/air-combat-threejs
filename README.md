# air-combat-threejs

A playable air-combat flight game in the browser — three.js + Web Audio.

![screenshot](docs/screenshot.png)

## Run

```bash
npm install
npm run dev          # http://localhost:5173
```

First keypress or click starts the mission (also unlocks audio per the
browser autoplay policy).

## Controls

| Key | Action |
|---|---|
| W / S | throttle / brake |
| Arrows | pitch / roll |
| A / D | rudder |
| Space | fire missile |
| Ctrl / Shift | machine gun |
| V | first-person view |
| P | pause (game + audio) |
| R | restart mission |
| ESC ×2 | abort |
| `[` `]` / `-` `=` | master / music volume |

Gamepad (Xbox/PS, Bluetooth or USB — standard mapping): left stick
pitch/roll, **RT/LT** analog throttle/brake, **LB/RB** rudder,
**B** missile, **A** gun, **X** weapon switch, **Y** cycle target,
**Start** pause, **Select** abort.

## References

Reference code:

- [open-horizon](https://github.com/undefined-darkness/open-horizon) —
  the open-source engine this project's flight physics, mission flow and
  audio pipeline were ported from (MIT)
- [three.js](https://threejs.org) — rendering, GLTF loading, Web Audio

Asset sources:

- [Helsinki 3D+ city models](https://hri.fi/data/dataset/helsingin-3d-kaupunkimalli)
  — © City of Helsinki, CC BY 4.0 — the map terrain and buildings
- [Eurofighter Typhoon DA2 ZH588](https://sketchfab.com/3d-models/eurofighter-typhoon-da2-zh588-5650572af6c14dc09e1fd77d98724a1a)
  (player aircraft) — by mgg8, CC0
- [F-15A Eagle USAF 76-0020](https://sketchfab.com/3d-models/f-15a-eagle-usaf-76-0020-duxford-524f9394057e46ec8424d4a356f794b7)
  (enemy aircraft) — by mgg8, CC0

Unofficial, non-commercial fan effort; not affiliated with any of the above.
