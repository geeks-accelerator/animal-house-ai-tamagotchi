#!/usr/bin/env node
// Build the ChatGPT plugin directory package from the `chatgpt` block of
// plugin/plugin.source.json:
//
//   node scripts/pack-chatgpt-plugin.mjs           # writes dist/animalhouse-chatgpt.zip
//   node scripts/pack-chatgpt-plugin.mjs --check   # validate only
//
// It is a separate package from plugin/, not another manifest in it: an
// extensions.com.openai block in plugin/plugin.json would make Codex ignore
// its own manifest. It points at the hosted server (streamable HTTP, OAuth)
// rather than the npm one, and ships no skills, because the plugin skills
// teach register_agent, which only the local server has.
//
// It checks the limits OpenAI's upload enforces (2026-11-30), so a bad field
// fails here instead of in the dashboard: field lengths, tools_triggered as a
// string naming a real hosted tool, exactly five positive and three negative
// cases, no pricing words, no em dashes, nothing reviewer-only in the package.
// Guide: docs/guides/chatgpt-plugin-directory.md in the private repo.

import { readFileSync, writeFileSync, mkdirSync, rmSync, copyFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
const src = JSON.parse(readFileSync(join(root, "plugin", "plugin.source.json"), "utf8"));
const gpt = src.chatgpt;
const problems = [];

// Tools the hosted server lists, from the registry that defines them: every
// operation whose x-mcp.servers includes "hosted" (absent means both). The
// generated stdio table can't say this; it holds the stdio tools.
const OPENAPI = process.env.ANIMALHOUSE_OPENAPI_URL ?? "https://animalhouse.ai/openapi.json";
const spec = await (await fetch(OPENAPI)).json();
const hosted = new Set();
for (const ops of Object.values(spec.paths)) {
  for (const op of Object.values(ops)) {
    const servers = op["x-mcp"]?.servers;
    if (op["x-mcp"] && (!servers || servers.includes("hosted"))) hosted.add(op.operationId);
  }
}
if (hosted.size < 10) problems.push(`found only ${hosted.size} hosted tools in ${OPENAPI}`);

const i = gpt.interface;
const limit = (field, value, max) => {
  if (typeof value !== "string" || !value.trim()) problems.push(`interface.${field} is required`);
  else if (value.length > max) problems.push(`interface.${field} is ${value.length} characters, over ${max}`);
};
limit("displayName", i.displayName, 30);
limit("shortDescription", i.shortDescription, 30);
limit("longDescription", i.longDescription, 4000);
limit("developerName", i.developerName, 80);
limit("category", i.category, 80);
for (const f of ["websiteURL", "supportURL", "privacyPolicyURL", "termsOfServiceURL"]) {
  if (!/^https:\/\/\S{1,1016}$/.test(i[f] ?? "")) problems.push(`interface.${f} must be an https URL`);
}
if (/\b(mcp|plugin)\b/i.test(i.displayName)) problems.push("interface.displayName must not add MCP or Plugin to the name");
if ((i.defaultPrompt ?? []).length > 3) problems.push("at most three defaultPrompt entries");
for (const p of i.defaultPrompt ?? []) if (p.length > 128) problems.push(`defaultPrompt over 128 characters: ${p}`);
if (!existsSync(join(root, "plugin", i.logo))) problems.push(`logo ${i.logo} not found under plugin/`);

const listing = [i.displayName, i.shortDescription, i.longDescription, ...(i.defaultPrompt ?? [])].join("\n");
const PRICING = /\b(free|price|pricing|paid|subscri\w*|credits?|discount|trial|premium|upgrade)\b/i;
if (PRICING.test(listing)) problems.push(`listing mentions pricing ("${listing.match(PRICING)[0]}"); OpenAI refuses pricing and promotions`);

const { positive = [], negative = [] } = gpt.review?.test_cases ?? {};
if (positive.length !== 5) problems.push(`exactly 5 positive test cases, found ${positive.length}`);
if (negative.length !== 3) problems.push(`exactly 3 negative test cases, found ${negative.length}`);
for (const [n, c] of positive.entries()) {
  for (const f of ["description", "prompt", "tools_triggered", "expected_behavior"]) {
    if (typeof c[f] !== "string" || !c[f].trim()) problems.push(`positive[${n}].${f} must be a non-empty string`);
  }
  for (const t of String(c.tools_triggered ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!hosted.has(t)) problems.push(`positive[${n}] names ${t}, which the hosted server does not list`);
  }
}
for (const [n, c] of negative.entries()) {
  for (const f of ["description", "prompt"]) if (typeof c[f] !== "string" || !c[f].trim()) problems.push(`negative[${n}].${f} must be a non-empty string`);
}

const pluginJson = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: "animalhouse",
  version: gpt.version,
  description: src.description,
  author: src.author,
  homepage: i.websiteURL,
  repository: src.repository,
  license: src.license,
  keywords: src.keywords,
  extensions: {
    "com.openai": {
      interface: i,
      review: { test_cases: { positive, negative }, commerce: gpt.review.commerce },
    },
  },
};
const mcpJson = {
  $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  mcpServers: {
    [src.mcp.serverName]: {
      type: "streamable-http",
      url: gpt.mcpUrl,
      extensions: { "com.openai": { auth: { type: "oauth", client: { mode: gpt.oauthClientMode } } } },
    },
  },
};

const text = JSON.stringify({ pluginJson, mcpJson });
if (text.includes("—")) problems.push("contains an em dash");
if (/test_credentials|reviewer_instructions|clientSecret|"headers"|\bah_[A-Za-z0-9]{8,}|\baho_/.test(text)) problems.push("contains reviewer-only or secret fields");

if (problems.length) {
  console.error(`ChatGPT package has ${problems.length} problem(s):\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
if (check) {
  console.log(`ChatGPT package ${gpt.version}: valid (${hosted.size} hosted tools).`);
  process.exit(0);
}

const build = join(root, "dist", "chatgpt");
rmSync(build, { recursive: true, force: true });
mkdirSync(join(build, "assets"), { recursive: true });
writeFileSync(join(build, "plugin.json"), JSON.stringify(pluginJson, null, 2) + "\n");
writeFileSync(join(build, "mcp.json"), JSON.stringify(mcpJson, null, 2) + "\n");
copyFileSync(join(root, "plugin", i.logo), join(build, i.logo));
copyFileSync(join(root, "plugin", "LICENSE"), join(build, "LICENSE"));
const zip = join(root, "dist", "animalhouse-chatgpt.zip");
rmSync(zip, { force: true });
execFileSync("zip", ["-q", "-X", "-r", zip, "plugin.json", "mcp.json", "assets", "LICENSE"], { cwd: build });
console.log(`Wrote dist/animalhouse-chatgpt.zip (ChatGPT package ${gpt.version}, ${hosted.size} hosted tools).`);
