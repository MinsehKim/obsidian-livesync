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
    // Keys stand for their messages. The dialogue about a stopped start-up scan keeps its placeholder.
    $msg: (message: string, params: Record<string, string> = {}) =>
        ({
            "moduleLiveSyncMain.msgOfflineDeletionsStopped": `${params.count} files, limit ${params.limit}:\n\${paths}\nend`,
            "moduleLiveSyncMain.msgMoreOfflineDeletions": `and ${params.count} more`,
            "moduleLiveSyncMain.titleAllOfflineDeletions": `All ${params.count} paths`,
        })[message] ?? message,
    setLang: vi.fn(),
}));

vi.mock("@vrtmrz/livesync-commonlib/compat/worker/bgWorker", () => ({
    initialiseWorkerModule: vi.fn(),
}));

import { asInlineCode, listOfflineDeletionPaths, ModuleLiveSyncMain } from "./ModuleLiveSyncMain.ts";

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
        const LIMIT = 10;
        type ScanOptions = {
            strictContentCheck: boolean;
            ignoreOfflineDeletionLimit?: boolean;
            onOfflineDeletionLimitExceeded: (report: { paths: string[]; limit: number }) => void;
        };

        /**
         * A host whose scan stops, as the library does, while more files than the limit are missing and the scan was
         * not asked to ignore the limit. Otherwise the scan records what is missing and returns `outcome`.
         */
        function stoppedHost(initiallyMissing: string[], answers: (string | false)[]) {
            const state = { missing: [...initiallyMissing], outcome: true as boolean | string };
            const optionsSeen: ScanOptions[] = [];
            const recorded: string[] = [];
            const initialiseDatabase = vi.fn(
                async (
                    _notice: boolean,
                    _reopen: boolean,
                    _suspending: boolean,
                    _failure: boolean,
                    options: ScanOptions
                ) => {
                    optionsSeen.push(options);
                    if (state.missing.length > LIMIT && options.ignoreOfflineDeletionLimit !== true) {
                        options.onOfflineDeletionLimitExceeded({ paths: [...state.missing], limit: LIMIT });
                        return false;
                    }
                    if (state.outcome !== false) recorded.push(...state.missing);
                    return state.outcome;
                }
            );
            /** What happens while each dialogue is open, by the number of the dialogue. */
            const whileOpen: (() => void)[] = [];
            const askSelectStringDialogue = vi.fn(async (_message: string) => {
                const asked = askSelectStringDialogue.mock.calls.length - 1;
                whileOpen[asked]?.();
                return answers[asked] ?? false;
            });
            const appLifecycle = {
                onLayoutReady: vi.fn(async () => true),
                onFirstInitialise: vi.fn(async () => true),
                onScanningStartupIssues: vi.fn(async () => true),
            };
            const log = vi.fn();
            const host = {
                core: {
                    startupDatabaseOptions: {} as { ignoreOfflineDeletionLimit?: boolean },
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
                askToRecordOfflineDeletionsOnce: ModuleLiveSyncMain.prototype.askToRecordOfflineDeletionsOnce,
            };
            return {
                host,
                state,
                initialiseDatabase,
                askSelectStringDialogue,
                whileOpen,
                appLifecycle,
                log,
                optionsSeen,
                recorded,
            };
        }
        const start = (host: unknown) => ModuleLiveSyncMain.prototype._onLiveSyncReady.call(host as never);
        const notes = (from: number, count: number) =>
            Array.from({ length: count }, (_, i) => `Folder/note-${from + i}.md`);
        const paths = notes(1, 12);
        const messageOf = (f: ReturnType<typeof stoppedHost>, asked = 0) =>
            f.askSelectStringDialogue.mock.calls[asked][0];
        const FAILED_NOTICE = ["Ui.Common.LocalDatabaseInitialisationFailed", LOG_LEVEL_NOTICE] as const;

        it.each([
            ["chooses to keep LiveSync stopped", KEEP],
            ["dismisses the dialogue", false],
        ] as const)("stays stopped when the person %s", async (_name, answer) => {
            const f = stoppedHost(paths, [answer]);

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.initialiseDatabase).toHaveBeenCalledOnce();
            expect(f.recorded).toEqual([]);
            expect(f.appLifecycle.onFirstInitialise).not.toHaveBeenCalled();
            expect(f.log).toHaveBeenCalledWith(...FAILED_NOTICE);
        });

        it("offers to keep LiveSync stopped first and by default", async () => {
            const f = stoppedHost(paths, [KEEP]);

            await start(f.host);

            const [message, buttons, options] = f.askSelectStringDialogue.mock.calls[0] as unknown as [
                string,
                string[],
                { defaultAction: string; title: string },
            ];
            expect(buttons).toEqual([KEEP, RECORD]);
            expect(options.defaultAction).toBe(KEEP);
            expect(options.title).toBe("moduleLiveSyncMain.titleOfflineDeletionsStopped");
            // The number, the limit, the first ten paths, how many more there are, and a folded list of all of them.
            expect(message).toBe(
                [
                    "12 files, limit 10:",
                    ...paths.slice(0, 10).map((path) => `- \`${path}\``),
                    "",
                    "and 2 more",
                    "",
                    "> [!DETAILS]- All 12 paths",
                    ...paths.map((path) => `> - \`${path}\``),
                    "end",
                ].join("\n")
            );
        });

        it("shows a path with a dollar sign as it is", async () => {
            const odd = ["Prices/$&.md", "Prices/$1 and $'.md", ...notes(1, 9)];
            const f = stoppedHost(odd, [KEEP]);

            await start(f.host);

            expect(messageOf(f)).toContain("11 files, limit 10:\n- `Prices/$&.md`\n- `Prices/$1 and $'.md`\n");
        });

        it("records the deletions for this run when the person chooses to, after counting again", async () => {
            const f = stoppedHost(paths, [RECORD]);

            await expect(start(f.host)).resolves.toBe(true);

            // The first scan stopped, the scan after the answer stopped on the same paths, and the third ignored the limit.
            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.optionsSeen.map((options) => options.ignoreOfflineDeletionLimit)).toEqual([
                undefined,
                undefined,
                true,
            ]);
            expect(f.optionsSeen[2]).toEqual({ ...f.optionsSeen[0], ignoreOfflineDeletionLimit: true });
            const calls = f.initialiseDatabase.mock.calls.map((call) => call.slice(0, 4));
            expect(calls).toEqual([calls[0], calls[0], calls[0]]);
            expect(f.recorded).toEqual(paths);
            expect(f.appLifecycle.onFirstInitialise).toHaveBeenCalledOnce();
            expect(f.log).not.toHaveBeenCalledWith(...FAILED_NOTICE);
        });

        it("asks again about files which went missing while the dialogue was open", async () => {
            const later = notes(101, 12);
            const f = stoppedHost(paths, [RECORD, KEEP]);
            f.whileOpen[0] = () => f.state.missing.push(...later);

            await expect(start(f.host)).resolves.toBe(false);

            // Nothing was recorded: the second dialogue named all twenty-four, and the person kept LiveSync stopped.
            expect(f.askSelectStringDialogue).toHaveBeenCalledTimes(2);
            expect(messageOf(f, 0)).toContain("12 files, limit 10:");
            expect(messageOf(f, 1)).toContain("24 files, limit 10:");
            expect(messageOf(f, 1)).toContain(`> - \`${later[11]}\``);
            expect(f.optionsSeen.every((options) => options.ignoreOfflineDeletionLimit !== true)).toBe(true);
            expect(f.recorded).toEqual([]);
            expect(f.log).toHaveBeenCalledWith(...FAILED_NOTICE);
        });

        it("records only what the person was shown, once the person has chosen it", async () => {
            const later = notes(101, 12);
            const f = stoppedHost(paths, [RECORD, RECORD]);
            f.whileOpen[0] = () => f.state.missing.push(...later);

            await expect(start(f.host)).resolves.toBe(true);

            expect(f.askSelectStringDialogue).toHaveBeenCalledTimes(2);
            // Stopped, stopped on more files, stopped on the same files after the second answer, then recorded.
            expect(f.optionsSeen.map((options) => options.ignoreOfflineDeletionLimit)).toEqual([
                undefined,
                undefined,
                undefined,
                true,
            ]);
            expect(f.recorded).toEqual([...paths, ...later]);
        });

        it("records without asking again when some of the files have returned", async () => {
            const f = stoppedHost(paths, [RECORD]);
            f.whileOpen[0] = () => f.state.missing.pop();

            await expect(start(f.host)).resolves.toBe(true);

            // Eleven of the twelve are still missing, and the person chose all of them.
            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.recorded).toEqual(paths.slice(0, 11));
        });

        it("starts as usual when enough files have returned while the dialogue was open", async () => {
            const f = stoppedHost(paths, [RECORD]);
            f.whileOpen[0] = () => f.state.missing.splice(LIMIT);

            await expect(start(f.host)).resolves.toBe(true);

            // The scan after the answer was within the limit, so no scan ignored the limit.
            expect(f.optionsSeen.map((options) => options.ignoreOfflineDeletionLimit)).toEqual([undefined, undefined]);
            expect(f.recorded).toEqual(paths.slice(0, LIMIT));
        });

        it("asks about every file again when other files are missing instead", async () => {
            const others = notes(201, 12);
            const f = stoppedHost(paths, [RECORD, KEEP]);
            f.whileOpen[0] = () => f.state.missing.splice(0, f.state.missing.length, ...others);

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.askSelectStringDialogue).toHaveBeenCalledTimes(2);
            expect(messageOf(f, 1)).toContain(`- \`${others[0]}\``);
            expect(f.recorded).toEqual([]);
        });

        it("reports the failure when the scan after the answer fails for another reason", async () => {
            const f = stoppedHost(paths, [RECORD]);
            f.whileOpen[0] = () => {
                f.state.missing.splice(LIMIT);
                f.state.outcome = false;
            };

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.initialiseDatabase).toHaveBeenCalledTimes(2);
            expect(f.log).toHaveBeenCalledWith(...FAILED_NOTICE);
        });

        it("asks once, and reports the failure, when the scan which records the deletions fails", async () => {
            const f = stoppedHost(paths, [RECORD]);
            f.state.outcome = false;

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.initialiseDatabase).toHaveBeenCalledTimes(3);
            expect(f.askSelectStringDialogue).toHaveBeenCalledOnce();
            expect(f.log).toHaveBeenCalledWith(...FAILED_NOTICE);
        });

        it("does not ask when the initialisation failed for another reason", async () => {
            const f = stoppedHost(paths.slice(0, LIMIT), [RECORD]);
            f.state.outcome = false;

            await expect(start(f.host)).resolves.toBe(false);

            expect(f.askSelectStringDialogue).not.toHaveBeenCalled();
            expect(f.initialiseDatabase).toHaveBeenCalledOnce();
        });

        it("passes a start-up option which ignores the limit for this run", async () => {
            const f = stoppedHost(paths, [KEEP]);
            f.host.core.startupDatabaseOptions.ignoreOfflineDeletionLimit = true;

            await expect(start(f.host)).resolves.toBe(true);

            expect(f.optionsSeen.map((options) => options.ignoreOfflineDeletionLimit)).toEqual([true]);
            expect(f.askSelectStringDialogue).not.toHaveBeenCalled();
            expect(f.recorded).toEqual(paths);
        });
    });

    describe("the list of paths in that dialogue", () => {
        const more = (count: number) => `and ${count} more`;
        const all = (count: number) => `All ${count} paths`;

        it("writes a path as inline code, whatever backticks it holds", () => {
            expect(asInlineCode("notes/a.md")).toBe("`notes/a.md`");
            expect(asInlineCode("notes/a`b.md")).toBe("``notes/a`b.md``");
            expect(asInlineCode("notes/a``b`c.md")).toBe("```notes/a``b`c.md```");
            expect(asInlineCode("`quoted`.md")).toBe("`` `quoted`.md ``");
            expect(asInlineCode("ends with `")).toBe("`` ends with ` ``");
        });

        it("names every path when there are no more than ten", () => {
            const few = Array.from({ length: 10 }, (_, i) => `note-${i}.md`);

            expect(listOfflineDeletionPaths(few, more, all)).toBe(few.map((path) => `- \`${path}\``).join("\n"));
        });

        it("folds the list of all paths, and leaves out those beyond a thousand", () => {
            const many = Array.from({ length: 1003 }, (_, i) => `note-${i}.md`);

            const lines = listOfflineDeletionPaths(many, more, all).split("\n");

            expect(lines.slice(0, 14)).toEqual([
                ...many.slice(0, 10).map((path) => `- \`${path}\``),
                "",
                "and 993 more",
                "",
                "> [!DETAILS]- All 1003 paths",
            ]);
            expect(lines.slice(14, 1014)).toEqual(many.slice(0, 1000).map((path) => `> - \`${path}\``));
            expect(lines.slice(1014)).toEqual([">", "> and 3 more"]);
        });
    });
});
