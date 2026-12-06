/**
 * Proves in real Obsidian that the start-up scan asks before it records many
 * files as deleted while the application was stopped.
 *
 * The Vault holds thirty notes, so the limit is ten. Seventeen notes are removed
 * from disk while Obsidian is stopped. The following launches check, in order:
 *
 * 1. the dialogue opens, and pressing Enter at once, which activates the button that holds the keyboard focus,
 *    decides later: the Metadata and the last-seen records are kept;
 * 2. eight notes are put back, so nine remain missing, which is under the limit: the dialogue still opens,
 *    because the earlier answer left those notes for later, and it says so;
 * 3. the dialogue opens once more after it was dismissed, and restoring writes the notes back;
 * 4. notes come back while the dialogue is open, and restoring leaves them as they came back;
 * 5. notes come back while the dialogue is open, and confirming records only the other deletions;
 * 6. five removed notes stay under the limit and are recorded without a dialogue.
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
import { LIVESYNC_PLUGIN_EXPRESSION, LIVESYNC_PLUGIN_ID } from "../runner/pluginId.ts";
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
              overLimit: "확인 없이 기록하는 삭제 한도",
              askingAgain: "아직 정해지지 않은 것이 남아 있어 다시 묻습니다",
          }
        : {
              title: "Files deleted while LiveSync was not running",
              delete: "Delete on other devices too",
              restore: "Restore the files",
              later: "Decide later",
              overLimit: "recorded without confirmation",
              askingAgain: "asking again because an earlier question",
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
// After the first question is dismissed, eight notes are put back while Obsidian is stopped. Nine stay missing,
// which is no more than the limit.
const stillMissingPaths = overLimitPaths.slice(0, 9);
const putBackPaths = overLimitPaths.slice(9);
// Notes which come back on disk while the question is open, as a cloud client or a backup copy would write them.
const returnedBeforeRestore = overLimitPaths.slice(0, 3);
const returnedBeforeDelete = overLimitPaths.slice(3, 6);
const returnedContentOf = (path: string) => `# ${path}\n\nThis note came back while the question was open.\n`;
// A note edited after the last scan is newer than its last-seen record. When it is missing, the scan restores it
// without counting it as an offline deletion, so the question does not list it.
const editedPath = untouchedPaths[untouchedPaths.length - 1];
const editedContent = `# ${editedPath}\n\nEdited inside Obsidian after the last scan.\n`;

type NoteState = {
    path: string;
    exists: boolean;
    content: string | null;
    hasMetadata: boolean;
    metadataDeleted: boolean;
    metadataSize: number | null;
    lastSeen: boolean;
};

function stateProbe(paths: readonly string[]): string {
    return [
        "(async()=>{",
        `const core=${LIVESYNC_PLUGIN_EXPRESSION}.core;`,
        "const paths=" + JSON.stringify(paths) + ";",
        "const status=await core.kvDB.get('fileStatusMap')??{};",
        "const keys=Object.keys(status).map(key=>key.toLowerCase());",
        "const states=[];",
        "for(const path of paths){",
        "const meta=await core.localDatabase.getDBEntryMeta(path,{conflicts:true},true);",
        "const file=app.vault.getAbstractFileByPath(path);",
        "states.push({path,exists:!!file,content:file?await app.vault.read(file):null,hasMetadata:!!meta,",
        "metadataDeleted:!!(meta&&meta.deleted),metadataSize:meta?meta.size:null,",
        "lastSeen:keys.includes(path.toLowerCase())});",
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

/**
 * Wait for the confirmation, check its content, capture it, and return the visible text.
 * @param missing - The paths which the question is expected to count, in the order in which it lists them.
 * @remarks Above the limit the question names the limit. At or under it, the question can only be open because
 * an earlier answer left these notes for later, and it has to say so instead.
 */
