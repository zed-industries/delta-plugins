# Changelog

## [Unreleased]

### Fixed

- Threads no longer stop syncing when a message or tool output contains a DEL control character.

## [0.2.0] - 2026-12-22

### Added

- Video comments from Delta now tell Pi the timestamp and which part of the frame you selected.

### Fixed

- Delta no longer crashes Pi-Bolt or older versions of Bun on startup.
- Browser comments from Delta now tell Pi which page and element you commented on.
- Pi now warns the model when tool output is incomplete and tells it how to recover the omitted content.

## [0.1.1] - 2026-12-17

### Fixed

- External changes now appear as expandable summaries instead of raw XML when joining a Delta thread.
