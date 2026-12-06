import { describe, expect, it } from "vitest";
import { isOfficialPluginEnabledBeside, isOfficialPluginRunningBeside, OFFICIAL_PLUGIN_ID } from "./forkGuard";

const FORK_ID = "obsidian-livesync-minseh";
const installed = { [OFFICIAL_PLUGIN_ID]: {}, [FORK_ID]: {} };

describe("isOfficialPluginEnabledBeside", () => {
    it("stops a copy under another ID while the official release is installed and enabled", () => {
        expect(
            isOfficialPluginEnabledBeside(FORK_ID, {
                manifests: installed,
                enabledPlugins: new Set([OFFICIAL_PLUGIN_ID]),
            })
        ).toBe(true);
    });

    it("stops a copy under another ID while the official release runs without being saved as enabled", () => {
        expect(
            isOfficialPluginEnabledBeside(FORK_ID, {
                manifests: installed,
                enabledPlugins: new Set(),
                plugins: { [OFFICIAL_PLUGIN_ID]: {} },
            })
        ).toBe(true);
    });

    it("lets a copy run while the official release is enabled in the configuration but not installed", () => {
        expect(
            isOfficialPluginEnabledBeside(FORK_ID, {
                manifests: { [FORK_ID]: {} },
                enabledPlugins: new Set([OFFICIAL_PLUGIN_ID, FORK_ID]),
            })
        ).toBe(false);
    });

    it("lets a copy under another ID run while the official release is neither enabled nor running", () => {
        expect(
            isOfficialPluginEnabledBeside(FORK_ID, {
                manifests: installed,
                enabledPlugins: new Set([FORK_ID]),
                plugins: { [FORK_ID]: {} },
            })
        ).toBe(false);
        expect(isOfficialPluginEnabledBeside(FORK_ID, {})).toBe(false);
        expect(isOfficialPluginEnabledBeside(FORK_ID, undefined)).toBe(false);
    });

    it("never stops the official release itself", () => {
        expect(
            isOfficialPluginEnabledBeside(OFFICIAL_PLUGIN_ID, {
                manifests: installed,
                enabledPlugins: new Set([OFFICIAL_PLUGIN_ID]),
                plugins: { [OFFICIAL_PLUGIN_ID]: {} },
            })
        ).toBe(false);
    });
});

describe("isOfficialPluginRunningBeside", () => {
    it("stops a running copy only when the official release actually runs", () => {
        expect(isOfficialPluginRunningBeside(FORK_ID, { plugins: { [OFFICIAL_PLUGIN_ID]: {} } })).toBe(true);
        // Enabled, but Obsidian could not load it beside this copy.
        expect(
            isOfficialPluginRunningBeside(FORK_ID, {
                manifests: installed,
                enabledPlugins: new Set([OFFICIAL_PLUGIN_ID]),
                plugins: {},
            })
        ).toBe(false);
    });

    it("never stops the official release itself", () => {
        expect(isOfficialPluginRunningBeside(OFFICIAL_PLUGIN_ID, { plugins: { [OFFICIAL_PLUGIN_ID]: {} } })).toBe(
            false
        );
    });
});
