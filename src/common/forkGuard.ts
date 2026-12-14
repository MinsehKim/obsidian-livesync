/** The ID of the official release of Self-hosted LiveSync. */
export const OFFICIAL_PLUGIN_ID = "obsidian-livesync";

/** The part of Obsidian's plug-in manager which tells which plug-ins are installed, enabled, and running. */
export type PluginManagerView = {
    /** The manifests of the installed plug-ins by ID. */
    readonly manifests?: Readonly<Record<string, unknown>>;
    /** The IDs of the plug-ins which are enabled in the configuration. */
    readonly enabledPlugins?: ReadonlySet<string>;
    /** The running plug-ins by ID. */
    readonly plugins?: Readonly<Record<string, unknown>>;
};

/**
 * Test whether the official release of Self-hosted LiveSync is due to run beside a copy which is installed under
 * another ID, as Obsidian loads its plug-ins.
 * @param ownId - The ID under which this copy is installed.
 * @param manager - Obsidian's plug-in manager.
 * @returns Whether this copy must not start.
 * @remarks A fork which is published under its own ID is a separate plug-in for Obsidian, so both could be enabled
 * and work on the same vault, local database, and remote at once. While Obsidian loads its plug-ins, the official
 * release can be enabled but not loaded yet, so being enabled counts, as long as it is installed: an ID which stays
 * in the configuration after its folder was removed does not stop this copy. The official release itself never
 * stops for this.
 */
export function isOfficialPluginEnabledBeside(ownId: string, manager: PluginManagerView | undefined): boolean {
    if (ownId === OFFICIAL_PLUGIN_ID || !manager) return false;
    if (isOfficialPluginRunningBeside(ownId, manager)) return true;
    return (
        manager.manifests?.[OFFICIAL_PLUGIN_ID] !== undefined &&
        (manager.enabledPlugins?.has(OFFICIAL_PLUGIN_ID) ?? false)
    );
}

/**
 * Test whether the official release of Self-hosted LiveSync runs beside a copy which is installed under another ID.
 * @param ownId - The ID under which this copy is installed.
 * @param manager - Obsidian's plug-in manager.
 * @returns Whether this copy has to stop.
 * @remarks Once this copy runs, only an official release which actually runs beside it matters. One which Obsidian
 * could not load, for example because this copy holds a view type which both register, does not.
 */
export function isOfficialPluginRunningBeside(ownId: string, manager: PluginManagerView | undefined): boolean {
    if (ownId === OFFICIAL_PLUGIN_ID || !manager) return false;
    return manager.plugins?.[OFFICIAL_PLUGIN_ID] !== undefined;
}
