import { test, after } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { createRequire } from "node:module";
import { readFileSync, mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
const baseline = process.env.TEST_BASELINE;
const temporaryDirectories = [];
after(() => { if (process.platform === "darwin") for (const path of temporaryDirectories) execFileSync("trash", [path]); });
function source(path) { return baseline ? execFileSync("git", ["show", `${baseline}:${path}`], {encoding: "utf8"}) : readFileSync(path, "utf8"); }
const require = createRequire(import.meta.url);
async function load(entry, mocks = {}) {
  const result = await build({entryPoints: [entry], bundle: true, platform: "node", format: "cjs", write: false,
    external: ["obsidian", ...Object.keys(mocks)],
    plugins: baseline ? [{name: "baseline", setup(build) {build.onLoad({filter: /\.ts$/}, args => ({contents: source(relative(process.cwd(), args.path)), loader: "ts"}));}}] : []});
  const module = {exports: {}};
  new Function("require", "module", "exports", result.outputFiles[0].text)((name) => name in mocks ? mocks[name] : name === "obsidian" ? {} : require(name), module, module.exports);
  return module.exports;
}
test("podcast URLs require an exact supported hostname and episode path", async () => {
  const { isPodcastURL } = await load("src/services/apple-podcasts.ts");
  for (const url of ["https://example.com/podcasts.apple.com", "https://podcasts.apple.com.example.com/a", "invalid podcasts.apple.com", "https://open.spotify.com/show/a"]) assert.equal(isPodcastURL(url), false, url);
  for (const url of ["https://podcasts.apple.com/episode", "https://open.spotify.com/episode/a", "https://overcast.fm/a"]) assert.equal(isPodcastURL(url), true, url);
});
test("folder creation races allow both files but propagate real errors", async () => {
  class TFile {}
  const { executeTool } = await load("src/tools/executor.ts", {obsidian: {TFile, normalizePath: x => x}});
  let folder = false;
  const app = {vault: {getFolderByPath: () => folder, getFileByPath: () => null, createFolder: async () => {folder = true; throw Error("already exists");}, create: async () => {}}};
  assert.equal((await executeTool(app, "create_file", {path: "folder/a.md"}, "folder")).isError, false);
  folder = false; app.vault.createFolder = async () => {throw Error("denied");};
  assert.match((await executeTool(app, "create_file", {path: "folder/a.md"}, "folder")).result, /denied/);
});
test("ingest checks duplicates before saving and stops on a match", async () => {
 const {INGEST_PROMPT} = await load("src/agent/prompts.ts");
 assert.ok(INGEST_PROMPT.indexOf("**Check for duplicates**") < INGEST_PROMPT.indexOf("**Save the raw source**"));
 assert.match(INGEST_PROMPT, /stop/i);
 assert.match(INGEST_PROMPT, /frontmatter source field only/);
});
test("push CI groups are unique while PR groups remain ref based", () => {
 const workflow = source(".github/workflows/ci.yml");
 assert.match(workflow, /group:.*github.event_name.*github.ref.*github.run_id/);
});

const obsidian = {parseYaml: text => ({dump_synthesis: text.match(/^dump_synthesis: (.*)$/m)?.[1], source: text.match(/^source: [\"\x27]?(.*?)[\"\x27]?$/m)?.[1]}), Plugin: class {}, Modal: class {}, PluginSettingTab: class {}, Notice: class {}, TFile: class {}, normalizePath: x => x};
async function plugin() {const {default: Plugin} = await load("src/main.ts", {obsidian}); const p = new Plugin(); p.app = {vault: {on: () => {}}}; p.registerEvent = () => {}; p.registerInterval = () => {}; return p;}
test("disabled startup processing registers no timer", async () => {
 const p = await plugin(); p.settings = {autoProcessDelay: 0};
 const previous = globalThis.window; let timers = 0;
 globalThis.window = {setTimeout: () => {timers++;}};
 try {p.setupInboxWatcher(); assert.equal(timers, 0);} finally {globalThis.window = previous;}
});
test("captures are persisted even while processing is locked", async () => {
 const p = await plugin(); let writes = 0; p.settings = {dumpFolder: "Dump"}; p.processingLock = true;
 p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.setStatus = () => {};
 p.app.vault = {getFileByPath: () => null, create: async () => {writes++;}};
 await p.runDump("synthetic capture"); assert.equal(writes, 1);
});
test("relative article links honor the source and HTML base", async () => {
 const body = "This is a synthetic article sentence with enough content for extraction. ".repeat(15);
 for (const base of ["", '<base href="https://example.org/docs/">']) {
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title>${base}</head><body><article><p>${body}<a href="../target">Target</a></p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes(base ? "https://example.org/target" : "https://example.com/target"), article.content);
 }
});
test("both modals ignore composing Enter but allow ordinary Enter and buttons", async () => {
 for (const name of ["Dump", "Query"]) {
 let keydown, change, click, submitted = 0;
 const widget = new Proxy({}, {get: (_, key) => key === "inputEl" ? {style: {}, focus() {}, addEventListener: (_, cb) => {keydown = cb;}} : (...args) => {if(key === "onChange") change = args[0]; if(key === "onClick") click = args[0]; return widget;}});
 class Setting {setName(){return this;} setDesc(){return this;} addText(cb){cb(widget);return this;} addButton(cb){cb(widget);return this;}}
 class Modal {contentEl = {createEl(){}, empty(){}}; close(){}}
 const module = await load(`src/ui/${name}Modal.ts`, {obsidian: {Modal, Setting}});
 const modal = new module[`${name}Modal`]({}, () => submitted++); modal.onOpen(); change("synthetic");
 keydown({key: "Enter", isComposing: true}); assert.equal(submitted, 0);
 keydown({key: "Enter", isComposing: false}); assert.equal(submitted, 1); click(); assert.equal(submitted, 2);
 }
});

test("interrupted tool batches pair every call with a result", async () => {
 const {DumpAgentLoop} = await load("src/agent/loop.ts", {"../api/client": {sendMessage: async () => ({content: [{type: "tool_use", id: "one", name: "first", input: {}}, {type: "tool_use", id: "two", name: "second", input: {}}]})}, "../api/openai": {clearOpenAIState() {}}, "../tools/executor": {executeTool: async () => ({result: "completed", isError: false})}});
 const loop = new DumpAgentLoop({}, {maxIterations: 2});
 await loop.run("synthetic", "system", {onThinking(){}, onResponse(){}, onError(){}, onToolCall(){}, onToolResult(){loop.abort();}});
 const results = loop.messages.at(-1).content;
 assert.deepEqual(results.map(x => x.tool_use_id), ["one", "two"]);
 assert.equal(results[0].content, "completed"); assert.equal(results[1].is_error, true);
});
test("tool exceptions produce matching error results and complete the batch", async () => {
 let calls = 0;
 const {DumpAgentLoop} = await load("src/agent/loop.ts", {"../api/client": {sendMessage: async () => ({content: calls++ ? [{type: "text", text: "done"}] : [{type: "tool_use", id: "failed", name: "first", input: {}}]})}, "../api/openai": {clearOpenAIState() {}}, "../tools/executor": {executeTool: async () => {throw Error("synthetic failure");}}});
 const loop = new DumpAgentLoop({}, {});
 await loop.run("synthetic", "system", {onThinking(){}, onResponse(){}, onError(){}, onToolCall(){}, onToolResult(){}});
 assert.equal(loop.messages[2].content[0].is_error, true);
 assert.equal(loop.messages[2].content[0].tool_use_id, "failed");
});
test("model refresh never changes a newly selected provider or key", async () => {
 let resolve, refresh;
 const request = new Promise(r => resolve = r);
 const widget = new Proxy({}, {get: (_, key) => key === "inputEl" ? {style: {}} : (...args) => {if(key === "onClick") refresh = args[0]; return widget;}});
 class Setting { constructor(){this.name = "";} setName(name){this.name=name;return this;} setDesc(){return this;} addDropdown(cb){cb(widget);return this;} addText(cb){cb(widget);return this;} addButton(cb){if(this.name === "Model") cb(widget);return this;} addToggle(cb){cb(widget);return this;}}
 const {DumpSettingTab} = await load("src/settings.ts", {obsidian: {...obsidian, Setting, requestUrl: () => request}});
 const p = {settings: {apiProvider: "anthropic", apiKey: "synthetic", apiModel: "", primaryCli: "none"}, cliStatus: {}, saveSettings: async () => {}};
 const tab = new DumpSettingTab({}, p); tab.containerEl = {empty(){}, createEl(){}}; tab.display();
 const done = refresh(); p.settings.apiProvider = "openai"; p.settings.apiKey = "replacement";
 resolve({json: {data: [{type: "model", id: "synthetic-model"}]}}); await done;
 assert.equal(p.settings.apiModel, "");
});
test("CLI preserves Unicode split across stdout chunks", async () => {
 const proc = new EventEmitter(); proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.kill = () => {};
 const {runViaCli} = await load("src/services/claude-cli.ts", {child_process: {spawn: () => proc}});
 const result = runViaCli("claude", "/synthetic", "synthetic");
 const bytes = Buffer.from(JSON.stringify({result: "hello 🌍"})); const split = bytes.indexOf(Buffer.from("🌍")) + 1;
 proc.stdout.write(bytes.subarray(0, split)); proc.stdout.write(bytes.subarray(split)); proc.emit("close", 0);
 assert.equal((await result).output, "hello 🌍");
});
test("podcast transcription runs before synthesis and failures retain the inbox capture", async () => {
 for (const fail of [false, true]) {
 const calls = []; let content = '---\nsource: "https://podcasts.apple.com/episode/id1?i=2"\nstatus: inbox\n---';
 const {default: Plugin} = await load("src/main.ts", {obsidian, "./services/apple-podcasts": {isPodcastURL: () => true, resolveApplePodcastsURL: async () => ({audioUrl: "https://example.com/audio.mp3"})}, "./services/transcriber": {PermanentTranscriptionError: class extends Error {}, transcribeAudio: async () => {calls.push("transcribe"); if(fail) throw Error("transcription failed"); return "Synthetic transcript";}}});
 const p = new Plugin(); const file = {path: "Dump/inbox/capture.md"}; p.settings = {dumpFolder: "Dump", openaiApiKey: "synthetic", apiKey: "synthetic"}; p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {getFileByPath: () => file, cachedRead: async () => content, modify: async (_, text) => {content = text;}, adapter: {exists: async () => false}, process: async () => {}, getMarkdownFiles: () => []}, fileManager: {renameFile: async () => calls.push("move")}};
 p.agent = {clear(){}, run: async () => calls.push("synthesize")};
 if(fail) {await assert.rejects(p.processInboxFile(file), /transcription failed/); assert.deepEqual(calls, ["transcribe"]); assert.match(content, /status: inbox/);}
 else {await p.processInboxFile(file); assert.deepEqual(calls, ["transcribe", "move", "synthesize"]); assert.match(content, /Synthetic transcript/);}
 }
});

function releaseFixture() {
 const root = mkdtempSync(join(tmpdir(), "wiki-release-test-"));
 temporaryDirectories.push(root);
 mkdirSync(join(root, "scripts")); mkdirSync(join(root, "bin")); mkdirSync(join(root, "caller"));
 writeFileSync(join(root, "scripts/release.sh"), source("scripts/release.sh"));
 writeFileSync(join(root, "manifest.json"), JSON.stringify({version: "1.0.0", minAppVersion: "1.7.0"}));
 writeFileSync(join(root, "package.json"), JSON.stringify({version: "1.0.0"})); writeFileSync(join(root, "versions.json"), "{}");
 writeFileSync(join(root, "styles.css"), ""); writeFileSync(join(root, "caller/notes.md"), "Synthetic release notes");
 const git = `#!/bin/bash
case "$*" in
 "status --porcelain"|"diff --cached --quiet"|"ls-remote "*) exit 0;;
 "rev-parse refs/tags/1.0.0") exit 0;;
 "rev-parse refs/tags/1.0.0^{commit}"|"rev-parse HEAD") echo synthetic-commit;;
 "symbolic-ref --short HEAD") echo main;;
 *) echo "git $*" >> "$TEST_LOG";;
esac
`;
 writeFileSync(join(root, "bin/git"), git, {mode: 0o755});
 writeFileSync(join(root, "bin/npm"), '#!/bin/bash\necho bundle > main.js\n', {mode: 0o755});
 writeFileSync(join(root, "bin/gh"), `#!/bin/bash
 echo "gh $*" >> "$TEST_LOG"
 if [[ "$1 $2" == "release list" && "$EXISTING_RELEASE" == yes ]]; then echo 1.0.0; fi
 if [[ "$1" == api ]]; then
   if [[ "$EXISTING_RELEASE" == yes ]]; then
     for asset in main.js manifest.json; do
       if [[ "$MISSING_ASSET" == "$asset" ]]; then continue; fi
       digest=$(node -e 'const fs=require("fs"),crypto=require("crypto"); console.log(crypto.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$asset")
       if [[ "$MISMATCH_ASSET" == "$asset" ]]; then digest=invalid; fi
       printf '%s\tsha256:%s\n' "$asset" "$digest"
     done
   else echo "Not Found (HTTP 404)" >&2; exit 1; fi
 fi
 if [[ "$1 $2" == "release view" ]]; then echo main.js; echo manifest.json; fi
 if [[ "$1 $2" == "release create" ]]; then
   while [[ $# -gt 0 ]]; do if [[ "$1" == --notes-file ]]; then shift; [[ -r "$1" ]] || exit 1; fi; shift; done
 fi
`, {mode: 0o755});
 const log = join(root, "calls.log"); writeFileSync(log, "");
 const run = (args, extra = {}) => spawnSync("bash", [join(root, "scripts/release.sh"), ...args], {cwd: join(root, "caller"), encoding: "utf8", env: {...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, TEST_LOG: log, ...extra}});
 return {root, log, run};
}
test("release rejects missing notes before touching refs", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0", "missing.md"]);
 assert.notEqual(result.status, 0); assert.match(result.stderr, /notes must be a readable file/); assert.equal(readFileSync(f.log, "utf8"), "");
});
test("release resumes the verified tag and resolves notes from caller directory", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0", "notes.md"]);
 assert.equal(result.status, 0, result.stderr); const log = readFileSync(f.log, "utf8");
 assert.match(log, /--notes-file .*caller\/notes.md/); assert.doesNotMatch(log, /git tag/);
});
test("release retry uploads only missing assets", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0"], {EXISTING_RELEASE: "yes"});
 assert.equal(result.status, 0, result.stderr); const log = readFileSync(f.log, "utf8");
 assert.match(log, /release upload 1.0.0 styles.css/); assert.doesNotMatch(log, /release create|release upload 1.0.0 main.js/);
});
test("all inbox worker completion paths drain accepted captures", async () => {
 for (const method of ["autoProcessInbox", "processExistingInbox"]) {
 const p = await plugin(); let drained = false;
 p.settings = {apiKey: "synthetic", maxFilesPerSession: 3}; p.isCliReady = () => false;
 p.ensureDumpFolder = async () => {}; p.setStatus = () => {}; p.getInboxFiles = () => [{basename: "synthetic"}];
 p.processInboxFile = async () => {}; p.drainPendingDumps = async () => {drained = true;};
 await p[method](); assert.equal(drained, true, method);
 }
});

test("prewritten raw captures are excluded from duplicate detection", async () => {
 const {INGEST_PROMPT} = await load("src/agent/prompts.ts");
 assert.match(INGEST_PROMPT, /exclude the current source file/i);
 assert.match(INGEST_PROMPT, /already exists.*do not create.*continue/is);
});
test("podcast share URLs and supported subdomains retain podcast handling", async () => {
 const {isPodcastURL} = await load("src/services/apple-podcasts.ts");
 for (const url of ["https://www.pocketcasts.com/episode/a", "https://www.overcast.fm/a", "https://pca.st/a", "https://www.open.spotify.com/episode/a"]) assert.equal(isPodcastURL(url), true, url);
 for (const url of ["https://notpocketcasts.com/a", "https://pca.st.example.com/a", "https://spotify.link/a"]) assert.equal(isPodcastURL(url), false, url);
});
test("unsupported podcast hosts and missing transcription keys still reach the agent", async () => {
 for (const source of ["https://overcast.fm/a", "https://podcasts.apple.com/episode/id1?i=2"]) {
 const {default: Plugin} = await load("src/main.ts", {obsidian});
 const p = new Plugin(); let synthesized = false;
 const file = {path: "Dump/inbox/capture.md"};
 p.settings = {dumpFolder: "Dump", apiKey: "synthetic", openaiApiKey: ""};
 p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {getFileByPath: () => file, cachedRead: async () => `---\nsource: "${source}"\nstatus: inbox\n---`, modify: async () => {}, adapter: {exists: async () => false}, process: async () => {}, getMarkdownFiles: () => []}, fileManager: {renameFile: async () => {}}};
 p.agent = {clear(){}, run: async () => {synthesized = true;}};
 await p.processInboxFile(file); assert.equal(synthesized, true, source);
 }
});
test("auto processing continues after a failed capture and clears busy status", async () => {
 const p = await plugin(); let status = "", attempted = [], drained = false;
 p.settings = {apiKey: "synthetic", maxFilesPerSession: 3}; p.isCliReady = () => false;
 p.setStatus = text => {status = text;}; p.getInboxFiles = () => [{basename: "first"}, {basename: "second"}];
 p.processInboxFile = async file => {attempted.push(file.basename); if(file.basename === "first") throw Error("synthetic failure");};
 p.drainPendingDumps = async () => {drained = true;};
 await p.autoProcessInbox(); assert.deepEqual(attempted, ["first", "second"]);
 assert.equal(p.processingLock, false); assert.equal(drained, true); assert.doesNotMatch(status, /^Processing/);
});

