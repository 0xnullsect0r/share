// SPDX-License-Identifier: AGPL-3.0-or-later
// The `share` command line. `share mcp` runs the stdio MCP server; everything else is a CLI
// command against the same token API.

import fs from "node:fs";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { itemIdFrom, ShareClient } from "./api.ts";
import { loadConfig } from "./config.ts";
import { ShareError, usage } from "./errors.ts";
import { runStdio } from "./mcp.ts";
import { DEFAULT_LIMITS, publish, update, type Limits, type UpdateInput, type Visibility } from "./publish.ts";
import { VERSION } from "./version.ts";

export interface Io {
  out: (s: string) => void;
  err: (s: string) => void;
  env: NodeJS.ProcessEnv;
  limits?: Limits;
}

/** Upload limits, with tus notices ("resuming upload of ...") going to the CLI's stderr. */
function limitsFor(io: Io): Limits {
  const l = io.limits ?? DEFAULT_LIMITS;
  return { ...l, tus: { notice: (m: string) => io.err(m + "\n"), ...l.tus } };
}

const HELP = `share ${VERSION}: publish files to Share (share.aricummings.com)

Usage:
  share put <path...> [options]      publish file(s) or a directory; prints the URL
      --title <t> --description <d> --author <a> --slug <s>
      --visibility public|unlisted|password   --password <p>   (password without one: generated, printed once)
      --expires 30m|24h|7d|2w|<seconds>|<ISO date>
      --no-comments  --comments  --listed  --max-downloads <n>
      --alias <legacy path>              serve alias for the published file (single file)
      --alias-prefix <legacy dir>        prefix alias for a bundle
      --alias-mode serve|redirect        default serve   --alias-until <ISO>
      --alias-keep-private               redirect alias to an unlisted/password item (needs --alias-mode redirect)
      --allow-secret-risk                override the secret guard (only for confirmed false positives)
      --json                             print the full result as JSON
  share update <id|url> [path...] [options]   upload a new version (paths) and/or change metadata (flags)
      --title <t> --description <d> --author <a> --slug <s>
      --visibility public|unlisted|password   --password <p>   (password without one: generated, printed once)
      --expires 30m|24h|7d|2w|<seconds>|<ISO date>|never
      --max-downloads <n>|none
      --comments | --no-comments | --locked     --listed | --unlisted (index listing only)
      --allow-secret-risk   --json
      public -> unlisted/password gives the item a new id; the old address stops working.
      The download URL is /dl/<filename>: a new version with another file name breaks old download links.
  share ls [query] [--limit n] [--kind k] [--visibility v] [--deleted] [--json]
  share get <id|url>
  share rm <id|url>
  share restore <id|url>
  share comments [id] [--status visible|hidden|all] [--hide|--unhide|--delete <comment id>] [--reply <text>]
  share stats <id|url>
  share alias add <path> <item> [file] [--redirect] [--keep-private] [--until <ISO>] [--prefix]
      serve aliases only work for public items; a redirect to an unlisted or password item needs --keep-private
  share alias ls
  share alias rm <alias id>
  share token check
  share mcp                          run the stdio MCP server
  share --version | help

Env: SHARE_URL (default https://share.aricummings.com), SHARE_TOKEN (required).
`;

type Opts = NonNullable<ParseArgsConfig["options"]>;

function parse(args: string[], options: Opts) {
  try {
    return parseArgs({ args, options, allowPositionals: true, strict: true });
  } catch (e) {
    throw usage((e as Error).message.replace(/^TypeError \[[A-Z_]+\]: /, ""));
  }
}

function fmtSize(n: unknown): string {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let x = v;
  let i = -1;
  do {
    x /= 1024;
    i++;
  } while (x >= 1024 && i < units.length - 1);
  return `${x.toFixed(x < 10 ? 1 : 0)} ${units[i]}`;
}

function json(io: Io, v: unknown) {
  io.out(JSON.stringify(v, null, 2) + "\n");
}

