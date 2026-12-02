# Project guidance

- This is an Obsidian desktop-only plugin; the manifest requires Obsidian 1.11.4 or newer. Keep desktop dependencies external when bundling.
- Run `bun run check` for the strict TypeScript check and `bun run build` to generate `main.js`. The build overwrites the ignored `main.js`; installation into a vault is manual (see README).
- Treat task due dates as calendar dates: the sidebar generates local calendar dates, while Google due values are read as their first 10 characters and written as `YYYY-MM-DDT00:00:00.000Z`. Preserve that date-only convention when changing task handling.
- Credential storage has distinct memory, Linux keyring, and SSH-key modes. Do not persist secrets in memory mode or silently fall back to another persistent backend; see README's privacy and limitations section for backend requirements and validation limits.
