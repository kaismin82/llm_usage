# LLM Usage desktop widget (macOS)

Widget version: see `VERSION` (0.1.0). It is versioned separately from the browser extension release.

- Build: run `./build.sh` (needs the Xcode command line tools). The built `.app` is not committed.
- Run: open the built app. It reads usage from the local phone relay on port 8771.
- Token: the relay token is read from `credentials.json` at launch and is never stored in this folder.
- Undo: delete the built `.app` and quit the widget; remove this folder to drop the source.
