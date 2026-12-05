# MCP resources and skills

Status: proposed; no implementation yet.

Goal: expose MCP resources and MCP Skills extension files from attached MCP services as a read-only virtual mount in `ox.fs`, without persisting or caching them. Every `ox.fs` call on the mount goes to the server.

Reference inspected: `openai/mcpfs`, revision `48b359f`.

## Today

`RemoteMCPClient` uses only `initialize`, `notifications/initialized`, `tools/list` and `tools/call`. Resources, resource templates, skills and list-change notifications are ignored.

## Mount

```text
services/<domain>/resources/<scheme>/<authority>/<path>
services/<domain>/skills/<name>/SKILL.md
services/<domain>/skills/<name>/<supporting files>
```

```diff
  ox.fs.ls / find / stat   → resources/list, resources/templates/list, skills manifest (paged)
  ox.fs.read               → resources/read
  ox.fs.grep               → resources/read per candidate file
  ox.fs.write / edit / rm / move / copy / mkdir → rejected; read-only
  ox.fs.attach             → resources/read; same limits as virtual sources
```

- The mount is virtual, like `app/` and conversation snapshots. Nothing is written to the Profile or device storage.
- It appears only for attached MCP services that advertise resources or skills.
- Root and shared-folder `find` and `grep` skip `services/` unless the path explicitly names it, as with `conversations/`.
- `stat` reports size and MIME type from the listing and never calls `resources/read`; size is null when the server gives none.

## URI to path

Use one deterministic, reversible mapping:

- Keep scheme, authority and slash-separated path segments.
- Percent-encode unsafe bytes, a literal `%` or `~`, and `.`/`..` segments with uppercase hex.
- Use `~empty` for empty components and `~opaque` for URIs without a hierarchical path.
- Put query and fragment on the final component after `~suffix`.
- When a resource is also a parent, its bytes live at `<path>/~value`.
- Overlong components and paths use SHA-256 names.
- `stat` returns the original URI.

## Content

- Text becomes UTF-8. A blob becomes its decoded bytes. A multi-part reply becomes a JSON array of the content blocks.
- Skill files are checked against the manifest's SHA-256 digest and size on every read; a mismatch fails the read.
- Skills from MCP servers are untrusted, read-only data. Reading a server skill's `SKILL.md` never grants permissions or approvals.
- Paged reads are not snapshotted. The continuation hint carries size and SHA-256 of the full response; a later page that sees different content fails with a "changed, restart" error, as `ox.fs.grep` does for changed files.

## Limits

- Keep the 4 MiB response limit.
- Bound `resources/list` pages and nodes per `ls`/`find` call and return a continuation hint when exceeded.
- Bound `resources/read` calls per `grep` page.
- Authentication failures, protocol errors and timeouts are errors, never empty listings.

## Notifications

- `notifications/tools/list_changed` reloads the service's tool catalog.
- No `resources/subscribe`; nothing is cached, so nothing needs invalidating.

## Files

```diff
  apps/shared/Runtime/Services/MCP/
    RemoteMCPClient.swift              ~ resources/list, resources/templates/list, resources/read, skills manifest, list_changed
    RemoteMCPService.swift             ~ list and read entry points
+   RemoteMCPResources.swift           URI ↔ path mapping, content decoding, digest checks
  apps/shared/Runtime/Durable/
    DurableAgentHost.swift             ~ include MCP mounts in fileMounts
  packages/agent/src/
    adapters/ios/filesystem.ts         ~ route services/<domain>/
    functions/fs/contracts.json        ~ describe services/
    functions/service/contracts.json   ~ inspect reports resources and skills availability
  apps/shared/Runtime/Agent/ModelGuidance.generated.swift  ~ regenerated
```

## Compatibility

```diff
  ox.service.inspect     + optional fields for resources and skills availability
  ox.service.invoke      unchanged
  ox.fs                  + read-only services/ mount
  on-device storage      unchanged
```

## Verification

- [ ] Reproduce current behavior with an MCP service that advertises resources and skills.
- [ ] `ls`, `find`, `stat`, `read`, `grep`, `attach` on text, blob, multi-part, template-instance and parent-resource URIs.
- [ ] Paged read of a large resource, including content that changes between pages.
- [ ] Skill digest and size mismatch; untrusted skill activation does not change permissions.
- [ ] Root searches skip `services/`; writes are rejected.
- [ ] Signed-out, unreachable and slow servers return errors, not empty results.
- [ ] `tools/list_changed` updates the catalog without reattaching.
- [ ] Build iOS and macOS targets; check structured logs for list/read outcomes without logging content or URIs with secrets.