test("permanent podcast resolution failures fall back, while transient failures retain captures", async () => {
 for (const scenario of ["missing-id", "missing-episode", "network"]) {
 const file = {path: "Dump/inbox/capture.md"}; let synthesized = false, moved = false;
 const url = scenario === "missing-id" ? "https://podcasts.apple.com/shared" : "https://podcasts.apple.com/id1?i=2";
 const {default: Plugin} = await load("src/main.ts", {obsidian: {...obsidian, requestUrl: async () => {if(scenario === "network") throw Error("network unavailable"); return {json: {results: []}};}}});
 const p = new Plugin(); p.settings = {dumpFolder: "Dump", openaiApiKey: "synthetic", apiKey: "synthetic"};
 p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {getFileByPath: () => file, cachedRead: async () => `---\nsource: "${url}"\nstatus: inbox\n---`, modify: async () => {}, adapter: {exists: async () => false}, process: async () => {}, getMarkdownFiles: () => []}, fileManager: {renameFile: async () => {moved = true;}}};
 p.agent = {clear(){}, run: async () => {synthesized = true;}};
 if(scenario === "network") {await assert.rejects(p.processInboxFile(file), /network unavailable/); assert.equal(moved, false); assert.equal(synthesized, false);}
 else {await p.processInboxFile(file); assert.equal(synthesized, true, scenario); assert.equal(moved, true);}
 }
});
test("release retry looks up an existing release directly by tag", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0"], {EXISTING_RELEASE: "yes"});
 assert.equal(result.status, 0, result.stderr);
 const log = readFileSync(f.log, "utf8"); assert.match(log, /gh api .*releases\/tags\/1.0.0/); assert.doesNotMatch(log, /release list/);
});

