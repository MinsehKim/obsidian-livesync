/**
 * Proves in real Obsidian that the start-up scan asks before it records many
 * files as deleted while the application was stopped.
 *
 * The Vault holds thirty notes, so the limit is ten. Seventeen notes are removed
 * from disk while Obsidian is stopped. The following launches check, in order:
 *
 * 1. the dialogue opens, and dismissing it keeps the Metadata and last-seen records;
 * 2. the dialogue opens again, and restoring writes the notes back;
 * 3. three notes come back while the dialogue is open, and restoring leaves them as they came back;
 * 4. three notes come back while the dialogue is open, and confirming records only the other deletions;
 * 5. five removed notes stay under the limit and are recorded without a dialogue.
 *
 * No remote service is required. Set E2E_OFFLINE_DELETION_LANGUAGE=ko to run the
 * scenario with the Korean catalogue.
 */
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { evalObsidianJson } from "../runner/cli.ts";
import { discoverObsidianCli, requireObsidianBinary } from "../runner/environment.ts";
import {
    assertEqual,
    createE2eObsidianDeviceLocalState,
    waitForLiveSyncCoreReady,
} from "../runner/liveSyncWorkflow.ts";
import { startObsidianLiveSyncSession, type ObsidianLiveSyncSession } from "../runner/session.ts";
import { captureObsidianDialogue, waitForVisibleObsidianDialogue, withObsidianPage } from "../runner/ui.ts";
import { createTemporaryVault } from "../runner/vault.ts";

process.env.E2E_OBSIDIAN_CLI_TIMEOUT_MS ??= "30000";

// The plug-in files under test: the repository root by default, or another build to compare with.
const artifactRoot = process.env.E2E_OBSIDIAN_ARTIFACT_ROOT?.trim() || undefined;

const language = process.env.E2E_OFFLINE_DELETION_LANGUAGE ?? "";
const labels =
    language === "ko"
        ? {
              title: "LiveSync가 꺼져 있는 동안 지워진 파일",
              delete: "다른 기기에서도 지우기",
              restore: "되살리기",
              later: "나중에",
          }
        : {
              title: "Files deleted while LiveSync was not running",
              delete: "Delete on other devices too",
              restore: "Restore the files",
              later: "Decide later",
          };

const noteCount = 30;
const overLimitCount = 17;
const underLimitCount = 5;
const expectedLimit = 10;
const listedCount = 10;
const allPaths = Array.from({ length: noteCount }, (_, i) => `E2E/note-${String(i + 1).padStart(2, "0")}.md`);
const overLimitPaths = allPaths.slice(0, overLimitCount);
const underLimitPaths = allPaths.slice(overLimitCount, overLimitCount + underLimitCount);
const untouchedPaths = allPaths.slice(overLimitCount + underLimitCount);
const contentOf = (path: string) => `# ${path}\n\nOffline deletion limit fixture.\n`;
// Notes which come back on disk while the question is open, as a cloud client or a backup copy would write them.
const returnedBeforeRestore = overLimitPaths.slice(0, 3);
const returnedBeforeDelete = overLimitPaths.slice(3, 6);
const returnedContentOf = (path: string) => `# ${path}\n\nThis note came back while the question was open.\n`;

type NoteState = {
    path: string;
    exists: boolean;
    content: string | null;
    hasMetadata: boolean;
    metadataDeleted: boolean;
    lastSeen: boolean;
};

