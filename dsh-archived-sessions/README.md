# @local/archived-sessions

DSH bundle: manages archived sessions — unarchive, or delete permanently (one row, or bulk for sessions untouched for 7 / 15 / 30 days). Requires DSH ^0.4.0-rc.2.

Full documentation, install steps, safety boundaries, and known limits live in the repository README at the project root. Implementation notes:

- `index.js` — Host half. Registers the `/archived-sessions` Connection RPC channel (`survey`, `inspect`, `delete`, `delete-older-than`), owner-only. Permanent deletion calls `ctx.workspaceRegistry.deleteSession()` (stops work, takes write locks, removes the root and its subagent/side descendants plus every registry reference), then clears the projection-cache record and recognizable leftovers.
- `client.js` — Client half. Registers the **Archived sessions** page under `settings.section` plus its nav icon. Reads the archive set from the slot's standard props `useWorkspaces` / `useSessions` (`ctx.workspaces` has no `list`), keeps dictionaries as `Record<string, string>` templates, and wraps the page in an error boundary so a render failure shows a message instead of a blank pane.