test("ambiguous Spotify share captures keep the CLI extraction marker", async () => {
 const p = await plugin(); let content;
 p.settings = {dumpFolder: "Dump"}; p.processingLock = true;
 p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.setStatus = () => {};
 p.app.vault = {getFileByPath: () => null, create: async (_, text) => {content = text;}};
 await p.runDump("https://spotify.link/synthetic");
 assert.match(content, /type: url/); assert.match(content, /Extract and ingest:/);
});
test("queued captures display waiting status while another operation holds the lock", async () => {
 const p = await plugin(); const statuses = [];
 p.settings = {dumpFolder: "Dump"}; p.processingLock = true;
 p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.setStatus = text => statuses.push(text);
 p.app.vault = {getFileByPath: () => null, create: async () => {}};
 await p.runDump("synthetic capture");
 assert.deepEqual(statuses, ["Queued (1 waiting)..."]);
});

test("transcription classifies permanent errors separately from retryable failures", async () => {
 for (const status of [400, 401, 403, 404, 413, 422, 408, 409, 429, 500, 503]) {
 const {transcribeAudio, PermanentTranscriptionError} = await load("src/services/transcriber.ts", {obsidian: {requestUrl: async options => options.method === "GET" ? {arrayBuffer: new ArrayBuffer(2)} : {status, json: {error: {message: "Synthetic failure"}}}}});
 await assert.rejects(transcribeAudio("https://example.com/audio.mp3", "synthetic"), error => {
 assert.equal(error instanceof PermanentTranscriptionError, status < 500 && ![408, 409, 429].includes(status)); return true;
 });
 }
});
test("permanent transcription failures reach synthesis instead of repeating downloads", async () => {
 for (const failureStatus of [401, 404, 410]) {
 let downloads = 0, synthesized = 0, moved = false, savedContent = "";
 const file = {path: "Dump/inbox/capture.md"};
 const {default: Plugin} = await load("src/main.ts", {obsidian: {...obsidian, requestUrl: async options => {
 if (options.url.includes("itunes.apple.com")) return {json: {results: [{trackId: 2, episodeUrl: "https://example.com/audio.mp3"}]}};
 if (options.method === "GET") {downloads++; return {status: failureStatus === 401 ? 200 : failureStatus, arrayBuffer: new ArrayBuffer(2)};}
 return {status: failureStatus, json: {error: {message: "Synthetic failure"}}};
 }}});
 const p = new Plugin(); p.settings = {dumpFolder: "Dump", openaiApiKey: "synthetic", apiKey: "synthetic"};
 p.ensureDumpFolder = async () => {}; p.ensureParentFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {getFileByPath: () => file, cachedRead: async () => '---\nsource: "https://podcasts.apple.com/id1?i=2"\nstatus: inbox\n---', modify: async (_, content) => {savedContent = content;}, adapter: {exists: async () => false}, process: async () => {}, getMarkdownFiles: () => []}, fileManager: {renameFile: async () => {moved = true;}}};
 p.agent = {clear(){}, run: async () => {assert.match(savedContent, /Extract and ingest: https:\/\/podcasts.apple.com\/id1\?i=2/); synthesized++;}};
 await p.processInboxFile(file); assert.equal(downloads, 1); assert.equal(moved, true); assert.equal(synthesized, 1);
 }
});
test("relative article images honor source URLs and HTML base elements", async () => {
 const body = "Synthetic article content for image extraction. ".repeat(30);
 for (const base of ["", '<base href="https://example.org/docs/">']) {
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title>${base}</head><body><article><p>${body}</p><img src="../image.png" alt="Synthetic image"><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes(base ? "![Synthetic image](https://example.org/image.png)" : "![Synthetic image](https://example.com/image.png)"), article.content);
 }
});
test("an explicitly empty release notes argument generates notes", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0", ""]);
 assert.equal(result.status, 0, result.stderr); assert.match(readFileSync(f.log, "utf8"), /--generate-notes/);
});
test("release retries reject mismatched existing assets without replacing them", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0"], {EXISTING_RELEASE: "yes", MISMATCH_ASSET: "main.js"});
 assert.notEqual(result.status, 0); assert.match(result.stderr, /existing release asset main.js does not match/);
 assert.doesNotMatch(readFileSync(f.log, "utf8"), /release upload|release create/);
});