function stateProbe(paths: readonly string[]): string {
    return [
        "(async()=>{",
        "const core=app.plugins.plugins['obsidian-livesync'].core;",
        "const paths=" + JSON.stringify(paths) + ";",
        "const status=await core.kvDB.get('fileStatusMap')??{};",
        "const keys=Object.keys(status).map(key=>key.toLowerCase());",
        "const states=[];",
        "for(const path of paths){",
        "const meta=await core.localDatabase.getDBEntryMeta(path,{conflicts:true},true);",
        "const file=app.vault.getAbstractFileByPath(path);",
        "states.push({path,exists:!!file,content:file?await app.vault.read(file):null,hasMetadata:!!meta,",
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

async function removeFromDisk(vaultPath: string, paths: readonly string[]): Promise<void> {
    for (const path of paths) await rm(join(vaultPath, path));
}

async function writeToDisk(vaultPath: string, paths: readonly string[]): Promise<void> {
    for (const path of paths) await writeFile(join(vaultPath, path), returnedContentOf(path), "utf8");
}

/** Wait for the confirmation, check its content, capture it, and return the visible text. */
async function captureConfirmation(session: ObsidianLiveSyncSession, filename: string): Promise<string> {
    let text = "";
    const screenshot = await captureObsidianDialogue(session.remoteDebuggingPort, filename, async (page) => {
        const dialogue = await waitForVisibleObsidianDialogue(page, labels.title, 90_000);
        text = await dialogue.innerText();
    });
    console.log(`Confirmation captured: ${screenshot}`);
    const listed = overLimitPaths.filter((path) => text.includes(path));
    assertEqual(listed.length, listedCount, "The confirmation did not list exactly the first ten paths.");
    assertEqual(text.includes(String(overLimitCount)), true, "The confirmation did not state the number of files.");
    assertEqual(text.includes(String(expectedLimit)), true, "The confirmation did not state the limit.");
    assertEqual(
        text.includes(String(overLimitCount - listedCount)),
        true,
        "The confirmation did not state how many paths were left out."
    );
    for (const label of [labels.delete, labels.restore, labels.later]) {
        assertEqual(text.includes(label), true, `The confirmation did not offer '${label}'.`);
    }
    return text;
}

async function answerConfirmation(session: ObsidianLiveSyncSession, answer: string | "dismiss"): Promise<void> {
    await withObsidianPage(session.remoteDebuggingPort, async (page) => {
        const dialogue = await waitForVisibleObsidianDialogue(page, labels.title, 30_000);
        if (answer === "dismiss") {
            await page.keyboard.press("Escape");
        } else {
            await dialogue.getByRole("button", { name: answer, exact: true }).click({ timeout: 10_000 });
        }
        await dialogue.waitFor({ state: "hidden", timeout: 10_000 });
    });
}

async function confirmationIsVisible(session: ObsidianLiveSyncSession): Promise<boolean> {
    return await withObsidianPage(session.remoteDebuggingPort, async (page) => {
        for (const candidate of page.context().pages()) {
            const dialogue = candidate.locator(".modal-container").filter({ hasText: labels.title }).last();
            if (await dialogue.isVisible().catch(() => false)) return true;
        }
        return false;
    });
}

async function main(): Promise<void> {
    const binary = requireObsidianBinary();
    const cli = discoverObsidianCli();
    if (!cli.binary) throw new Error("Could not find obsidian-cli. Checked: " + cli.checked.join(", "));
    const cliBinary = cli.binary;
    const vault = await createTemporaryVault("obsidian-livesync-offline-deletion-limit-");
    let session: ObsidianLiveSyncSession | undefined;
    const restart = async () => {
        session = await startObsidianLiveSyncSession({ binary, cliBinary, vault, artifactRoot });
        return session;
    };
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
        console.log(`Catalogue: ${language || "default"}`);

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
                couchDB_DBNAME: "offline-deletion-limit",
                notifyThresholdOfRemoteStorageSize: -1,
                periodicReplication: false,
                syncAfterMerge: false,
                syncOnEditorSave: false,
                syncOnFileOpen: false,
                syncOnSave: false,
                syncOnStart: false,
                // "def" keeps the default catalogue whatever language Obsidian itself uses.
                displayLanguage: language || "def",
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

        // 1. Over the limit: the dialogue opens, and dismissing it keeps everything.
        await removeFromDisk(vault.path, overLimitPaths);
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}.png`);
        // Start-up waits for the answer, so nothing is replicated while the question is open.
        const waiting = await evalObsidianJson<{ appReady: boolean }>(
            cliBinary,
            "(async()=>JSON.stringify({appReady:app.plugins.plugins['obsidian-livesync'].core.services.appLifecycle.isReady()}))()",
            session!.cliEnv
        );
        assertEqual(waiting.appReady, false, "The plug-in became ready while the question was open.");
        await answerConfirmation(session!, "dismiss");
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            overLimitPaths,
            "After dismissing",
            (s) => !s.exists && s.hasMetadata && !s.metadataDeleted && s.lastSeen
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            [...underLimitPaths, ...untouchedPaths],
            "Other notes",
            (s) => s.exists
        );
        console.log("Dismissing the confirmation kept the Metadata and the last-seen records.");
        await stop();

        // 2. The next scan asks again; restoring writes the notes back.
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}-again.png`);
        await answerConfirmation(session!, labels.restore);
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        const restored = await waitForStates(
            cliBinary,
            session!.cliEnv,
            overLimitPaths,
            "After restoring",
            (s) => s.exists && !s.metadataDeleted
        );
        for (const state of restored) {
            assertEqual(state.content, contentOf(state.path), `Restored content differs: ${state.path}.`);
        }
        console.log("Restoring wrote the seventeen notes back with their content.");
        await stop();

        // 3. Removed again: three notes come back while the question is open, and restoring leaves them alone.
        await removeFromDisk(vault.path, overLimitPaths);
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}-returned.png`);
        await writeToDisk(vault.path, returnedBeforeRestore);
        await answerConfirmation(session!, labels.restore);
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        const restoredAgain = await waitForStates(
            cliBinary,
            session!.cliEnv,
            overLimitPaths,
            "After restoring with returned notes",
            (s) => s.exists && !s.metadataDeleted
        );
        for (const state of restoredAgain) {
            const expected = returnedBeforeRestore.includes(state.path)
                ? returnedContentOf(state.path)
                : contentOf(state.path);
            assertEqual(state.content, expected, `Content after restoring differs: ${state.path}.`);
        }
        console.log("Restoring left the three notes which came back as they came back.");
        await stop();

        // A scan which sees every file again refreshes the last-seen records.
        await restart();
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        await waitForStates(cliBinary, session!.cliEnv, allPaths, "Refreshed records", (s) => s.exists && s.lastSeen);
        await stop();

        // 4. Removed again: three notes come back while the question is open, and confirming keeps them.
        await removeFromDisk(vault.path, overLimitPaths);
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}-confirm.png`);
        await writeToDisk(vault.path, returnedBeforeDelete);
        await answerConfirmation(session!, labels.delete);
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            overLimitPaths.filter((path) => !returnedBeforeDelete.includes(path)),
            "After confirming",
            (s) => !s.exists && s.metadataDeleted && !s.lastSeen
        );
        const kept = await waitForStates(
            cliBinary,
            session!.cliEnv,
            returnedBeforeDelete,
            "Returned notes after confirming",
            (s) => s.exists && s.hasMetadata && !s.metadataDeleted
        );
        for (const state of kept) {
            assertEqual(state.content, returnedContentOf(state.path), `A returned note was changed: ${state.path}.`);
        }
        console.log("Confirming recorded fourteen deletions and kept the three notes which came back.");
        await stop();

        // 5. Under the limit: five deletions are recorded without asking.
        await removeFromDisk(vault.path, underLimitPaths);
        await restart();
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        assertEqual(await confirmationIsVisible(session!), false, "A confirmation opened under the limit.");
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            underLimitPaths,
            "Under the limit",
            (s) => !s.exists && s.metadataDeleted
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            untouchedPaths,
            "Untouched notes",
            (s) => s.exists && !s.metadataDeleted
        );
        console.log("Five deletions under the limit were recorded without a confirmation.");
        console.log("Offline deletion limit scenario passed.");
    } finally {
        await stop().catch((error: unknown) => console.warn(error instanceof Error ? error.message : error));
        await vault.dispose();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
});
