import { describe, expect, it, vi } from "vitest";
import { LOG_LEVEL_NOTICE } from "@vrtmrz/livesync-commonlib/compat/common/types";
import { promiseWithResolvers } from "octagonal-wheels/promises";
import type { ReflectionTarget } from "@vrtmrz/livesync-commonlib/replication";

vi.mock("@/common/events.ts", () => ({
    EVENT_LAYOUT_READY: "layout-ready",
    EVENT_PLUGIN_LOADED: "plugin-loaded",
    EVENT_REQUEST_RELOAD_SETTING_TAB: "reload-setting-tab",
    EVENT_SETTING_SAVED: "setting-saved",
    eventHub: {
        emitEvent: vi.fn(),
        onEvent: vi.fn(),
    },
}));

vi.mock("@/common/translation", () => ({
    // Keys stand for their messages. The dialogue about a stopped start-up scan keeps its placeholders.
    $msg: (message: string, params: Record<string, string> = {}) =>
        message === "moduleLiveSyncMain.msgOfflineDeletionsStopped"
            ? `${params.count} files, limit ${params.limit}:\n\${paths}\nend`
            : message === "moduleLiveSyncMain.msgMoreOfflineDeletions"
              ? `and ${params.count} more`
              : message,
    setLang: vi.fn(),
}));

vi.mock("@vrtmrz/livesync-commonlib/compat/worker/bgWorker", () => ({
    initialiseWorkerModule: vi.fn(),
}));

import { ModuleLiveSyncMain } from "./ModuleLiveSyncMain.ts";

