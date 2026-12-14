import { useReflectionRecoveryReview } from "./serviceFeatures/replication/reflectionRecoveryReview";
import type { ReplicationSchedulingViews } from "./serviceFeatures/replicationScheduling";
import { useP2PSettingsPreparation } from "@/serviceFeatures/useP2PSettingsPreparation";
import { LOG_LEVEL_URGENT } from "octagonal-wheels/common/logger";
import { getLanguage, Notice, Plugin, type App, type PluginManifest } from "./deps";
import {
    isOfficialPluginEnabledBeside,
    isOfficialPluginRunningBeside,
    type PluginManagerView,
} from "@/common/forkGuard";
import { $msg, getResolvedLang } from "@/common/translation";
import type { I18N_LANGS } from "@/common/rosetta";
import { setGetLanguage } from "@vrtmrz/livesync-commonlib/compat/common/coreEnvFunctions";
setGetLanguage(getLanguage);
import { LiveSyncCommands } from "./features/LiveSyncCommands.ts";
import { HiddenFileSync } from "./features/HiddenFileSync/CmdHiddenFileSync.ts";
import { ConfigSync } from "./features/ConfigSync/CmdConfigSync.ts";
// import { ModuleDev } from "./modules/extras/ModuleDev.ts";

import { ModuleLog } from "./modules/features/ModuleLog.ts";
import { withOwnedResource } from "octagonal-wheels/resource";
import { ModuleObsidianEvents } from "./modules/essentialObsidian/ModuleObsidianEvents.ts";
import { ModuleObsidianSettingDialogue } from "./modules/features/ModuleObsidianSettingTab.ts";
import { ModuleObsidianDocumentHistory } from "./modules/features/ModuleObsidianDocumentHistory.ts";
import { ModuleObsidianGlobalHistory } from "./modules/features/ModuleGlobalHistory.ts";
import { LocalDatabaseMaintenance } from "./features/LocalDatabaseMainte/CmdLocalDatabaseMainte.ts";
import { ObsidianServiceHub } from "./modules/services/ObsidianServiceHub.ts";
import { ObsidianRebuilder } from "@/serviceModules/ObsidianRebuilder.ts";
import { ServiceDatabaseFileAccess } from "@/serviceModules/DatabaseFileAccess.ts";
import { ServiceFileAccessObsidian } from "@/serviceModules/ServiceFileAccessImpl.ts";
import { StorageAccessManager } from "@vrtmrz/livesync-commonlib/compat/managers/StorageProcessingManager";
import { ServiceFileHandler } from "./serviceModules/FileHandler.ts";
import { FileAccessObsidian } from "./serviceModules/FileAccessObsidian.ts";
import { StorageEventManagerObsidian } from "./managers/StorageEventManagerObsidian.ts";
import { createReplicateResultProcessor } from "@/serviceModules/replication/createReplicateResultProcessor";
import type { ServiceModules } from "./types.ts";
import { setNoticeClass } from "@vrtmrz/livesync-commonlib/compat/mock_and_interop/wrapper";
import type { ObsidianServiceContext } from "@/modules/services/ObsidianServiceContext";
import { LiveSyncBaseCore } from "./LiveSyncBaseCore.ts";
import { ModuleObsidianSettingsAsMarkdown } from "./modules/features/ModuleObsidianSettingAsMarkdown.ts";
import { SetupManager } from "./modules/features/SetupManager.ts";
import { enableI18nFeature } from "./serviceFeatures/onLayoutReady/enablei18n.ts";
import { useOfflineScanner } from "@vrtmrz/livesync-commonlib/compat/serviceFeatures/offlineScanner";
import { useRemoteConfiguration } from "@vrtmrz/livesync-commonlib/compat/serviceFeatures/remoteConfig";
import { useCheckRemoteSize } from "@vrtmrz/livesync-commonlib/compat/serviceFeatures/checkRemoteSize";
import { useRedFlagFeatures } from "./serviceFeatures/redFlag.ts";
import { useSetupProtocolFeature } from "./serviceFeatures/setupObsidian/setupProtocol.ts";
import { useSetupQRCodeFeature } from "@/serviceFeatures/setupObsidian/qrCode";
import { useSetupURIFeature } from "@/serviceFeatures/setupObsidian/setupUri";
import {
    showOnboardingInvitation,
    useSetupManagerHandlersFeature,
} from "./serviceFeatures/setupObsidian/setupManagerHandlers.ts";
import { useP2PReplicatorCommands, useP2PReplicatorFeature } from "@vrtmrz/livesync-commonlib/p2p";
import { useP2PReplicatorUI } from "./serviceFeatures/useP2PReplicatorUI.ts";
import { useReviewHarness } from "./serviceFeatures/useReviewHarness.ts";
import { createOpenReplicationUI, createOpenRebuildUI } from "./features/P2PSync/P2PReplicator/P2PReplicationUI.ts";
import { useCompatibilityReview } from "./serviceFeatures/compatibilityReview.ts";
import { createObsidianCompatibilityReviewUi } from "./serviceFeatures/compatibilityReviewObsidian.ts";
import { createFileReflectionProvenance } from "./serviceModules/FileReflectionProvenance.ts";
import { useInteractiveConflictResolutionFeature } from "./serviceFeatures/interactiveConflictResolution";
import { createConflictResolveDialogueFactory } from "./modules/features/InteractiveConflictResolving/ConflictResolveModal.ts";
import { useObsidianReplicationRibbonFeature } from "./serviceFeatures/obsidianReplicationRibbon.ts";
import { useSyncGuardFeature } from "./serviceFeatures/syncGuard";
import { SyncGuardOverlay } from "./serviceFeatures/syncGuard/SyncGuardOverlay";
import { useStartupLifecycleFeature } from "./serviceFeatures/startupLifecycle";
import { registerObsidianDatabaseOpen } from "./serviceFeatures/obsidianStartupDatabase";
import { useJoinedDevicesFeature } from "./serviceFeatures/useJoinedDevices";
import { useDatabaseDiagnosticsFeature } from "./serviceFeatures/useDatabaseDiagnostics";
import { useDatabaseConnectionRecovery } from "./serviceFeatures/databaseConnectionRecovery";
import { useLocalDatabaseIdentityFeature } from "./serviceFeatures/localDatabaseIdentity";
export type LiveSyncCore = LiveSyncBaseCore<ObsidianServiceContext, LiveSyncCommands>;
/**
 * Get the language of Obsidian for a message shown before the settings are read.
 * @returns The language, or `undefined` when Obsidian cannot tell it, for example before version 1.8.7.
 */
