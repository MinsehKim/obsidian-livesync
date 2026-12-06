/**
 * The plug-in ID under which the end-to-end runner installs and addresses Self-hosted LiveSync.
 * @remarks A fork can publish its build under another ID, so that the application does not offer the official
 * release as an update to it. Set `E2E_PLUGIN_ID` to test such a build.
 */
export const LIVESYNC_PLUGIN_ID = process.env.E2E_PLUGIN_ID || "obsidian-livesync";

/** The expression which refers to the installed plug-in inside Obsidian. */
export const LIVESYNC_PLUGIN_EXPRESSION = `app.plugins.plugins[${JSON.stringify(LIVESYNC_PLUGIN_ID)}]`;