export async function main(argv: string[], io: Io): Promise<number> {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    io.out(HELP);
    return cmd ? 0 : 2;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    io.out(`${VERSION}\n`);
    return 0;
  }

  const client = () => {
    const c = loadConfig(io.env);
    return new ShareClient(c.url, c.token);
  };

  try {
    switch (cmd) {
      case "mcp": {
        // Fail on first use rather than at start, so the MCP client sees a clear tool error.
        let cached: ShareClient | undefined;
        await runStdio(() => (cached ??= client()));
        return -1; // keep running; the transport owns the process
      }
      case "put":
        return await cmdPut(rest, io, client);
      case "update":
        return await cmdUpdate(rest, io, client);
      case "ls": {
        const p = parse(rest, {
          limit: { type: "string" }, kind: { type: "string" }, visibility: { type: "string" },
          deleted: { type: "boolean" }, offset: { type: "string" }, json: { type: "boolean" },
        });
        const r = await client().listItems({
          q: p.positionals.join(" ") || undefined,
          limit: p.values.limit ? Number(p.values.limit) : 20,
          offset: p.values.offset ? Number(p.values.offset) : undefined,
          kind: p.values.kind as string | undefined,
          visibility: p.values.visibility as string | undefined,
          deleted: Boolean(p.values.deleted),
        });
        if (p.values.json) return json(io, r), 0;
        if (r.items.length === 0) io.out("no items\n");
        for (const it of r.items) {
          io.out(
            [it.id, it.kind, it.visibility, fmtSize(it.size), `${it.views ?? 0}v/${it.downloads ?? 0}d`, it.title, it.url]
              .map((x) => String(x ?? ""))
              .join("\t") + "\n",
          );
        }
        if (r.total > r.items.length) io.out(`(${r.items.length} of ${r.total})\n`);
        return 0;
      }
      case "get": {
        const p = parse(rest, {});
        if (!p.positionals[0]) throw usage("usage: share get <id|url>");
        json(io, await client().getItem(itemIdFrom(p.positionals[0])));
        return 0;
      }
      case "rm": {
        const p = parse(rest, { json: { type: "boolean" } });
        if (!p.positionals[0]) throw usage("usage: share rm <id|url>");
        const r = await client().deleteItem(itemIdFrom(p.positionals[0]));
        if (p.values.json) return json(io, r), 0;
        io.out(`deleted ${r.id} (soft delete; restore with \`restore ${r.id}\` until ${new Date(Number(r.purge_after)).toISOString()})\n`);
        return 0;
      }
      case "restore": {
        const p = parse(rest, { json: { type: "boolean" } });
        if (!p.positionals[0]) throw usage("usage: share restore <id|url>");
        const r = await client().restoreItem(itemIdFrom(p.positionals[0]));
        if (p.values.json) return json(io, r), 0;
        io.out(`${r.url}\n`);
        return 0;
      }
      case "comments": {
        const p = parse(rest, {
          status: { type: "string" }, hide: { type: "string" }, unhide: { type: "string" },
          delete: { type: "string" }, reply: { type: "string" }, json: { type: "boolean" },
        });
        const c = client();
        const id = p.positionals[0] ? itemIdFrom(p.positionals[0]) : undefined;
        const acts = (["hide", "unhide", "delete"] as const).filter((a) => p.values[a] !== undefined);
        if (acts.length + (p.values.reply !== undefined ? 1 : 0) > 1) throw usage("use only one of --hide, --unhide, --delete, --reply");
        if (acts.length === 1) {
          json(io, await c.moderateComment(String(p.values[acts[0]]), acts[0]));
          return 0;
        }
        if (p.values.reply !== undefined) {
          if (!id) throw usage("--reply needs the item id: share comments <id> --reply <text>");
          json(io, await c.replyComment(id, String(p.values.reply)));
          return 0;
        }
        const r = await c.listComments({ item: id, status: p.values.status as string | undefined });
        if (p.values.json) return json(io, r), 0;
        if (r.comments.length === 0) io.out("no comments\n");
        for (const cm of r.comments) {
          const when = cm.created_at ? new Date(Number(cm.created_at)).toISOString().slice(0, 16).replace("T", " ") : "";
          io.out(`#${cm.id} [${cm.item_id}] ${cm.status ?? ""} ${when} ${cm.owner ? "Ari" : cm.name}: ${String(cm.body).replace(/\s+/g, " ")}\n`);
        }
        return 0;
      }
      case "stats": {
        const p = parse(rest, {});
        if (!p.positionals[0]) throw usage("usage: share stats <id|url>");
        json(io, await client().stats(itemIdFrom(p.positionals[0])));
        return 0;
      }
      case "alias":
        return await cmdAlias(rest, io, client);
      case "token": {
        if (rest[0] !== "check") throw usage("usage: share token check");
        const c = client();
        const r = await c.tokenCheck();
        io.out(`ok: token accepted by ${c.baseUrl}; storage ${fmtSize(r.quota?.used)} of ${fmtSize(r.quota?.limit)} (per file ${fmtSize(r.quota?.per_file)})\n`);
        return 0;
      }
      default:
        throw usage(`unknown command "${cmd}" (try: share help)`);
    }
  } catch (e) {
    if (e instanceof ShareError) {
      io.err(`share: ${e.message}\n`);
      return e.code === "secret_risk" ? 3 : e.status === 0 ? 2 : 1;
    }
    io.err(`share: ${(e as Error).message ?? String(e)}\n`);
    return 1;
  }
}