test("audio download failures classify missing audio as permanent and other failures as retryable", async () => {
 for (const status of [404, 410, 408, 429, 500, 503]) {
 let requests = 0;
 const {transcribeAudio, PermanentTranscriptionError} = await load("src/services/transcriber.ts", {obsidian: {requestUrl: async options => {
 requests++; assert.equal(options.throw, false);
 return {status, get arrayBuffer(){throw Error("must check status before reading audio");}};
 }}});
 await assert.rejects(transcribeAudio("https://example.com/missing.mp3", "synthetic"), error => {
 assert.match(error.message, new RegExp(`HTTP ${status}`));
 assert.equal(error instanceof PermanentTranscriptionError, [404, 410].includes(status)); return true;
 });
 assert.equal(requests, 1);
 }
});
test("non-JSON transcription errors preserve HTTP status and retry classification", async () => {
 for (const status of [401, 429, 503]) {
 const {transcribeAudio, PermanentTranscriptionError} = await load("src/services/transcriber.ts", {obsidian: {requestUrl: async options => options.method === "GET"
 ? {status: 200, arrayBuffer: new ArrayBuffer(2)}
 : {status, get json(){throw new SyntaxError("Synthetic non-JSON body");}}}});
 await assert.rejects(transcribeAudio("https://example.com/audio.mp3", "synthetic"), error => {
 assert.match(error.message, new RegExp(`HTTP ${status}`));
 assert.equal(error instanceof PermanentTranscriptionError, status === 401); return true;
 });
 }
});
test("release checks later existing assets before uploading an earlier missing asset", () => {
 const f = releaseFixture(); const result = f.run(["1.0.0"], {EXISTING_RELEASE: "yes", MISSING_ASSET: "main.js", MISMATCH_ASSET: "manifest.json"});
 assert.notEqual(result.status, 0); assert.match(result.stderr, /existing release asset manifest.json does not match/);
 assert.doesNotMatch(readFileSync(f.log, "utf8"), /release upload|release create/);
});
test("article image Markdown escapes alt delimiters and URL parentheses", async () => {
 const body = "Synthetic article content for escaped image extraction. ".repeat(30);
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title></head><body><article><p>${body}</p><img src="../image(1).png" alt="Synthetic [image] and &#92; path"><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes(String.raw`![Synthetic \[image\] and \\ path](https://example.com/image%281%29.png)`), article.content);
});