describe("ModuleLiveSyncMain", () => {
    it.each(["unlock", "cancel"] as const)(
        "keeps database and settings lifecycle behind a pending configuration load: %s",
        async (outcome) => {
            let unlock!: () => void;
            let cancel!: (error: Error) => void;
            const loadSettings = vi.fn(
                () =>
                    new Promise<void>((resolve, reject) => {
                        unlock = resolve;
                        cancel = reject;
                    })
            );
            const appLifecycle = {
                onWireUpEvents: vi.fn(async () => true),
                onInitialise: vi.fn(async () => true),
                onSettingLoaded: vi.fn(async () => true),
                onLoaded: vi.fn(async () => true),
            };
            const openDatabase = vi.fn(async () => undefined);
            const services = {
                context: { events: {} },
                setting: { loadSettings },
                appLifecycle,
                database: { openDatabase },
                databaseEvents: {},
                replicator: {},
            };
            const host = { services, core: { services, addOns: [] }, _log: vi.fn() };
            const pending = ModuleLiveSyncMain.prototype._onLiveSyncLoad.call(host as never);
            await vi.waitFor(() => expect(loadSettings).toHaveBeenCalledOnce());
            expect(appLifecycle.onSettingLoaded).not.toHaveBeenCalled();
            expect(openDatabase).not.toHaveBeenCalled();
            expect(appLifecycle.onLoaded).not.toHaveBeenCalled();

            if (outcome === "cancel") {
                const rejected = expect(pending).rejects.toThrow("synthetic cancelled configuration load");
                cancel(new Error("synthetic cancelled configuration load"));
                await rejected;
                expect(appLifecycle.onSettingLoaded).not.toHaveBeenCalled();
                expect(openDatabase).not.toHaveBeenCalled();
                expect(appLifecycle.onLoaded).not.toHaveBeenCalled();
            } else {
                unlock();
                await expect(pending).resolves.toBe(true);
                expect(appLifecycle.onSettingLoaded).toHaveBeenCalledOnce();
                expect(openDatabase).toHaveBeenCalledOnce();
                expect(appLifecycle.onSettingLoaded.mock.invocationCallOrder[0]).toBeLessThan(
                    openDatabase.mock.invocationCallOrder[0]
                );
            }
        }
    );

    it("reports a database preparation failure at the application boundary", async () => {
        const initialiseDatabase = vi.fn(async () => false);
        const log = vi.fn();
        const host = {
            core: {
                startupDatabaseOptions: {},
                services: {
                    appLifecycle: {
                        onLayoutReady: vi.fn(async () => true),
                    },
                },
            },
            services: {
                API: { getPlatform: () => "desktop" },
                databaseEvents: { initialiseDatabase },
            },
            settings: {
                strictContentCheckOnStartup: false,
                suspendFileWatching: false,
                suspendParseReplicationResult: false,
            },
            _log: log,
        };

        const result = await ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);

        expect(result).toBe(false);
        expect(initialiseDatabase).toHaveBeenCalledWith(false, false, false, true, {
            strictContentCheck: false,
            onOfflineDeletionLimitExceeded: expect.any(Function),
        });
        expect(log).toHaveBeenCalledWith("Ui.Common.LocalDatabaseInitialisationFailed", LOG_LEVEL_NOTICE);
    });

    it.each(["accepted", "declined", "rejected"] as const)(
        "awaits startup failure registration: %s",
        async (result) => {
            const registered = promiseWithResolvers<boolean>();
            const target = { documentId: "pending.md", revision: "1-pending" } as ReflectionTarget;
            const failure = new Error("Content unavailable");
            const onFileReflectionFailed = vi.fn(() => registered.promise);
            const appLifecycle = {
                onLayoutReady: vi.fn(async () => true),
                onFirstInitialise: vi.fn(async () => true),
                onScanningStartupIssues: vi.fn(async () => true),
            };
            const initialiseDatabase = vi.fn(
                async (
                    _showNotice: boolean,
                    _rebuild: boolean,
                    _ignoreSuspending: boolean,
                    _continueOnFailure: boolean,
                    options: {
                        onReflectionFailed: (target: ReflectionTarget, error: unknown) => Promise<void>;
                    }
                ) => {
                    await options.onReflectionFailed(target, failure);
                    return "completed-with-file-failures";
                }
            );
            const host = {
                core: {
                    startupDatabaseOptions: { recoverFileReflectionFailures: true },
                    services: { appLifecycle },
                },
                services: {
                    API: { getPlatform: () => "ios" },
                    appLifecycle,
                    control: { applySettings: vi.fn(async () => undefined) },
                    databaseEvents: { initialiseDatabase },
                    replication: { onFileReflectionFailed },
                },
                settings: { suspendFileWatching: false, suspendParseReplicationResult: false },
                _log: vi.fn(),
            };
            const starting = ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);
            await vi.waitFor(() => expect(onFileReflectionFailed).toHaveBeenCalledExactlyOnceWith(target, failure));
            expect(appLifecycle.onFirstInitialise).not.toHaveBeenCalled();
            if (result === "rejected") {
                const registrationFailure = new Error("Failure retention could not be saved");
                const rejected = expect(starting).rejects.toBe(registrationFailure);
                registered.reject(registrationFailure);
                await rejected;
                expect(appLifecycle.onFirstInitialise).not.toHaveBeenCalled();
                return;
            }
            registered.resolve(result === "accepted");
            await expect(starting).resolves.toBe(true);
            expect(appLifecycle.onFirstInitialise).toHaveBeenCalledOnce();
        }
    );

    it("warns when start-up continues with individual file failures", async () => {
        const initialiseDatabase = vi.fn(async () => "completed-with-file-failures");
        const log = vi.fn();
        const appLifecycle = {
            onLayoutReady: vi.fn(async () => true),
            onFirstInitialise: vi.fn(async () => true),
            onScanningStartupIssues: vi.fn(async () => true),
        };
        const host = {
            core: {
                startupDatabaseOptions: {},
                services: { appLifecycle },
            },
            services: {
                API: { getPlatform: () => "desktop" },
                appLifecycle,
                control: { applySettings: vi.fn(async () => undefined) },
                databaseEvents: { initialiseDatabase },
            },
            settings: {
                suspendFileWatching: false,
                suspendParseReplicationResult: false,
            },
            _log: log,
        };

        const result = await ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);

        expect(result).toBe(true);
        expect(log).toHaveBeenCalledWith("Ui.Common.SomeFilesCouldNotBeSynchronised", LOG_LEVEL_NOTICE);
    });

    it("passes strict startup database options to initialisation", async () => {
        const initialiseDatabase = vi.fn(async () => false);
        const host = {
            core: {
                startupDatabaseOptions: {
                    ignoreSuspending: true,
                    continueOnFileFailure: false,
                },
                services: {
                    appLifecycle: {
                        onLayoutReady: vi.fn(async () => true),
                    },
                },
            },
            services: {
                API: { getPlatform: () => "desktop" },
                databaseEvents: { initialiseDatabase },
            },
            settings: {
                suspendFileWatching: false,
                suspendParseReplicationResult: false,
            },
            _log: vi.fn(),
        };

        await ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);

        expect(initialiseDatabase).toHaveBeenCalledWith(false, false, true, false, {
            strictContentCheck: true,
            onOfflineDeletionLimitExceeded: expect.any(Function),
        });
    });

    it("passes the strict content check setting for ordinary Obsidian start-up", async () => {
        const initialiseDatabase = vi.fn(async () => false);
        const host = {
            core: {
                startupDatabaseOptions: {},
                services: {
                    appLifecycle: {
                        onLayoutReady: vi.fn(async () => true),
                    },
                },
            },
            services: {
                API: { getPlatform: () => "desktop" },
                databaseEvents: { initialiseDatabase },
            },
            settings: {
                strictContentCheckOnStartup: true,
                suspendFileWatching: false,
                suspendParseReplicationResult: false,
            },
            _log: vi.fn(),
        };

        await ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);

        expect(initialiseDatabase).toHaveBeenCalledWith(false, false, false, true, {
            strictContentCheck: true,
            onOfflineDeletionLimitExceeded: expect.any(Function),
        });
    });

    it.each(["server", "browser"])(
        "keeps the strict content check on non-Obsidian host start-up (%s)",
        async (platform) => {
            const initialiseDatabase = vi.fn(async () => false);
            const host = {
                core: {
                    startupDatabaseOptions: { ignoreSuspending: false, continueOnFileFailure: true },
                    services: {
                        appLifecycle: {
                            onLayoutReady: vi.fn(async () => true),
                        },
                    },
                },
                services: {
                    API: { getPlatform: () => platform },
                    databaseEvents: { initialiseDatabase },
                },
                settings: {
                    strictContentCheckOnStartup: false,
                    suspendFileWatching: false,
                    suspendParseReplicationResult: false,
                },
                _log: vi.fn(),
            };

            await ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);

            expect(initialiseDatabase).toHaveBeenCalledWith(false, false, false, true, {
                strictContentCheck: true,
                onOfflineDeletionLimitExceeded: expect.any(Function),
            });
        }
    );

    it("keeps explicit recovery startup options strict when the setting is off", async () => {
        const initialiseDatabase = vi.fn(async () => false);
        const host = {
            core: {
                startupDatabaseOptions: {
                    ignoreSuspending: false,
                    continueOnFileFailure: false,
                },
                services: {
                    appLifecycle: {
                        onLayoutReady: vi.fn(async () => true),
                    },
                },
            },
            services: {
                API: { getPlatform: () => "desktop" },
                databaseEvents: { initialiseDatabase },
            },
            settings: {
                strictContentCheckOnStartup: false,
                suspendFileWatching: false,
                suspendParseReplicationResult: false,
            },
            _log: vi.fn(),
        };

        await ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);

        expect(initialiseDatabase).toHaveBeenCalledWith(false, false, false, false, {
            strictContentCheck: true,
            onOfflineDeletionLimitExceeded: expect.any(Function),
        });
    });
    describe("a start-up scan which stopped because many files are missing", () => {
        const KEEP = "moduleLiveSyncMain.optionKeepLiveSyncStopped";
        const RECORD = "moduleLiveSyncMain.optionRecordDeletionsOnce";
        type ScanOptions = {
            ignoreOfflineDeletionLimit?: boolean;
            onOfflineDeletionLimitExceeded: (report: { paths: string[]; limit: number }) => void;
        };

        /** A host whose first initialisation stops for `paths`, and whose later ones return `afterwards`. */
        function stoppedHost(paths: string[], answer: string | false, afterwards: boolean | string = true) {
            const optionsSeen: ScanOptions[] = [];
            const initialiseDatabase = vi.fn(
                async (
                    _notice: boolean,
                    _reopen: boolean,
                    _suspending: boolean,
                    _failure: boolean,
                    options: ScanOptions
                ) => {
                    optionsSeen.push(options);
                    if (optionsSeen.length === 1) {
                        options.onOfflineDeletionLimitExceeded({ paths, limit: 10 });
                        return false;
                    }
                    return afterwards;
                }
            );
            const askSelectStringDialogue = vi.fn(async () => answer);
            const appLifecycle = {
                onLayoutReady: vi.fn(async () => true),
                onFirstInitialise: vi.fn(async () => true),
                onScanningStartupIssues: vi.fn(async () => true),
            };
            const log = vi.fn();
            const host = {
                core: {
                    startupDatabaseOptions: {},
                    confirm: { askSelectStringDialogue },
                    services: { appLifecycle },
                },
                services: {
                    API: { getPlatform: () => "desktop" },
                    appLifecycle,
                    control: { applySettings: vi.fn(async () => undefined) },
                    databaseEvents: { initialiseDatabase },
                },
                settings: { suspendFileWatching: false, suspendParseReplicationResult: false },
                _log: log,
                _askToRecordOfflineDeletionsOnce: ModuleLiveSyncMain.prototype._askToRecordOfflineDeletionsOnce,
            };
            return { host, initialiseDatabase, askSelectStringDialogue, appLifecycle, log, optionsSeen };
        }
        const start = (host: unknown) => ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);
        const paths = Array.from({ length: 12 }, (_, i) => `Folder/note-${i + 1}.md`);

        it.each([
            ["chooses to keep LiveSync stopped", KEEP],
            ["dismisses the dialogue", false],
        ] as const)("stays stopped when the person %s", async (_name, answer) => {
            const f = stoppedHost(paths, answer);

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.initialiseDatabase).toHaveBeenCalledOnce();
            expect(f.appLifecycle.onFirstInitialise).not.toHaveBeenCalled();
            expect(f.log).toHaveBeenCalledWith("Ui.Common.LocalDatabaseInitialisationFailed", LOG_LEVEL_NOTICE);
        });

        it("offers to keep LiveSync stopped first and by default", async () => {
            const f = stoppedHost(paths, KEEP);

            await start(f.host);

            const [message, buttons, options] = f.askSelectStringDialogue.mock.calls[0] as unknown as [
                string,
                string[],
                { defaultAction: string; title: string },
            ];
            expect(buttons).toEqual([KEEP, RECORD]);
            expect(options.defaultAction).toBe(KEEP);
            expect(options.title).toBe("moduleLiveSyncMain.titleOfflineDeletionsStopped");
            // The number, the limit, the first ten paths, and how many more there are.
            expect(message).toBe(
                [
                    "12 files, limit 10:",
                    ...paths.slice(0, 10).map((path) => `- \`${path}\``),
                    "",
                    "and 2 more",
                    "end",
                ].join("\n")
            );
        });

        it("shows a path with a dollar sign as it is", async () => {
            const f = stoppedHost(["Prices/$&.md", "Prices/$1 and $'.md"], KEEP);

            await start(f.host);

            const [[message]] = f.askSelectStringDialogue.mock.calls as unknown as [[string]];
            expect(message).toBe("2 files, limit 10:\n- `Prices/$&.md`\n- `Prices/$1 and $'.md`\nend");
        });

        it("records the deletions for this run when the person chooses to", async () => {
            const f = stoppedHost(paths, RECORD);

            await expect(start(f.host)).resolves.toBe(true);

            expect(f.initialiseDatabase).toHaveBeenCalledTimes(2);
            expect(f.optionsSeen[0].ignoreOfflineDeletionLimit).toBeUndefined();
            expect(f.optionsSeen[1].ignoreOfflineDeletionLimit).toBe(true);
            expect(f.initialiseDatabase.mock.calls[1].slice(0, 4)).toEqual(
                f.initialiseDatabase.mock.calls[0].slice(0, 4)
            );
            expect(f.appLifecycle.onFirstInitialise).toHaveBeenCalledOnce();
            expect(f.log).not.toHaveBeenCalledWith("Ui.Common.LocalDatabaseInitialisationFailed", LOG_LEVEL_NOTICE);
        });

        it("asks once, and reports the failure, when the second initialisation fails as well", async () => {
            const f = stoppedHost(paths, RECORD, false);

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.initialiseDatabase).toHaveBeenCalledTimes(2);
            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.log).toHaveBeenCalledWith("Ui.Common.LocalDatabaseInitialisationFailed", LOG_LEVEL_NOTICE);
        });

        it("does not ask when the initialisation failed for another reason", async () => {
            const f = stoppedHost(paths, RECORD);
            f.initialiseDatabase.mockImplementation(async () => false);

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.askSelectStringDialogue).not.toHaveBeenCalled();
            expect(f.initialiseDatabase).toHaveBeenCalledOnce();
        });

        it("passes a start-up option which ignores the limit for this run", async () => {
            const f = stoppedHost(paths, KEEP);
            (
                f.host.core.startupDatabaseOptions as { ignoreOfflineDeletionLimit?: boolean }
            ).ignoreOfflineDeletionLimit = true;
            f.initialiseDatabase.mockImplementation(async (_n, _r, _s, _f, options: ScanOptions) => {
                f.optionsSeen.push(options);
                return true;
            });

            await expect(start(f.host)).resolves.toBe(true);

            expect(f.optionsSeen[0].ignoreOfflineDeletionLimit).toBe(true);
            expect(f.askSelectStringDialogue).not.toHaveBeenCalled();
        });
    });
});
