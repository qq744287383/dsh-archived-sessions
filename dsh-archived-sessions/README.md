# @local/archived-sessions

DSH bundle: manages archived sessions — unarchive, or delete permanently (one row, or bulk for sessions untouched for 7 / 15 / 30 days).

Full documentation, install steps, safety boundaries, and known limits live in the repository README at the project root. Implementation notes:

- `index.js` — Host half. Registers the `/archived-sessions` Connection RPC channel (`survey`, `inspect`, `delete`, `delete-older-than`), owner-only, and performs the purge: session log directory → archive entry → workspace slots → projection-cache record → recognizable leftovers.
- `client.js` — Client half. Registers the **Archived sessions** page under `settings.section` plus its nav icon. Reads the archive set from the slot's standard props `useWorkspaces` / `useSessions` (`ctx.workspaces` has no `list`), keeps dictionaries as `Record<string, string>` templates, and wraps the page in an error boundary so a render failure shows a message instead of a blank pane.