async function cmdPut(rest: string[], io: Io, client: () => ShareClient): Promise<number> {
  const p = parse(rest, {
    title: { type: "string" }, description: { type: "string" }, author: { type: "string" }, slug: { type: "string" },
    visibility: { type: "string" }, password: { type: "string" }, expires: { type: "string" },
    "no-comments": { type: "boolean" }, comments: { type: "boolean" }, listed: { type: "boolean" },
    "max-downloads": { type: "string" },
    alias: { type: "string" }, "alias-prefix": { type: "string" }, "alias-mode": { type: "string" }, "alias-until": { type: "string" },
    "alias-keep-private": { type: "boolean" },
    "allow-secret-risk": { type: "boolean" }, json: { type: "boolean" },
  });
  const v = p.values;
  if (p.positionals.length === 0) throw usage("usage: share put <path...> [options]");
  if (v.visibility && !["public", "unlisted", "password"].includes(String(v.visibility))) {
    throw usage("--visibility must be public, unlisted or password");
  }
  if (v["no-comments"] && v.comments) throw usage("use --comments or --no-comments, not both");
  const aliasMode = (v["alias-mode"] ?? "serve") as string;
  if (aliasMode !== "serve" && aliasMode !== "redirect") throw usage("--alias-mode must be serve or redirect");
  if (v.alias && v["alias-prefix"]) throw usage("use --alias (single file) or --alias-prefix (bundle), not both");
  if (v["alias-keep-private"] && !(v.alias || v["alias-prefix"])) throw usage("--alias-keep-private needs --alias or --alias-prefix");
  if (v["alias-keep-private"] && aliasMode !== "redirect") throw usage("--alias-keep-private needs --alias-mode redirect");
  // Check alias flags against the visibility before uploading, so a refused alias does not leave
  // a published item behind (same rules as the server).
  const vis = v.password ? "password" : String(v.visibility ?? "public");
  if ((v.alias || v["alias-prefix"]) && vis !== "public") {
    const a = vis === "unlisted" ? "an unlisted" : "a password";
    if (aliasMode === "serve") throw usage(`serve aliases only work for public items; for ${a} item use --alias-mode redirect --alias-keep-private`);
    if (!v["alias-keep-private"]) throw usage(`a redirect alias to ${a} item needs --alias-keep-private`);
  }
  if (v.alias || v["alias-prefix"]) {
    const bundle = p.positionals.length > 1 || p.positionals.some((x) => fs.statSync(x, { throwIfNoEntry: false })?.isDirectory());
    if (v.alias && bundle) throw usage("--alias needs a single file; for a bundle use --alias-prefix");
    if (v["alias-prefix"] && !bundle) throw usage("--alias-prefix is for bundles; use --alias");
  }

  const c = client();
  const res = await publish(
    c,
    {
      paths: p.positionals,
      title: v.title as string | undefined,
      description: v.description as string | undefined,
      author: v.author as string | undefined,
      slug: v.slug as string | undefined,
      visibility: v.visibility as Visibility | undefined,
      password: v.password as string | undefined,
      expires_in: v.expires as string | undefined,
      max_downloads: v["max-downloads"] ? Number(v["max-downloads"]) : undefined,
      comments: v["no-comments"] ? false : v.comments ? true : undefined,
      listed: v.listed ? true : undefined,
      allow_secret_risk: Boolean(v["allow-secret-risk"]),
    },
    limitsFor(io),
  );

  // From here on the item exists: whatever happens to the alias, print the URL and password.
  const aliases: unknown[] = [];
  let aliasError = "";
  if (v.alias || v["alias-prefix"]) {
    try {
      const isBundle = (res.files ?? 1) > 1 || res.kind === "bundle";
      if (v.alias && isBundle) throw usage("--alias needs a single file; for a bundle use --alias-prefix");
      if (v["alias-prefix"] && !isBundle) throw usage("--alias-prefix is for bundles; use --alias");
      const file = v.alias ? (await c.getItem(res.id)).primary : "";
      aliases.push(
        await c.createAlias({
          path: normalizeAliasPath(String(v.alias ?? v["alias-prefix"])),
          item: res.id,
          file,
          mode: aliasMode,
          prefix: Boolean(v["alias-prefix"]),
          until: (v["alias-until"] as string | undefined) ?? null,
          ...(v["alias-keep-private"] ? { keep_private: true } : {}),
        }),
      );
    } catch (e) {
      aliasError = `published, but the alias was not created: ${(e as Error).message ?? String(e)} (add it later with: share alias add ...)`;
    }
  }

  if (v.json) {
    json(io, aliases.length ? { ...res, aliases } : res);
  } else {
    io.out(`${res.url}\n`);
    if (res.password) io.err(`password (generated; send it to Ari by DM only): ${res.password}\n`);
    for (const w of res.warnings) io.err(`warning: ${w}\n`);
    for (const a of aliases as { path: string; mode: string; keep_private?: boolean }[]) {
      io.err(`alias: ${a.path} (${a.mode}${a.keep_private ? " keep-private" : ""})\n`);
    }
  }
  if (aliasError) {
    io.err(`share: ${aliasError}\n`);
    return 1;
  }
  return 0;
}