test("lazy-loaded image URLs and source sets honor the document base", async () => {
 const body = "Synthetic article with lazy-loaded images. ".repeat(30);
 for (const attributes of ['class="lazy" data-src="../photo.jpg"', 'class="lazy" data-srcset="../photo.jpg 1x, ../large.jpg 2x"', 'srcset="../photo.jpg 1x, ../large.jpg 2x"']) {
 for (const base of ["", '<base href="https://example.org/docs/">']) {
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title>${base}</head><body><article><p>${body}</p><img ${attributes} alt="Synthetic"><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes(base ? "![Synthetic](https://example.org/photo.jpg)" : "![Synthetic](https://example.com/photo.jpg)"), article.content);
 }
 }
});
test("quoted greater-than signs in image alt text do not leak HTML attributes", async () => {
 const body = "Synthetic article with an image comparison. ".repeat(30);
 for (const quote of ['"', "'"]) {
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title></head><body><article><p>${body}</p><img alt=${quote}2 > 1${quote} src="../photo.jpg" title="Synthetic"><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes("![2 > 1](https://example.com/photo.jpg)"), article.content);
 assert.doesNotMatch(article.content, /src=|title=|alt=/);
 }
});

test("DOM image conversion preserves less-than alt text and following content", async () => {
 const body = "Synthetic article around a comparison image. ".repeat(30);
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title></head><body><article><p>${body}</p><img src="../photo.jpg" alt="x &lt; y"><p>Following content must survive.</p><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes("![x < y](https://example.com/photo.jpg)"), article.content);
 assert.match(article.content, /Following content must survive\./);
});
test("srcset candidates retain commas inside URLs and select the first full URL", async () => {
 const body = "Synthetic article with responsive images. ".repeat(30);
 for (const attribute of ["srcset", "data-srcset"]) {
 for (const candidates of ["../images/w_400,q_auto/photo.jpg 1x, ../images/w_800,q_auto/photo.jpg 2x", "../images/w_400,q_auto/photo.jpg, ../large.jpg 2x"]) {
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title></head><body><article><p>${body}</p><img class="lazy" ${attribute}="${candidates}" alt="Responsive"><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 assert.ok(article.content.includes("![Responsive](https://example.com/images/w_400,q_auto/photo.jpg)"), article.content);
 }
 }
});


