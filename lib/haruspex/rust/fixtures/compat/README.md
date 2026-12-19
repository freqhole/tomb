# compatibility replay corpus

`current-snapshot/` freezes a small selection of the repository's existing
fixtures as they stood when this corpus was created. each case records its
source. these are test vectors, not captured traffic or a published release;
the directory name does not assert release provenance. do not edit the
snapshot to make a regression pass. add a new snapshot when intentionally
changing the contract.

`release-v0.3.32/` contains the `gossip-digest` fixture copied from the local
`v0.3.32` tag (`174d6f72b1cacc40d1b570fac9d2b840ccf2e0d3`), where
`@freqhole/haruspex` is version `0.3.32`. its `sourceSha256` is the hash of
the exact tagged fixture bytes; verify it locally with:

```sh
git show v0.3.32:lib/haruspex/rust/fixtures/protocol/gossip-digest.json | shasum -a 256
```

the copied input is authentic evidence of a protocol fixture present in that
tagged source, not captured release traffic or a separately built/published
binary. the expected rewrites characterize the current Rust and TypeScript
decoders against that one old fixture.

`future/` contains synthetic drift and malformed-data cases, mostly copied
from the existing drift fixtures. known wire fields are compared exactly,
including the documented Rust/TypeScript difference in empty digest arrays.
unknown wire fields may be dropped; friend-edge extra fields and namespaces
must survive a rewrite. invalid data and unknown authorization values must
not become accepted.

this corpus is deliberately partial. it does not include recorded traffic,
all record or wire types, a release snapshot script, or a mixed-version
transport test. the single tagged fixture does not establish a support window,
a complete prior-release snapshot, or mixed-version interoperability.