async function cmdUpdate(rest: string[], io: Io, client: () => ShareClient): Promise<number> {
  const p = parse(rest, {
    title: { type: "string" }, description: { type: "string" }, author: { type: "string" }, slug: { type: "string" },
    visibility: { type: "string" }, password: { type: "string" }, expires: { type: "string" },
    "max-downloads": { type: "string" },
    comments: { type: "boolean" }, "no-comments": { type: "boolean" }, locked: { type: "boolean" },
    listed: { type: "boolean" }, unlisted: { type: "boolean" },
    "allow-secret-risk": { type: "boolean" }, json: { type: "boolean" },
  });
  const v = p.values;
  const [rawId, ...paths] = p.positionals;
  if (!rawId) throw usage("usage: share update <id|url> [path...] [options]");
  if (v.visibility && !["public", "unlisted", "password"].includes(String(v.visibility))) {
    throw usage("--visibility must be public, unlisted or password");
  }
  if ([v.comments, v["no-comments"], v.locked].filter(Boolean).length > 1) throw usage("use only one of --comments, --no-comments, --locked");
  if (v.listed && v.unlisted) throw usage("use --listed or --unlisted, not both");

  let maxDownloads: number | null | undefined;
  if (v["max-downloads"] !== undefined) {
    const m = String(v["max-downloads"]).trim().toLowerCase();
    if (m === "none" || m === "null" || m === "unlimited") maxDownloads = null;
    else if (/^\d+$/.test(m) && Number(m) > 0) maxDownloads = Number(m);
    else throw usage("--max-downloads must be a positive number or none");
  }

  const input: UpdateInput = {
    title: v.title as string | undefined,
    description: v.description as string | undefined,
    author: v.author as string | undefined,
    slug: v.slug as string | undefined,
    visibility: v.visibility as Visibility | undefined,
    password: v.password as string | undefined,
    expires_in: v.expires as string | undefined,
    max_downloads: maxDownloads,
    comments: v.locked ? "locked" : v["no-comments"] ? false : v.comments ? true : undefined,
    listed: v.listed ? true : v.unlisted ? false : undefined,
    allow_secret_risk: Boolean(v["allow-secret-risk"]),
  };
  if (paths.length === 1) input.path = paths[0];
  else if (paths.length > 1) input.paths = paths;

  const id = itemIdFrom(rawId);
  const res = await update(client(), id, input, limitsFor(io));
  if (v.json) {
    json(io, res);
    return 0;
  }
  io.out(`${res.url}\n`);
  if (res.previous_id) {
    io.err(`new id: ${res.id} (was ${res.previous_id}); the old address no longer works, so send the new link\n`);
  }
  if (res.password) io.err(`password (generated; send it to Ari by DM only): ${res.password}\n`);
  for (const w of res.warnings) io.err(`warning: ${w}\n`);
  return 0;
}

