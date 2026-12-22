# IndevCraft

A browser-based voxel game rendered with the bundled Three.js runtime. The game and its textures, sounds and fonts can run locally without a CDN.

## Run

From the project directory, start a local web server.

```powershell
python -m http.server 8000
```

Open http://localhost:8000 in a browser with WebGL enabled. Serving the files is required for JavaScript modules and the terrain worker.

## Controls

- Click the game to capture the mouse. Move with WASD, jump with Space and sprint with Shift.
- Left-click to break blocks and right-click to place the selected block.
- Use the number keys or mouse wheel to select a hotbar slot.
- Press E for the creative inventory, T for chat and Escape for the game menu.
- Press F to save, R to respawn, F1 to hide the HUD or F3 to toggle debug information.
- Chat supports `/tp <x> <z>`, `/tp <x> <y> <z>`, `/time set day|night|dawn|midnight` and `/seed`.

Worlds and settings are stored in the browser's local storage. Edited worlds are saved automatically after up to 30 seconds of active play, and can also be saved from the menu. Browser storage limits apply.

## Tests

With Node.js installed, run `node --test tests/game.test.js`.
