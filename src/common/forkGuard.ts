/** The ID of the official release of Self-hosted LiveSync. */
export const OFFICIAL_PLUGIN_ID = "obsidian-livesync";

/** The part of Obsidian's plug-in manager which tells which plug-ins are enabled and which are running. */
export type PluginManagerView = {
    /** The IDs of the plug-ins which are enabled in the configuration. */
    readonly enabledPlugins?: ReadonlySet<string>;
    /** The running plug-ins by ID. */
    readonly plugins?: Readonly<Record<string, unknown>>;
};

/**
 * Test whether the official release of Self-hosted LiveSync is enabled or running beside a copy which is installed
 * under another ID.
 * @param ownId - The ID under which this copy is installed.
 * @param manager - Obsidian's plug-in manager.
 * @returns Whether this copy must not run.
 * @remarks A fork which is published under its own ID is a separate plug-in for Obsidian, so both could be enabled
 * and work on the same vault, local database, and remote at once. At start-up the official release can be enabled
 * but not loaded yet, and it can run without being saved as enabled, so either counts. The official release itself
 * never stops for this.
 */
export function isOfficialPluginEnabledBeside(ownId: string, manager: PluginManagerView | undefined): boolean {
    if (ownId === OFFICIAL_PLUGIN_ID || !manager) return false;
    return (
        (manager.enabledPlugins?.has(OFFICIAL_PLUGIN_ID) ?? false) ||
        manager.plugins?.[OFFICIAL_PLUGIN_ID] !== undefined
    );
}
