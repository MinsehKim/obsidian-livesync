/**
 * Proves in real Obsidian that a note deleted while the application is running
 * can come back from another device without being deleted again.
 *
 * A start-up scan records when it last saw each file. This scenario deletes a
 * note inside Obsidian, then stores the earlier live revision again with its
 * original modification time, as another device does when it restores the note
 * from its trash. The revision is left unreflected and Obsidian is restarted.
 *
 * With the last-seen record forgotten at deletion, the next scan writes the note
 * back. With a stale record, the same scan records the note as deleted again.
 *
 * No remote service is required. Set E2E_OBSIDIAN_ARTIFACT_ROOT to run the same steps
 * against another build, and E2E_VERBOSE to print the observed states.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { evalObsidianJson } from "../runner/cli.ts";
import { discoverObsidianCli, requireObsidianBinary } from "../runner/environment.ts";
import {
    assertEqual,
    createE2eObsidianDeviceLocalState,
    waitForLiveSyncCoreReady,
} from "../runner/liveSyncWorkflow.ts";
import { initialiseTemporaryDatabase } from "../runner/forkWorkflow.ts";
import { LIVESYNC_PLUGIN_EXPRESSION } from "../runner/pluginId.ts";
import { startObsidianLiveSyncSession, type ObsidianLiveSyncSession } from "../runner/session.ts";
import { createTemporaryVault } from "../runner/vault.ts";

process.env.E2E_OBSIDIAN_CLI_TIMEOUT_MS ??= "30000";

// The plug-in files under test: the repository root by default, or another build to compare with.
const artifactRoot = process.env.E2E_OBSIDIAN_ARTIFACT_ROOT?.trim() || undefined;

const notePath = "E2E/restored-elsewhere.md";
const noteContent = "# Restored elsewhere\n\nThis note is deleted here and restored on another device.\n";
// Other notes show whether a deletion leaves the records of unrelated paths alone.
const otherPaths = Array.from({ length: 4 }, (_, i) => `E2E/other-${i + 1}.md`);

type NoteState = {
    exists: boolean;
    content: string | null;
    hasMetadata: boolean;
    metadataDeleted: boolean;
    metadataRevision: string | null;
    metadataMtime: number | null;
    lastSeen: boolean;
    lastSeenValue: number | null;
    lastSeenKeys: string[];
};

const probe = [
    "(async()=>{",
    `const core=${LIVESYNC_PLUGIN_EXPRESSION}.core;`,
    "const path=" + JSON.stringify(notePath) + ";",
    "const status=await core.kvDB.get('fileStatusMap')??{};",
    "const meta=await core.localDatabase.getDBEntryMeta(path,{conflicts:true},true);",
    "const file=app.vault.getAbstractFileByPath(path);",
    "return JSON.stringify({exists:!!file,content:file?await app.vault.read(file):null,hasMetadata:!!meta,",
    "metadataDeleted:!!(meta&&meta.deleted),metadataRevision:meta?meta._rev:null,metadataMtime:meta?meta.mtime:null,",
    "lastSeen:Object.keys(status).some(key=>key.toLowerCase()===path.toLowerCase()),",
    "lastSeenValue:status[Object.keys(status).find(key=>key.toLowerCase()===path.toLowerCase())]??null,",
    "lastSeenKeys:Object.keys(status).sort()});",
    "})()",
].join("");

async function waitForState(
    cliBinary: string,
    env: NodeJS.ProcessEnv,
    label: string,
    predicate: (state: NoteState) => boolean,
    timeoutMs = 30_000
): Promise<NoteState> {
    const deadline = Date.now() + timeoutMs;
    let state: NoteState | undefined;
    while (Date.now() < deadline) {
        state = await evalObsidianJson<NoteState>(cliBinary, probe, env);
        if (predicate(state)) return state;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${label}: the note did not reach the expected state: ${JSON.stringify(state)}`);
}

/** Print the observed state when E2E_VERBOSE is set, to explain a surprising result. */
function trace(label: string, state: NoteState): void {
    if (process.env.E2E_VERBOSE) console.log(`[state] ${label}: ${JSON.stringify({ ...state, content: undefined })}`);
}

