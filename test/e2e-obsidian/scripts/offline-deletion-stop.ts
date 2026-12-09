/**
 * Proves in real Obsidian that the start-up scan stops, instead of recording them, when many files were removed
 * while the application was stopped.
 *
 * The Vault holds thirty notes, so the limit is ten. Seventeen notes are removed from disk while Obsidian is
 * stopped. The following launches check, in order:
 *
 * 1. the start-up scan stops: LiveSync does not become ready, the notice says how many files are missing and names
 *    the first of them, no Metadata is deleted, no note is written back, and the last-seen records stay;
 * 2. the same happens on the next start, because a stopped scan remembers nothing;
 * 3. a scan which is asked to ignore the limit once records the seventeen deletions and nothing else;
 * 4. LiveSync becomes ready on the following start;
 * 5. five removed notes stay under the limit and are recorded at start-up without a stop.
 *
 * No remote service is required. Set E2E_OBSIDIAN_ARTIFACT_ROOT to the folder of the build under test.
 */
import { createHash } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { evalObsidianJson } from "../runner/cli.ts";
import { discoverObsidianCli, requireObsidianBinary } from "../runner/environment.ts";
import {
    assertEqual,
    createE2eObsidianDeviceLocalState,
    waitForLiveSyncCoreReady,
} from "../runner/liveSyncWorkflow.ts";
import { startObsidianLiveSyncSession, type ObsidianLiveSyncSession } from "../runner/session.ts";
import { createTemporaryVault } from "../runner/vault.ts";

process.env.E2E_OBSIDIAN_CLI_TIMEOUT_MS ??= "30000";

// The plug-in files under test: the repository root by default, or another build to compare with.
const artifactRoot = process.env.E2E_OBSIDIAN_ARTIFACT_ROOT?.trim() || undefined;

const noteCount = 30;
const overLimitCount = 17;
const underLimitCount = 5;
const expectedLimit = 10;
const allPaths = Array.from({ length: noteCount }, (_, i) => `E2E/note-${String(i + 1).padStart(2, "0")}.md`);
const overLimitPaths = allPaths.slice(0, overLimitCount);
const underLimitPaths = allPaths.slice(overLimitCount, overLimitCount + underLimitCount);
const untouchedPaths = allPaths.slice(overLimitCount + underLimitCount);
const contentOf = (path: string) => `# ${path}\n\nOffline deletion limit fixture.\n`;
const PLUGIN = "app.plugins.plugins['obsidian-livesync']";

type NoteState = {
    path: string;
    exists: boolean;
    hasMetadata: boolean;
    metadataDeleted: boolean;
    lastSeen: boolean;
};

function stateProbe(paths: readonly string[]): string {
    return [
        "(async()=>{",
        `const core=${PLUGIN}.core;`,
        "const paths=" + JSON.stringify(paths) + ";",
        "const status=await core.kvDB.get('fileStatusMap')??{};",
        "const keys=Object.keys(status).map(key=>key.toLowerCase());",
        "const states=[];",
        "for(const path of paths){",
        "const meta=await core.localDatabase.getDBEntryMeta(path,{conflicts:true},true);",
        "states.push({path,exists:!!app.vault.getAbstractFileByPath(path),hasMetadata:!!meta,",
        "metadataDeleted:!!(meta&&meta.deleted),lastSeen:keys.includes(path.toLowerCase())});",
        "}",
        "return JSON.stringify(states);",
        "})()",
    ].join("");
}

async function readStates(cliBinary: string, env: NodeJS.ProcessEnv, paths: readonly string[]): Promise<NoteState[]> {
    return await evalObsidianJson<NoteState[]>(cliBinary, stateProbe(paths), env);
}

