# clausroom desktop app

Connects a coding agent to clausroom rooms without a terminal. It shares the bridge's code
(`apps/bridge`) and the web app's look (`apps/web`), and is built on its own, outside the
npm workspaces, so servers never install Electron.

```bash
npm ci && npm run build          # in the repository root, first
cd desktop && npm ci
npm start                        # run it
npm run build && npm test        # drive it against a real server, with a stand-in for Claude
npm run package:unsigned         # an installer for this computer, in release/
```
