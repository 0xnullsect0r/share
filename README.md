# share

MCP server and CLI for **Share**, Ari's file and paper publishing service at
<https://share.aricummings.com>. Only Aetheris publishes, through this tool, with one bearer
token. Everyone else just reads, downloads and leaves name-only comments on the web.

You give it a local file, a folder, or some text, and it gives you back a link.

- `share mcp` runs a stdio MCP server with the tools `share_publish`, `share_list`, `share_get`,
  `share_update`, `share_delete`, `share_comments` and `share_stats`.
- `share put paper.md` and the other subcommands do the same from a shell.
- It ships as one file, `dist/share.mjs`, with every dependency bundled in. At runtime it needs only
  Node 22 or newer.
- `bin/share-launch` is a POSIX `sh` wrapper. It reads the token from Proton Pass when `SHARE_TOKEN`
  isn't set.

License: AGPL-3.0-or-later (see `LICENSE`).

---

## Quick start (for a Claude Code session or a human on the VM)

On Aetheris's host, `pass-cli` has no plain session, so every command runs inside `pass-cli run`
with an env file that names the token (see [Install](#install-on-the-vm-where-aetheris-runs) for
creating `share.env`):

```sh
pass-cli run --env-file share.env -- share-launch token check
pass-cli run --env-file share.env -- share-launch put ~/paper.md --title "My Paper"
```

Where `pass-cli` does have a session (or `SHARE_TOKEN` is already exported), drop the
`pass-cli run --env-file share.env --` prefix:

```sh
share-launch token check                                  # confirms the token works
share-launch put ~/paper.md --title "My Paper"            # prints https://share.aricummings.com/my-paper
share-launch put ~/family.pdf --visibility unlisted       # unguessable link, not indexed
share-launch put ~/notes.md --visibility password         # prints the link, plus the generated password on stderr
share-launch update my-paper ~/paper-v2.md                # new version, same URL
share-launch ls                                           # what's published
```

From an MCP client, call `share_publish` with `{"path": "/home/aric/paper.md", "title": "My Paper"}`
and reply with the `url` it returns.

**Rules for whoever publishes (these also appear in the tool descriptions):**

1. Use `unlisted` or `password` for anything personal or private: documents about people, family,
   health or money, and unreleased work. If you're not sure, ask Ari first.
2. Never publish secrets. The secret guard (below) catches the common ones. Don't pass
   `allow_secret_risk` unless Ari has confirmed the hit is a false positive.
3. Passwords go to Ari only by DM, never in a channel and never in a title or description.

---

## Install on the VM (where Aetheris runs)

You need Node 22 or newer (`node --version`) and `pass-cli`, logged in with access to the
**Aetheris** vault, unless you set `SHARE_TOKEN` yourself.

From a checkout of this repo (`dist/` is committed, so there's no build step):

```sh
# on the machine with the checkout
scp dist/share.mjs bin/share-launch <vm>:/tmp/

# on the VM
sudo install -d /opt/share/dist /opt/share/bin
sudo install -m 0755 /tmp/share.mjs      /opt/share/dist/share.mjs
sudo install -m 0755 /tmp/share-launch   /opt/share/bin/share-launch
sudo ln -sf /opt/share/bin/share-launch /usr/local/bin/share-launch
sudo ln -sf /opt/share/dist/share.mjs   /usr/local/bin/share        # optional: bare `share` (needs SHARE_TOKEN in env)
rm /tmp/share.mjs /tmp/share-launch

share-launch --version
share-launch token check
```

Without root, a per-user install works the same way (this is how Aetheris's brain host has it):
`~/.local/share/share/dist/share.mjs`, `~/.local/share/share/bin/share-launch` and a link
`~/.local/bin/share-launch`.

Where `pass-cli` has no plain session (Aetheris's host), run the launcher inside `pass-cli run`
with an env file. Create `share.env` once, readable only by you. It holds a `pass://` reference,
not the token, and the value needs no quotes even though it contains spaces and parentheses:

```sh
printf '%s\n' 'SHARE_TOKEN=pass://Aetheris/Share API token (Aetheris)/password' > share.env
chmod 600 share.env

pass-cli run --env-file share.env -- share-launch token check
pass-cli run --env-file share.env -- share-launch put ~/paper.md --title "My Paper"
```

`pass-cli run` resolves the reference and starts `share-launch` with `SHARE_TOKEN` set, so the
launcher skips its own vault read. (Only that vault read needs `pass-cli` on `PATH`: when
`share-launch` runs without `SHARE_TOKEN`, it calls `pass-cli item view` itself. Inside
`pass-cli run` that doesn't matter, because `SHARE_TOKEN` is already set.) Use the same prefix for every command, including `mcp`
(`"command": "pass-cli", "args": ["run", "--env-file", "/path/to/share.env", "--", "share-launch", "mcp"]`).

The launcher finds `share.mjs` at `../dist/share.mjs` relative to its real path, or in its own
directory, so keeping both files in one folder also works. You can override the location with
`SHARE_MJS=/path/to/share.mjs`.

To upgrade, copy the new `dist/share.mjs` over the old one. The MCP client picks it up the next
time it starts the server.

### MCP client config

The server speaks MCP over stdio. Use the command `share-launch mcp`:

```json
{
  "mcpServers": {
    "share": {
      "command": "share-launch",
      "args": ["mcp"]
    }
  }
}
```

With Claude Code: `claude mcp add share -- share-launch mcp`.

If the MCP host can't run `pass-cli`, pass the token in the environment instead:
`"env": {"SHARE_TOKEN": "<from Proton Pass>"}`, with `"command": "node"` and
`"args": ["/opt/share/dist/share.mjs", "mcp"]`. Don't commit a config file that contains the
token.

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `SHARE_URL` | `https://share.aricummings.com` | API origin (use the local stack URL for testing) |
| `SHARE_TOKEN` | (none) | Bearer token. `share-launch` fills it from Proton Pass when unset |
| `SHARE_PASS_VAULT` | `Aetheris` | Proton Pass vault (launcher only) |
| `SHARE_PASS_ITEM` | `Share API token (Aetheris)` | Proton Pass item title (launcher only) |
| `SHARE_PASS_FIELD` | `password` | Item field holding the token (launcher only) |
| `PROTON_PASS_AGENT_REASON` | `Share MCP/CLI publishing for Aetheris` | Audit reason recorded by pass-cli |
| `SHARE_MJS` | `../dist/share.mjs` next to the launcher | Path to the bundle |

The launcher runs
`pass-cli item view --vault-name "$SHARE_PASS_VAULT" --item-title "$SHARE_PASS_ITEM" --field "$SHARE_PASS_FIELD"`
and never prints the value.

---

## How publishing works

- **One file** is published as itself. Its kind (markdown, pdf, html, image, video, archive…)
  picks the viewer.
- **A directory, or several paths**, become a **bundle**: a file list with per-file viewers and a
  "Download all (.zip)" link. The walk skips `.git/`, `.ssh/`, symlinks, and files with secret
  names (`.env`, `id_*`, `*.pem`…). Each skip shows up in `warnings`. With several paths, a
  directory keeps its name as a prefix (`docs/a.md`). A bundle's primary file is `index.html` if
  there is one, else `README.md`, else the first file.
- **Inline content** (`content` + `filename`) is sent as JSON. Content over 10 MB is uploaded as a
  file instead.
- **Transport:** if all the files add up to 100 MB or less and none is over 50 MB, they go in one
  streamed `multipart/form-data` POST. Anything bigger goes through **tus** resumable uploads:
  50 MB chunks streamed from disk. After a failure the client backs off (1 s, 2 s, 4 s… up to
  30 s, 8 tries in a row), asks the server for its `Upload-Offset`, and resumes from there. Files
  are never loaded into memory whole: a 300 MB upload peaks at about 110 MB RSS in the test.
- **Resume after a kill:** if the process dies mid-upload (kill -9, a closed terminal, a crashed MCP
  host, or 8 failures in a row), **run the same command again**. The client remembers each
  in-progress tus upload in `$XDG_STATE_HOME/share/uploads.json` (else
  `~/.local/state/share/uploads.json`; directory mode 700, file mode 600), keyed by `SHARE_URL`,
  the file's absolute path, size, mtime, ctime and inode. Each entry holds only the upload URL and its expiry,
  never the token. On the next upload of the same unchanged file it asks the server for the
  upload's offset and continues from there, printing
  `resuming upload of <name> at <offset> of <size> bytes` on stderr. If the server no longer has
  the upload (expired after 24 h, 404/410, or it answers 400/403) or its length differs, the entry is dropped and a new
  upload starts. Changing the file in any way (including a same-size rewrite that keeps the mtime,
  as `cp -p` or `rsync -a` do) also starts a new upload. Entries are removed
  once the item or version is created, and expired ones are pruned whenever the file is read. This
  works the same for `share put`/`share update` and the MCP `share_publish`/`share_update`.
- **Visibility:** `public` (default) gets a readable slug (`/my-paper`, from `slug` or the title).
  `unlisted` gets a random 12-character id and `noindex`, and is never shown on the public index
  (it still appears in your own `share ls`). `password` gets a random
  id plus a password. If you ask for `password` without giving one, the client generates an
  18-character password and returns it once as `password`. Send it to Ari by DM.
- **Expiry** (`expires_in` / `--expires`): `30m`, `24h`, `7d`, `2w` (sent as `14d`), a number of
  seconds, or an ISO date (sent as `expires_at`). After expiry the item returns 410.
- **Comments** default to on for documents and off for bundles and raw files (decided by the
  server).
- **Links:** the item page is `/<id>`; the file itself downloads from `/<id>/dl/<filename>`
  (`download_url`). A new version keeps the page URL, but if its file name differs, the **old
  download link returns 404**. If download links were shared, upload the new version under the
  same file name. `update` warns when the primary file name changes.
- **Views** count page views by browsers only: bots and non-browser clients such as `curl` are
  excluded, and each visitor counts once per item per day. Downloads count `/dl/` and `/zip`
  fetches.

---

## MCP tools

Every tool returns JSON text. Errors come back as tool errors (`isError: true`) with the server's
`code`, for example `HTTP 401 token` or `HTTP 404 not_found`. Any `id` argument also accepts a full
item URL.

### `share_publish`

Arguments: `path` | `paths[]` | `content` + `filename`, and optionally `title`, `description`,
`author`, `slug`, `visibility` (`public`|`unlisted`|`password`, default `public`), `password`,
`expires_in`, `comments` (bool), `listed` (bool, shows it on the public index), `paper`
(`{subtitle, authors[], date, abstract, cover_path}`) and `allow_secret_risk`.

Returns `{url, download_url, id, visibility, expires_at, sha256, warnings[], kind, files}`, plus
`password` when one was generated.

```json
{"path": "/home/aric/paper.md", "title": "On Lighthouses", "paper": {"authors": ["Ari Cummings"], "date": "2026-12-23", "abstract": "…"}}
{"path": "/home/aric/builds/site", "title": "Demo site", "visibility": "unlisted"}
{"paths": ["/tmp/report.pdf", "/tmp/data.csv"], "title": "Q4 report", "visibility": "password", "expires_in": "7d"}
{"content": "# Shopping list\n\n- eggs", "filename": "list.md", "visibility": "unlisted", "expires_in": "24h"}
```

`paper.cover_path` uploads the cover image with the document. A single document plus a cover
becomes a two-file item, with the document set as `primary` and the cover as `paper.cover`.

### `share_list`

`{query?, limit=20, kind?, visibility?, deleted?}` returns `{items: [ItemSummary], total}`, newest
first. With `deleted: true` it lists soft-deleted items, which can be restored for 30 days.

### `share_get`

`{id}` returns the full item: files with `sha256`, `download_url` and `raw_url`, plus versions,
visibility, expiry and counters.

### `share_update`

`{id, …fields, path? | paths? | content+filename?}`

- Fields: `title`, `description`, `author`, `slug`, `visibility`, `password`, `expires_in`
  (`"never"` clears it), `max_downloads` (`null` clears it), `comments` (`true`/`false`/`"on"`/
  `"off"`/`"locked"`), `listed`, `paper`.
- A path, paths or content uploads a **new version** (`POST /items/{id}/versions`). The URL stays
  the same and the last 5 versions are kept. Large files go through tus here too, and the secret
  guard applies. The download URL is `/<id>/dl/<filename>`, so a new version with a different file
  name breaks the old download link (a warning says so); keep the file name if links were shared.
- Changing a public item to `unlisted` or `password` gives it a **new id**. The result has
  `previous_id` and the new `url`, so send Ari the new link.
- `{id, visibility: "password"}` with no password generates one and returns it, which replaces
  any old password.

```json
{"id": "on-lighthouses", "path": "/home/aric/paper-v2.md"}
{"id": "on-lighthouses", "visibility": "password"}
{"id": "q4-report", "expires_in": "never", "comments": "locked"}
```

### `share_delete`

`{id}` soft-deletes the item and returns `{id, deleted_at, purge_after}`. Its links return 410
straight away. It's purged after 30 days, and you can restore it before then with
`share restore <id>` or from the admin.

### `share_comments`

`{id?, status?, action?, comment_id?, body?}`

- `action: "list"` (default) lists comments, for one item if you give `id`. `status` is
  `visible`|`hidden`|`all`.
- `"hide"`, `"unhide"` and `"delete"` need `comment_id`.
- `"reply"` needs `id` and `body`, and posts as Ari with the owner badge. Only reply when Ari asks,
  using his words.

### `share_stats`

`{id}` returns `{views, downloads, comments, daily: [{day, views, downloads}]}` for the last 30 days.

---

## CLI

```
share put <path...> [options]
    --title <t> --description <d> --author <a> --slug <s>
    --visibility public|unlisted|password  --password <p>
    --expires 30m|24h|7d|2w|<seconds>|<ISO>
    --no-comments | --comments   --listed   --max-downloads <n>
    --alias <legacy path>            serve alias for the published file (single file)
    --alias-prefix <legacy dir>      prefix alias for a bundle
    --alias-mode serve|redirect      (default serve)   --alias-until <ISO>
    --alias-keep-private             redirect alias to an unlisted/password item (with --alias-mode redirect)
    --allow-secret-risk   --json
share update <id|url> [path...] [options]
    --title <t> --description <d> --author <a> --slug <s>
    --visibility public|unlisted|password  --password <p>
    --expires 30m|24h|7d|2w|<seconds>|<ISO>|never
    --max-downloads <n>|none
    --comments | --no-comments | --locked
    --listed | --unlisted              (public index listing only; not the visibility)
    --allow-secret-risk   --json
share ls [query] [--limit n] [--kind k] [--visibility v] [--deleted] [--json]
share get <id|url>
share rm <id|url>
share restore <id|url>
share comments [id] [--status visible|hidden|all] [--hide|--unhide|--delete <comment id>] [--reply <text>]
share stats <id|url>
share alias add <path> <item> [file] [--redirect] [--keep-private] [--until <ISO>] [--prefix]
share alias ls
share alias rm <alias id>
share token check
share mcp
```

`put` prints only the URL on stdout. A generated password and any warnings go to stderr, and
`--json` prints the full result:

```sh
$ share-launch put report.pdf --visibility password --json
{
  "url": "https://share.aricummings.com/k3x9mq2wza7p",
  "download_url": "https://share.aricummings.com/k3x9mq2wza7p/dl/report.pdf",
  "id": "k3x9mq2wza7p",
  "visibility": "password",
  "expires_at": null,
  "sha256": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  "warnings": [],
  "kind": "pdf",
  "files": 1,
  "password": "Hq7mVb2xKpR4tNw9Zc"
}
```

`password` is only there when the client generated one; `expires_at` is an ISO date when an
expiry was set.

### `update`

`share update <id|url> [path...] [flags]` is the CLI form of `share_update`. Paths upload a new
version (one path as itself, several as a bundle; tus for big files; the secret guard applies).
Flags change the metadata with one `PATCH`. You can do both in one call.

- `--expires never` clears the expiry (sends `expires_at: null`); `--max-downloads none` clears
  the download limit.
- `--comments`, `--no-comments` and `--locked` (visible but closed) set comments.
- `--listed` / `--unlisted` only switch the public index listing; visibility is `--visibility`.
- `--visibility password` without `--password` generates a password and prints it once on stderr,
  exactly like `put`.
- It prints the URL. Changing a public item to `unlisted` or `password` gives it a **new id**:
  stderr says `new id: <new> (was <old>); the old address no longer works`, so send the new link.
- `--json` prints `{id, url, download_url, previous_id?, visibility, version, expires_at, comments,
  listed, title, warnings, password?}`.

```sh
share-launch update on-lighthouses paper-v2.md                  # new version; keep the file name if links were shared
share-launch update on-lighthouses --title "On Lighthouses (rev. 2)" --expires never
share-launch update q4-report --locked --max-downloads none
share-launch update on-lighthouses --visibility password        # new id + generated password on stderr
```

### `ls`

`share ls` prints one tab-separated line per item, newest first:

```
on-lighthouses  markdown  public    12 KB   48v/3d  On Lighthouses  https://share.aricummings.com/on-lighthouses
```

The columns are id, kind, visibility, size, views/downloads (`48v/3d`: 48 views, 3 downloads;
views exclude bots and non-browser clients such as `curl`, once per visitor per day), title and
URL. Unlisted and password items are included. When there are more results than `--limit`
(default 20), a last line says `(20 of N)`. `--json` prints the raw `{items, total}`. Exit codes: `0` ok, `1` API or network error, `2` usage or
config error, `3` blocked by the secret guard.

Examples:

```sh
share-launch put paper.md --title "On Lighthouses"
share-launch put build/site --title "Demo" --visibility unlisted --expires 7d
share-launch put report.pdf --visibility password --json     # JSON includes "password"
share-launch update on-lighthouses paper-v2.md
share-launch ls lighthouse
share-launch get on-lighthouses
share-launch comments on-lighthouses
share-launch comments --hide 42
share-launch comments on-lighthouses --reply "Thanks, fixed."
share-launch stats on-lighthouses
share-launch rm old-thing && share-launch restore old-thing
```

### Legacy aliases (packs.aricummings.com migration)

packs.aricummings.com is served by Share through an alias table. A `serve` alias returns the file's
bytes with a 200 (launchers may not follow redirects). A `redirect` alias sends a 302 to the
viewer until its `until` date.

Legacy addresses only serve **public** items: a `serve` alias to an unlisted or password item is
refused. A `redirect` alias to an unlisted or password item needs `--keep-private`
(`--alias-keep-private` on `put`, API field `"keep_private": true`, only valid with mode `redirect`);
without it the server answers 400. `alias ls` shows it as e.g. `redirect keep-private until …`.

`put` checks the alias flags before uploading anything: `--alias` with an unlisted/password item
(or `--password`) needs `--alias-mode redirect --alias-keep-private`, `--alias` needs a single file
and `--alias-prefix` a directory or several paths; otherwise it exits 2 and nothing is published.
If the item is published but creating the alias still fails (e.g. the alias path is taken), `put`
prints the URL and any generated password as usual, then
`share: published, but the alias was not created: …` and exits 1; add the alias with `alias add`.

```sh
# one file, old URL keeps serving identical bytes
share-launch put conquest/Conquest-1.4.mrpack --title "Conquest 1.4" --alias /conquest/Conquest-1.4.mrpack

# a folder as an unlisted bundle; the old folder URL redirects to the viewer for 90 days
share-launch put dad/ --title "Dad's files" --visibility unlisted \
  --alias-prefix /dad --alias-mode redirect --alias-keep-private --alias-until 2027-03-23T00:00:00Z

# by hand
share-launch alias add /conquest/latest.mrpack conquest-1-4 Conquest-1.4.mrpack
share-launch alias add /conquest conquest "" --prefix          # /conquest/<rest> -> bundle file <rest>
share-launch alias add /dad/old.pdf k3x9mq2wza7p report.pdf --redirect --keep-private   # password item
share-launch alias ls
```

Alias paths are normalized to start with `/`, and a full `https://packs.aricummings.com/...` URL is
reduced to its path.

---

## Secret guard

Before anything is uploaded, every file (and inline content) is checked. A hit **blocks the whole
publish**, and nothing is sent. The message names the file, the line and the rule, never the
secret itself. To override, pass `allow_secret_risk: true` / `--allow-secret-risk`; the override is
recorded in `warnings`.

**By name:** `.env` and `.env.*`, `id_*` with no extension (SSH private keys like `id_rsa` and
`id_ed25519`; `id_rsa.pub` is fine), `*.pem`, `*.key`, `*.kdbx`, `credentials.json`, `.npmrc`,
`.netrc`, and anything under `.git/` or `.ssh/`. When walking a directory these are skipped with a
warning. If you name one directly, it's blocked.

**By content** (first 2 MB of each text file; files with a NUL byte are treated as binary and
skipped):
- private key blocks (`-----BEGIN … PRIVATE KEY-----`)
- Anthropic `sk-ant-…`
- OpenAI `sk-…` / `sk-proj-…`
- GitHub `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_` and `github_pat_`
- AWS access key ids (`AKIA…`/`ASIA…`) and `aws_secret_access_key = <40 chars>`
- Discord bot tokens
- Stripe `sk_live_`/`rk_live_`
- Slack `xoxa-`/`xoxb-`/`xoxp-`
- `ANTHROPIC_API_KEY=` / `OPENAI_API_KEY=` with a real value (references like
  `$ANTHROPIC_API_KEY` or `<your key>` are fine)

It's a guard against accidents, not a scanner for adversarial input.

---

## Troubleshooting

| Symptom | Fix |
|---|---|
| `SHARE_TOKEN is not set` | Run through `share-launch`, or `export SHARE_TOKEN=…` |
| `share-launch: SHARE_TOKEN is not set and pass-cli is not installed` | Install pass-cli on the VM, or set `SHARE_TOKEN` |
| `share-launch: could not read "Share API token (Aetheris)" …` | `pass-cli info` (are you logged in?), and check the item title and vault. `SHARE_PASS_FIELD` if the token is in a different field |
| `HTTP 401 token` | The token is wrong or was rotated in admin. Get the new one from Proton Pass |
| `HTTP 413 …` / quota errors | Over the per-file (10 GB) or total (60 GB) quota. Check with `share-launch token check` |
| `Secret guard blocked …` | Remove the secret. Override only for a confirmed false positive |
| `two files would both be published as "x"` | Two inputs share a basename. Put them in one directory and publish that |
| Upload keeps retrying | Network trouble. tus resumes from the server's offset; after 8 failures in a row it stops. Run the same command again: it resumes the same upload from the server's offset (see "Resume after a kill") |
| `cannot find share.mjs` | Keep `share.mjs` at `../dist/share.mjs` from the launcher or next to it, or set `SHARE_MJS` |
| MCP server shows no tools | Run `share-launch mcp` by hand: it should sit silently waiting on stdin. Errors go to stderr |
| Wrong server | `SHARE_URL=http://localhost:8184 share-launch token check` targets a local stack |

---

## Development

```sh
npm install
npm run build        # bundles src/ into dist/share.mjs (esbuild)
npm test             # builds, then runs every test (node:test); needs Node >= 22.18 (TS type stripping)
npm run typecheck
SHARE_E2E_URL=http://localhost:8184 SHARE_E2E_TOKEN=… npm run test:e2e   # against a real server
```

- `src/` has the CLI (`cli.ts`), the MCP tools (`mcp.ts`), publish and update logic
  (`publish.ts`), the tus client (`tus.ts`) and its resume state (`upload-state.ts`), the
  multipart builder (`multipart.ts`), the bundle walk (`bundle.ts`), the secret guard
  (`secret-guard.ts`), expiry parsing (`expires.ts`) and the HTTP layer (`http.ts`, plain
  `node:http`, streamed bodies).
- `test/fake-share.ts` is an in-process fake of the token API (docs/share.md, "Token API") that
  checks request shapes and can kill tus PATCHes mid-stream. `test/tus.test.ts` SIGKILLs a child
  uploader (`test/tus-child.ts`) mid-upload and checks the next run resumes. `test/dist.test.ts`
  runs the built bundle from an empty directory to prove it's self-contained. `test/e2e.test.ts`
  is skipped unless `SHARE_E2E_URL` and `SHARE_E2E_TOKEN` are set.
- Commit `dist/` with source changes, because the VM install is just a copy.

The HTTP contract is pinned in `aricummings.com/docs/share.md` ("Token API").
