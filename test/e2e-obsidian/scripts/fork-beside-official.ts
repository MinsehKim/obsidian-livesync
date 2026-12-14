/**
 * Proves in real Obsidian that a copy of Self-hosted LiveSync which is installed under another ID never runs beside
 * the official release.
 *
 * Obsidian treats a fork with its own ID as a separate plug-in, so both could be enabled at once and work on the same
 * vault, local database, and remote. Both register the same view types while they are created, and Obsidian refuses
 * to load the second plug-in which registers them. This scenario installs the copy under test, which has to carry
 * another ID (E2E_PLUGIN_ID), beside the official release (E2E_OFFICIAL_RELEASE_ROOT, a folder with its main.js,
 * manifest.json, and styles.css), and checks that:
 *
 * 1. enabling the official release while the copy runs leaves the copy running alone;
 * 2. when Obsidian starts with both enabled, in either order, only the official release runs, and the copy says why
 *    in the language of Obsidian, because it does not read its settings;
 * 3. once the official release is disabled, the copy starts again, and unloading the copy which had not started is
 *    clean;
 * 4. an official release which is listed as enabled but not installed does not stop the copy;
 * 5. an official release which runs beside the copy stops the copy. The current official release cannot run beside
 *    it, so a stand-in which registers no view types stands for one which could.
 *
 * No remote service is required. Set E2E_OBSIDIAN_ARTIFACT_ROOT to the folder of the build under test.
 */
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { evalObsidianJson } from "../runner/cli.ts";
import { discoverObsidianCli, requireObsidianBinary } from "../runner/environment.ts";
import {
    assertEqual,
    createE2eObsidianDeviceLocalState,
    waitForLiveSyncCoreReady,
} from "../runner/liveSyncWorkflow.ts";
import { LIVESYNC_PLUGIN_EXPRESSION, LIVESYNC_PLUGIN_ID } from "../runner/pluginId.ts";
import { initialiseTemporaryDatabase } from "../runner/forkWorkflow.ts";
import { startObsidianLiveSyncSession, type ObsidianLiveSyncSession } from "../runner/session.ts";
import { createTemporaryVault } from "../runner/vault.ts";

process.env.E2E_OBSIDIAN_CLI_TIMEOUT_MS ??= "30000";

const artifactRoot = process.env.E2E_OBSIDIAN_ARTIFACT_ROOT?.trim() || undefined;
const officialRoot = process.env.E2E_OFFICIAL_RELEASE_ROOT?.trim() || undefined;
const OFFICIAL_ID = "obsidian-livesync";

const pluginData = {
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
};

type PluginState = { loaded: boolean; ready: boolean };
type State = {
    copy: PluginState;
    official: PluginState;
    officialEnabled: boolean;
    notices: string[];
};

const stateProbe = [
    "(async()=>{",
    "const state=(id)=>{const plugin=app.plugins.plugins[id];",
    "return {loaded:!!plugin,ready:!!plugin?.core?.services?.appLifecycle?.isReady?.()};};",
    "const notices=[...document.querySelectorAll('.notice')].map((notice)=>notice.textContent??'');",
    `return JSON.stringify({copy:state(${JSON.stringify(LIVESYNC_PLUGIN_ID)}),official:state(${JSON.stringify(OFFICIAL_ID)}),`,
    `officialEnabled:app.plugins.enabledPlugins.has(${JSON.stringify(OFFICIAL_ID)}),notices});`,
    "})()",
].join("");

async function waitForState(
    cliBinary: string,
    env: NodeJS.ProcessEnv,
    label: string,
    predicate: (state: State) => boolean,
    timeoutMs = 30_000
): Promise<State> {
    const deadline = Date.now() + timeoutMs;
    let state: State | undefined;
    while (Date.now() < deadline) {
        state = await evalObsidianJson<State>(cliBinary, stateProbe, env);
        if (predicate(state)) return state;
        await new Promise((resolve) => setTimeout(resolve, 500));
    }
    throw new Error(`${label}: the plug-ins did not reach the expected state: ${JSON.stringify(state)}`);
}

/** Wait, then read the state again, to give a start which should not happen the time to happen. */
async function settle(cliBinary: string, env: NodeJS.ProcessEnv, ms = 5_000): Promise<State> {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return await evalObsidianJson<State>(cliBinary, stateProbe, env);
}

const toldWhy = (state: State) => state.notices.some((notice) => notice.includes(LIVESYNC_PLUGIN_ID));