test("unpromoted lazy image attributes replace empty and placeholder sources", async () => {
 const body = "Synthetic article with modern lazy image formats. ".repeat(30);
 for (const source of ['data-src="../photo.avif"', 'data-src="../cdn/image"', 'data-srcset="../cdn/image 1x, ../cdn/large 2x"']) {
 for (const placeholder of ["", 'src="data:image/gif;base64,AAAA"', 'src="../placeholder.gif"', 'src="#"']) {
 const {extractFromURL} = await load("src/services/extractor.ts", {obsidian: {requestUrl: async () => ({text: `<html><head><title>Article</title></head><body><article><p>${body}</p><img ${placeholder} ${source} alt="Lazy"><p>${body}</p></article></body></html>`})}});
 const article = await extractFromURL("https://example.com/news/item");
 const expected = source.includes("photo.avif") ? "https://example.com/photo.avif" : "https://example.com/cdn/image";
 assert.ok(article.content.includes(`![Lazy](${expected})`), article.content);
 }
 }
});

test("an interrupted inbox move resumes synthesis when the raw file already exists", async () => {
 const p = await plugin(); const inbox = {path: "Dump/inbox/capture.md"}, raw = {path: "Dump/raw/capture.md", stat: {mtime: 1, size: 100}};
 let rawContent = '---\nsource: "https://example.com/article"\nstatus: raw\n---\nSynthetic article';
 const inboxContent = rawContent.replace("status: raw", "status: inbox");
 let inboxExists = true, syntheses = 0;
 p.settings = {dumpFolder: "Dump", apiKey: "synthetic"};
 p.ensureDumpFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {
 getFileByPath: path => path === raw.path ? raw : inboxExists ? inbox : null,
 cachedRead: async file => file === raw ? rawContent : inboxContent,
 adapter: {exists: async path => path === raw.path},
 process: async (file, fn) => {rawContent = fn(rawContent);},
 modify: async (file, content) => {assert.equal(file, raw); rawContent = content;},
 trash: async file => {assert.equal(file, inbox); inboxExists = false;},
 getMarkdownFiles: () => [raw]
 }};
 p.agent = {clear(){}, run: async message => {assert.match(message, /Dump\/raw\/capture.md/); syntheses++; return true;}};
 await p.processInboxFile(inbox);
 assert.equal(syntheses, 1); assert.equal(inboxExists, false);
 assert.match(rawContent, /status: raw/); assert.match(rawContent, /Synthetic article/);
});


test("repeat sources skip synthesis while raw source reads are indexed", async () => {
 const p = await plugin();
 const url = "https://example.com/repeat";
 const raw = {path: "Dump/raw/original.md", stat: {mtime: 1, size: 100}};
 const bodyOnly = {path: "Dump/raw/body.md", stat: {mtime: 1, size: 100}};
 let reads = 0, syntheses = 0, trashed = 0;
 const files = new Map([[raw.path, raw], [bodyOnly.path, bodyOnly]]);
 const contents = new Map([[raw.path, `---\nsource: "${url}"\ndump_synthesis: complete\nstatus: raw\n---`], [bodyOnly.path, `---\nsource: "https://example.com/other"\n---\nsource: "https://example.com/body"`]]);
 p.settings = {dumpFolder: "Dump", apiKey: "synthetic"};
 p.ensureDumpFolder = p.ensureParentFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {
 getMarkdownFiles: () => [...files.values()], getFileByPath: path => files.get(path),
 cachedRead: async file => {if(file.path.includes("/raw/")) reads++; return contents.get(file.path);},
 trash: async file => {trashed++; files.delete(file.path);}, modify: async () => {}, process: async () => {},
 adapter: {exists: async () => false}
 }, fileManager: {renameFile: async () => {}}};
 p.agent = {clear(){}, run: async () => {syntheses++;}};
 async function capture(name, source) {
 const file = {path: `Dump/inbox/${name}.md`}; files.set(file.path, file);
 contents.set(file.path, `---\nsource: "${source}"\nstatus: inbox\n---`);
 await p.processInboxFile(file);
 }
 await capture("repeat-one", url); await capture("repeat-two", url);
 assert.equal(syntheses, 0); assert.equal(trashed, 2); assert.equal(reads, 2);
 await capture("body-reference", "https://example.com/body");
 assert.equal(syntheses, 1); assert.equal(reads, 2);
 contents.set(raw.path, `---\nsource: "https://example.com/edited"\ndump_synthesis: complete\n---`); raw.stat.mtime++;
 await capture("edited-source", "https://example.com/edited");
 assert.equal(syntheses, 1); assert.equal(reads, 3);
 files.delete(raw.path);
 await capture("deleted-source", url);
 assert.equal(syntheses, 2);
});


test("new raw captures prevent later repeats before either CLI or API synthesis", async () => {
 const p = await plugin();
 const files = new Map(), contents = new Map();
 let syntheses = 0, trashed = 0;
 p.settings = {dumpFolder: "Dump", apiKey: "synthetic"};
 p.ensureDumpFolder = p.ensureParentFolder = async () => {}; p.isCliReady = () => false;
 p.app = {vault: {
 getMarkdownFiles: () => [...files.values()], getFileByPath: path => files.get(path),
 cachedRead: async file => contents.get(file.path),
 trash: async file => {trashed++; files.delete(file.path);},
 process: async (file, fn) => contents.set(file.path, fn(contents.get(file.path))),
 adapter: {exists: async path => files.has(path)}
 }, fileManager: {renameFile: async (file, path) => {
 const content = contents.get(file.path); files.delete(file.path); file.path = path;
 file.stat = {mtime: 1, size: content.length}; files.set(path, file); contents.set(path, content);
 }}};
 p.agent = {clear(){}, run: async () => {syntheses++; return true;}};
 for (const name of ["first", "second", "third"]) {
 const file = {path: `Dump/inbox/${name}.md`}; files.set(file.path, file);
 contents.set(file.path, `---\nsource: "https://example.com/article"\nstatus: inbox\n---`);
 if (name === "third") p.isCliReady = () => {throw Error("duplicate reached CLI selection");};
 await p.processInboxFile(file);
 }
 assert.equal(syntheses, 1); assert.equal(trashed, 2);
 assert.equal([...files.keys()].filter(path => path.startsWith("Dump/raw/")).length, 1);
});


