# FIPS-validated cryptography (F14)

**Why this matters.** NIST SP 800-171 requirement 3.13.11 calls for FIPS-validated cryptography when cryptography protects the confidentiality of CUI, and CMMC Level 2 assessors check it. AEGIS-T2A does **not** claim to be "FIPS compliant" or "FIPS validated". It can *run on* a FIPS 140-3 validated module, as described below. Whether a deployment meets 3.13.11 depends on how that deployment is built and operated.

## Decision

| Profile | `AEGIS_SIGNING_ALGORITHM` | Use when |
|---|---|---|
| Ed25519 (default, D2) | `ed25519` | Non-FIPS deployments, and FIPS deployments using **OpenSSL FIPS Provider 3.5.9** (CMVP #5586) |
| ECDSA P-256 / SHA-256 | `ecdsa-p256` | FIPS deployments that must use an older validated provider, such as **3.1.2** (CMVP #4985), where Ed25519 is not approved |

Set `AEGIS_FIPS_MODE=true` to require FIPS mode. At startup, before any other cryptography, the app:

1. calls `crypto.setFips(true)` and requires `crypto.getFips() === 1`;
2. runs known-answer tests: SHA-256 (FIPS 180 "abc" example) and HMAC-SHA-256 (RFC 4231 test case 1);
3. generates a key pair in the configured profile, signs, verifies, and checks that a tampered message fails;
4. requires that MD5 is **refused**, which proves a restricting FIPS provider is actually active.

If any check fails, startup stops with the failed checks listed (`src/core/fips.ts`, `CryptoProfileError`).

**Why step 4 exists:** with no FIPS provider installed, Node's bundled OpenSSL still accepts `setFips(true)` and reports `getFips() === 1`, and then every algorithm fails, SHA-256 included. Measured on Node 22.23.5 (bundled OpenSSL 3.5.9) on 2026-12-19. `getFips()` alone is not evidence of FIPS mode.

## Sources (read 2026-12-19)

| Fact | Source |
|---|---|
| OpenSSL FIPS Provider **3.5.9**, FIPS 140-3, Overall Level 1, **Active**, sunset **11/12/2031**, caveat "When operated in approved mode" | CMVP certificate [#5586](https://csrc.nist.gov/projects/cryptographic-module-validation-program/certificate/5586) |
| In #5586, **EDDSA KeyGen, KeyVer, SigGen and SigVer for ED-25519 and ED-448 are in Table 5, "Approved Algorithms"** (FIPS 186-5, CAVP cert A9077), and EdDSA is absent from Table 9 ("Non-Approved, Not Allowed Algorithms") and from §4.4 "Non-Approved Services" | [#5586 Security Policy](https://csrc.nist.gov/CSRC/media/projects/cryptographic-module-validation-program/documents/security-policies/140sp5586.pdf) (PDF sha256 `b8df18d0abf8d27ffe39b0cb70ce032a2377ad9c659f6d8898118f5ef76414bc`) |
| ECDSA KeyGen, SigGen and SigVer on P-256 are approved in #5586 (FIPS 186-5, A9077) | same, Table 5 |
| Installation: build the published `openssl-3.5.9.tar.gz` with `./Configure enable-fips`, then `make install_fips` | same, §11.1 "Installation, Initialization, and Startup Procedures" |
| OpenSSL FIPS Provider **3.1.2**, FIPS 140-3, Active, sunset 3/10/2030; **Ed25519 is in Table 8, "Non-Approved, Not Allowed Algorithms"** | CMVP certificate [#4985](https://csrc.nist.gov/projects/cryptographic-module-validation-program/certificate/4985) and its [Security Policy](https://csrc.nist.gov/CSRC/media/projects/cryptographic-module-validation-program/documents/security-policies/140sp4985.pdf) |
| Node.js loads an OpenSSL 3 FIPS provider through an OpenSSL config (`OPENSSL_CONF`) and `OPENSSL_MODULES`; FIPS mode is enabled with `--enable-fips`, `--force-fips`, `crypto.setFips(true)` or `default_properties = fips=yes` | [Node.js v22 docs, "FIPS mode"](https://nodejs.org/docs/latest-v22.x/api/crypto.html#fips-mode) |
| OpenSSL 3.5.9 source tarball sha256 `603f5602e2eef00d77fbd429d34dcd5822bb301757a1bc9cdb24c670f1eb859a` | the `.sha256` file published with the release, which matched the downloaded tarball |

Re-check the certificate status before relying on it: certificates move to the historical list, and caveats change.

## Building and enabling the provider

```sh
scripts/build-fips-provider.sh /opt/openssl-fips            # or pass a pre-downloaded tarball for offline builds
export OPENSSL_CONF=/opt/openssl-fips/ssl/nodejs-fips.cnf   # printed by the script
export OPENSSL_MODULES=/opt/openssl-fips/lib64/ossl-modules # printed by the script
export AEGIS_FIPS_MODE=true
export AEGIS_SIGNING_ALGORITHM=ed25519                      # or ecdsa-p256 with an older provider
```

The script verifies the pinned tarball hash, builds as §11.1 of the Security Policy describes, and writes `nodejs-fips.cnf`. That config loads only the `fips` provider plus the `base` provider (encoders and decoders, no algorithms) and sets `default_properties = fips=yes`, so a non-approved algorithm cannot be picked up silently from the default provider.

## What was verified (2026-12-19, measured)

Environment: Node 22.23.5 (bundled OpenSSL 3.5.9), Linux x86-64, OpenSSL FIPS Provider 3.5.9 built from the verified tarball as above.

- `tests/core/fips.test.ts` against the real provider: **both profiles pass all five checks** (`fips-enabled`, `sha256-kat`, `hmac-sha256-kat`, `<profile>-sign-verify`, `md5-refused`).
- The full application starts with `AEGIS_FIPS_MODE=true` and the provider configured: crypto profile verified, all components initialized, server listening, no errors.
- With `AEGIS_FIPS_MODE=true` and **no** provider, the application refuses to start (exit 1) and lists the failed self-tests.
- `scripts/build-fips-provider.sh`, run end to end on a clean prefix, verified the tarball hash, built and installed the provider, and printed `OPENSSL_CONF`/`OPENSSL_MODULES`; the 8 FIPS tests passed against that build.
- The CI job `fips` (in `.github/workflows/ci.yml`) repeats the provider build, cached by script hash, and the provider-backed tests on every pull request and push to `main`. It fails if any of those tests is skipped. It uses the latest Node 22.x, whose bundled OpenSSL may differ from 3.5.9; the provider is loaded through OpenSSL's stable provider interface either way, and the self-tests still run at startup. (Added with this change; no CI run of it is recorded here yet.)

**Limits of this verification:** the build host and the CI runner are not among the "Tested Operational Environments" in Table 3 of the Security Policy. These runs show functional integration, not a validated configuration. A production FIPS deployment must use the module in an environment the validation covers, or follow CMVP's operational-environment porting rules. That is a deployment and assessor question, not something the code can decide.

## Known non-FIPS crypto in the codebase

- `src/core/crypto.ts` `sign()` was HMAC-SHA-256 with a process key: approved, but not a digital signature. Since F6 it signs with the keystore's Ed25519 or ECDSA P-256 key (`src/core/keystore.ts`); private keys and the data key are wrapped with AES-256-GCM under the KEK. All of these are approved in #5586. With the provider configured, the server started in FIPS mode with a persisted keystore for each algorithm.
- `src/governance/policy/PolicyEngine.ts` used MD5 for decision-cache keys. Changed to SHA-256 in F14, because MD5 is refused in FIPS mode.