async function main(): Promise<void> {
    const binary = requireObsidianBinary();
    const cli = discoverObsidianCli();
    if (!cli.binary) throw new Error("Could not find obsidian-cli. Checked: " + cli.checked.join(", "));
    const cliBinary = cli.binary;
    const vault = await createTemporaryVault("obsidian-livesync-runtime-deletion-");
    let session: ObsidianLiveSyncSession | undefined;
    const stop = async () => {
        if (session) await session.app.stop();
        session = undefined;
    };

    try {
        console.log(`Using Obsidian executable: ${binary}`);
        console.log(`Temporary vault: ${vault.path}`);
        const pluginRoot = resolve(artifactRoot ?? process.cwd());
        const pluginHash = createHash("sha256")
            .update(await readFile(resolve(pluginRoot, "main.js"), "latin1"), "latin1")
            .digest("hex");
        console.log(`Plug-in files: ${pluginRoot} (main.js ${pluginHash.slice(0, 12)})`);

        session = await startObsidianLiveSyncSession({
            binary,
            cliBinary,
            vault,
            artifactRoot,
            pluginData: {
                doctorProcessedVersion: "1.0.0",
                // A configured Vault whose empty database has no saved identity is paused, so configure it below.
                isConfigured: false,
                liveSync: false,
                remoteType: "",
                couchDB_URI: "http://127.0.0.1:5984",
                couchDB_DBNAME: "runtime-deletion-last-seen",
                notifyThresholdOfRemoteStorageSize: -1,
                periodicReplication: false,
                syncAfterMerge: false,
                syncOnEditorSave: false,
                syncOnFileOpen: false,
                syncOnSave: false,
                syncOnStart: false,
            },
            localStorageEntries: createE2eObsidianDeviceLocalState(vault.name),
        });
        await initialiseTemporaryDatabase(cliBinary, session.cliEnv, vault.name);
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "if(!app.vault.getAbstractFileByPath('E2E')) await app.vault.createFolder('E2E');",
                "await app.vault.create(" + JSON.stringify(notePath) + "," + JSON.stringify(noteContent) + ");",
                "for(const other of " + JSON.stringify(otherPaths) + ") await app.vault.create(other,'# Other note');",
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session.cliEnv
        );
        await waitForState(cliBinary, session.cliEnv, "Initial save", (s) => s.exists && s.hasMetadata);
        await stop();

        // A start-up scan which sees the file writes its last-seen record.
        session = await startObsidianLiveSyncSession({ binary, cliBinary, vault, artifactRoot });
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);
        const seen = await waitForState(
            cliBinary,
            session.cliEnv,
            "Last-seen records",
            (s) => s.lastSeen && s.lastSeenKeys.length === otherPaths.length + 1
        );
        trace("after the scan which saw the file", seen);

        // Delete the note inside Obsidian, keeping its earlier live revision for the restoration.
        const before = await evalObsidianJson<{ id: string; raw: Record<string, unknown> }>(
            cliBinary,
            [
                "(async()=>{",
                `const core=${LIVESYNC_PLUGIN_EXPRESSION}.core;`,
                "const path=" + JSON.stringify(notePath) + ";",
                "const meta=await core.localDatabase.getDBEntryMeta(path,{conflicts:true},true);",
                "const raw=await core.localDatabase.getRaw(meta._id);",
                "await app.vault.delete(app.vault.getAbstractFileByPath(path));",
                "return JSON.stringify({id:meta._id,raw});",
                "})()",
            ].join(""),
            session.cliEnv
        );
        const deleted = await waitForState(
            cliBinary,
            session.cliEnv,
            "Deletion while running",
            (s) => !s.exists && s.metadataDeleted
        );
        // The last-seen records are written about a second after they change.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        const settled = await evalObsidianJson<NoteState>(cliBinary, probe, session.cliEnv);
        trace("after the deletion", settled);
        console.log(
            `Deleted while running: revision ${deleted.metadataRevision}; last-seen record ${settled.lastSeen ? "kept" : "forgotten"}.`
        );
        assertEqual(
            otherPaths.every((path) => settled.lastSeenKeys.includes(path.toLowerCase())),
            true,
            "The deletion changed the last-seen records of other notes."
        );

        // Another device restores the note with its original modification time. The revision is not reflected yet.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                `const core=${LIVESYNC_PLUGIN_EXPRESSION}.core;`,
                "const earlier=" + JSON.stringify(before.raw) + ";",
                "const current=await core.localDatabase.getRaw(" + JSON.stringify(before.id) + ");",
                "const result=await core.localDatabase.putRaw({...earlier,_rev:current._rev});",
                "return JSON.stringify(result);",
                "})()",
            ].join(""),
            session.cliEnv
        );
        const pending = await waitForState(
            cliBinary,
            session.cliEnv,
            "Restoration stored",
            (s) => s.hasMetadata && !s.metadataDeleted
        );
        trace("restoration stored", pending);
        assertEqual(pending.exists, false, "The restored revision was reflected before the restart.");
        assertEqual(
            pending.metadataMtime,
            seen.metadataMtime,
            "The restored revision did not keep the original mtime."
        );
        // Let the scheduled last-seen write settle before the application stops.
        await new Promise((resolve) => setTimeout(resolve, 2000));
        trace("before stopping", await evalObsidianJson<NoteState>(cliBinary, probe, session.cliEnv));
        await stop();

        // The next start-up scan must write the note back instead of deleting it again.
        session = await startObsidianLiveSyncSession({ binary, cliBinary, vault, artifactRoot });
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);
        const final = await waitForState(
            cliBinary,
            session.cliEnv,
            "After the restart",
            (s) => s.exists || s.metadataDeleted
        );
        trace("after the restart", final);
        assertEqual(final.metadataDeleted, false, "The restored note was recorded as deleted again.");
        assertEqual(final.exists, true, "The restored note was not written back.");
        assertEqual(final.content, noteContent, "The restored note has different content.");
        console.log("The note restored elsewhere was written back after the restart.");
        console.log("Runtime deletion last-seen scenario passed.");
    } finally {
        await stop().catch((error: unknown) => console.warn(error instanceof Error ? error.message : error));
        await vault.dispose();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
});
