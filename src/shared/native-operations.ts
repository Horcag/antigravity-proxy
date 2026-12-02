export const CONTROL_OPERATIONS = new Set([
  'loadCodeAssist', 'onboardUser', 'onboardUserBackgroundTasks', 'fetchUserInfo',
  'fetchAvailableModels', 'retrieveUserQuota', 'retrieveUserQuotaSummary', 'fetchLicenses',
  'fetchCredits', 'listAgents', 'listInstances', 'listAuthorizedDevices', 'listRemoteRepositories',
  'listCloudAICompanionProjects', 'listModelConfigs', 'listExperiments',
  'fetchCodeCustomizationState', 'fetchAdminControls', 'getCodeAssistGlobalUserSetting',
  'setCodeAssistGlobalUserSetting', 'setUserSettings', 'fetchQuotaStatus', 'fetchConfig',
  'fetchFromTrawlerCache', 'recordTrajectoryAnalytics', 'writeTrajectoryAcls',
  'recordCodeAssistMetrics', 'recordClientEvent', 'recordSmartchoicesFeedback',
  'registerInteraction', 'battleModeAutoTrigger', 'battleModeOverrides',
  'checkUrlAntivirus', 'checkUrlDenylist', 'claimBankedQuotaReset',
  'connectInstance', 'connectInstanceV2', 'deleteInstance', 'getBundleWriteMint',
  'initiateMeshSession', 'notifyUser', 'pollSignalingMessages',
  'provisionConversationBundleDir', 'proxyCommand', 'registerWebPush',
  'revokeAuthorizedDevice', 'sendSignalingMessage',
]);

export const CONTROL_REST_PATHS = new Set([
  '/v1internal/agentPlugins',
  '/v1internal/buildWithGooglePlugins',
  '/v1internal/cascadeNuxes',
  '/v1internal/webDocsOptions',
]);

export function isNativeControlPlaneRequest(method: string, urlPath: string): boolean {
  const upperMethod = method.toUpperCase();
  const pathname = urlPath.split(/[?#]/, 1)[0];
  if (upperMethod === 'GET' && pathname === '/' && !urlPath.includes('#')) {
    return true;
  }
  if (CONTROL_REST_PATHS.has(pathname) && !urlPath.includes('#')) {
    return upperMethod === 'GET' || upperMethod === 'POST';
  }
  const match = /^\/v1internal:([A-Za-z][A-Za-z0-9]*)(?:\?[^#]*)?$/.exec(urlPath);
  return upperMethod === 'POST' && Boolean(match && CONTROL_OPERATIONS.has(match[1]));
}