async function captureConfirmation(
    session: ObsidianLiveSyncSession,
    filename: string,
    missing: readonly string[] = overLimitPaths
): Promise<string> {
    let text = "";
    const screenshot = await captureObsidianDialogue(session.remoteDebuggingPort, filename, async (page) => {
        const dialogue = await waitForVisibleObsidianDialogue(page, labels.title, 90_000);
        text = await dialogue.innerText();
    });
    console.log(`Confirmation captured: ${screenshot}`);
    const expectedListed = missing.slice(0, listedCount);
    const listed = allPaths.filter((path) => text.includes(path));
    assertEqual(listed.join(), expectedListed.join(), "The confirmation did not list the expected paths.");
    assertEqual(text.includes(String(missing.length)), true, "The confirmation did not state the number of files.");
    if (missing.length > expectedLimit) {
        assertEqual(text.includes(labels.overLimit), true, "The confirmation did not say that the limit was passed.");
        assertEqual(text.includes(String(expectedLimit)), true, "The confirmation did not state the limit.");
        assertEqual(
            text.includes(String(missing.length - listedCount)),
            true,
            "The confirmation did not state how many paths were left out."
        );
        assertEqual(text.includes(labels.askingAgain), false, "The confirmation claimed an earlier answer.");
    } else {
        assertEqual(text.includes(labels.askingAgain), true, "The confirmation did not say why it asks again.");
        assertEqual(text.includes(labels.overLimit), false, "The confirmation named a limit which was not passed.");
    }
    for (const label of [labels.delete, labels.restore, labels.later]) {
        assertEqual(text.includes(label), true, `The confirmation did not offer '${label}'.`);
    }
    return text;
}

/**
 * Answer the open confirmation.
 * @param answer - A button label to click, "dismiss" for Escape, or "enter" for the Enter key, which activates
 * whichever button holds the keyboard focus when the dialogue opens.
 */
