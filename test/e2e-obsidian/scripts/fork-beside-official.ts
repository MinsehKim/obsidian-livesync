/**
 * Proves in real Obsidian that a copy of Self-hosted LiveSync which is installed under another ID does not run
 * beside the official release.
 *
 * Obsidian treats a fork with its own ID as a separate plug-in, so both could be enabled and work on the same vault,
 * local database, and remote at once. This scenario installs the copy under test, which has to carry another ID
 * (E2E_PLUGIN_ID), and a stand-in for the official release which does nothing. It enables the stand-in while the
 * copy runs, and checks that the copy stops. It then enables the copy again while the stand-in is enabled, and
 * checks that the copy does not start. Once the stand-in is disabled, the copy starts again.
 *
 * No remote service is required. Set E2E_OBSIDIAN_ARTIFACT_ROOT to the folder of the build under test.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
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
import { createTemporaryVault } from "../runner/vault.ts";

process.env.E2E_OBSIDIAN_CLI_TIMEOUT_MS ??= "30000";

const artifactRoot = process.env.E2E_OBSIDIAN_ARTIFACT_ROOT?.trim() || undefined;
const OFFICIAL_ID = "obsidian-livesync";

type CopyState = { loaded: boolean; ready: boolean; notices: string[] };

const stateProbe = [
    "(async()=>{",
    `const plugin=${LIVESYNC_PLUGIN_EXPRESSION};`,
    "const notices=[...document.querySelectorAll('.notice')].map((notice)=>notice.textContent??'');",
    "return JSON.stringify({loaded:!!plugin,ready:!!plugin?.core?.services?.appLifecycle?.isReady?.(),notices});",
    "})()",
].join("");

async function waitForCopy(
    cliBinary: string,
    env: NodeJS.ProcessEnv,
    label: string,
    predicate: (state: CopyState) => boolean,
    timeoutMs = 30_000
): Promise<CopyState> {
    const deadline = Date.now() + timeoutMs;
    let state: CopyState | undefined;
    while (Date.now() < deadline) {
        state = await evalObsidianJson<CopyState>(cliBinary, stateProbe, env);
        if (predicate(state)) return state;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${label}: the copy did not reach the expected state: ${JSON.stringify(state)}`);
}

async function main(): Promise<void> {
    if (LIVESYNC_PLUGIN_ID === OFFICIAL_ID) {
        throw new Error("Set E2E_PLUGIN_ID to the ID of a copy which is installed under another ID.");
    }
    const binary = requireObsidianBinary();
    const cli = discoverObsidianCli();
    if (!cli.binary) throw new Error("Could not find obsidian-cli. Checked: " + cli.checked.join(", "));
    const cliBinary = cli.binary;
    const vault = await createTemporaryVault("obsidian-livesync-fork-beside-official-");
    let session: ObsidianLiveSyncSession | undefined;

    try {
        console.log(`Using Obsidian executable: ${binary}`);
        console.log(`Temporary vault: ${vault.path}`);
        const pluginRoot = resolve(artifactRoot ?? process.cwd());
        const pluginHash = createHash("sha256")
            .update(await readFile(resolve(pluginRoot, "main.js"), "latin1"), "latin1")
            .digest("hex");
        console.log(`Plug-in files: ${pluginRoot} (main.js ${pluginHash.slice(0, 12)}), ID ${LIVESYNC_PLUGIN_ID}`);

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
                couchDB_DBNAME: "fork-beside-official",
                notifyThresholdOfRemoteStorageSize: -1,
                periodicReplication: false,
                syncAfterMerge: false,
                syncOnEditorSave: false,
                syncOnFileOpen: false,
                syncOnSave: false,
                syncOnStart: false,
                displayLanguage: "def",
            },
            localStorageEntries: createE2eObsidianDeviceLocalState(vault.name),
        });
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);
        console.log("The copy runs while the official release is not installed.");

        // A stand-in for the official release, which does nothing.
        const officialDir = join(vault.path, ".obsidian", "plugins", OFFICIAL_ID);
        await mkdir(officialDir, { recursive: true });
        await writeFile(
            join(officialDir, "manifest.json"),
            JSON.stringify({
                id: OFFICIAL_ID,
                name: "Self-hosted LiveSync",
                version: "1.0.54",
                minAppVersion: "1.7.2",
                description: "A stand-in which does nothing.",
                author: "e2e",
                isDesktopOnly: false,
            }),
            "utf8"
        );
        await writeFile(
            join(officialDir, "main.js"),
            'module.exports = class StandIn extends require("obsidian").Plugin { onload() {} };\n',
            "utf8"
        );

        // 1. The official release is enabled while the copy runs: the copy stops.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "await app.plugins.loadManifests();",
                // As the settings do when a person enables it.
                `await app.plugins.enablePluginAndSave(${JSON.stringify(OFFICIAL_ID)});`,
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session.cliEnv
        );
        const stopped = await waitForCopy(
            cliBinary,
            session.cliEnv,
            "After enabling the official release",
            (s) => !s.loaded
        );
        assertEqual(
            stopped.notices.some((notice) => notice.includes(LIVESYNC_PLUGIN_ID)),
            true,
            "The copy stopped without telling why."
        );
        console.log("The copy stopped once the official release was enabled.");

        // 2. The copy is enabled again while the official release is enabled: it does not start.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "for(const notice of document.querySelectorAll('.notice')) notice.remove();",
                `await app.plugins.enablePlugin(${JSON.stringify(LIVESYNC_PLUGIN_ID)});`,
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session.cliEnv
        );
        const held = await waitForCopy(
            cliBinary,
            session.cliEnv,
            "After enabling the copy beside the official release",
            (s) => s.loaded && s.notices.some((notice) => notice.includes(LIVESYNC_PLUGIN_ID))
        );
        // Give a start which should not happen the time to happen.
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        const stillHeld = await evalObsidianJson<CopyState>(cliBinary, stateProbe, session.cliEnv);
        assertEqual(held.ready || stillHeld.ready, false, "The copy started beside the official release.");
        console.log("The copy does not start while the official release is enabled.");

        // 3. Once the official release is disabled, the copy starts again.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                `await app.plugins.disablePluginAndSave(${JSON.stringify(OFFICIAL_ID)});`,
                `await app.plugins.disablePlugin(${JSON.stringify(LIVESYNC_PLUGIN_ID)});`,
                `await app.plugins.enablePlugin(${JSON.stringify(LIVESYNC_PLUGIN_ID)});`,
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session.cliEnv
        );
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);
        // Disabling the copy which had not started has to unload it without an error.
        const restarted = await evalObsidianJson<CopyState>(cliBinary, stateProbe, session.cliEnv);
        assertEqual(
            restarted.notices.some((notice) => notice.includes("Failed to unload")),
            false,
            "Unloading the copy which had not started failed."
        );
        console.log("The copy starts again once the official release is disabled.");
    } finally {
        if (session) await session.app.stop();
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