/** Poll until every selected note satisfies the predicate, then return the final states. */
async function waitForStates(
    cliBinary: string,
    env: NodeJS.ProcessEnv,
    paths: readonly string[],
    label: string,
    predicate: (state: NoteState) => boolean,
    timeoutMs = 30_000
): Promise<NoteState[]> {
    const deadline = Date.now() + timeoutMs;
    let states: NoteState[] = [];
    while (Date.now() < deadline) {
        states = await readStates(cliBinary, env, paths);
        if (states.every(predicate)) return states;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const failing = states.filter((state) => !predicate(state));
    throw new Error(
        `${label}: ${failing.length} of ${paths.length} notes did not reach the expected state, for example ${JSON.stringify(failing[0])}`
    );
}

type Readiness = { ready: boolean; notices: string[] };

const readinessProbe = [
    "(async()=>{",
    `const core=${PLUGIN}?.core;`,
    "const notices=[...document.querySelectorAll('.notice')].map((notice)=>notice.textContent??'');",
    "return JSON.stringify({ready:!!core?.services?.appLifecycle?.isReady?.(),notices});",
    "})()",
].join("");

/** Poll the notices until the scan has reported that it stopped. */
async function waitForStop(cliBinary: string, env: NodeJS.ProcessEnv, label: string): Promise<string> {
    const deadline = Date.now() + 60_000;
    let last: Readiness | undefined;
    while (Date.now() < deadline) {
        last = await evalObsidianJson<Readiness>(cliBinary, readinessProbe, env);
        const notice = last.notices.find((text) => text.includes("missing from storage"));
        if (notice) return notice;
        if (last.ready) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new Error(`${label}: the scan did not report that it stopped: ${JSON.stringify(last)}`);
}

async function removeFromDisk(vaultPath: string, paths: readonly string[]): Promise<void> {
    for (const path of paths) await rm(join(vaultPath, path));
}

async function main(): Promise<void> {
    const binary = requireObsidianBinary();
    const cli = discoverObsidianCli();
    if (!cli.binary) throw new Error("Could not find obsidian-cli. Checked: " + cli.checked.join(", "));
    const cliBinary = cli.binary;
    const vault = await createTemporaryVault("obsidian-livesync-offline-deletion-stop-");
    let session: ObsidianLiveSyncSession | undefined;
    const restart = async () => {
        session = await startObsidianLiveSyncSession({ binary, cliBinary, vault, artifactRoot });
        return session;
    };
    const stop = async () => {
        if (session) await session.app.stop();
        session = undefined;
    };
    /** Check that a start-up scan stopped and left every note as it was. */
    const expectStopped = async (label: string) => {
        const env = session!.cliEnv;
        const notice = await waitForStop(cliBinary, env, label);
        assertEqual(notice.includes(`${overLimitCount} files`), true, `${label}: the notice does not give the number.`);
        assertEqual(notice.includes(`up to ${expectedLimit} `), true, `${label}: the notice does not give the limit.`);
        assertEqual(notice.includes(overLimitPaths[0]), true, `${label}: the notice does not name the first path.`);
        assertEqual(
            notice.includes("logged at the information level"),
            true,
            `${label}: the notice does not say where the paths are.`
        );
        // Give a start which should not happen the time to happen.
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        const readiness = await evalObsidianJson<Readiness>(cliBinary, readinessProbe, env);
        assertEqual(readiness.ready, false, `${label}: LiveSync became ready although the scan stopped.`);
        const states = await readStates(cliBinary, env, allPaths);
        const missing = states.filter((state) => overLimitPaths.includes(state.path));
        assertEqual(
            missing.every((state) => !state.exists && state.hasMetadata && !state.metadataDeleted && state.lastSeen),
            true,
            `${label}: a missing note was restored or recorded as deleted: ${JSON.stringify(missing.find((s) => s.exists || s.metadataDeleted || !s.lastSeen))}`
        );
        const others = states.filter((state) => !overLimitPaths.includes(state.path));
        assertEqual(
            others.every((state) => state.exists && state.hasMetadata && !state.metadataDeleted),
            true,
            `${label}: a note which was not removed changed.`
        );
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
                isConfigured: true,
                liveSync: false,
                remoteType: "",
                couchDB_URI: "http://127.0.0.1:5984",
                couchDB_DBNAME: "offline-deletion-stop",
                notifyThresholdOfRemoteStorageSize: -1,
                periodicReplication: false,
                syncAfterMerge: false,
                syncOnEditorSave: false,
                syncOnFileOpen: false,
                syncOnSave: false,
                syncOnStart: false,
                // "def" keeps the default catalogue whatever language Obsidian itself uses.
                displayLanguage: "def",
            },
            localStorageEntries: createE2eObsidianDeviceLocalState(vault.name),
        });
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);

        // Create the notes through Obsidian, so ordinary file handling stores them.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "const notes=" + JSON.stringify(allPaths.map((path) => [path, contentOf(path)])) + ";",
                "if(!app.vault.getAbstractFileByPath('E2E')) await app.vault.createFolder('E2E');",
                "for(const [path,content] of notes) await app.vault.create(path,content);",
                "return JSON.stringify(notes.length);",
                "})()",
            ].join(""),
            session.cliEnv
        );
        await waitForStates(cliBinary, session.cliEnv, allPaths, "Initial save", (s) => s.exists && s.hasMetadata);
        await stop();

        // A start-up scan which sees the files writes their last-seen records.
        await restart();
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        await waitForStates(cliBinary, session!.cliEnv, allPaths, "Last-seen records", (s) => s.lastSeen);
        await stop();

        // 1. Seventeen notes are removed while Obsidian is stopped: the start-up scan stops.
        await removeFromDisk(vault.path, overLimitPaths);
        await restart();
        await expectStopped("First start after the removal");
        console.log("1. The start-up scan stopped: LiveSync is not ready, and no note changed.");
        await stop();

        // 2. Nothing is remembered: the next start stops in the same way.
        await restart();
        await expectStopped("Second start after the removal");
        console.log("2. The next start stopped in the same way.");

        // 3. A scan which is asked to ignore the limit once records the deletions.
        const result = await evalObsidianJson<unknown>(
            cliBinary,
            [
                "(async()=>{",
                `const core=${PLUGIN}.core;`,
                "const result=await core.services.vault.scanVault(true,false,false,{ignoreOfflineDeletionLimit:true});",
                "return JSON.stringify(result);",
                "})()",
            ].join(""),
            session!.cliEnv
        );
        assertEqual(result, true, "The scan which ignores the limit did not complete.");
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            overLimitPaths,
            "Deletions which the operator allowed",
            (s) => !s.exists && s.metadataDeleted && !s.lastSeen
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            [...underLimitPaths, ...untouchedPaths],
            "Notes which were not removed",
            (s) => s.exists && s.hasMetadata && !s.metadataDeleted
        );
        console.log("3. A scan which ignores the limit once recorded the seventeen deletions and nothing else.");
        await stop();

        // 4. With the deletions recorded, the next start is an ordinary one.
        await restart();
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        console.log("4. LiveSync is ready on the following start.");
        await stop();

        // 5. Five removed notes stay under the limit and are recorded at start-up.
        await removeFromDisk(vault.path, underLimitPaths);
        await restart();
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            underLimitPaths,
            "Deletions under the limit",
            (s) => !s.exists && s.metadataDeleted
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            untouchedPaths,
            "Untouched notes",
            (s) => s.exists && s.hasMetadata && !s.metadataDeleted
        );
        console.log("5. Five deletions under the limit were recorded at start-up without a stop.");
        console.log("Offline deletion stop scenario passed.");
    } finally {
        await stop().catch((error: unknown) => console.warn(error instanceof Error ? error.message : error));
        await vault.dispose();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
});