async function main(): Promise<void> {
    if (LIVESYNC_PLUGIN_ID === OFFICIAL_ID) {
        throw new Error("Set E2E_PLUGIN_ID to the ID of a copy which is installed under another ID.");
    }
    if (!officialRoot) throw new Error("Set E2E_OFFICIAL_RELEASE_ROOT to the folder of the official release.");
    const binary = requireObsidianBinary();
    const cli = discoverObsidianCli();
    if (!cli.binary) throw new Error("Could not find obsidian-cli. Checked: " + cli.checked.join(", "));
    const cliBinary = cli.binary;
    const vault = await createTemporaryVault("obsidian-livesync-fork-beside-official-");
    const officialDir = join(vault.path, ".obsidian", "plugins", OFFICIAL_ID);
    let session: ObsidianLiveSyncSession | undefined;
    const stop = async () => {
        if (session) await session.app.stop();
        session = undefined;
    };
    /** Start Obsidian with the given plug-ins enabled in this order, as Obsidian reads them at start-up. */
    const startWith = async (enabled: readonly string[]) => {
        session = await startObsidianLiveSyncSession({
            binary,
            cliBinary,
            vault,
            artifactRoot,
            lifecycle: {
                beforeLaunch: async () => {
                    await writeFile(
                        join(vault.path, ".obsidian", "community-plugins.json"),
                        JSON.stringify(enabled, null, 2),
                        "utf8"
                    );
                },
            },
        });
        return session;
    };

    try {
        console.log(`Using Obsidian executable: ${binary}`);
        console.log(`Temporary vault: ${vault.path}`);
        const hash = async (root: string) =>
            createHash("sha256")
                .update(await readFile(resolve(root, "main.js"), "latin1"), "latin1")
                .digest("hex")
                .slice(0, 12);
        const pluginRoot = resolve(artifactRoot ?? process.cwd());
        const officialManifest = JSON.parse(await readFile(resolve(officialRoot, "manifest.json"), "utf8")) as {
            id: string;
            version: string;
        };
        assertEqual(officialManifest.id, OFFICIAL_ID, "E2E_OFFICIAL_RELEASE_ROOT does not hold the official release.");
        console.log(`Copy under test: ${pluginRoot} (main.js ${await hash(pluginRoot)}), ID ${LIVESYNC_PLUGIN_ID}`);
        console.log(
            `Official release: ${officialRoot} (main.js ${await hash(officialRoot)}), version ${officialManifest.version}`
        );

        session = await startObsidianLiveSyncSession({
            binary,
            cliBinary,
            vault,
            artifactRoot,
            // A configured Vault whose empty database has no saved identity is paused, so configure it below.
            pluginData: { ...pluginData, isConfigured: false },
            localStorageEntries: createE2eObsidianDeviceLocalState(vault.name),
        });
        await initialiseTemporaryDatabase(cliBinary, session.cliEnv, vault.name);
        await waitForLiveSyncCoreReady(cliBinary, session.cliEnv);
        console.log("The copy runs while the official release is not installed.");

        // The official release, configured like the copy and for the same local database, so that it starts without
        // asking for a set-up. With another name suffix it would open another database, and without the saved
        // identity of the database it would pause at its identity check.
        const sameDatabase = await evalObsidianJson<{
            additionalSuffixOfDatabaseName: string | null;
            localDatabaseIdentity: string | null;
        }>(
            cliBinary,
            [
                "(async()=>{",
                `const settings=${LIVESYNC_PLUGIN_EXPRESSION}.core.services.setting.currentSettings();`,
                "return JSON.stringify({additionalSuffixOfDatabaseName:settings.additionalSuffixOfDatabaseName??null,",
                "localDatabaseIdentity:settings.localDatabaseIdentity??null});",
                "})()",
            ].join(""),
            session.cliEnv
        );
        assertEqual(sameDatabase.localDatabaseIdentity !== null, true, "The copy saved no local database identity.");
        await mkdir(officialDir, { recursive: true });
        for (const file of ["main.js", "manifest.json", "styles.css"]) {
            await copyFile(resolve(officialRoot, file), join(officialDir, file));
        }
        await writeFile(
            join(officialDir, "data.json"),
            JSON.stringify({ ...pluginData, ...sameDatabase }, null, 2),
            "utf8"
        );

        // 1. The official release is enabled while the copy runs.
        const enabling = await evalObsidianJson<{ error: string | null }>(
            cliBinary,
            [
                "(async()=>{",
                "await app.plugins.loadManifests();",
                "let error=null;",
                // As the settings do when a person enables it.
                `try{await app.plugins.enablePluginAndSave(${JSON.stringify(OFFICIAL_ID)});}catch(e){error=String(e);}`,
                "return JSON.stringify({error});",
                "})()",
            ].join(""),
            session.cliEnv
        );
        const alone = await settle(cliBinary, session.cliEnv);
        console.log(
            `Enabling the official release while the copy runs: ${JSON.stringify({ ...alone, notices: undefined })}, ` +
                `error ${enabling.error ?? "none"}, notices ${JSON.stringify(alone.notices)}`
        );
        assertEqual(alone.official.loaded, false, "The official release loaded beside the running copy.");
        assertEqual(alone.copy.ready, true, "The copy stopped although the official release could not load.");
        console.log("1. The copy keeps running alone; the official release does not load beside it.");

        // 2. Obsidian starts with both enabled, in either order: only the official release runs.
        // The notice of a copy which does not run is in the language of Obsidian.
        const phrases: Readonly<Record<string, string>> = {
            en: "Self-hosted LiveSync is enabled as well.",
            ko: "정식 Self-hosted LiveSync도 켜져 있습니다.",
        };
        for (const order of [
            [LIVESYNC_PLUGIN_ID, OFFICIAL_ID],
            [OFFICIAL_ID, LIVESYNC_PLUGIN_ID],
        ]) {
            await stop();
            await startWith(order);
            const started = await waitForState(
                cliBinary,
                session!.cliEnv,
                `Starting with ${order.join(", ")}`,
                (s) => s.official.ready
            );
            const held = await settle(cliBinary, session!.cliEnv);
            assertEqual(started.copy.ready || held.copy.ready, false, `The copy started beside the official release.`);
            assertEqual(held.copy.loaded, true, "Obsidian did not load the copy at all.");
            assertEqual(toldWhy(held), true, "The copy did not tell why it does not run.");
            const language = await evalObsidianJson<string>(
                cliBinary,
                // As Obsidian decides its language.
                "(async()=>JSON.stringify(localStorage.getItem('language')||navigator.language||'en'))()",
                session!.cliEnv
            );
            const phrase = phrases[language.toLowerCase().split("-")[0]];
            if (phrase !== undefined) {
                assertEqual(
                    held.notices.some((notice) => notice.includes(phrase)),
                    true,
                    `The copy did not tell it in the language of Obsidian (${language}): ${JSON.stringify(held.notices)}`
                );
            }
            assertEqual(held.official.ready, true, "The official release stopped.");
            console.log(
                `2. Starting with ${order.join(", ")}: only the official release runs, and the copy says why ` +
                    `(Obsidian in ${language}${phrase === undefined ? ", wording not checked" : ""}).`
            );
        }

        // 3. Once the official release is disabled, the copy starts again.
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "for(const notice of document.querySelectorAll('.notice')) notice.remove();",
                `await app.plugins.disablePluginAndSave(${JSON.stringify(OFFICIAL_ID)});`,
                `await app.plugins.disablePlugin(${JSON.stringify(LIVESYNC_PLUGIN_ID)});`,
                `await app.plugins.enablePlugin(${JSON.stringify(LIVESYNC_PLUGIN_ID)});`,
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session!.cliEnv
        );
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        const restarted = await settle(cliBinary, session!.cliEnv, 1_000);
        assertEqual(
            restarted.notices.some((notice) => notice.includes("Failed to unload")),
            false,
            "Unloading the copy which had not started failed."
        );
        assertEqual(restarted.official.loaded, false, "The official release still runs.");
        console.log("3. The copy starts again once the official release is disabled.");

        // 4. The official release is listed as enabled, but its folder was removed.
        await stop();
        await rm(officialDir, { recursive: true, force: true });
        await startWith([LIVESYNC_PLUGIN_ID, OFFICIAL_ID]);
        await waitForLiveSyncCoreReady(cliBinary, session!.cliEnv);
        const leftover = await settle(cliBinary, session!.cliEnv, 1_000);
        assertEqual(toldWhy(leftover), false, "The copy blamed an official release which is not installed.");
        console.log("4. An official release which is listed but not installed does not stop the copy.");

        // 5. A stand-in which registers no view types runs beside the copy: the copy stops.
        await mkdir(officialDir, { recursive: true });
        await writeFile(
            join(officialDir, "manifest.json"),
            JSON.stringify({ ...officialManifest, description: "A stand-in which registers nothing." }),
            "utf8"
        );
        await writeFile(
            join(officialDir, "main.js"),
            'module.exports = class StandIn extends require("obsidian").Plugin { onload() {} };\n',
            "utf8"
        );
        await evalObsidianJson(
            cliBinary,
            [
                "(async()=>{",
                "await app.plugins.loadManifests();",
                `await app.plugins.enablePluginAndSave(${JSON.stringify(OFFICIAL_ID)});`,
                "return JSON.stringify(true);",
                "})()",
            ].join(""),
            session!.cliEnv
        );
        const stopped = await waitForState(
            cliBinary,
            session!.cliEnv,
            "A stand-in running beside the copy",
            (s) => !s.copy.loaded
        );
        assertEqual(stopped.official.loaded, true, "The stand-in did not run.");
        assertEqual(toldWhy(stopped), true, "The copy stopped without telling why.");
        console.log("5. The copy stops once an official release runs beside it.");
        console.log("Fork beside official scenario passed.");
    } finally {
        await stop().catch((error: unknown) => console.warn(error instanceof Error ? error.message : error));
        await vault.dispose();
    }
}

main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.stack : error);
    process.exit(1);
});
