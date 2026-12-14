import { evalObsidianJson } from "./cli.ts";
import { LIVESYNC_PLUGIN_EXPRESSION, LIVESYNC_PLUGIN_ID } from "./pluginId.ts";

/**
 * Initialise the empty database of a new test Vault, then load it as a configured Vault, so that the ordinary
 * local database identity check can run.
 * @remarks A configured Vault whose empty database has no saved identity is paused since 1.0.55. This follows
 * `minio-upload.ts`, for the plug-in ID under test.
 */
export async function initialiseTemporaryDatabase(
    cliBinary: string,
    env: NodeJS.ProcessEnv,
    vaultName: string
): Promise<void> {
    const id = JSON.stringify(LIVESYNC_PLUGIN_ID);
    await evalObsidianJson<boolean>(
        cliBinary,
        [
            "(async()=>{",
            "const plugins=app.plugins;",
            `const core=${LIVESYNC_PLUGIN_EXPRESSION}.core;`,
            "const setting=core.services.setting;",
            `if(app.vault.getName()!==${JSON.stringify(vaultName)}||setting.currentSettings().isConfigured) throw new Error('Expected a new test Vault');`,
            "await core.rebuilder.resetLocalDatabase();",
            "if(!setting.currentSettings().localDatabaseIdentity) throw new Error('Missing test database identity');",
            "await setting.savePartialSettings({isConfigured:true});",
            `await plugins.disablePlugin(${id});`,
            `await plugins.enablePlugin(${id});`,
            "return JSON.stringify(true);",
            "})()",
        ].join(""),
        env
    );
}