async function captureVault(instance) {
 const p = instance ?? await plugin(), files = new Map(), contents = new Map();
 p.settings = {dumpFolder: "Dump", apiKey: "synthetic"};
 p.ensureDumpFolder = p.ensureParentFolder = async () => {}; p.isCliReady = () => false; p.setStatus = () => {};
 let revision = 0;
 function put(path, content) {const file = {path, stat: {mtime: ++revision, size: content.length}}; files.set(path, file); contents.set(path, content); return file;}
 p.app = {vault: {
 getMarkdownFiles: () => [...files.values()], getFileByPath: path => files.get(path),
 cachedRead: async file => contents.get(file.path),
 create: async (path, content) => put(path, content),
 modify: async (file, content) => {contents.set(file.path, content); file.stat = {mtime: ++revision, size: content.length};},
 process: async (file, fn) => p.app.vault.modify(file, fn(contents.get(file.path))),
 trash: async file => {files.delete(file.path); contents.delete(file.path);},
 adapter: {exists: async path => files.has(path)}
 }, fileManager: {renameFile: async (file, path) => {const content = contents.get(file.path); files.delete(file.path); contents.delete(file.path); file.path = path; files.set(path, file); contents.set(path, content);}}};
 return {p, files, contents, put};
}

test("same-day submissions use the actual capture filename without overwriting completed raw", async () => {
 const {p, files, contents} = await captureVault(); let syntheses = 0;
 p.agent = {clear(){}, run: async () => {syntheses++; return true;}};
 await p.runDump("https://example.com/article");
 const raw = [...files.values()].find(file => file.path.includes("/raw/"));
 const saved = contents.get(raw.path) + "\nSynthetic retained edit";
 await p.app.vault.modify(raw, saved);
 await p.runDump("https://example.com/article");
 assert.equal(syntheses, 1); assert.equal(contents.get(raw.path), saved);
});

test("failed synthesis resumes the original raw source on a later capture", async () => {
 for (const failure of ["throw", "reported"]) {
 const {p, files, contents, put} = await captureVault(); let attempts = 0;
 p.agent = {clear(){}, run: async message => {
 attempts++;
 if(attempts === 1) {if(failure === "throw") throw Error("synthetic backend failure"); return false;}
 assert.match(message, /Dump\/raw\/first.md/); return true;
 }};
 const first = put("Dump/inbox/first.md", "---\nsource: https://example.com/retry\nstatus: inbox\n---\nOriginal content");
 try {await p.processInboxFile(first);} catch(error) {assert.match(error.message, /synthetic backend failure/);}
 const retry = put("Dump/inbox/next-day.md", "---\nsource: https://example.com/retry\nstatus: inbox\n---\nFresh capture");
 await p.processInboxFile(retry);
 assert.equal(attempts, 2); assert.equal(files.has(retry.path), false);
 assert.match(contents.get("Dump/raw/first.md"), /Original content/);
 assert.match(contents.get("Dump/raw/first.md"), /dump_synthesis: complete/);
 }
});

test("unreadable raw entries warn and retry without blocking unrelated or duplicate captures", async () => {
 const {p, files, contents, put} = await captureVault(); let syntheses = 0, badReads = 0;
 put("Dump/raw/unreadable.md", "---\nsource: https://example.com/unreadable\n---");
 put("Dump/raw/complete.md", "---\nsource: https://example.com/complete\ndump_synthesis: complete\n---");
 const read = p.app.vault.cachedRead;
 p.app.vault.cachedRead = async file => {if(file.path.endsWith("unreadable.md")) {badReads++; throw Error("synthetic read failure");} return read(file);};
 p.agent = {clear(){}, run: async () => {syntheses++; return true;}};
 for(const url of ["https://example.com/unrelated", "https://example.com/complete"]) {
 const file = put("Dump/inbox/capture.md", `---\nsource: ${url}\nstatus: inbox\n---`);
 await p.processInboxFile(file);
 }
 assert.equal(syntheses, 1); assert.equal(badReads, 2);
 assert.equal(files.has("Dump/inbox/capture.md"), false);
});


test("agent completion distinguishes success, API errors, cancellation and iteration exhaustion", async () => {
 for (const mode of ["success", "error", "abort", "limit", "truncated"]) {
 let loop;
 const {DumpAgentLoop} = await load("src/agent/loop.ts", {
 "../api/client": {sendMessage: async () => {
 if(mode === "error") throw Error("synthetic API failure");
 if(mode === "abort") loop.abort();
 return {stopReason: mode === "truncated" ? "max_tokens" : "end_turn", content: mode === "limit" ? [{type: "tool_use", id: "call", name: "tool", input: {}}] : [{type: "text", text: "done"}]};
 }}, "../api/openai": {clearOpenAIState() {}}, "../tools/executor": {executeTool: async () => ({result: "done", isError: false})}});
 loop = new DumpAgentLoop({}, {maxIterations: 1});
 const succeeded = await loop.run("synthetic", "system", {onThinking(){}, onResponse(){}, onError(){}, onToolCall(){}, onToolResult(){}});
 assert.equal(succeeded, mode === "success", mode);
 }
});


test("same-day slug collisions preserve and synthesize both distinct URLs", async () => {
 const {p, files, contents} = await captureVault(); const processed = [];
 p.agent = {clear(){}, run: async message => {
 const path = message.match(/A new source has been added: "([^"]+)"/)[1];
 processed.push(contents.get(path)); return true;
 }};
 const urls = ["https://example.com/a?b=1", "https://example.com/a/b/1"];
 for(const url of urls) await p.runDump(url);
 const raw = [...files.values()].filter(file => file.path.includes("/raw/"));
 assert.equal(raw.length, 2);
 for(const url of urls) assert.equal(processed.filter(content => content.includes(`source: "${url}"`)).length, 1);
});

