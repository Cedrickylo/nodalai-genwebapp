import { registerQuotaBridges } from './quotas.js';
import {
    registerCloudSyncBridges,
    getAllQuizTakesDb
} from './cloudSync.js';
import { registerRouterBridges } from './router.js';
import {
    refreshHistory,
    isCustomizingQuizGeneration,
    hasUnsavedChanges,
    closeAiChoiceModal,
    closeAiPromptModal,
    closePasteJsonModal,
    openPasteJsonModal,
    closeImportChoiceModal,
    openImportChoiceModal
} from './quizCustomize.js';
import {
    openAccountAsModal,
    openAccountAsView,
    populateAccountData
} from './accountUi.js';
import {
    navigateToShareStep,
    closeShareModal,
    openShareModal,
    closeHistoryActionsModal,
    closeSharedQuizModal,
    closeImportedQuizModal
} from './shareModal.js';
import {
    setSkeletonGroupLoading,
    updateResumeButtonVisibility
} from './appBootstrap.js';

registerQuotaBridges({
    getAllQuizTakesDb,
    openAccountAsModal: (...args) => openAccountAsModal(...args),
    setSkeletonGroupLoading: (...args) => setSkeletonGroupLoading(...args)
});

registerCloudSyncBridges({
    refreshHistory: (...args) => refreshHistory(...args)
});

registerRouterBridges({
    updateResumeButtonVisibility: (...args) => updateResumeButtonVisibility(...args),
    navigateToShareStep: (...args) => navigateToShareStep(...args),
    closeShareModal: (...args) => closeShareModal(...args),
    openShareModal: (...args) => openShareModal(...args),
    closeAiChoiceModal: (...args) => closeAiChoiceModal(...args),
    closeAiPromptModal: (...args) => closeAiPromptModal(...args),
    closePasteJsonModal: (...args) => closePasteJsonModal(...args),
    openPasteJsonModal: (...args) => openPasteJsonModal(...args),
    closeImportChoiceModal: (...args) => closeImportChoiceModal(...args),
    openImportChoiceModal: (...args) => openImportChoiceModal(...args),
    closeHistoryActionsModal: (...args) => closeHistoryActionsModal(...args),
    closeSharedQuizModal: (...args) => closeSharedQuizModal(...args),
    closeImportedQuizModal: (...args) => closeImportedQuizModal(...args),
    isCustomizingQuizGeneration: (...args) => isCustomizingQuizGeneration(...args),
    hasUnsavedChanges: (...args) => hasUnsavedChanges(...args),
    openAccountAsModal: (...args) => openAccountAsModal(...args),
    openAccountAsView: (...args) => openAccountAsView(...args),
    populateAccountData: (...args) => populateAccountData(...args),
    refreshHistory: (...args) => refreshHistory(...args)
});
