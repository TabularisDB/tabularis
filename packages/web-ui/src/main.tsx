// Import polyfills first to make Buffer available globally
import '@/polyfills';

import React, {Suspense} from 'react';
import ReactDOM from 'react-dom/client';
import {I18nProvider} from '@lingui/react';
import {App} from '@/App';
import '@/index.css';
import '@/i18n/config';
import {i18n} from '@/i18n/lingui';
import {startTranslationUpdates} from '@/i18n/translationUpdates';
import {DatabaseProvider} from '@/contexts/DatabaseProvider';
import {ToastProvider} from '@/contexts/ToastProvider';
import {SettingsProvider} from '@/contexts/SettingsProvider';
import {SavedQueriesProvider} from '@/contexts/SavedQueriesProvider';
import {QueryHistoryProvider} from '@/contexts/QueryHistoryProvider';
import {EditorProvider} from '@/contexts/EditorProvider';
import {ThemeProvider} from '@/contexts/ThemeProvider';
import {UpdateProvider} from '@/contexts/UpdateProvider';
import {WebSessionProvider} from '@/contexts/WebSessionProvider';
import {ProductionGuardProvider} from '@/contexts/ProductionGuardContext';
import {bootstrapTabularisRuntime} from '@/api/bootstrap';
import {TabularisClientProvider} from '@/contexts/TabularisClientProvider';
import {TauriPlatformCapabilities} from '@/platform/tauriCapabilities';
import {BrowserPlatformCapabilities} from '@/platform/browserCapabilities';
import {PlatformCapabilitiesProvider} from '@/contexts/PlatformCapabilitiesProvider';
import {ConnectionCapabilitiesProvider} from '@/contexts/ConnectionCapabilitiesProvider';
import {detectPlatformEnvironment} from '@/platform/environment';
import {toErrorMessage} from '@/utils/errors';
import {BrowserCapabilityFallbacks} from '@/components/ui/BrowserCapabilityFallbacks';
import {registerActivePlatformCapabilities} from '@/platform/activeCapabilities';
import {LoadingState} from '@/components/ui/LoadingState';
import {UiStateProvider} from '@/contexts/UiStateProvider';

const rootElement = document.getElementById('root') as HTMLElement;
const environment = detectPlatformEnvironment();

async function startApplication() {
    const {client: tabularisClient, session} = await bootstrapTabularisRuntime(environment);
    const platformCapabilities =
        environment === 'tauri'
            ? new TauriPlatformCapabilities()
            : new BrowserPlatformCapabilities(
                  tabularisClient,
                  undefined,
                  session?.capabilities.serverFileBrowser ?? false,
              );
    registerActivePlatformCapabilities(platformCapabilities);
    const stopTranslationUpdates = await startTranslationUpdates();
    import.meta.hot?.dispose(stopTranslationUpdates);

    ReactDOM.createRoot(rootElement).render(
        <I18nProvider i18n={i18n}>
            <React.StrictMode>
                <Suspense fallback={<LoadingState />}>
                    <TabularisClientProvider client={tabularisClient}>
                        <UiStateProvider>
                            <PlatformCapabilitiesProvider capabilities={platformCapabilities}>
                                <WebSessionProvider session={session}>
                                    <ConnectionCapabilitiesProvider session={session}>
                                        <UpdateProvider session={session}>
                                            <ThemeProvider>
                                                <SettingsProvider>
                                                    <ToastProvider>
                                                        <BrowserCapabilityFallbacks />
                                                        <DatabaseProvider>
                                                            <SavedQueriesProvider>
                                                                <QueryHistoryProvider>
                                                                    <EditorProvider>
                                                                        <ProductionGuardProvider>
                                                                            <App />
                                                                        </ProductionGuardProvider>
                                                                    </EditorProvider>
                                                                </QueryHistoryProvider>
                                                            </SavedQueriesProvider>
                                                        </DatabaseProvider>
                                                    </ToastProvider>
                                                </SettingsProvider>
                                            </ThemeProvider>
                                        </UpdateProvider>
                                    </ConnectionCapabilitiesProvider>
                                </WebSessionProvider>
                            </PlatformCapabilitiesProvider>
                        </UiStateProvider>
                    </TabularisClientProvider>
                </Suspense>
            </React.StrictMode>
        </I18nProvider>,
    );
}

void startApplication().catch((error: unknown) => {
    console.error('Failed to start Tabularis:', error);
    rootElement.textContent = `Unable to start Tabularis: ${toErrorMessage(error)}`;
});
