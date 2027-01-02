export const VERSION = '1.10.0';

export const TAR = process.platform === 'win32' ? 'tar.exe' : 'tar';

export const DEFAULT = {
  server: 'robotclaw-server',
  localRoot: 'D:\\AIhub\\VideoGenerator',
  serverRoot: '/var/lib/deepseekharness/视频制作',
  localCwd: 'D:\\AIhub\\VideoGenerator',
  serverCwd: '/var/lib/deepseekharness/视频制作',
  sessionId: 'session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3',
  additionalSessionIds: [],
  syncWorkspaceSessions: false,
  syncArchivedWorkspaceSessions: false,
  archiveCleanupEnabled: false,
  archiveCleanupDelayMinutes: 1440,
  archiveCleanupRetryMinutes: 60,
  archiveCleanupScanMs: 60000,
  localWorkspaceId: 'fd232821-bdaa-475e-8ec6-9511e31125ec',
  serverWorkspaceId: '29dbe023-6129-429f-aab3-d210a048d32a',
  serverSessionRoot: '/srv/deepseekharness-state/sessions',
  serverSessionProjectDir: '--var-lib-deepseekharness-~89C6~9891~5236~4F5C--',
  syncDirs: [
    '.agents',
    'knowledge',
    'templates',
    'tools',
    'tests',
    'examples',
    'workflow_update_v12',
    'projects/time-race-across-stories',
    'tmp/time-race-review-20270101',
    'tmp/runlive-api-v31-transaction',
  ],
  exclude: [
    '__pycache__',
    '*.pyc',
    '.pytest_cache',
    '.runlive-supervisor.lock',
    '.dsh-sync',
    '.git',
    '.env',
    '.env.*',
  ],
  pollMs: 1000,
  incremental: true,
  autoSync: false,
  autoSyncWhileRunning: true,
  autoSyncStartDelayMs: 5000,
  autoSyncDebounceMs: 2000,
  autoSyncMinIntervalMs: 30000,
  autoSyncIntervalMinutes: 15,
  autoSyncDeferredRetryMs: 60000,
  liveSessionMinReplaceIntervalMs: 120000,
  replaceLiveServerSession: true,
  logToFile: false,
  sessionRetentionEnabled: false,
  sessionRetentionDays: 30,
  sessionRetentionKeep: 20,
  sessionRetentionIntervalHours: 24,
  sessionRetentionBackupDays: 14,
  sessionRetentionBackup: true,
  sessionRetentionBackupDir: '/srv/deepseekharness-state/backups/session-retention',
  sessionRetentionStartDelayMs: 60000,
  handoffEnabled: true,
  handoffAutoExecute: true,
  handoffScanMs: 3000,
  handoffStartDelayMs: 1000,
  handoffMaxConcurrent: 2,
  handoffTaskTimeoutMinutes: 60,
  handoffFinalizeDelayMs: 1500,
  handoffTaskPermissionPreset: 'danger-full-access',
  handoffAutoApproveTools: true,
  handoffPullPollMs: 30000,
  handoffPullStartDelayMs: 5000,
  handoffSignalTtlMinutes: 10080,
  handoffSignalRetentionDays: 7,
  handoffSignalRecoveryMinutes: 5,
  handoffAckLeaseMinutes: 15,
  handoffResultRetentionDays: 30,
  handoffRetentionDays: 30,
  handoffCleanupIntervalMinutes: 60,
};

export function configOf(config) {
  const cfg = { ...DEFAULT, ...(config || {}) };
  cfg.mode = cfg.mode ?? (process.platform === 'win32' ? 'local' : 'server');
  if (config?.localRoot !== undefined && config.localCwd === undefined) cfg.localCwd = config.localRoot;
  if (config?.serverRoot !== undefined && config.serverCwd === undefined) cfg.serverCwd = config.serverRoot;
  const additional = Array.isArray(cfg.additionalSessionIds) ? cfg.additionalSessionIds : [];
  cfg.additionalSessionIds = [...new Set(additional
    .map((value) => String(value).trim())
    .filter((value) => /^session-[A-Za-z0-9-]+$/.test(value))
    .filter((value) => value !== cfg.sessionId))];
  cfg.syncSessionIds = [...new Set([cfg.sessionId, ...cfg.additionalSessionIds].filter(Boolean))];
  cfg.syncWorkspaceSessions = cfg.syncWorkspaceSessions === true || cfg.syncWorkspaceSessions === 'true';
  cfg.syncArchivedWorkspaceSessions = cfg.syncArchivedWorkspaceSessions === true || cfg.syncArchivedWorkspaceSessions === 'true';
  cfg.archiveCleanupEnabled = cfg.archiveCleanupEnabled === true || cfg.archiveCleanupEnabled === 'true';
  if (!Array.isArray(cfg.syncDirs)) cfg.syncDirs = DEFAULT.syncDirs;
  if (!Array.isArray(cfg.exclude)) cfg.exclude = DEFAULT.exclude;
  cfg.incremental = cfg.incremental !== false;
  cfg.autoSync = cfg.autoSync === true || cfg.autoSync === 'true';
  cfg.autoSyncWhileRunning = cfg.autoSyncWhileRunning !== false && cfg.autoSyncWhileRunning !== 'false';
  cfg.replaceLiveServerSession = cfg.replaceLiveServerSession !== false && cfg.replaceLiveServerSession !== 'false';
  cfg.sessionRetentionEnabled = cfg.sessionRetentionEnabled === true || cfg.sessionRetentionEnabled === 'true';
  cfg.sessionRetentionBackup = cfg.sessionRetentionBackup !== false;
  cfg.handoffEnabled = cfg.handoffEnabled !== false && cfg.handoffEnabled !== 'false';
  cfg.handoffAutoExecute = cfg.handoffAutoExecute !== false && cfg.handoffAutoExecute !== 'false';
  cfg.handoffAutoApproveTools = cfg.handoffAutoApproveTools !== false && cfg.handoffAutoApproveTools !== 'false';
  cfg.handoffTaskPermissionPreset = cfg.handoffTaskPermissionPreset === undefined || cfg.handoffTaskPermissionPreset === null
    ? DEFAULT.handoffTaskPermissionPreset
    : String(cfg.handoffTaskPermissionPreset).trim();
  for (const key of [
    'autoSyncStartDelayMs',
    'autoSyncDebounceMs',
    'autoSyncMinIntervalMs',
    'autoSyncIntervalMinutes',
    'autoSyncDeferredRetryMs',
    'liveSessionMinReplaceIntervalMs',
    'archiveCleanupDelayMinutes',
    'archiveCleanupRetryMinutes',
    'archiveCleanupScanMs',
  ]) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT[key];
  }
  for (const key of ['sessionRetentionDays', 'sessionRetentionKeep', 'sessionRetentionIntervalHours', 'sessionRetentionBackupDays', 'sessionRetentionStartDelayMs']) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT[key];
  }
  for (const key of [
    'handoffScanMs',
    'handoffStartDelayMs',
    'handoffMaxConcurrent',
    'handoffTaskTimeoutMinutes',
    'handoffFinalizeDelayMs',
    'handoffPullPollMs',
    'handoffPullStartDelayMs',
    'handoffSignalTtlMinutes',
    'handoffSignalRetentionDays',
    'handoffSignalRecoveryMinutes',
    'handoffAckLeaseMinutes',
    'handoffResultRetentionDays',
    'handoffRetentionDays',
    'handoffCleanupIntervalMinutes',
  ]) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT[key];
  }
  cfg.handoffMaxConcurrent = Math.max(1, Math.floor(cfg.handoffMaxConcurrent));
  return cfg;
}