function normalizeAliasPath(p: string): string {
  const s = p.trim();
  if (/^https?:\/\//.test(s)) return decodeURI(new URL(s).pathname);
  return s.startsWith("/") ? s : `/${s}`;
}

async function cmdAlias(rest: string[], io: Io, client: () => ShareClient): Promise<number> {
  const [sub, ...args] = rest;
  if (sub === "ls") {
    const p = parse(args, { json: { type: "boolean" } });
    const r = await client().listAliases();
    if (p.values.json) return json(io, r), 0;
    if (r.aliases.length === 0) io.out("no aliases\n");
    for (const a of r.aliases) {
      io.out(`${a.id}\t${a.path}${a.prefix ? "/*" : ""}\t-> ${a.item}/${a.file}\t${a.mode}${a.keep_private ? " keep-private" : ""}${a.until ? ` until ${a.until}` : ""}\n`);
    }
    return 0;
  }
  if (sub === "add") {
    const p = parse(args, { redirect: { type: "boolean" }, "keep-private": { type: "boolean" }, until: { type: "string" }, prefix: { type: "boolean" } });
    const [aliasPath, item, file] = p.positionals;
    if (!aliasPath || !item) throw usage("usage: share alias add <path> <item> [file] [--redirect] [--keep-private] [--until <ISO>] [--prefix]");
    if (p.values["keep-private"] && !p.values.redirect) throw usage("--keep-private needs --redirect (serve aliases only work for public items)");
    const r = await client().createAlias({
      path: normalizeAliasPath(aliasPath),
      item: itemIdFrom(item),
      file: file ?? "",
      mode: p.values.redirect ? "redirect" : "serve",
      prefix: Boolean(p.values.prefix),
      until: (p.values.until as string | undefined) ?? null,
      ...(p.values["keep-private"] ? { keep_private: true } : {}),
    });
    json(io, r);
    return 0;
  }
  if (sub === "rm") {
    const p = parse(args, {});
    if (!p.positionals[0]) throw usage("usage: share alias rm <alias id>");
    await client().deleteAlias(p.positionals[0]);
    io.out(`removed alias ${p.positionals[0]}\n`);
    return 0;
  }
  throw usage("usage: share alias add|ls|rm ...");
}
