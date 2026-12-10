# Tangem Gacha Vault

Solana program for the Day 1 Tangem Collectibles integration with Collector
Crypt (CC). Each owner has a PDA vault with a USDC balance. A session key on
the phone pays for packs within owner-set limits; the owner authorizes
withdrawals and session-key rotation. Prizes and turbo proceeds go directly
to the owner's wallet.

## Production mainnet

The production program is `5Lye9HdqHFKPPY2PiusFJ5VTmRFZMWfgCzPyLNsCLQYM`. Its Config PDA is
`6STu8DStzoyguXDDrHv33X4Sip1MhtKdXe85jnu2XvEJ`. Squads vault `Giv5D4LRpCtBCyiK2R9LuC562Vj9N3frPTRYir65UxXX`
holds both the upgrade authority and Config admin. The verified threshold is 2 of 2.
Use the [production IDL](idl/tangem_gacha_vault.json) and
[deployment manifest](deployments/production.json) for client integration.

The [deployment](https://explorer.solana.com/tx/4MmSxeDt2YcHZT4f6LPYGzsnm1ToKy4P8d6h1KP8SWNZyEMva4jZZASTwMkUf99V6afv6SPTJwke5RKGTLshTp4m) and
[initialization and authority transfer](https://explorer.solana.com/tx/4dGU1Ta1cC2gC5ieXcJAb3tbGUPHom7KZmYBsBojfeXZ5ST1Z8MmGmiJK7MnAg3MCENcDoKdVL1wRr52XP6Jm3Yc)
finalized on December 10, 2026. At slot 479,804,527, the deployed bytes matched the
tested release. Purchases were enabled with a fee range of 100 to 500 basis points.

## Interface compatibility

The production source is based on audit merge `9c688a7` with its own program ID.
The program exposes eight instructions, seven events and 15 errors. Config uses
174 bytes and Vault uses 137 bytes. The November integration program has its own
address and historical manifest in `deployments/mainnet.json`.

The seven deployed instructions retain their arguments, account order and
flags. `update_vault(session_key, per_spin_cap, daily_cap)` keeps its three
optional arguments; `initialize_config` and `update_config` require no
additional treasury accounts. Both 32-byte reserved fields remain unused.

The I-3 treasury checks and I-4 update sequencing were withdrawn to preserve
that interface. Admins must validate recipient token accounts before setting
them. A still-valid, previously signed owner update can overwrite a later
update if submitted after it; the program does not enforce update ordering.

`VaultUpdated` adds an event; the six prior event schemas stay unchanged.
`recover_nested` adds an instruction with a fixed recovery destination.
Neither change creates a general closure or arbitrary PDA-signing path.
The production IDL includes both additions.

## Historical integration deployments

The deployment evidence below is from **2026-11-06**, before the audit
candidate. [PR #4](https://github.com/tangem-developments/tangem-collector-crypt-contracts/pull/4)
merged into `main` on 2026-11-10; [PR #5](https://github.com/tangem-developments/tangem-collector-crypt-contracts/pull/5)
merged into its `fix/retain-sponsored-rent` base the same day. The old
seven-instruction devnet release is available at commit `7c2cf70`, and the
mainnet release at `8af87fb`. This record predates the December audit release.

The same seven-instruction program is also deployed on **mainnet**, under
the separate identity
[`AQEdKVxXZ8UCVP9WNEoiVgnCMpDy5JcQgbSnvVU5sbLk`](https://explorer.solana.com/address/AQEdKVxXZ8UCVP9WNEoiVgnCMpDy5JcQgbSnvVU5sbLk).
Config initialization is finalized. This is the agreed temporary deployment
for mainnet integration tests; external audit completion is not recorded.
Use the [mainnet source and IDL](https://github.com/tangem-developments/tangem-collector-crypt-contracts/tree/8af87fbde9fb4b3690a65cf71e911f153e40c39f)
for that environment and PR #4's IDL for devnet. The IDL's `address` and
`initialize_config` program account must match the selected environment.
See [Mainnet deployment](#mainnet-deployment) for its settings and evidence.

The historical **seven-instruction Day 1 program** was upgraded on
**devnet on 2026-11-06** at the existing address
[`FKWs2cd5E9Fi8t2Gqbq6SkgekL4MJwZgkRMrGFcPGVvt`](https://explorer.solana.com/address/FKWs2cd5E9Fi8t2Gqbq6SkgekL4MJwZgkRMrGFcPGVvt?cluster=devnet).
The [upgrade transaction](https://explorer.solana.com/tx/3mE8cCj1x49KfG68UhkgA86RtqyvBdHQcbcMpBayiCUJUhMEKTgM3aaWC8jL3V7LZrb5yXNkpx9FtUp2uVZB9VKc?cluster=devnet)
is finalized at slot `519103327`. It removes `close_vault` and
`close_token_account` so the owner cannot reclaim sponsored rent by closing
the vault or its standard ATA. Config/Vault layouts and the remaining
instruction ABIs are unchanged from the preceding nine-instruction release;
no account recreation or balance migration was needed.

The deployed sBPF v3 executable matches the reviewed 350,104-byte artifact:
SHA-256 `db531d08f160eb35f2a609334af1719dc8733a65cf5436e31f6c3a09b3c5da97`.
ProgramData is `Fqm28fSfaeCj6zPVjGBGdJq5kEiqz56HNnH4Bmq7fhg3`, with
400,000 bytes allocated for code and a verified 49,896-byte zero-filled tail.
At the recorded check, upgrade authority was the shared devnet/mainnet signer
`CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31`; the deployment buffer is
closed. The Config and all three existing vaults with their canonical ATAs
retained their exact data and lamport balances across the upgrade checks.
The separate mainnet deployment below uses its own binary, IDL and PDAs.

Post-upgrade RPC simulations rejected both removed instructions with error
101, accepted `update_vault`, `withdraw_token` and `purchase_pack`, and
rejected a SOL withdrawal below the vault's rent floor with error 6017.
Signature verification was disabled for these simulations; no user
transaction was submitted. This was not a new live CC/card/Gasless e2e run.
Upgrade evidence is recorded locally in
`target/retain-rent/deployment/verified.json`, read slot `519103631`.
An additional read-only check on 2026-11-06 at slot `519280929` confirmed
the same executable, upgrade authority and Config settings, with no network
writes (`scripts/devnet/initialize_config.js --check`).

The preceding nine-instruction release was deployed on 2026-11-02 at slot
`517670608`; its artifact and live CC smoke remain historical evidence below.

The existing Config was preserved and read back successfully after the upgrade:

| Parameter | Verified value |
|---|---|
| Config PDA | `2jrR9vtzhxYiuxB5aTKWQvgH8FVp3xcC9EinhMGwbsZt` |
| Admin | `CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31` |
| CC dev-USDC mint | `Gh9ZwEmdLJ8DscKNTkTqPbNwLNNBjuSzaG9Vp2KGtKJr` (legacy SPL, 6 decimals) |
| CC treasury token account | `9ZSgA3PMjeAU8K6CWzgJ8oDnhZwwSgHZu6KP3X95t7Jq` |
| Fee treasury token account | `9qsWLjBgicHNncaM1qtLb4jqj4a4NixMwvNXNmsqQyV9` (test admin's ATA) |
| Fee corridor / pause | 100–500 bps / `false` |

These are devnet test values, including the shared admin/sponsor/fee wallet.
The [initialization transaction](https://explorer.solana.com/tx/5Vu2oXojsH4VRgNQQpKcPn9N1vjLUoKEv5vdWUNZutR9xpsCoCS3dv2LpNQZJuefXF9RGfHpChr3eGYcyTixydU?cluster=devnet)
and decoded state are recorded locally in
`target/verification/day1-config/config.confirmed.json`.

The full custody implementation is preserved at Git tag **`custody-full`**
(commit `a00e8c8`). The existing devnet program
`29agFEruMu2jedVwnDgKPuq7ejmTiB7sEqzdhufQQS9u` remains that full release,
last recorded at slot `499213881`. It has not been upgraded to this tree.
Use the archived IDL for that program, not this tree's IDL.

Historical deployment evidence is recorded locally in
`target/verification/day1-devnet-deployment.json`. A historical smoke of the
nine-instruction release completed
sponsored onboarding → 55 dev-USDC funding → `pokemon_50` purchase → Core
prize delivery to owner → withdrawal and account closure. The
[purchase](https://explorer.solana.com/tx/5b7UBj4UkzVeDbsumTR51LksRNDkaaEHNuUMAYdWA2rS4mmDX2XRN46TgLgG2YJ4gjoN8aPvn8tEcFBiS226Bpha?cluster=devnet)
paid 50 dev-USDC principal plus a 0.5 dev-USDC fee at slot `518023881`.
CC delivered [the Core prize](https://explorer.solana.com/address/GZFPHF4B5n3AK5QDpxKVVgnpemmHRMsiZ7U47A5UgTt6?cluster=devnet)
to the owner. The [cleanup](https://explorer.solana.com/tx/2xba458XJjRG55yQyzxaLVZReRS4328ZSWnfJdGqUHr44mDAsA7qDWbF2pQSUjxvqbJfj9D3iZHAxyvmHEJEzoJX?cluster=devnet)
returned the remaining 4.5 dev-USDC to the sponsor and 2,834,640 rent
lamports to the owner, closing both vault and ATA. The journal is
`target/verification/day1-smoke.json`.

Owner, session and sponsor were distinct software keys; owner/session held
zero SOL through purchase and prize delivery. The sponsor paid transaction
fees and onboarding rent. A separate purchase simulation used 26,903 CU
and left live state unchanged. This run did not exercise a Tangem card,
the mobile app, the central Gasless service, turbo or buyback. Mainnet
integration testing, external audit and public product launch remain
separate milestones.

## Scope and roles

```text
owner (Tangem card) ── owns ──► vault PDA ["vault", owner]
                                  └── canonical USDC ATA
session key (phone) ── purchase_pack ──► CC treasury + Tangem fee treasury
CC delivery ─────────────────────────► owner wallet
```

| Instruction | Required signer(s) | Purpose |
|---|---|---|
| `initialize_config` | upgrade authority, initially also admin | Set the mint, two treasury accounts and fee corridor |
| `update_config` | admin | Change admin, treasuries, fee corridor or purchase pause |
| `init_vault` | owner and payer (may be the same key) | Create vault state and set session key/caps |
| `update_vault` | owner | Rotate the session key and/or change caps |
| `purchase_pack` | session key | Pay pack price and fee atomically |
| `withdraw_token` | owner | Transfer supported tokens from a vault-owned token account |
| `withdraw_sol` | owner | Withdraw vault lamports above its rent-exempt balance |
| `recover_nested` (audit candidate) | owner | Recover same-mint legacy SPL tokens from a nested ATA into the vault ATA |

A transaction also needs a fee payer. It may be a backend sponsor distinct
from both user keys. `init_vault` has a separate rent payer account, so
sponsored onboarding does not require SOL in the owner's wallet. The program
does not provide, fund or operate that sponsor.

There is no deposit instruction: fund the vault's canonical USDC ATA with a
normal token transfer. `init_vault` does not create that ATA; the client can
add its idempotent creation to the onboarding transaction.

The product uses a USDC balance, but `withdraw_token` is intentionally a
generic owner-authorized token operation. It does not read Config or enforce
its USDC mint. The candidate resolves Token-2022 transfer-hook accounts from
`remaining_accounts`; callers must supply the hook program, validation account
and required extra accounts. A hook that rejects a transfer, frozen tokens,
or other unsupported extensions remain subject to the mint's restrictions. There are no Metaplex Core/pNFT transfer, delegation, buyback or redemption instructions.
An unsolicited Core asset or frozen pNFT sent to the vault has **no recovery
path in this program**. CC must deliver prizes to the owner wallet.

## Pack purchase and reconciliation

The backend requests `generatePack` with all recipient fields explicit:
`playerAddress = owner`, `altPlayerAddress = owner`, and, for turbo,
`altFundsRecipient = owner`. The session key is not the user's stable CC
identity. The CC API key stays on the backend.

The response's `memo` is a bare join key, such as `<slug>-<uuid>`. Obtain the
pack price from CC's authoritative response/transaction, then build a new
transaction with a top-level SPL Memo and
`purchase_pack(amount, fee_amount, memo)`. Both memo locations use the exact
same `join_key + ":open"`. The returned standard CC payment transaction is
not the vault payment transaction.

`purchase_pack` transfers `amount` to `config.gacha_usdc_account` and
`fee_amount` to `config.fee_usdc_account`, using the vault PDA as authority.
It checks the canonical source ATA, treasury addresses and mints, session
signature, pause, memo length (1–256 UTF-8 bytes), fee corridor and caps. Both
transfers and the cap update are atomic. A zero fee skips its transfer, but
the fee account must still exist and pass validation.

The eight accounts, in order, are `config`, `vault` (w), `session_key` (s),
`usdc_mint`, `vault_usdc` (w), `gacha_usdc` (w), `fee_usdc` (w),
`token_program`. Submit the custom payment through RPC, then continue CC's
`openPack`/status flow with the bare join key. CC must recognize inner token
transfers; the previous deployment's devnet integration demonstrated this,
and the nine-instruction Day 1 devnet smoke reconfirmed payment recognition
and Core prize delivery to owner.

The program neither validates CC's pack price nor binds a memo to a prize
recipient. It also does not check that the top-level Memo exists or matches
the argument, and does not deduplicate a memo. The backend must store issued
join keys, prices, rates, expected owner and transaction signatures; compare
the actual memo and transfers; and confirm prize/turbo delivery to owner.

If submission is uncertain, establish the outcome before rebuilding a
payment. Resubmitting the **same signed transaction** is different from
signing a new transaction with the same memo: the latter can pay twice.
An `openPack` timeout is never a reason to pay again.

### Fees and spending limits

All amounts are integer base units; USDC has six decimal places. The backend
calculates `fee_amount = floor(amount * machine_rate_bps / 10_000)`.
The program enforces:

```text
0 <= min_fee_bps <= max_fee_bps <= 1000
floor(amount * min_fee_bps / 10_000) <= fee_amount
fee_amount * 10_000 <= amount * max_fee_bps
fee_amount * 10_000 <= amount * 1000
```

Multiplication uses `u128`. The maximum is equivalent to a floor-rounded
upper bound, including for small amounts. The exact per-machine rate is an
off-chain agreement: a custom client may choose any fee inside the corridor.
Reconcile the fee in the successful purchase instruction and its actual inner
transfers against the rate recorded when issuing the memo. Log events are hints,
not the authoritative payment record: earlier instructions can exhaust the log
budget without preventing the purchase. Index the transaction independently of
its event, alert on missing/truncated logs, and account for each invocation.
Config monitoring likewise uses successful instructions and state observations.

Both `per_spin_cap` and `daily_cap` include `amount + fee_amount`.
`0 < per_spin_cap <= daily_cap` is required on vault creation and every cap
update. The daily counter resets lazily on the next purchase after the UTC
date changes. UI remaining budget is:

```text
today = floor(unix_timestamp / 86400)
remaining = day_index == today ? max(0, daily_cap - spent_today) : daily_cap
```

The limiter uses UTC calendar days, so a sliding 24-hour interval can span
two budgets. There is one session key, no expiry and no multi-device session
list. The owner can change caps and withdraw funds; caps bound the session
key, not the owner. This build provides no close/recreate path to reset state.

## Account layouts

Sizes and offsets include the eight-byte Anchor discriminator. Both layouts
are fixed-width. Both 32-byte `_reserved` fields are initialized to zero and
remain unused; updates preserve them.

| Config offset | Field | Type |
|---|---|---|
| 0 | discriminator | `[u8; 8]` |
| 8 | `admin` | `Pubkey` |
| 40 | `usdc_mint` | `Pubkey` |
| 72 | `gacha_usdc_account` | `Pubkey` |
| 104 | `fee_usdc_account` | `Pubkey` |
| 136 | `min_fee_bps` | `u16` |
| 138 | `max_fee_bps` | `u16` |
| 140 | `paused` | `bool` |
| 141 | `bump` | `u8` |
| 142 | `_reserved` | `[u8; 32]` |

Config is **174 bytes**. Its mint is set once at initialization and must be
owned by legacy SPL Token. No instruction changes the mint or closes Config.

| Vault offset | Field | Type |
|---|---|---|
| 0 | discriminator | `[u8; 8]` |
| 8 | `owner` | `Pubkey` |
| 40 | `session_key` | `Pubkey` |
| 72 | `per_spin_cap` | `u64` |
| 80 | `daily_cap` | `u64` |
| 88 | `spent_today` | `u64` |
| 96 | `day_index` | `i64` |
| 104 | `bump` | `u8` |
| 105 | `_reserved` | `[u8; 32]` |

Vault is **137 bytes**. The old variable-length buyback slots are absent.
Offsets 105..137 remain reserved. No migration or new management counter
is required for existing vaults.

## Compatibility and deployment identities

| Historical transition | Full custody release (`custody-full`) | Deployed Day 1 (2026-11-06) |
|---|---|---|
| Program | Existing devnet `29agFEru…`, unchanged | Devnet `FKWs2cd5…`, slot `519103327`; mainnet `AQEdKVxX…`, slot `466146211` |
| Instructions | 18 | 7 |
| Five retained user instructions | Vault creation/update, purchase and generic owner withdrawals | Same names, discriminators, arguments and account order/flags; different program/PDA addresses from custody |
| `initialize_config` | Gacha wallet, two treasuries, corridor, delegation flag | Two treasuries and corridor only; same discriminator and account list |
| `update_config` | Eight optional arguments | Six: admin, two treasuries, min, max, paused; same discriminator and account list |
| Config | 176 B, custody fields | 174 B, new field order and 32 B reserve |
| Vault | 179 B allocation, optional buyback fields | 137 B fixed layout and 32 B reserve |
| `ConfigUpdated` | Custody fields included | Six fields; same event discriminator, new payload |
| Other retained events | User lifecycle/purchase/withdrawal events | Unchanged payloads |
| Error numbers | Includes custody and migration errors | 15 entries retain their numbers; 6015/6016 are reserved historical closure errors |
| Migration | `migrate_config` for the old fee-corridor upgrade | No migration instruction; initialize new accounts under the new id |

Removed instructions: `approve_buyback`, `revoke_buyback`,
`clear_buyback_slot`, `buyback_pnft`, `buyback_core`, `withdraw_pnft`,
`withdraw_core`, `sweep_prize_ata`, `migrate_config`, `close_token_account`,
`close_vault`. The two closure instructions and their events are removed in
the 2026-11-06 deployed release; the other removals were part of the first Day 1 release.

**Do not upgrade the old custody program in place with this build.** Its
accounts and active assets require the archived implementation. A new
program id derives new Config/Vault addresses and new vault ATAs; balances
and settings do not move automatically. Existing users can use the old
owner-authorized paths to withdraw, then onboard and fund the new vault.
An unsolicited NFT is not made recoverable by recreating a Day 1 vault.

Account/event discriminators alone do not identify the schema: struct and
event names were retained. Decode using the program id and the matching
release IDL. In particular, this 174-byte Config is not the older 174-byte
pre-corridor Config. For future upgrades at the same id, preserve the stored
layout and client ABI or design and test an explicit migration first.

## Owner operations and retained rent

Owner withdrawals and session rotation do not read Config and remain usable
during a purchase pause. A token withdrawal needs an existing destination
token account of the same mint; source and destination must differ. A SOL
withdrawal must leave the vault's rent-exempt minimum and cannot target the
vault itself. If the SOL recipient is a new wallet with zero lamports, the
recipient's resulting balance must cover its own rent-exempt minimum (query
`getMinimumBalanceForRentExemption(0)` for a plain wallet). Smaller amounts
can go to an already rent-exempt recipient. Sponsoring the network fee does
not satisfy this separate recipient balance requirement; the runtime rejects
an underfunded recipient and rolls back instruction effects. A failed
transaction that reaches execution can still incur its network fee.

Neither vault state nor its canonical ATA can be closed through this build.
The separate `recover_nested` path closes only the mistaken nested ATA,
returning its tokens to the canonical ATA and its rent to the vault. Returned
nested rent becomes excess vault SOL; sponsors must not fund arbitrary nested
ATA creation. Ordinary vault token-account closure remains unavailable. The owner cannot sign directly for the vault PDA to close its
standard ATA through the Token Program. There is no vault/canonical-ATA
closure refund to owner or Tangem; nested recovery returns only the nested
account's rent as described above.
`withdraw_sol` only transfers SOL above the vault state's rent floor, not
lamports held in a token account. The floor is the **current** network rent
minimum, not a recorded original contribution: overfunding or a later
decrease in the rent minimum can leave excess SOL withdrawable by the owner.
The vault still cannot be closed or reinitialized. Recovering the remaining
rent or refunding the sponsor requires a separate program change.

To stop using a vault, stop issuing purchases, reconcile pending payments,
and withdraw supported token balances and any excess vault SOL. The vault
and its canonical ATA remain allocated, with session/caps state preserved.
Late arrivals can still be withdrawn through the supported owner paths.
Unsupported NFTs still have no recovery path.

The retained-rent guarantee concerns vault state and its canonical ATA.
An arbitrary token account transferred into PDA ownership can retain an
external close authority; that authority may still close that account under
Token Program rules. Such accounts are outside the sponsored ATA policy.

This restriction does not apply to the owner's personal ATA. Its owner can
close it directly through the Token Program. If the service sponsors personal
ATAs, it needs a separate funding policy, including durable eligibility and
repeat-funding limits checked before signing. Removing vault closure also
does not prevent spending sponsor funds on many different owner addresses.

## Trust and operational controls

- A stolen session key can purchase within caps. Since recipient binding is
  off-chain, this can represent theft through attacker-chosen memos, not
  merely unwanted spending. Memo issuance, payment reconciliation and
  delivery monitoring are required parts of the integration.
- The owner is the root user authority. If both owner and session keys live
  on one compromised phone, the cold-key separation no longer applies.
- Admin can redirect future purchase and fee payments by changing the two
  treasury accounts. Account mint checks cannot prove the recipient is CC
  or Tangem. Admin handover is one-step; an incorrect key can strand config
  management. The admin cannot directly withdraw a vault's current balance.
- Upgrade authority controls program behavior, including PDA signing. Record
  the concrete admin/upgrade signers and governance for each deployment.
  The earlier mainnet plan used multisig admin and Squads 2/2 upgrade
  authority (Tangem + CC); it is not configured merely by building this code.
- `paused` stops purchases only. A session-key incident can be addressed by
  owner rotation; an unexpected config change requires reconciliation of
  the affected payments.

Prizes live on owner wallets. An optional owner-wallet CC buyback uses CC's
own transaction and the owner's signature, without a vault instruction.
Shipping/redemption is also a separate owner-wallet integration. Asset
standards, signing size/version support and CC eligibility must be checked
for those flows. Do not hard-code a 72-hour window: an October devnet probe
returned a different expiry. CC's collection-level control of Core assets
remains independent of this vault.

## Build and verification

Use the versions pinned in `Anchor.toml`, Cargo manifests/lockfile and the
JavaScript lockfile. Avoid a blanket dependency update: the existing Anchor,
Solana and LiteSVM versions must remain mutually compatible. Metaplex
fixtures and NFT-specific dependencies are not part of the Day 1 build.

The deployment program keypairs are private and untracked. Devnet uses
`keys/tangem_gacha_vault-day1-keypair.json`; mainnet uses the separate
`keys/tangem_gacha_vault-mainnet-keypair.json`. Check the source and IDL
identity in the selected branch before building. Local tests can preload
the executable at genesis and do not require either deployment's private
program key. Use a separate local-test payer.

An external clone needs no maintainer key. To use its own local identity,
generate a program keypair in the ignored build directory (do not overwrite
an existing keypair):

```bash
mkdir -p target/deploy
solana-keygen new --no-bip39-passphrase --silent \
  --outfile target/deploy/tangem_gacha_vault-keypair.json
solana-keygen pubkey target/deploy/tangem_gacha_vault-keypair.json
```

Use that public key in `declare_id!` in `programs/tangem-gacha-vault/src/lib.rs`,
both `[programs.localnet]` and `[[test.genesis]].address` in `Anchor.toml`,
and document that local identity separately in this README (and the private
`INTEGRATION.md`, if present). Keep the recorded devnet identities, slots and
hashes unchanged: changing the program id produces a different binary and
new PDAs. The generated local identity is not a deployed Tangem program;
the pinned devnet operational scripts below still target the existing
Tangem devnet deployment. Configure
`[provider].wallet` in `Anchor.toml` to an available local-test payer keypair.

Then run the build and checks below. The build regenerates the local IDL and
TypeScript types; copying the generated IDL updates its published address.
No test constants or archived ABI snapshots need changing for a new identity.

```bash
# In a clean build checkout; preserve existing deployed artifacts separately.
yarn install
mkdir -p target
set -o pipefail
anchor build 2>&1 | tee target/day1-build.log
python3 scripts/check_build.py --log target/day1-build.log --expect-sbpf 0
cp target/idl/tangem_gacha_vault.json idl/tangem_gacha_vault.json
cargo test -p tangem-gacha-vault
yarn tsc --noEmit
python3 scripts/verify_interface.py
```

`cargo test` loads the previously compiled SBF binary and does not rebuild
it. The shared test helper checks freshness; `VAULT_SBF_PATH` can select an
alternative binary for the Rust integration suites. `check_build.py` checks
the complete build log and ELF metadata, including stack warnings; use
`--binary <path>` when checking an artifact outside the default
`target/deploy/tangem_gacha_vault.so` location.

`verify_interface.py` checks the local IDL, schema, error numbers and retained
user ABI against `tests/abi/purchase_pack_release.json`, the committed
interface snapshot from `custody-full` commit `a00e8c8`. It also checks the
exact Config/Vault wire layouts and fixed admin ABI against
`tests/abi/day1_state_and_admin.json` from deployed Day 1 commit `46c28d9`.
The candidate additionally pins the `recover_nested` account list and
`VaultUpdated` event. All seven retained instruction ABIs and all 15 error
numbers remain unchanged.
Only the self-address is normalized for a clone using its own local program
identity; historical ABI snapshots are not rewritten to hide changes. The check needs no Git tag lookup or RPC. It also validates the internal integration guide when
that file exists. Binary, generated IDL and committed IDL must correspond to
the same source.

On **2026-12-04**, after withdrawing I-3/I-4, validation passed: 50 TypeScript
tests against the exact v3 executable, 35 Rust tests against v0, 43 offline
operations tests, six mirror tests, five log-reconciliation cases and seven
checks across an actual local loader upgrade from the historical mainnet binary.
The upgrade checks use the old IDL for owner/admin updates, purchases and
withdrawals. Type checking, interface/layout and build checks also passed.
These local upgrade tests ran before the December mainnet release.

The v3 binary is 404,464 B, SHA-256
`cb442cd7db15de10f447e9673bd3a45787f5fffe8dea5aa22c1805f34dd906c2`.
It exceeds the historical mainnet code allocation by 4,464 B; check current
allocation and rent before upgrading. The complete TypeScript suite needs
the hook fixture and v3 runner below; plain `anchor test` does not load it.

**Closure-removal build from 2026-11-05, rechecked and deployed to devnet on 2026-11-06:**

| Artifact | SHA-256 | Execution checks |
|---|---|---|
| sBPF v0, 391,520 B | `ad473dde6de7b1dfedbcc98b8b614a33ff10c9cfc09c02e153371a1c97527f5b` | 33 Rust tests and 25 TypeScript tests passed |
| sBPF v3, 350,104 B | `db531d08f160eb35f2a609334af1719dc8733a65cf5436e31f6c3a09b3c5da97` | 25 TypeScript tests passed on Agave 4.4.0, after verifying the loaded executable |

The **historical devnet release** IDL SHA-256 is
`1fc2f325e1ede4fb9aef09bd163b78c3832f7be0b5d79a8d39576bc4c1ec8fbf`.
It is not the candidate IDL hash.
The 14 offline devnet-script regressions, TypeScript type-check, build guards
and interface/layout checks also passed and were rerun in the post-deployment
review. Rust execution was last checked on 2026-11-05; the 25-test TypeScript
suites ran on 2026-11-06. Those results describe the historical artifacts;
the audit candidate requires its own build and validation. Regressions submit both historical
close instructions with valid owner signatures, verify that rent remains,
reject a direct SPL close by the owner, and exercise independently encoded
pre-upgrade account data. These checks sent no devnet/mainnet transactions.

An additional local loader-upgrade rehearsal used the exact previous devnet
artifact, created/funded accounts and spent from them, then upgraded to the
candidate at the same program id. Config/Vault/ATA bytes and lamports were
unchanged by the upgrade. The old IDL still purchased, updated config/session
and withdrew USDC/excess SOL; spending counters were preserved. Both old close
calls, direct SPL close, close-authority change and vault reinitialization
were rejected. Idempotent ATA creation retained rent. These were localhost
transactions using temporary test keys, not a devnet upgrade. After upgrading,
wait for a confirmed bank beyond the deployment slot before testing the new
code; loader-v3 makes it visible in a subsequent slot.

**Historical nine-instruction v0 build:** Anchor 0.31.1 with Solana CLI
2.2.19 produced a 413,144-byte sBPF v0 artifact (ELF flags 0), SHA-256
`933056097dd850f0ea5cc968967cc5a66d70b8d807022abe798d013eda60313d`.
The build guard, 31 Rust tests (30 integration + one unit), 24 TypeScript
tests, TypeScript type-check and offline interface verification passed.
These are local checks of the preceding nine-instruction Day 1 build. No
transactions were sent to devnet or mainnet as part of them.

**Historical nine-instruction v3 build:** the official Agave 4.4.0
distribution (bundled `cargo-build-sbf` 4.5.0, platform-tools v1.57 / Rust 1.95) produced
`target/deploy-v3/tangem_gacha_vault.so`, 367,392 bytes, ELF flags 3, SHA-256
`6492ac4c8465d0724b8666fde81da1a0542f02f62253e75415208aa7954b4260`.
All 24 TypeScript integration tests passed against that exact binary on
`solana-test-validator` 4.4.0. Before the suite, the local program dump was
matched to the binary prefix and any trailing bytes were checked as zeros.

| Historical artifact | Build toolchain | Execution checks |
|---|---|---|
| sBPF v0, 413,144 B | Anchor 0.31.1, Solana CLI 2.2.19 | 31 Rust tests and 24 TypeScript tests passed |
| sBPF v3, 367,392 B | Anchor dependencies unchanged; Agave 4.4.0 distribution, cargo-build-sbf 4.5.0, platform-tools v1.57 | 24 TypeScript tests passed on validator 4.4.0; pinned LiteSVM cannot load this ELF |

The Rust tests are therefore **v0 runtime coverage**, not v3 execution
coverage. The pinned LiteSVM rejects v3 with `InvalidAccountData`;
`VAULT_SBF_PATH` selects a file but does not add runtime support. No Anchor
upgrade is included. Three TypeScript transaction sends now explicitly use
`preflightCommitment: "confirmed"` to match the provider's blockhash
commitment on the newer validator; this fixes the observed blockhash race
without adding retries.

For a candidate v3 build, use a separate output directory so the historical
artifacts stay intact. The complete v3 suite also requires the local transfer-hook
fixture, built from its source and checked against its own log:

```bash
export PATH="/path/to/agave/bin:$PATH"
mkdir -p target/audit-candidate/deploy-v3 target/audit-candidate/fixtures
set -o pipefail
cargo-build-sbf --manifest-path programs/tangem-gacha-vault/Cargo.toml \
  --arch v3 --tools-version v1.57 --sbf-out-dir target/audit-candidate/deploy-v3 \
  -- --locked 2>&1 | tee target/audit-candidate/build-v3.log
cargo-build-sbf --manifest-path tests/fixtures/audit-transfer-hook/Cargo.toml \
  --arch v3 --tools-version v1.57 --sbf-out-dir target/audit-candidate/fixtures \
  -- --locked 2>&1 | tee target/audit-candidate/hook-build.log

AGAVE_BIN=/path/to/agave/bin \
ANCHOR_WALLET=/path/to/local-only-test-keypair.json \
V3_BUILD_LOG="$PWD/target/audit-candidate/build-v3.log" \
VAULT_SBF_PATH="$PWD/target/audit-candidate/deploy-v3/tangem_gacha_vault.so" \
AUDIT_HOOK_BUILD_LOG="$PWD/target/audit-candidate/hook-build.log" \
AUDIT_HOOK_SBF_PATH="$PWD/target/audit-candidate/fixtures/audit_transfer_hook.so" \
bash scripts/test_v3.sh
```

Generate the matching candidate IDL with the pinned Anchor toolchain before
running the tests. For a cached build, add `--offline` before `-- --locked`.
The runner checks both exact loaded executables on a local validator; required
artifact/log variables cannot silently select an old build. Use a disposable
local-test payer. It does not send devnet/mainnet transactions. Individual
isolated-build results must not be presented as validation of a later
combined binary.

The [historical devnet initializer](scripts/devnet/initialize_config.js) is now
**check-only**, with the original deployed artifact and archived devnet IDL.
The [historical smoke](scripts/devnet/day1_smoke.js) exposes only **`--status`**.
Both operate without loading a signer; smoke status does not rewrite its journal.
Their write phases were retired because the historical sponsor also controlled
mainnet. No new deployment or onboarding is attempted by these commands:

```bash
DEVNET_IDL_PATH=/path/to/archived-devnet-release-idl.json \
node scripts/devnet/initialize_config.js --check
node scripts/devnet/day1_smoke.js --status
node --test scripts/audit/*.test.js scripts/devnet/day1_smoke.test.js
```

Preserve `target/verification` journals and old artifacts; do not delete them to
start another payment. A fresh live test needs a separately reviewed run,
separate devnet credentials and budget. Generic devnet helpers require explicit
`DEVNET_WALLET`, `DEVNET_WALLET_PUBKEY` and a matching `DEVNET_IDL_PATH`; they
reject the retired shared key. `vault_spin.js` uses one key for owner/session
and is not a distinct-role sponsorship smoke.

## November mainnet integration deployment

Deployed on **2026-11-06** for the team's controlled mainnet integration
tests, with the same seven instructions as devnet. The source revision is
`9c6225d28f77e78e39e717cebe8d38d722d50067`; the only contract-source change
from devnet is the program identity and its comment. Instructions, account
layouts and authorization rules are unchanged.

The [deployment](https://explorer.solana.com/tx/4XNTYNbku3DzwASTUxMV7o4GJoQLEsJskNanMJPt2GD8sX71fUq9azmD7YVaRoadqAzPpUfkY5JHdYJTkMJGWeZ1)
finalized at slot `466146211`. The [initialization](https://explorer.solana.com/tx/5o41k5eztUGokXjd4e5nNwxQ8eSqQvyiBvknonXsyZqAhSoZGNLkanCMSBg1XBNVKaP29YthqqLY4XkkSTyjkaJw)
atomically created Tangem's fee ATA and Config, and finalized at slot
`466146657`. Both recipients' native-USDC accounts and all Config fields
were verified from finalized state.

| Parameter | Verified mainnet value |
|---|---|
| Program | `AQEdKVxXZ8UCVP9WNEoiVgnCMpDy5JcQgbSnvVU5sbLk` |
| ProgramData | `F2fgUBDYjnwfi54mG5Ew3TX4UFSr5CKQ37JwthQfWoJ5` |
| Config PDA | `6KYqD3JnqeqGVQfF2f5FrxKKNuKvsb1LS2TFrd25o6C7` |
| Native USDC mint | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v`, legacy SPL, 6 decimals |
| CC wallet | `GachaNgyXTU3zFogQ8Z5jR2BLXs8215X2AtEH18VxJq3` |
| `gacha_usdc_account` | `D9CEogjHA6CpS12F8St9zpSco7pQKJB5uR1RqDsuzQZk` |
| Tangem fee wallet | `DxwnCKZohmE4A4GxkEWhg9mmr4wZcS4ex1hpkx6XW6t8` |
| `fee_usdc_account` | `F8Svzbz9geNzLYEo6dtyEYhXwTkKT6auJcpC4Nx5aGAB` |
| Temporary admin / upgrade authority / deployment payer | `CfzgiAsor8k46oAr1zLybapCbAK44892DYxBJUerNX31` |
| Fee corridor / pause | 100–500 bps (1–5%) / `false` |

The corridor constrains the fee supplied with each purchase; it does not
select a machine's commercial rate. Treasury fields are token accounts,
not the wallets that own them. The maintainer confirmed the Tangem wallet;
CC confirmed its wallet for spins and lists the treasury in its
[official address table](https://docs.collectorcrypt.com/gacha/cc-buyback#addresses).
The native mint is listed in [Circle's registry](https://developers.circle.com/stablecoins/usdc-contract-addresses).

The deployed **350,104-byte sBPF v3** artifact has SHA-256
`559d8685db96352f7aa6e9e09afd66bc3e10cfbec7c5e8435aa18060f7098955`.
Its exact bytes and the 49,896-byte zero tail within the 400,000-byte code
allocation were checked on chain; the deployment buffer is closed.
The [mainnet IDL](https://github.com/tangem-developments/tangem-collector-crypt-contracts/blob/8af87fbde9fb4b3690a65cf71e911f153e40c39f/idl/tangem_gacha_vault.json)
has SHA-256 `3726cd9a1cc44d4f62252d74ffb34597e40d7ecee4e4e30c732cfc5b75f029e0`.
Do not use the devnet IDL's embedded addresses for mainnet.

Before deployment, all **25 TypeScript integration tests** passed against
this exact executable on local Agave 4.4.0. The 13 mainnet initializer tests,
TypeScript compilation and interface/layout checks also passed. The earlier
33 Rust tests cover the devnet build; they were not rerun against this
mainnet artifact. No live mainnet pack purchase, card/mobile or central
Gasless e2e was performed during deployment.

The [mainnet manifest](https://github.com/tangem-developments/tangem-collector-crypt-contracts/blob/8af87fbde9fb4b3690a65cf71e911f153e40c39f/deployments/mainnet.json)
pins the genesis hash, source, executable, IDL and agreed Config values.
The [initializer](https://github.com/tangem-developments/tangem-collector-crypt-contracts/blob/8af87fbde9fb4b3690a65cf71e911f153e40c39f/scripts/mainnet/initialize_config.js)
defaults to read-only checks. Run only from the **archived `8af87fb` release
checkout**, with that release's artifact and IDL present. The audit candidate's
IDL intentionally fails the historical hash pin. These commands do not update
or reinitialize the deployed Config:

```bash
node scripts/mainnet/initialize_config.js --manifest deployments/mainnet.json --check
node --test scripts/mainnet/initialize_config.test.js
```

The completed initialization has a durable signed-transaction journal;
keep it intact. Do not replace its manifest or delete the journal to retry
an uncertain transaction. The devnet scripts remain pinned to devnet and
cannot initialize this deployment by changing only the RPC URL.

Total payer decrease for deployment plus initialization was
**2.038584559 SOL**, including account rent and transaction fees. The payer
held **0.045822433 SOL** immediately afterward. Program, ProgramData, Config
and fee-ATA rent totaled 2.036734560 SOL. The balance decrease beyond rent
was approximately 0.00185 SOL; fees for all upload transactions were not
summed individually. These are deployment costs, not a funded e2e budget.

Local evidence is under `target/mainnet-2026-11-06/`: the deployment report,
build/runtime-test logs, isolated source checkout and its
`target/mainnet-initialization/config.finalized.json`. Public release
metadata is recorded alongside the manifest on the mainnet branch.

The program was deployed upgradeable with the shared signer as temporary
admin and upgrade authority. This remediation branch has not transferred either
role; **Squads 2/2 setup and verification remain pending**, as tracked in I-1. Before the production rollout, complete the external
audit and fixes, settle the final fee policy, and configure and verify the
planned governance. Config admin transfer and program upgrade-authority
transfer are separate operations.

Next, distribute the mainnet IDL and addresses to backend/mobile/Gasless,
then run the agreed bounded e2e flow: onboarding, funding, sponsored
purchase, prize delivery to owner and withdrawal. Turbo, buyback and
redemption require their own integration checks. External audit and public
product launch remain separate milestones.

## Public repository mirror

The mirror workflow prepares a separate bare repository containing only
`main` and the explicitly allowed `custody-full` tag, when that tag is an
ancestor of `main`. It rewrites commit authors/committers and annotated-tag
taggers to the service identity and removes `.github` and `.gitignore` from
the published history. Rewriting changes commit/tag ids and removes old tag
signatures. Additional public tags require an explicit allowlist change.

Publication uses explicit refspecs rather than `--mirror`. The same atomic
push removes legacy `refs/original/*` and `refs/remotes/*` exported by the
old workflow, while retaining other remote branches, tags and PR refs.
This cleanup takes effect when the updated workflow runs; changing these
scripts locally does not change the public repository or erase cached objects.

The workflow first runs the local mirror regression tests. To run them
without publishing or using GitHub credentials:

```bash
python3 -m unittest discover -s scripts/tests -v
```
