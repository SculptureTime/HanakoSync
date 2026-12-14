export {
  SYNC_DOMAINS,
  DEFAULT_SELECTED_DOMAINS,
  DOMAIN_STATUSES,
  TX_STATES,
  normalizeRelPath,
  isSealedCredentialContent,
  assertNotSealedContent,
  sanitizeModelSpec,
  sanitizeProviderExtra,
  sanitizePortablePreferences,
  sanitizePortableExtensionRecord,
  sanitizeSafeValue,
  createEncryptedBackupStore,
  createSyncJournal,
  executeTransactionalWrite,
} from './host/adapter.js';

export {
  ADAPTER_ID,
  resolveHostHome,
  detectHostCompatibility,
  readHostProviderFiles,
  collectHostDomains,
  applySnapshotToHost,
  restoreFromEncryptedBackup,
  inspectHostStatus,
} from './host/adapters/hana-1.6.60.js';

export {getHostAdapter} from './host/registry.js';
