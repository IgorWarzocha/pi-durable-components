# Author a pet

Choose an authoring workspace in the execution environment you intend to use. The commands never select a global pet or write to the installed package.

- For a compatible pet you already have, follow [Import an existing pet](references/import-existing-pet.md).
- For a complete character, a v1 atlas repair or new direction poses, use the [Hatch guide](hatch/HATCH-GUIDE.md).
- For an additional animation or a single repair, read [Pet format](references/pet-format.md). Preserve the passing art and add an overlay in `pet.pi.json`.

## Extend Clawa

Run these commands from an installation that makes the `durable-pet` executable available. Use absolute paths. The workspace parent directory must exist.

```sh
durable-pet prepare /path/to/workspace/clawa
durable-pet validate /path/to/workspace/clawa
durable-pet rebuild /path/to/workspace/clawa /path/to/workspace/clawa-web
```

`prepare` copies the bundled template or validates the existing directory without overwriting it. The directory name must match the manifest's pet ID. Edit `pet.pi.json` and add a separate relative PNG or WebP where possible. Keep code, remote URLs, symlinks and unrelated files out of the pet package.

`rebuild` writes the bundled page, generated catalog and validated image bytes to a new directory. It refuses to replace an existing output. The page needs the host's paired Live Voice SDK. For the normal Durable route, no rebuild is required: select the source directory through the host's bounded `PetSource` and remount the app. A web export does not change the active pet. Refresh the paired page after the host remounts it.

Inspect approved art at display scale and try the reaction with `pet_show`. The manifest and geometry check is not a visual review. Keep passing animations and record the image and review provenance in `PET.md`.