function languageOfObsidian(): I18N_LANGS | undefined {
    try {
        return getResolvedLang("");
    } catch {
        return undefined;
    }
}

export default class ObsidianLiveSyncPlugin extends Plugin {
    // Not created when this copy must not run beside the official release.
    core!: LiveSyncCore;
    /** Whether this copy did not start because the official release is due to run beside it. */
    private blockedBesideOfficial = false;
    #readPendingContinuousStart?: ReplicationSchedulingViews["readPendingContinuousStart"];

    /** Network failure awaiting a CouchDB LiveSync start in this Vault, if any. */
    get pendingContinuousStart() {
        return this.#readPendingContinuousStart?.();
    }

    /**
     * Initialise service modules.
     */
    private initialiseServiceModules(
        core: LiveSyncBaseCore<ObsidianServiceContext, LiveSyncCommands>,
        services: ObsidianServiceHub
    ): ServiceModules {
        const storageAccessManager = new StorageAccessManager();
        // If we want to implement to the other platform, implement ObsidianXXXXXService.
        const vaultAccess = new FileAccessObsidian(this.app, {
            storageAccessManager: storageAccessManager,
            vaultService: services.vault,
            settingService: services.setting,
            APIService: services.API,
            pathService: services.path,
        });
        services.appLifecycle.onUnload.addHandler(() => {
            vaultAccess.dispose();
            return Promise.resolve(true);
        });
        const storageEventManager = new StorageEventManagerObsidian(this, core, {
            pendingEventStore: services.pendingEventStore,
            fileProcessing: services.fileProcessing,
            setting: services.setting,
            vaultService: services.vault,
            storageAccessManager: storageAccessManager,
            APIService: services.API,
        });
        useDatabaseConnectionRecovery(core, storageEventManager, () => services.context.isHostActive());
        const storageAccess = new ServiceFileAccessObsidian({
            API: services.API,
            setting: services.setting,
            fileProcessing: services.fileProcessing,
            vault: services.vault,
            appLifecycle: services.appLifecycle,
            storageEventManager: storageEventManager,
            storageAccessManager: storageAccessManager,
            vaultAccess: vaultAccess,
        });

        const databaseFileAccess = new ServiceDatabaseFileAccess({
            events: services.context.events,
            API: services.API,
            database: services.database,
            path: services.path,
            storageAccess: storageAccess,
            vault: services.vault,
        });

        const fileHandler = new ServiceFileHandler({
            events: services.context.events,
            API: services.API,
            databaseFileAccess: databaseFileAccess,
            conflict: services.conflict,
            setting: services.setting,
            fileProcessing: services.fileProcessing,
            vault: services.vault,
            path: services.path,
            replication: services.replication,
            storageAccess: storageAccess,
            fileReflectionProvenance: createFileReflectionProvenance(services.keyValueDB, true),
            keyValueDB: services.keyValueDB,
        });
        const rebuilder = new ObsidianRebuilder({
            path: services.path,
            events: services.context.events,
            API: services.API,
            database: services.database,
            appLifecycle: services.appLifecycle,
            setting: services.setting,
            remote: services.remote,
            databaseEvents: services.databaseEvents,
            replication: services.replication,
            replicator: services.replicator,
            UI: services.UI,
            vault: services.vault,
            fileHandler: fileHandler,
            fileProcessing: services.fileProcessing,
            storageAccess: storageAccess,
            control: services.control,
        });
        const replicateResultProcessor = createReplicateResultProcessor(
            { services, serviceModules: { fileHandler, storageAccess } },
            services.replicator.runBoundedLocalApplicationActivity.bind(services.replicator)
        );
        return {
            replicateResultProcessor,
            rebuilder,
            fileHandler,
            databaseFileAccess,
            storageAccess,
        };
    }

