# Docs

- [Requirements](requirements.md): what the server does today, each line with its tests.
- [Architecture](architecture.md): how it is built: components, data, flows, and why.
- [Decisions](adr/): one ADR per decision that shapes the code, superseded ones kept.
  - [0001](adr/0001-sign-in-as-the-user-with-a-key-that-cannot-delete.md) sign in as the user, with a key that
    cannot delete
  - [0002](adr/0002-attested-release-from-ci-green-main.md) attested, signed release from CI-green main
  - [0003](adr/0003-e2e-against-a-throwaway-immich.md) end-to-end tests against a throwaway Immich
  - [0004](adr/0004-own-oauth-server-on-the-v2-mcp-sdk.md) our own OAuth authorization server, on the v2 MCP
    SDK
- [Lessons](lessons.md): rules learned the hard way, and problems still open.
- [README](../README.md): what it is for, how to run it, configuration and releases.
- [CHANGELOG](../CHANGELOG.md): changes up to 0.1.7, and later fixes whose cause deployers should know; every
  release's notes are on the GitHub releases.
