export const VERSION = '1.4.0';

export const TAR = process.platform === 'win32' ? 'tar.exe' : 'tar';

export const DEFAULT = {
  server: 'robotclaw-server',
  localRoot: 'D:\\AIhub\\VideoGenerator',
  serverRoot: '/var/lib/deepseekharness/视频制作',
  localCwd: 'D:\\AIhub\\VideoGenerator',
  serverCwd: '/var/lib/deepseekharness/视频制作',
  sessionId: 'session-fcd0e2db-bb3e-4092-bc79-f0600ad5c3a3',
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
  autoSyncDebounceMs: 2000,
  autoSyncMinIntervalMs: 30000,
  autoSyncIntervalMinutes: 15,
  refuseLiveServerSession: true,
  sessionRetentionEnabled: false,
  sessionRetentionDays: 30,
  sessionRetentionKeep: 20,
  sessionRetentionIntervalHours: 24,
  sessionRetentionBackupDays: 14,
  sessionRetentionBackup: true,
  sessionRetentionBackupDir: '/srv/deepseekharness-state/backups/session-retention',
  sessionRetentionStartDelayMs: 60000,
};

export function configOf(config) {
  const cfg = { ...DEFAULT, ...(config || {}) };
  cfg.mode = cfg.mode ?? (process.platform === 'win32' ? 'local' : 'server');
  if (config?.localRoot !== undefined && config.localCwd === undefined) cfg.localCwd = config.localRoot;
  if (config?.serverRoot !== undefined && config.serverCwd === undefined) cfg.serverCwd = config.serverRoot;
  if (!Array.isArray(cfg.syncDirs)) cfg.syncDirs = DEFAULT.syncDirs;
  if (!Array.isArray(cfg.exclude)) cfg.exclude = DEFAULT.exclude;
  cfg.incremental = cfg.incremental !== false;
  cfg.autoSync = cfg.autoSync === true || cfg.autoSync === 'true';
  cfg.refuseLiveServerSession = cfg.refuseLiveServerSession !== false;
  cfg.sessionRetentionEnabled = cfg.sessionRetentionEnabled === true || cfg.sessionRetentionEnabled === 'true';
  cfg.sessionRetentionBackup = cfg.sessionRetentionBackup !== false;
  for (const key of ['autoSyncDebounceMs', 'autoSyncMinIntervalMs', 'autoSyncIntervalMinutes']) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT[key];
  }
  for (const key of ['sessionRetentionDays', 'sessionRetentionKeep', 'sessionRetentionIntervalHours', 'sessionRetentionBackupDays', 'sessionRetentionStartDelayMs']) {
    const value = Number(cfg[key]);
    cfg[key] = Number.isFinite(value) && value >= 0 ? value : DEFAULT[key];
  }
  return cfg;
}