    /**
     * @obsolete Use services.setting.saveSettingData instead. Save the settings to the disk. This is usually called after changing the settings in the code, to persist the changes.
     */
    async saveSettings() {
        await this.core.services.setting.saveSettingData();
    }

    constructor(app: App, manifest: PluginManifest) {
        super(app, manifest);
        // Maybe no more need to setNoticeClass, but for safety, set it in the constructor of the main plugin class.
        // TODO: remove this.
        setNoticeClass(Notice);

        // A copy which is installed under another ID does not run beside the official release. It creates nothing,
        // because creating the core registers view types which the official release registers as well, and Obsidian
        // refuses to load the second plug-in which registers them.
        if (isOfficialPluginEnabledBeside(manifest.id, (app as unknown as { plugins?: PluginManagerView }).plugins)) {
            this.blockedBesideOfficial = true;
            return;
        }

        const serviceHub = new ObsidianServiceHub(this);

        this.core = new LiveSyncBaseCore(
            serviceHub,
            (core) => this.initialiseServiceModules(core, serviceHub),
            (core) => {
                const extraModules = [
                    new ModuleObsidianEvents(this, core),
                    new ModuleObsidianSettingDialogue(this, core),
                    new ModuleObsidianSettingsAsMarkdown(core),
                    new ModuleLog(this, core),
                    new ModuleObsidianDocumentHistory(this, core),
                    new ModuleObsidianGlobalHistory(this, core),
                    // new ModuleDev(this, core),
                    new SetupManager(core), // this should be moved to core?
                ];
                return extraModules;
            },
            (core) => {
                const addOns = [new ConfigSync(core), new HiddenFileSync(core), new LocalDatabaseMaintenance(core)];
                return addOns;
            },
            (core, coreFeatureViews) => {
                this.#readPendingContinuousStart = coreFeatureViews.readPendingContinuousStart;
                useReflectionRecoveryReview(core, coreFeatureViews.reflectionRecovery, serviceHub.context.noticeGroups);
                //TODO Fix: useXXXX
                const featuresInitialiser = enableI18nFeature;
                const curriedFeature = () => featuresInitialiser(core);
                core.services.appLifecycle.onLayoutReady.addHandler(curriedFeature);
                const setupManager = core.getModule(SetupManager);
                const createInteractiveP2PReplication = createOpenReplicationUI(this.app);
                const replicator = useP2PReplicatorFeature(
                    core,
                    (_compatibilityReplicator, p2p) => createInteractiveP2PReplication(p2p),
                    createOpenRebuildUI(this.app),
                    {
                        prepareP2PSettings: useP2PSettingsPreparation(
                            core.services.API.webCompatFetch.bind(core.services.API)
                        ),
                    }
                );
                setupManager.registerP2PSetupConnectionProbe(replicator.connectionProbe);
                useP2PReplicatorCommands(core, replicator);
                useP2PReplicatorUI(core, core, replicator, createInteractiveP2PReplication(replicator));
                useObsidianReplicationRibbonFeature(core);
                useSyncGuardFeature(core, (onBypass) => new SyncGuardOverlay(this.app.workspace.containerEl, onBypass));
                useDatabaseDiagnosticsFeature(core);
                useJoinedDevicesFeature(core, serviceHub.context.noticeGroups);
                useRemoteConfiguration(core);

                useSetupProtocolFeature(core, setupManager);
                useSetupQRCodeFeature(core);
                useSetupURIFeature(core);
                useSetupManagerHandlersFeature(core, setupManager);
                useOfflineScanner(core);
                useRedFlagFeatures(core);
                useLocalDatabaseIdentityFeature(core);
                registerObsidianDatabaseOpen(core);
                useCheckRemoteSize(core);
                useInteractiveConflictResolutionFeature(
                    core,
                    createConflictResolveDialogueFactory(this.app, serviceHub.setting)
                );
                const compatibilityReview = useCompatibilityReview(
                    core,
                    createObsidianCompatibilityReviewUi(core.confirm)
                );
                useStartupLifecycleFeature(core, {
                    inviteToOnboarding: () => showOnboardingInvitation(core, setupManager),
                    waitForCompatibilityReview: () => compatibilityReview.openReview(),
                });
                useReviewHarness(core, this, compatibilityReview);
            }
        );
    }

