# MapLibre binary installer

This dependency-free replacement for `@acalcutt/node-pre-gyp` installs only
MapLibre's prebuilt `mbgl.node`. Upstream node-pre-gyp brings in vulnerable `tar`;
tar 8 returns a Promise where node-pre-gyp expects a stream. The root override
removes that chain without audit exceptions or changing Node 20.

The CLI supports only `install`, including MapLibre's fallback flag. It uses
HTTPS with an explicit redirect allowlist, a 120-second deadline, a 64 MiB limit,
and pinned release SHA-256 digests. System `tar` extracts in a fresh temporary
directory; only one regular `mbgl.node` is copied into the package. Traversal
paths, links and unsafe extended archive fields are refused before extraction.
PAX metadata and its path overrides are validated before extraction. Global PAX
headers and GNU extensions are refused.
`mbgl.node.sha256` records the installed binary hash for idempotent reruns.
MapLibre loads its binary directly at runtime and does not use this installer.

When upgrading MapLibre, obtain the supported release assets' `digest` values
from the GitHub release API. Verify the release version and exact asset names,
then add the SHA-256 values to `DIGESTS` in `install.cjs`, keyed by
`<version>/<asset name>`. Never discover or accept pins automatically at install
time. A version bump fails loudly until verified digests are added. Run the
offline tests, regenerate the lockfile, check a clean production audit, and prove
installation and native loading on Linux/Node 20. Linux must have system `tar`.
The current pins cover all 18 supplied MapLibre 6.4.1 assets.

Remove this package, the root override and Docker vendor copy when a node-pre-gyp
release supports tar 8 and passes the clean audit and Linux install proofs.