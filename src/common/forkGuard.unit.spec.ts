import { describe, expect, it } from "vitest";
import { isOfficialPluginEnabledBeside, OFFICIAL_PLUGIN_ID } from "./forkGuard";

const FORK_ID = "obsidian-livesync-minseh";

describe("isOfficialPluginEnabledBeside", () => {
    it("stops a copy under another ID while the official release is enabled", () => {
        expect(isOfficialPluginEnabledBeside(FORK_ID, { enabledPlugins: new Set([OFFICIAL_PLUGIN_ID]) })).toBe(true);
    });

    it("stops a copy under another ID while the official release runs without being saved as enabled", () => {
        expect(
            isOfficialPluginEnabledBeside(FORK_ID, { enabledPlugins: new Set(), plugins: { [OFFICIAL_PLUGIN_ID]: {} } })
        ).toBe(true);
    });

    it("lets a copy under another ID run while the official release is neither enabled nor running", () => {
        expect(
            isOfficialPluginEnabledBeside(FORK_ID, { enabledPlugins: new Set([FORK_ID]), plugins: { [FORK_ID]: {} } })
        ).toBe(false);
        expect(isOfficialPluginEnabledBeside(FORK_ID, {})).toBe(false);
        expect(isOfficialPluginEnabledBeside(FORK_ID, undefined)).toBe(false);
    });

    it("never stops the official release itself", () => {
        expect(
            isOfficialPluginEnabledBeside(OFFICIAL_PLUGIN_ID, {
                enabledPlugins: new Set([OFFICIAL_PLUGIN_ID]),
                plugins: { [OFFICIAL_PLUGIN_ID]: {} },
            })
        ).toBe(false);
    });
});