async function answerConfirmation(
    session: ObsidianLiveSyncSession,
    answer: string | "dismiss" | "enter"
): Promise<void> {
    await withObsidianPage(session.remoteDebuggingPort, async (page) => {
        const dialogue = await waitForVisibleObsidianDialogue(page, labels.title, 30_000);
        if (answer === "dismiss") {
            await page.keyboard.press("Escape");
        } else if (answer === "enter") {
            await page.keyboard.press("Enter");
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

        // The settings tab carries the ID of the installed plug-in, which a fork can change. Open it the way the
        // plug-in does, and check which tab is shown.
        const settingsTab = await evalObsidianJson<{ registered: boolean; opened: boolean }>(
            cliBinary,
            [
                "(async()=>{",
                `const id=${JSON.stringify(LIVESYNC_PLUGIN_ID)};`,
                `const module=${LIVESYNC_PLUGIN_EXPRESSION}.core.modules.find((m)=>typeof m.openSetting==="function");`,
                "const registered=app.setting.pluginTabs.some((tab)=>tab.id===id);",
                "module.openSetting();",
                "const opened=app.setting.activeTab?.id===id;",
                "app.setting.close();",
                "return JSON.stringify({registered,opened});",
                "})()",
            ].join(""),
            session.cliEnv
        );
        assertEqual(settingsTab.registered, true, `No settings tab is registered under ${LIVESYNC_PLUGIN_ID}.`);
        assertEqual(settingsTab.opened, true, `The plug-in did not open its own settings tab (${LIVESYNC_PLUGIN_ID}).`);
        console.log(`The settings tab opens under ${LIVESYNC_PLUGIN_ID}.`);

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

        // 1. Over the limit: the dialogue opens, and a key press at once keeps everything.
        await removeFromDisk(vault.path, overLimitPaths);
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}.png`);
        // Start-up waits for the answer, so nothing is replicated while the question is open.
        const waiting = await evalObsidianJson<{ appReady: boolean }>(
            cliBinary,
            `(async()=>JSON.stringify({appReady:${LIVESYNC_PLUGIN_EXPRESSION}.core.services.appLifecycle.isReady()}))()`,
            session!.cliEnv
        );
        assertEqual(waiting.appReady, false, "The plug-in became ready while the question was open.");
        // Enter activates the button which holds the keyboard focus when the dialogue opens. A stray key press
        // must not record the deletions, so that button has to be the one which decides later.
        await answerConfirmation(session!, "enter");
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            overLimitPaths,
            "After pressing Enter",
            (s) => !s.exists && s.hasMetadata && !s.metadataDeleted && s.lastSeen
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            [...underLimitPaths, ...untouchedPaths],
            "Other notes",
            (s) => s.exists
        );
        console.log("Pressing Enter as the confirmation opened kept the Metadata and the last-seen records.");
        await stop();

        // 2. Eight notes are put back while Obsidian is stopped. Nine are still missing, which is under the limit,
        // but the dismissed question left them for later: the scan asks again instead of recording the deletions.
        for (const path of putBackPaths) await writeFile(join(vault.path, path), contentOf(path), "utf8");
        await restart();
        await captureConfirmation(
            session!,
            `offline-deletion-limit-${language || "en"}-asking-again.png`,
            stillMissingPaths
        );
        // A scan which is requested while the question is open waits behind the start-up scan, as the command
        // 'Scan storage and database again' does. The answer has to cover that scan too.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                `const services=${LIVESYNC_PLUGIN_EXPRESSION}.core.services;`,
                "window.__e2eQueuedScan=services.vault.scanVault(true);",
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session!.cliEnv
        );
        await answerConfirmation(session!, "dismiss");
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        // The queued scan finishes without a second question. Had it asked, this would wait for an answer.
        const queuedScan = await evalObsidianJson<{ completed: boolean }>(
            cliBinary,
            "(async()=>JSON.stringify({completed:(await window.__e2eQueuedScan)===true}))()",
            session!.cliEnv
        );
        assertEqual(queuedScan.completed, true, "The scan which waited behind the question did not complete.");
        assertEqual(
            await confirmationIsVisible(session!),
            false,
            "The scan which waited behind the question asked again."
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            stillMissingPaths,
            "After dismissing",
            (s) => !s.exists && s.hasMetadata && !s.metadataDeleted && s.lastSeen
        );
        await waitForStates(cliBinary, session!.cliEnv, putBackPaths, "Notes put back", (s) => s.exists);
        console.log(
            "Nine missing notes under the limit were asked about again, and kept, also by a scan which waited."
        );
        await stop();

        // 3. A dismissed dialogue is remembered as well; restoring writes the notes back.
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}-again.png`, stillMissingPaths);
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
        console.log("Restoring wrote the nine notes back with their content.");

        // Edit one more note, late enough for the database entry to be newer than its last-seen record.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "const file=app.vault.getAbstractFileByPath(" + JSON.stringify(editedPath) + ");",
                "await app.vault.modify(file," + JSON.stringify(editedContent) + ");",
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session!.cliEnv
        );
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            [editedPath],
            "Edit stored",
            (s) => s.metadataSize === Buffer.byteLength(editedContent)
        );
        await stop();

        // 4. Removed again: notes come back while the question is open, and restoring leaves them alone. The edited
        // note is missing too, but it is restored rather than counted, so the question still lists seventeen.
        await removeFromDisk(vault.path, [...overLimitPaths, editedPath]);
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}-returned.png`);
        await writeToDisk(vault.path, [...returnedBeforeRestore, editedPath]);
        // Obsidian notices files written from outside a moment later, as it would before a person answers.
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            [...returnedBeforeRestore, editedPath],
            "Returned notes noticed",
            (s) => s.exists
        );
        await answerConfirmation(session!, labels.restore);
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        const [returnedUncounted] = await waitForStates(
            cliBinary,
            session!.cliEnv,
            [editedPath],
            "Returned note which was not counted",
            (s) => s.exists && !s.metadataDeleted
        );
        assertEqual(
            returnedUncounted.content,
            returnedContentOf(editedPath),
            "A returned note which the question did not count was overwritten."
        );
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

        // 5. Removed again: three notes come back while the question is open, and confirming keeps them.
        await removeFromDisk(vault.path, overLimitPaths);
        await restart();
        await captureConfirmation(session!, `offline-deletion-limit-${language || "en"}-confirm.png`);
        await writeToDisk(vault.path, returnedBeforeDelete);
        await waitForStates(
            cliBinary,
            session!.cliEnv,
            returnedBeforeDelete,
            "Returned notes noticed",
            (s) => s.exists
        );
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

        // 6. Under the limit: five deletions are recorded without asking.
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