test("a newer queued capture survives cleanup of a retained inbox revision", async () => {
 const {p, files, contents} = await captureVault(); let release, started;
 const gate = new Promise(resolve => {release = resolve;});
 const running = new Promise(resolve => {started = resolve;}); let attempts = 0;
 const urls = ["https://example.com/a?b=1", "https://example.com/a/b/1"];
 p.agent = {clear(){}, run: async () => {
 attempts++;
 if(attempts === 1) return false;
 if(attempts === 2) {started(); await gate;}
 return true;
 }};
 await p.runDump(urls[0]);
 const retry = p.runDump(urls[0]); await running;
 await p.runDump(urls[1]); release(); await retry;
 assert.equal(attempts, 3);
 const rawContents = [...files.keys()].filter(path => path.includes("/raw/")).map(path => contents.get(path));
 for(const url of urls) assert.ok(rawContents.some(content => content.includes(`source: "${url}"`)));
});

test("CLI success marks the original raw complete and repeat captures skip both backends", async () => {
 let cliCalls = 0;
 const {default: Plugin} = await load("src/main.ts", {obsidian, "./services/claude-cli": {
 buildIngestPrompt: (_, path) => path,
 runViaCli: async (_, __, path) => {cliCalls++; assert.match(path, /Dump\/raw\/first.md$/); return {success: true, output: "done"};}
 }});
 const {p, files, contents, put} = await captureVault(new Plugin());
 p.app.vault.adapter.basePath = "/synthetic-vault"; p.isCliReady = () => true;
 p.agent = {clear(){}, run: async () => {throw Error("unexpected API fallback");}};
 for(const name of ["first", "repeat"]) {
 await p.processInboxFile(put(`Dump/inbox/${name}.md`, "---\nsource: https://example.com/cli\nstatus: inbox\n---"));
 }
 assert.equal(cliCalls, 1);
 assert.match(contents.get("Dump/raw/first.md"), /dump_synthesis: complete/);
 assert.equal(files.has("Dump/inbox/repeat.md"), false);
});


test("provider-shaped incomplete OpenAI output cannot complete synthesis", async () => {
 const {sendOpenAIMessage} = await load("src/api/openai.ts", {obsidian: {requestUrl: async () => ({status: 200, json: {
 status: "incomplete", incomplete_details: {reason: "max_output_tokens"}, output: [{type: "message", content: [{type: "output_text", text: "Partial synthetic answer"}]}]
 }})}});
 const {DumpAgentLoop} = await load("src/agent/loop.ts", {"../api/client": {sendMessage: (...args) => sendOpenAIMessage(...args)}, "../api/openai": {clearOpenAIState(){}}});
 const loop = new DumpAgentLoop({}, {apiKey: "synthetic"}); const partial = [];
 const result = await loop.run("synthetic", "system", {onThinking(){}, onResponse: text => partial.push(text), onError(){}, onToolCall(){}, onToolResult(){}}, true);
 assert.equal(result, false); assert.deepEqual(partial, ["Partial synthetic answer"]);
});

test("ingest requires a successful wiki write and rejects a failed write before final text", async () => {
 for(const mode of ["failed-write", "no-write", "success"]) {
 let calls = 0;
 const {DumpAgentLoop} = await load("src/agent/loop.ts", {
 "../api/client": {sendMessage: async () => ({stopReason: "end_turn", content: mode !== "no-write" && calls++ === 0
 ? [{type: "tool_use", id: "write", name: "create_file", input: {path: "Dump/wiki/topic.md", content: "Synthetic wiki"}}]
 : [{type: "text", text: "Finished or could not write"}]})},
 "../api/openai": {clearOpenAIState(){}}, "../tools/executor": {executeTool: async () => ({result: "synthetic", isError: mode === "failed-write"})}
 });
 const loop = new DumpAgentLoop({}, {dumpFolder: "Dump"});
 const result = await loop.run("synthetic", "system", {onThinking(){}, onResponse(){}, onError(){}, onToolCall(){}, onToolResult(){}}, true);
 assert.equal(result, mode === "success", mode);
 }
});

test("completion never marks a replaced or edited raw source and retains the inbox", async () => {
 for(const change of ["replace", "edit"]) {
 const {p, files, contents, put} = await captureVault();
 const rawContent = "---\nsource: https://example.com/original\nstatus: raw\n---\nOriginal raw";
 const raw = put("Dump/raw/original.md", rawContent);
 const inbox = put("Dump/inbox/retry.md", rawContent.replace("status: raw", "status: inbox"));
 p.agent = {clear(){}, run: async () => {
 if(change === "replace") put(raw.path, rawContent);
 else await p.app.vault.modify(raw, rawContent.replace("example.com/original", "example.com/changed"));
 return true;
 }};
 await p.processInboxFile(inbox);
 assert.doesNotMatch(contents.get(raw.path), /dump_synthesis: complete/);
 assert.equal(files.has(inbox.path), true);
 }
});

test("failed raw rename and copy leave the inbox pending without synthesis", async () => {
 const {p, files, contents, put} = await captureVault(); let syntheses = 0;
 const inbox = put("Dump/inbox/pending.md", "---\nsource: https://example.com/pending\nstatus: inbox\n---");
 p.app.fileManager.renameFile = async () => {throw Error("synthetic rename failure");};
 p.app.vault.create = async () => {throw Error("synthetic copy failure");};
 p.agent = {clear(){}, run: async () => {syntheses++; return true;}};
 await assert.rejects(p.processInboxFile(inbox), /synthetic copy failure/);
 assert.equal(syntheses, 0); assert.equal(files.has(inbox.path), true);
 assert.doesNotMatch(contents.get(inbox.path), /dump_synthesis: complete/);
});