    /**
     * Stop this copy when the official release of Self-hosted LiveSync runs beside it.
     * @remarks Only a copy which is installed under another ID can run beside it. Both would then work on the same
     * vault, local database, and remote at once.
     */
    #stopIfOfficialPluginRunning() {
        const manager = (
            this.app as unknown as { plugins?: PluginManagerView & { disablePlugin?(id: string): Promise<void> } }
        ).plugins;
        if (!isOfficialPluginRunningBeside(this.manifest.id, manager)) return;
        new Notice($msg("forkGuard.msgOfficialPluginEnabledWhileRunning", { id: this.manifest.id }), 0);
        void manager?.disablePlugin?.(this.manifest.id);
    }

    private async _startUp() {
        if (this.blockedBesideOfficial) {
            // The settings are not read, so the notice follows the language of Obsidian.
            new Notice($msg("forkGuard.msgOfficialPluginEnabled", { id: this.manifest.id }, languageOfObsidian()), 0);
            return;
        }
        this.registerInterval(window.setInterval(() => this.#stopIfOfficialPluginRunning(), 2000));
        if (!(await this.core.services.control.onLoad())) return;
        const onReady = this.core.services.control.onReady.bind(this.core.services.control);
        this.app.workspace.onLayoutReady(onReady);
    }
    override onload() {
        void this._startUp();
    }
    override onunload(): void {
        // A copy which did not start beside the official release created nothing to stop.
        if (this.blockedBesideOfficial) return;
        void withOwnedResource(this.core.getModule(ModuleLog).logResource, () =>
            this.core.services.control.onUnload().catch((error) => {
                this.core.services.API.addLog(
                    "Failed to unload Self-hosted LiveSync: " + String(error),
                    LOG_LEVEL_URGENT,
                    "shutdown"
                );
            })
        );
    }
}
